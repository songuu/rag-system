import {createHash} from 'node:crypto';
const milvusModule=await import('../../../src/lib/documents/milvus-publication-generation.ts');
const esModule=await import('../../../src/lib/elasticsearch/generation-index.ts');
const {buildPublicationCollectionSchema}={...milvusModule.default,...milvusModule};
const {buildGenerationLexicalMapping}={...esModule.default,...esModule};
const ok={status:{error_code:'Success'}};
export async function providerFixture(provider='milvus'){
 const resource={artifactId:'resource-000000',resourceKey:'sha256:'+'a'.repeat(64),layout:'document',provider,
  tenantId:'tenant',corpusId:'corpus',backendId:'12345678-1234-4234-8234-123456789abc',backendIdentity:provider==='milvus'?'fixture-milvus':'elasticsearch-cluster:fixture-cluster',
  resourceId:provider==='milvus'?'10001':'fixture-index-id',resourceName:provider==='milvus'?'rag_publication_fixture':'publication-fixture',rowCount:2,
  manifestDigest:'sha256:'+'b'.repeat(64),schemaDigest:null,bindingJson:null,dimension:2,
  documentProof:{documentId:'document',generation:'1',revision:'1',contentVersion:'version',providerManifestDigest:'sha256:'+'c'.repeat(64),dimension:2}};
 const dense=Array.from({length:2},(_,i)=>({id:'dense-native-'+i,tenant_id:'tenant',corpus_id:'corpus',document_id:'document',publication_generation:1,
  document_version:'version',trust_level:'external',chunk_index:i,content:'actual-content-'+i,embedding:[Math.fround(0.1),i?0:-0],payload_digest:'d'.repeat(64)}));
 const lexical=dense.map((row,i)=>({id:'es-native-'+i,row:{chunk_id:row.id,tenant_id:row.tenant_id,corpus_id:row.corpus_id,document_id:row.document_id,
  document_version:row.document_version,publication_generation:'1',trust_level:'external',content:row.content,metadata:{fixture:true}}}));
 const rows=provider==='milvus'?dense.map(row=>({id:row.id,row})):lexical;
 const state={resource,rows,events:[],requests:[],closed:0,mode:null};
 const createSchema=buildPublicationCollectionSchema(provider==='milvus'?resource.resourceName:'fixture_collection',2);
 const observed={name:resource.resourceName,description:'original-source-description',enable_dynamic_field:false,fields:createSchema.fields.map(field=>({
  name:field.name,data_type:({21:'VarChar',5:'Int64',101:'FloatVector'})[field.data_type],is_primary_key:field.is_primary_key??false,autoID:false,
  type_params:['max_length','dim'].filter(key=>field[key]!==undefined).map(key=>({key,value:String(field[key])}))}))};
 const client=provider==='milvus'?{
  async hasCollection(){return {...ok,value:true};},async listAliases(){return {...ok,aliases:[]};},
  async describeCollection(){state.events.push({type:'describe'});return {...ok,collection_name:resource.resourceName,collectionID:state.mode==='different-id'?'99999':resource.resourceId,schema:structuredClone(observed)};},
  async describeIndex(){return {...ok,index_descriptions:[{field_name:'embedding',index_name:'publication_vector_index',state:'Finished',params:[{key:'index_type',value:'FLAT'},{key:'metric_type',value:'COSINE'}]}]};},
  async getLoadState(){return {...ok,state:'LoadStateLoaded'};},
  async query(input){state.requests.push(input);if(state.mode==='provider-error')throw new Error('PRIVATE_PASSWORD');
   if(input.output_fields[0]==='count(*)'){state.events.push({type:'count'});return {...ok,data:[{'count(*)':state.mode==='wrong-count'?'3':'2'}]};}
   let data=structuredClone(dense);if(state.mode==='missing')data.pop();if(state.mode==='duplicate')data[1]=data[0];if(state.mode==='foreign')data[1].id='foreign';if(state.mode==='altered')data[1].content='changed';
   if(state.mode==='altered-vector')data[0].embedding[1]=0;if(state.mode==='non-f32')data[0].embedding[0]=0.1;
   return {...ok,data};
  },async closeConnection(){state.closed++;},
 }:{
  async info(){return {cluster_uuid:'fixture-cluster'};},
  indices:{async get(){return {[resource.resourceName]:{mappings:structuredClone(buildGenerationLexicalMapping().mappings),aliases:{},settings:{index:{uuid:resource.resourceId,blocks:{write:'true'},number_of_shards:'1',number_of_replicas:'0'}}}};}},
  async openPointInTime(){return {id:'pit',_shards:{failed:0}};},
  async search(input){const repeat=state.mode==='duplicate';return {pit_id:'pit',timed_out:false,_shards:{failed:0},hits:{total:{relation:'eq',value:state.mode==='wrong-count'?3:2},
   hits:input.search_after&&!repeat?[]:lexical.map((value,i)=>({_id:value.id,_source:structuredClone(value.row),sort:[i]}))}};},
  async closePointInTime(){state.events.push({type:'pit-close'});return {succeeded:true};},async close(){state.closed++;},
 };
 state.client=client;state.options={clientForResource:async()=>client,readExpectedRows:async function*(){for(const row of rows)yield structuredClone(row);}};
 return state;
}

/** Uses the production sealed schema and row encoders, without provider I/O. */
export async function corpusProviderFixture(provider='milvus'){
 const modules=await Promise.all([import('../../../src/lib/documents/corpus-provider-schema.ts'),import('../../../src/lib/documents/corpus-provider-adapters.ts'),
  import('../../../src/lib/documents/corpus-physical-row.ts'),import('../../../src/lib/documents/corpus-build-protocol.ts')]);
 const [schema,adapters,physical,protocol]=modules.map(m=>({...m.default,...m}));
 const hash=value=>'sha256:'+createHash('sha256').update(value).digest('hex'),uuid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
 const fixtures={corpusBackupFixtureHash:hash};
 const f=await providerFixture(provider),documentId='document',shardId=protocol.corpusBuildShardId(documentId);
 const binding={requestId:uuid(500),tenantId:'tenant',corpusId:'corpus',buildFence:'1',attemptId:uuid(1001),shardId,provider,operationId:uuid(provider==='milvus'?10002:10003),
  physicalGeneration:uuid(11),planDigest:hash('plan'),snapshotDigest:hash('snapshot'),indexFingerprint:hash('index'),reservedName:'rag_corpus_'+uuid(11).replaceAll('-',''),
  backendId:uuid(provider==='milvus'?9001:9002),backendIdentity:provider==='milvus'?'milvus-cluster:fixture':'elasticsearch-cluster:fixture',resourceId:provider==='milvus'?'100001':'ES_00001'};
 binding.ownerMarker=protocol.corpusBuildFrameHash(['corpus-provider-owner/v1',binding.tenantId,binding.corpusId,binding.requestId,binding.buildFence,binding.attemptId,
  binding.provider,binding.operationId,binding.physicalGeneration,binding.planDigest,binding.backendId,binding.backendIdentity]);
 const pair={...binding,resourceName:binding.reservedName,bindingJson:JSON.stringify(binding)};
 Object.assign(f.resource,{layout:'corpus',backendId:pair.backendId,backendIdentity:pair.backendIdentity,resourceId:pair.resourceId,resourceName:pair.resourceName,
  dimension:768,rowCount:1,bindingJson:pair.bindingJson,documentProof:null});
 const vector=Array.from({length:768},(_,i)=>i===0?-0:Math.fround(0.1)),bytes=Buffer.alloc(3072);vector.forEach((value,i)=>bytes.writeFloatLE(value,i*4));
 const body={profile:'corpus-physical-row/v1',tenantId:'tenant',corpusId:'corpus',shardId,physicalGeneration:pair.physicalGeneration,
  indexFingerprint:binding.indexFingerprint,embeddingRevision:fixtures.corpusBackupFixtureHash('embedding'),embeddingDimension:768,
  documentId,documentGeneration:'1',contentVersion:fixtures.corpusBackupFixtureHash('version'),chunkIndex:0,
  logicalChunkId:(await import('../../../src/lib/documents/milvus-publication-generation.ts').then(m=>({...m.default,...m}))).createPublicationChunk(
   {tenantId:'tenant',corpusId:'corpus',enforceIsolation:true,allowedTrustLevels:['external']},{documentId,generation:1,documentVersion:fixtures.corpusBackupFixtureHash('version'),trustLevel:'external',chunkIndex:0,content:'shared actual content',embedding:vector},768).id,
  sourceManifestDigest:fixtures.corpusBackupFixtureHash('manifest'),sourceDescriptorDigest:fixtures.corpusBackupFixtureHash('descriptor'),canonicalMetadataDigest:fixtures.corpusBackupFixtureHash('metadata'),
  trustLevel:'external',content:'shared actual content',embeddingBase64:bytes.toString('base64'),source:null,page:null,startOffset:null,endOffset:null,
  filterMetadata:{filename:'source.txt',file_type:'txt',uploaded_at:'2026-11-20T00:00:00.000Z',page_number:null,custom:{}}};
 const row=physical.parseCorpusPhysicalRow({...body,rowDigest:physical.computeCorpusPhysicalRowDigest(body)});
 f.physical=row;f.rows=[{id:row.logicalChunkId,row:provider==='milvus'?adapters.corpusPhysicalRowToMilvus(row):adapters.corpusPhysicalRowToElasticsearch(row)}];
 const collection=provider==='milvus'?schema.buildCorpusMilvusCollectionSchema(binding):null;
 const observed=provider==='milvus'?{name:f.resource.resourceName,description:collection.description,enable_dynamic_field:false,fields:collection.fields.map(field=>({
  name:field.name,data_type:({21:'VarChar',5:'Int64',101:'FloatVector',23:'JSON'})[field.data_type],is_primary_key:field.is_primary_key??false,autoID:false,nullable:field.nullable??false,
  type_params:['max_length','dim'].filter(key=>field[key]!==undefined).map(key=>({key,value:String(field[key])}))}))}:null;
 f.client=provider==='milvus'?{
  async hasCollection(){return {...ok,value:true};},async listAliases(){return {...ok,aliases:[]};},
  async describeCollection(){return {...ok,collection_name:f.resource.resourceName,collectionID:f.resource.resourceId,schema:structuredClone(observed)};},
  async describeIndex(){return {...ok,index_descriptions:[{field_name:'embedding',index_name:'corpus_embedding_v1',state:'Finished',params:[{key:'index_type',value:'HNSW'},{key:'metric_type',value:'COSINE'},{key:'params',value:'{"M":16,"efConstruction":128}'}]}]};},
  async getLoadState(){return {...ok,state:'LoadStateLoaded'};},
  async query(input){f.requests.push(input);return input.output_fields[0]==='count(*)'?{...ok,data:[{'count(*)':'1'}]}:{...ok,data:f.rows.map(value=>structuredClone(value.row))};},
  async closeConnection(){f.closed++;},
 }:{
  async info(){return {cluster_uuid:'fixture'};},indices:{async get(){return {[f.resource.resourceName]:{mappings:schema.buildCorpusElasticsearchMapping(binding),aliases:{},settings:{index:{uuid:f.resource.resourceId,blocks:{write:'true'},number_of_shards:'1',number_of_replicas:'0'}}}};}},
  async openPointInTime(){return {id:'pit',_shards:{failed:0}};},
  async search(input){return {pit_id:'pit',timed_out:false,_shards:{failed:0},hits:{total:{relation:'eq',value:1},hits:input.search_after?[]:f.rows.map(value=>({_id:value.id,_source:structuredClone(value.row),sort:[0]}))}};},
  async closePointInTime(){f.events.push({type:'pit-close'});return {succeeded:true};},async close(){f.closed++;},
 };
 f.resource.schemaDigest=(provider==='milvus'?await schema.inspectCorpusMilvusSealIdentity(f.client,binding):await schema.inspectCorpusElasticsearchSealIdentity(f.client,binding,new AbortController().signal)).schemaDigest;
 f.options={clientForResource:async()=>f.client,readExpectedRows:async function*(){for(const value of f.rows)yield structuredClone(value);}};return f;
}
