import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
import {parseBenchArguments,runIndexLayoutBenchmark,main,fixtureVector} from './index-layout-bench.mjs';
const namespace='t08a_0123456789abcdef';
const env={T08A_MILVUS_ADDRESS:'127.0.0.1:19530',T08A_ELASTICSEARCH_URL:'http://127.0.0.1:9200'};
const small=['--namespace',namespace,'--documents','10','--chunks-per-document','2','--dimension','8','--samples','10','--concurrency','2','--output','.codex-tmp/t08a-fixture-result.json'];
test('default dry-run computes 1000/100000 plans without constructing a client or writing output',async()=>{
 let calls=0;const result=await main([],{}, {createPorts:async()=>{calls++;assert.fail('no network');},writeOutput:async()=>assert.fail('no implicit output'),report:()=>{}});
 assert.equal(calls,0);assert.equal(result.executionMode,'dry-run');assert.equal(result.documents,1000);assert.equal(result.chunks,100000);assert.equal(result.productionQualityMeasured,false);assert.equal(result.layouts.length,2);
});
test('execute requires explicit namespace, local endpoints, strict budgets and safe output',()=>{
 for(const args of [['--execute'],['--unknown'],['--documents','1001'],['--documents','1000','--chunks-per-document','101'],['--samples','0'],['--namespace','rag_existing'],['--namespace',namespace,'--namespace',namespace],['--output','../outside.json'],['--output','.codex-tmp/../outside.json']])assert.throws(()=>parseBenchArguments(args,env));
 for(const key of Object.keys(env))assert.throws(()=>parseBenchArguments(['--execute',...small],{...env,[key]:key.includes('MILVUS')?'remote:19530':'http://example.test:9200'}));
 assert.equal(parseBenchArguments(['--execute',...small],env).execute,true);
});
function portsFixture(){
 const events=[],counts=new Map();let rows=0,cleaned=0;
 return {events,get rows(){return rows;},get cleaned(){return cleaned;},ports:{
  async assertAbsent(resources){events.push('absent');assert.ok(resources.length);},
  async create(resource){events.push('create');counts.set(resource.collectionName,0);return {name:resource.collectionName};},
  async insert(resource,batch){events.push('insert');rows+=batch.length;counts.set(resource.collectionName,counts.get(resource.collectionName)+batch.length);},
  async sealVerify(resource){events.push('verify');assert.equal(counts.get(resource.collectionName),resource.chunkCount);return {count:resource.chunkCount,verifiedSamples:0};},
  async searchResource(){return {dense:[],lexical:[]};},
  async cleanup(){cleaned++;events.push('cleanup');return {removed:true};},async close(){events.push('close');},
 }};
}
test('bounded execution builds both layouts, preserves ordering, and cleans only created receipts',async()=>{
 const f=portsFixture(),options=parseBenchArguments(['--execute',...small],env);
 const result=await runIndexLayoutBenchmark(options,f.ports);
 assert.equal(f.events[0],'absent');assert.equal(f.events.at(-1),'close');assert.ok(f.rows>=60&&f.rows<80);assert.equal(f.cleaned,f.events.filter(e=>e==='create').length);
 assert.ok(result.layouts.every(l=>l.queryScenarios.length===4&&l.incremental.insertedChunks<=l.initial.insertedChunks));
 assert.equal(result.layouts[0].incremental.insertedChunks,20);assert.equal(result.productionQualityMeasured,false);
});
test('existing namespace or uncertain create cannot be treated as owned data',async()=>{
 const f=portsFixture();f.ports.assertAbsent=async()=>{throw new Error('exists');};
 await assert.rejects(runIndexLayoutBenchmark(parseBenchArguments(['--execute',...small],env),f.ports),/benchmark failed/i);
 assert.equal(f.rows,0);assert.equal(f.cleaned,0);assert.equal(f.events.at(-1),'close');
 const g=portsFixture();g.ports.create=async()=>{throw new Error('unknown create');};
 await assert.rejects(runIndexLayoutBenchmark(parseBenchArguments(['--execute',...small],env),g.ports));assert.equal(g.cleaned,0);
});
test('tombstone leakage or scope mismatch fails the complete run and retains a failure report',async()=>{
 for(const bad of ['scope','tombstone']){
 const f=portsFixture();f.ports.searchResource=async(resource,filter,query)=>({dense:[{documentId:bad==='tombstone'?'doc-0000':query.document.documentId,documentVersion:query.document.documentVersion,chunkIndex:0,tenantId:bad==='scope'?'other':query.scope.tenantId,corpusId:query.scope.corpusId,trustLevel:'external',generation:resource.generation,score:1}],lexical:[]});
 await assert.rejects(runIndexLayoutBenchmark(parseBenchArguments(['--execute',...small],env),f.ports),e=>e.report?.status==='failed'&&e.report.productionQualityMeasured===false);
 assert.ok(f.cleaned>0);
 }
});
test('fixture vectors are deterministic finite unit vectors without loading a model',()=>{
 const a=fixtureVector('doc',3,16),b=fixtureVector('doc',3,16);assert.deepEqual(a,b);assert.notDeepEqual(a,fixtureVector('doc',4,16));assert.ok(Math.abs(a.reduce((s,v)=>s+v*v,0)-1)<0.00001);
});

test('local adapter cleanup binds owner markers and physical identities, retaining uncertain creates',async()=>{
 const {createLocalBenchmarkPorts}=await import('./lib/index-layout-bench-adapters.mjs');
 const options=parseBenchArguments(['--execute',...small],env),r={collectionName:'codex_t08a_0123456789abcdef_s0_g1',indexName:'codex-layout-t08a-0123456789abcdef-s0-g1'};
 function fakes(){
  const state={collection:null,index:null,deletes:0,drops:0};
  const milvus={async hasCollection(){return {status:{error_code:'Success'},value:state.collection!==null};},async createCollection(input){state.collection={collection_name:input.collection_name,collectionID:'12345',schema:{description:input.description}};return {error_code:'Success'};},async describeCollection(){return {status:{error_code:'Success'},...state.collection};},async dropCollection(){state.drops++;state.collection=null;return {error_code:'Success'};},async closeConnection(){}};
  const es={indices:{async exists(){return state.index!==null;},async create(input){state.index={mappings:input.mappings,settings:{index:{uuid:'owned-uuid'}}};return {acknowledged:true};},async get(){return {[r.indexName]:state.index};},async delete(){state.deletes++;state.index=null;return {acknowledged:true};}},async close(){}};
  return {state,milvus,es};
 }
 const first=fakes(),ports=await createLocalBenchmarkPorts(options,first);
 await ports.assertAbsent([r]);const receipt=await ports.create(r,{plan:{embedding:{dimension:8},planDigest:'sha256:'+'a'.repeat(64)}});
 first.state.index.settings.index.uuid='different-physical-index';await assert.rejects(ports.cleanup(receipt),/identity/);assert.equal(first.state.deletes,0);assert.equal(first.state.drops,0);
 first.state.index.settings.index.uuid='owned-uuid';assert.equal((await ports.cleanup(receipt)).removed,true);assert.equal(first.state.deletes,1);assert.equal(first.state.drops,1);await ports.close();
 for(const response of [{acknowledged:false},{}]){
  const third=fakes();third.es.indices.delete=async()=>response;
  const unconfirmed=await createLocalBenchmarkPorts(options,third);
  const candidate=await unconfirmed.create(r,{plan:{embedding:{dimension:8},planDigest:'sha256:'+'a'.repeat(64)}});
  await assert.rejects(unconfirmed.cleanup(candidate),/acknowledgement/);
  assert.equal(third.state.drops,0);assert.ok(third.state.index);
  assert.equal(unconfirmed.diagnostics().resources[0].uncertain,true);
  assert.equal((await unconfirmed.cleanupPending())[0].removed,false);await unconfirmed.close();
 }
 let entered;const started=new Promise(resolve=>{entered=resolve;});
 const fourth=fakes();fourth.milvus.createCollection=async()=>{entered();return new Promise(()=>{});};
 const racing=await createLocalBenchmarkPorts(options,fourth),controller=new AbortController();
 const creation=racing.create(r,{plan:{embedding:{dimension:8},planDigest:'sha256:'+'a'.repeat(64)},signal:controller.signal}).catch(error=>error);
 await started;controller.abort();
 assert.equal((await racing.cleanupPending())[0].reason,'uncertain-rpc-retained','abort must mark uncertain before outer cleanup begins');
 assert.ok(await creation instanceof Error);await racing.close();
 const fifth=fakes(),cancelled=await createLocalBenchmarkPorts(options,fifth),cancelSignal=new AbortController();
 const neverStarted=cancelled.create(r,{plan:{embedding:{dimension:8},planDigest:'sha256:'+'a'.repeat(64)},signal:cancelSignal.signal}).catch(error=>error);
 cancelSignal.abort();assert.ok(await neverStarted instanceof Error);assert.equal(fifth.state.collection,null,'cancel before dispatch must not create a collection');await cancelled.close();
 const sixth=fakes();let esClosed=0;sixth.milvus.closeConnection=()=>{throw new Error('close failed');};sixth.es.close=async()=>{esClosed++;};
 const failingClose=await createLocalBenchmarkPorts(options,sixth);await assert.rejects(failingClose.close(),/did not close/);assert.equal(esClosed,1);
 const startup=fakes();let startupReads=0;
 Object.defineProperty(startup.milvus,'connectPromise',{get(){startupReads++;return Promise.reject(new Error('startup unavailable'));}});
 const notReady=await createLocalBenchmarkPorts(options,startup);
 await assert.rejects(notReady.assertAbsent([r]),/startup unavailable/);assert.equal(startupReads,1);assert.equal(startup.state.collection,null);await notReady.close();
 const second=fakes();second.milvus.createCollection=async()=>new Promise(()=>{});
 const unknown=await createLocalBenchmarkPorts(options,{...second,rpcTimeoutMs:5});
 await assert.rejects(unknown.create(r,{plan:{embedding:{dimension:8},planDigest:'sha256:'+'a'.repeat(64)}}),/deadline/);
 assert.equal((await unknown.cleanupPending())[0].reason,'uncertain-rpc-retained');assert.equal(second.state.drops,0);assert.equal(second.state.deletes,0);assert.equal(unknown.diagnostics().resources[0].uncertain,true);await unknown.close();
});

test('execute persists a pending ownership plan before any resource mutation',async()=>{
 const f=portsFixture(),reports=[];
 const create=f.ports.create;f.ports.create=async(...args)=>{assert.equal(reports[0]?.status,'pending');return create(...args);};
 await main(['--execute',...small],env,{createPorts:async()=>f.ports,writeOutput:async(_file,report)=>reports.push(structuredClone(report)),report:()=>{}});
 assert.equal(reports[0].plannedResources.length>0,true);assert.equal(reports.at(-1).status,'completed');
});


test('immutable pending sidecar survives the final report rewrite',async t=>{
 const {randomBytes}=await import('node:crypto');const {readFile,unlink}=await import('node:fs/promises');
 const suffix=randomBytes(8).toString('hex'),filename='.codex-tmp/t08a-journal-test-'+suffix+'.json';
 t.after(async()=>{for(const file of [filename,filename+'.pending'])await unlink(file).catch(error=>{if(error.code!=='ENOENT')throw error;});});
 const f=portsFixture();f.ports.diagnostics=()=>({ownershipMarker:'fixture-owner'});
 const create=f.ports.create;f.ports.create=async(...args)=>{const pending=JSON.parse(await readFile(filename+'.pending','utf8'));assert.equal(pending.status,'pending');assert.equal(pending.resourceAudit.ownershipMarker,'fixture-owner');return create(...args);};
 const args=[...small];args[args.indexOf('--namespace')+1]='t08a_'+suffix;args[args.indexOf('--output')+1]=filename;
 await main(['--execute',...args],env,{createPorts:async()=>f.ports,report:()=>{}});
 assert.equal(JSON.parse(await readFile(filename,'utf8')).status,'completed');
 assert.equal(JSON.parse(await readFile(filename+'.pending','utf8')).status,'pending');
});


test('a failed query cancels peers and never starts another RPC after client cleanup',async()=>{
 const f=portsFixture();let calls=0,release;
 const gate=new Promise(resolve=>{release=resolve;});
 f.ports.searchResource=async()=>{calls++;if(calls===1){await new Promise(resolve=>setImmediate(resolve));throw new Error('injected query failure');}return gate;};
 const run=runIndexLayoutBenchmark(parseBenchArguments(['--execute',...small],env),f.ports);
 await assert.rejects(run,/benchmark failed/i);assert.equal(f.events.at(-1),'close');
 const callsAtClose=calls;release({dense:[],lexical:[]});await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(calls,callsAtClose,'no peer may resume sampling after the run closes clients');
});
