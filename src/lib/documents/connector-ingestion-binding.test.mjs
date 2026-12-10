import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {createS3Fixture} from '../../../scripts/plan-s3-sync.mjs';
import {createWebDavFixture} from '../../../scripts/plan-webdav-sync.mjs';
import {createConfluenceFixture} from '../../../scripts/plan-confluence-sync.mjs';
const {observeS3Prefix}=await import('./s3-connector.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {createDefaultKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint}=await import('../knowledge/config-schema.ts');
const {prepareConnectorIngestionBinding}=await import('./connector-ingestion-binding.ts');
const f=createS3Fixture(),observation=await observeS3Prefix(f.config,{fetch:f.fetcher}),scope=observation.source.scope;
const requestId='12345678-1234-4234-8234-123456789abc',bytes=Buffer.from('accepted original'.padEnd(42,'x'));
const sha=x=>'sha256:'+createHash('sha256').update(x).digest('hex');
function fixture(){
 const config=createDefaultKnowledgeBaseConfig(),knowledge={scope:{...scope},headVersion:'1',source:'active',revision:'1',configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config),config};
 const context={...scope,actorId:'actor',role:'member',accessMode:'oidc',enforceIsolation:true,requestId:'http-request'};
 const job={...scope,id:'22345678-1234-4234-8234-123456789abc',requestId,documentId:'upload:'+requestId,actorId:'actor',role:'member',accessMode:'oidc',knowledge,sourceSha256:sha(bytes),sourceBytes:bytes.length,state:'queued'};
 const calls=[],deps={store:{async get(s,id){calls.push('get');assert.deepEqual(s,scope);assert.equal(id,requestId);return job;}},async authorize(identity){calls.push('auth');assert.equal(identity.actorId,'actor');},async resolveKnowledge(){calls.push('config');return knowledge;}};
 return {job,context,knowledge,calls,deps,input:{observation,sourceKey:'kb/example.txt',requestId,sourceBytes:Buffer.from(bytes)}};
}
test('binding candidates verify accepted bytes, scope, actor and configuration without publication claims',async()=>{
 const t=fixture(),result=await prepareConnectorIngestionBinding(t.input,t.context,t.deps);
 assert.deepEqual(t.calls,['auth','get','config','auth']);assert.equal(result.documentId,'upload:'+requestId);assert.match(result.logicalDocumentId,/^connector:[a-f0-9]{64}$/);
 assert.equal(result.sourceSha256,sha(bytes));assert.equal(result.sourceVerification,'caller-bytes-match-accepted-upload');assert.equal(result.mappingStatus,'candidate');assert.equal(result.transactionRecheckRequired,true);
 for(const field of ['persistenceVerified','queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(result[field],false);
 const {candidateDigest,...base}=result;assert.equal(candidateDigest,sha(canonicalJson(base)));assert.ok(Object.isFrozen(result));assert.ok(!JSON.stringify(result).includes('accepted original'));
 assert.deepEqual(await prepareConnectorIngestionBinding(t.input,t.context,t.deps),result);
});
test('viewer, foreign scope and missing observed document fail before any authority/store IO',async()=>{
 for(const work of [t=>{t.context.role='viewer';},t=>{t.context.corpusId='foreign';},t=>{t.input.sourceKey='kb/missing.txt';},t=>{t.input.requestId='bad';}]){
 const t=fixture();work(t);await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps),e=>['CONNECTOR_BINDING_INVALID','CONNECTOR_BINDING_FORBIDDEN'].includes(e.code));assert.deepEqual(t.calls,[]);}
});
test('authorization failure cannot probe task existence and later revocation prevents a candidate',async()=>{
 const t=fixture();t.deps.authorize=async()=>{throw Object.assign(Error('PRIVATE'),{code:'RAG_CAPABILITY_FORBIDDEN'});};await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps),e=>e.code==='CONNECTOR_BINDING_FORBIDDEN'&&!e.message.includes('PRIVATE'));assert.deepEqual(t.calls,[]);
 const next=fixture();let n=0;next.deps.authorize=async()=>{if(++n===2)throw Object.assign(Error('PRIVATE'),{code:'RAG_CAPABILITY_FORBIDDEN'});};await assert.rejects(prepareConnectorIngestionBinding(next.input,next.context,next.deps),e=>e.code==='CONNECTOR_BINDING_FORBIDDEN');
});
test('unknown, cross-actor, cross-scope, wrong-request and cancelled jobs never bind',async()=>{
 for(const work of [t=>{t.deps.store.get=async()=>null;},t=>{t.job.actorId='other';},t=>{t.job.tenantId='other';},t=>{t.job.requestId='32345678-1234-4234-8234-123456789abc';},t=>{t.job.documentId='other';},t=>{t.job.state='cancelled';},t=>{t.job.state='failed';}]){
 const t=fixture();work(t);await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps),e=>['CONNECTOR_BINDING_NOT_FOUND','CONNECTOR_BINDING_JOB_INVALID'].includes(e.code));}
});
test('source bytes and active knowledge revision must match the accepted immutable upload',async()=>{
 const t=fixture();t.input.sourceBytes[0]^=1;await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps),e=>e.code==='CONNECTOR_BINDING_SOURCE_MISMATCH');
 for(const work of [t=>{t.job.sourceBytes++;},t=>{t.deps.resolveKnowledge=async()=>({...t.knowledge,revision:'2'});},t=>{t.deps.resolveKnowledge=async()=>({...t.knowledge,scope:{...scope,corpusId:'foreign'}});}]){
 const x=fixture();work(x);await assert.rejects(prepareConnectorIngestionBinding(x.input,x.context,x.deps),e=>['CONNECTOR_BINDING_SOURCE_MISMATCH','CONNECTOR_BINDING_CONFIG_CHANGED'].includes(e.code));}
});
test('input bytes and context are owned before yielding and returned job snapshots cannot drift',async()=>{
 const t=fixture(),gate=Promise.withResolvers();t.deps.authorize=async()=>gate.promise;
 const pending=prepareConnectorIngestionBinding(t.input,t.context,t.deps);t.input.sourceBytes.fill(0);t.context.actorId='other';t.input.sourceKey='other';gate.resolve();assert.equal((await pending).sourceSha256,sha(bytes));
 const x=fixture();x.deps.resolveKnowledge=async()=>{x.job.sourceSha256='PRIVATE_MUTATED';return x.knowledge;};assert.equal((await prepareConnectorIngestionBinding(x.input,x.context,x.deps)).sourceSha256,sha(bytes));
});
test('cancellation and dependency errors return safe failures without a partial candidate',async()=>{
 const t=fixture(),controller=new AbortController();controller.abort('PRIVATE');await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps,{signal:controller.signal}),e=>e.code==='CONNECTOR_BINDING_CANCELLED');assert.deepEqual(t.calls,[]);
 const x=fixture();x.deps.resolveKnowledge=async()=>{throw Error('PRIVATE_DB');};await assert.rejects(prepareConnectorIngestionBinding(x.input,x.context,x.deps),e=>e.code==='CONNECTOR_BINDING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));
 const y=fixture(),c=new AbortController();y.deps.resolveKnowledge=async()=>{c.abort();return y.knowledge;};await assert.rejects(prepareConnectorIngestionBinding(y.input,y.context,y.deps,{signal:c.signal}),e=>e.code==='CONNECTOR_BINDING_CANCELLED');
});

test('WebDAV and Confluence observations use their source keys while byte capacity/observed lengths fail before IO',async()=>{
 const {observeWebDavCollection}=await import('./webdav-connector.ts'),{observeConfluenceSpace}=await import('./confluence-connector.ts');
 for(const [create,observe,key] of [[createWebDavFixture,observeWebDavCollection,'/kb/example.txt'],[createConfluenceFixture,observeConfluenceSpace,'1']]){
 const t=fixture(),f=create();t.input.observation=await observe(f.config,{fetch:f.fetcher});t.input.sourceKey=key;assert.equal((await prepareConnectorIngestionBinding(t.input,t.context,t.deps)).documentId,'upload:'+requestId);}
 for(const source of [Buffer.alloc(0),Buffer.alloc(2*1024*1024+1),Buffer.from('short')]){const t=fixture();t.input.sourceBytes=source;await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps),e=>['CONNECTOR_BINDING_INVALID','CONNECTOR_BINDING_SOURCE_MISMATCH'].includes(e.code));assert.deepEqual(t.calls,[]);}
});

test('accessors and proxies cannot swap admitted bytes or execute caller code',async()=>{
 let touches=0;const t=fixture(),value={...t.input};Object.defineProperty(value,'sourceBytes',{get(){touches++;return Buffer.alloc(2*1024*1024+1);}});
 for(const input of [value,new Proxy(t.input,{get(){touches++;throw Error('PRIVATE');}})])await assert.rejects(prepareConnectorIngestionBinding(input,t.context,t.deps),e=>e.code==='CONNECTOR_BINDING_INVALID');
 assert.equal(touches,0);assert.deepEqual(t.calls,[]);
 const x=fixture();Object.defineProperty(x.input.sourceBytes,'byteLength',{get(){touches++;return 999;}});assert.equal((await prepareConnectorIngestionBinding(x.input,x.context,x.deps)).sourceBytes,42);assert.equal(touches,0);
});

test('credential, access mode and independent configuration identities remain bound to the original task',async()=>{
 for(const work of [t=>{t.job.apiCredentialId=requestId;},t=>{t.job.accessMode='local-dev';},t=>{t.deps.resolveKnowledge=async()=>({...t.knowledge,configDigest:'sha256:'+'b'.repeat(64)});},t=>{t.deps.resolveKnowledge=async()=>({...t.knowledge,indexFingerprint:'sha256:'+'b'.repeat(64)});}]){
 const t=fixture();work(t);await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps),e=>['CONNECTOR_BINDING_JOB_INVALID','CONNECTOR_BINDING_CONFIG_CHANGED'].includes(e.code));}
 const t=fixture(),roles=[];t.context.role='owner';t.context.apiCredentialId=requestId;t.job.apiCredentialId=requestId;t.deps.authorize=async identity=>{roles.push(identity.role);};await prepareConnectorIngestionBinding(t.input,t.context,t.deps);assert.deepEqual(roles,['owner','member']);
});

test('typed-array admission does not execute a caller-controlled prototype chain',async()=>{
 const t=fixture();let touches=0;
 Object.setPrototypeOf(t.input.sourceBytes,new Proxy({}, {getPrototypeOf(){touches++;return Uint8Array.prototype;}}));
 const result=await prepareConnectorIngestionBinding(t.input,t.context,t.deps);
 assert.equal(result.sourceSha256,sha(bytes));assert.equal(touches,0);
});

test('throwing cancellation-option access returns a safe binding error before IO',async()=>{
 const t=fixture(),options={get signal(){throw Error('PRIVATE_OPTIONS');}};
 await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps,options),e=>e.name==='ConnectorBindingError'&&e.code==='CONNECTOR_BINDING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));
 assert.deepEqual(t.calls,[]);
});

test('throwing cancellation-state access cannot escape error normalization',async()=>{
 for(const late of [false,true]){
  const t=fixture();let reads=0;const signal={get aborted(){if(late&&reads++===0)return false;throw Error('PRIVATE_SIGNAL');}};
  await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps,{signal}),e=>e.name==='ConnectorBindingError'&&e.code==='CONNECTOR_BINDING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));
  assert.deepEqual(t.calls,late?['auth']:[]);
 }
});

test('dependency error classification does not execute accessors, coercion or proxy traps',async()=>{
 let touches=0;
 const touch=()=>{touches++;throw Error('PRIVATE_ERROR_TRAP');};
 const ownGetter=Object.defineProperty(Error('PRIVATE_DB'),'code',{get:touch});
 const inheritedGetter=Object.create(Object.defineProperty({},'code',{get:touch}));
 const coercion={code:{toString:touch}};
 const proxy=new Proxy(Error('PRIVATE_DB'),{get:touch,getPrototypeOf:touch,getOwnPropertyDescriptor:touch,has:touch});
 const prototypeProxy=Object.create(new Proxy({}, {getPrototypeOf:touch,get:touch,has:touch}));
 for(const error of [ownGetter,inheritedGetter,coercion,proxy,prototypeProxy]){
  const t=fixture();t.deps.resolveKnowledge=async()=>{throw error;};
  await assert.rejects(prepareConnectorIngestionBinding(t.input,t.context,t.deps),e=>e.name==='ConnectorBindingError'&&e.code==='CONNECTOR_BINDING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));
 }
 assert.equal(touches,0);
});
