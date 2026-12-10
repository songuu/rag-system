import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
import {createS3Fixture} from '../../../scripts/plan-s3-sync.mjs';
import {createWebDavFixture} from '../../../scripts/plan-webdav-sync.mjs';
import {createConfluenceFixture} from '../../../scripts/plan-confluence-sync.mjs';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {replaceS3ObservedDocument,receiveS3ObservedDocument,replaceS3ObservedDocumentWithWithdrawal}=await import('./s3-ingestion.ts');
const {replaceWebDavObservedDocument,receiveWebDavObservedDocument,replaceWebDavObservedDocumentWithWithdrawal}=await import('./webdav-ingestion.ts');
const {replaceConfluenceObservedDocument,receiveConfluenceObservedDocument,replaceConfluenceObservedDocumentWithWithdrawal}=await import('./confluence-ingestion.ts');
const {observeS3Prefix}=await import('./s3-connector.ts'),{observeWebDavCollection}=await import('./webdav-connector.ts'),{observeConfluenceSpace}=await import('./confluence-connector.ts');
const {projectConfluencePage}=await import('./confluence-content.ts');
const {createDefaultKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint}=await import('../knowledge/config-schema.ts');
const {resolvePublicationPreparationSettings}=await import('./preparation-settings.ts');
const {ConnectorMappingError}=await import('./postgres-connector-binding-store.ts');
const keys=['RAG_UNIFIED_PUBLICATION_MODE','RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS','RAG_DOCUMENT_PARSER','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'],saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
test.before(()=>Object.assign(process.env,{RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true',RAG_DOCUMENT_PARSER:'builtin',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'}));
test.after(()=>{for(const key of keys){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}});
const providers=[['S3',createS3Fixture,observeS3Prefix,'kb/example.txt',replaceS3ObservedDocument,receiveS3ObservedDocument,replaceS3ObservedDocumentWithWithdrawal],['WEBDAV',createWebDavFixture,observeWebDavCollection,'/kb/example.txt',replaceWebDavObservedDocument,receiveWebDavObservedDocument,replaceWebDavObservedDocumentWithWithdrawal],['CONFLUENCE',createConfluenceFixture,observeConfluenceSpace,'1',replaceConfluenceObservedDocument,receiveConfluenceObservedDocument,replaceConfluenceObservedDocumentWithWithdrawal]];
async function fixture(provider){
 const [name,create,observe,sourceKey,replace,first,withdraw]=provider,source=create(),observation=await observe(source.config,{fetch:source.fetcher}),scope=observation.source.scope,config=createDefaultKnowledgeBaseConfig();
 config.ingestion.parserRevision=resolvePublicationPreparationSettings().builtinRevision;config.embedding.model='rag-publication-'+'a'.repeat(64);config.embedding.revision='sha256:'+'a'.repeat(64);
 const knowledge={scope,headVersion:'1',source:'active',revision:'1',config,configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config)};
 const context={...scope,actorId:'actor',role:'member',accessMode:'oidc',enforceIsolation:true,requestId:'http'},input={observation,sourceKey,requestId:'12345678-1234-4234-8234-123456789abc',expectedKnowledgeRevision:'1',expected:{requestId:'12345678-1234-4234-8234-123456789def',bindingDigest:'sha256:'+'b'.repeat(64),bindingRevision:'1'}},calls=[];
 const bytes=name==='CONFLUENCE'?Buffer.from(projectConfluencePage(observation,source.pages[0]).text):Buffer.from('conditional replacement'.padEnd(42,'x'));let captured;
 const accepted={binding:{bindingRevision:'2',predecessor:input.expected},ingestion:{requestId:input.requestId,state:'queued',replayed:false}};
 const deps={async authorize(){calls.push('auth');},async resolveKnowledge(){calls.push('config');return knowledge;},store:{async acceptAndBind(){throw Error('FIRST_INTAKE_MUST_NOT_RUN');},async acceptReplacement(...args){calls.push('replace');captured=args;return accepted;},async acceptReplacementWithWithdrawal(...args){calls.push('withdraw');captured=args;return accepted;}}};
 const options={fetch:async()=>{calls.push('get');return name==='CONFLUENCE'?Response.json(source.pages[0]):new Response(bytes,{headers:{etag:'"fixture-v1"','content-type':'text/plain','content-length':'42'}});}};
 return {name,source,input,context,calls,deps,options,bytes,accepted,run:()=>replace(input,context,source.config,deps,options),first:()=>first(input,context,source.config,deps,options),withdraw:()=>withdraw(input,context,source.config,deps,options),get captured(){return captured;}};
}
function withWithdrawal(f){f.input.withdrawal={requestId:'12345678-1234-4234-8234-123456789aaa',expectedRevision:'3'};f.accepted.binding.withdrawal={...f.input.withdrawal,documentId:'upload:'+f.input.expected.requestId,withdrawalRevision:'4',action:'revoke',physicalDeletionAuthorized:false};return f;}
for(const provider of providers){
 test(provider[0]+' replacement verifies current source/T06 and submits explicit predecessor to atomic CAS',async()=>{
  assert.equal(typeof provider[4],'function');const f=await fixture(provider),result=await f.run();assert.deepEqual(f.calls,['auth','config','get','auth','auth','replace']);assert.deepEqual(f.captured[0].sourceBytes,f.bytes);assert.deepEqual(f.captured[3],f.input.expected);assert.equal(f.captured[2].expectedChunkHash,result.preparation.chunkHash);assert.match(f.captured[2].expectedKnowledgeSnapshotDigest,/^sha256:[a-f0-9]{64}$/);assert.equal(typeof f.captured[4].deadlineAt,'number');assert.equal(result.operation,'replace-before-publication');assert.equal(result.publicationVerified,false);assert.equal(result.checkpointAdvanced,false);
 });
 test(provider[0]+' replacement rejects missing/unsafe predecessor and first-intake extras before IO',async()=>{
  for(const change of [f=>delete f.input.expected,f=>f.input.expected=null,f=>f.input.expected.requestId=f.input.requestId,f=>f.input.expected.bindingRevision='0',f=>f.input.expected.bindingRevision='9223372036854775807',f=>f.input.expected.bindingDigest='bad',f=>f.input.expected.extra=true,f=>f.input.withdrawal={},f=>f.context.role='viewer',f=>f.context.corpusId='foreign']){const f=await fixture(provider);change(f);await assert.rejects(f.run());assert.deepEqual(f.calls,[]);}
  const f=await fixture(provider);let touched=0;Object.defineProperty(f.input.expected,'bindingRevision',{get(){touched++;throw Error('PRIVATE');}});await assert.rejects(f.run(),e=>e.code===f.name+'_INGESTION_INVALID');assert.equal(touched,0);assert.deepEqual(f.calls,[]);
  const g=await fixture(provider);await assert.rejects(g.first(),e=>e.code===g.name+'_INGESTION_INVALID');assert.deepEqual(g.calls,[]);
 });
 test(provider[0]+' source failure, revoked authority, stale knowledge and cancellation never replace',async()=>{
  for(const stage of ['source','authority','knowledge','cancel']){const f=await fixture(provider);if(stage==='source')f.options.fetch=async()=>new Response(null,{status:412});if(stage==='authority'){let n=0;f.deps.authorize=async()=>{if(++n===2)throw Object.assign(Error('PRIVATE'),{code:'RAG_CAPABILITY_FORBIDDEN'});};}if(stage==='knowledge')f.input.expectedKnowledgeRevision='2';if(stage==='cancel'){const c=new AbortController();c.abort();f.options.signal=c.signal;}await assert.rejects(f.run(),e=>!e.message.includes('PRIVATE'));assert.equal(f.captured,undefined);}
 });
 test(provider[0]+' owns the CAS predecessor and source observation before awaiting authorization',async()=>{
  const f=await fixture(provider),gate=Promise.withResolvers();let n=0;f.deps.authorize=async()=>{if(++n===1)await gate.promise;};const expected=structuredClone(f.input.expected),work=f.run();f.input.expected.bindingRevision='2';f.input.expected.bindingDigest='sha256:'+'0'.repeat(64);f.input.observation.source.connectorId='MUTATED';f.context.actorId='other';gate.resolve();await work;assert.deepEqual(f.captured[3],expected);assert.equal(f.captured[1].actorId,'actor');
 });
 test(provider[0]+' preserves conflict/withdrawal/UNKNOWN and successful COMMIT despite late cancellation',async()=>{
  for(const code of ['CONNECTOR_MAPPING_CONFLICT','CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED','CONNECTOR_MAPPING_UNKNOWN',null]){const f=await fixture(provider),c=new AbortController();f.options.signal=c.signal;f.deps.store.acceptReplacement=async()=>{c.abort();if(code)throw new ConnectorMappingError(code,f.input.requestId);return f.accepted;};if(code)await assert.rejects(f.run(),e=>e.code===code&&e.requestId===f.input.requestId);else assert.equal((await f.run()).ingestion.state,'queued');}
 });
 test(provider[0]+' rejects an elapsed monotonic budget before attempting replacement',async()=>{
  const f=await fixture(provider),previous=Object.getOwnPropertyDescriptor(performance,'now');let now=0,n=0;Object.defineProperty(performance,'now',{configurable:true,value:()=>now});f.deps.authorize=async()=>{if(++n===3)now=31000;};try{await assert.rejects(f.run(),e=>e.code===f.name+'_INGESTION_TIMEOUT');assert.equal(f.captured,undefined);}finally{if(previous)Object.defineProperty(performance,'now',previous);else delete performance.now;}
 });
 test(provider[0]+' explicit withdrawal validates current source/T06 and sends both CAS identities atomically',async()=>{
  assert.equal(typeof provider[6],'function');const f=withWithdrawal(await fixture(provider)),result=await f.withdraw();assert.deepEqual(f.calls,['auth','config','get','auth','auth','withdraw']);assert.deepEqual(f.captured[0].sourceBytes,f.bytes);assert.deepEqual(f.captured[3],f.input.expected);assert.deepEqual(f.captured[4],f.input.withdrawal);assert.equal(f.captured[2].expectedChunkHash,result.preparation.chunkHash);assert.equal(typeof f.captured[5].deadlineAt,'number');assert.equal(result.operation,'replace-with-withdrawal');assert.deepEqual(result.binding.withdrawal,f.accepted.binding.withdrawal);assert.equal(result.publicationVerified,false);assert.equal(result.checkpointAdvanced,false);
 });
 test(provider[0]+' withdrawal identity is closed, independent and rejected by non-withdrawal entry points',async()=>{
  for(const change of [f=>delete f.input.withdrawal,f=>f.input.withdrawal=null,f=>f.input.withdrawal.requestId=f.input.requestId,f=>f.input.withdrawal.requestId=f.input.expected.requestId,f=>f.input.withdrawal.expectedRevision='0',f=>f.input.withdrawal.expectedRevision='9223372036854775807',f=>f.input.withdrawal.extra=true,f=>f.input.expected.bindingDigest='bad',f=>f.context.role='viewer',f=>f.context.corpusId='foreign']){const f=withWithdrawal(await fixture(provider));change(f);await assert.rejects(f.withdraw());assert.deepEqual(f.calls,[]);}
  const f=withWithdrawal(await fixture(provider));let touched=0;Object.defineProperty(f.input.withdrawal,'requestId',{get(){touched++;throw Error('PRIVATE');}});await assert.rejects(f.withdraw(),e=>e.code===f.name+'_INGESTION_INVALID');assert.equal(touched,0);assert.deepEqual(f.calls,[]);
  for(const method of ['first','run']){const g=withWithdrawal(await fixture(provider));await assert.rejects(g[method](),e=>e.code===g.name+'_INGESTION_INVALID');assert.deepEqual(g.calls,[]);}
 });
 test(provider[0]+' withdrawal never starts on source change, revocation, knowledge mismatch or pre-cancel',async()=>{
  for(const stage of ['source','authority','knowledge','cancel']){const f=withWithdrawal(await fixture(provider));if(stage==='source')f.options.fetch=async()=>new Response(null,{status:412});if(stage==='authority'){let n=0;f.deps.authorize=async()=>{if(++n===2)throw Object.assign(Error('PRIVATE'),{code:'RAG_CAPABILITY_FORBIDDEN'});};}if(stage==='knowledge')f.input.expectedKnowledgeRevision='2';if(stage==='cancel'){const c=new AbortController();c.abort();f.options.signal=c.signal;}await assert.rejects(f.withdraw(),e=>!e.message.includes('PRIVATE'));assert.equal(f.captured,undefined);}
 });
 test(provider[0]+' owns both binding and withdrawal identities before its first await',async()=>{
  const f=withWithdrawal(await fixture(provider)),gate=Promise.withResolvers();let n=0;f.deps.authorize=async()=>{if(++n===1)await gate.promise;};const expected=structuredClone(f.input.expected),withdrawal=structuredClone(f.input.withdrawal),work=f.withdraw();f.input.expected.bindingRevision='2';f.input.withdrawal.expectedRevision='4';f.input.withdrawal.requestId='12345678-1234-4234-8234-123456789bbb';gate.resolve();await work;assert.deepEqual(f.captured[3],expected);assert.deepEqual(f.captured[4],withdrawal);
 });
 test(provider[0]+' withdrawal COMMIT success and UNKNOWN cannot become late cancellation',async()=>{
  for(const code of ['CONNECTOR_MAPPING_CONFLICT','CONNECTOR_MAPPING_UNKNOWN',null]){const f=withWithdrawal(await fixture(provider)),c=new AbortController();f.options.signal=c.signal;f.deps.store.acceptReplacementWithWithdrawal=async()=>{c.abort();if(code)throw new ConnectorMappingError(code,f.input.requestId);return f.accepted;};if(code)await assert.rejects(f.withdraw(),e=>e.code===code&&e.requestId===f.input.requestId);else assert.equal((await f.withdraw()).operation,'replace-with-withdrawal');}
 });
 test(provider[0]+' withdrawal never starts after its monotonic budget expires',async()=>{
  const f=withWithdrawal(await fixture(provider)),previous=Object.getOwnPropertyDescriptor(performance,'now');let now=0,n=0;Object.defineProperty(performance,'now',{configurable:true,value:()=>now});f.deps.authorize=async()=>{if(++n===3)now=31000;};try{await assert.rejects(f.withdraw(),e=>e.code===f.name+'_INGESTION_TIMEOUT');assert.equal(f.captured,undefined);}finally{if(previous)Object.defineProperty(performance,'now',previous);else delete performance.now;}
 });
}
