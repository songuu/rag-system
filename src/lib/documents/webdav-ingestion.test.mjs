import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
import {createWebDavFixture} from '../../../scripts/plan-webdav-sync.mjs';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {receiveWebDavObservedDocument}=await import('./webdav-ingestion.ts');
const {observeWebDavCollection}=await import('./webdav-connector.ts');
const {createDefaultKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint}=await import('../knowledge/config-schema.ts');
const {resolvePublicationPreparationSettings}=await import('./preparation-settings.ts');
const {preparePublicationDocument}=await import('./publication-preparation.ts');
const {ConnectorMappingError}=await import('./postgres-connector-binding-store.ts');
const keys=['RAG_UNIFIED_PUBLICATION_MODE','RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS','RAG_DOCUMENT_PARSER','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'],saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
test.before(()=>Object.assign(process.env,{RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true',RAG_DOCUMENT_PARSER:'builtin',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'}));
test.after(()=>{for(const key of keys){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}});
async function fixture(){
 const source=createWebDavFixture(),observation=await observeWebDavCollection(source.config,{fetch:source.fetcher}),scope=observation.source.scope,config=createDefaultKnowledgeBaseConfig();
 config.ingestion.parserRevision=resolvePublicationPreparationSettings().builtinRevision;config.embedding.model='rag-publication-'+'a'.repeat(64);config.embedding.revision='sha256:'+'a'.repeat(64);config.ingestion.preprocessing.removeUrls=true;
 const knowledge={scope,headVersion:'1',source:'active',revision:'1',config,configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config)};
 const context={...scope,actorId:'actor',role:'member',accessMode:'oidc',enforceIsolation:true,requestId:'http'},requestId='12345678-1234-4234-8234-123456789abc';
 const input={observation,sourceKey:'/kb/example.txt',requestId,expectedKnowledgeRevision:'1'},calls=[],bytes=Buffer.from('intro https://x.invalid text'.padEnd(42,'x'));
 let captured;const accepted={binding:{binding:{requestId},bindingDigest:'sha256:'+'b'.repeat(64)},ingestion:{requestId,state:'queued'},handoffStatus:'accepted'};
 const deps={async authorize(){calls.push('auth');},async resolveKnowledge(){calls.push('config');return knowledge;},store:{async acceptAndBind(...args){calls.push('accept');captured=args;return accepted;}}};
 const authorization='Basic '+Buffer.from(source.config.username+':'+source.config.password).toString('base64');
 const options={fetch:async(url,init)=>{calls.push('get');assert.equal(url,source.config.source.origin+'/kb/example.txt');assert.equal(new Headers(init.headers).get('if-match'),'"fixture-v1"');assert.equal(new Headers(init.headers).get('authorization'),authorization);assert.equal(init.redirect,'error');return new Response(bytes,{headers:{etag:'"fixture-v1"','content-type':'text/plain','content-length':'42'}});}};
 return {source,context,input,calls,bytes,knowledge,deps,options,accepted,get captured(){return captured;}};
}
test('conditional source bytes and active T06 hash are passed to atomic intake without exposing credentials',async()=>{
 const f=await fixture(),result=await receiveWebDavObservedDocument(f.input,f.context,f.source.config,f.deps,f.options);
 assert.deepEqual(f.calls,['auth','config','get','auth','auth','accept']);assert.deepEqual(f.captured[0].sourceBytes,f.bytes);
 const expected=await preparePublicationDocument(f.bytes,'example.txt',{},new AbortController().signal,f.knowledge.config);
 assert.equal(f.captured[2].expectedChunkHash,expected.chunkHash);assert.match(f.captured[2].expectedKnowledgeSnapshotDigest,/^sha256:[a-f0-9]{64}$/);
 assert.equal(result.preparation.chunkHash,expected.chunkHash);assert.equal(result.ingestion.state,'queued');assert.equal(result.sourceEvidence.etagMatched,true);assert.equal(result.publicationVerified,false);
 const json=JSON.stringify(result);for(const secret of [f.source.config.username,f.source.config.password,f.bytes.toString()])assert.equal(json.includes(secret),false);
});
test('foreign scope, viewers, malformed input and accessors fail before authority or network IO',async()=>{
 for(const work of [f=>{f.context.corpusId='foreign';},f=>{f.context.role='viewer';},f=>{f.input.sourceKey='/kb/missing.txt';},f=>{f.input.sourceKey='/kb/sub/';},f=>{f.input.sourceKey='/kb/%2e%2e/private.txt';},f=>{f.input.requestId='bad';},f=>{f.input.unexpected=true;}]){
  const f=await fixture();work(f);await assert.rejects(receiveWebDavObservedDocument(f.input,f.context,f.source.config,f.deps,f.options));assert.deepEqual(f.calls,[]);
 }
 const f=await fixture();let touches=0;Object.defineProperty(f.input,'observation',{get(){touches++;throw Error('PRIVATE');}});await assert.rejects(receiveWebDavObservedDocument(f.input,f.context,f.source.config,f.deps,f.options),e=>e.code==='WEBDAV_INGESTION_INVALID');assert.equal(touches,0);assert.deepEqual(f.calls,[]);
});
test('source precondition failure, revocation and stale knowledge cannot enqueue',async()=>{
 for(const stage of ['etag','revoked','revision']){
  const f=await fixture();if(stage==='etag')f.options.fetch=async()=>new Response(null,{status:412});
  if(stage==='revoked'){let n=0;f.deps.authorize=async()=>{if(++n===2)throw Object.assign(Error('PRIVATE'),{code:'RAG_CAPABILITY_FORBIDDEN'});};}
  if(stage==='revision')f.input.expectedKnowledgeRevision='2';
  await assert.rejects(receiveWebDavObservedDocument(f.input,f.context,f.source.config,f.deps,f.options),e=>!e.message.includes('PRIVATE'));assert.equal(f.captured,undefined);
 }
});
test('inputs are owned before awaiting authorization and cancellation cannot relabel unknown COMMIT',async()=>{
 const f=await fixture(),gate=Promise.withResolvers();let n=0;f.deps.authorize=async()=>{if(++n===1)await gate.promise;};
 const work=receiveWebDavObservedDocument(f.input,f.context,f.source.config,f.deps,f.options);f.input.sourceKey='other';f.context.actorId='other';f.source.config.source.connectorId='other';f.source.config.password='MUTATED_PRIVATE';gate.resolve();await work;assert.equal(f.captured[0].sourceKey,'/kb/example.txt');assert.equal(f.captured[1].actorId,'actor');
 const g=await fixture(),controller=new AbortController();g.options.signal=controller.signal;g.deps.store.acceptAndBind=async()=>{controller.abort('PRIVATE');throw new ConnectorMappingError('CONNECTOR_MAPPING_UNKNOWN',g.input.requestId);};
 await assert.rejects(receiveWebDavObservedDocument(g.input,g.context,g.source.config,g.deps,g.options),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN'&&e.requestId===g.input.requestId);
 const h=await fixture(),c=new AbortController();h.options.signal=c.signal;h.deps.store.acceptAndBind=async()=>{c.abort();return h.accepted;};assert.equal((await receiveWebDavObservedDocument(h.input,h.context,h.source.config,h.deps,h.options)).ingestion.state,'queued');
});
test('an elapsed monotonic budget rejects intake even before a delayed timer can fire',async()=>{
 const f=await fixture(),previous=Object.getOwnPropertyDescriptor(performance,'now');let now=0,n=0;
 Object.defineProperty(performance,'now',{configurable:true,value:()=>now});f.deps.authorize=async()=>{if(++n===3)now=31000;};
 try{await assert.rejects(receiveWebDavObservedDocument(f.input,f.context,f.source.config,f.deps,f.options),e=>e.code==='WEBDAV_INGESTION_TIMEOUT');assert.equal(f.captured,undefined);}
 finally{if(previous)Object.defineProperty(performance,'now',previous);else delete performance.now;}
});
