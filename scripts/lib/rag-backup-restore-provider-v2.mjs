import {setTimeout as delay} from 'node:timers/promises';
import {types} from 'node:util';
import {BACKUP_V2_PROVIDER_LIMITS,backupV2Failure,backupV2Success,copyBackupV2Data,stableBackupV2,backupV2Digest,
 createBackupV2Wire,validateBackupV2Resource,assertBackupV2Descriptor,decodeBackupV2MilvusRow,encodeBackupV2MilvusRecord,
 encodeBackupV2ElasticsearchRecord,inspectBackupV2MilvusShape,normalizeBackupV2Mapping,getBackupV2FailureStage} from './rag-backup-provider-v2.mjs';
const unwrap=value=>value?.body??value;
const integer=v=>{if(typeof v!=='string'&&typeof v!=='number'||!/^(0|[1-9][0-9]*)$/.test(String(v))||!Number.isSafeInteger(Number(v)))throw backupV2Failure('restore count');return Number(v);};
const nativeByteLength=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),'byteLength').get;
function flushFields(value){
 if(!value||typeof value!=='object'||types.isProxy(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.getOwnPropertySymbols(value).length)throw backupV2Failure('Milvus flush identity');
 const fields=Object.getOwnPropertyDescriptors(value);if(Object.values(fields).some(d=>!('value'in d)||!d.enumerable))throw backupV2Failure('Milvus flush identity');return fields;
}
function projectMilvusFlushResponse(value){
 const fields=flushFields(value),allowed=['status','coll_segIDs','coll_flush_ts','coll_seal_times','flush_coll_segIDs','channel_cps','db_name'];
 if(Object.keys(fields).some(key=>!allowed.includes(key)))throw backupV2Failure('Milvus flush identity');
 let bytes=0;
 if(fields.channel_cps){
  const channels=flushFields(fields.channel_cps.value);if(Object.keys(channels).length>4096)throw backupV2Failure('Milvus flush identity');
  for(const [channel,descriptor] of Object.entries(channels)){
   if(!channel||Buffer.byteLength(channel)>1024)throw backupV2Failure('Milvus flush identity');bytes+=Buffer.byteLength(channel)+16;
   const position=flushFields(descriptor.value);if(!position.msgID||Object.keys(position).some(key=>!['channel_name','msgID','msgGroup','timestamp','WAL_name'].includes(key)))throw backupV2Failure('Milvus flush identity');
   for(const [key,item] of Object.entries(position)){
    const data=item.value;
    if(key==='msgID'){
     if(types.isProxy(data)||!Buffer.isBuffer(data)||nativeByteLength.call(data)>65536)throw backupV2Failure('Milvus flush identity');bytes+=nativeByteLength.call(data);
    }else{
     if(key==='timestamp'?!(typeof data==='string'&&/^[0-9]{1,20}$/.test(data)||Number.isSafeInteger(data)&&data>=0):typeof data!=='string'||Buffer.byteLength(data)>1024)throw backupV2Failure('Milvus flush identity');
     bytes+=Buffer.byteLength(String(data))+key.length+8;
    }
   }
   if(bytes>1024*1024)throw backupV2Failure('Milvus flush identity');
  }
 }
 // Checkpoints are replication sidecars, not flush completion evidence. Only
 // this native response permits their bounded msgID bytes; ordinary rows and
 // RPC responses retain the strict plain-data contract. Flush state and exact
 // Strong row readback below remain mandatory.
 const projected=Object.fromEntries(Object.entries(fields).filter(([key])=>key!=='channel_cps').map(([key,d])=>[key,d.value]));
 return copyBackupV2Data(projected,BACKUP_V2_PROVIDER_LIMITS.responseBytes-bytes);
}
// Archive JSON is smaller than decoded F32 data. Bound both views and keep
// vector payloads private until their serial mutation has a durable ACK.
const RESTORE_WRITE_LIMITS=Object.freeze({rows:256,archiveBytes:1024*1024,nativeBytes:8*1024*1024,nativeNodes:200000});
// These are private values from the strict clone/decoder, never raw input.
function privateDataNodes(value){return 1+(value&&typeof value==='object'?Object.values(value).reduce((sum,item)=>sum+privateDataNodes(item),0):0);}
function writeEntrySize(record,native,provider,name){
 const archiveBytes=Buffer.byteLength(JSON.stringify(record),'utf8'),dataBytes=Buffer.byteLength(JSON.stringify(native),'utf8');
 const nativeBytes=provider==='milvus'?dataBytes:dataBytes+Buffer.byteLength(JSON.stringify({create:{_index:name,_id:record.id}}),'utf8')+2;
 return {archiveBytes,nativeBytes,nativeNodes:privateDataNodes(native)};
}
const exactRecord=(record,resource,descriptor,nativePayloads)=>{
 const value=copyBackupV2Data(record);
 if(resource.provider==='milvus'){const native=decodeBackupV2MilvusRow(value,descriptor,resource);nativePayloads?.set(value,native);return value;}
 const normalized=encodeBackupV2ElasticsearchRecord(value.id,value.data,resource);
 if(stableBackupV2(value)!==stableBackupV2(normalized))throw backupV2Failure('authenticated archived row');return value;
};
const plainObject=value=>value&&typeof value==='object'&&!Array.isArray(value);
// Elasticsearch index_patterns use simple '*' matching. Reject unsupported
// syntax rather than interpreting it with a more permissive regular expression.
function matchesIndexPattern(pattern,name){
 let p=0,n=0,star=-1,retry=0;
 while(n<name.length){if(pattern[p]===name[n]){p++;n++;}else if(pattern[p]==='*'){star=p++;retry=n;}else if(star!==-1){p=star+1;n=++retry;}else return false;}
 while(pattern[p]==='*')p++;return p===pattern.length;
}
async function assertNoElasticsearchTemplates(client,wire,name){
 const options=()=>({signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()});
 const composable=copyBackupV2Data(unwrap(await wire.rpc(()=>client.indices.getIndexTemplate({local:false,flat_settings:false,include_defaults:false},options()))),8*1024*1024);
 const legacy=copyBackupV2Data(unwrap(await wire.rpc(()=>client.indices.getTemplate({local:false,flat_settings:false},options()))),8*1024*1024);
 if(!plainObject(composable)||Object.keys(composable).join(',')!=='index_templates'||!Array.isArray(composable.index_templates)||composable.index_templates.length>2048
  ||!plainObject(legacy)||Object.keys(legacy).length>2048)throw backupV2Failure('target template inventory');
 let count=0,bytes=0;const names=new Set();
 const patterns=value=>{
  if(!Array.isArray(value)||!value.length||new Set(value).size!==value.length)throw backupV2Failure('target template patterns');
  for(const pattern of value){wire.check();if(typeof pattern!=='string'||!/^[a-z0-9_.*+-]{1,255}$/.test(pattern)||++count>8192||(bytes+=Buffer.byteLength(pattern))>1024*1024)throw backupV2Failure('target template pattern capacity');
   if(matchesIndexPattern(pattern,name))throw backupV2Failure('applicable target template');}
 };
 for(const item of composable.index_templates){
  if(!plainObject(item)||Object.keys(item).sort().join(',')!=='index_template,name'||typeof item.name!=='string'||!item.name||item.name.length>255||names.has(item.name)||!plainObject(item.index_template))throw backupV2Failure('target composable template');
  names.add(item.name);patterns(item.index_template.index_patterns);
 }
 for(const [template,value]of Object.entries(legacy)){
  if(!template||template.length>255||!plainObject(value))throw backupV2Failure('target legacy template');patterns(value.index_patterns);
 }
}
function assertElasticsearchTargetSettings(value,expected,name,blocked){
 if(!plainObject(value)||Object.keys(value).some(key=>!['analysis','similarity','number_of_shards','number_of_replicas','uuid','provided_name','creation_date','creation_date_string','version','routing','blocks','mode','default_pipeline','final_pipeline','verified_read_only'].includes(key)))throw backupV2Failure('unknown target Elasticsearch settings');
 for(const key of ['analysis','similarity','number_of_shards','number_of_replicas','default_pipeline','final_pipeline'])if(stableBackupV2(value[key])!==stableBackupV2(expected[key]))throw backupV2Failure('target Elasticsearch settings');
 if(value.provided_name!==undefined&&value.provided_name!==name||value.mode!==undefined&&value.mode!=='standard')throw backupV2Failure('target Elasticsearch settings');
 if(value.creation_date!==undefined&&(!/^[1-9][0-9]{0,15}$/.test(String(value.creation_date))||!Number.isSafeInteger(Number(value.creation_date))))throw backupV2Failure('target Elasticsearch creation');
 if(value.creation_date_string!==undefined&&(typeof value.creation_date_string!=='string'||!Number.isFinite(Date.parse(value.creation_date_string))))throw backupV2Failure('target Elasticsearch creation');
 if(value.version!==undefined&&(!plainObject(value.version)||Object.keys(value.version).some(key=>!['created','created_string'].includes(key))
  ||value.version.created!==undefined&&!/^[0-9]{1,20}$/.test(String(value.version.created))||value.version.created_string!==undefined&&!/^[0-9]+(?:\.[0-9]+){1,3}$/.test(value.version.created_string)))throw backupV2Failure('target Elasticsearch version');
 if(value.routing!==undefined&&stableBackupV2(value.routing)!==stableBackupV2({})&&stableBackupV2(value.routing)!==stableBackupV2({allocation:{include:{_tier_preference:'data_content'}}}))throw backupV2Failure('target Elasticsearch routing');
 if(value.blocks!==undefined&&(!plainObject(value.blocks)||Object.keys(value.blocks).some(key=>key!=='write')))throw backupV2Failure('target Elasticsearch blocks');
 const write=value.blocks?.write;if(blocked?![true,'true'].includes(write):write!==undefined&&![false,'false'].includes(write))throw backupV2Failure('target Elasticsearch write state');
 // ES9 adds this engine acknowledgement only after the write block is verified.
 const verified=value.verified_read_only;if(verified!==undefined&&(blocked?![true,'true'].includes(verified):![false,'false'].includes(verified)))throw backupV2Failure('target Elasticsearch write state');
}
export function buildBackupV2RestorePlan({resource:input,namespace,restoreId,archiveDigest}){
 const resource=validateBackupV2Resource(input);
 if(!/^t08restore_[a-f0-9]{16}$/.test(namespace??'')||typeof restoreId!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(restoreId)
  ||typeof archiveDigest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(archiveDigest))throw backupV2Failure('quarantine namespace');
 const suffix=resource.resourceKey.slice(7,39),targetResourceName=resource.provider==='milvus'?namespace+'_'+suffix:namespace.replaceAll('_','-')+'-'+suffix;
 if(targetResourceName===resource.resourceName)throw backupV2Failure('source overwrite');
 return {profile:'rag-backup-quarantine-plan/v2',restoreId,archiveDigest,provider:resource.provider,sourceResourceKey:resource.resourceKey,
  sourceResourceId:resource.resourceId,sourceResourceName:resource.resourceName,targetResourceName,quarantined:true,productionActivated:false};
}
export function createBackupV2Restorer({clientForProvider,signal,timeoutMs,rpcTimeoutMs}={}){
 if(typeof clientForProvider!=='function')throw backupV2Failure('restore dependencies');
 const wire=createBackupV2Wire({signal,timeoutMs,rpcTimeoutMs}),clients=new Map(),clientPromises=new Map(),active=new Set(),attempted=new Set();let closed=false,closePromise;
 async function clientFor(provider){if(clientPromises.has(provider))return clientPromises.get(provider);const promise=(async()=>{const client=await clientForProvider(provider,{rpc:wire.rpc,signal:wire.signal,remaining:wire.remaining});if(!client||typeof client!=='object')throw backupV2Failure('restore client');clients.set(provider,client);return client;})();clientPromises.set(provider,promise);return promise;}
 async function perform(input){
  try{
   wire.check();const resource=validateBackupV2Resource(input.resource),descriptor=await assertBackupV2Descriptor(input.descriptor,resource);
   const plan=buildBackupV2RestorePlan({...input,resource});
   if(typeof input.records!=='function'||typeof input.onPlanned!=='function'||typeof input.onCreated!=='function'||attempted.has(resource.resourceKey))throw backupV2Failure('durable restore dependencies');
   attempted.add(resource.resourceKey);const client=await clientFor(resource.provider),name=plan.targetResourceName;let nativeId,sequence=0;
   const marker={profile:'rag-corpus-restore/quarantine-v1',restoreId:input.restoreId,archiveDigest:input.archiveDigest,
    sourceResourceKey:resource.resourceKey,sourceResourceId:resource.resourceId,sourceResourceName:resource.resourceName,
    sourceSchemaDigest:resource.schemaDigest??backupV2Digest(descriptor.schema),sourceMetadataDigest:backupV2Digest(resource.provider==='milvus'?descriptor.schema.description:descriptor.mappings._meta??null),productionActivated:false};
   async function mutate(kind,work,check){
    wire.check();const intent={...plan,sequence:++sequence,kind};
    await input.onPlanned(copyBackupV2Data(intent));wire.check();
    const result=await wire.rpc(work);check(result);await input.onCreated({...copyBackupV2Data(intent),state:'acknowledged',...(nativeId?{targetResourceId:nativeId}:{})});return result;
   }
   const records=()=>input.records();
   let targetSchema,targetMappings,targetSettings;
   async function assertTarget(blocked=false){
    const response=unwrap(await wire.rpc(()=>client.indices.get({index:name,allow_no_indices:false,ignore_unavailable:false,expand_wildcards:'none'},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()}))),found=response?.[name],id=found?.settings?.index?.uuid;
    if(!plainObject(response)||Object.keys(response).length!==1||!plainObject(found)||!plainObject(found.settings)||Object.keys(found.settings).join(',')!=='index'
     ||typeof id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(id)||nativeId!==undefined&&id!==nativeId||!plainObject(found.aliases)||Object.keys(found.aliases).length
     ||stableBackupV2(await normalizeBackupV2Mapping(found.mappings,resource.layout))!==stableBackupV2(await normalizeBackupV2Mapping(targetMappings,resource.layout)))throw backupV2Failure('restored Elasticsearch identity');
    assertElasticsearchTargetSettings(found.settings.index,targetSettings,name,blocked);return id;
   }
   if(resource.provider==='milvus'){
    const exists=backupV2Success(await wire.rpc(()=>client.hasCollection({collection_name:name,timeout:wire.remaining()})));if(exists.value!==false)throw backupV2Failure('existing quarantine target');
    targetSchema={...copyBackupV2Data(descriptor.schema,BACKUP_V2_PROVIDER_LIMITS.schemaBytes),collection_name:name,description:stableBackupV2(marker)};
    await mutate('create',()=>client.createCollection({...targetSchema,timeout:wire.remaining()}),backupV2Success);
    nativeId=(await inspectBackupV2MilvusShape({client,wire,name,schema:targetSchema})).resourceId;
    await input.onCreated({...plan,state:'identity-observed',targetResourceId:nativeId});
   }else{
    const exists=unwrap(await wire.rpc(()=>client.indices.exists({index:name},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()})));if(exists!==false)throw backupV2Failure('existing quarantine target');
    await assertNoElasticsearchTemplates(client,wire,name);
    targetMappings={...copyBackupV2Data(descriptor.mappings,BACKUP_V2_PROVIDER_LIMITS.schemaBytes),_meta:{...marker,sourceMetadata:copyBackupV2Data(descriptor.mappings._meta??{},32768)}};
    targetSettings={...copyBackupV2Data(descriptor.settings,32768),default_pipeline:'_none',final_pipeline:'_none'};
    await mutate('create',()=>client.indices.create({index:name,mappings:targetMappings,settings:targetSettings},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()}),response=>{if(unwrap(response).acknowledged!==true)throw backupV2Failure('Elasticsearch create acknowledgement');});
    nativeId=await assertTarget();await input.onCreated({...plan,state:'identity-observed',targetResourceId:nativeId});
   }
   // Only the current batch retains decoded data. Hash pins are fixed before
   // native clients can mutate their private write payloads.
   // The Milvus JSON view reserves 1024 envelope bytes plus array brackets.
   const emptyNativeBytes=resource.provider==='milvus'?1026:0;
   let count=0,batch=[],pinnedBytes=0,batchArchiveBytes=0,batchNativeBytes=emptyNativeBytes,batchNativeNodes=1;const pinnedHashes=new Map(),nativePayloads=new WeakMap();
   async function writeBatch(items){
    if(resource.provider==='milvus'){
     const data=items.map(record=>{const native=nativePayloads.get(record);if(!native)throw backupV2Failure('Milvus archived row');return native;});
     await mutate('insert',()=>client.insert({collection_name:name,data,timeout:wire.remaining()}),response=>{backupV2Success(response);if(integer(response.insert_cnt)!==data.length)throw backupV2Failure('Milvus insert acknowledgement');});
    }else{
     const operations=items.flatMap(record=>[{create:{_index:name,_id:record.id}},record.data]);
     await mutate('create-documents',()=>client.bulk({operations,refresh:false,pipeline:'_none'},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()}),response=>{const value=unwrap(response);if(value.errors!==false||!Array.isArray(value.items)||value.items.length!==items.length||value.items.some(item=>item.create?.status!==201))throw backupV2Failure('Elasticsearch immutable insert');});
    }
   }
   async function flushBatch(){
    await writeBatch(batch);wire.check();
    for(const record of batch)nativePayloads.delete(record);
    batch=[];batchArchiveBytes=0;batchNativeBytes=emptyNativeBytes;batchNativeNodes=1;
   }
   for await(const raw of records()){
    wire.check();const record=exactRecord(raw,resource,descriptor,nativePayloads);if(pinnedHashes.has(record.id)||++count>resource.rowCount)throw backupV2Failure('archive row bijection');
    // Pin the fully validated row before the SDK can mutate a write payload.
    const hash=backupV2Digest(record);pinnedHashes.set(record.id,hash);pinnedBytes+=Buffer.byteLength(record.id)+Buffer.byteLength(hash)+16;if(pinnedBytes>BACKUP_V2_PROVIDER_LIMITS.descriptorBytes)throw backupV2Failure('archive descriptor capacity');
    const native=resource.provider==='milvus'?nativePayloads.get(record):record.data,size=writeEntrySize(record,native,resource.provider,name);
    if(size.archiveBytes>RESTORE_WRITE_LIMITS.archiveBytes||size.nativeBytes+emptyNativeBytes>RESTORE_WRITE_LIMITS.nativeBytes)throw backupV2Failure('byte budget');
    if(size.nativeNodes+1>RESTORE_WRITE_LIMITS.nativeNodes)throw backupV2Failure('bounded data');
    if(batch.length&&(batchArchiveBytes+size.archiveBytes>RESTORE_WRITE_LIMITS.archiveBytes
      ||batchNativeBytes+size.nativeBytes+(resource.provider==='milvus'?1:0)>RESTORE_WRITE_LIMITS.nativeBytes
      ||batchNativeNodes+size.nativeNodes>RESTORE_WRITE_LIMITS.nativeNodes))await flushBatch();
    batchNativeBytes+=size.nativeBytes+(resource.provider==='milvus'&&batch.length?1:0);batchNativeNodes+=size.nativeNodes;batchArchiveBytes+=size.archiveBytes;batch.push(record);
    if(batch.length===RESTORE_WRITE_LIMITS.rows)await flushBatch();
   }
   if(count!==resource.rowCount)throw backupV2Failure('archive row count');if(batch.length)await flushBatch();
   if(resource.provider==='milvus'){
    const flushed=await mutate('flush',async()=>projectMilvusFlushResponse(await client.flush({collection_names:[name],timeout:wire.remaining()})),backupV2Success);
    const segmentMap=flushed.coll_segIDs;if(!segmentMap||Object.keys(segmentMap).length!==1||!Array.isArray(segmentMap[name]?.data))throw backupV2Failure('Milvus flush identity');
    const segments=segmentMap[name].data.map(value=>{const s=String(value);if(!/^[1-9][0-9]{0,18}$/.test(s))throw backupV2Failure('Milvus segment identity');return s;});
    if(segments.length>13500||new Set(segments).size!==segments.length)throw backupV2Failure('Milvus flush segments');
    for(;;){const value=backupV2Success(await wire.rpc(()=>client.getFlushState({collection_name:name,db_name:'default',segmentIDs:segments,timeout:wire.remaining()})));if(typeof value.flushed!=='boolean')throw backupV2Failure('Milvus flush state');if(value.flushed)break;await delay(100,undefined,{signal:wire.signal});}
    const index=copyBackupV2Data(descriptor.indexes[0],8192);
    await mutate('create-index',()=>client.createIndex({collection_name:name,...index,timeout:wire.remaining()}),backupV2Success);
    for(;;){const value=backupV2Success(await wire.rpc(()=>client.describeIndex({collection_name:name,timeout:wire.remaining()})));if(!Array.isArray(value.index_descriptions)||value.index_descriptions.length!==1||value.index_descriptions[0].state==='Failed')throw backupV2Failure('Milvus index progress');if(value.index_descriptions[0].state==='Finished')break;await delay(100,undefined,{signal:wire.signal});}
    await mutate('load',()=>client.loadCollectionAsync({collection_name:name,timeout:wire.remaining()}),backupV2Success);
    for(;;){const value=backupV2Success(await wire.rpc(()=>client.getLoadingProgress({collection_name:name,db_name:'default',timeout:wire.remaining()})));const progress=integer(value.progress);if(progress>100)throw backupV2Failure('Milvus loading progress');if(progress===100)break;await delay(100,undefined,{signal:wire.signal});}
    await inspectBackupV2MilvusShape({client,wire,name,schema:targetSchema,indexes:descriptor.indexes,resourceId:nativeId,loaded:true});
   }else{
    await mutate('refresh',()=>client.indices.refresh({index:name},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()}),response=>{if(unwrap(response)._shards?.failed!==0)throw backupV2Failure('Elasticsearch refresh');});
    await mutate('write-block',()=>client.indices.addBlock({index:name,block:'write',allow_no_indices:false,ignore_unavailable:false,expand_wildcards:'none'},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()}),response=>{if(unwrap(response).acknowledged!==true)throw backupV2Failure('Elasticsearch write block');});
   }
   const expected=new Map();let descriptorBytes=0;
   for await(const raw of records()){
    // Reauthenticate the complete replay without repeating its F32 roundtrip.
    // Equality with the first fully validated row is required before reads.
    wire.check();const record=copyBackupV2Data(raw);if(!record||typeof record.id!=='string'||expected.has(record.id)||expected.size>=resource.rowCount)throw backupV2Failure('archive replay bijection');
    const hash=backupV2Digest(record);if(pinnedHashes.get(record.id)!==hash)throw backupV2Failure('archive replay changed');expected.set(record.id,hash);descriptorBytes+=Buffer.byteLength(record.id)+Buffer.byteLength(hash)+16;if(descriptorBytes>BACKUP_V2_PROVIDER_LIMITS.descriptorBytes)throw backupV2Failure('archive descriptor capacity');
   }
   if(expected.size!==resource.rowCount||[...expected.keys()].some(id=>!pinnedHashes.has(id)))throw backupV2Failure('archive replay changed');
   if(resource.provider==='milvus'){
    const assertCount=async()=>{const value=backupV2Success(await wire.rpc(()=>client.query({collection_name:name,consistency_level:0,filter:'',output_fields:['count(*)'],timeout:wire.remaining()})));if(!Array.isArray(value.data)||value.data.length!==1||integer(value.data[0]['count(*)'])!==resource.rowCount)throw backupV2Failure('restored Milvus count');};
    await assertCount();const keys=[...expected.keys()];
    for(let offset=0;offset<keys.length;offset+=32*4){
     wire.check();const batches=[];for(let cursor=offset;cursor<Math.min(keys.length,offset+32*4);cursor+=32)batches.push(keys.slice(cursor,cursor+32));
     const settled=await Promise.allSettled(batches.map(async batchKeys=>{try{
      wire.check();const response=backupV2Success(await wire.rpc(()=>client.query({collection_name:name,consistency_level:0,filter:'id in {ids}',exprValues:{ids:batchKeys},limit:batchKeys.length,output_fields:descriptor.schema.fields.map(field=>field.name),timeout:wire.remaining()})));
      if(!Array.isArray(response.data)||response.data.length!==batchKeys.length)throw backupV2Failure('restored Milvus coverage');const seen=new Set();
      for(const raw of response.data){const actual=encodeBackupV2MilvusRecord(raw,descriptor,resource);if(seen.has(actual.id)||!batchKeys.includes(actual.id)||expected.get(actual.id)!==backupV2Digest(actual))throw backupV2Failure('restored Milvus row');seen.add(actual.id);}
     }catch(error){throw wire.fail(getBackupV2FailureStage(error)?error:'quarantine restore');}}));
     const rejected=settled.find(item=>item.status==='rejected');if(rejected)throw rejected.reason;wire.check();
    }
    await assertCount();await inspectBackupV2MilvusShape({client,wire,name,schema:targetSchema,indexes:descriptor.indexes,resourceId:nativeId,loaded:true});
   }else{
    await assertTarget(true);let pit,primary;
    try{
     const opened=unwrap(await wire.rpc(()=>client.openPointInTime({index:name,keep_alive:'1m',allow_partial_search_results:false},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()})));if(typeof opened.id!=='string'||!opened.id||opened._shards?.failed!==0)throw backupV2Failure('restored PIT');pit=opened.id;const seen=new Set();let after;
     for(;;){const result=unwrap(await wire.rpc(()=>client.search({pit:{id:pit,keep_alive:'1m'},query:{match_all:{}},size:32,track_total_hits:true,sort:[{_shard_doc:'asc'}],...(after?{search_after:after}:{})},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()})));
      if(typeof result.pit_id==='string'&&result.pit_id)pit=result.pit_id;
      if(result.timed_out!==false||result._shards?.failed!==0||result.hits?.total?.relation!=='eq'||result.hits.total.value!==resource.rowCount||!Array.isArray(result.hits.hits)||result.hits.hits.length>32)throw backupV2Failure('restored PIT coverage');
      if(!result.hits.hits.length){if(seen.size!==resource.rowCount)throw backupV2Failure('restored PIT count');break;}
      for(const hit of result.hits.hits){const actual=encodeBackupV2ElasticsearchRecord(hit._id,hit._source,resource);if(seen.has(actual.id)||expected.get(actual.id)!==backupV2Digest(actual)||!Array.isArray(hit.sort)||hit.sort.length!==1||!Number.isSafeInteger(hit.sort[0])||hit.sort[0]<0)throw backupV2Failure('restored Elasticsearch row');seen.add(actual.id);}
      const next=result.hits.hits.at(-1).sort;if(after&&next[0]<=after[0])throw backupV2Failure('restored PIT cursor');after=next;
     }
    }catch(error){primary=error;throw error;}finally{if(pit){try{const value=unwrap(await wire.rpc(()=>client.closePointInTime({id:pit},{signal:AbortSignal.timeout(30000),maxRetries:0,requestTimeout:30000}),{cleanup:true}));if(value.succeeded!==true)throw backupV2Failure('restored PIT close');}catch{wire.fail('restored PIT close');if(!primary)throw wire.fail('restored PIT close');}}}
    await assertTarget(true);
   }
   wire.check();const result={...plan,targetResourceId:nativeId,rowCount:count,verificationDigest:backupV2Digest({plan,nativeId,rows:[...expected]}),verified:true};
   await input.onCreated({...result,state:'verified'});return result;
  }catch(error){throw wire.fail(getBackupV2FailureStage(error)?error:'quarantine restore');}
 }
 return {restore(input){if(closed)return Promise.reject(backupV2Failure('closed restorer'));const promise=perform(input);active.add(promise);void promise.catch(()=>undefined);void promise.finally(()=>active.delete(promise)).catch(()=>undefined);return promise;},
  close(){if(closePromise)return closePromise;closed=true;wire.stop();closePromise=(async()=>{await Promise.allSettled([...active]);await wire.drain();await Promise.allSettled([...new Set(clients.values())].map(client=>wire.rpc(()=>typeof client.closeConnection==='function'?client.closeConnection():client.close(),{cleanup:true})));await wire.finish();})();void closePromise.catch(()=>undefined);return closePromise;}};
}
