import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
const actual=path=>new URL('../../../../lib/'+path,import.meta.url).href;
const knowledgeErrorsUrl=actual('knowledge/config-store.ts'),ingestionErrorsUrl=actual('documents/ingestion-job-store.ts');
const id='7c4c948a-c77d-4bb1-a702-27949fc7bf99',internalId='f5692208-69e5-4bfd-9b78-82b2f266b6b7',retryId='c00ae5e5-be11-4fa8-a120-f66cc573676a';
const mocks={
  '@/lib/postgres/client':`export function getPostgresClient(){return globalThis.publicationStatusClient;}`,
  '@/lib/documents/publication-reader-capability':`export async function assertPublicationQueuePostgresCapability(){globalThis.publicationStatusCalls.push('capability');}
    export async function assertIngestionRetryPostgresCapability(){globalThis.publicationStatusCalls.push('retry-capability');}`,
  '@/lib/documents/publication-request-queue':`export class PublicationRequestQueue {async result(id,scope){globalThis.publicationStatusCalls.push(['queue',id,scope]);return globalThis.publicationStatusResult;}}`,
  '@/lib/documents/postgres-ingestion-job-store':`export class PostgresIngestionJobStore {
    async accept(input){globalThis.publicationStatusCalls.push(['accept',input]);if(globalThis.publicationPostFailure)throw globalThis.publicationPostFailure;
      const chunks=[];for await(const chunk of input.source)chunks.push(Buffer.from(chunk));globalThis.publicationReceivedSource=Buffer.concat(chunks);
      return {job:{id:${JSON.stringify(internalId)},requestId:input.requestId,documentId:'upload:'+input.requestId,state:'queued'},replayed:globalThis.publicationReplay??false};}
    async get(scope,id){globalThis.publicationStatusCalls.push(['ingestion-get',scope,id]);if(globalThis.publicationGetFailure)throw globalThis.publicationGetFailure;return globalThis.publicationIngestionJob;}
    async cancel(scope,id){globalThis.publicationStatusCalls.push(['cancel',scope,id]);if(globalThis.publicationPostFailure)throw globalThis.publicationPostFailure;return globalThis.publicationIngestionJob;}}
  `,
  '@/lib/documents/ingestion-upload':`export {receiveIngestionUpload} from ${JSON.stringify(actual('documents/ingestion-upload.ts'))};`,
  '@/lib/documents/ingestion-retry':`export {IngestionRetryError,ingestionRetryFailure} from ${JSON.stringify(actual('documents/ingestion-retry.ts'))};`,
  '@/lib/documents/ingestion-retry-eligibility':`export {parseIngestionRetryEligibilityQuery,parseIngestionRetryEligibility} from ${JSON.stringify(actual('documents/ingestion-retry-eligibility.ts'))};`,
  '@/lib/documents/ingestion-retry-http':`export {acceptIngestionRetryRequest,readIngestionRetryRequest} from ${JSON.stringify(actual('documents/ingestion-retry-http.ts'))};`,
  '@/lib/documents/postgres-ingestion-retry-store':`export class PostgresIngestionRetryStore {
    async acceptRetry(input){globalThis.publicationStatusCalls.push(['retry-accept',input]);if(globalThis.publicationRetryFailure)throw globalThis.publicationRetryFailure;return globalThis.publicationRetryReceipt;}
    async getRetry(input){globalThis.publicationStatusCalls.push(['retry-get',input]);if(globalThis.publicationRetryFailure)throw globalThis.publicationRetryFailure;return globalThis.publicationRetryReceipt;}
    async getEligibility(input){globalThis.publicationStatusCalls.push(['retry-eligibility',input]);if(globalThis.publicationRetryFailure)throw globalThis.publicationRetryFailure;return globalThis.publicationRetryEligibility;}}`,
  '@/lib/documents/ingestion-job-store':`export {IngestionError,INGESTION_MAX_SOURCE_BYTES,INGESTION_PREVIEW_MAX_BYTES} from ${JSON.stringify(ingestionErrorsUrl)};`,
  '@/lib/knowledge/config-resolver':`export async function resolveKnowledgeConfig(scope){globalThis.publicationStatusCalls.push(['knowledge',scope]);return {scope,source:'legacy',revision:null};}`,
  '@/lib/security/error-redaction':`export function redactErrorForLog(){return {};}`,
  '@/lib/security/request-validation':`export {readJsonObjectWithLimit,RequestValidationError} from ${JSON.stringify(actual('security/request-validation.ts'))};`,
  '@/lib/documents/publication-upload':`export async function enqueueUploadedPublication(){globalThis.publicationModelIo++;throw new Error('SYNCHRONOUS_PREPARATION_MUST_NOT_RUN');}`,
  '@/lib/knowledge/config-store':`export {KnowledgeConfigError} from ${JSON.stringify(knowledgeErrorsUrl)};`,
  '@/lib/documents/publication-queue-ingest':`export class PublicationEnqueueUnknownError extends Error{}`,
  '@/lib/security/request-context':`export class RagSecurityError extends Error{constructor(){super();this.status=403;}toResponseBody(){return {error:{code:'FORBIDDEN'}};}}
    export function canRagCapability(context,capability){return capability==='query'||context.role!=='viewer';}
    export async function resolveRagSecurityContext(request,options){globalThis.publicationStatusCalls.push(options);const role=globalThis.publicationRole??'member';if(globalThis.publicationStatusDenied||role==='viewer'&&options.capability!=='query')throw new RagSecurityError();return {tenantId:'server-tenant',corpusId:'server-corpus',actorId:'principal-a',accessMode:'oidc',role,apiCredentialId:'credential-a'};}`,
};
registerHooks({resolve(specifier,context,next){
  if(mocks[specifier])return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mocks[specifier])};
  if(specifier==='next/server')return next('next/server.js',context);
  try{return next(specifier,context);}catch(error){if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;}
}});
const {GET,POST}=await import('./route.ts');
const {KnowledgeConfigError}=await import(knowledgeErrorsUrl),{IngestionError}=await import(ingestionErrorsUrl);
const {IngestionRetryError}=await import(actual('documents/ingestion-retry.ts'));
function setup(){globalThis.publicationStatusCalls=[];globalThis.publicationStatusClient={};globalThis.publicationStatusDenied=false;
  globalThis.publicationStatusResult=undefined;globalThis.publicationPostFailure=undefined;globalThis.publicationGetFailure=undefined;
  globalThis.publicationIngestionJob=null;globalThis.publicationReplay=false;globalThis.publicationModelIo=0;globalThis.publicationReceivedSource=undefined;
  globalThis.publicationRetryFailure=undefined;globalThis.publicationRetryReceipt={parentRequestId:id,retryRequestId:retryId,rootRequestId:id,depth:1,
    job:{requestId:retryId,documentId:'upload:'+retryId,state:'queued',actorId:'PRIVATE_ACTOR',sourceSha256:'PRIVATE_HASH'},replayed:false};
  globalThis.publicationRetryEligibility={success:true,parentRequestId:id,backendVerified:false,eligibility:{allowed:true,reason:'AVAILABLE'}};
  process.env.RAG_UNIFIED_PUBLICATION_MODE='active';process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='true';}
function request(query=`requestId=${id}&documentId=doc`){return new Request(`http://localhost/api/documents/publications?${query}`);}
function raw(body='source',extra={},query=''){return new Request('http://localhost/api/documents/publications'+query,{method:'POST',headers:{'content-type':'text/plain','x-rag-request-id':id,'x-rag-filename':encodeURIComponent('采购流程.txt'),...extra},body});}
function cancel(body={requestId:id}){return new Request('http://localhost/api/documents/publications?action=cancel',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});}
function job(state,extra={}){return {id:internalId,requestId:id,documentId:'upload:'+id,state,errorCode:null,...extra};}
function scopedRequest(){return request(`requestId=${id}&documentId=upload:${id}`);}
function retry(body={parentRequestId:id,retryRequestId:retryId},query='?action=retry'){return new Request('http://localhost/api/documents/publications'+query,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});}

test('status authorizes ingest and falls back to scoped legacy queue without treating absence as failure',async()=>{
  setup();const result=await GET(request('requestId='+id+'&documentId=doc&tenantId=attacker'));
  assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store');assert.deepEqual((await result.json()).status,{state:'unknown',backendVerified:false});
  assert.equal(globalThis.publicationStatusCalls[0].capability,'ingest');
  assert.deepEqual(globalThis.publicationStatusCalls.find(call=>Array.isArray(call)&&call[0]==='ingestion-get'),['ingestion-get',{tenantId:'server-tenant',corpusId:'server-corpus'},id]);
  assert.deepEqual(globalThis.publicationStatusCalls.find(call=>Array.isArray(call)&&call[0]==='queue'),['queue',id,{tenantId:'server-tenant',corpusId:'server-corpus',documentId:'doc'}]);
});
test('legacy active status remains a control-plane snapshot without backend verification',async()=>{
  setup();globalThis.publicationStatusResult={queueState:'claimed',attemptState:'published',currentlyActive:true,generation:'2',headRevision:'3',operationId:'PRIVATE_OPERATION'};
  assert.deepEqual((await(await GET(request())).json()).status,{queueState:'claimed',attemptState:'published',currentlyActive:true,generation:'2',headRevision:'3',backendVerified:false});
});
test('queued and running ingestion cannot appear published and do not query the publication queue',async()=>{
  for(const state of ['queued','running']){setup();globalThis.publicationIngestionJob=job(state);const result=await(await GET(scopedRequest())).json();
    assert.deepEqual(result.status,{ingestionState:state,queueState:'queued',attemptState:state==='running'?'staging':'queued',currentlyActive:false,backendVerified:false});
    assert.equal(globalThis.publicationStatusCalls.some(call=>Array.isArray(call)&&call[0]==='queue'),false);}
});
test('prepared ingestion looks up its internal queue identity but returns the external request ID',async()=>{
  setup();globalThis.publicationIngestionJob=job('prepared');globalThis.publicationStatusResult={queueState:'queued',attemptState:null,currentlyActive:false,generation:null,headRevision:null};
  const result=await(await GET(scopedRequest())).json();assert.equal(result.requestId,id);assert.equal(result.status.ingestionState,'prepared');assert.equal(result.status.currentlyActive,false);
  assert.equal(globalThis.publicationStatusCalls.find(call=>Array.isArray(call)&&call[0]==='queue')[1],internalId);
  setup();globalThis.publicationIngestionJob=job('prepared');assert.equal((await(await GET(scopedRequest())).json()).status.state,'unknown');
});
test('new ingestion identities normalize UUID case without rewriting legacy document identifiers',async()=>{
  setup();const upper=id.toUpperCase();const accepted=await POST(raw('source',{'x-rag-request-id':upper}));assert.equal((await accepted.json()).requestId,id);
  setup();globalThis.publicationIngestionJob=job('prepared');
  globalThis.publicationStatusResult={queueState:'queued',attemptState:null,currentlyActive:false,generation:null,headRevision:null};
  const result=await(await GET(request(`requestId=${upper}&documentId=upload:${upper}`))).json();assert.equal(result.requestId,id);
  assert.equal(globalThis.publicationStatusCalls.find(call=>Array.isArray(call)&&call[0]==='queue')[2].documentId,'upload:'+id);
  setup();await GET(request(`requestId=${upper}&documentId=upload:${upper}`));
  assert.equal(globalThis.publicationStatusCalls.find(call=>Array.isArray(call)&&call[0]==='queue')[2].documentId,'upload:'+upper);
});
test('failed and cancelled jobs expose safe failure codes while mismatched document IDs stay unknown',async()=>{
  for(const state of ['failed','cancelled']){setup();globalThis.publicationIngestionJob=job(state,{errorCode:'MODEL_NOT_ALLOWED'});
    const result=await(await GET(scopedRequest())).json();assert.equal(result.status.attemptState,'failed');assert.equal(result.status.ingestionState,state);assert.equal(result.status.currentlyActive,false);assert.deepEqual(result.status.error,{code:'MODEL_NOT_ALLOWED'});}
  setup();globalThis.publicationIngestionJob=job('running');assert.deepEqual((await(await GET(request())).json()).status,{state:'unknown',backendVerified:false});
});
test('ambiguous IDs and unauthorized callers reject before storage reads',async()=>{
  setup();assert.equal((await GET(request(`requestId=${id}&requestId=${id}&documentId=doc`))).status,400);assert.equal(globalThis.publicationStatusCalls.length,1);
  setup();globalThis.publicationStatusDenied=true;assert.equal((await GET(request())).status,403);assert.equal(globalThis.publicationStatusCalls.length,1);
});
test('database failures close status reads rather than returning legacy absence',async()=>{
  setup();globalThis.publicationStatusClient=null;assert.equal((await GET(request())).status,503);
  setup();globalThis.publicationGetFailure=new IngestionError('INGESTION_UNAVAILABLE',{cause:new Error('PRIVATE_DATABASE')});const result=await GET(request());assert.equal(result.status,503);assert.doesNotMatch(await result.text(),/PRIVATE_DATABASE/);
});
test('viewer can read a nonmutating capability snapshot while task status still requires ingestion access',async()=>{
  setup();globalThis.publicationRole='viewer';
  try{const result=await GET(request('action=capabilities'));assert.equal(result.status,200);const body=await result.json();
    assert.equal(body.acceptsUploads,false);assert.equal(globalThis.publicationStatusCalls[0].capability,'query');
    assert.equal(globalThis.publicationStatusCalls.length,1);assert.equal((await GET(request())).status,403);
  }finally{delete globalThis.publicationRole;}
});
test('capabilities explicitly report the raw upload and synchronous preview ceilings',async()=>{
  setup();const body=await(await GET(request('action=capabilities'))).json();assert.equal(body.maxFileBytes,50*1024*1024);assert.equal(body.previewMaxBytes,2*1024*1024);assert.equal(body.acceptsUploads,true);
});
test('raw upload persists bytes and a queued job before 202 without synchronous model work',async()=>{
  setup();const result=await POST(raw());assert.equal(result.status,202);assert.deepEqual(await result.json(),{success:true,status:'accepted',requestId:id,documentId:'upload:'+id,ingestionState:'queued',replayed:false});
  const input=globalThis.publicationStatusCalls.find(call=>Array.isArray(call)&&call[0]==='accept')[1];assert.deepEqual(input.scope,{tenantId:'server-tenant',corpusId:'server-corpus'});
  assert.equal(input.actorId,'principal-a');assert.equal(input.apiCredentialId,'credential-a');assert.equal(input.filename,'采购流程.txt');assert.equal(globalThis.publicationReceivedSource.toString(),'source');assert.equal(globalThis.publicationModelIo,0);
});
test('raw JSON files and legacy small JSON envelopes both enter the asynchronous job store',async()=>{
  setup();const rawResult=await POST(raw('{"data":true}',{'content-type':'application/json','x-rag-filename':encodeURIComponent('a.json')}));assert.equal(rawResult.status,202);assert.equal(globalThis.publicationReceivedSource.toString(),'{"data":true}');
  setup();globalThis.publicationReplay=true;const legacy=new Request('http://localhost/api/documents/publications',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestId:id,filename:'a.txt',contentType:'text/plain',contentBase64:'YQ=='})});
  const result=await POST(legacy);assert.equal(result.status,202);assert.equal((await result.json()).replayed,true);assert.equal(globalThis.publicationReceivedSource.toString(),'a');assert.equal(globalThis.publicationModelIo,0);
});
test('unauthorized and disabled acceptance reject before body and storage access',async()=>{
  for(const denied of [true,false]){setup();globalThis.publicationStatusDenied=denied;if(!denied)delete process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS;
    const req=raw();Object.defineProperty(req,'body',{get(){throw new Error('BODY_MUST_NOT_BE_READ');}});assert.equal((await POST(req)).status,denied?403:503);assert.equal(globalThis.publicationStatusCalls.length,1);}
});
test('oversized and invalid raw inputs fail before job acceptance',async()=>{
  setup();assert.equal((await POST(raw('x',{'content-length':String(50*1024*1024+1)}))).status,413);assert.equal(globalThis.publicationStatusCalls.some(call=>Array.isArray(call)&&call[0]==='accept'),false);
  setup();assert.equal((await POST(raw('x',{'x-rag-filename':'%invalid'}))).status,400);
});
for(const [code,status] of [['KNOWLEDGE_CONFIG_CHANGED',409],['KNOWLEDGE_CONFIG_UNSUPPORTED',422]])test(`acceptance preserves safe knowledge error ${code}`,async()=>{
  setup();const failure=new KnowledgeConfigError(code,new Error('PRIVATE_DATABASE_AND_PROVIDER'));globalThis.publicationPostFailure=failure;const result=await POST(raw());assert.equal(result.status,status);assert.deepEqual((await result.json()).error,{code,message:failure.message});
});
test('known ingestion conflicts retain 409 while unknown commit retains the original identity',async()=>{
  for(const code of ['INGESTION_CONFLICT','INGESTION_UNKNOWN']){setup();const failure=new IngestionError(code,{requestId:id,cause:new Error('PRIVATE_COMMIT')});globalThis.publicationPostFailure=failure;
    const result=await POST(raw());assert.equal(result.status,code==='INGESTION_UNKNOWN'?503:409);const body=await result.json();assert.equal(body.error.code,code);
    if(code==='INGESTION_UNKNOWN'){assert.equal(body.status,'unknown');assert.equal(body.requestId,id);assert.equal(body.documentId,'upload:'+id);}assert.doesNotMatch(JSON.stringify(body),/PRIVATE_COMMIT|cause|stack/);}
});
test('cancel uses authorized scope, validates its body and cannot cancel a publication handoff',async()=>{
  setup();globalThis.publicationIngestionJob=job('cancelled');const result=await POST(cancel());assert.equal(result.status,200);assert.equal((await result.json()).ingestionState,'cancelled');
  assert.deepEqual(globalThis.publicationStatusCalls.find(call=>Array.isArray(call)&&call[0]==='cancel'),['cancel',{tenantId:'server-tenant',corpusId:'server-corpus'},id]);
  setup();assert.equal((await POST(cancel({requestId:id,tenantId:'attacker'}))).status,400);setup();assert.equal((await POST(cancel())).status,404);
  setup();globalThis.publicationPostFailure=new IngestionError('INGESTION_NOT_CANCELLABLE');assert.equal((await POST(cancel())).status,409);
});
test('pausing intake does not disable authorized cancellation of accepted work',async()=>{
  setup();globalThis.publicationIngestionJob=job('cancelled');delete process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS;
  process.env.RAG_UNIFIED_PUBLICATION_MODE='disabled';assert.equal((await POST(cancel())).status,200);
  assert.equal(globalThis.publicationModelIo,0);assert.equal(globalThis.publicationStatusCalls.some(call=>Array.isArray(call)&&call[0]==='accept'),false);
});
test('manual retry uses server authority, an isolated capability guard and safe asynchronous receipt',async()=>{
  setup();const result=await POST(retry());assert.equal(result.status,202);assert.equal(result.headers.get('cache-control'),'no-store');
  const body=await result.json();assert.deepEqual(body,{success:true,status:'accepted',parentRequestId:id,retryRequestId:retryId,rootRequestId:id,depth:1,requestId:retryId,documentId:'upload:'+retryId,ingestionState:'queued',replayed:false,backendVerified:false});
  assert.equal(globalThis.publicationStatusCalls[0].capability,'ingest');assert.ok(globalThis.publicationStatusCalls.includes('retry-capability'));
  const input=globalThis.publicationStatusCalls.find(call=>call[0]==='retry-accept')[1];assert.equal(input.actorId,'principal-a');assert.equal(input.apiCredentialId,'credential-a');assert.equal(input.tenantId,'server-tenant');
  assert.equal(globalThis.publicationStatusCalls.some(call=>['accept','cancel','queue'].includes(call[0])),false);assert.equal(globalThis.publicationModelIo,0);
});
test('manual retry rejects unauthorized, paused, duplicate action and client authority before acceptance',async()=>{
  setup();globalThis.publicationStatusDenied=true;const denied=retry();Object.defineProperty(denied,'body',{get(){assert.fail('unauthorized body read');}});assert.equal((await POST(denied)).status,403);
  setup();delete process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS;const paused=retry();Object.defineProperty(paused,'body',{get(){assert.fail('paused body read');}});assert.equal((await POST(paused)).status,503);
  for(const req of [retry(undefined,'?action=retry&action=retry'),retry({parentRequestId:id,retryRequestId:retryId,actorId:'forged'})]){setup();assert.equal((await POST(req)).status,400);assert.equal(globalThis.publicationStatusCalls.some(call=>call[0]==='retry-accept'),false);}
  setup();assert.equal((await POST(retry('x'.repeat(1025)))).status,413);assert.equal(globalThis.publicationStatusCalls.some(call=>call[0]==='retry-accept'),false);
});
test('manual retry readback remains available while intake is paused and never converts absence or foreign parent into success',async()=>{
  const query=`action=retry&parentRequestId=${id}&retryRequestId=${retryId}`;
  setup();delete process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS;assert.equal((await GET(request(query))).status,200);assert.equal(globalThis.publicationStatusCalls.some(call=>call[0]==='knowledge'),false);
  setup();globalThis.publicationRetryReceipt=null;assert.deepEqual(await(await GET(request(query))).json(),{success:true,status:'not_observed',parentRequestId:id,retryRequestId:retryId,backendVerified:false});
  setup();globalThis.publicationRetryFailure=new IngestionRetryError('INGESTION_RETRY_NOT_FOUND');assert.equal((await GET(request(query))).status,404);
  setup();assert.equal((await GET(request(query+'&retryRequestId='+retryId))).status,400);assert.equal(globalThis.publicationStatusCalls.some(call=>call[0]==='retry-get'),false);
});
test('manual retry preserves unknown identity and safe errors without private details',async()=>{
  for(const [code,status] of [['INGESTION_RETRY_CONFLICT',409],['INGESTION_RETRY_SOURCE_UNAVAILABLE',409],['INGESTION_RETRY_UNKNOWN',503]]){
    setup();globalThis.publicationRetryFailure=new IngestionRetryError(code,{parentRequestId:id,retryRequestId:retryId,cause:new Error('PRIVATE_COMMIT')});
    const result=await POST(retry()),body=await result.json();assert.equal(result.status,status);assert.equal(body.error.code,code);assert.doesNotMatch(JSON.stringify(body),/PRIVATE|cause|stack/);
    if(code==='INGESTION_RETRY_UNKNOWN'){assert.equal(body.status,'unknown');assert.equal(body.parentRequestId,id);assert.equal(body.retryRequestId,retryId);}
  }
  setup();globalThis.publicationRetryFailure=new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');assert.equal((await POST(retry())).status,409);
});
test('retry eligibility authorizes ingest, validates the exact query and passes server authority without allocating a retry UUID',async()=>{
  setup();const result=await GET(request(`action=retry-eligibility&parentRequestId=${id.toUpperCase()}`));
  assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store');assert.deepEqual(await result.json(),globalThis.publicationRetryEligibility);
  assert.equal(globalThis.publicationStatusCalls[0].capability,'ingest');
  assert.deepEqual(globalThis.publicationStatusCalls.find(call=>call[0]==='retry-eligibility'),['retry-eligibility',{
    tenantId:'server-tenant',corpusId:'server-corpus',actorId:'principal-a',accessMode:'oidc',role:'member',apiCredentialId:'credential-a',parentRequestId:id,
  }]);
  assert.ok(globalThis.publicationStatusCalls.includes('retry-capability'));
  assert.equal(globalThis.publicationStatusCalls.some(call=>['retry-get','retry-accept','ingestion-get','accept','cancel','queue','knowledge'].includes(call[0])),false);
  for(const query of [`action=retry-eligibility&parentRequestId=${id}&parentRequestId=${id}`,
    `action=retry-eligibility&parentRequestId=${id}&action=retry-eligibility`,`action=other&action=retry-eligibility&parentRequestId=${id}`,
    `action=retry-eligibility&parentRequestId=${id}&retryRequestId=${retryId}`,`action=retry-eligibility&parentRequestId=${id}&tenantId=forged`]){
    setup();assert.equal((await GET(request(query))).status,400);assert.equal(globalThis.publicationStatusCalls.length,1);
  }
});
test('retry eligibility preserves parent privacy and current permission denial before storage or body access',async()=>{
  const query=`action=retry-eligibility&parentRequestId=${id}`;
  setup();globalThis.publicationStatusDenied=true;assert.equal((await GET(request(query))).status,403);assert.equal(globalThis.publicationStatusCalls.length,1);
  setup();globalThis.publicationRetryFailure=new IngestionRetryError('INGESTION_RETRY_NOT_FOUND',{cause:new Error('PRIVATE_PARENT')});
  const foreign=await GET(request(query));assert.equal(foreign.status,404);assert.doesNotMatch(await foreign.text(),/PRIVATE_PARENT|cause|stack/);
  setup();globalThis.publicationRetryEligibility={...globalThis.publicationRetryEligibility,sourceSha256:'PRIVATE_SOURCE'};
  const malformed=await GET(request(query));assert.equal(malformed.status,503);assert.doesNotMatch(await malformed.text(),/PRIVATE_SOURCE|sourceSha256/);
});
test('retry eligibility can expose an existing canonical child during paused intake without altering original pair protocol',async()=>{
  setup();delete process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS;
  const child={retryRequestId:retryId,rootRequestId:id,depth:1,ingestionState:'prepared',createdAt:'2026-12-01T00:00:00.000Z'};
  globalThis.publicationRetryEligibility={success:true,parentRequestId:id,backendVerified:false,eligibility:{allowed:false,reason:'ALREADY_RETRIED'},child};
  const result=await GET(request(`action=retry-eligibility&parentRequestId=${id}`));assert.equal(result.status,200);assert.deepEqual((await result.json()).child,child);
  setup();globalThis.publicationRetryEligibility={success:true,parentRequestId:id,backendVerified:false,eligibility:{allowed:false,reason:'MODEL_NOT_ALLOWED'}};
  const denied=await GET(request(`action=retry-eligibility&parentRequestId=${id}`));assert.equal(denied.status,200);assert.equal((await denied.json()).eligibility.reason,'MODEL_NOT_ALLOWED');
});
