import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {createS3Fixture} from '../../../scripts/plan-s3-sync.mjs';
const {observeS3Prefix}=await import('./s3-connector.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {PostgresConnectorBindingStore}=await import('./postgres-connector-binding-store.ts');
const {PostgresQueryError}=await import('../postgres/client.ts');
const f=createS3Fixture(),observation=await observeS3Prefix(f.config,{fetch:f.fetcher}),requestId='12345678-1234-4234-8234-123456789abc';
const context={...observation.source.scope,actorId:'fixture-actor',role:'owner',accessMode:'oidc',requestId:'http',enforceIsolation:true};
const input={observation,sourceKey:'kb/example.txt',requestId,sourceBytes:Buffer.alloc(42)};
const hash=x=>'sha256:'+createHash('sha256').update(x).digest('hex');

test('expired or malformed server deadlines cannot enter a mutation transaction',async()=>{
 let calls=0;const store=new PostgresConnectorBindingStore({async query(){calls++;},async withTransaction(){calls++;}});
 await assert.rejects(store.bind(input,context,{deadlineAt:performance.now()-1}),e=>e.code==='CONNECTOR_MAPPING_TIMEOUT');
 for(const deadlineAt of [NaN,Infinity,'1'])await assert.rejects(store.bind(input,context,{deadlineAt}),e=>e.code==='CONNECTOR_BINDING_INVALID');
 assert.equal(calls,0);
});

test('withdrawn replacement requires a fresh closed withdrawal identity before database IO',async()=>{
 let calls=0,touches=0;const store=new PostgresConnectorBindingStore({async query(){calls++;throw Error('PRIVATE');}});
 const upload={filename:'next.txt',contentType:'text/plain',expectedKnowledgeRevision:'1'},expected={requestId:'22345678-1234-4234-8234-123456789abc',bindingDigest:'sha256:'+'a'.repeat(64),bindingRevision:'1'};
 const valid={requestId:'32345678-1234-4234-8234-123456789abc',expectedRevision:'1'},accessor={...valid};Object.defineProperty(accessor,'expectedRevision',{get(){touches++;throw Error('PRIVATE');}});
 for(const withdrawal of [undefined,{...valid,requestId},{...valid,requestId:expected.requestId},{...valid,expectedRevision:'0'},{...valid,expectedRevision:'9223372036854775807'},{...valid,action:'delete'},accessor,new Proxy(valid,{get(){touches++;throw Error('PRIVATE');}})]){
  await assert.rejects(store.acceptReplacementWithWithdrawal(input,context,upload,expected,withdrawal),e=>e.code==='CONNECTOR_BINDING_INVALID');
 }
 assert.equal(calls,0);assert.equal(touches,0);
});

test('replacement requires a closed predecessor CAS and owns it before database IO',async()=>{
 let calls=0,touches=0;const store=new PostgresConnectorBindingStore({async query(){calls++;throw Error('PRIVATE_DB');}});
 const upload={filename:'next.txt',contentType:'text/plain',expectedKnowledgeRevision:'1'},valid={requestId:'22345678-1234-4234-8234-123456789abc',bindingDigest:'sha256:'+'a'.repeat(64),bindingRevision:'1'};
 const accessor={...valid};Object.defineProperty(accessor,'bindingDigest',{get(){touches++;throw Error('PRIVATE_GETTER');}});
 for(const expected of [undefined,{...valid,requestId},{...valid,bindingRevision:'0'},{...valid,bindingRevision:'9223372036854775807'},{...valid,bindingDigest:[valid.bindingDigest]},{...valid,sourceAclMapping:'verified'},accessor,new Proxy(valid,{get(){touches++;throw Error('PRIVATE_PROXY');}})]){
  await assert.rejects(store.acceptReplacement(input,context,upload,expected),e=>e.code==='CONNECTOR_BINDING_INVALID'&&!e.message.includes('PRIVATE'));
 }
 assert.equal(calls,0);assert.equal(touches,0);
});

test('atomic intake rejects executable or invalid upload metadata before database IO',async()=>{
 let calls=0,touches=0;const store=new PostgresConnectorBindingStore({async query(){calls++;throw Error('PRIVATE_QUERY');}});
 const valid={filename:'example.txt',contentType:'text/plain',expectedKnowledgeRevision:'1'};
 const accessor={...valid};Object.defineProperty(accessor,'filename',{get(){touches++;throw Error('PRIVATE_GETTER');}});
 for(const upload of [undefined,{...valid,filename:'../example.txt'},{...valid,expectedKnowledgeRevision:null},{...valid,expectedChunkHash:'PRIVATE'},{...valid,expectedKnowledgeSnapshotDigest:['sha256:'+'a'.repeat(64)]},{...valid,sourceAclMapping:'verified'},accessor,new Proxy(valid,{get(){touches++;throw Error('PRIVATE_PROXY');}})]){
  await assert.rejects(store.acceptAndBind(input,context,upload),e=>e.code==='CONNECTOR_BINDING_INVALID'&&!e.message.includes('PRIVATE'));
 }
 assert.equal(calls,0);assert.equal(touches,0);
});

test('atomic intake honors pause and cancellation before opening a transaction',async()=>{
 const keys=['RAG_UNIFIED_PUBLICATION_MODE','RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS'],saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
 let calls=0;const store=new PostgresConnectorBindingStore({async query(){calls++;},async withTransaction(){calls++;}}),upload={filename:'example.txt',contentType:'text/plain',expectedKnowledgeRevision:'1'};
 try{
  for(const [mode,accepts] of [['off','true'],['active','false'],['active','TRUE']]){
   Object.assign(process.env,{RAG_UNIFIED_PUBLICATION_MODE:mode,RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:accepts});
   await assert.rejects(store.acceptAndBind(input,context,upload),e=>e.code==='CONNECTOR_MAPPING_INTAKE_PAUSED');
  }
  Object.assign(process.env,{RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true'});
  const controller=new AbortController();controller.abort('PRIVATE_REASON');
  await assert.rejects(store.acceptAndBind(input,context,upload,{signal:controller.signal}),e=>e.code==='CONNECTOR_BINDING_CANCELLED'&&!e.message.includes('PRIVATE'));
  assert.equal(calls,0);
 }finally{for(const key of keys){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}}
});
test('raw transaction errors are redacted with direct and production-wrapped rollback failures',async()=>{
 const previous=process.env.RAG_ACCESS_MODE;process.env.RAG_ACCESS_MODE='oidc';
 try{for(const wrapped of [false,true]){
  const client={query:async()=>{throw Error('PRIVATE_DB');},async withTransaction(_label,work){try{return await work(this);}catch(error){throw wrapped?new PostgresQueryError('fixture',error):error;}}};
  await assert.rejects(new PostgresConnectorBindingStore(client).bind(input,context),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));
 }}finally{if(previous===undefined)delete process.env.RAG_ACCESS_MODE;else process.env.RAG_ACCESS_MODE=previous;}
});
test('bind initialization and malformed request lookup cannot leak errors or coerce request objects',async()=>{
 let queries=0;const store=new PostgresConnectorBindingStore({async query(){queries++;throw Error('PRIVATE_QUERY');}});
 for(const options of [{get signal(){throw Error('PRIVATE_SIGNAL');}},{signal:{get aborted(){throw Error('PRIVATE_ABORT');}}}])await assert.rejects(store.bind(input,context,options),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));
 let coerced=0;await assert.rejects(store.get({toString(){coerced++;throw Error('PRIVATE_COERCION');}},context),e=>e.code==='CONNECTOR_BINDING_INVALID');assert.equal(coerced,0);assert.equal(queries,0);
});
test('readback uses a closed receipt DTO and rejects forged grants, extra fields and coerced UUIDs',async()=>{
 const previous=process.env.RAG_ACCESS_MODE;process.env.RAG_ACCESS_MODE='oidc';
 const d='sha256:'+'a'.repeat(64),base={schemaVersion:'connector-document-binding/v1',scope:observation.source.scope,actorId:context.actorId,
  logicalDocumentId:'connector:'+'a'.repeat(64),documentId:'upload:'+requestId,requestId,jobId:requestId,sourceIdentityDigest:d,observedSourceDigest:d,
  observationDigest:d,observedMetadataDigest:d,sourceSha256:d,sourceBytes:42,knowledgeSnapshotDigest:d,sourceVerification:'caller-bytes-match-accepted-upload',sourceAclMapping:'unverified'};
 let payload=base,version={binding_revision:'1',predecessor_request_id:null,predecessor_binding_digest:null,withdrawal_request_id:null,withdrawal_expected_revision:null,withdrawal_revision:null};
 const store=new PostgresConnectorBindingStore({async query(sql){if(sql.includes('rag_auth_principals'))return {rows:[{workspace_role:'owner',knowledge_role:'owner',credential_role:'owner'}],rowCount:1};
  const text=canonicalJson(payload);return {rows:[{binding_json:text,binding_digest:hash(text),...version}],rowCount:1};}});
 try{
  assert.equal((await store.get(requestId,context)).binding.sourceAclMapping,'unverified');
  for(const work of [v=>{delete v.jobId;},v=>{v.jobId=[requestId];},v=>{v.logicalDocumentId=[base.logicalDocumentId];},v=>{v.sourceAclMapping='verified';},v=>{v.sourceVerification='remote-authorized';},v=>{v.extra='PRIVATE_STORED';},v=>{v.scope=null;}]){
   payload=structuredClone(base);work(payload);await assert.rejects(store.get(requestId,context),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));
  }
  payload=base;
  for(const invalid of [{...version,binding_revision:1},{...version,binding_revision:'0'},{...version,binding_revision:'9223372036854775808'},{...version,predecessor_request_id:requestId},{binding_revision:'2',predecessor_request_id:null,predecessor_binding_digest:null},{binding_revision:'1',predecessor_request_id:null,predecessor_binding_digest:null,withdrawal_request_id:requestId,withdrawal_expected_revision:'1',withdrawal_revision:'2'}]){
   version=invalid;await assert.rejects(store.get(requestId,context),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE');
  }
 }finally{if(previous===undefined)delete process.env.RAG_ACCESS_MODE;else process.env.RAG_ACCESS_MODE=previous;}
});
