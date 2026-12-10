import {createHash} from 'node:crypto';
import {PostgresQueryError,queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {KnowledgeConfigError} from '../knowledge/config-store';
import {assertExecutableKnowledgeConfig} from '../knowledge/config-schema';
import {assertKnowledgeConfigModelPolicy,resolveKnowledgeConfig} from '../knowledge/config-resolver';
import {PostgresKnowledgeConfigStore} from '../knowledge/postgres-config-store';
import {canonicalJsonSha256} from '../rag/eval/canonical-json';
import {RagSecurityError} from '../security/request-context';
import {RequestValidationError} from '../security/request-validation';
import {assertIngestionAuthorized} from './ingestion-authorization';
import {INGESTION_MAX_SOURCE_BYTES,INGESTION_SOURCE_CHUNK_BYTES,IngestionError,type IngestionJob} from './ingestion-job-store';
import {INGESTION_MANUAL_RETRY_MAX_DEPTH,INGESTION_RETRY_COPY_TIMEOUT_MS,IngestionRetryError,
  parseIngestionRetryIdentity,type AcceptIngestionRetryInput,type ReadIngestionRetryInput,
  type IngestionRetryReceipt,type IngestionRetryStore} from './ingestion-retry';
import {acceptIngestionInTransaction,readAcceptedIngestionJob,readIngestionJobRow,readIngestionKnowledge} from './postgres-ingestion-job-store';
import {projectIngestionRetryEligibility,type IngestionRetryEligibility,type IngestionRetryEligibilityInput,
  type IngestionRetryEligibilityReason} from './ingestion-retry-eligibility';

type Row=Record<string,unknown>;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PARENT=`select j.*,u.byte_size as source_bytes,u.chunk_count as source_chunks,u.raw_sha256 as source_sha256
  from public.ingestion_jobs j left join public.ingestion_uploads u on u.upload_id=j.upload_id
  where j.tenant_id=$1 and j.corpus_id=$2 and j.request_id=$3::uuid`;

/** Manual recovery creates a distinct accepted source; failed jobs are never leased or reset. */
export class PostgresIngestionRetryStore implements IngestionRetryStore {
  private readonly client:PostgresQueryClient;
  private readonly env:NodeJS.ProcessEnv;
  private readonly now:()=>number;
  constructor(client:PostgresQueryClient,options:{env?:NodeJS.ProcessEnv;now?:()=>number}={}){
    if(!client)throw unavailable();this.client=client;this.env=options.env??process.env;this.now=options.now??(()=>performance.now());
  }

  async acceptRetry(value:AcceptIngestionRetryInput):Promise<IngestionRetryReceipt>{
    const input=validate(value);
    let knowledge:IngestionJob['knowledge'];
    try{knowledge=readIngestionKnowledge(value.knowledge,input);}
    catch(cause){throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID',cause);}
    const signal=value.signal,started=this.now();
    const check=()=>{
      if(signal?.aborted)throw new IngestionRetryError('INGESTION_RETRY_CANCELLED');
      if(this.now()-started>=INGESTION_RETRY_COPY_TIMEOUT_MS)throw unavailable();
    };
    return this.transaction('accept manual ingestion retry',async tx=>{
      check();
      await db(tx,'select public.rag_lock_knowledge_config($1,$2,false)',[input.tenantId,input.corpusId]);
      const parent=await this.authorizedParent(tx,input,true);
      const existing=await this.findReceipt(tx,input,parent,true);
      if(existing){check();return existing;}
      const children=await db<Row>(tx,`select retry_request_id from public.ingestion_manual_retries
        where tenant_id=$1 and corpus_id=$2 and parent_request_id=$3::uuid`,[input.tenantId,input.corpusId,input.parentRequestId]);
      if(children.rows.length)throw new IngestionRetryError('INGESTION_RETRY_CONFLICT');
      const collision=await db<Row>(tx,PARENT,[input.tenantId,input.corpusId,input.retryRequestId]);
      if(collision.rows.length)throw new IngestionRetryError('INGESTION_RETRY_CONFLICT');
      if(parent.status!=='failed'||parent.lease_token!==null||parent.lease_expires_at!==null)throw ineligible();
      const lineage=await db<Row>(tx,`select root_request_id,depth from public.ingestion_manual_retries
        where tenant_id=$1 and corpus_id=$2 and retry_request_id=$3::uuid`,[input.tenantId,input.corpusId,input.parentRequestId]);
      if(lineage.rows.length>1)throw unavailable();
      const rootRequestId=lineage.rows.length?String(lineage.rows[0].root_request_id):input.parentRequestId;
      const depth=lineage.rows.length?Number(lineage.rows[0].depth)+1:1;
      if(!UUID.test(rootRequestId)||!Number.isInteger(depth)||depth<1)throw unavailable();
      if(depth>INGESTION_MANUAL_RETRY_MAX_DEPTH)throw new IngestionRetryError('INGESTION_RETRY_LIMIT');
      let job:IngestionJob;
      try{job=readIngestionJobRow(parent);}catch(cause){throw new IngestionRetryError('INGESTION_RETRY_SOURCE_UNAVAILABLE',{cause});}
      if(!sameKnowledge(job.knowledge,knowledge))throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');
      const state=await new PostgresKnowledgeConfigStore(tx).getState(input);
      if((state.active?.revision??null)!==knowledge.revision||state.active&&(
        state.active.configDigest!==knowledge.configDigest||state.active.indexFingerprint!==knowledge.indexFingerprint)){
        throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');
      }
      assertExecutableKnowledgeConfig(knowledge.config);
      assertKnowledgeConfigModelPolicy(knowledge.config,this.env);
      await assertNotBlocked(tx,input,parent);
      await assertSourceShape(tx,parent,job);
      check();
      const intentDigest=retryDigest(input,parent,job);
      const source=copyRetainedSource(tx,parent,job,check);
      const accepted=await acceptIngestionInTransaction(tx,{
        scope:{tenantId:input.tenantId,corpusId:input.corpusId},requestId:input.retryRequestId,
        filename:job.filename,contentType:job.contentType,actorId:input.actorId,accessMode:input.accessMode,
        role:input.role,...(input.apiCredentialId===undefined?{}:{apiCredentialId:input.apiCredentialId}),
        ...(job.expectedChunkHash===null?{}:{expectedChunkHash:job.expectedChunkHash}),knowledge:job.knowledge,
        documentMetadata:job.documentMetadata,source,
      });
      if(accepted.replayed)throw new IngestionRetryError('INGESTION_RETRY_CONFLICT');
      check();
      await db(tx,`insert into public.ingestion_manual_retries
        (tenant_id,corpus_id,parent_request_id,retry_request_id,root_request_id,depth,intent_digest)
        values($1,$2,$3::uuid,$4::uuid,$5::uuid,$6,$7)`,
      [input.tenantId,input.corpusId,input.parentRequestId,input.retryRequestId,rootRequestId,depth,intentDigest]);
      await this.authorize(tx,input);
      await assertNotBlocked(tx,input,parent);
      check();
      return {...inputIdentity(input),rootRequestId,depth,job:accepted.job,replayed:false};
    },input,true);
  }

  async getRetry(value:ReadIngestionRetryInput):Promise<IngestionRetryReceipt|null>{
    const input=validate(value);
    return this.transaction('read manual ingestion retry',async tx=>{
      const parent=await this.authorizedParent(tx,input,false);
      return this.findReceipt(tx,input,parent,false);
    },input,false);
  }

  /** Admission advice is read-only. It cannot establish the retained bytes' SHA or a commit outcome. */
  async getEligibility(value:IngestionRetryEligibilityInput):Promise<IngestionRetryEligibility>{
    const input=validateSubject(value);
    const result=(reason:IngestionRetryEligibilityReason)=>projectIngestionRetryEligibility(input.parentRequestId,reason);
    return this.transaction('inspect manual ingestion retry eligibility',async tx=>{
      await db(tx,'select public.rag_lock_knowledge_config($1,$2,false)',[input.tenantId,input.corpusId]);
      const parent=await this.authorizedParent(tx,input,true);
      const children=await db<Row>(tx,`select retry_request_id from public.ingestion_manual_retries
        where tenant_id=$1 and corpus_id=$2 and parent_request_id=$3::uuid`,[input.tenantId,input.corpusId,input.parentRequestId]);
      if(children.rows.length>1)throw unavailable();
      if(children.rows.length){
        const retryRequestId=children.rows[0].retry_request_id;
        if(typeof retryRequestId!=='string'||!UUID.test(retryRequestId)||retryRequestId===input.parentRequestId)throw unavailable();
        const receipt=await this.findReceipt(tx,{...input,retryRequestId},parent,false);
        if(!receipt)throw unavailable();
        return projectIngestionRetryEligibility(input.parentRequestId,'ALREADY_RETRIED',{
          retryRequestId:receipt.retryRequestId,rootRequestId:receipt.rootRequestId,depth:receipt.depth,
          ingestionState:receipt.job.state,createdAt:receipt.job.createdAt,
        });
      }
      if(this.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase()!=='active'||this.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS!=='true')return result('INTAKE_PAUSED');
      if(parent.status!=='failed')return result('NOT_FAILED');
      if(parent.lease_token!==null||parent.lease_expires_at!==null)return result('NOT_ELIGIBLE');
      const lineage=await db<Row>(tx,`select root_request_id,depth from public.ingestion_manual_retries
        where tenant_id=$1 and corpus_id=$2 and retry_request_id=$3::uuid`,[input.tenantId,input.corpusId,input.parentRequestId]);
      if(lineage.rows.length>1)throw unavailable();
      if(lineage.rows.length){
        const {root_request_id,depth}=lineage.rows[0];
        if(typeof root_request_id!=='string'||!UUID.test(root_request_id)||!Number.isInteger(Number(depth))||Number(depth)<1||Number(depth)>INGESTION_MANUAL_RETRY_MAX_DEPTH)throw unavailable();
        if(Number(depth)===INGESTION_MANUAL_RETRY_MAX_DEPTH)return result('LIMIT_REACHED');
      }
      let job:IngestionJob;
      try{job=readIngestionJobRow(parent);}catch{return result('SOURCE_UNAVAILABLE');}
      let knowledge:IngestionJob['knowledge'];
      try{knowledge=await resolveKnowledgeConfig(input,{client:tx,env:this.env});}
      catch(error){
        if(error instanceof RequestValidationError&&error.code==='MODEL_NOT_ALLOWED')return result('MODEL_NOT_ALLOWED');
        if(error instanceof KnowledgeConfigError&&error.code==='KNOWLEDGE_CONFIG_UNAVAILABLE')throw error;
        throw unavailable(error);
      }
      if(!sameKnowledge(job.knowledge,knowledge))return result('CONFIGURATION_CHANGED');
      try{assertExecutableKnowledgeConfig(knowledge.config);}
      catch(error){if(error instanceof KnowledgeConfigError&&error.code==='KNOWLEDGE_CONFIG_UNSUPPORTED')return result('NOT_ELIGIBLE');throw unavailable(error);}
      try{assertKnowledgeConfigModelPolicy(knowledge.config,this.env);}
      catch(error){if(error instanceof RequestValidationError&&error.code==='MODEL_NOT_ALLOWED')return result('MODEL_NOT_ALLOWED');throw unavailable(error);}
      try{await assertNotBlocked(tx,input,parent);}
      catch(error){if(error instanceof IngestionRetryError&&error.code==='INGESTION_RETRY_NOT_ELIGIBLE')return result('NOT_ELIGIBLE');throw error;}
      try{await assertSourceShape(tx,parent,job);}
      catch(error){if(error instanceof IngestionRetryError&&error.code==='INGESTION_RETRY_SOURCE_UNAVAILABLE')return result('SOURCE_UNAVAILABLE');throw error;}
      return result('AVAILABLE');
    },input,false);
  }

  private async authorizedParent(tx:PostgresQueryClient,input:IngestionRetryEligibilityInput,lock:boolean):Promise<Row>{
    const result=await db<Row>(tx,PARENT+(lock?' for update of j':''),[input.tenantId,input.corpusId,input.parentRequestId]);
    if(result.rows.length>1)throw unavailable();
    const parent=result.rows[0];
    if(!parent||parent.actor_id!==input.actorId||parent.access_mode!==input.accessMode)throw new IngestionRetryError('INGESTION_RETRY_NOT_FOUND');
    // A membership may narrow after the route resolved its context. Capture
    // the locked least role for the new job without rebinding prior receipts.
    input.role=await this.authorize(tx,input);return parent;
  }
  private authorize(tx:PostgresQueryClient,input:IngestionRetryEligibilityInput&{retryRequestId?:string}){
    return assertIngestionAuthorized({...input,requestId:input.retryRequestId??input.parentRequestId},tx,{lock:true,env:this.env});
  }
  private async findReceipt(tx:PostgresQueryClient,input:ReadIngestionRetryInput,parent:Row,write:boolean):Promise<IngestionRetryReceipt|null>{
    const result=await db<Row>(tx,`select parent_request_id,retry_request_id,root_request_id,depth,intent_digest
      from public.ingestion_manual_retries where tenant_id=$1 and corpus_id=$2 and retry_request_id=$3::uuid`,
    [input.tenantId,input.corpusId,input.retryRequestId]);
    if(result.rows.length>1)throw unavailable();
    if(!result.rows.length)return null;
    const row=result.rows[0];
    if(row.parent_request_id!==input.parentRequestId){if(write)throw new IngestionRetryError('INGESTION_RETRY_CONFLICT');return null;}
    if(row.retry_request_id!==input.retryRequestId||typeof row.root_request_id!=='string'||!UUID.test(row.root_request_id)
      ||!Number.isInteger(Number(row.depth))||Number(row.depth)<1||Number(row.depth)>INGESTION_MANUAL_RETRY_MAX_DEPTH
      ||typeof row.intent_digest!=='string'||!/^sha256:[0-9a-f]{64}$/.test(row.intent_digest))throw unavailable();
    const child=await db<Row>(tx,PARENT,[input.tenantId,input.corpusId,input.retryRequestId]);
    if(child.rows.length!==1||child.rows[0].actor_id!==parent.actor_id||child.rows[0].access_mode!==parent.access_mode)throw unavailable();
    const job=await readAcceptedIngestionJob(tx,String(child.rows[0].id));
    return {...inputIdentity(input),rootRequestId:row.root_request_id,depth:Number(row.depth),job,replayed:true};
  }

  private async transaction<T>(operation:string,work:(tx:PostgresQueryClient)=>Promise<T>,input:IngestionRetryEligibilityInput&{retryRequestId?:string},write:boolean):Promise<T>{
    if(!this.client.withTransaction)throw unavailable();
    let callbackFailed=false,callbackFailure:unknown,callbackSucceeded=false;
    try{return await this.client.withTransaction(operation,async tx=>{
      await db(tx,"select set_config('statement_timeout','15000',true),set_config('lock_timeout','5000',true),set_config('idle_in_transaction_session_timeout',$1,true)",
        [write?'150000':'20000']);
      try{const result=await work(tx);callbackSucceeded=true;return result;}
      catch(error){callbackFailed=true;callbackFailure=error;throw error;}
    });}catch(error){
      const exact=callbackFailed&&(error===callbackFailure||error instanceof PostgresQueryError&&error.cause===callbackFailure);
      if(exact){
        if(callbackFailure instanceof IngestionRetryError||callbackFailure instanceof KnowledgeConfigError
          ||callbackFailure instanceof RagSecurityError||callbackFailure instanceof RequestValidationError)throw callbackFailure;
        if(callbackFailure instanceof IngestionError&&callbackFailure.code==='INGESTION_CONFLICT')throw new IngestionRetryError('INGESTION_RETRY_CONFLICT');
      }
      if(callbackSucceeded&&write)throw new IngestionRetryError('INGESTION_RETRY_UNKNOWN',{parentRequestId:input.parentRequestId,retryRequestId:input.retryRequestId,cause:error});
      throw unavailable(error);
    }
  }
}

function validate(value:ReadIngestionRetryInput):ReadIngestionRetryInput{
  const subject=validateSubject(value);
  const identity=parseIngestionRetryIdentity(inputIdentity(value));
  return {...subject,...identity};
}
function validateSubject(value:IngestionRetryEligibilityInput):IngestionRetryEligibilityInput{
  if(!value||typeof value!=='object'||typeof value.parentRequestId!=='string'||!UUID.test(value.parentRequestId))throw invalid();
  if(![value.tenantId,value.corpusId].every(v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v))
    ||typeof value.actorId!=='string'||!value.actorId||value.actorId!==value.actorId.trim()||value.actorId.length>256||/[\u0000-\u001f\u007f]/.test(value.actorId)
    ||!['oidc','local-dev','single-tenant-token'].includes(value.accessMode)||!['member','admin','owner'].includes(value.role)
    ||value.apiCredentialId!==undefined&&(typeof value.apiCredentialId!=='string'||!UUID.test(value.apiCredentialId)))throw invalid();
  return {tenantId:value.tenantId,corpusId:value.corpusId,actorId:value.actorId,accessMode:value.accessMode,role:value.role,parentRequestId:value.parentRequestId.toLowerCase(),
    ...(value.apiCredentialId===undefined?{}:{apiCredentialId:value.apiCredentialId.toLowerCase()})};
}
function sameKnowledge(a:IngestionJob['knowledge'],b:IngestionJob['knowledge']){
  return a.source===b.source&&a.revision===b.revision&&a.configDigest===b.configDigest&&a.indexFingerprint===b.indexFingerprint;
}
function retryDigest(input:ReadIngestionRetryInput,parent:Row,job:IngestionJob){
  return 'sha256:'+canonicalJsonSha256(['ingestion-manual-retry/v1',input.tenantId,input.corpusId,input.actorId,input.accessMode,
    parent.id,input.parentRequestId,input.retryRequestId,job.sourceSha256,job.sourceBytes,job.sourceChunks,
    job.filename,job.contentType,job.expectedChunkHash,job.documentMetadata??{},
    job.knowledge.source,job.knowledge.revision,job.knowledge.configDigest,job.knowledge.indexFingerprint]);
}
async function assertNotBlocked(tx:PostgresQueryClient,input:IngestionRetryEligibilityInput,parent:Row){
  const result=await db<{blocked:unknown}>(tx,'select public.rag_ingestion_retry_blocked($1,$2,$3::uuid) as blocked',[input.tenantId,input.corpusId,parent.id]);
  if(result.rows.length!==1||typeof result.rows[0].blocked!=='boolean')throw unavailable();
  if(result.rows[0].blocked)throw ineligible();
}
async function assertSourceShape(tx:PostgresQueryClient,parent:Row,job:IngestionJob){
  const result=await db<Row>(tx,`select count(*)::text as chunk_count,coalesce(sum(octet_length(data)),0)::text as byte_size,
    min(chunk_index) as first_index,max(chunk_index) as last_index from public.ingestion_upload_chunks where upload_id=$1::uuid`,[parent.upload_id]);
  const row=result.rows[0];
  if(result.rows.length!==1||!row||Number(row.chunk_count)!==job.sourceChunks||Number(row.byte_size)!==job.sourceBytes
    ||Number(row.first_index)!==0||Number(row.last_index)!==job.sourceChunks-1)throw sourceUnavailable();
}
async function* copyRetainedSource(tx:PostgresQueryClient,parent:Row,job:IngestionJob,check:()=>void):AsyncIterable<Uint8Array>{
  const hash=createHash('sha256');let bytes=0;
  for(let index=0;index<job.sourceChunks;index++){
    check();
    const result=await db<Row>(tx,`select c.chunk_index,c.data from public.ingestion_upload_chunks c
      join public.ingestion_jobs j on j.upload_id=c.upload_id where j.id=$1::uuid and j.tenant_id=$2 and j.corpus_id=$3
      and j.status='failed' and j.lease_token is null and j.lease_expires_at is null and c.chunk_index=$4`,
    [parent.id,job.tenantId,job.corpusId,index]);
    check();const row=result.rows[0];
    if(result.rows.length!==1||Number(row?.chunk_index)!==index||!(row?.data instanceof Uint8Array))throw sourceUnavailable();
    const chunk=row.data;
    const expected=Math.min(INGESTION_SOURCE_CHUNK_BYTES,job.sourceBytes-bytes);
    if(chunk.byteLength!==expected||chunk.byteLength<1||chunk.byteLength>INGESTION_SOURCE_CHUNK_BYTES)throw sourceUnavailable();
    bytes+=chunk.byteLength;if(bytes>INGESTION_MAX_SOURCE_BYTES||bytes>job.sourceBytes)throw sourceUnavailable();
    hash.update(chunk);yield chunk;check();
  }
  if(bytes!==job.sourceBytes||'sha256:'+hash.digest('hex')!==job.sourceSha256)throw sourceUnavailable();
  check();
}
const inputIdentity=(input:ReadIngestionRetryInput)=>({parentRequestId:input.parentRequestId,retryRequestId:input.retryRequestId});
const db=<T=Row>(client:PostgresQueryClient,sql:string,values:unknown[])=>queryPostgres<T>(client,sql,values,'manual ingestion retry storage');
const invalid=()=>new IngestionRetryError('INGESTION_RETRY_INVALID');
const unavailable=(cause?:unknown)=>new IngestionRetryError('INGESTION_RETRY_UNAVAILABLE',{cause});
const ineligible=()=>new IngestionRetryError('INGESTION_RETRY_NOT_ELIGIBLE');
const sourceUnavailable=()=>new IngestionRetryError('INGESTION_RETRY_SOURCE_UNAVAILABLE');
