import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {setImmediate as nextTurn,setTimeout as delay} from 'node:timers/promises';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const o=await import('./corpus-seal-observer.ts');
const a=await import('./corpus-provider-adapters.ts');
const p=await import('./corpus-physical-row.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
const {createPublicationChunk}=await import('./milvus-publication-generation.ts');
const {ConsistencyLevelEnum}=await import('@zilliz/milvus2-sdk-node');
function wire(x,m,chunkIndex,options={}){const content=options.content??'seal evidence '+chunkIndex,vector=options.vector??Array(768).fill(0),bytes=Buffer.alloc(3072);vector.forEach((value,i)=>bytes.writeFloatLE(value,i*4));const embeddingBase64=bytes.toString('base64');
  const logicalChunkId=createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['external']},{documentId:m.documentId,generation:Number(m.documentGeneration),documentVersion:m.contentVersion,trustLevel:'external',chunkIndex,content,embedding:vector},768).id;
  const body={profile:'corpus-physical-row/v1',...f.scope,shardId:x.shardId,physicalGeneration:x.plan.shards[x.shardId].physicalGeneration,indexFingerprint:x.plan.indexFingerprint,
   embeddingRevision:x.embedding.revision,embeddingDimension:768,documentId:m.documentId,documentGeneration:m.documentGeneration,contentVersion:m.contentVersion,chunkIndex,logicalChunkId,
   sourceManifestDigest:m.manifestDigest,sourceDescriptorDigest:f.sha('e'),canonicalMetadataDigest:m.canonicalMetadataDigest,trustLevel:'external',content,embeddingBase64,
   source:null,page:null,startOffset:null,endOffset:null,filterMetadata:{filename:'a.pdf',file_type:'pdf',uploaded_at:'2026-11-11T00:00:00.000Z',page_number:null,custom:options.metadata??{weight:1.25}}};
  return {...body,rowDigest:p.computeCorpusPhysicalRowDigest(body)};}
function fixture(count=3){const members=f.members();members[0].chunkCount=count;const plan=f.plan({},members),embedding=f.knowledge().config.embedding,shardId=members[0].shardId;
 const rows=Array.from({length:count},(_,chunkIndex)=>wire({plan,embedding,shardId},members[0],chunkIndex));
 return {plan,members,embedding,shardId,rows};}
function bind(x,provider){const shard=x.plan.shards[x.shardId];const b={requestId:x.plan.requestId,...f.scope,buildFence:x.plan.buildFence,attemptId:x.plan.attemptId,shardId:x.shardId,provider,
 operationId:shard[provider].operationId,physicalGeneration:shard.physicalGeneration,planDigest:x.plan.planDigest,snapshotDigest:x.plan.snapshotDigest,indexFingerprint:x.plan.indexFingerprint,
 reservedName:shard[provider].reservedName,backendId:f.id(90),backendIdentity:provider==='elasticsearch'?'elasticsearch-cluster:fixture':'fixture-milvus',resourceId:provider==='milvus'?'123':'index_uuid'};
 return {...b,ownerMarker:''};}
const {corpusProviderOwnerMarker}=await import('./corpus-provider-dispatch.ts');
function binding(x,provider){const b=bind(x,provider);return {...b,ownerMarker:corpusProviderOwnerMarker(b)};}
function milvus(x,b){const stored=x.rows.map(a.corpusPhysicalRowToMilvus),schema=a.buildCorpusMilvusCollectionSchema(b);const calls=[];
 const client={config:{maxRetries:0},isGlobal:false,channelOptions:{'grpc.enable_retries':0},channelPool:{},
  async hasCollection(){return {status:{error_code:'Success'},value:true};},async describeCollection(){return {status:{error_code:'Success'},collection_name:b.reservedName,collectionID:b.resourceId,
   schema:{name:b.reservedName,description:schema.description,enable_dynamic_field:false,fields:schema.fields.map(field=>({...field,dataType:field.data_type}))}};},
  async listAliases(){return {status:{error_code:'Success'},aliases:[]};},async describeIndex(){return {status:{error_code:'Success'},index_descriptions:[{field_name:'embedding',index_name:'corpus_embedding_v1',state:'Finished',params:[{key:'index_type',value:'HNSW'},{key:'metric_type',value:'COSINE'},{key:'params',value:JSON.stringify({M:16,efConstruction:128})}]}]};},
  async query(request){calls.push(request);assert.equal(request.consistency_level,ConsistencyLevelEnum.Strong);
   if(request.output_fields[0]==='count(*)')return {status:{error_code:'Success'},data:[{'count(*)':String(stored.length)}]};
   assert.ok(request.limit>=1&&request.limit<=64);const ids=request.filter.startsWith('id in ')?JSON.parse(request.filter.slice('id in '.length)):[JSON.parse(request.filter.slice('id == '.length))];assert.equal(request.limit,ids.length);return {status:{error_code:'Success'},data:stored.filter(row=>ids.includes(row.id)).toReversed()};},
  async count(){throw new Error('SDK count loses Strong');},async queryIterator(){throw new Error('SDK iterator is not a seal snapshot');}};
 return {client,stored,calls};}
function es(x,b){let requests=0,closed;const calls=[],stored=x.rows.map(a.corpusPhysicalRowToElasticsearch).sort((l,r)=>Buffer.compare(Buffer.from(l.id),Buffer.from(r.id)));
 const client={transport:{[Symbol('max retries')]:0},async info(){return {cluster_uuid:'fixture'};},indices:{async get(){return {[b.reservedName]:{settings:{index:{uuid:b.resourceId,blocks:{write:'true'}}},aliases:{},mappings:a.buildCorpusElasticsearchMapping(b)}};}},
  async openPointInTime(){return {id:'pit-open',_shards:{failed:0}};},async search(request,options){assert.equal(options.maxRetries,0);assert.ok(request.size>=1&&request.size<=64);assert.deepEqual(request.query,{match_all:{}});calls.push(request);
   const start=request.search_after?stored.findIndex(row=>row.id===request.search_after[0])+1:0;requests++;
   return {pit_id:'pit-'+requests,timed_out:false,_shards:{failed:0},hits:{total:{value:stored.length,relation:'eq'},hits:stored.slice(start,start+request.size).map((row,i)=>({_id:row.id,_index:b.reservedName,_source:row,sort:[row.id,start+i]}))}};},
  async closePointInTime(request){closed=request.id;return {succeeded:true};}};
 return {client,stored,calls,get closed(){return closed;},get requests(){return requests;}};}

function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
async function turnsUntil(predicate,limit=40){for(let i=0;i<limit;i++){if(predicate())return true;await nextTurn();}return predicate();}
function watched(promise){let settled=false;const outcome=promise.then(value=>({value}),error=>({error})).then(result=>{settled=true;return result;});return {outcome,get settled(){return settled;}};}
function controlledMilvus(x,b){
 const state=milvus(x,b),original=state.client.query,started=[];let released=false,active=0,peak=0;
 state.client.query=async request=>{
  if(request.output_fields[0]==='count(*)')return original(request);
  const gate=deferred(),entry={request,gate,settled:false};started.push(entry);active++;peak=Math.max(peak,active);
  try{if(!released)await gate.promise;return await original(request);}finally{active--;entry.settled=true;}
 };
 return {...state,started,get peak(){return peak;},releaseAll(){released=true;for(const entry of started)entry.gate.resolve();}};
}

test('Milvus reads at most four bounded Strong batches per wave and waits for every batch before the next wave',async()=>{
 const x=fixture(320),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus');
 const baseline=await o.observeCorpusMilvusSeal({client:milvus(x,b).client,binding:b,expected}),state=controlledMilvus(x,b);
 const observed=watched(o.observeCorpusMilvusSeal({client:state.client,binding:b,expected}));let initialCount,afterPartialCount;
 try{
  await turnsUntil(()=>state.started.length>=4);initialCount=state.started.length;
  if(initialCount>=4){for(const index of [2,0,1])state.started[index].gate.resolve();await turnsUntil(()=>state.started.slice(0,3).every(entry=>entry.settled));await turnsUntil(()=>state.started.length>4,10);}
  afterPartialCount=state.started.length;
 }finally{state.releaseAll();}
 const result=await observed.outcome;assert.ifError(result.error);
 assert.equal(initialCount,4);assert.equal(afterPartialCount,4);assert.equal(state.peak,4);
 assert.equal(result.value.rowCount,320);assert.equal(result.value.readbackDigest,baseline.readbackDigest);
 const pages=state.calls.filter(request=>request.output_fields[0]!=='count(*)'),byId=new Map(state.stored.map(row=>[row.id,row]));
 assert.equal(pages.length,5);assert.equal(state.calls.filter(request=>request.output_fields[0]==='count(*)').length,2);
 for(const request of pages){const ids=JSON.parse(request.filter.slice('id in '.length));assert.equal(request.consistency_level,ConsistencyLevelEnum.Strong);assert.ok(ids.length<=64&&request.limit===ids.length);
  assert.ok(128*1024+ids.reduce((sum,id)=>sum+Buffer.byteLength(JSON.stringify(byId.get(id)))+3072+4096,0)<=1024*1024);}
});

for(const failure of ['rejection','abort','timeout'])test('Milvus drains issued point queries after '+failure+' and never starts a later wave',async()=>{
  const x=fixture(320),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),state=controlledMilvus(x,b),controller=new AbortController();
  const observed=watched(o.observeCorpusMilvusSeal({client:state.client,binding:b,expected,signal:controller.signal,timeoutMs:failure==='timeout'?25:30000}));
  let returnedBeforeDrain,startedBeforeDrain,pendingBeforeDrain;
  try{
   await turnsUntil(()=>state.started.length>=4);
   assert.ok(state.started.length>=1);
   if(failure==='rejection')state.started[0].gate.reject(new Error('private native query failure'));
   if(failure==='abort')controller.abort();
   if(failure==='timeout')await delay(50);
   await turnsUntil(()=>observed.settled,10);
   returnedBeforeDrain=observed.settled;startedBeforeDrain=state.started.length;pendingBeforeDrain=state.started.filter(entry=>!entry.settled).length;
  }finally{state.releaseAll();}
  const result=await observed.outcome;
  if(pendingBeforeDrain)assert.equal(returnedBeforeDrain,false,failure+' returned while a native query was still pending');
  assert.ok(startedBeforeDrain<=4);assert.equal(state.started.length,startedBeforeDrain);
  assert.equal(result.error?.code,'CORPUS_SEAL_OBSERVATION_UNAVAILABLE');assert.equal(result.error?.cause,undefined);assert.doesNotMatch(result.error?.message??'',/private native/);
});

test('Milvus serializes current-owner callbacks while point queries remain independently bounded',async()=>{
 const x=fixture(320),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),state=milvus(x,b);let active=0,peak=0,checks=0;
 const result=await o.observeCorpusMilvusSeal({client:state.client,binding:b,expected,assertCurrent:async()=>{active++;checks++;peak=Math.max(peak,active);try{await nextTurn();}finally{active--;}}});
 assert.equal(result.rowCount,320);assert.equal(peak,1);assert.ok(checks>=2*(5+4));
});

test('Milvus waits for the actual current-owner callback after its timeout and issues no metadata read',async()=>{
 const x=fixture(),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),state=milvus(x,b),gate=deferred();let checks=0,metadataReads=0;
 const old=state.client.hasCollection;state.client.hasCollection=async(...args)=>{metadataReads++;return old(...args);};
 const observed=watched(o.observeCorpusMilvusSeal({client:state.client,binding:b,expected,timeoutMs:5,assertCurrent:async()=>{checks++;await gate.promise;}}));let returnedBeforeCallback;
 try{await turnsUntil(()=>checks===1);await delay(20);returnedBeforeCallback=observed.settled;}finally{gate.resolve();}
 const result=await observed.outcome;assert.equal(returnedBeforeCallback,false);assert.equal(checks,1);assert.equal(metadataReads,0);assert.equal(state.calls.length,0);
 assert.equal(result.error?.code,'CORPUS_SEAL_OBSERVATION_UNAVAILABLE');assert.equal(result.error?.cause,undefined);
});

for(const stop of ['timeout','abort'])test('Milvus stops metadata RPCs after a late hasCollection acknowledgement following '+stop,async()=>{
 const x=fixture(),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),state=milvus(x,b),gate=deferred(),controller=new AbortController();
 const hasCollection=state.client.hasCollection,metadataCalls=[];let started=0;
 state.client.hasCollection=async(...args)=>{started++;await gate.promise;return hasCollection(...args);};
 for(const method of ['describeCollection','listAliases','describeIndex']){const original=state.client[method];state.client[method]=async(...args)=>{metadataCalls.push(method);return original(...args);};}
 const observed=watched(o.observeCorpusMilvusSeal({client:state.client,binding:b,expected,signal:controller.signal,timeoutMs:stop==='timeout'?5:30000}));let returnedBeforeAcknowledgement;
 try{
  assert.equal(await turnsUntil(()=>started===1),true);
  if(stop==='abort')controller.abort();else await delay(20);
  await turnsUntil(()=>observed.settled,10);returnedBeforeAcknowledgement=observed.settled;
 }finally{gate.resolve();}
 const result=await observed.outcome;
 assert.equal(returnedBeforeAcknowledgement,false);assert.equal(started,1);
 assert.equal(result.error?.code,'CORPUS_SEAL_OBSERVATION_UNAVAILABLE');assert.equal(result.error?.cause,undefined);
 assert.deepEqual(metadataCalls,[]);assert.equal(state.calls.length,0);
});

test('a failed serialized owner check prevents queued point reads and later owner callbacks',async()=>{
 const x=fixture(320),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),state=milvus(x,b);let checks=0;
 await assert.rejects(o.observeCorpusMilvusSeal({client:state.client,binding:b,expected,assertCurrent:async()=>{checks++;if(checks===6)throw new Error('private owner state');await nextTurn();}}),
  error=>error.code==='CORPUS_SEAL_OBSERVATION_UNAVAILABLE'&&!error.cause&&!error.message.includes('private'));
 assert.equal(checks,6);assert.ok(state.calls.filter(request=>request.output_fields[0]!=='count(*)').length<=1);
});

test('expected index consumes validated rows and retains compact descriptors, never full payloads',async()=>{const x=fixture();const expected=await o.buildCorpusSealExpectedIndex(x);
 assert.equal(expected.profile,'corpus-seal-expectations/v1');assert.equal(expected.descriptorCount,3);assert.equal(expected.manifest.rowCount,3);
 assert.ok(expected.descriptorBytes<16*1024*1024);assert.equal(Object.isFrozen(expected),true);assert.doesNotMatch(JSON.stringify(expected),/seal evidence|embeddingBase64|filterMetadata/);
 await assert.rejects(o.buildCorpusSealExpectedIndex({...x,rows:x.rows.slice(1)}));await assert.rejects(o.buildCorpusSealExpectedIndex({...x,rows:[x.rows[0],x.rows[0],x.rows[2]]}));
 await assert.rejects(o.buildCorpusSealExpectedIndex({...x,rows:[{...x.rows[0],content:'tampered'},...x.rows.slice(1)]}));});

test('small rows batch Strong point queries and PIT pages within 64 rows and one MiB',async()=>{
 const x=fixture(130),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),s=milvus(x,b);
 assert.equal((await o.observeCorpusMilvusSeal({client:s.client,binding:b,expected})).rowCount,130);
 const pages=s.calls.filter(request=>request.output_fields[0]!=='count(*)');assert.equal(pages.length,3);assert.deepEqual(pages.map(page=>page.limit),[64,64,2]);
 assert.ok(pages.every(page=>page.filter.startsWith('id in ')));const eb=binding(x,'elasticsearch'),other=es(x,eb);
 assert.equal((await o.observeCorpusElasticsearchSeal({client:other.client,binding:eb,expected})).rowCount,130);assert.equal(other.requests,3);assert.equal(other.closed,'pit-3');
 assert.deepEqual(other.calls.map(page=>page.size),[64,64,2]);
});

test('mixed Unicode, control-escaped near-maximum content, metadata and real F32 vectors use byte-bounded pages',async()=>{
 const x=fixture(70),vector=Array.from({length:768},(_,i)=>Math.fround(Math.sin(i)*0.0314159265));
 x.rows=x.rows.map((_,i)=>wire(x,x.members[0],i,{content:i===0?'中'.repeat(21600):i===1?'\u0001'.repeat(42000):'small '+i,metadata:{large_a:'元'.repeat(400),large_b:'元'.repeat(400),large_c:'元'.repeat(400)},vector}));
 const expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),s=milvus(x,b);assert.equal((await o.observeCorpusMilvusSeal({client:s.client,binding:b,expected})).rowCount,70);
 const byId=new Map(s.stored.map(row=>[row.id,row])),pages=s.calls.filter(page=>page.output_fields[0]!=='count(*)');assert.ok(pages.length>1&&pages.length<70);
 for(const page of pages){const ids=JSON.parse(page.filter.slice('id in '.length)),budget=128*1024+ids.reduce((sum,id)=>sum+Buffer.byteLength(JSON.stringify(byId.get(id)))+3072+4096,0);assert.ok(budget<=1024*1024);assert.ok(ids.length<=64);}
 const eb=binding(x,'elasticsearch'),other=es(x,eb);assert.equal((await o.observeCorpusElasticsearchSeal({client:other.client,binding:eb,expected})).rowCount,70);
 const max=Math.max(...other.stored.map(row=>Buffer.byteLength(JSON.stringify(row))+4096));for(const page of other.calls)assert.ok(128*1024+page.size*max<=1024*1024);
 assert.ok(other.calls[0].size<64);assert.equal(other.closed,'pit-'+other.requests);
});

test('a legal near-maximum escaped single row remains observable with dense F32 and large metadata',async()=>{
 const x=fixture(1);x.rows=[wire(x,x.members[0],0,{content:'\u0001'.repeat(43000),metadata:{large_a:'元'.repeat(450),large_b:'元'.repeat(450),large_c:'元'.repeat(400)},vector:Array.from({length:768},(_,i)=>Math.fround(i%2?3.4028234663852886e38:1.401298464324817e-45))})];
 const expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),s=milvus(x,b);assert.equal((await o.observeCorpusMilvusSeal({client:s.client,binding:b,expected})).rowCount,1);
 assert.equal(s.calls.find(page=>page.output_fields[0]!=='count(*)').limit,1);const eb=binding(x,'elasticsearch'),other=es(x,eb);assert.equal((await o.observeCorpusElasticsearchSeal({client:other.client,binding:eb,expected})).rowCount,1);assert.equal(other.calls[0].size,1);
});

test('Milvus rejects a wrong-group, extra, missing or duplicate row inside a batch',async()=>{
 for(const mutate of [(r,s)=>r.data[0]=s.stored.at(-1),(r,s)=>r.data.push(s.stored.at(-1)),r=>r.data.pop(),r=>r.data[1]=r.data[0]]){
  const x=fixture(130),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),s=milvus(x,b),original=s.client.query;
  s.client.query=async request=>{const result=await original(request);if(request.output_fields[0]!=='count(*)')mutate(result,s);return result;};await assert.rejects(o.observeCorpusMilvusSeal({client:s.client,binding:b,expected}));
 }
});

test('Milvus reads actual vectors under explicit Strong and exact IDs with counts before and after',async()=>{const x=fixture(),b=binding(x,'milvus'),s=milvus(x,b),expected=await o.buildCorpusSealExpectedIndex(x);let checks=0;
 const observed=await o.observeCorpusMilvusSeal({client:s.client,binding:b,expected,assertCurrent:async()=>{checks++;}});
 assert.equal(observed.manifestDigest,expected.manifest.manifestDigest);assert.equal(observed.rowCount,3);assert.equal(observed.productionAuthorized,false);assert.equal(observed.writerDrained,false);
 assert.match(observed.schemaDigest,/^sha256:[a-f0-9]{64}$/);assert.match(observed.readbackDigest,/^sha256:[a-f0-9]{64}$/);assert.ok(checks>3);
 assert.equal(s.calls.filter(r=>r.output_fields[0]==='count(*)').length,2);assert.equal(s.calls.filter(r=>r.output_fields[0]!=='count(*)').length,1);});

test('Milvus rejects altered vectors, missing/duplicate/extra visible rows, and identity/index drift',async()=>{for(const mutate of [s=>s.stored[0].embedding[0]=1,s=>s.stored.pop(),s=>s.stored.push(s.stored[0]),
 s=>s.client.listAliases=async()=>({status:{error_code:'Success'},aliases:['foreign']}),s=>s.client.describeIndex=async()=>({status:{error_code:'Success'},index_descriptions:[]}),
 s=>{const original=s.client.describeCollection;s.client.describeCollection=async()=>({...await original(),collectionID:'999'});}]){
 const x=fixture(),b=binding(x,'milvus'),s=milvus(x,b),expected=await o.buildCorpusSealExpectedIndex(x);mutate(s);await assert.rejects(o.observeCorpusMilvusSeal({client:s.client,binding:b,expected}));}});

test('ES complete single PIT has exact totals, strict cursors and always closes latest PIT',async()=>{const x=fixture(),b=binding(x,'elasticsearch'),s=es(x,b),expected=await o.buildCorpusSealExpectedIndex(x);
 const observed=await o.observeCorpusElasticsearchSeal({client:s.client,binding:b,expected});assert.equal(observed.rowCount,3);assert.equal(observed.manifestDigest,expected.manifest.manifestDigest);
 assert.equal(observed.writerDrained,false);assert.equal(observed.productionAuthorized,false);assert.equal(s.closed,'pit-1');assert.equal(s.requests,1);});

test('ES rejects page omissions, duplicate IDs, bad totals, sort/cursor, foreign index and mutated payload',async()=>{for(const mutate of [r=>r.hits.hits=[],r=>r.hits.total.relation='gte',r=>r.hits.total.value++,r=>r.hits.total.value=String(r.hits.total.value),
 r=>r.hits.hits[0]._index='foreign',r=>r.hits.hits[0].sort=[r.hits.hits[0]._id,-1],r=>r.hits.hits[0]._source.content='tampered',r=>r.timed_out=true,r=>r._shards.failed=1]){
 const x=fixture(),b=binding(x,'elasticsearch'),s=es(x,b),expected=await o.buildCorpusSealExpectedIndex(x),original=s.client.search;s.client.search=async(...args)=>{const r=await original(...args);mutate(r);return r;};
 await assert.rejects(o.observeCorpusElasticsearchSeal({client:s.client,binding:b,expected}));assert.equal(s.closed,'pit-1');}});

test('ES missing write block, schema/UUID changes or PIT close failure never returns observation',async()=>{for(const mutate of [s=>{const old=s.client.indices.get;s.client.indices.get=async()=>{const r=await old();Object.values(r)[0].settings.index.blocks.write=false;return r;};},
 s=>{const old=s.client.indices.get;s.client.indices.get=async()=>{const r=await old();Object.values(r)[0].settings.index.uuid='different';return r;};},s=>s.client.closePointInTime=async()=>({succeeded:false})]){
 const x=fixture(),b=binding(x,'elasticsearch'),s=es(x,b),expected=await o.buildCorpusSealExpectedIndex(x);mutate(s);await assert.rejects(o.observeCorpusElasticsearchSeal({client:s.client,binding:b,expected}));}});

test('ES rejects array-shaped dynamic field types while accepting native string mapping types',async()=>{
 const x=fixture(),b=binding(x,'elasticsearch'),expected=await o.buildCorpusSealExpectedIndex(x);
 for(const type of ['double',['double']]){const s=es(x,b),old=s.client.indices.get;s.client.indices.get=async()=>{const r=await old();Object.values(r)[0].mappings.properties.filter_metadata.properties.custom.properties={weight:{type}};return r;};
  if(Array.isArray(type))await assert.rejects(o.observeCorpusElasticsearchSeal({client:s.client,binding:b,expected}));
  else assert.equal((await o.observeCorpusElasticsearchSeal({client:s.client,binding:b,expected})).rowCount,3);
 }
});

test('ES duplicate rows and a nonprogressing cursor reject even with a forged exact total',async()=>{
 const x=fixture(130),b=binding(x,'elasticsearch'),s=es(x,b),expected=await o.buildCorpusSealExpectedIndex(x);const original=s.client.search;let first;
 s.client.search=async(...args)=>{const row=await original(...args);if(!first)first=structuredClone(row.hits.hits[0]);else row.hits.hits[0]=first;return row;};
 await assert.rejects(o.observeCorpusElasticsearchSeal({client:s.client,binding:b,expected}));assert.equal(s.closed,'pit-2');
});

test('ES checks every hit in a batch and continues from the actual cursor after short pages',async()=>{
 const x=fixture(),b=binding(x,'elasticsearch'),expected=await o.buildCorpusSealExpectedIndex(x),duplicate=es(x,b),old=duplicate.client.search;
 duplicate.client.search=async(...args)=>{const result=await old(...args);result.hits.hits[1]=result.hits.hits[0];return result;};
 await assert.rejects(o.observeCorpusElasticsearchSeal({client:duplicate.client,binding:b,expected}));assert.equal(duplicate.closed,'pit-1');
 const short=es(x,b),search=short.client.search;short.client.search=async(...args)=>{const result=await search(...args);result.hits.hits=result.hits.hits.slice(0,1);return result;};
 assert.equal((await o.observeCorpusElasticsearchSeal({client:short.client,binding:b,expected})).rowCount,3);assert.equal(short.requests,3);assert.equal(short.closed,'pit-3');
});

test('changed collection/index identity after readback, count drift, and lost freshness fail closed',async()=>{
 const x=fixture(),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus');
 for(const mutate of [s=>{let n=0;const old=s.client.query;s.client.query=async(...args)=>{const r=await old(...args);if(args[0].output_fields[0]==='count(*)'&&++n===2)r.data[0]['count(*)']='4';return r;};},
 s=>{let n=0;const old=s.client.listAliases;s.client.listAliases=async()=>++n===2?{status:{error_code:'Success'},aliases:['new-alias']}:old();}]){
  const s=milvus(x,b);mutate(s);await assert.rejects(o.observeCorpusMilvusSeal({client:s.client,binding:b,expected}));
 }
 const eb=binding(x,'elasticsearch'),esState=es(x,eb);let calls=0;const old=esState.client.indices.get;
 esState.client.indices.get=async()=>{const r=await old();if(++calls===2)Object.values(r)[0].settings.index.uuid='replacement';return r;};
 await assert.rejects(o.observeCorpusElasticsearchSeal({client:esState.client,binding:eb,expected}));assert.equal(esState.closed,'pit-1');
 const fresh=es(x,eb);await assert.rejects(o.observeCorpusElasticsearchSeal({client:fresh.client,binding:eb,expected,assertCurrent:async()=>{if(fresh.requests)throw new Error('stale source');}}));
 assert.equal(fresh.closed,'pit-1');assert.equal(fresh.requests,1);
});

test('SDK timeout and close rejection return a redacted observation error',async()=>{
 const x=fixture(),expected=await o.buildCorpusSealExpectedIndex(x),b=binding(x,'milvus'),s=milvus(x,b),gate=deferred();let queries=0;
 s.client.query=async()=>{queries++;return gate.promise;};
 const observed=watched(o.observeCorpusMilvusSeal({client:s.client,binding:b,expected,timeoutMs:5}));let returnedBeforeQuery;
 try{await turnsUntil(()=>queries===1);await delay(20);returnedBeforeQuery=observed.settled;}finally{gate.resolve({status:{error_code:'Success'},data:[{'count(*)':'3'}]});}
 const timedOut=await observed.outcome;assert.equal(returnedBeforeQuery,false);assert.equal(queries,1);
 assert.equal(timedOut.error?.code,'CORPUS_SEAL_OBSERVATION_UNAVAILABLE');assert.equal(timedOut.error?.cause,undefined);
 const eb=binding(x,'elasticsearch'),other=es(x,eb);other.client.closePointInTime=async()=>{throw new Error('raw backend secret');};
 await assert.rejects(o.observeCorpusElasticsearchSeal({client:other.client,binding:eb,expected}),error=>error.code==='CORPUS_SEAL_OBSERVATION_UNAVAILABLE'&&!error.message.includes('secret')&&!error.cause);
});

test('forged expectations, scope mismatch, abort and unbounded responses are rejected',async()=>{const x=fixture(),b=binding(x,'milvus'),s=milvus(x,b),expected=await o.buildCorpusSealExpectedIndex(x);
 await assert.rejects(o.observeCorpusMilvusSeal({client:s.client,binding:b,expected:{...expected}}));
 await assert.rejects(o.observeCorpusMilvusSeal({client:s.client,binding:{...b,planDigest:f.sha('f')},expected}));
 const controller=new AbortController();controller.abort();await assert.rejects(o.observeCorpusMilvusSeal({client:s.client,binding:b,expected,signal:controller.signal}));
 s.client.query=async()=>({status:{error_code:'Success'},data:[{'count(*)':'3'}],padding:'x'.repeat(1024*1024)});
 await assert.rejects(o.observeCorpusMilvusSeal({client:s.client,binding:b,expected}));});

test('PIT cursor capture never invokes getters or Proxy traps, and closes the known PIT on failure',async()=>{for(const proxy of [false,true]){
 const x=fixture(),b=binding(x,'elasticsearch'),s=es(x,b),expected=await o.buildCorpusSealExpectedIndex(x);let touched=0;
 // Promise resolution must be allowed to probe then before the SDK result is inspected.
 s.client.search=async()=>proxy?new Proxy({},{get(_target,key){if(key==='then')return undefined;touched++;throw new Error('trap');},getOwnPropertyDescriptor(){touched++;throw new Error('trap');}}):Object.defineProperty({},'pit_id',{enumerable:true,get(){touched++;throw new Error('getter');}});
 await assert.rejects(o.observeCorpusElasticsearchSeal({client:s.client,binding:b,expected}));assert.equal(touched,0);assert.equal(s.closed,'pit-open');}});

test('maximum shard index consumes 13500 rows from a generator and retains only bounded descriptor metadata',async()=>{
 const x=fixture(1),base=x.members[0];x.members=[];const {corpusBuildShardId,compareCorpusBuildDocumentIds}=await import('./corpus-build-protocol.ts');
 for(let n=0;x.members.length<14;n++){const documentId='seal-large-'+String(n).padStart(5,'0');if(corpusBuildShardId(documentId)===x.shardId)x.members.push({...base,documentId,chunkCount:x.members.length===13?500:1000});}
 x.members.sort((l,r)=>compareCorpusBuildDocumentIds(l.documentId,r.documentId));x.plan=f.plan({},x.members);let yielded=0;
 function* rows(){for(const member of x.members)for(let i=0;i<member.chunkCount;i++){yielded++;yield wire(x,member,i);}}
 const expected=await o.buildCorpusSealExpectedIndex({...x,rows:rows()});assert.equal(yielded,13500);assert.equal(expected.descriptorCount,13500);
 assert.ok(expected.descriptorBytes<16*1024*1024);assert.ok(Buffer.byteLength(JSON.stringify(expected))<4096);assert.doesNotMatch(JSON.stringify(expected),/embeddingBase64|seal evidence/);
});
