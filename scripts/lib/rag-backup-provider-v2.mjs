import {createHash} from 'node:crypto';
import {types} from 'node:util';
const adaptersModule=await import('../../src/lib/documents/corpus-provider-adapters.ts');
const {corpusPhysicalRowFromMilvus,corpusPhysicalRowFromElasticsearch}={...adaptersModule.default,...adaptersModule};

export const BACKUP_V2_PROVIDER_LIMITS=Object.freeze({recordBytes:512*1024,responseBytes:32*1024*1024,
 descriptorBytes:16*1024*1024,schemaBytes:128*1024,rows:13500,batch:32,concurrency:4,timeoutMs:4*60*60*1000,rpcTimeoutMs:30000});
const failureStages=new WeakMap();
const trustedStages=new Set([
 'provider verification','expected canonical oracle','native RPC','native response','resource close','deadline','deadline or failed work',
 'array data','bounded data','byte budget','numeric data','plain data','integer data','resource binding','corpus binding','document binding',
 'descriptor binding','descriptor schema','authenticated Elasticsearch schema','authenticated Elasticsearch settings','authenticated Milvus index','authenticated Milvus schema','authenticated sealed schema',
 'Elasticsearch cluster','Elasticsearch corpus primary key','Elasticsearch document schema','Elasticsearch identity','Elasticsearch row id','Elasticsearch schema','Elasticsearch sealed schema','Elasticsearch unsupported index settings',
 'Milvus acknowledgement','Milvus aliases','Milvus archived F32','Milvus archived row','Milvus canonical bijection','Milvus complete batch','Milvus count','Milvus F32','Milvus identity','Milvus index','Milvus loaded state','Milvus owner binding','Milvus row fields','Milvus schema','Milvus sealed schema','Milvus vector',
 'quarantine Milvus aliases','quarantine Milvus identity','quarantine Milvus index','quarantine Milvus load','quarantine Milvus schema',
 'expected complete count','expected complete set','expected descriptor capacity','expected primary key','corpus row identity','document row identity','row scope',
 'PIT canonical bijection','PIT close','PIT complete count','PIT complete scan','PIT cursor','PIT open','closed reader','native client','reader dependencies','resource metadata drift','resource replay','source identity','source row coverage','incomplete resource stream',
 'applicable target template','archive descriptor capacity','archive replay bijection','archive replay changed','archive row bijection','archive row count','authenticated archived row','closed restorer','durable restore dependencies',
 'Elasticsearch create acknowledgement','Elasticsearch immutable insert','Elasticsearch refresh','Elasticsearch write block','existing quarantine target',
 'Milvus flush identity','Milvus flush segments','Milvus flush state','Milvus index progress','Milvus insert acknowledgement','Milvus loading progress','Milvus segment identity',
 'quarantine namespace','restore client','restore count','restore dependencies','restored Elasticsearch identity','restored Elasticsearch row','restored Milvus count','restored Milvus coverage','restored Milvus row',
 'restored PIT close','restored PIT count','restored PIT coverage','restored PIT cursor','restored PIT','source overwrite','target composable template','target legacy template','target template inventory','target template pattern capacity','target template patterns',
 'target Elasticsearch blocks','target Elasticsearch creation','target Elasticsearch routing','target Elasticsearch settings','target Elasticsearch version','target Elasticsearch write state','unknown target Elasticsearch settings','quarantine restore',
]);
export class BackupV2ProviderError extends Error{
 constructor(stage){const trusted=trustedStages.has(stage)?stage:'provider verification';super('RAG backup v2 provider verification failed during '+trusted+'.');this.name='BackupV2ProviderError';this.code='RAG_BACKUP_PROVIDER_UNVERIFIED';failureStages.set(this,trusted);Object.freeze(this);}
 toJSON(){return {name:this.name,code:this.code,message:this.message};}
}
/** Weak branding never reads mutable fields, getters or provider exception text. */
export const getBackupV2FailureStage=error=>failureStages.get(error);
export const backupV2Failure=stage=>new BackupV2ProviderError(stage);
export function copyBackupV2Data(value,maxBytes=BACKUP_V2_PROVIDER_LIMITS.recordBytes){
 let nodes=0;const seen=new Set();
 function visit(v,depth){
  if(++nodes>200000||depth>32)throw backupV2Failure('bounded data');
  if(v===null||typeof v==='boolean'||typeof v==='string')return v;
  if(typeof v==='number'){if(!Number.isFinite(v))throw backupV2Failure('numeric data');return v;}
  if(!v||typeof v!=='object'||types.isProxy(v)||seen.has(v)||Object.getOwnPropertySymbols(v).length)throw backupV2Failure('plain data');
  const array=Array.isArray(v),prototype=Object.getPrototypeOf(v);
  if(array?prototype!==Array.prototype:prototype!==Object.prototype&&prototype!==null)throw backupV2Failure('plain data');
  seen.add(v);let output;
  // Reject oversized arrays before allocating per-element descriptors; only
  // the current element's descriptor needs to stay live for dense vectors.
  if(array){if(v.length>100000||Object.getOwnPropertyNames(v).length!==v.length+1)throw backupV2Failure('array data');output=[];for(let i=0;i<v.length;i++){const d=Object.getOwnPropertyDescriptor(v,String(i));if(!d||!('value'in d)||!d.enumerable)throw backupV2Failure('array data');output.push(visit(d.value,depth+1));}}
  else {const ds=Object.getOwnPropertyDescriptors(v);output=Object.fromEntries(Object.entries(ds).map(([key,d])=>{if(!('value'in d)||!d.enumerable)throw backupV2Failure('plain data');return [key,visit(d.value,depth+1)];}));}
  seen.delete(v);return output;
 }
 const result=visit(value,0);if(Buffer.byteLength(JSON.stringify(result),'utf8')>maxBytes)throw backupV2Failure('byte budget');return result;
}
export const stableBackupV2=value=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
export const backupV2Digest=value=>'sha256:'+createHash('sha256').update(stableBackupV2(value)).digest('hex');
export function backupV2Success(value){const status=value?.status??value;if(!status||status.error_code!=='Success'||status.code!==undefined&&Number(status.code)!==0)throw backupV2Failure('Milvus acknowledgement');return value;}
const unwrap=value=>value?.body??value;
const text=(v,max)=>typeof v==='string'&&v.length>0&&v===v.trim()&&!/[\x00-\x20\x7f]/.test(v)&&Buffer.byteLength(v)<=max;
const integer=(v,max=Number.MAX_SAFE_INTEGER)=>{if(typeof v!=='number'&&typeof v!=='string'||!/^(0|[1-9][0-9]*)$/.test(String(v))||!Number.isSafeInteger(Number(v))||Number(v)>max)throw backupV2Failure('integer data');return Number(v);};
const sha=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/.test(v);
export function validateBackupV2Resource(input){
 const r=copyBackupV2Data(input,128*1024),fields=['artifactId','resourceKey','layout','provider','tenantId','corpusId','backendId','backendIdentity','resourceId','resourceName','rowCount','manifestDigest','schemaDigest','bindingJson','documentProof','dimension'];
 if(Object.keys(r).sort().join(',')!==fields.sort().join(',')||!['document','corpus'].includes(r.layout)||!['milvus','elasticsearch'].includes(r.provider)
  ||!/^resource-[0-9]{6}$/.test(r.artifactId)||!sha(r.resourceKey)||!sha(r.manifestDigest)||!text(r.backendId,128)||!text(r.backendIdentity,256)
  ||![r.tenantId,r.corpusId].every(v=>text(v,128))||!text(r.resourceId,128)||!text(r.resourceName,255)
  ||!(r.provider==='milvus'?/^[A-Za-z_][A-Za-z0-9_]{0,254}$/:/^[a-z][a-z0-9_-]{0,254}$/).test(r.resourceName)
  ||!Number.isSafeInteger(r.rowCount)||r.rowCount<1||r.rowCount>(r.layout==='corpus'?13500:1000)
  ||!Number.isSafeInteger(r.dimension)||r.dimension<1||r.dimension>65536)throw backupV2Failure('resource binding');
 if(r.layout==='corpus'){
  if(r.dimension!==768||!sha(r.schemaDigest)||typeof r.bindingJson!=='string'||Buffer.byteLength(r.bindingJson)>8192||r.documentProof!==null)throw backupV2Failure('corpus binding');
 }else{
  const p=r.documentProof;
  if(r.bindingJson!==null||r.schemaDigest!==null||!p||Object.keys(p).sort().join(',')!==['documentId','generation','revision','contentVersion','providerManifestDigest','dimension'].sort().join(',')
   ||!text(p.documentId,256)||!text(p.contentVersion,256)||!sha(p.providerManifestDigest)||p.dimension!==r.dimension||!text(p.generation,19)||!text(p.revision,19)
   ||!/^[1-9][0-9]*$/.test(p.generation)||!/^[1-9][0-9]*$/.test(p.revision))throw backupV2Failure('document binding');
 }
 return r;
}

/** Raw promises are registered before waiting for a slot. No deadline race can
 * make an in-flight SDK request disappear from drainage accounting. */
export function createBackupV2Wire({signal,timeoutMs=BACKUP_V2_PROVIDER_LIMITS.timeoutMs,rpcTimeoutMs=BACKUP_V2_PROVIDER_LIMITS.rpcTimeoutMs}={}){
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>BACKUP_V2_PROVIDER_LIMITS.timeoutMs||!Number.isSafeInteger(rpcTimeoutMs)||rpcTimeoutMs<1||rpcTimeoutMs>BACKUP_V2_PROVIDER_LIMITS.rpcTimeoutMs)throw backupV2Failure('deadline');
 const controller=new AbortController(),deadline=Date.now()+timeoutMs,pending=new Set(),waiters=[];
 let slots=0,stopping=false,firstFailure;
 const timer=setTimeout(()=>controller.abort(),timeoutMs);timer.unref?.();
 const abort=()=>controller.abort();if(signal?.aborted)controller.abort();else signal?.addEventListener('abort',abort,{once:true});
 const fail=stage=>{firstFailure??=getBackupV2FailureStage(stage)?stage:backupV2Failure(stage);return firstFailure;};
 const check=()=>{if(stopping||controller.signal.aborted||Date.now()>=deadline||firstFailure)throw fail('deadline or failed work');};
 const remaining=()=>{check();return Math.max(1,Math.min(rpcTimeoutMs,deadline-Date.now()));};
 const acquire=async()=>{if(slots<4){slots++;return;}await new Promise(resolve=>waiters.push(resolve));};
 // Transfer ownership of a released slot directly to its queued waiter. A new
 // RPC must not steal the slot before the waiter's microtask resumes.
 const release=()=>{const next=waiters.shift();if(next)next();else slots--;};
 function rpc(work,{cleanup=false}={}){
  const operation=(async()=>{
   await acquire();try{
    if(!cleanup)check();
    let value;try{value=await work();}catch{throw fail(cleanup?'resource close':'native RPC');}
    if(value!==undefined)copyBackupV2Data(value,BACKUP_V2_PROVIDER_LIMITS.responseBytes);
    if(!cleanup)check();return value;
   }catch(error){firstFailure??=getBackupV2FailureStage(error)?error:backupV2Failure('native response');throw firstFailure;}finally{release();}
  })();
  pending.add(operation);void operation.catch(()=>undefined);void operation.finally(()=>pending.delete(operation)).catch(()=>undefined);return operation;
 }
 async function drain(){while(pending.size)await Promise.allSettled([...pending]);}
 return {rpc,check,remaining,signal:controller.signal,fail,
  stop(){stopping=true;},async drain(){await drain();},
  async finish(){stopping=true;await drain();clearTimeout(timer);signal?.removeEventListener('abort',abort);if(controller.signal.aborted||Date.now()>=deadline)fail('deadline');if(firstFailure)throw firstFailure;}};
}
let helpersPromise;
async function helpers(){return helpersPromise??=Promise.all([import('../../src/lib/documents/corpus-provider-schema.ts'),import('../../src/lib/documents/milvus-publication-generation.ts'),import('../../src/lib/elasticsearch/generation-index.ts'),import('@zilliz/milvus2-sdk-node')]).then(modules=>{const [corpus,legacy,es,sdk]=modules.map(m=>({...m.default,...m}));return {...corpus,...legacy,...es,DataType:sdk.DataType};});}
function fieldType(field,h){const v=field.data_type??field.dataType;return typeof v==='number'?v:h.DataType[v];}
function typeParam(field,key){if(field[key]!==undefined)return Number(field[key]);const found=Array.isArray(field.type_params)?field.type_params.find(v=>v.key===key):null;return found?Number(found.value):undefined;}
function normalizeIndexes(value){
 const list=value?.index_descriptions;if(!Array.isArray(list)||list.length!==1)throw backupV2Failure('Milvus index');
 const item=list[0];if(item.state!=='Finished'||item.field_name!=='embedding'||!text(item.index_name,255)||!Array.isArray(item.params))throw backupV2Failure('Milvus index');
 const parameters=Object.fromEntries(item.params.map(v=>[v.key,v.value]));
 if(Object.keys(parameters).length!==item.params.length||Object.keys(parameters).some(k=>!['index_type','metric_type','params','M','efConstruction'].includes(k))||!['FLAT','HNSW'].includes(parameters.index_type)||parameters.metric_type!=='COSINE')throw backupV2Failure('Milvus index');
 const options=parameters.params?JSON.parse(parameters.params):{};
 for(const key of ['M','efConstruction']){if(parameters[key]!==undefined)options[key]=parameters[key];if(options[key]!==undefined)options[key]=integer(options[key],65536);}
 if(Object.keys(options).some(k=>!['M','efConstruction'].includes(k))||parameters.index_type==='HNSW'&&(!options.M||!options.efConstruction)||parameters.index_type==='FLAT'&&Object.keys(options).length)throw backupV2Failure('Milvus index');
 return [{field_name:'embedding',index_name:item.index_name,index_type:parameters.index_type,metric_type:'COSINE',params:options}];
}
export function validateBackupV2Descriptor(input,resource){
 const d=copyBackupV2Data(input,BACKUP_V2_PROVIDER_LIMITS.schemaBytes),fields=['profile','provider','layout','resourceKey','resourceId','resourceName','dimension','schema','indexes','mappings','settings'];
 if(Object.keys(d).sort().join(',')!==fields.sort().join(',')||d.profile!=='rag-backup-provider-description/v2'||['provider','layout','resourceKey','resourceId','resourceName','dimension'].some(k=>d[k]!==resource[k]))throw backupV2Failure('descriptor binding');
 if(d.provider==='milvus'){
  if(!d.schema||!Array.isArray(d.schema.fields)||d.schema.collection_name!==d.resourceName||!Array.isArray(d.indexes)||d.indexes.length!==1||d.mappings!==null||d.settings!==null)throw backupV2Failure('descriptor schema');
 }else if(d.schema!==null||d.indexes!==null||!d.mappings?.properties||!d.settings||Object.keys(d.settings).some(k=>!['analysis','similarity','number_of_shards','number_of_replicas'].includes(k)))throw backupV2Failure('descriptor schema');
 return d;
}
function normalizeDocumentMapping(input){
 const mapping=copyBackupV2Data(input,BACKUP_V2_PROVIDER_LIMITS.schemaBytes);
 function visitFields(fields){
  if(!fields||typeof fields!=='object'||Array.isArray(fields))return;
  for(const field of Object.values(fields)){
   if(!field||typeof field!=='object'||Array.isArray(field))continue;
   // Native ES omits search_analyzer when it equals the indexing analyzer.
   // Remove only that redundant spelling; differing analyzers remain evidence.
   if(field.type==='text'&&typeof field.analyzer==='string'&&field.search_analyzer===field.analyzer)delete field.search_analyzer;
   visitFields(field.properties);visitFields(field.fields);
  }
 }
 visitFields(mapping.properties);return mapping;
}
export async function assertBackupV2Descriptor(input,resource){
 const r=validateBackupV2Resource(resource),d=validateBackupV2Descriptor(input,r),h=await helpers();
 if(r.provider==='milvus'){
  const expected=r.layout==='corpus'?h.buildCorpusMilvusCollectionSchema(JSON.parse(r.bindingJson)):h.buildPublicationCollectionSchema(r.resourceName,r.dimension);
  if(Object.keys(d.schema).sort().join(',')!==['collection_name','description','enable_dynamic_field','fields'].sort().join(',')||d.schema.enable_dynamic_field!==false
   ||typeof d.schema.description!=='string'||stableBackupV2(d.schema.fields)!==stableBackupV2(expected.fields))throw backupV2Failure('authenticated Milvus schema');
  const i=d.indexes[0];if(Object.keys(i).sort().join(',')!==['field_name','index_name','index_type','metric_type','params'].sort().join(',')
   ||i.field_name!=='embedding'||!text(i.index_name,255)||!['FLAT','HNSW'].includes(i.index_type)||i.metric_type!=='COSINE'||!i.params||Object.keys(i.params).some(k=>!['M','efConstruction'].includes(k)))throw backupV2Failure('authenticated Milvus index');
  if(i.index_type==='HNSW'&&(!Number.isSafeInteger(i.params.M)||i.params.M<1||i.params.M>65536||!Number.isSafeInteger(i.params.efConstruction)||i.params.efConstruction<1||i.params.efConstruction>65536)
   ||i.index_type==='FLAT'&&Object.keys(i.params).length)throw backupV2Failure('authenticated Milvus index');
  if(r.layout==='corpus'&&(d.schema.description!==expected.description||i.index_name!=='corpus_embedding_v1'||i.index_type!=='HNSW'||i.params.M!==16||i.params.efConstruction!==128))throw backupV2Failure('authenticated sealed schema');
 }else{
  const normalize=value=>{const result=normalizeDocumentMapping(value);delete result._meta;return result;};
  // The original opaque document metadata is retained in the quarantine marker.
  copyBackupV2Data(d.mappings._meta??{},32768);
  if(r.layout==='corpus'){
   if(stableBackupV2(h.normalizeCorpusElasticsearchMapping(d.mappings))!==stableBackupV2(h.normalizeCorpusElasticsearchMapping(h.buildCorpusElasticsearchMapping(JSON.parse(r.bindingJson)))))throw backupV2Failure('authenticated Elasticsearch schema');
  }else if(!['cjk','cjk-smartcn'].some(profile=>stableBackupV2(normalize(d.mappings))===stableBackupV2(normalize(h.buildGenerationLexicalMapping(profile).mappings))))throw backupV2Failure('authenticated Elasticsearch schema');
  for(const key of ['analysis','similarity'])if(d.settings[key]!==undefined&&stableBackupV2(d.settings[key])!==stableBackupV2(h.buildGenerationLexicalMapping().settings?.[key]))throw backupV2Failure('authenticated Elasticsearch settings');
  if(integer(d.settings.number_of_shards,8)<1||integer(d.settings.number_of_replicas,3)<0)throw backupV2Failure('authenticated Elasticsearch settings');
 }
 return d;
}
export async function inspectBackupV2MilvusShape({client,wire,name,schema,indexes,resourceId,loaded=false}){
 const h=await helpers(),found=backupV2Success(await wire.rpc(()=>client.describeCollection({collection_name:name,timeout:wire.remaining()})));
 const id=String(found.collectionID);
 if(!/^[1-9][0-9]{0,18}$/.test(id)||resourceId!==undefined&&id!==resourceId||found.collection_name!==name||found.schema?.name!==name
  ||found.schema.description!==schema.description||found.schema.enable_dynamic_field!==false||!Array.isArray(found.schema.fields)||found.schema.fields.length!==schema.fields.length)throw backupV2Failure('quarantine Milvus identity');
 for(const expected of schema.fields){const actual=found.schema.fields.find(v=>v.name===expected.name);
  if(!actual||fieldType(actual,h)!==expected.data_type||Boolean(actual.is_primary_key)!==Boolean(expected.is_primary_key)||Boolean(actual.autoID??actual.auto_id)!==false
   ||Boolean(actual.nullable)!==Boolean(expected.nullable)||expected.max_length!==undefined&&typeParam(actual,'max_length')!==expected.max_length||expected.dim!==undefined&&typeParam(actual,'dim')!==expected.dim)throw backupV2Failure('quarantine Milvus schema');
 }
 const aliases=backupV2Success(await wire.rpc(()=>client.listAliases({collection_name:name,timeout:wire.remaining()})));if(!Array.isArray(aliases.aliases)||aliases.aliases.length)throw backupV2Failure('quarantine Milvus aliases');
 if(indexes&&stableBackupV2(normalizeIndexes(backupV2Success(await wire.rpc(()=>client.describeIndex({collection_name:name,timeout:wire.remaining()})))))!==stableBackupV2(indexes))throw backupV2Failure('quarantine Milvus index');
 if(loaded){const value=backupV2Success(await wire.rpc(()=>client.getLoadState({collection_name:name,timeout:wire.remaining()})));if(value.state!=='LoadStateLoaded')throw backupV2Failure('quarantine Milvus load');}
 return {resourceId:id};
}
export async function normalizeBackupV2Mapping(value,layout){const h=await helpers();return layout==='corpus'?h.normalizeCorpusElasticsearchMapping(value):normalizeDocumentMapping(value);}
async function describeNative(resource,client,wire){
 const r=validateBackupV2Resource(resource),h=await helpers();let schema=null,indexes=null,mappings=null,settings=null;
 if(r.provider==='milvus'){
  const exists=backupV2Success(await wire.rpc(()=>client.hasCollection({collection_name:r.resourceName,timeout:wire.remaining()})));if(exists.value!==true)throw backupV2Failure('Milvus identity');
  const found=backupV2Success(await wire.rpc(()=>client.describeCollection({collection_name:r.resourceName,timeout:wire.remaining()})));
  schema=r.layout==='corpus'?h.buildCorpusMilvusCollectionSchema(JSON.parse(r.bindingJson)):h.buildPublicationCollectionSchema(r.resourceName,r.dimension);
  if(found.collection_name!==r.resourceName||String(found.collectionID)!==r.resourceId||found.schema?.name!==r.resourceName||found.schema.enable_dynamic_field!==false||!Array.isArray(found.schema.fields)||found.schema.fields.length!==schema.fields.length)throw backupV2Failure('Milvus identity');
  for(const field of schema.fields){const actual=found.schema.fields.find(v=>v.name===field.name);
   if(!actual||fieldType(actual,h)!==field.data_type||Boolean(actual.is_primary_key)!==Boolean(field.is_primary_key)||Boolean(actual.autoID??actual.auto_id)!==false||Boolean(actual.nullable)!==Boolean(field.nullable)
    ||field.max_length!==undefined&&typeParam(actual,'max_length')!==field.max_length||field.dim!==undefined&&typeParam(actual,'dim')!==field.dim)throw backupV2Failure('Milvus schema');
  }
  if(r.layout==='corpus'&&found.schema.description!==schema.description)throw backupV2Failure('Milvus owner binding');
  schema={...schema,description:found.schema.description??''};
  const aliases=backupV2Success(await wire.rpc(()=>client.listAliases({collection_name:r.resourceName,timeout:wire.remaining()})));if(!Array.isArray(aliases.aliases)||aliases.aliases.length)throw backupV2Failure('Milvus aliases');
  indexes=normalizeIndexes(backupV2Success(await wire.rpc(()=>client.describeIndex({collection_name:r.resourceName,timeout:wire.remaining()}))));
  const loaded=backupV2Success(await wire.rpc(()=>client.getLoadState({collection_name:r.resourceName,timeout:wire.remaining()})));if(loaded.state!=='LoadStateLoaded')throw backupV2Failure('Milvus loaded state');
  if(r.layout==='corpus'){
   // The pure inspector computes the exact published schema digest. Proxy all
   // of its raw methods so internal fan-out still shares this wire boundary.
   const proxy=Object.fromEntries(['hasCollection','describeCollection','listAliases','describeIndex'].map(name=>[name,args=>wire.rpc(()=>client[name]({...args,timeout:wire.remaining()}))]));
   const identity=await h.inspectCorpusMilvusSealIdentity(proxy,JSON.parse(r.bindingJson));if(identity.schemaDigest!==r.schemaDigest)throw backupV2Failure('Milvus sealed schema');
  }
 }else{
  const info=unwrap(await wire.rpc(()=>client.info({}, {signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()})));if(r.backendIdentity!=='elasticsearch-cluster:'+info.cluster_uuid)throw backupV2Failure('Elasticsearch cluster');
  const result=unwrap(await wire.rpc(()=>client.indices.get({index:r.resourceName,allow_no_indices:false,ignore_unavailable:false,expand_wildcards:'none'},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()})));
  if(!result||Object.keys(result).length!==1||!result[r.resourceName])throw backupV2Failure('Elasticsearch identity');
  const found=result[r.resourceName],native=found.settings?.index;
  if(native?.uuid!==r.resourceId||![true,'true'].includes(native?.blocks?.write)||!found.aliases||Object.keys(found.aliases).length)throw backupV2Failure('Elasticsearch identity');
  mappings=copyBackupV2Data(found.mappings,BACKUP_V2_PROVIDER_LIMITS.schemaBytes);
  if(r.layout==='corpus'){
   const expected=h.buildCorpusElasticsearchMapping(JSON.parse(r.bindingJson));
   if(stableBackupV2(h.normalizeCorpusElasticsearchMapping(mappings))!==stableBackupV2(h.normalizeCorpusElasticsearchMapping(expected)))throw backupV2Failure('Elasticsearch schema');
   const proxy={info:(args,options)=>wire.rpc(()=>client.info(args,{...options,requestTimeout:wire.remaining()})),indices:{get:(args,options)=>wire.rpc(()=>client.indices.get(args,{...options,requestTimeout:wire.remaining()}))}};
   if((await h.inspectCorpusElasticsearchSealIdentity(proxy,JSON.parse(r.bindingJson),wire.signal)).schemaDigest!==r.schemaDigest)throw backupV2Failure('Elasticsearch sealed schema');
  }else{
   const normalize=value=>{const clone=normalizeDocumentMapping(value);delete clone._meta;return clone;};
   if(!['cjk','cjk-smartcn'].some(profile=>stableBackupV2(normalize(h.buildGenerationLexicalMapping(profile).mappings))===stableBackupV2(normalize(mappings))))throw backupV2Failure('Elasticsearch document schema');
  }
  settings={};for(const key of ['analysis','similarity','number_of_shards','number_of_replicas'])if(native[key]!==undefined)settings[key]=copyBackupV2Data(native[key],32768);
  if(Object.keys(settings).some(k=>['analysis','similarity'].includes(k)&&stableBackupV2(settings[k])!==stableBackupV2(h.buildGenerationLexicalMapping().settings?.[k])))throw backupV2Failure('Elasticsearch unsupported index settings');
 }
 return await assertBackupV2Descriptor({profile:'rag-backup-provider-description/v2',provider:r.provider,layout:r.layout,resourceKey:r.resourceKey,resourceId:r.resourceId,resourceName:r.resourceName,dimension:r.dimension,schema,indexes,mappings,settings},r);
}
const INTEGER_FIELDS=new Set(['publication_generation','chunk_index','shard_id','embedding_dimension','page','start_offset','end_offset']);
function milvusRecord(row,descriptor,resource,actual){
 const value=copyBackupV2Data(row,BACKUP_V2_PROVIDER_LIMITS.responseBytes),fields=descriptor.schema.fields;
 if(Object.keys(value).sort().join(',')!==fields.map(v=>v.name).sort().join(','))throw backupV2Failure('Milvus row fields');
 const vector=value.embedding;if(!Array.isArray(vector)||vector.length!==resource.dimension)throw backupV2Failure('Milvus vector');
 const bytes=Buffer.alloc(vector.length*4);vector.forEach((v,i)=>{if(typeof v!=='number'||!Number.isFinite(v)||!Number.isFinite(Math.fround(v))||actual&&Math.fround(v)!==v)throw backupV2Failure('Milvus F32');bytes.writeFloatLE(Math.fround(v),i*4);});
 if(resource.layout==='corpus')corpusPhysicalRowFromMilvus({...value,embedding:Array.from({length:resource.dimension},(_,i)=>bytes.readFloatLE(i*4))});
 delete value.embedding;for(const key of Object.keys(value))if(INTEGER_FIELDS.has(key)&&value[key]!==null)value[key]=integer(value[key]);
 value.embedding_f32_base64=bytes.toString('base64');validateRowScope(value,resource);
 return copyBackupV2Data({profile:'rag-backup-row/v2',id:value.id,data:value});
}
function validateRowScope(data,r){
 if(data.tenant_id!==r.tenantId||data.corpus_id!==r.corpusId)throw backupV2Failure('row scope');
 if(r.layout==='document'&&(data.document_id!==r.documentProof.documentId||String(data.publication_generation)!==r.documentProof.generation||data.document_version!==r.documentProof.contentVersion))throw backupV2Failure('document row identity');
 if(r.layout==='corpus'){const b=JSON.parse(r.bindingJson);if(data.physical_generation!==b.physicalGeneration||Number(data.shard_id)!==b.shardId||data.index_fingerprint!==b.indexFingerprint)throw backupV2Failure('corpus row identity');}
}
export function decodeBackupV2MilvusRow(record,descriptor,resource){
 const row=copyBackupV2Data(record);if(row.profile!=='rag-backup-row/v2'||!text(row.id,256)||row.id!==row.data?.id||typeof row.data?.embedding_f32_base64!=='string')throw backupV2Failure('Milvus archived row');
 const {embedding_f32_base64:encoded,...data}=row.data,bytes=Buffer.from(encoded,'base64');
 if(bytes.toString('base64')!==encoded||bytes.length!==resource.dimension*4)throw backupV2Failure('Milvus archived F32');
 const native={...data,embedding:Array.from({length:resource.dimension},(_,i)=>bytes.readFloatLE(i*4))};
 if(stableBackupV2(milvusRecord(native,descriptor,resource,true))!==stableBackupV2(row))throw backupV2Failure('Milvus archived row');return native;
}
function esRecord(id,row,resource){const data=copyBackupV2Data(row);if(!text(id,256))throw backupV2Failure('Elasticsearch row id');validateRowScope(data,resource);if(resource.layout==='corpus'){corpusPhysicalRowFromElasticsearch(data);if(data.id!==id)throw backupV2Failure('Elasticsearch corpus primary key');}return copyBackupV2Data({profile:'rag-backup-row/v2',id,data});}
export const encodeBackupV2MilvusRecord=(row,descriptor,resource)=>milvusRecord(row,descriptor,resource,true);
export const encodeBackupV2ElasticsearchRecord=(id,row,resource)=>esRecord(id,row,resource);
export function createBackupV2Reader({clientForResource,readExpectedRows,signal,timeoutMs,rpcTimeoutMs}={}){
 if(typeof clientForResource!=='function'||typeof readExpectedRows!=='function')throw backupV2Failure('reader dependencies');
 const wire=createBackupV2Wire({signal,timeoutMs,rpcTimeoutMs}),entries=new Map(),entryPromises=new Map(),clients=new Set(),iterators=new Set(),operations=new Set();let closed=false,closePromise;
 async function* expectedRows(resource){try{for await(const item of readExpectedRows({pgClient:undefined,resource}))yield item;}catch(error){throw getBackupV2FailureStage(error)?error:backupV2Failure('expected canonical oracle');}}
 async function entry(input){wire.check();const resource=validateBackupV2Resource(input),old=entries.get(resource.resourceKey);
  if(old){if(stableBackupV2(old.resource)!==stableBackupV2(resource))throw backupV2Failure('resource replay');return old;}
  const pending=entryPromises.get(resource.resourceKey);if(pending){const value=await pending;if(stableBackupV2(value.resource)!==stableBackupV2(resource))throw backupV2Failure('resource replay');return value;}
  const promise=(async()=>{const client=await clientForResource(resource,{rpc:wire.rpc,signal:wire.signal,remaining:wire.remaining});if(!client||typeof client!=='object')throw backupV2Failure('native client');clients.add(client);
   const value={resource,client,descriptor:null};entries.set(resource.resourceKey,value);return value;})();entryPromises.set(resource.resourceKey,promise);return promise;
 }
 async function describe(resource){try{if(closed)throw backupV2Failure('closed reader');const e=await entry(resource);const observed=await describeNative(e.resource,e.client,wire);
  if(e.descriptor&&stableBackupV2(e.descriptor)!==stableBackupV2(observed))throw backupV2Failure('resource metadata drift');e.descriptor=observed;return copyBackupV2Data(observed,BACKUP_V2_PROVIDER_LIMITS.schemaBytes);
 }catch(error){throw wire.fail(getBackupV2FailureStage(error)?error:'source identity');}}
 async function* readImpl(resource){let complete=false,pit,client,r;try{
  const e=await entry(resource);r=e.resource;client=e.client;const descriptor=await describe(r);let seen=0;
  if(r.provider==='milvus'){
   const count=async()=>{const value=backupV2Success(await wire.rpc(()=>client.query({collection_name:r.resourceName,consistency_level:0,filter:'',output_fields:['count(*)'],timeout:wire.remaining()})));if(!Array.isArray(value.data)||value.data.length!==1||integer(value.data[0]['count(*)'])!==r.rowCount)throw backupV2Failure('Milvus count');};
   const expected=new Map();let descriptorBytes=0;
   for await(const item of expectedRows(r)){
    if(!item||!text(item.id,256)||expected.has(item.id)||++seen>r.rowCount)throw backupV2Failure('expected complete set');
    const record=milvusRecord(item.row,descriptor,r,false);if(record.id!==item.id)throw backupV2Failure('expected primary key');
    const hash=backupV2Digest(record);expected.set(item.id,hash);descriptorBytes+=Buffer.byteLength(item.id)+Buffer.byteLength(hash)+16;
    if(descriptorBytes>BACKUP_V2_PROVIDER_LIMITS.descriptorBytes)throw backupV2Failure('expected descriptor capacity');
   }
   if(seen!==r.rowCount)throw backupV2Failure('expected complete count');
   // Finish the historical manifest oracle before any data read. Keep hashes,
   // never all canonical vectors, while Strong point reads return actual rows.
   await count();const ids=[...expected.keys()];
   for(let offset=0;offset<ids.length;offset+=32*4){
    wire.check();const batches=[];for(let cursor=offset;cursor<Math.min(ids.length,offset+32*4);cursor+=32)batches.push(ids.slice(cursor,cursor+32));
    const settled=await Promise.allSettled(batches.map(async batch=>{try{
     wire.check();const result=backupV2Success(await wire.rpc(()=>client.query({collection_name:r.resourceName,consistency_level:0,filter:'id in {ids}',exprValues:{ids:batch},limit:batch.length,output_fields:descriptor.schema.fields.map(v=>v.name),timeout:wire.remaining()})));
     if(!Array.isArray(result.data)||result.data.length!==batch.length)throw backupV2Failure('Milvus complete batch');
     const actual=new Map();for(const raw of result.data){const record=milvusRecord(raw,descriptor,r,true);if(actual.has(record.id)||!batch.includes(record.id)||expected.get(record.id)!==backupV2Digest(record))throw backupV2Failure('Milvus canonical bijection');actual.set(record.id,record);}return actual;
    }catch(error){throw wire.fail(getBackupV2FailureStage(error)?error:'source row coverage');}}));
    const rejected=settled.find(item=>item.status==='rejected');if(rejected)throw rejected.reason;wire.check();
    for(let index=0;index<batches.length;index++)for(const id of batches[index]){wire.check();yield settled[index].value.get(id);}
   }
   await count();
  }else{
   const expected=new Map();let descriptorBytes=0;
   for await(const item of expectedRows(r)){
    const record=esRecord(item.id,item.row,r);if(expected.has(record.id)||expected.size>=r.rowCount)throw backupV2Failure('expected complete set');
    const hash=backupV2Digest(record);expected.set(record.id,hash);descriptorBytes+=Buffer.byteLength(record.id)+Buffer.byteLength(hash)+16;if(descriptorBytes>BACKUP_V2_PROVIDER_LIMITS.descriptorBytes)throw backupV2Failure('expected descriptor capacity');
   }
   if(expected.size!==r.rowCount)throw backupV2Failure('expected complete count');
   const opened=unwrap(await wire.rpc(()=>client.openPointInTime({index:r.resourceName,keep_alive:'1m',allow_partial_search_results:false},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()})));if(!text(opened.id,16384)||opened._shards?.failed!==0)throw backupV2Failure('PIT open');pit=opened.id;let after;const ids=new Set();
   for(;;){const result=unwrap(await wire.rpc(()=>client.search({pit:{id:pit,keep_alive:'1m'},query:{match_all:{}},size:32,track_total_hits:true,sort:[{_shard_doc:'asc'}],...(after?{search_after:after}:{})},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()})));
    if(text(result.pit_id,16384))pit=result.pit_id;
    if(result.timed_out!==false||result._shards?.failed!==0||result.hits?.total?.relation!=='eq'||result.hits.total.value!==r.rowCount||!Array.isArray(result.hits.hits)||result.hits.hits.length>32)throw backupV2Failure('PIT complete scan');
    if(!result.hits.hits.length){if(seen!==r.rowCount)throw backupV2Failure('PIT complete count');break;}
    for(const hit of result.hits.hits){const record=esRecord(hit._id,hit._source,r);if(ids.has(record.id)||expected.get(record.id)!==backupV2Digest(record)||!Array.isArray(hit.sort)||hit.sort.length!==1||!Number.isSafeInteger(hit.sort[0])||hit.sort[0]<0)throw backupV2Failure('PIT canonical bijection');ids.add(record.id);seen++;wire.check();yield record;}
    const next=result.hits.hits.at(-1).sort;if(after&&next[0]<=after[0])throw backupV2Failure('PIT cursor');after=next;
   }
  }
  await describe(r);complete=true;
 }catch(error){throw wire.fail(getBackupV2FailureStage(error)?error:'source row coverage');}finally{
  if(pit){try{const value=unwrap(await wire.rpc(()=>client.closePointInTime({id:pit},{signal:AbortSignal.timeout(30000),maxRetries:0,requestTimeout:30000}),{cleanup:true}));if(value.succeeded!==true)throw backupV2Failure('PIT close');}catch{wire.fail('PIT close');if(complete)throw wire.fail('PIT close');}}
  if(!complete)wire.fail('incomplete resource stream');
 }}
 return {describe(resource){const promise=describe(resource);operations.add(promise);void promise.catch(()=>undefined);void promise.finally(()=>operations.delete(promise)).catch(()=>undefined);return promise;},read(resource){if(closed)throw backupV2Failure('closed reader');const iterator=readImpl(resource);iterators.add(iterator);return {async next(){const result=await iterator.next();if(result.done)iterators.delete(iterator);return result;},async return(){try{return await iterator.return();}finally{iterators.delete(iterator);}},[Symbol.asyncIterator](){return this;}};},
  admit(resources){const promise=(async()=>{try{if(closed)throw backupV2Failure('closed reader');const captured=copyBackupV2Data(resources,8*1024*1024);if(!Array.isArray(captured)||captured.length>4608)throw backupV2Failure('reader dependencies');for(const resource of captured){wire.check();await entry(resource);}}catch(error){throw wire.fail(getBackupV2FailureStage(error)?error:'source identity');}})();operations.add(promise);void promise.catch(()=>undefined);void promise.finally(()=>operations.delete(promise)).catch(()=>undefined);return promise;},
  close(){if(closePromise)return closePromise;closed=true;wire.stop();closePromise=(async()=>{await Promise.allSettled([...iterators].map(i=>i.return()));iterators.clear();await Promise.allSettled([...operations]);await wire.drain();
   await Promise.allSettled([...clients].map(client=>wire.rpc(()=>typeof client.closeConnection==='function'?client.closeConnection():client.close(),{cleanup:true})));await wire.finish();})();void closePromise.catch(()=>undefined);return closePromise;}};
}
