import test from 'node:test';
import assert from 'node:assert/strict';
import {createBackupV2Reader,createBackupV2Wire,decodeBackupV2MilvusRow,BackupV2ProviderError,getBackupV2FailureStage} from './rag-backup-provider-v2.mjs';
import {providerFixture,corpusProviderFixture} from './test-fixtures/rag-backup-provider-v2-fixture.mjs';

test('Milvus backup archives actual F32 bytes including negative zero with Strong complete coverage',async()=>{
 const f=await providerFixture('milvus');const reader=createBackupV2Reader(f.options);
 try{
  const descriptor=await reader.describe(f.resource);assert.equal(descriptor.dimension,2);
  const rows=[];for await(const row of reader.read(f.resource))rows.push(row);
  assert.equal(rows.length,2);assert.equal(Object.hasOwn(rows[0].data,'embedding'),false);
  const original=decodeBackupV2MilvusRow(rows[0],descriptor,f.resource);
  assert.equal(Object.is(original.embedding[1],-0),true);
  assert.equal(original.embedding[0],Math.fround(0.1));
  assert.equal(f.events.filter(e=>e.type==='count').length,2);
  assert.ok(f.requests.filter(r=>r.output_fields).every(r=>r.consistency_level===0));
 }finally{await reader.close();}
 assert.equal(f.closed,1);
});

test('Elasticsearch backup scans a full PIT and archives actual native ids and source',async()=>{
 const f=await providerFixture('elasticsearch');const reader=createBackupV2Reader(f.options);
 try{const rows=[];for await(const row of reader.read(f.resource))rows.push(row);
  assert.deepEqual(rows.map(r=>r.id),['es-native-0','es-native-1']);
  assert.deepEqual(rows[0].data,f.rows[0].row);assert.equal(f.events.filter(e=>e.type==='pit-close').length,1);
 }finally{await reader.close();}
});
test('whole-backend admission finishes for every principal before the first actual provider row',async()=>{
 const es=await providerFixture('elasticsearch'),milvus=await providerFixture('milvus'),events=[];
 milvus.resource.resourceKey='sha256:'+'d'.repeat(64);
 const reader=createBackupV2Reader({clientForResource:async resource=>{events.push(resource.provider);if(resource.provider==='milvus')throw new Error('PRIVATE_METADATA_FAILURE');return es.client;},
  readExpectedRows:async function*(){events.push('actual-rows');yield*es.rows;}});
 await assert.rejects(reader.admit([es.resource,milvus.resource]));assert.deepEqual(events,['elasticsearch','milvus']);assert.equal(es.events.some(e=>e.type==='pit-close'),false);await assert.rejects(reader.close());
});
test('Elasticsearch may omit redundant search analyzers without changing supported document schema',async()=>{
 const f=await providerFixture('elasticsearch'),original=f.client.indices.get;
 f.client.indices.get=async(...args)=>{const found=await original(...args);delete found[f.resource.resourceName].mappings.properties.content.search_analyzer;return found;};
 const reader=createBackupV2Reader(f.options);
 try{const records=[];for await(const row of reader.read(f.resource))records.push(row);assert.equal(records.length,2);}
 finally{await reader.close();}
});
test('different search analyzers and metadata exceeding quarantine restore capacity cannot complete a source',async()=>{
 for(const mode of ['different-analyzer','oversized-meta']){
  const f=await providerFixture('elasticsearch'),original=f.client.indices.get;
  f.client.indices.get=async(...args)=>{const found=await original(...args),mapping=found[f.resource.resourceName].mappings;if(mode==='different-analyzer')mapping.properties.content.search_analyzer='standard';else mapping._meta={description:'x'.repeat(32768)};return found;};
  const reader=createBackupV2Reader(f.options);await assert.rejects(reader.describe(f.resource));await assert.rejects(reader.close());
 }
});

test('missing, duplicated, foreign or altered native rows cannot complete a backup',async()=>{
 for(const mode of ['missing','duplicate','foreign','altered']){
  const f=await providerFixture('milvus');f.mode=mode;const reader=createBackupV2Reader(f.options);
  await assert.rejects(async()=>{for await(const _row of reader.read(f.resource)){void _row;}});
  await assert.rejects(reader.close());
 }
});

test('weak counts and changing source physical identity fail closed',async()=>{
 for(const mode of ['wrong-count','different-id']){
  const f=await providerFixture('milvus');f.mode=mode;const reader=createBackupV2Reader(f.options);
  await assert.rejects(async()=>{for await(const _row of reader.read(f.resource)){void _row;}});
  await assert.rejects(reader.close());
 }
});

test('PIT duplicate pagination and incomplete totals fail and still attempt cleanup',async()=>{
 for(const mode of ['duplicate','wrong-count']){
  const f=await providerFixture('elasticsearch');f.mode=mode;const reader=createBackupV2Reader(f.options);
  await assert.rejects(async()=>{for await(const _row of reader.read(f.resource)){void _row;}});
  assert.equal(f.events.filter(e=>e.type==='pit-close').length,1);await assert.rejects(reader.close());
 }
});

test('a caller stopping a resource stream early cannot make close report settled success',async()=>{
 const f=await providerFixture('milvus'),reader=createBackupV2Reader(f.options);
 for await(const _row of reader.read(f.resource)){void _row;break;}
 await assert.rejects(reader.close());
});

test('cancelled reads and raw provider errors produce safe diagnostics',async()=>{
 const f=await providerFixture('milvus'),controller=new AbortController();f.mode='provider-error';
 const reader=createBackupV2Reader({...f.options,signal:controller.signal});
 await assert.rejects(async()=>{for await(const _row of reader.read(f.resource)){void _row;}},error=>{
  assert.equal(JSON.stringify(error).includes('PRIVATE_PASSWORD'),false);assert.equal(error.message.includes('PRIVATE_PASSWORD'),false);return true;
 });await assert.rejects(reader.close());
 const g=await providerFixture('milvus');controller.abort(new Error('PRIVATE_CANCEL'));
 const cancelled=createBackupV2Reader({...g.options,signal:controller.signal});
 await assert.rejects(cancelled.describe(g.resource));await assert.rejects(cancelled.close());
});

test('the original manifest oracle must finish before any native row or count read',async()=>{
 const f=await providerFixture('milvus');const reader=createBackupV2Reader({...f.options,readExpectedRows:async function*(){for(const row of f.rows)yield row;throw new Error('invalid historical manifest');}});
 await assert.rejects(async()=>{for await(const row of reader.read(f.resource)){void row;}});
 assert.equal(f.requests.length,0);await assert.rejects(reader.close());
});

test('SDK semaphore bounds raw work and transfers queued slots without a new caller overtaking',async()=>{
 const wire=createBackupV2Wire();let active=0,max=0,finished=0;
 const run=()=>wire.rpc(async()=>{active++;max=Math.max(max,active);try{await new Promise(resolve=>setTimeout(resolve,1));finished++;return {ok:true};}finally{active--;}});
 await Promise.all(Array.from({length:80},run));await wire.finish();assert.equal(finished,80);assert.equal(max,4);
});

test('close waits for an admitted raw RPC and cannot hide its late result',async()=>{
 const f=await providerFixture('milvus');let release,startedResolve,settled=false;
 const blocked=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{startedResolve=resolve;});
 const original=f.client.query;f.client.query=async input=>{if(input.output_fields[0]==='count(*)'){startedResolve();await blocked;settled=true;}return original(input);};
 const reader=createBackupV2Reader(f.options),iterator=reader.read(f.resource),next=iterator.next();
 const outcome=next.then(value=>({value}),error=>({error}));
 await Promise.race([started,outcome.then(()=>{throw new Error('read stopped before native count');})]);
 let closed=false;const closing=reader.close();void closing.then(()=>{closed=true;},()=>{closed=true;});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(closed,false);assert.equal(f.closed,0);
 release();assert.ok((await outcome).error);await assert.rejects(closing);assert.equal(settled,true);assert.equal(f.closed,1);
 await assert.rejects(reader.close());
});

test('close accounts for a client admitted after an asynchronous factory boundary',async()=>{
 const f=await providerFixture('milvus');let release;const gate=new Promise(resolve=>{release=resolve;});
 const reader=createBackupV2Reader({...f.options,clientForResource:async()=>{await gate;return f.client;}});
 const pending=reader.describe(f.resource);const result=pending.then(value=>({value}),error=>({error}));const closing=reader.close();
 assert.equal(f.closed,0);release();assert.ok((await result).error);await assert.rejects(closing);assert.equal(f.closed,1);
});

test('native vector bit changes and non-F32 values cannot pass canonical comparison',async()=>{
 for(const mode of ['altered-vector','non-f32']){
  const f=await providerFixture('milvus');f.mode=mode;const reader=createBackupV2Reader(f.options);
  await assert.rejects(async()=>{for await(const row of reader.read(f.resource)){void row;}});await assert.rejects(reader.close());
 }
});

test('single RPC deadlines remain bounded independently of a long backup job',async()=>{
 const wire=createBackupV2Wire({timeoutMs:4*60*60*1000,rpcTimeoutMs:17});assert.equal(wire.remaining(),17);await wire.finish();
 assert.throws(()=>createBackupV2Wire({rpcTimeoutMs:30001}));
});

test('shared corpus backup checks sealed native metadata and preserves physical generation, digest and F32',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const f=await corpusProviderFixture(provider),reader=createBackupV2Reader(f.options);const descriptor=await reader.describe(f.resource),records=[];
  for await(const row of reader.read(f.resource))records.push(row);await reader.close();assert.equal(records.length,1);
  assert.equal(records[0].data.physical_generation,f.physical.physicalGeneration);assert.equal(records[0].data.row_digest,f.physical.rowDigest);
  if(provider==='milvus')assert.equal(Object.is(decodeBackupV2MilvusRow(records[0],descriptor,f.resource).embedding[0],-0),true);
  else assert.equal(records[0].data.embedding_base64,f.physical.embeddingBase64);
 }
});

test('a corpus row with an invalid digest cannot be admitted even when a faulty oracle repeats it',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const f=await corpusProviderFixture(provider);f.rows[0].row.row_digest='sha256:'+'e'.repeat(64);const reader=createBackupV2Reader(f.options);
  await assert.rejects(async()=>{for await(const row of reader.read(f.resource)){void row;}});await assert.rejects(reader.close());
 }
});

test('source Elasticsearch descriptors must be restorable under the same bounded settings contract',async()=>{
 for(const [key,value]of [['number_of_shards','9'],['number_of_replicas','4'],['number_of_shards',undefined],['number_of_replicas',undefined]]){
  const f=await providerFixture('elasticsearch'),get=f.client.indices.get;
  f.client.indices.get=async(...args)=>{const result=await get(...args);if(value===undefined)delete result[f.resource.resourceName].settings.index[key];else result[f.resource.resourceName].settings.index[key]=value;return result;};
  const reader=createBackupV2Reader(f.options);await assert.rejects(reader.describe(f.resource));await assert.rejects(reader.close());
 }
});

test('only immutable branded constant stages survive diagnostics; forged fields and native secrets do not',async()=>{
 const owned=new BackupV2ProviderError('Milvus identity');assert.equal(getBackupV2FailureStage(owned),'Milvus identity');assert.equal(Object.isFrozen(owned),true);
 assert.throws(()=>{owned.message='PRIVATE_SECRET';});assert.equal(getBackupV2FailureStage({...owned,message:'PRIVATE_SECRET'}),undefined);
 assert.equal(getBackupV2FailureStage(new Error('Milvus identity')),undefined);assert.equal(new BackupV2ProviderError('PRIVATE_SECRET').message.includes('PRIVATE_SECRET'),false);
 for(const [mode,expected]of [['different-id','Milvus identity'],['altered','Milvus canonical bijection'],['provider-error','native RPC'],['oracle-error','expected canonical oracle']]){
  const f=await providerFixture('milvus');f.mode=mode;const reader=createBackupV2Reader({...f.options,...(mode==='oracle-error'?{readExpectedRows:async function*(){throw new Error('PRIVATE_SECRET');}}:{})});
  await assert.rejects(async()=>{for await(const row of reader.read(f.resource)){void row;}},error=>{assert.equal(getBackupV2FailureStage(error),expected);assert.equal(JSON.stringify(error).includes('PRIVATE'),false);return true;});await assert.rejects(reader.close());
 }
});

// Keep the wave fixtures local: these use the public modules and cannot install
// SDK stubs or source transforms that would affect the other provider tests.
{
const {setImmediate:turn}=await import('node:timers/promises');
const {backupV2Digest,encodeBackupV2MilvusRecord}=await import('./rag-backup-provider-v2.mjs');
const {createBackupV2Restorer}=await import('./rag-backup-restore-provider-v2.mjs');
const {restoreProviderFixture}=await import('./test-fixtures/rag-backup-restore-provider-v2-fixture.mjs');
const ok={status:{error_code:'Success'}};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
async function sourceFixture(n=129,key='a'){
 const f=await providerFixture('milvus');f.resource.rowCount=n;f.resource.resourceKey='sha256:'+key.repeat(64);
 const seed=f.rows[0].row;f.rows=Array.from({length:n},(_,i)=>({id:'dense-native-'+i,row:{...structuredClone(seed),id:'dense-native-'+i,chunk_index:i,content:'row-'+i,embedding:[Math.fround(.1),i%2?0:-0]}}));
 f.options.clientForResource=async(_resource,wire)=>{f.wire=wire;return f.client;};
 f.options.readExpectedRows=async function*(){for(const row of f.rows)yield structuredClone(row);};
 f.points=[];f.counts=0;f.client.query=async input=>{f.requests.push(input);if(input.output_fields[0]==='count(*)'){f.counts++;return {...ok,data:[{'count(*)':String(n)}]};}
  f.points.push(input);return {...ok,data:input.exprValues.ids.map(id=>structuredClone(f.rows.find(row=>row.id===id).row))};};return f;
}
function controlledPoints(f,{mutate=()=>{},shared}={}){
 const original=f.client.query,started=deferred(),gates=[],state={active:0,max:0,finished:0};
 f.client.query=async input=>{if(input.output_fields[0]==='count(*)')return original(input);const index=gates.length,gate=deferred();gates.push({gate,input,index});state.active++;state.max=Math.max(state.max,state.active);if(shared){shared.active++;shared.max=Math.max(shared.max,shared.active);}
  started.resolve();try{await gate.promise;const value=await original(input);return mutate(value,index,input)??value;}finally{state.active--;state.finished++;if(shared)shared.active--;}};
 return {started,gates,state,release(){for(const row of gates)row.gate.resolve();}};
}
async function collect(iterator){const rows=[];for await(const row of iterator)rows.push(row);return rows;}
async function safeClose(owner){await owner.close().catch(()=>{});}

test('query waves reader fills four fixed Strong batches before yielding and preserves129-row order',{timeout:3000},async()=>{
 const f=await sourceFixture(),control=controlledPoints(f,{mutate:value=>{value.data.reverse();return value;}}),reader=createBackupV2Reader(f.options),iterator=reader.read(f.resource),first=iterator.next();const firstObserved=first.then(value=>({value}),error=>({error}));
 try{await control.started.promise;await turn();assert.equal(control.gates.length,4,'actual reader must issue four point batches while all responses are held');
  assert.equal(f.counts,1);assert.deepEqual(control.gates.map(row=>row.input.exprValues.ids.length),[32,32,32,32]);
  for(const row of control.gates){assert.equal(row.input.consistency_level,0);assert.ok(row.input.timeout>0&&row.input.timeout<=30000);}
  for(let i=3;i>=0;i--)control.gates[i].gate.resolve();const initial=await firstObserved;assert.equal(Object.hasOwn(initial,'error'),false);assert.equal(initial.value.value.id,'dense-native-0');
  assert.equal(control.gates.length,4);const rows=[initial.value.value];for(let i=1;i<128;i++)rows.push((await iterator.next()).value);assert.equal(control.gates.length,4,'backpressure must hold the next wave');
  const tail=iterator.next();await turn();assert.equal(control.gates.length,5);assert.equal(control.gates[4].input.exprValues.ids.length,1);control.gates[4].gate.resolve();rows.push((await tail).value);assert.equal((await iterator.next()).done,true);
  assert.deepEqual(rows.map(row=>row.id),f.rows.map(row=>row.id));assert.equal(f.counts,2);assert.equal(control.state.max,4);assert.equal(control.state.finished,5);
 }finally{control.release();await firstObserved;await iterator.return().catch(()=>{});await safeClose(reader);}
});


test('query waves reader invalid later batch poisons immediately and drains the entire wave before close',{timeout:5000},async()=>{
 for(const mode of ['missing','duplicate','cross-batch','hash','f32','rpc','status']){
  const f=await sourceFixture(),control=controlledPoints(f,{mutate(value,index){if(index!==2)return value;
   if(mode==='rpc')throw new Error('PRIVATE_RPC_FAILURE');if(mode==='status')value.status={...value.status,error_code:'UnexpectedError'};if(mode==='missing')value.data.pop();if(mode==='duplicate')value.data[1]=structuredClone(value.data[0]);if(mode==='cross-batch')value.data[0]=structuredClone(f.rows[0].row);
   if(mode==='hash')value.data[0].content='changed';if(mode==='f32')value.data[0].embedding[0]=.1;return value;}}),unhandled=[],onUnhandled=error=>unhandled.push(error);
  process.on('unhandledRejection',onUnhandled);const reader=createBackupV2Reader(f.options),iterator=reader.read(f.resource),first=iterator.next();let settled=false,closing;
  const observed=first.then(value=>{settled=true;return {value};},error=>{settled=true;return {error};});
  try{await control.started.promise;await turn();assert.equal(control.gates.length,4);control.gates[2].gate.resolve();await turn();assert.throws(()=>f.wire.remaining());assert.equal(settled,false);
   let closed=false;closing=reader.close().then(()=>{closed=true;},()=>{closed=true;});await turn();assert.equal(closed,false);assert.equal(f.closed,0);assert.equal(control.gates.length,4);
   control.release();assert.ok((await observed).error);await closing;assert.equal(f.closed,1);assert.equal(control.state.finished,4);assert.equal(control.gates.length,4);await turn();assert.equal(unhandled.length,0);
  }finally{control.release();await observed;await safeClose(reader);if(closing)await closing;process.removeListener('unhandledRejection',onUnhandled);}
 }
});

test('query waves abort and iterator return wait for all actual held point reads without a next wave',{timeout:4000},async()=>{
 for(const mode of ['abort','return']){const f=await sourceFixture(),control=controlledPoints(f),controller=new AbortController(),reader=createBackupV2Reader({...f.options,signal:controller.signal}),iterator=reader.read(f.resource),first=iterator.next(),observed=first.then(value=>({value}),error=>({error}));let returned;
  try{await control.started.promise;await turn();assert.equal(control.gates.length,4);let settled=false;
   if(mode==='abort'){controller.abort();returned=reader.close().then(value=>{settled=true;return {value};},error=>{settled=true;return {error};});}
   else returned=iterator.return().then(value=>{settled=true;return {value};},error=>{settled=true;return {error};});
   await turn();assert.equal(settled,false);assert.equal(f.closed,0);control.release();await observed;await returned;assert.equal(control.state.finished,4);assert.equal(control.gates.length,4);await safeClose(reader);assert.equal(f.closed,1);
  }finally{control.release();await observed;if(returned)await returned;await safeClose(reader);}
 }
});

test('query waves two resource waves share the original four raw RPC slots',{timeout:4000},async()=>{
 const a=await sourceFixture(129,'a'),b=await sourceFixture(129,'d'),shared={active:0,max:0},ca=controlledPoints(a,{shared}),cb=controlledPoints(b,{shared});
 const reader=createBackupV2Reader({clientForResource:async r=>r.resourceKey===a.resource.resourceKey?a.client:b.client,readExpectedRows:async function*({resource}){yield*(resource.resourceKey===a.resource.resourceKey?a.rows:b.rows);}});
 let done=0;const left=collect(reader.read(a.resource)),right=collect(reader.read(b.resource)),both=Promise.all([left,right]).then(value=>{done=1;return value;},error=>{done=1;throw error;});const observed=both.then(value=>({value}),error=>({error}));
 try{await Promise.race([ca.started.promise,cb.started.promise]);await turn();assert.equal(ca.gates.length+cb.gates.length,4);assert.equal(shared.max,4);
  for(let i=0;i<25&&!done;i++){ca.release();cb.release();await turn();}assert.equal(done,1);const result=await observed;assert.equal(Object.hasOwn(result,'error'),false);assert.deepEqual(result.value.map(rows=>rows.length),[129,129]);assert.equal(shared.max,4);
 }finally{ca.release();cb.release();const close=safeClose(reader);await observed;await close;}
});

test('query waves the complete expected map barrier precedes all data queries and late oracle failure emits none',async()=>{
 const f=await sourceFixture(),reader=createBackupV2Reader({...f.options,readExpectedRows:async function*(){yield*f.rows;throw new Error('late canonical failure');}});
 try{await assert.rejects(collect(reader.read(f.resource)));assert.equal(f.requests.length,0);}finally{await safeClose(reader);}
});

test('query waves count and schema barriers remain before and after the complete point waves',async()=>{
 for(const mode of ['normal','post-count','post-schema']){const f=await sourceFixture(),order=[],describe=f.client.describeCollection,query=f.client.query;let descriptions=0;
  f.client.describeCollection=async(...args)=>{order.push('schema');descriptions++;const response=await Reflect.apply(describe,f.client,args);if(mode==='post-schema'&&descriptions===2)response.schema.description='drift';return response;};
  f.client.query=async input=>{order.push(input.output_fields[0]==='count(*)'?'count':'point');const response=await query(input);if(mode==='post-count'&&f.counts===2&&input.output_fields[0]==='count(*)')response.data[0]['count(*)']='130';return response;};
  const reader=createBackupV2Reader(f.options);try{if(mode==='normal')assert.equal((await collect(reader.read(f.resource))).length,129);else await assert.rejects(collect(reader.read(f.resource)));
   assert.equal(order[0],'schema');assert.ok(order.indexOf('count')<order.indexOf('point'));assert.ok(order.lastIndexOf('count')>order.lastIndexOf('point'));if(mode!=='post-count')assert.equal(order.at(-1),'schema');
  }finally{await safeClose(reader);}
 }
});

async function restoreCase(n=129,source){
 const f=source??await sourceFixture(n),reader=createBackupV2Reader(f.options);let descriptor;try{descriptor=await reader.describe(f.resource);}finally{await reader.close();}
 const records=f.rows.map(row=>encodeBackupV2MilvusRecord(row.row,descriptor,f.resource)),t=restoreProviderFixture('milvus');t.requests=[];
 const query=t.client.query;t.client.query=async input=>{t.requests.push(input);return query(input);};
 const restorer=createBackupV2Restorer({clientForProvider:async(_provider,wire)=>{t.wire=wire;return t.client;}});
 const input={resource:f.resource,descriptor,namespace:'t08restore_'+'a'.repeat(16),restoreId:'offline-wave',archiveDigest:'sha256:'+'e'.repeat(64),records:async function*(){for(const row of records)yield structuredClone(row);},
  onPlanned:async event=>t.events.push({type:'planned',event}),onCreated:async event=>t.events.push({type:'created',event})};
 return {f,t,records,descriptor,restorer,input};
}

test('query waves restore uses four readback batches with a tail while mutations remain serial and digest unchanged',{timeout:4000},async()=>{
 const {f,t,records,descriptor,restorer,input}=await restoreCase(),control=controlledPoints(t,{mutate:value=>{value.data.reverse();return value;}});let mutationActive=0,mutationMax=0;
 for(const name of ['createCollection','insert','flush','createIndex','loadCollectionAsync']){const original=t.client[name];t.client[name]=async(...args)=>{mutationActive++;mutationMax=Math.max(mutationMax,mutationActive);try{return await Reflect.apply(original,t.client,args);}finally{mutationActive--;}};}
 const promise=restorer.restore(input),observed=promise.then(value=>({value}),error=>({error}));
 try{await control.started.promise;await turn();assert.equal(control.gates.length,4,'actual restorer must issue four readback queries while responses are held');assert.equal(t.loaded,true);assert.ok(t.events.find(e=>e.type==='flush'));assert.ok(t.events.find(e=>e.type==='index'));
  for(const row of control.gates){assert.equal(row.input.consistency_level,0);assert.ok(row.input.timeout>0&&row.input.timeout<=30000);}for(let i=3;i>=0;i--)control.gates[i].gate.resolve();await turn();assert.equal(control.gates.length,5);assert.equal(control.gates[4].input.exprValues.ids.length,1);control.gates[4].gate.resolve();const result=await observed;assert.equal(Object.hasOwn(result,'error'),false);assert.equal(result.value.verified,true);
  assert.equal(mutationMax,1);for(let i=0;i<t.events.length;i++)if(t.events[i].mutation)assert.equal(t.events[i-1]?.type,'planned');
  assert.equal(result.value.verificationDigest,backupV2Digest({plan:((({targetResourceId,rowCount,verificationDigest,verified,...plan})=>{void targetResourceId;void rowCount;void verificationDigest;void verified;return plan;})(result.value)),nativeId:'20001',rows:records.map(row=>[row.id,backupV2Digest(row)])}));
  assert.equal(Object.is(t.rows.get(f.rows[0].id).embedding[1],-0),true);assert.equal(descriptor.dimension,2);
 }finally{const closing=safeClose(restorer);control.release();await observed;await closing;}
});

test('query waves restore invalid late readback drains held responses before close and never starts the next wave',{timeout:5000},async()=>{
 for(const mode of ['missing','duplicate','cross-batch','hash','f32','rpc','status']){const {t,restorer,input}=await restoreCase(),control=controlledPoints(t,{mutate(value,index){if(index!==2)return value;
   if(mode==='rpc')throw new Error('PRIVATE_RPC_FAILURE');if(mode==='status')value.status={...value.status,error_code:'UnexpectedError'};if(mode==='missing')value.data.pop();if(mode==='duplicate')value.data[1]=structuredClone(value.data[0]);if(mode==='cross-batch')value.data[0]=structuredClone([...t.rows.values()][0]);if(mode==='hash')value.data[0].content='changed';if(mode==='f32')value.data[0].embedding[0]=.1;return value;}});
  let settled=false;const result=restorer.restore(input).then(value=>{settled=true;return {value};},error=>{settled=true;return {error};});let closing;
  try{await control.started.promise;await turn();assert.equal(control.gates.length,4);control.gates[2].gate.resolve();await turn();assert.throws(()=>t.wire.remaining());assert.equal(settled,false);let closed=false;
   closing=restorer.close().then(()=>{closed=true;},()=>{closed=true;});await turn();assert.equal(closed,false);assert.equal(t.closed,0);control.release();assert.ok((await result).error);await closing;assert.equal(t.closed,1);assert.equal(control.gates.length,4);assert.equal(control.state.finished,4);
  }finally{const finishing=safeClose(restorer);control.release();await result;await finishing;if(closing)await closing;}
 }
});

test('query waves restore journal acknowledgements remain a barrier before another mutation or any point read',{timeout:4000},async()=>{
 const {t,restorer,input}=await restoreCase(),entered=deferred(),release=deferred();let gated=false;
 const original=input.onCreated;input.onCreated=async event=>{await original(event);if(event.kind==='insert'&&event.state==='acknowledged'&&!gated){gated=true;entered.resolve();await release.promise;}};
 const result=restorer.restore(input).then(value=>({value}),error=>({error}));
 try{assert.equal(await Promise.race([entered.promise.then(()=>'ack'),result.then(()=>'early')]),'ack');await turn();assert.equal(t.events.filter(e=>e.type==='insert').length,1);assert.equal(t.events.some(e=>e.type==='flush'),false);assert.equal(t.requests.length,0);
  release.resolve();assert.equal((await result).value.verified,true);
 }finally{release.resolve();await result;await safeClose(restorer);}
});

test('query waves restore abort waits for active readbacks and complete replay oracle fails before data readback',{timeout:4000},async()=>{
 const {t,restorer:unused,input}=await restoreCase();await unused.close();const controller=new AbortController(),restorer=createBackupV2Restorer({signal:controller.signal,clientForProvider:async()=>t.client}),control=controlledPoints(t),result=restorer.restore(input).then(value=>({value}),error=>({error}));
 try{await control.started.promise;await turn();assert.equal(control.gates.length,4);controller.abort();let closed=false;const closing=restorer.close().then(()=>{closed=true;},()=>{closed=true;});await turn();assert.equal(closed,false);control.release();assert.ok((await result).error);await closing;assert.equal(t.closed,1);assert.equal(control.gates.length,4);
 }finally{const finishing=safeClose(restorer);control.release();await result;await finishing;}
 const next=await restoreCase();let pass=0;const records=next.input.records;next.input.records=async function*(){pass++;for await(const row of records())yield row;if(pass===2)throw new Error('late archive replay failure');};
 try{await assert.rejects(next.restorer.restore(next.input));assert.equal(next.t.requests.length,0);}finally{await safeClose(next.restorer);}
});

test('query waves Elasticsearch PIT pagination remains serial and its cleanup unchanged',async()=>{
 const f=await providerFixture('elasticsearch');let active=0,max=0;const original=f.client.search;f.client.search=async(...args)=>{active++;max=Math.max(max,active);try{return await Reflect.apply(original,f.client,args);}finally{active--;}};
 const reader=createBackupV2Reader(f.options);try{assert.equal((await collect(reader.read(f.resource))).length,2);assert.equal(max,1);assert.equal(f.events.filter(e=>e.type==='pit-close').length,1);}finally{await reader.close();}
});


test('query waves restore post-count and post-schema failures cannot journal verified success',async()=>{
 for(const mode of ['post-count','post-schema']){const {t,restorer,input}=await restoreCase(),query=t.client.query,describe=t.client.describeCollection;let counts=0,descriptions=0;
  t.client.query=async args=>{const value=await query(args);if(args.output_fields[0]==='count(*)'&&++counts===2&&mode==='post-count')value.data[0]['count(*)']='130';return value;};
  t.client.describeCollection=async(...args)=>{const value=await Reflect.apply(describe,t.client,args);if(++descriptions===3&&mode==='post-schema')value.collectionID='99999';return value;};
  try{await assert.rejects(restorer.restore(input));assert.equal(t.events.some(e=>e.type==='created'&&e.event.state==='verified'),false);assert.equal(counts,2);}finally{await safeClose(restorer);}
 }
});


// Derive every physical digest and logical ID with the production codecs. The
// smaller document fixture above isolates scheduling; this covers the real
// shared-corpus schema, 768 F32 values, and its archived row digest as well.
test('query waves 129 actual corpus rows retain 768-dimensional digests through concurrent backup and restore',{timeout:15000},async()=>{
 const modules=await Promise.all([import('../../src/lib/documents/corpus-physical-row.ts'),import('../../src/lib/documents/corpus-provider-adapters.ts'),import('../../src/lib/documents/milvus-publication-generation.ts')]);
 const [physical,adapters,publication]=modules.map(m=>({...m.default,...m}));
 const f=await corpusProviderFixture('milvus'),seed=f.physical,bytes=Buffer.from(seed.embeddingBase64,'base64'),embedding=Array.from({length:768},(_,i)=>bytes.readFloatLE(i*4));
 f.resource.rowCount=129;f.counts=0;f.points=[];
 f.rows=Array.from({length:129},(_,chunkIndex)=>{
  const {rowDigest,...base}=seed;void rowDigest;
  const content='shared actual content '+chunkIndex,logicalChunkId=publication.createPublicationChunk(
   {tenantId:seed.tenantId,corpusId:seed.corpusId,enforceIsolation:true,allowedTrustLevels:[seed.trustLevel]},
   {documentId:seed.documentId,generation:Number(seed.documentGeneration),documentVersion:seed.contentVersion,trustLevel:seed.trustLevel,chunkIndex,content,embedding},768).id;
  const body={...base,chunkIndex,content,logicalChunkId},row=physical.parseCorpusPhysicalRow({...body,rowDigest:physical.computeCorpusPhysicalRowDigest(body)});
  return {id:row.logicalChunkId,row:adapters.corpusPhysicalRowToMilvus(row)};
 });
 f.options.clientForResource=async(_resource,wire)=>{f.wire=wire;return f.client;};
 f.client.query=async input=>{f.requests.push(input);if(input.output_fields[0]==='count(*)'){f.counts++;return {...ok,data:[{'count(*)':'129'}]};}
  f.points.push(input);return {...ok,data:input.exprValues.ids.map(id=>structuredClone(f.rows.find(row=>row.id===id).row))};};
 const reader=createBackupV2Reader(f.options),control=controlledPoints(f,{mutate:value=>{value.data.reverse();return value;}}),reading=collect(reader.read(f.resource)),observed=reading.then(value=>({value}),error=>({error}));let archived;
 try{await control.started.promise;await turn();assert.equal(control.gates.length,4);assert.deepEqual(control.gates.map(row=>row.input.exprValues.ids.length),[32,32,32,32]);
  for(let i=3;i>=0;i--)control.gates[i].gate.resolve();await turn();assert.equal(control.gates.length,5);assert.equal(control.gates[4].input.exprValues.ids.length,1);control.release();
  const result=await observed;assert.equal(Object.hasOwn(result,'error'),false);archived=result.value;
  assert.equal(archived.length,129);assert.deepEqual(archived.map(row=>row.id),f.rows.map(row=>row.id));assert.equal(new Set(archived.map(row=>row.data.row_digest)).size,129);
  for(let i=0;i<archived.length;i++){assert.equal(archived[i].data.row_digest,f.rows[i].row.row_digest);assert.equal(f.rows[i].row.embedding.length,768);assert.equal(Object.is(f.rows[i].row.embedding[0],-0),true);}
  assert.equal(control.state.max,4);assert.equal(control.state.finished,5);assert.equal(f.counts,2);
 }finally{const closing=safeClose(reader);control.release();await observed;await closing;}
 const {t,records,descriptor,restorer,input}=await restoreCase(129,f),describe=t.client.describeCollection;
 // The generic target mock predates the corpus JSON column; model its native
 // type locally without changing the shared fixture or any SDK behavior.
 t.client.describeCollection=async(...args)=>{const result=await Reflect.apply(describe,t.client,args);for(const field of result.schema.fields)if(t.schema.fields.find(value=>value.name===field.name)?.data_type===23)field.data_type='JSON';return result;};
 assert.equal(descriptor.dimension,768);assert.deepEqual(records,archived);
 const restoring=controlledPoints(t,{mutate:value=>{value.data.reverse();return value;}}),restored=restorer.restore(input).then(value=>({value}),error=>({error}));
 try{await restoring.started.promise;await turn();assert.equal(restoring.gates.length,4);assert.equal(t.loaded,true);
  for(let i=3;i>=0;i--)restoring.gates[i].gate.resolve();await turn();assert.equal(restoring.gates.length,5);assert.equal(restoring.gates[4].input.exprValues.ids.length,1);restoring.release();
  const result=await restored;assert.equal(Object.hasOwn(result,'error'),false);assert.equal(result.value.verified,true);assert.equal(result.value.rowCount,129);
  assert.equal(restoring.state.max,4);assert.equal(restoring.state.finished,5);
  for(const row of records){const actual=t.rows.get(row.id);assert.equal(actual.row_digest,row.data.row_digest);assert.equal(actual.embedding.length,768);assert.equal(Object.is(actual.embedding[0],-0),true);}
 }finally{const closing=safeClose(restorer);restoring.release();await restored;await closing;}
});
}
