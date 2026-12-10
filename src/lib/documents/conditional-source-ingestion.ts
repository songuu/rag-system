import {createHash} from 'node:crypto';
import {types} from 'node:util';
import {canonicalJson} from '../rag/eval/canonical-json';
import type {PostgresQueryClient} from '../postgres/client';
import {assertCapability,type RagSecurityContext} from '../security/request-context';
import {createRetrievalScope,stampDocumentScope} from '../security/retrieval-scope';
import {assertKnowledgeConfigPrecondition,knowledgeConfigIdentity,resolveKnowledgeConfig,type ResolvedKnowledgeConfig} from '../knowledge/config-resolver';
import {assertIngestionAuthorized,type IngestionAuthorizationIdentity} from './ingestion-authorization';
import {preparePublicationDocument} from './publication-preparation';
import {assertKnowledgePreparationAvailable} from './preparation-settings';
import {PostgresConnectorBindingStore,isConnectorMappingError,captureConnectorBindingPredecessor,captureConnectorReplacementWithdrawal,type ConnectorBindingPredecessor,type ConnectorReplacementWithdrawal} from './postgres-connector-binding-store';
import {isConnectorBindingError} from './connector-ingestion-binding';

export interface ConditionalSourceIngestionInput {observation:unknown;sourceKey:string;requestId:string;expectedKnowledgeRevision:string}
export interface ConditionalSourceReplacementInput extends ConditionalSourceIngestionInput {expected:ConnectorBindingPredecessor}
export interface ConditionalSourceWithdrawalReplacementInput extends ConditionalSourceReplacementInput {withdrawal:ConnectorReplacementWithdrawal}
export interface ConditionalSourceIngestionDependencies {
  authorize(identity:IngestionAuthorizationIdentity):Promise<void>;
  resolveKnowledge(scope:{tenantId:string;corpusId:string}):Promise<ResolvedKnowledgeConfig>;
  store:Pick<PostgresConnectorBindingStore,'acceptAndBind'>;
}
export interface ConditionalSourceReplacementDependencies extends ConditionalSourceIngestionDependencies {
  store:Pick<PostgresConnectorBindingStore,'acceptAndBind'|'acceptReplacement'>;
}
export interface ConditionalSourceWithdrawalReplacementDependencies extends ConditionalSourceReplacementDependencies {
  store:Pick<PostgresConnectorBindingStore,'acceptAndBind'|'acceptReplacement'|'acceptReplacementWithWithdrawal'>;
}
type Submission={kind:'first'}|{kind:'replace';store:Pick<PostgresConnectorBindingStore,'acceptReplacement'>}
  |{kind:'withdraw';store:Pick<PostgresConnectorBindingStore,'acceptReplacementWithWithdrawal'>};
export type ConditionalSourceFailure='INVALID'|'FORBIDDEN'|'PAUSED'|'CONFIG_CHANGED'|'SOURCE_CHANGED'|'CANCELLED'|'TIMEOUT'|'UNAVAILABLE';
const failures=new WeakSet<object>();
export class ConditionalSourceIngestionError extends Error{
  readonly code:string;readonly requestId:string;
  constructor(code:string,requestId:string,label:string){super(label+' ingestion did not complete: '+code);this.name='ConditionalSourceIngestionError';this.code=code;this.requestId=requestId;failures.add(this);}
}
export interface AdfProjectionEvidence {
  uploadedSource:'generated-adf-projection';originalBodyRetained:false;profile:string;pageId:string;spaceId:string;version:number;
  originalBodyDigest:string;originalBodyBytes:number;projectionDigest:string;omissions:readonly string[];
}
export interface ConditionalSourceRead {bytes:Buffer;filename:string;sourceDigest:string;observationDigest:string;sourceBindingDigest:string;sourceByteHash:string;projection?:AdfProjectionEvidence}
export interface ConditionalSourceSelection {
  observation:unknown;scope:{tenantId:string;corpusId:string};sourceKey:string;format:'text'|'pdf'|'docx';
  read(options:{fetch?:typeof fetch;signal?:AbortSignal}):Promise<ConditionalSourceRead>;
}
export interface ConditionalSourceAdapter<Schema extends string> {
  schemaVersion:Schema;timeoutMs:number;changedCode:string;
  capture(observation:unknown,sourceKey:unknown):ConditionalSourceSelection;
  error(code:ConditionalSourceFailure,requestId:string):ConditionalSourceIngestionError;
}
const own=<T>(value:T):T=>JSON.parse(canonicalJson(value));
const sha=(value:string)=>'sha256:'+createHash('sha256').update(value).digest('hex');

/** Server-only single-object intake. Neither an offline receipt nor an observed
 * digest grants source ACL authority; current source content is verified here. */
export function receiveConditionalSourceDocument<Schema extends string>(input:ConditionalSourceIngestionInput,context:RagSecurityContext,deps:ConditionalSourceIngestionDependencies,adapter:ConditionalSourceAdapter<Schema>,
  options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveDocument(input,context,deps,adapter,options);
}
/** Explicit CAS only: this path never opts into withdrawal of prepared/published predecessors. */
export function receiveConditionalSourceReplacement<Schema extends string>(input:ConditionalSourceReplacementInput,context:RagSecurityContext,deps:ConditionalSourceReplacementDependencies,adapter:ConditionalSourceAdapter<Schema>,
  options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveDocument(input,context,deps,adapter,options,{kind:'replace',store:deps.store});
}
/** Withdrawal is opt-in with a separate lifecycle CAS and request identity. */
export function receiveConditionalSourceReplacementWithWithdrawal<Schema extends string>(input:ConditionalSourceWithdrawalReplacementInput,context:RagSecurityContext,deps:ConditionalSourceWithdrawalReplacementDependencies,adapter:ConditionalSourceAdapter<Schema>,
  options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveDocument(input,context,deps,adapter,options,{kind:'withdraw',store:deps.store});
}
async function receiveDocument<Schema extends string>(input:ConditionalSourceIngestionInput|ConditionalSourceReplacementInput|ConditionalSourceWithdrawalReplacementInput,context:RagSecurityContext,deps:ConditionalSourceIngestionDependencies,adapter:ConditionalSourceAdapter<Schema>,
  options:{fetch?:typeof fetch;signal?:AbortSignal},submission:Submission={kind:'first'}){
  let requestId='',check=()=>{};let timer:ReturnType<typeof setTimeout>|undefined;
  const expires=performance.now()+adapter.timeoutMs;
  const fail=(code:ConditionalSourceFailure):never=>{throw adapter.error(code,requestId);};
  try{
    let captured:ConditionalSourceIngestionInput,actor:RagSecurityContext,selected:ConditionalSourceSelection,expected:ConnectorBindingPredecessor|undefined,withdrawal:ConnectorReplacementWithdrawal|undefined;
    try{
      captured=own(input);actor=own(context);
      const keys=['observation','sourceKey','requestId','expectedKnowledgeRevision',...(submission.kind!=='first'?['expected']:[]),...(submission.kind==='withdraw'?['withdrawal']:[])];
      if(!captured||Object.keys(captured).length!==keys.length||Object.keys(captured).some(key=>!keys.includes(key))
        ||typeof captured.requestId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(captured.requestId)
        ||typeof captured.expectedKnowledgeRevision!=='string'||!/^(legacy|[1-9][0-9]{0,18})$/.test(captured.expectedKnowledgeRevision))fail('INVALID');
      requestId=captured.requestId;
      if(submission.kind!=='first')expected=captureConnectorBindingPredecessor((captured as ConditionalSourceReplacementInput).expected,requestId);
      if(submission.kind==='withdraw')withdrawal=captureConnectorReplacementWithdrawal((captured as ConditionalSourceWithdrawalReplacementInput).withdrawal,requestId,expected?.requestId??'');
      selected=adapter.capture(captured.observation,captured.sourceKey);
    }catch{return fail('INVALID');}
    assertCapability(actor,'ingest');
    if(actor.tenantId!==selected.scope.tenantId||actor.corpusId!==selected.scope.corpusId)fail('FORBIDDEN');
    const caller=options.signal,providerFetch=options.fetch,deadline=new AbortController(),signal=AbortSignal.any([deadline.signal,...(caller?[caller]:[])]);
    timer=setTimeout(()=>deadline.abort(),adapter.timeoutMs);
    check=()=>{
      try{
        if(caller?.aborted)fail('CANCELLED');if(deadline.signal.aborted||performance.now()>=expires)fail('TIMEOUT');
        if(process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase()!=='active'||process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS!=='true')fail('PAUSED');
      }catch(error){if(typeof error==='object'&&error!==null&&failures.has(error))throw error;fail('UNAVAILABLE');}
    };check();
    const scope={tenantId:actor.tenantId,corpusId:actor.corpusId},identity={...scope,actorId:actor.actorId,accessMode:actor.accessMode,role:actor.role,requestId,
      ...(actor.apiCredentialId?{apiCredentialId:actor.apiCredentialId}:{})};
    const authorize=()=>deps.authorize({...identity});
    await authorize();check();
    const knowledge=own(await deps.resolveKnowledge(scope));check();
    if(knowledge.scope.tenantId!==scope.tenantId||knowledge.scope.corpusId!==scope.corpusId||!['active','legacy'].includes(knowledge.source))fail('CONFIG_CHANGED');
    assertKnowledgeConfigPrecondition(knowledge,captured.expectedKnowledgeRevision);
    const active=knowledge.source==='active'?knowledge.config:undefined;
    if(active)assertKnowledgePreparationAvailable(active);
    const snapshotDigest=sha(canonicalJson(knowledgeConfigIdentity(knowledge)));
    const source=await selected.read({fetch:providerFetch,signal});check();
    await authorize();check();
    const documentId='upload:'+requestId,metadata=stampDocumentScope({documentId,document_id:documentId,knowledgeConfig:knowledgeConfigIdentity(knowledge)},createRetrievalScope({...scope,enforceIsolation:true}),'external');
    const prepared=await preparePublicationDocument(source.bytes,source.filename,metadata,signal,active);check();
    await authorize();check();
    const contentType=selected.format==='text'?(/\.(md|markdown)$/i.test(source.filename)?'text/markdown':'text/plain'):selected.format==='pdf'?'application/pdf':'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const bindingInput={observation:selected.observation,sourceKey:selected.sourceKey,requestId,sourceBytes:source.bytes};
    const upload={filename:source.filename,contentType,expectedKnowledgeRevision:captured.expectedKnowledgeRevision,expectedKnowledgeSnapshotDigest:snapshotDigest,expectedChunkHash:prepared.chunkHash};
    let accepted:Awaited<ReturnType<PostgresConnectorBindingStore['acceptAndBind']>>;
    if(submission.kind==='withdraw'){
      if(!expected||!withdrawal)return fail('INVALID');
      accepted=await submission.store.acceptReplacementWithWithdrawal(bindingInput,actor,upload,expected,withdrawal,{signal,deadlineAt:expires});
    }else if(submission.kind==='replace'){
      if(!expected)return fail('INVALID');
      accepted=await submission.store.acceptReplacement(bindingInput,actor,upload,expected,{signal,deadlineAt:expires});
    }else accepted=await deps.store.acceptAndBind(bindingInput,actor,upload,{signal,deadlineAt:expires});
    // A successful or unknown COMMIT must never be relabelled as cancellation.
    return Object.freeze({schemaVersion:adapter.schemaVersion,status:'accepted',...(submission.kind!=='first'?{operation:submission.kind==='withdraw'?'replace-with-withdrawal' as const:'replace-before-publication' as const}:{}),sourceEvidence:Object.freeze({sourceDigest:source.sourceDigest,observationDigest:source.observationDigest,
      sourceBindingDigest:source.sourceBindingDigest,sourceByteHash:source.sourceByteHash,sourceBytes:source.bytes.length,
      ...(source.projection?{...source.projection,versionMatched:true,bodyDigestMatched:true}:{etagMatched:true,byteLengthMatched:true})}),
      preparation:Object.freeze({documentVersion:prepared.documentVersion,chunkHash:prepared.chunkHash,configurationDigest:prepared.configurationDigest,
        sourceTextHash:prepared.sourceTextHash,chunkCount:prepared.chunks.length,knowledgeSnapshotDigest:snapshotDigest}),binding:accepted.binding,ingestion:accepted.ingestion,
      handoffStatus:'accepted',sourceAclMapping:'unverified',publicationVerified:false,checkpointAdvanced:false,productionCapable:false});
  }catch(error){
    if(isConnectorMappingError(error)||isConnectorBindingError(error)||typeof error==='object'&&error!==null&&failures.has(error))throw error;
    check();
    const descriptor=error&&typeof error==='object'&&!types.isProxy(error)?Object.getOwnPropertyDescriptor(error,'code'):undefined;
    const code=descriptor&&'value' in descriptor?descriptor.value:undefined;
    if(['RAG_CAPABILITY_FORBIDDEN','RAG_CORPUS_FORBIDDEN','RAG_AUTH_REQUIRED'].includes(code))fail('FORBIDDEN');
    if(code==='KNOWLEDGE_CONFIG_CHANGED')fail('CONFIG_CHANGED');
    if(code===adapter.changedCode)fail('SOURCE_CHANGED');
    return fail('UNAVAILABLE');
  }finally{if(timer)clearTimeout(timer);}
}

/** Production dependencies are fixed to current PostgreSQL authority. */
export function createPostgresConditionalSourceDependencies(client:PostgresQueryClient):ConditionalSourceWithdrawalReplacementDependencies{
  return {authorize:async identity=>{await assertIngestionAuthorized(identity,client);},resolveKnowledge:scope=>resolveKnowledgeConfig(scope,{client}),store:new PostgresConnectorBindingStore(client)};
}
