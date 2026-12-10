import {randomBytes} from 'node:crypto';
import {fixtureContent,fixtureVector} from '../index-layout-bench.mjs';
const unwrap=value=>value?.body??value;
const load=async specifier=>{const loadedModule=await import(specifier);return loadedModule.default??loadedModule;};
function success(result){if((result?.status??result)?.error_code!=='Success')throw new Error('Local Milvus benchmark operation failed.');return result;}
const integer=value=>Number.isSafeInteger(Number(value))&&Number(value)>=0?Number(value):NaN;
const normalize=(r,score=1)=>({documentId:r.document_id,documentVersion:r.document_version,chunkIndex:integer(r.chunk_index??r.metadata?.chunkIndex),generation:String(r.publication_generation),tenantId:r.tenant_id,corpusId:r.corpus_id,trustLevel:r.trust_level,score});

/** Experimental local storage ports; observations never authorize a production publication. */
export async function createLocalBenchmarkPorts(options,injected={}){
 const [{MilvusClient,ConsistencyLevelEnum},{Client},{buildPublicationCollectionSchema,createPublicationChunk},{buildGenerationLexicalMapping}]=await Promise.all([load('@zilliz/milvus2-sdk-node'),load('@elastic/elasticsearch'),load('../../src/lib/documents/milvus-publication-generation.ts'),load('../../src/lib/elasticsearch/generation-index.ts')]);
 const milvus=injected.milvus??new MilvusClient({address:options.milvus,ssl:false,timeout:60000,channelOptions:{'grpc.enable_retries':0}}),es=injected.es??new Client({node:options.elasticsearch,maxRetries:0,requestTimeout:60000});
 // The SDK starts a connection promise in its constructor; observe it before report IO, then propagate its failure during admission.
 const connectionReady=milvus.connectPromise;void connectionReady?.catch(()=>{});
 const owner='t08a-owner:'+options.namespace+':'+randomBytes(16).toString('hex'),ledger=new Map();
 function checked(r){if(!/^codex_t08a_[a-f0-9]{16}_s[0-7]_g[1-9][0-9]*$/.test(r.collectionName)||!/^codex-layout-t08a-[a-f0-9]{16}-s[0-7]-g[1-9][0-9]*$/.test(r.indexName))throw new Error('Resource is outside the isolated benchmark prefix.');}
 async function call(r,operation,mutation=false,signal){
  signal?.throwIfAborted();
  let timer,onAbort,dispatched=false;
  const markUncertain=()=>{if(dispatched&&mutation&&r&&ledger.has(r.collectionName))ledger.get(r.collectionName).uncertain=true;};
  const stopped=new Promise((_,reject)=>{
   // The outer run can start cleanup as soon as abort fires: retain in this callback, before promise continuations.
   const stop=message=>{markUncertain();reject(new Error(message));};
   timer=setTimeout(()=>stop('Benchmark RPC deadline exceeded.'),injected.rpcTimeoutMs??60000);
   onAbort=()=>stop('Benchmark cancelled.');signal?.addEventListener('abort',onAbort,{once:true});
  });
  const invoked=Promise.resolve().then(()=>{signal?.throwIfAborted();dispatched=true;return operation();});
  try{return await Promise.race([invoked,stopped]);}
  catch(error){markUncertain();throw error;}
  finally{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
 }
 const describe=async(r,signal)=>{const result=success(await call(r,()=>milvus.describeCollection({collection_name:r.collectionName}),false,signal));if(result.collection_name!==r.collectionName||result.schema?.description!==owner||!/^\d+$/.test(result.collectionID))throw new Error('Milvus owner/physical identity is unverified.');return result;};
 const getIndex=async(r,signal)=>{const result=unwrap(await call(r,()=>es.indices.get({index:r.indexName}),false,signal))?.[r.indexName];if(result?.mappings?._meta?.t08aOwner!==owner||typeof result?.settings?.index?.uuid!=='string')throw new Error('Elasticsearch owner/physical identity is unverified.');return result;};
 async function cleanup(entry){
  const r=entry.resource;checked(r);const result={collectionName:r.collectionName,indexName:r.indexName,removed:false};
  if(entry.removed)return {...result,removed:true};if(entry.uncertain)return {...result,reason:'uncertain-rpc-retained'};
  if(entry.indexCreated){const observed=await getIndex(r);if(observed.settings.index.uuid!==entry.indexUuid)throw new Error('Elasticsearch cleanup identity changed.');const deleted=unwrap(await call(r,()=>es.indices.delete({index:r.indexName}),true));if(deleted?.acknowledged!==true){entry.uncertain=true;throw new Error('Elasticsearch deletion acknowledgement is unknown.');}entry.indexCreated=false;}
  if(entry.collectionCreated){const observed=await describe(r);if(observed.collectionID!==entry.collectionId)throw new Error('Milvus cleanup identity changed.');success(await call(r,()=>milvus.dropCollection({collection_name:r.collectionName}),true));entry.collectionCreated=false;}
  entry.removed=true;return {...result,removed:true};
 }
 return {
  async assertAbsent(resources,signal){if(connectionReady)await call(undefined,()=>connectionReady,false,signal);for(const r of resources){checked(r);const exists=success(await call(r,()=>milvus.hasCollection({collection_name:r.collectionName}),false,signal));if(exists.value!==false||unwrap(await call(r,()=>es.indices.exists({index:r.indexName}),false,signal)))throw new Error('Benchmark namespace exists; overwrite is forbidden.');}},
  async create(r,{plan,signal}){
   checked(r);if(ledger.has(r.collectionName))throw new Error('Benchmark resource already attempted.');const entry={resource:r,uncertain:false,collectionCreated:false,indexCreated:false,removed:false};ledger.set(r.collectionName,entry);
   success(await call(r,()=>milvus.createCollection({...buildPublicationCollectionSchema(r.collectionName,plan.embedding.dimension),description:owner}),true,signal));entry.collectionCreated=true;entry.collectionId=(await describe(r,signal)).collectionID;
   const mapping=buildGenerationLexicalMapping('cjk');const created=unwrap(await call(r,()=>es.indices.create({index:r.indexName,...mapping,mappings:{...mapping.mappings,_meta:{t08aOwner:owner,planDigest:plan.planDigest,productionCapable:false}}}),true,signal));if(created.acknowledged!==true){entry.uncertain=true;throw new Error('Elasticsearch creation acknowledgement is unknown.');}entry.indexCreated=true;entry.indexUuid=(await getIndex(r,signal)).settings.index.uuid;return entry;
  },
  async insert(r,batch,{plan,scope,signal}){
   if(!ledger.get(r.collectionName)?.collectionCreated||!batch.length||batch.length>128)throw new Error('Invalid owned benchmark batch.');
   const rows=batch.map(c=>createPublicationChunk({...scope,enforceIsolation:true,allowedTrustLevels:['external']},{documentId:c.document.documentId,documentVersion:c.document.documentVersion,generation:Number(r.generation),trustLevel:'external',chunkIndex:c.chunkIndex,content:c.content,embedding:c.embedding},plan.embedding.dimension));
   const inserted=success(await call(r,()=>milvus.insert({collection_name:r.collectionName,data:rows}),true,signal));if(integer(inserted.insert_cnt)!==rows.length)throw new Error('Milvus insert count differs.');
   const operations=rows.flatMap(row=>[{create:{_index:r.indexName,_id:row.id}},{chunk_id:row.id,tenant_id:row.tenant_id,corpus_id:row.corpus_id,document_id:row.document_id,document_version:row.document_version,publication_generation:String(row.publication_generation),trust_level:row.trust_level,content:row.content,metadata:{chunkIndex:row.chunk_index,payloadDigest:row.payload_digest}}]);
   const result=unwrap(await call(r,()=>es.bulk({operations,refresh:false}),true,signal));if(result.errors!==false||result.items?.length!==rows.length||result.items.some(item=>item.create?.status!==201))throw new Error('Elasticsearch immutable create failed.');
  },
  async sealVerify(r,{plan,scope,signal}){
   const timed=async work=>{const before=performance.now();await work();return performance.now()-before;};
   const flushMs=await timed(async()=>success(await call(r,()=>milvus.flushSync({collection_names:[r.collectionName]}),true,signal)));
   const indexMs=await timed(async()=>success(await call(r,()=>milvus.createIndex({collection_name:r.collectionName,field_name:'embedding',index_name:'t08a_vector_index',index_type:'HNSW',metric_type:'COSINE',params:{M:16,efConstruction:100}}),true,signal)));
   const loadMs=await timed(async()=>success(await call(r,()=>milvus.loadCollectionSync({collection_name:r.collectionName}),true,signal)));
   const refreshMs=await timed(async()=>{const refreshed=unwrap(await call(r,()=>es.indices.refresh({index:r.indexName}),true,signal));if(refreshed._shards?.failed)throw new Error('Elasticsearch refresh failed.');const blocked=unwrap(await call(r,()=>es.indices.putSettings({index:r.indexName,settings:{'index.blocks.write':true}}),true,signal));if(blocked.acknowledged!==true)throw new Error('Elasticsearch write block is unacknowledged.');});
   const before=performance.now(),entry=ledger.get(r.collectionName);if((await describe(r,signal)).collectionID!==entry.collectionId||(await getIndex(r,signal)).settings.index.uuid!==entry.indexUuid)throw new Error('Benchmark physical identity changed.');
   const dense=success(await call(r,()=>milvus.query({collection_name:r.collectionName,consistency_level:ConsistencyLevelEnum.Strong,filter:'',output_fields:['count(*)']}),false,signal)),lexical=unwrap(await call(r,()=>es.count({index:r.indexName}),false,signal));
   if(integer(dense.data?.[0]?.['count(*)'])!==r.chunkCount||lexical.count!==r.chunkCount||lexical._shards?.failed)throw new Error('Benchmark count verification failed.');
   const docs=new Map(plan.documents.map(d=>[d.documentId,d])),samples=[r.documentIds[0],r.documentIds.at(-1)].map((id,i)=>({document:docs.get(id),chunkIndex:i?docs.get(id).chunkCount-1:0}));
   for(const sample of samples){const document=sample.document,row=createPublicationChunk({...scope,enforceIsolation:true,allowedTrustLevels:['external']},{documentId:document.documentId,documentVersion:document.documentVersion,generation:Number(r.generation),trustLevel:'external',chunkIndex:sample.chunkIndex,content:fixtureContent(document,sample.chunkIndex),embedding:fixtureVector(document.documentId,sample.chunkIndex,plan.embedding.dimension)},plan.embedding.dimension);
    const actual=success(await call(r,()=>milvus.query({collection_name:r.collectionName,consistency_level:ConsistencyLevelEnum.Strong,filter:'id == {sampleId}',exprValues:{sampleId:row.id},limit:1,output_fields:['id','payload_digest','content','document_version','publication_generation']}),false,signal)),text=unwrap(await call(r,()=>es.get({index:r.indexName,id:row.id}),false,signal));
    if(actual.data?.length!==1||actual.data[0].payload_digest!==row.payload_digest||actual.data[0].content!==row.content||text._source?.chunk_id!==row.id||text._source?.metadata?.payloadDigest!==row.payload_digest||text._source?.content!==row.content)throw new Error('Benchmark sample payload differs.');
   }
   return {count:r.chunkCount,verifiedSamples:samples.length,flushMs,indexMs,loadMs,refreshMs,verifyMs:performance.now()-before,milvusExclusiveWriteSeal:false,elasticsearchWriteBlocked:true};
  },
  async searchResource(r,filter,query){
   const response=success(await call(r,()=>milvus.search({collection_name:r.collectionName,data:[query.vector],anns_field:'embedding',limit:10,consistency_level:ConsistencyLevelEnum.Strong,output_fields:['document_id','document_version','publication_generation','tenant_id','corpus_id','trust_level','chunk_index'],params:{ef:64},...filter.milvus}),false,query.signal));
   const hits=response.results?.length===1&&Array.isArray(response.results[0])?response.results[0]:response.results;if(!Array.isArray(hits)||hits.length>10)throw new Error('Milvus candidate budget exceeded.');return {dense:hits.map(h=>normalize(h,Number(h.score))),lexical:[]};
  },
  async searchLexical(filters,query){
   const branches=filters.map(f=>({bool:{filter:[{term:{_index:f.indexName}},f.elasticsearchQuery]}}));
   const response=unwrap(await call(undefined,()=>es.search({index:filters.map(f=>f.indexName),search_type:'dfs_query_then_fetch',size:10,track_total_hits:false,_source:['document_id','document_version','publication_generation','tenant_id','corpus_id','trust_level','metadata'],query:{bool:{filter:[{bool:{should:branches,minimum_should_match:1}}],must:[{match:{content:query.text}}]}}}),false,query.signal));
   if(response.timed_out||response._shards?.failed||!Array.isArray(response.hits?.hits)||response.hits.hits.length>10)throw new Error('Elasticsearch benchmark query failed.');return response.hits.hits.map(hit=>normalize(hit._source,Number(hit._score)));
  },
  cleanup,
  async cleanupPending(){const outcomes=[];for(const e of ledger.values())if(!e.removed){try{outcomes.push(await cleanup(e));}catch{outcomes.push({collectionName:e.resource.collectionName,indexName:e.resource.indexName,removed:false,reason:'ownership-check-or-cleanup-failed'});}}return outcomes;},
  diagnostics(){return {ownershipMarker:owner,resources:[...ledger.values()].map(e=>({collectionName:e.resource.collectionName,indexName:e.resource.indexName,collectionId:e.collectionId,indexUuid:e.indexUuid,uncertain:e.uncertain,removed:e.removed}))};},
  async close(){const outcomes=await Promise.allSettled([Promise.resolve().then(()=>milvus.closeConnection()),Promise.resolve().then(()=>es.close())]);const failed=outcomes.find(result=>result.status==='rejected');if(failed)throw new Error('Benchmark clients did not close.',{cause:failed.reason});},
 };
}
