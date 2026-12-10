import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
import {createConfluenceFixture} from '../../../scripts/plan-confluence-sync.mjs';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {receiveConfluenceObservedDocument}=await import('./confluence-ingestion.ts');
const {observeConfluenceSpace,readConfluenceObservedPage}=await import('./confluence-connector.ts');
const {projectConfluencePage}=await import('./confluence-content.ts');
const {createDefaultKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint}=await import('../knowledge/config-schema.ts');
const {resolvePublicationPreparationSettings}=await import('./preparation-settings.ts');
const {ConnectorMappingError}=await import('./postgres-connector-binding-store.ts');
const keys=['RAG_UNIFIED_PUBLICATION_MODE','RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS','RAG_DOCUMENT_PARSER','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'],saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
test.before(()=>Object.assign(process.env,{RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true',RAG_DOCUMENT_PARSER:'builtin',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'}));
test.after(()=>{for(const key of keys){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}});
async function fixture(){
 const source=createConfluenceFixture(),observation=await observeConfluenceSpace(source.config,{fetch:source.fetcher}),scope=observation.source.scope,config=createDefaultKnowledgeBaseConfig();
 config.ingestion.parserRevision=resolvePublicationPreparationSettings().builtinRevision;config.embedding.model='rag-publication-'+'a'.repeat(64);config.embedding.revision='sha256:'+'a'.repeat(64);
 const knowledge={scope,headVersion:'1',source:'active',revision:'1',config,configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config)};
 const context={...scope,actorId:'actor',role:'member',accessMode:'oidc',enforceIsolation:true,requestId:'http'},input={observation,sourceKey:'1',requestId:'12345678-1234-4234-8234-123456789abc',expectedKnowledgeRevision:'1'},calls=[];
 let captured;const accepted={binding:{binding:{requestId:input.requestId}},ingestion:{requestId:input.requestId,state:'queued'}};
 const deps={async authorize(){calls.push('auth');},async resolveKnowledge(){calls.push('config');return knowledge;},store:{async acceptAndBind(...args){calls.push('accept');captured=args;return accepted;}}};
 const authorization='Basic '+Buffer.from(source.config.email+':'+source.config.apiToken).toString('base64');
 const options={fetch:async(url,init)=>{calls.push('get');assert.equal(new URL(url).origin,source.config.source.origin);assert.equal(new URL(url).pathname,'/wiki/api/v2/pages/1');assert.deepEqual([...new URL(url).searchParams],[['body-format','atlas_doc_format'],['status','current']]);const headers=new Headers(init.headers);assert.equal(headers.get('authorization'),authorization);assert.equal(headers.has('if-match'),false);assert.equal(init.redirect,'error');return Response.json(source.pages[0]);}};
 return {source,input,context,knowledge,calls,deps,options,accepted,get captured(){return captured;}};
}
test('current ADF is verified then projected into exact T05 text with explicit source evidence',async()=>{
 const f=await fixture(),projection=projectConfluencePage(f.input.observation,f.source.pages[0]),result=await receiveConfluenceObservedDocument(f.input,f.context,f.source.config,f.deps,f.options);
 assert.deepEqual(f.calls,['auth','config','get','auth','auth','accept']);assert.equal(f.captured[0].sourceBytes.toString(),projection.text);assert.equal(f.captured[2].filename,projection.filename);assert.equal(f.captured[2].expectedChunkHash,result.preparation.chunkHash);
 assert.equal(result.sourceEvidence.uploadedSource,'generated-adf-projection');assert.equal(result.sourceEvidence.originalBodyRetained,false);assert.equal(result.sourceEvidence.originalBodyDigest,projection.originalBodyDigest);assert.equal(result.sourceEvidence.projectionDigest,projection.projectionDigest);assert.equal(result.sourceEvidence.sourceByteHash,projection.textDigest);assert.equal(result.sourceEvidence.versionMatched,true);assert.equal('etagMatched' in result.sourceEvidence,false);assert.equal('byteLengthMatched' in result.sourceEvidence,false);
 const json=JSON.stringify(result);for(const secret of [f.source.config.email,f.source.config.apiToken,projection.text,f.source.pages[0].body.atlas_doc_format.value])assert.equal(json.includes(secret),false);
 assert.equal(result.sourceAclMapping,'unverified');assert.equal(result.publicationVerified,false);
});
test('unobserved IDs, foreign scopes, viewers and accessors fail before any IO',async()=>{
 for(const change of [f=>f.input.sourceKey='3',f=>f.input.sourceKey='../1',f=>f.context.corpusId='foreign',f=>f.context.role='viewer',f=>f.input.requestId='bad']){const f=await fixture();change(f);await assert.rejects(receiveConfluenceObservedDocument(f.input,f.context,f.source.config,f.deps,f.options));assert.deepEqual(f.calls,[]);}
 const f=await fixture();let touches=0;Object.defineProperty(f.source.config,'email',{get(){touches++;throw Error('PRIVATE');}});await assert.rejects(receiveConfluenceObservedDocument(f.input,f.context,f.source.config,f.deps,f.options),e=>e.code==='CONFLUENCE_INGESTION_INVALID');assert.equal(touches,0);assert.deepEqual(f.calls,[]);
});
test('current version, body, title, space and ID changes never enqueue or request historical fallback',async()=>{
 for(const change of [p=>p.version.number++,p=>p.title+='changed',p=>p.spaceId='456',p=>p.id='2',p=>p.body.atlas_doc_format.value=p.body.atlas_doc_format.value.replace('validation','CHANGED')]){
  const f=await fixture(),payload=structuredClone(f.source.pages[0]);change(payload);let calls=0;f.options.fetch=async()=>{calls++;return Response.json(payload);};await assert.rejects(receiveConfluenceObservedDocument(f.input,f.context,f.source.config,f.deps,f.options));assert.equal(calls,1);assert.equal(f.captured,undefined);
 }
 const f=await fixture();f.options.fetch=async()=>new Response(null,{status:404});await assert.rejects(receiveConfluenceObservedDocument(f.input,f.context,f.source.config,f.deps,f.options),e=>e.code==='CONFLUENCE_INGESTION_SOURCE_CHANGED');
});
test('unsupported ADF, revoked authorization and stale knowledge cannot enqueue',async()=>{
 const f=await fixture();f.source.pages[0].body.atlas_doc_format.value=JSON.stringify({type:'doc',version:1,content:[{type:'extension',attrs:{url:'https://private.invalid'}}]});f.input.observation=await observeConfluenceSpace(f.source.config,{fetch:f.source.fetcher});let gets=0;f.options.fetch=async()=>{gets++;return Response.json(f.source.pages[0]);};await assert.rejects(receiveConfluenceObservedDocument(f.input,f.context,f.source.config,f.deps,f.options));assert.equal(gets,1);assert.equal(f.captured,undefined);
 for(const stage of ['revoked','revision']){const g=await fixture();if(stage==='revoked'){let n=0;g.deps.authorize=async()=>{if(++n===2)throw Object.assign(Error('PRIVATE'),{code:'RAG_CAPABILITY_FORBIDDEN'});};}else g.input.expectedKnowledgeRevision='2';await assert.rejects(receiveConfluenceObservedDocument(g.input,g.context,g.source.config,g.deps,g.options),e=>!e.message.includes('PRIVATE'));assert.equal(g.captured,undefined);}
});
test('credentials and inputs are owned before await; successful and unknown commits survive cancellation',async()=>{
 const f=await fixture(),gate=Promise.withResolvers();let n=0;f.deps.authorize=async()=>{if(++n===1)await gate.promise;};const work=receiveConfluenceObservedDocument(f.input,f.context,f.source.config,f.deps,f.options);f.input.sourceKey='2';f.context.actorId='other';f.source.config.apiToken='MUTATED_PRIVATE';gate.resolve();await work;assert.equal(f.captured[0].sourceKey,'1');assert.equal(f.captured[1].actorId,'actor');
 for(const unknown of [true,false]){const g=await fixture(),controller=new AbortController();g.options.signal=controller.signal;g.deps.store.acceptAndBind=async()=>{controller.abort();if(unknown)throw new ConnectorMappingError('CONNECTOR_MAPPING_UNKNOWN',g.input.requestId);return g.accepted;};if(unknown)await assert.rejects(receiveConfluenceObservedDocument(g.input,g.context,g.source.config,g.deps,g.options),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN');else assert.equal((await receiveConfluenceObservedDocument(g.input,g.context,g.source.config,g.deps,g.options)).ingestion.state,'queued');}
});
test('single-page response budgets, malformed JSON, status errors and aborts fail closed',async()=>{
 const cases=[()=>new Response('PRIVATE',{headers:{'content-type':'text/html'}}),()=>new Response('{',{headers:{'content-type':'application/json'}}),()=>new Response('{}',{headers:{'content-type':'application/json','content-length':'4194305'}}),()=>new Response(null,{status:302}),()=>Response.json({}, {status:403}),()=>new Response(new Uint8Array([255]),{headers:{'content-type':'application/json'}})];
 for(const response of cases){const f=await fixture();await assert.rejects(readConfluenceObservedPage(f.source.config,f.input.observation,'1',{fetch:async()=>response()}),e=>e.name==='ConfluenceConnectorError'&&!e.message.includes('PRIVATE'));}
 const f=await fixture(),controller=new AbortController();controller.abort();let gets=0;await assert.rejects(readConfluenceObservedPage(f.source.config,f.input.observation,'1',{signal:controller.signal,fetch:async()=>{gets++;return Response.json(f.source.pages[0]);}}),e=>e.code==='CONFLUENCE_CANCELLED');assert.equal(gets,0);
});
test('elapsed monotonic intake budget prevents acceptance even before timer callbacks',async()=>{
 const f=await fixture(),previous=Object.getOwnPropertyDescriptor(performance,'now');let now=0,n=0;Object.defineProperty(performance,'now',{configurable:true,value:()=>now});f.deps.authorize=async()=>{if(++n===3)now=31000;};try{await assert.rejects(receiveConfluenceObservedDocument(f.input,f.context,f.source.config,f.deps,f.options),e=>e.code==='CONFLUENCE_INGESTION_TIMEOUT');assert.equal(f.captured,undefined);}finally{if(previous)Object.defineProperty(performance,'now',previous);else delete performance.now;}
});
test('over-budget and late responses are cancelled and reader locks released',async()=>{
 const f=await fixture();let cancelled=0;const oversized=new Response(new ReadableStream({pull(c){c.enqueue(new Uint8Array(4194305));},cancel(){cancelled++;}}),{headers:{'content-type':'application/json'}});
 await assert.rejects(readConfluenceObservedPage(f.source.config,f.input.observation,'1',{fetch:async()=>oversized}),e=>e.code==='CONFLUENCE_LIMIT');assert.equal(cancelled,1);assert.equal(oversized.body.locked,false);
 const controller=new AbortController(),gate=Promise.withResolvers(),started=Promise.withResolvers();let lateCancelled=0;const late=new Response(new ReadableStream({cancel(){lateCancelled++;}}),{headers:{'content-type':'application/json'}});
 const work=readConfluenceObservedPage(f.source.config,f.input.observation,'1',{signal:controller.signal,fetch:async()=>{started.resolve();return gate.promise;}});await started.promise;controller.abort();await assert.rejects(work,e=>e.code==='CONFLUENCE_CANCELLED');gate.resolve(late);await new Promise(resolve=>setImmediate(resolve));assert.equal(lateCancelled,1);assert.equal(late.body.locked,false);
});
