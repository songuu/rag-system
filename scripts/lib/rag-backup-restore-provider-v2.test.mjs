import test from 'node:test';
import assert from 'node:assert/strict';
import {createBackupV2Reader} from './rag-backup-provider-v2.mjs';
import {createBackupV2Restorer,buildBackupV2RestorePlan} from './rag-backup-restore-provider-v2.mjs';
import {providerFixture} from './test-fixtures/rag-backup-provider-v2-fixture.mjs';
import {restoreProviderFixture} from './test-fixtures/rag-backup-restore-provider-v2-fixture.mjs';
const namespace='t08restore_'+'a'.repeat(16),restoreId='restore-fixture',archiveDigest='sha256:'+'e'.repeat(64);
async function source(provider){const f=await providerFixture(provider),reader=createBackupV2Reader(f.options),descriptor=await reader.describe(f.resource),records=[];
 try{for await(const record of reader.read(f.resource))records.push(record);}finally{await reader.close();}return {...f,descriptor,records};}
async function run(f,t,options={}){
 const restorer=createBackupV2Restorer({clientForProvider:async()=>t.client});
 const input={resource:f.resource,descriptor:f.descriptor,records:async function*(){for(const record of f.records)yield structuredClone(record);},namespace,restoreId,archiveDigest,
  onPlanned:async event=>t.events.push({type:'planned',event}),onCreated:async event=>t.events.push({type:'created',event}),...options};
 return {restorer,input};
}
test('Milvus quarantine restore preserves actual F32 and journals every mutation before dispatch',async()=>{
 const f=await source('milvus'),t=restoreProviderFixture('milvus'),{restorer,input}=await run(f,t);
 try{const result=await restorer.restore(input);assert.equal(result.verified,true);assert.equal(result.quarantined,true);assert.equal(result.productionActivated,false);
  assert.notEqual(result.targetResourceName,f.resource.resourceName);assert.notEqual(result.targetResourceId,f.resource.resourceId);
  assert.equal(Object.is(t.rows.get('dense-native-0').embedding[1],-0),true);
  assert.equal(JSON.parse(t.schema.description).archiveDigest,archiveDigest);
  for(let i=0;i<t.events.length;i++)if(t.events[i].mutation)assert.equal(t.events[i-1]?.type,'planned');
 }finally{await restorer.close();}
 assert.equal(t.closed,1);assert.equal(t.events.some(e=>e.type==='delete'),false);
});
test('Milvus native flush checkpoints may contain bounded binary msgID without widening ordinary responses',async()=>{
 const f=await source('milvus'),t=restoreProviderFixture('milvus'),original=t.client.flush;
 t.client.flush=async()=>({...await original(),channel_cps:{'fixture-vchannel':{channel_name:'fixture-channel',msgID:Buffer.alloc(8),msgGroup:'',timestamp:'1',WAL_name:''}}});
 const {restorer,input}=await run(f,t);try{assert.equal((await restorer.restore(input)).verified,true);}finally{await restorer.close();}
});
test('malformed flush checkpoints fail without invoking getters or retrying the native mutation',async()=>{
 const f=await source('milvus');
 for(const mode of ['oversized','getter','foreign-buffer']){
  const t=restoreProviderFixture('milvus'),original=t.client.flush;let accessed=false,calls=0;
  t.client.flush=async()=>{calls++;const value=await original();
   if(mode==='foreign-buffer')return {...value,coll_flush_ts:{unexpected:Buffer.alloc(8)}};
   const checkpoint={channel_name:'fixture-channel',msgID:Buffer.alloc(mode==='oversized'?65537:8),timestamp:'1'};
   if(mode==='getter')Object.defineProperty(checkpoint,'msgID',{enumerable:true,get(){accessed=true;throw new Error('PRIVATE_GETTER');}});
   return {...value,channel_cps:{'fixture-vchannel':checkpoint}};
  };
  const {restorer,input}=await run(f,t);await assert.rejects(restorer.restore(input));await assert.rejects(restorer.close());assert.equal(accessed,false);assert.equal(calls,1);
 }
});
test('Elasticsearch quarantine restore uses new identity, a write block and complete PIT readback',async()=>{
 const f=await source('elasticsearch'),t=restoreProviderFixture('elasticsearch'),{restorer,input}=await run(f,t);
 try{const result=await restorer.restore(input);assert.equal(result.verified,true);assert.equal(t.blocked,true);assert.equal(t.mappings._meta.archiveDigest,archiveDigest);
  assert.deepEqual(t.rows.get('es-native-0'),f.records[0].data);assert.equal(t.events.some(e=>e.type==='pit-close'),true);
 }finally{await restorer.close();}
});
test('Elasticsearch native verified_read_only follows the acknowledged target write block',async()=>{
 const f=await source('elasticsearch');
 for(const valid of [true,false]){
  const t=restoreProviderFixture('elasticsearch'),original=t.client.indices.get;
  t.client.indices.get=async(...args)=>{const result=await original(...args);if(t.blocked)result[t.name].settings.index.verified_read_only=valid?'true':'false';return result;};
  const {restorer,input}=await run(f,t);
  if(valid){try{assert.equal((await restorer.restore(input)).verified,true);}finally{await restorer.close();}}
  else{await assert.rejects(restorer.restore(input));await assert.rejects(restorer.close());}
 }
});

test('Elasticsearch refuses every matching composable or legacy template before any mutation',async()=>{
 const f=await source('elasticsearch'),name=buildBackupV2RestorePlan({resource:f.resource,namespace,restoreId,archiveDigest}).targetResourceName;
 for(const kind of ['composable','legacy'])for(const pattern of ['*','t08restore-*',name,'t08*store-*']){
  const t=restoreProviderFixture('elasticsearch');if(kind==='composable')t.composableTemplates=[{name:'unsafe-template',index_template:{index_patterns:[pattern],template:{settings:{default_pipeline:'production'}}}}];
  else t.legacyTemplates={unsafe:{index_patterns:[pattern],settings:{'index.default_pipeline':'production'}}};
  const {restorer,input}=await run(f,t);await assert.rejects(restorer.restore(input));await assert.rejects(restorer.close());assert.equal(t.events.some(e=>e.mutation),false);
 }
});

test('Elasticsearch permits bounded nonmatching built-in templates and explicitly disables both ingest pipelines',async()=>{
 const f=await source('elasticsearch'),t=restoreProviderFixture('elasticsearch');
 t.composableTemplates=[{name:'builtin-logs',index_template:{index_patterns:['logs-*-*','metrics-*-*'],composed_of:['builtin-settings']}}];
 t.legacyTemplates={monitoring:{index_patterns:['.monitoring-*'],settings:{'index.default_pipeline':'unrelated'}}};
 const {restorer,input}=await run(f,t);try{await restorer.restore(input);assert.equal(t.settings.default_pipeline,'_none');assert.equal(t.settings.final_pipeline,'_none');
  assert.ok(t.events.findIndex(e=>e.type==='composable-templates')<t.events.findIndex(e=>e.type==='create'));
  assert.ok(t.events.findIndex(e=>e.type==='legacy-templates')<t.events.findIndex(e=>e.type==='create'));
  assert.ok(t.events.findIndex(e=>e.type==='target-inspection')<t.events.findIndex(e=>e.type==='bulk'));
 }finally{await restorer.close();}
});

test('unknown template inventories or unavailable admission APIs cannot be silently skipped',async()=>{
 const f=await source('elasticsearch');for(const mode of ['missing-api','bad-shape','unknown-pattern','empty-patterns','too-many-patterns']){
  const t=restoreProviderFixture('elasticsearch');if(mode==='missing-api')delete t.client.indices.getTemplate;
  else if(mode==='bad-shape')t.client.indices.getIndexTemplate=async()=>({});
  else t.composableTemplates=[{name:'unknown',index_template:{index_patterns:mode==='unknown-pattern'?['unrelated-[ab]*']:mode==='empty-patterns'?[]:Array.from({length:8193},(_,i)=>'irrelevant-'+i)}}];
  const {restorer,input}=await run(f,t);await assert.rejects(restorer.restore(input));await assert.rejects(restorer.close());assert.equal(t.events.some(e=>e.mutation),false);
 }
});

test('a newly created Elasticsearch target must pass complete inspection before the first bulk write',async()=>{
 const f=await source('elasticsearch');for(const mode of ['alias-injection','pipeline-injection','unknown-setting','mapping-injection']){
  const t=restoreProviderFixture('elasticsearch');t.mode=mode;const {restorer,input}=await run(f,t);
  await assert.rejects(restorer.restore(input));await assert.rejects(restorer.close());assert.equal(t.events.filter(e=>e.type==='create').length,1);assert.equal(t.events.some(e=>e.type==='bulk'),false);
 }
});
test('a lost create acknowledgement is never retried or blindly deleted',async()=>{
 const f=await source('milvus'),t=restoreProviderFixture('milvus');t.mode='lost-create';const {restorer,input}=await run(f,t);
 await assert.rejects(restorer.restore(input),error=>!error.message.includes('PRIVATE_PASSWORD'));
 assert.equal(t.events.filter(e=>e.type==='create').length,1);assert.equal(t.events.some(e=>e.type==='delete'),false);
 assert.equal(t.events.filter(e=>e.type==='planned').length,1);assert.equal(t.events.filter(e=>e.type==='created').length,0);await assert.rejects(restorer.close());
});
test('failed durable planning and existing target names prevent mutations',async()=>{
 const f=await source('milvus');
 for(const exists of [false,true]){const t=restoreProviderFixture('milvus');t.exists=exists;const {restorer,input}=await run(f,t,{onPlanned:async()=>{throw new Error('disk full');}});
  await assert.rejects(restorer.restore(input));assert.equal(t.events.some(e=>e.mutation),false);await assert.rejects(restorer.close());}
});
test('restore rejects changed archive rows and target readback drift without marking success',async()=>{
 const f=await source('milvus');
 for(const mode of ['bad-archive','readback-drift']){const t=restoreProviderFixture('milvus');t.mode=mode;const {restorer,input}=await run(f,t,
   mode==='bad-archive'?{records:async function*(){yield {...f.records[0],data:{...f.records[0].data,tenant_id:'foreign'}};}}:{});
  await assert.rejects(restorer.restore(input));await assert.rejects(restorer.close());assert.equal(t.events.some(e=>e.type==='delete'),false);}
});

// Recovery proof and mutation batching use the existing source/run fixtures and
// actual modules. Keep these helpers local; no source loader or SDK replacement.
{
const {setImmediate:turn}=await import('node:timers/promises');
const {backupV2Digest,decodeBackupV2MilvusRow,encodeBackupV2MilvusRecord,encodeBackupV2ElasticsearchRecord,BACKUP_V2_PROVIDER_LIMITS}=await import('./rag-backup-provider-v2.mjs');
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const closeFailed=restorer=>restorer.close().catch(()=>{});
const observed=promise=>promise.then(value=>({value}),error=>({error}));
const recordBytes=record=>Buffer.byteLength(JSON.stringify(record),'utf8');
const nativeNodes=value=>1+(value&&typeof value==='object'?Object.values(value).reduce((sum,item)=>sum+nativeNodes(item),0):0);
function assertNativeBatch(input,provider){
 const data=provider==='milvus'?input.data:input.operations.filter((_value,index)=>index%2===1);
 assert.ok(data.length<=256);assert.ok(nativeNodes(data)<=200000);
 const nativeBytes=provider==='milvus'?Buffer.byteLength(JSON.stringify(data))+1024:input.operations.reduce((sum,item)=>sum+Buffer.byteLength(JSON.stringify(item))+1,0);
 assert.ok(nativeBytes<=8*1024*1024);
}
function watchVerification(t,provider){
 const calls={count:0,point:0,pit:0,search:0};
 if(provider==='milvus'){const query=t.client.query;t.client.query=async input=>{if(input.output_fields[0]==='count(*)')calls.count++;else{calls.point++;assert.ok(input.exprValues.ids.length<=32);}assert.equal(input.consistency_level,0);assert.ok(input.timeout>0&&input.timeout<=30000);return query(input);};}
 else{const open=t.client.openPointInTime,search=t.client.search;t.client.openPointInTime=async(...args)=>{calls.pit++;return Reflect.apply(open,t.client,args);};t.client.search=async input=>{calls.search++;assert.equal(input.size,32);return search(input);};}
 return calls;
}
function target(provider){
 const t=restoreProviderFixture(provider);
 // The base target mock returns every hit; paginate only this local fixture so
 // larger archives continue exercising the real restorer's unchanged PIT32.
 if(provider==='elasticsearch')t.client.search=async input=>{const rows=[...t.rows],start=input.search_after?input.search_after[0]+1:0;return {pit_id:'target-pit',timed_out:false,_shards:{failed:0},hits:{total:{relation:'eq',value:t.rows.size},hits:rows.slice(start,start+input.size).map(([id,row],index)=>({_id:id,_source:structuredClone(row),sort:[start+index]}))}};};
 return t;
}
async function documentArchive(provider,count=257){
 const f=await source(provider),seed=f.records[0];f.resource.rowCount=count;
 f.records=Array.from({length:count},(_,index)=>{
  const id=(provider==='milvus'?'dense-native-':'es-native-')+index;
  if(provider==='milvus'){const native=decodeBackupV2MilvusRow(seed,f.descriptor,f.resource);return encodeBackupV2MilvusRecord({...native,id,chunk_index:index,content:'recovery-row-'+index},f.descriptor,f.resource);}
  return encodeBackupV2ElasticsearchRecord(id,{...structuredClone(seed.data),chunk_id:'dense-native-'+index,content:'recovery-row-'+index},f.resource);
 });return f;
}
function sizedEsRecord(f,index,size){
 const id='es-native-'+index,data={...structuredClone(f.records[0].data),chunk_id:'dense-native-'+index,content:'multibyte content',metadata:{...f.records[0].data.metadata,padding:''}};
 const overhead=recordBytes(encodeBackupV2ElasticsearchRecord(id,data,f.resource)),paddingBytes=size-overhead;assert.ok(paddingBytes>0);
 // The real mapping disables metadata parsing. UTF8 bytes, rather than JS
 // string units, govern the already-authenticated archive contract here.
 data.metadata.padding='\u6c49'.repeat(Math.floor(paddingBytes/3))+'x'.repeat(paddingBytes%3);
 const record=encodeBackupV2ElasticsearchRecord(id,data,f.resource);assert.equal(recordBytes(record),size);return record;
}

for(const provider of ['milvus','elasticsearch'])test('recovery proof valid replay changes fail before first verification '+provider,async()=>{
 const f=await source(provider),t=target(provider),calls=watchVerification(t,provider);let passes=0;
 const changed=structuredClone(f.records[1]);changed.data.content='valid canonical replay content changed';
 // Confirm the changed row is valid input under the same public codecs; the
 // intended red is the missing first-pass pin, not malformed fixture data.
 if(provider==='milvus')decodeBackupV2MilvusRow(changed,f.descriptor,f.resource);
 else assert.deepEqual(encodeBackupV2ElasticsearchRecord(changed.id,changed.data,f.resource),changed);
 const {restorer,input}=await run(f,t,{records:async function*(){passes++;for(let index=0;index<f.records.length;index++)yield structuredClone(passes===2&&index===1?changed:f.records[index]);}});
 try{await assert.rejects(restorer.restore(input));assert.equal(passes,2);assert.equal(calls.count+calls.point+calls.pit+calls.search,0,'valid replay change must be rejected before the first native count or PIT query');assert.equal(t.events.some(event=>event.event?.state==='verified'),false);}
 finally{await closeFailed(restorer);}
});

for(const provider of ['milvus','elasticsearch'])test('bounded restore writes 257 narrow records form256 plus1 '+provider,async()=>{
 const f=await documentArchive(provider),t=target(provider),batches=[],calls=watchVerification(t,provider),name=provider==='milvus'?'insert':'bulk',original=t.client[name];
 assert.ok(f.records.slice(0,256).reduce((sum,record)=>sum+recordBytes(record),0)<1024*1024);
 t.client[name]=async input=>{assertNativeBatch(input,provider);batches.push(provider==='milvus'?input.data.length:input.operations.length/2);return Reflect.apply(original,t.client,[input]);};
 const {restorer,input}=await run(f,t);
 try{const result=await restorer.restore(input);assert.equal(result.verified,true);assert.equal(result.rowCount,257);assert.deepEqual(batches,[256,1],'narrow archive input below1MiB must use two serial mutation batches');assert.ok(provider==='milvus'?calls.point>0:calls.search>0);}
 finally{await closeFailed(restorer);}
});

test('bounded restore writes UTF8 archive byte cap separates three400KiB records into2 plus1',async()=>{
 const f=await source('elasticsearch');f.resource.rowCount=3;f.records=Array.from({length:3},(_,index)=>sizedEsRecord(f,index,400*1024));
 assert.ok(f.records.every(record=>recordBytes(record)<=BACKUP_V2_PROVIDER_LIMITS.recordBytes));assert.ok(recordBytes(f.records[0])*2<=1024*1024);assert.ok(recordBytes(f.records[0])*3>1024*1024);
 const t=target('elasticsearch'),bulk=t.client.bulk,batches=[];t.client.bulk=async input=>{assertNativeBatch(input,'elasticsearch');batches.push(input.operations.length/2);return bulk(input);};
 const {restorer,input}=await run(f,t);
 try{assert.equal((await restorer.restore(input)).verified,true);assert.deepEqual(batches,[2,1],'batch bytes refer to serialized ARCHIVE input UTF8, not string length or native payload size');}
 finally{await closeFailed(restorer);}
});

test('bounded restore writes native metadata nodes split before200000 with unchanged PIT32',async()=>{
 const f=await documentArchive('elasticsearch');
 assert.deepEqual(f.descriptor.mappings.properties.metadata,{type:'object',enabled:false});
 f.records=f.records.map(record=>encodeBackupV2ElasticsearchRecord(record.id,{...record.data,metadata:{fixture:true,dense:Array.from({length:800},()=>0)}},f.resource));
 assert.ok(f.records.every(record=>recordBytes(record)<256*1024));
 assert.ok(f.records.slice(0,256).reduce((sum,record)=>sum+recordBytes(record),0)<1024*1024);
 const perRowNodes=nativeNodes(f.records[0].data),maxByNodes=Math.floor((200000-1)/perRowNodes);assert.ok(maxByNodes<256&&maxByNodes>32);
 assert.ok(nativeNodes({hits:{hits:f.records.slice(0,32).map(record=>({_id:record.id,_source:record.data,sort:[0]}))}})<200000);
 const t=target('elasticsearch'),bulk=t.client.bulk,batches=[];t.client.bulk=async input=>{assertNativeBatch(input,'elasticsearch');batches.push(input.operations.length/2);return bulk(input);};
 const calls=watchVerification(t,'elasticsearch'),{restorer,input}=await run(f,t);
 try{assert.equal((await restorer.restore(input)).verified,true);assert.deepEqual(batches,[maxByNodes,257-maxByNodes]);assert.ok(calls.search>0);}
 finally{await closeFailed(restorer);}
});

test('bounded restore writes accepts one exact512KiB maximum allowed archive record',async()=>{
 const f=await source('elasticsearch');f.resource.rowCount=1;f.records=[sizedEsRecord(f,0,BACKUP_V2_PROVIDER_LIMITS.recordBytes)];
 const t=target('elasticsearch'),bulk=t.client.bulk,batches=[];t.client.bulk=async input=>{assertNativeBatch(input,'elasticsearch');batches.push(input.operations.length/2);return bulk(input);};
 const {restorer,input}=await run(f,t);try{assert.equal((await restorer.restore(input)).verified,true);assert.deepEqual(batches,[1]);assert.equal(recordBytes(f.records[0]),512*1024);}
 finally{await closeFailed(restorer);}
});

test('recovery proof getter duplicate missing extra and late tail fail before verification',async()=>{
 for(const provider of ['milvus','elasticsearch'])for(const mode of ['getter','duplicate','missing','extra','tail-error']){
  const f=await source(provider),t=target(provider),calls=watchVerification(t,provider);let pass=0,getterCalls=0;
  const {restorer,input}=await run(f,t,{records:async function*(){pass++;for(let index=0;index<f.records.length;index++){
   if(pass===2&&mode==='missing'&&index===1)continue;
   let row=structuredClone(f.records[pass===2&&mode==='duplicate'?0:index]);
   if(pass===2&&mode==='getter'&&index===1)row=Object.defineProperty(row,'data',{enumerable:true,get(){getterCalls++;throw new Error('PRIVATE_GETTER_MUST_NOT_RUN');}});
   yield row;
  }if(pass===2&&mode==='extra')yield structuredClone(f.records[0]);if(pass===2&&mode==='tail-error')throw new Error('PRIVATE_ARCHIVE_TAIL_FAILURE');}});
  try{await assert.rejects(restorer.restore(input));assert.equal(pass,2);assert.equal(getterCalls,0);assert.equal(calls.count+calls.point+calls.pit+calls.search,0);assert.equal(t.events.some(event=>event.event?.state==='verified'),false);}
  finally{await closeFailed(restorer);}assert.equal(t.closed,1);
 }
});

test('recovery proof complete second traversal including its tail is a verification barrier',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const f=await source(provider),t=target(provider),calls=watchVerification(t,provider),entered=deferred(),release=deferred();let pass=0,seen=0,settled=false;
  const {restorer,input}=await run(f,t,{records:async function*(){pass++;for(const record of f.records){if(pass===2)seen++;yield structuredClone(record);}if(pass===2){entered.resolve();await release.promise;}}});
  const result=observed(restorer.restore(input)).then(value=>{settled=true;return value;});
  try{assert.equal(await Promise.race([entered.promise.then(()=>'tail'),result.then(()=>'early')]),'tail');assert.equal(seen,f.records.length);await turn();assert.equal(settled,false);assert.equal(calls.count+calls.point+calls.pit+calls.search,0);release.resolve();assert.equal((await result).value.verified,true);}
  finally{release.resolve();await result;await closeFailed(restorer);}
 }
});

test('recovery proof reorder preserves second traversal verificationDigest insertion order',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const f=await source(provider),t=target(provider);let pass=0,seen=0;
  const {restorer,input}=await run(f,t,{records:async function*(){pass++;for(const row of pass===2?[...f.records].reverse():f.records){seen++;yield structuredClone(row);}}});
  try{const result=await restorer.restore(input),{targetResourceId,rowCount,verificationDigest,verified,...plan}=result;void rowCount;void verified;assert.equal(seen,f.records.length*2);assert.equal(pass,2);
   assert.equal(verificationDigest,backupV2Digest({plan,nativeId:targetResourceId,rows:[...f.records].reverse().map(row=>[row.id,backupV2Digest(row)])}));
  }finally{await closeFailed(restorer);}
 }
});

test('recovery proof SDK mutations stay private and cannot change source records or pins',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const f=await documentArchive(provider,65),before=backupV2Digest(f.records),t=target(provider),name=provider==='milvus'?'insert':'bulk',original=t.client[name];let writes=0;
  t.client[name]=async input=>{writes++;const response=await Reflect.apply(original,t.client,[input]),native=provider==='milvus'?input.data[0]:input.operations[1];native.content='SDK_MUTATED_ITS_PRIVATE_COPY';if(provider==='milvus')native.embedding[0]=999;return response;};
  const {restorer,input}=await run(f,t);try{assert.equal((await restorer.restore(input)).verified,true);assert.ok(writes>0);assert.equal(backupV2Digest(f.records),before);}
  finally{await closeFailed(restorer);}
 }
});

test('bounded restore writes await each durable ACK before another plan mutation flush load or query',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const f=await documentArchive(provider),t=target(provider),calls=watchVerification(t,provider),entered=deferred(),release=deferred();let held=false,active=0,maxActive=0;
  const names=provider==='milvus'?['createCollection','insert','flush','createIndex','loadCollectionAsync']:['bulk'];
  for(const name of names){const original=t.client[name];t.client[name]=async(...args)=>{active++;maxActive=Math.max(maxActive,active);try{return await Reflect.apply(original,t.client,args);}finally{active--;}};}
  const {restorer,input}=await run(f,t,{onCreated:async event=>{t.events.push({type:'created',event});if(['insert','create-documents'].includes(event.kind)&&event.state==='acknowledged'&&!held){held=true;entered.resolve();await release.promise;}}});
  const result=observed(restorer.restore(input));
  try{assert.equal(await Promise.race([entered.promise.then(()=>'ack'),result.then(()=>'early')]),'ack');const planned=t.events.filter(event=>event.type==='planned').length;await turn();assert.equal(t.events.filter(event=>event.type==='planned').length,planned);assert.equal(t.events.filter(event=>['insert','bulk'].includes(event.type)).length,1);assert.equal(t.events.some(event=>['flush','index','load','refresh','block'].includes(event.type)),false);assert.equal(calls.count+calls.point+calls.pit+calls.search,0);
   release.resolve();assert.equal((await result).value.verified,true);assert.equal(maxActive,1);for(let index=0;index<t.events.length;index++)if(t.events[index].mutation)assert.equal(t.events[index-1]?.type,'planned');
  }finally{release.resolve();await result;await closeFailed(restorer);}
 }
});

test('bounded restore writes stop after rejected partial durable ACK or parent cancellation without retry',async()=>{
 for(const provider of ['milvus','elasticsearch'])for(const mode of ['native-reject','partial-ack','durable-ack','parent-cancel']){
  const f=await documentArchive(provider),t=target(provider),calls=watchVerification(t,provider),controller=new AbortController(),name=provider==='milvus'?'insert':'bulk',original=t.client[name];let writes=0;
  t.client[name]=async input=>{writes++;const response=await Reflect.apply(original,t.client,[input]);if(mode==='native-reject')throw new Error('PRIVATE_ACK_REJECTED');if(mode==='partial-ack')return provider==='milvus'?{...response,insert_cnt:String(input.data.length-1)}:{...response,items:response.items.slice(0,-1)};return response;};
  const setup=await run(f,t,{onCreated:async event=>{t.events.push({type:'created',event});if(['insert','create-documents'].includes(event.kind)&&event.state==='acknowledged'){if(mode==='durable-ack')throw new Error('PRIVATE_DURABLE_ACK_REJECTED');if(mode==='parent-cancel')controller.abort();}}});
  // Reuse run()'s official input; only parent cancellation needs a constructor
  // signal. Its unused restorer has no client and is closed before the attempt.
  let restorer=setup.restorer;if(mode==='parent-cancel'){await restorer.close();restorer=createBackupV2Restorer({signal:controller.signal,clientForProvider:async()=>t.client});}
  try{await assert.rejects(restorer.restore(setup.input));assert.equal(writes,1);assert.equal(t.events.filter(event=>event.type==='create').length,1);assert.equal(t.events.some(event=>['flush','index','load','refresh','block'].includes(event.type)),false);assert.equal(t.events.some(event=>event.event?.state==='verified'),false);assert.equal(calls.count+calls.point+calls.pit+calls.search,0);assert.equal(t.events.some(event=>event.type==='delete'),false);}
  finally{await closeFailed(restorer);}assert.equal(t.closed,1);await closeFailed(restorer);assert.equal(t.closed,1);assert.equal(writes,1);
 }
});
}
