import {createHash} from 'node:crypto';
import {types} from 'node:util';
import {canonicalJson} from '../rag/eval/canonical-json';
import {assertCapability,type RagSecurityContext} from '../security/request-context';
import {knowledgeConfigIdentity,resolveKnowledgeConfig,type ResolvedKnowledgeConfig} from '../knowledge/config-resolver';
import type {PostgresQueryClient} from '../postgres/client';
import {assertIngestionAuthorized,type IngestionAuthorizationIdentity} from './ingestion-authorization';
import {PostgresIngestionJobStore} from './postgres-ingestion-job-store';
import {INGESTION_PREVIEW_MAX_BYTES,type IngestionJobStore,type IngestionScope} from './ingestion-job-store';
import {createConnectorDocumentIdentities} from './connector-document-identity';
import {captureS3Observation} from './s3-connector';
import {captureWebDavObservation} from './webdav-connector';

type Code='CONNECTOR_BINDING_INVALID'|'CONNECTOR_BINDING_FORBIDDEN'|'CONNECTOR_BINDING_NOT_FOUND'|'CONNECTOR_BINDING_JOB_INVALID'
  |'CONNECTOR_BINDING_SOURCE_MISMATCH'|'CONNECTOR_BINDING_CONFIG_CHANGED'|'CONNECTOR_BINDING_CANCELLED'|'CONNECTOR_BINDING_UNAVAILABLE';
const bindingErrors=new WeakSet<object>();
export class ConnectorBindingError extends Error {
  readonly code:Code;
  constructor(code:Code){super('Connector ingestion binding preflight failed: '+code);this.name='ConnectorBindingError';this.code=code;bindingErrors.add(this);}
}
// Error classification must not walk caller-controlled prototype chains.
const isBindingError=(value:unknown):value is ConnectorBindingError=>typeof value==='object'&&value!==null&&bindingErrors.has(value);
export {isBindingError as isConnectorBindingError};
export interface ConnectorBindingInput {observation:unknown;sourceKey:string;requestId:string;sourceBytes:Uint8Array}
interface Dependencies {
  store:Pick<IngestionJobStore,'get'>;
  authorize(identity:IngestionAuthorizationIdentity):Promise<void>;
  resolveKnowledge(scope:IngestionScope):Promise<ResolvedKnowledgeConfig>;
}
function fail(code:Code):never{throw new ConnectorBindingError(code);}
const hash=(bytes:Uint8Array|string)=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const own=<T>(value:T):T=>JSON.parse(canonicalJson(value));

/** Own all caller data before waiting for a transaction or another authority. */
export function captureConnectorBindingInput(input:ConnectorBindingInput):ConnectorBindingInput & {sourceBytes:Buffer}{
  try{
    if(!input||types.isProxy(input))fail('CONNECTOR_BINDING_INVALID');
    const descriptors=Object.getOwnPropertyDescriptors(input);
    const selected=Object.fromEntries(['observation','sourceKey','requestId','sourceBytes'].map(key=>{const descriptor=descriptors[key];if(!descriptor||!('value' in descriptor))fail('CONNECTOR_BINDING_INVALID');return [key,descriptor.value];})) as unknown as ConnectorBindingInput;
    const source=selected.sourceBytes;
    if(!uuid(selected.requestId)||types.isProxy(source)||!types.isUint8Array(source))fail('CONNECTOR_BINDING_INVALID');
    const prototype=Object.getPrototypeOf(Uint8Array.prototype),read=(key:string)=>Object.getOwnPropertyDescriptor(prototype,key)!.get!.call(source);
    const length=read('byteLength');if(length<1||length>INGESTION_PREVIEW_MAX_BYTES)fail('CONNECTOR_BINDING_INVALID');
    return {observation:own(selected.observation),sourceKey:selected.sourceKey,requestId:selected.requestId,
      sourceBytes:Buffer.from(new Uint8Array(read('buffer'),read('byteOffset'),length))};
  }catch(error){if(isBindingError(error))throw error;return fail('CONNECTOR_BINDING_INVALID');}
}

/** Read-only candidate. A writer must recheck authority/config/job under its transaction locks. */
export async function prepareConnectorIngestionBinding(input:ConnectorBindingInput,context:RagSecurityContext,deps:Dependencies,options:{signal?:AbortSignal}={}){
  let check=()=>{};
  try{
    const signal=options.signal;
    check=()=>{
      let aborted;
      try{aborted=signal?.aborted;}catch{fail('CONNECTOR_BINDING_UNAVAILABLE');}
      if(aborted)fail('CONNECTOR_BINDING_CANCELLED');
    };
    check();let actor:RagSecurityContext,manifest:ReturnType<typeof createConnectorDocumentIdentities>,bytes:Buffer,requestId:string;
    let selected:ConnectorBindingInput;
    try{
      const captured=captureConnectorBindingInput(input);selected=captured;
      actor=own(context);const observation=selected.observation;manifest=createConnectorDocumentIdentities(observation);
      requestId=selected.requestId;bytes=captured.sourceBytes;
      if(manifest.provider==='s3'){
        const entry=captureS3Observation(observation).entries.find(row=>row.key===selected.sourceKey);
        if(entry?.kind==='object'&&entry.size!==bytes.length)fail('CONNECTOR_BINDING_SOURCE_MISMATCH');
      }else if(manifest.provider==='webdav'){
        const entry=captureWebDavObservation(observation).entries.find(row=>row.href===selected.sourceKey);
        if(entry?.kind==='file'&&entry.contentLength!==bytes.length)fail('CONNECTOR_BINDING_SOURCE_MISMATCH');
      }
    }catch(error){if(isBindingError(error))throw error;return fail('CONNECTOR_BINDING_INVALID');}
    assertCapability(actor,'ingest');
    if(!actor.actorId||!['oidc','single-tenant-token','local-dev'].includes(actor.accessMode)
      ||actor.tenantId!==manifest.scope.tenantId||actor.corpusId!==manifest.scope.corpusId)fail('CONNECTOR_BINDING_FORBIDDEN');
    const document=manifest.documents.find(row=>row.sourceKey===selected.sourceKey);if(!document)fail('CONNECTOR_BINDING_INVALID');
    const scope=Object.freeze({...manifest.scope}),sourceSha256=hash(bytes),sourceBytes=bytes.length;
    const get=deps.store.get.bind(deps.store),authorize=deps.authorize.bind(deps),resolveKnowledge=deps.resolveKnowledge.bind(deps);
    const identity={...scope,actorId:actor.actorId,role:actor.role,accessMode:actor.accessMode,requestId,
      ...(actor.apiCredentialId?{apiCredentialId:actor.apiCredentialId}:{})};
    await authorize({...identity});check();
    const found=await get({...scope},requestId);check();if(!found)fail('CONNECTOR_BINDING_NOT_FOUND');
    const job=own(found);
    if(job.tenantId!==scope.tenantId||job.corpusId!==scope.corpusId||job.actorId!==actor.actorId||job.accessMode!==actor.accessMode
      ||job.apiCredentialId!==actor.apiCredentialId||job.requestId!==requestId||job.documentId!=='upload:'+requestId||!uuid(job.id)
      ||!['queued','running','prepared'].includes(job.state))fail('CONNECTOR_BINDING_JOB_INVALID');
    if(job.sourceSha256!==sourceSha256||job.sourceBytes!==sourceBytes)fail('CONNECTOR_BINDING_SOURCE_MISMATCH');
    const current=own(await resolveKnowledge({...scope}));check();
    if(job.knowledge.scope.tenantId!==scope.tenantId||job.knowledge.scope.corpusId!==scope.corpusId
      ||current.scope.tenantId!==scope.tenantId||current.scope.corpusId!==scope.corpusId
      ||canonicalJson(knowledgeConfigIdentity(job.knowledge))!==canonicalJson(knowledgeConfigIdentity(current)))fail('CONNECTOR_BINDING_CONFIG_CHANGED');
    await authorize({...identity,role:job.role});check();
    const base={schemaVersion:'connector-ingestion-binding-candidate/v1',scope,actorId:actor.actorId,
      logicalDocumentId:document.logicalDocumentId,documentId:job.documentId,requestId,jobId:job.id,ingestionState:job.state,
      sourceIdentityDigest:manifest.sourceIdentityDigest,observedSourceDigest:manifest.observedSourceDigest,observationDigest:manifest.observationDigest,
      observedMetadataDigest:document.observedMetadataDigest,sourceSha256,sourceBytes,knowledgeSnapshotDigest:hash(canonicalJson(knowledgeConfigIdentity(current))),
      sourceVerification:'caller-bytes-match-accepted-upload',sourceAclMapping:'unverified',currentAuthorizationChecked:true,currentKnowledgeChecked:true,
      mappingStatus:'candidate',transactionRecheckRequired:true,persistenceVerified:false,queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    return Object.freeze({...base,candidateDigest:hash(canonicalJson(base))});
  }catch(error){
    check();if(isBindingError(error))throw error;
    const code=error&&typeof error==='object'&&!types.isProxy(error)?Object.getOwnPropertyDescriptor(error,'code'):undefined;
    if(code&&'value' in code&&typeof code.value==='string'&&['RAG_CAPABILITY_FORBIDDEN','RAG_CORPUS_FORBIDDEN','RAG_AUTH_REQUIRED'].includes(code.value))fail('CONNECTOR_BINDING_FORBIDDEN');
    return fail('CONNECTOR_BINDING_UNAVAILABLE');
  }
}

/** Current PostgreSQL authorities, with no mapping write or T05 submission. */
export function createPostgresConnectorBindingPreflight(client:PostgresQueryClient){
  const deps:Dependencies={store:new PostgresIngestionJobStore(client),authorize:async identity=>{await assertIngestionAuthorized(identity,client);},
    resolveKnowledge:scope=>resolveKnowledgeConfig(scope,{client})};
  return (input:ConnectorBindingInput,context:RagSecurityContext,options:{signal?:AbortSignal}={})=>prepareConnectorIngestionBinding(input,context,deps,options);
}
