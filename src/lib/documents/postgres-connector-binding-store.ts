import {createHash} from 'node:crypto';
import {types} from 'node:util';
import {canonicalJson} from '../rag/eval/canonical-json';
import {assertCapability,type RagSecurityContext} from '../security/request-context';
import {resolveKnowledgeConfig,assertKnowledgeConfigPrecondition,knowledgeConfigIdentity} from '../knowledge/config-resolver';
import type {PostgresQueryClient} from '../postgres/client';
import {assertIngestionAuthorized} from './ingestion-authorization';
import {PostgresIngestionJobStore} from './postgres-ingestion-job-store';
import {validatePublicationUploadMetadata} from './publication-upload-validation';
import {assertPublicationQueuePostgresCapability,assertPublicationLifecyclePostgresCapability} from './publication-reader-capability';
import {PostgresPublicationLifecycleStore,type PublicationWithdrawalReceipt} from './publication-lifecycle';
import {createRetrievalScope} from '../security/retrieval-scope';
import {PublicationRequestQueue} from './publication-request-queue';
import {createConnectorDocumentIdentities} from './connector-document-identity';
import {captureConnectorBindingInput,prepareConnectorIngestionBinding,ConnectorBindingError,isConnectorBindingError,type ConnectorBindingInput} from './connector-ingestion-binding';

type Code='CONNECTOR_MAPPING_CONFLICT'|'CONNECTOR_MAPPING_UNAVAILABLE'|'CONNECTOR_MAPPING_UNKNOWN'|'CONNECTOR_MAPPING_INTAKE_PAUSED'|'CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED'|'CONNECTOR_MAPPING_TIMEOUT';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA=/^sha256:[a-f0-9]{64}$/;
const MAX_REVISION=BigInt('9223372036854775807');
const mappingErrors=new WeakSet<object>();
export class ConnectorMappingError extends Error{
  readonly code:Code;readonly requestId:string;
  constructor(code:Code,requestId:string){super('Connector binding storage failed: '+code);this.name='ConnectorMappingError';this.code=code;this.requestId=requestId;mappingErrors.add(this);}
}
export const isConnectorMappingError=(value:unknown):value is ConnectorMappingError=>typeof value==='object'&&value!==null&&mappingErrors.has(value);
function safeError(error:unknown,requestId:string){
  if(isConnectorBindingError(error)||typeof error==='object'&&error!==null&&mappingErrors.has(error))return error;
  const code=error&&typeof error==='object'&&!types.isProxy(error)?Object.getOwnPropertyDescriptor(error,'code'):undefined;
  if(code&&'value' in code&&typeof code.value==='string'&&['RAG_CAPABILITY_FORBIDDEN','RAG_CORPUS_FORBIDDEN','RAG_AUTH_REQUIRED'].includes(code.value))return new ConnectorBindingError('CONNECTOR_BINDING_FORBIDDEN');
  if(code&&'value' in code&&['INGESTION_CONFLICT','23505','PUBLICATION_LIFECYCLE_CONFLICT'].includes(code.value))return new ConnectorMappingError('CONNECTOR_MAPPING_CONFLICT',requestId);
  if(code&&'value' in code&&code.value==='PUBLICATION_LIFECYCLE_NOT_FOUND')return new ConnectorMappingError('CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED',requestId);
  if(code&&'value' in code&&code.value==='INGESTION_INVALID')return new ConnectorBindingError('CONNECTOR_BINDING_INVALID');
  if(code&&'value' in code&&code.value==='KNOWLEDGE_CONFIG_CHANGED')return new ConnectorBindingError('CONNECTOR_BINDING_CONFIG_CHANGED');
  return new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
}
const digest=(text:string)=>'sha256:'+createHash('sha256').update(text).digest('hex');
const own=<T>(value:T):T=>JSON.parse(canonicalJson(value));

export interface ConnectorIngestionUpload {filename:string;contentType:string;expectedKnowledgeRevision:string;expectedChunkHash?:string;expectedKnowledgeSnapshotDigest?:string}
export interface ConnectorBindingOptions {signal?:AbortSignal;deadlineAt?:number}
export interface ConnectorBindingPredecessor {requestId:string;bindingDigest:string;bindingRevision:string}
export interface ConnectorReplacementWithdrawal {requestId:string;expectedRevision:string}
interface Submission {upload:ConnectorIngestionUpload;replace?:true;expected?:ConnectorBindingPredecessor;withdraw?:true;withdrawal?:ConnectorReplacementWithdrawal}
function checkedRevision(value:unknown):value is string{return typeof value==='string'&&/^[1-9][0-9]{0,18}$/.test(value)&&BigInt(value)<=MAX_REVISION;}
export function captureConnectorBindingPredecessor(input:unknown,requestId:string):ConnectorBindingPredecessor{
  try{
    const value=own(input) as ConnectorBindingPredecessor;
    if(!value||Object.keys(value).length!==3||Object.keys(value).some(key=>!['requestId','bindingDigest','bindingRevision'].includes(key))
      ||typeof value.requestId!=='string'||!UUID.test(value.requestId)||value.requestId===requestId
      ||typeof value.bindingDigest!=='string'||!SHA.test(value.bindingDigest)||!checkedRevision(value.bindingRevision)||BigInt(value.bindingRevision)>=MAX_REVISION)throw Error();
    return value;
  }catch{throw new ConnectorBindingError('CONNECTOR_BINDING_INVALID');}
}
export function captureConnectorReplacementWithdrawal(input:unknown,requestId:string,previousId:string):ConnectorReplacementWithdrawal{
  try{
    const value=own(input) as ConnectorReplacementWithdrawal;
    if(!value||Object.keys(value).length!==2||Object.keys(value).some(key=>!['requestId','expectedRevision'].includes(key))
      ||typeof value.requestId!=='string'||!UUID.test(value.requestId)||[requestId,previousId].includes(value.requestId)
      ||!checkedRevision(value.expectedRevision)||BigInt(value.expectedRevision)>=MAX_REVISION)throw Error();
    return value;
  }catch{throw new ConnectorBindingError('CONNECTOR_BINDING_INVALID');}
}
function captureUpload(upload:unknown,requestId:string):ConnectorIngestionUpload{
  try{
    const value=own(upload) as ConnectorIngestionUpload;
    if(!value||!['filename','contentType','expectedKnowledgeRevision'].every(key=>Object.hasOwn(value,key))
      ||Object.keys(value).some(key=>!['filename','contentType','expectedKnowledgeRevision','expectedChunkHash','expectedKnowledgeSnapshotDigest'].includes(key))
      ||value.expectedKnowledgeSnapshotDigest!==undefined&&(typeof value.expectedKnowledgeSnapshotDigest!=='string'||!SHA.test(value.expectedKnowledgeSnapshotDigest))
      ||typeof value.expectedKnowledgeRevision!=='string'||! /^(legacy|[1-9][0-9]{0,18})$/.test(value.expectedKnowledgeRevision))throw Error();
    validatePublicationUploadMetadata({...value,requestId});
    return value;
  }catch{throw new ConnectorBindingError('CONNECTOR_BINDING_INVALID');}
}
type Candidate=Awaited<ReturnType<typeof prepareConnectorIngestionBinding>>;
function binding(candidate:Candidate){
  return {schemaVersion:'connector-document-binding/v1',scope:candidate.scope,actorId:candidate.actorId,
    logicalDocumentId:candidate.logicalDocumentId,documentId:candidate.documentId,requestId:candidate.requestId,jobId:candidate.jobId,
    sourceIdentityDigest:candidate.sourceIdentityDigest,observedSourceDigest:candidate.observedSourceDigest,observationDigest:candidate.observationDigest,
    observedMetadataDigest:candidate.observedMetadataDigest,sourceSha256:candidate.sourceSha256,sourceBytes:candidate.sourceBytes,
    knowledgeSnapshotDigest:candidate.knowledgeSnapshotDigest,sourceVerification:candidate.sourceVerification,sourceAclMapping:'unverified'};
}
type Binding=ReturnType<typeof binding>;
interface Row{binding_digest:string;binding_json:string}
interface VersionRow extends Row {binding_revision:string;predecessor_request_id:string|null;predecessor_binding_digest:string|null;
  withdrawal_request_id:string|null;withdrawal_expected_revision:string|null;withdrawal_revision:string|null}
const VERSION_FIELDS='binding_digest,binding_json,revision::text as binding_revision,predecessor_request_id::text,predecessor_binding_digest,withdrawal_request_id::text,withdrawal_expected_revision::text,withdrawal_revision::text';
function receipt(row:Row,requestId:string,replayed:boolean){
  try{
    if(digest(row.binding_json)!==row.binding_digest)throw Error();
    const value=JSON.parse(row.binding_json) as Binding;
    const required=['schemaVersion','scope','actorId','logicalDocumentId','documentId','requestId','jobId','sourceIdentityDigest','observedSourceDigest','observationDigest',
      'observedMetadataDigest','sourceSha256','sourceBytes','knowledgeSnapshotDigest','sourceVerification','sourceAclMapping'];
    if(value.schemaVersion!=='connector-document-binding/v1'||value.requestId!==requestId
      ||value.documentId!=='upload:'+requestId||canonicalJson(value)!==row.binding_json||Object.keys(value).length!==required.length||required.some(key=>!Object.hasOwn(value,key))
      ||!value.scope||Object.keys(value.scope).length!==2||![value.scope.tenantId,value.scope.corpusId].every(item=>typeof item==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item))
      ||typeof value.actorId!=='string'||!value.actorId||value.actorId.length>256||value.actorId!==value.actorId.trim()
      ||typeof value.logicalDocumentId!=='string'||!/^connector:[a-f0-9]{64}$/.test(value.logicalDocumentId)
      ||typeof value.jobId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.jobId)
      ||![value.sourceIdentityDigest,value.observedSourceDigest,value.observationDigest,value.observedMetadataDigest,value.sourceSha256,value.knowledgeSnapshotDigest].every(item=>typeof item==='string'&&/^sha256:[a-f0-9]{64}$/.test(item))
      ||!Number.isSafeInteger(value.sourceBytes)||value.sourceBytes<1||value.sourceBytes>2*1024*1024
      ||value.sourceVerification!=='caller-bytes-match-accepted-upload'||value.sourceAclMapping!=='unverified')throw Error();
    Object.freeze(value.scope);Object.freeze(value);
    return Object.freeze({binding:value,bindingDigest:row.binding_digest,replayed,mappingStatus:'recorded',publicationVerified:false,
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false});
  }catch{throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);}
}

function versionReceipt(row:VersionRow,requestId:string,replayed:boolean){
  const base=receipt(row,requestId,replayed);
  if(!checkedRevision(row.binding_revision)||(row.binding_revision==='1'
    ?row.predecessor_request_id!==null||row.predecessor_binding_digest!==null
    :typeof row.predecessor_request_id!=='string'||!UUID.test(row.predecessor_request_id)||row.predecessor_request_id===requestId
      ||typeof row.predecessor_binding_digest!=='string'||!SHA.test(row.predecessor_binding_digest)))throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
  const hasWithdrawal=row.withdrawal_request_id!==null;
  if(hasWithdrawal?(row.binding_revision==='1'||typeof row.withdrawal_request_id!=='string'||!UUID.test(row.withdrawal_request_id)
      ||[requestId,row.predecessor_request_id].includes(row.withdrawal_request_id)||!checkedRevision(row.withdrawal_expected_revision)
      ||BigInt(row.withdrawal_expected_revision)>=MAX_REVISION||!checkedRevision(row.withdrawal_revision)
      ||BigInt(row.withdrawal_revision)!==BigInt(row.withdrawal_expected_revision)+BigInt(1))
    :row.withdrawal_expected_revision!==null||row.withdrawal_revision!==null)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
  return Object.freeze({...base,bindingRevision:row.binding_revision,withdrawal:hasWithdrawal?Object.freeze({requestId:row.withdrawal_request_id!,
    documentId:'upload:'+row.predecessor_request_id,expectedRevision:row.withdrawal_expected_revision!,withdrawalRevision:row.withdrawal_revision!,action:'revoke',physicalDeletionAuthorized:false}):null,
    predecessor:row.binding_revision==='1'?null:Object.freeze({requestId:row.predecessor_request_id!,
    bindingDigest:row.predecessor_binding_digest!,bindingRevision:(BigInt(row.binding_revision)-BigInt(1)).toString()})});
}

/** Intake history and CAS heads; published replacements require explicit revoke evidence. */
export class PostgresConnectorBindingStore{
  private readonly client:PostgresQueryClient;
  constructor(client:PostgresQueryClient){this.client=client;}
  async bind(input:ConnectorBindingInput,context:RagSecurityContext,options:ConnectorBindingOptions={}){
    return (await this.record(input,context,options)).receipt;
  }
  /** Trusted server entry, never a caller-supplied candidate or publication. */
  async acceptAndBind(input:ConnectorBindingInput,context:RagSecurityContext,upload:ConnectorIngestionUpload,options:ConnectorBindingOptions={}){
    return this.receive(input,context,options,{upload});
  }
  async acceptReplacement(input:ConnectorBindingInput,context:RagSecurityContext,upload:ConnectorIngestionUpload,expected:ConnectorBindingPredecessor,options:ConnectorBindingOptions={}){
    return this.receive(input,context,options,{upload,expected,replace:true});
  }
  async acceptReplacementWithWithdrawal(input:ConnectorBindingInput,context:RagSecurityContext,upload:ConnectorIngestionUpload,expected:ConnectorBindingPredecessor,withdrawal:ConnectorReplacementWithdrawal,options:ConnectorBindingOptions={}){
    return this.receive(input,context,options,{upload,expected,replace:true,withdraw:true,withdrawal});
  }
  private async receive(input:ConnectorBindingInput,context:RagSecurityContext,options:ConnectorBindingOptions,submission:Submission){
    const result=await this.record(input,context,options,submission);
    if(!result.accepted)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',result.receipt.binding.requestId);
    const {job,replayed}=result.accepted;
    return Object.freeze({binding:result.receipt,ingestion:Object.freeze({jobId:job.id,requestId:job.requestId,documentId:job.documentId,state:job.state,replayed}),
      handoffStatus:'accepted',publicationVerified:false,checkpointAdvanced:false,productionCapable:false});
  }
  private async record(input:ConnectorBindingInput,context:RagSecurityContext,options:ConnectorBindingOptions,submission?:Submission){
    let failureRequestId='';
    try{
    const captured=captureConnectorBindingInput(input),actor=own(context),manifest=createConnectorDocumentIdentities(captured.observation),signal=options.signal,deadlineAt=options.deadlineAt;
    if(deadlineAt!==undefined&&(typeof deadlineAt!=='number'||!Number.isFinite(deadlineAt)))throw new ConnectorBindingError('CONNECTOR_BINDING_INVALID');
    const upload=submission?captureUpload(submission.upload,captured.requestId):null;
    const expected=submission?.replace?captureConnectorBindingPredecessor(submission.expected,captured.requestId):null;
    const withdrawal=submission?.withdraw?captureConnectorReplacementWithdrawal(submission.withdrawal,captured.requestId,expected?.requestId??''):null;
    failureRequestId=captured.requestId;
    const requestId=captured.requestId,check=()=>{
      if(signal?.aborted)throw new ConnectorBindingError('CONNECTOR_BINDING_CANCELLED');
      if(deadlineAt!==undefined&&performance.now()>=deadlineAt)throw new ConnectorMappingError('CONNECTOR_MAPPING_TIMEOUT',requestId);
      if(upload&&(process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase()!=='active'||process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS!=='true'))throw new ConnectorMappingError('CONNECTOR_MAPPING_INTAKE_PAUSED',requestId);
    };
    check();assertCapability(actor,'ingest');
    if(expected)assertCapability(actor,'delete-document');
    if(actor.tenantId!==manifest.scope.tenantId||actor.corpusId!==manifest.scope.corpusId)throw new ConnectorBindingError('CONNECTOR_BINDING_FORBIDDEN');
    const document=manifest.documents.find(row=>row.sourceKey===captured.sourceKey);if(!document)throw new ConnectorBindingError('CONNECTOR_BINDING_INVALID');
    if(!this.client.withTransaction)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
    let completed=false,callbackError:unknown;
    try{
      return await this.client.withTransaction('record connector document binding',async tx=>{
        try{
          await tx.query("select set_config('statement_timeout','15000',true),set_config('lock_timeout','5000',true),set_config('idle_in_transaction_session_timeout','20000',true)");check();
          const scope={tenantId:actor.tenantId,corpusId:actor.corpusId},identity={...scope,actorId:actor.actorId,role:actor.role,accessMode:actor.accessMode,requestId,
            ...(actor.apiCredentialId?{apiCredentialId:actor.apiCredentialId}:{})};
          await tx.query('select public.rag_lock_knowledge_config($1,$2,false)',[scope.tenantId,scope.corpusId]);
          // Match handoff's config -> job -> authorization lock order. A current
          // unlocked authorization check precedes probing the requested job.
          await assertIngestionAuthorized(identity,tx);check();
          // Nested stores share this exact connection; only the outer owner may
          // COMMIT, so a rejected binding cannot leave a claimable upload job.
          const nested:PostgresQueryClient={query:(sql,args)=>tx.query(sql,args),withTransaction:async(_label,work)=>work(nested)};
          // Serialize this source before locking either upload job. Worker
          // handoff never takes this lock and keeps its config -> job order.
          await tx.query('select pg_advisory_xact_lock(hashtextextended($1,0))',[canonicalJson(['connector-binding',scope,document.logicalDocumentId])]);check();
          const heads=(await tx.query<{request_id:string;binding_digest:string;revision:string}>(`select request_id::text,binding_digest,revision::text from public.connector_document_binding_heads
            where tenant_id=$1 and corpus_id=$2 and logical_document_id=$3 for update`,[scope.tenantId,scope.corpusId,document.logicalDocumentId])).rows;
          if(heads.length>1)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
          const head=heads[0],versions=(await tx.query<VersionRow>(`select ${VERSION_FIELDS} from public.connector_document_binding_versions
            where tenant_id=$1 and corpus_id=$2 and request_id=$3::uuid`,[scope.tenantId,scope.corpusId,requestId])).rows;
          if(versions.length>1)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
          const existing=versions[0],prior=existing?versionReceipt(existing,requestId,true):null;
          let performedWithdrawal:Readonly<PublicationWithdrawalReceipt>|null=null;
          if(prior){
            if(prior.binding.logicalDocumentId!==document.logicalDocumentId||!head||head.request_id!==requestId||head.binding_digest!==prior.bindingDigest||head.revision!==prior.bindingRevision
              ||(expected?canonicalJson(expected)!==canonicalJson(prior.predecessor):prior.bindingRevision!=='1')
              ||(withdrawal?prior.withdrawal?.requestId!==withdrawal.requestId||prior.withdrawal.expectedRevision!==withdrawal.expectedRevision:prior.withdrawal!==null))throw new ConnectorMappingError('CONNECTOR_MAPPING_CONFLICT',requestId);
          }else if(expected){
            if(!head||head.request_id!==expected.requestId||head.binding_digest!==expected.bindingDigest||head.revision!==expected.bindingRevision)throw new ConnectorMappingError('CONNECTOR_MAPPING_CONFLICT',requestId);
            const rows=(await tx.query<VersionRow>(`select ${VERSION_FIELDS} from public.connector_document_binding_versions where tenant_id=$1 and corpus_id=$2 and request_id=$3::uuid`,[scope.tenantId,scope.corpusId,expected.requestId])).rows;
            if(rows.length!==1)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
            const previous=versionReceipt(rows[0],expected.requestId,false);
            if(previous.binding.logicalDocumentId!==document.logicalDocumentId||previous.bindingDigest!==expected.bindingDigest||previous.bindingRevision!==expected.bindingRevision)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
            if(previous.binding.actorId!==actor.actorId)throw new ConnectorBindingError('CONNECTOR_BINDING_FORBIDDEN');
            await tx.query('select id from public.ingestion_jobs where tenant_id=$1 and corpus_id=$2 and request_id=$3::uuid for update',[scope.tenantId,scope.corpusId,expected.requestId]);check();
            const old=await new PostgresIngestionJobStore(nested).get(scope,expected.requestId);check();
            if(!old)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
            if(old.actorId!==actor.actorId||old.accessMode!==actor.accessMode||old.apiCredentialId!==actor.apiCredentialId)throw new ConnectorBindingError('CONNECTOR_BINDING_FORBIDDEN');
            await assertIngestionAuthorized(old,tx,{lock:true});check();
            if(withdrawal){
              await assertPublicationLifecyclePostgresCapability(tx);check();
              const lifecycleScope={...createRetrievalScope({...scope,enforceIsolation:true}),documentId:old.documentId};
              const lifecycle=new PostgresPublicationLifecycleStore(tx);
              // Match the protocol's UUID lock before checking freshness. An
              // old receipt alone cannot fence a later reenable operation.
              await tx.query("select pg_advisory_xact_lock(hashtextextended('rag-publication-withdrawal:'||$1,0))",[withdrawal.requestId]);check();
              if(await lifecycle.readRequest({scope:lifecycleScope,requestId:withdrawal.requestId}))throw new ConnectorMappingError('CONNECTOR_MAPPING_CONFLICT',requestId);
              performedWithdrawal=await lifecycle.requestWithdrawal({scope:lifecycleScope,requestId:withdrawal.requestId,expectedRevision:withdrawal.expectedRevision,actorId:actor.actorId,action:'revoke'});check();
            }else{
              if(old.state==='prepared')throw new ConnectorMappingError('CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED',requestId);
              const queue=new PublicationRequestQueue(nested);
              for(const id of [old.id,old.requestId])if(await queue.state(id,{...scope,documentId:old.documentId})!=='not_observed')throw new ConnectorMappingError('CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED',requestId);
            }
            if(old.state!=='prepared')await new PostgresIngestionJobStore(nested).cancel(scope,expected.requestId);check();
          }else if(head)throw new ConnectorMappingError('CONNECTOR_MAPPING_CONFLICT',requestId);
          let accepted:Awaited<ReturnType<PostgresIngestionJobStore['accept']>>|null=null;
          if(upload){
            await assertPublicationQueuePostgresCapability(tx);check();
            const knowledge=await resolveKnowledgeConfig(scope,{client:tx});check();
            assertKnowledgeConfigPrecondition(knowledge,upload.expectedKnowledgeRevision);
            if(upload.expectedKnowledgeSnapshotDigest&&digest(canonicalJson(knowledgeConfigIdentity(knowledge)))!==upload.expectedKnowledgeSnapshotDigest)throw new ConnectorBindingError('CONNECTOR_BINDING_CONFIG_CHANGED');
            accepted=await new PostgresIngestionJobStore(nested).accept({...identity,scope,knowledge,filename:upload.filename,contentType:upload.contentType,
              expectedKnowledgeRevision:upload.expectedKnowledgeRevision,...(upload.expectedChunkHash?{expectedChunkHash:upload.expectedChunkHash}:{}),source:(async function*(){yield captured.sourceBytes;})(),signal});check();
          }
          await tx.query('select id from public.ingestion_jobs where tenant_id=$1 and corpus_id=$2 and request_id=$3::uuid for update',
            [scope.tenantId,scope.corpusId,requestId]);check();
          const candidate=await prepareConnectorIngestionBinding(captured,actor,{store:new PostgresIngestionJobStore(nested),
            authorize:async job=>{await assertIngestionAuthorized(job,tx,{lock:true});},resolveKnowledge:s=>resolveKnowledgeConfig(s,{client:tx})},{signal});check();
          const text=canonicalJson(binding(candidate)),hash=digest(text);
          let result;
          if(existing){
            if(existing.binding_digest!==hash||existing.binding_json!==text)throw new ConnectorMappingError('CONNECTOR_MAPPING_CONFLICT',requestId);
            result=versionReceipt(existing,requestId,true);
          }else{
            if(!expected){
              const anchor=await tx.query<Row>(`insert into public.connector_document_bindings(tenant_id,corpus_id,logical_document_id,request_id,binding_digest,binding_json)
                values($1,$2,$3,$4::uuid,$5,$6) on conflict do nothing returning binding_digest,binding_json`,[scope.tenantId,scope.corpusId,candidate.logicalDocumentId,requestId,hash,text]);check();
              if(anchor.rows.length!==1)throw new ConnectorMappingError('CONNECTOR_MAPPING_CONFLICT',requestId);
            }
            const revision=expected?(BigInt(expected.bindingRevision)+BigInt(1)).toString():'1';
            const rows=(await tx.query<VersionRow>(`insert into public.connector_document_binding_versions(tenant_id,corpus_id,logical_document_id,request_id,binding_digest,binding_json,revision,predecessor_request_id,predecessor_binding_digest,withdrawal_request_id,withdrawal_expected_revision,withdrawal_revision)
              values($1,$2,$3,$4::uuid,$5,$6,$7::bigint,$8::uuid,$9,$10::uuid,$11::bigint,$12::bigint) returning ${VERSION_FIELDS}`,[scope.tenantId,scope.corpusId,candidate.logicalDocumentId,requestId,hash,text,revision,expected?.requestId??null,expected?.bindingDigest??null,
              performedWithdrawal?.requestId??null,performedWithdrawal?.expectedRevision??null,performedWithdrawal?.withdrawalRevision??null])).rows;check();
            if(rows.length!==1)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
            const changed=expected?await tx.query(`update public.connector_document_binding_heads set request_id=$4::uuid,binding_digest=$5,revision=$6::bigint
              where tenant_id=$1 and corpus_id=$2 and logical_document_id=$3 and request_id=$7::uuid and binding_digest=$8 and revision=$9::bigint returning request_id`,
            [scope.tenantId,scope.corpusId,candidate.logicalDocumentId,requestId,hash,revision,expected.requestId,expected.bindingDigest,expected.bindingRevision])
              :await tx.query(`insert into public.connector_document_binding_heads(tenant_id,corpus_id,logical_document_id,request_id,binding_digest,revision)
                values($1,$2,$3,$4::uuid,$5,1) returning request_id`,[scope.tenantId,scope.corpusId,candidate.logicalDocumentId,requestId,hash]);check();
            if(changed.rows.length!==1)throw new ConnectorMappingError('CONNECTOR_MAPPING_CONFLICT',requestId);
            result=versionReceipt(rows[0],requestId,false);
          }
          check();completed=true;return {receipt:result,accepted};
        }catch(error){callbackError=error;throw error;}
      });
    }catch(error){
      if(completed)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNKNOWN',requestId);
      const cause=error&&typeof error==='object'&&!types.isProxy(error)?Object.getOwnPropertyDescriptor(error,'cause'):undefined;
      if(error===callbackError||cause&&'value' in cause&&cause.value===callbackError)throw safeError(callbackError,requestId);
      throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
    }
    }catch(error){throw safeError(error,failureRequestId);}
  }
  /** Reconcile the original request after unknown COMMIT; always reauthorize. */
  async get(requestId:string,context:RagSecurityContext){
    try{
    const actor=own(context);assertCapability(actor,'ingest');
    if(typeof requestId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId))throw new ConnectorBindingError('CONNECTOR_BINDING_INVALID');
    await assertIngestionAuthorized({...actor,requestId},this.client);
    const rows=(await this.client.query<VersionRow>(`select ${VERSION_FIELDS} from public.connector_document_binding_versions where tenant_id=$1 and corpus_id=$2 and request_id=$3::uuid`,
      [actor.tenantId,actor.corpusId,requestId])).rows;
    if(!rows.length)return null;
    if(rows.length!==1)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNAVAILABLE',requestId);
    const result=versionReceipt(rows[0],requestId,false);
    if(result.binding.actorId!==actor.actorId||result.binding.scope.tenantId!==actor.tenantId||result.binding.scope.corpusId!==actor.corpusId)throw new ConnectorBindingError('CONNECTOR_BINDING_FORBIDDEN');
    await assertIngestionAuthorized({...actor,requestId},this.client);
    return result;
    }catch(error){throw safeError(error,typeof requestId==='string'?requestId:'');}
  }
}
