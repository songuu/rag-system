import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {acceptIngestionRetryRequest,readIngestionRetryRequest}=await import('./ingestion-retry-http.ts');
const {IngestionRetryError}=await import('./ingestion-retry.ts');
const parentRequestId='a390e1e5-b263-4f4f-8d83-9f1a3a62d906',retryRequestId='b390e1e5-b263-4f4f-8d83-9f1a3a62d906';
const identity={parentRequestId,retryRequestId};
const context={tenantId:'tenant',corpusId:'corpus',actorId:'actor',accessMode:'oidc',role:'member',apiCredentialId:'key',requestId:'PRIVATE',token:'PRIVATE'};
const knowledge={scope:{tenantId:'tenant',corpusId:'corpus'},source:'legacy',revision:null};
const receipt={...identity,rootRequestId:parentRequestId,depth:1,job:{requestId:retryRequestId,documentId:'upload:'+retryRequestId,state:'queued',actorId:'PRIVATE',sourceSha256:'PRIVATE'},replayed:false};
function fixture(){const seen=[];return {seen,dependencies:{resolveKnowledge:async scope=>{seen.push(['knowledge',scope]);return knowledge;},store:{async acceptRetry(input){seen.push(['accept',input]);return receipt;},async getRetry(input){seen.push(['get',input]);return receipt;}}}};}
function request(body=identity,options={}){return new Request('http://localhost/api/documents/publications'+(options.query??'?action=retry'),{method:'POST',headers:{'content-type':'application/json',...options.headers},body:typeof body==='string'?body:JSON.stringify(body),signal:options.signal});}
test('retry HTTP derives authority and configuration solely from the server context',async()=>{
  const f=fixture(),req=request({...identity,parentRequestId:parentRequestId.toUpperCase()});const result=await acceptIngestionRetryRequest(req,context,f.dependencies);
  assert.equal(result.status,'accepted');assert.equal(result.backendVerified,false);assert.doesNotMatch(JSON.stringify(result),/PRIVATE|sourceSha256|actorId/);
  assert.deepEqual(f.seen[0],['knowledge',{tenantId:'tenant',corpusId:'corpus'}]);
  assert.deepEqual(f.seen[1],['accept',{tenantId:'tenant',corpusId:'corpus',actorId:'actor',accessMode:'oidc',role:'member',apiCredentialId:'key',...identity,knowledge,signal:req.signal}]);
});
test('retry HTTP rejects unsupported fields, content types, malformed UTF-8 and oversized envelopes before configuration or storage',async()=>{
  const invalid=[request({...identity,tenantId:'forged'}),request(identity,{headers:{'content-type':'text/plain'}}),request('['),request(identity,{query:'?action=retry&action=retry'}),request(identity,{query:'?action=retry&corpusId=forged'})];
  invalid.push(new Request('http://localhost/api/documents/publications?action=retry',{method:'POST',headers:{'content-type':'application/json'},body:new Uint8Array([0xff])}));
  for(const req of invalid){const f=fixture();await assert.rejects(acceptIngestionRetryRequest(req,context,f.dependencies),e=>e instanceof IngestionRetryError&&e.code==='INGESTION_RETRY_INVALID');assert.deepEqual(f.seen,[]);}
});
test('retry HTTP preserves 413 for declared and streamed envelopes exceeding 1KiB',async()=>{
  for(const req of [request(' '.repeat(1025)),request(identity,{headers:{'content-length':'1025'}})]){
    const f=fixture();await assert.rejects(acceptIngestionRetryRequest(req,context,f.dependencies),{code:'REQUEST_BODY_TOO_LARGE',status:413});assert.deepEqual(f.seen,[]);
  }
});
test('retry HTTP aborts before configuration and after configuration without accepting a child',async()=>{
  const abort=new AbortController();abort.abort();let f=fixture();await assert.rejects(acceptIngestionRetryRequest(request(identity,{signal:abort.signal}),context,f.dependencies),{code:'INGESTION_RETRY_CANCELLED'});assert.deepEqual(f.seen,[]);
  const late=new AbortController();f=fixture();f.dependencies.resolveKnowledge=async()=>{late.abort();return knowledge;};
  await assert.rejects(acceptIngestionRetryRequest(request(identity,{signal:late.signal}),context,f.dependencies),{code:'INGESTION_RETRY_CANCELLED'});assert.deepEqual(f.seen,[]);
});
test('retry HTTP preserves current configuration and authorization failures without claiming acceptance',async()=>{
  const failure=new Error('CURRENT_AUTHORITY_REJECTED'),f=fixture();f.dependencies.resolveKnowledge=async()=>{throw failure;};
  await assert.rejects(acceptIngestionRetryRequest(request(),context,f.dependencies),e=>e===failure);assert.deepEqual(f.seen,[]);
  const other=fixture();other.dependencies.store.acceptRetry=async()=>{throw failure;};await assert.rejects(acceptIngestionRetryRequest(request(),context,other.dependencies),e=>e===failure);
});
test('readback uses the exact authorized identity, does not resolve configuration, and labels absence as not_observed',async()=>{
  const f=fixture(),query=new URLSearchParams({action:'retry',...identity});let result=await readIngestionRetryRequest(query,context,f.dependencies);
  assert.equal(result.status,'accepted');assert.deepEqual(f.seen,[['get',{tenantId:'tenant',corpusId:'corpus',actorId:'actor',accessMode:'oidc',role:'member',apiCredentialId:'key',...identity}]]);
  f.dependencies.store.getRetry=async()=>null;result=await readIngestionRetryRequest(query,context,f.dependencies);
  assert.deepEqual(result,{success:true,status:'not_observed',...identity,backendVerified:false});
  f.dependencies.store.getRetry=async()=>{throw new IngestionRetryError('INGESTION_RETRY_NOT_FOUND');};
  await assert.rejects(readIngestionRetryRequest(query,context,f.dependencies),{code:'INGESTION_RETRY_NOT_FOUND'});
  await assert.rejects(readIngestionRetryRequest(new URLSearchParams('action=retry'),context,f.dependencies),{code:'INGESTION_RETRY_INVALID'});
});
