import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import path from 'node:path';
import {MilvusClient,DataType} from '@zilliz/milvus2-sdk-node';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const a=await import('./corpus-provider-adapters.ts');
const core=await import('./corpus-provider-dispatch.ts');
const {createCorpusPhysicalRow,computeCorpusPhysicalRowDigest}=await import('./corpus-physical-row.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {createPublicationChunk}=await import('./milvus-publication-generation.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
const {dispatchFixture}=await import('./test-fixtures/corpus-provider-dispatch-client-fixture.mjs');
const {runCorpusProviderDispatch}=await import('./corpus-provider-dispatch-runtime.ts');
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
function fixture(provider='milvus',resourceId=null,options={}){
 const member=f.members()[0],plan=f.plan(),shard=plan.shards[member.shardId],bytes=Buffer.alloc(3072),vector=options.vector??[0.25,...Array(767).fill(0)];
 vector.forEach((value,index)=>bytes.writeFloatLE(value,index*4));
 const content=options.content??'商业检索 evidence',metadataJson=canonicalJson({private_note:'DO_NOT_INDEX'});
 const descriptorJson=canonicalJson({chunkIndex:0,trustLevel:'external',source:'a.pdf',page:2,contentDigest:sha(content),embeddingDigest:sha(bytes),metadataDigest:sha(metadataJson)});
 const logicalChunkId=createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['external']},
  {documentId:member.documentId,generation:1,documentVersion:member.contentVersion,trustLevel:'external',chunkIndex:0,content,embedding:vector},768).id;
 const row=createCorpusPhysicalRow({plan,embedding:f.knowledge().config.embedding,shardId:member.shardId,row:{member,
  source:{originalName:'a.pdf',sourceKind:'pdf',documentMetadata:{weight:1.25,department:'research'}},sourceCreatedAt:'2026-11-11T00:00:00Z',
  payload:{chunkIndex:0,content,embeddingBase64:bytes.toString('base64'),metadataJson,descriptorJson},sourceDescriptorDigest:sha(descriptorJson),logicalChunkId}});
 const binding={requestId:plan.requestId,tenantId:plan.tenantId,corpusId:plan.corpusId,buildFence:plan.buildFence,attemptId:plan.attemptId,shardId:member.shardId,
  provider,operationId:shard[provider].operationId,physicalGeneration:shard.physicalGeneration,planDigest:plan.planDigest,snapshotDigest:plan.snapshotDigest,indexFingerprint:plan.indexFingerprint,
  reservedName:shard[provider].reservedName,backendId:f.id(91),backendIdentity:provider==='elasticsearch'?'elasticsearch-cluster:cluster-fixture':'test-only-milvus:fixture',resourceId};
 binding.ownerMarker=core.corpusProviderOwnerMarker(binding);
 return {binding,row};
}
function fakeMilvus(binding){
 let reads=0,mutations=0;
 const schema=a.buildCorpusMilvusCollectionSchema(binding);
 const client={config:{maxRetries:0},isGlobal:false,channelOptions:{'grpc.enable_retries':0},channelPool:{},
  async hasCollection(){reads++;return {status:{error_code:'Success'},value:true};},
  async describeCollection(){reads++;return {status:{error_code:'Success'},collection_name:binding.reservedName,collectionID:binding.resourceId??'123',
   schema:{name:binding.reservedName,description:schema.description,enable_dynamic_field:false,fields:schema.fields.map(field=>({...field,dataType:field.data_type}))}};},
  async listAliases(){reads++;return {status:{error_code:'Success'},aliases:[]};},
  async createCollection(){mutations++;},async createIndex(){mutations++;},async insert(){throw new Error('Unsafe public insert must not run');},
  async _insert(){mutations++;},async flushSync(){mutations++;},async loadCollectionSync(){mutations++;}};
 return {client,get reads(){return reads;},get mutations(){return mutations;}};
}
function fakeEs(binding){
 let mutations=0;
 const transport={[Symbol('max retries')]:0};
 const client={transport,async info(){return {cluster_uuid:'cluster-fixture'};},indices:{
  async get(){return {[binding.reservedName]:{settings:{index:{uuid:binding.resourceId??'index_fixture',blocks:{write:'false'}}},aliases:{},mappings:a.buildCorpusElasticsearchMapping(binding)}};},
  async create(){mutations++;},async refresh(){mutations++;},async addBlock(){mutations++;}},
  async bulk(){mutations++;}};
 return {client,get mutations(){return mutations;}};
}
test('shared schemas preserve independent generation, complete physical row, and numeric custom semantics',()=>{
 const {binding,row}=fixture(),schema=a.buildCorpusMilvusCollectionSchema(binding);
 assert.equal(schema.collection_name,binding.reservedName);assert.equal(schema.enable_dynamic_field,false);
 assert.ok(schema.fields.some(field=>field.name==='document_generation'&&field.max_length===19));
 assert.ok(schema.fields.some(field=>field.name==='physical_generation'&&field.max_length===36));
 const wire=a.corpusPhysicalRowToMilvus(row);
 assert.equal(wire.document_generation,'1');assert.equal(wire.physical_generation,binding.physicalGeneration);assert.equal(wire.embedding.length,768);
 assert.deepEqual(a.corpusPhysicalRowFromMilvus(wire),row);
 assert.doesNotMatch(JSON.stringify(wire),/DO_NOT_INDEX|private_note/);
 const es=fixture('elasticsearch').binding,mapping=a.buildCorpusElasticsearchMapping(es);
 assert.equal(mapping.dynamic,'strict');assert.equal(mapping.date_detection,false);
 const templates=mapping.dynamic_templates.flatMap(value=>Object.values(value));
 assert.ok(templates.some(value=>value.match_mapping_type==='long'&&value.mapping.type==='double'));
 assert.ok(templates.some(value=>value.match_mapping_type==='double'&&value.mapping.type==='double'));
 assert.equal(mapping.properties.embedding_base64.type,'binary');
 assert.deepEqual(a.corpusPhysicalRowFromElasticsearch(a.corpusPhysicalRowToElasticsearch(row)),row);
});
test('roles target one exact resource and never widen legacy patterns',()=>{
 const {binding}=fixture('elasticsearch'),role=a.buildCorpusElasticsearchWriterRole(binding);
 assert.deepEqual(role.indices[0].names,[binding.reservedName]);assert.deepEqual(role.cluster,['monitor']);
 assert.equal(role.indices[0].allow_restricted_indices,false);
 assert.doesNotMatch(JSON.stringify(role),/rag-publication-\*|rag_corpus_\*/);
});
test('ports stay disabled without explicit private admission and forbid implicit retries',()=>{
 const {binding}=fixture(),fake=fakeMilvus(binding);
 assert.throws(()=>a.createCorpusMilvusProviderPort({client:fake.client,backend:binding,assertBackendBinding:async()=>{}}));
 const opts={enabled:true,client:fake.client,backend:binding,assertBackendBinding:async()=>{}};
 fake.client.config.maxRetries=1;assert.throws(()=>a.createCorpusMilvusProviderPort(opts));
 const es=fixture('elasticsearch').binding,esFake=fakeEs(es);esFake.client.transport[Object.getOwnPropertySymbols(esFake.client.transport)[0]]=3;
 assert.throws(()=>a.createCorpusElasticsearchProviderPort({enabled:true,client:esFake.client,backend:es,assertBackendBinding:async()=>{}}));
});
test('wire measurement uses real ES NDJSON and a conservative Milvus binary bound',()=>{
 for(const provider of ['milvus','elasticsearch']){
  const {binding,row}=fixture(provider,provider==='milvus'?'123':'index_fixture'),fake=provider==='milvus'?fakeMilvus(binding):fakeEs(binding);
  const port=(provider==='milvus'?a.createCorpusMilvusProviderPort:a.createCorpusElasticsearchProviderPort)({enabled:true,client:fake.client,backend:binding,assertBackendBinding:async()=>{}});
  const draft={binding,sequence:3,kind:'insert',rows:[row]},bytes=port.measure(draft);
  assert.ok(bytes>3072&&bytes<1048576);
  if(provider==='elasticsearch')assert.equal(bytes,Buffer.byteLength(a.encodeCorpusElasticsearchBulk(draft)));
  assert.throws(()=>port.measure({...draft,rows:Array(65).fill(row)}));
  assert.throws(()=>port.measure({...draft,binding:{...binding,reservedName:'existing'}}));
 }
});
test('checked encoding preserves recorded wire bytes across dense F32 and escaped payloads',()=>{
 const dense=Array.from({length:768},(_,i)=>Math.fround([0.1,-0.2,1e-8,Math.PI,1/3,-1.23456789,-0][i%7]));
 const variants=[{}, {vector:dense}, {vector:dense,content:'中"\\\u0001'.repeat(4000)}],counts=[1,32,64];
 // Captured from the original encoder before consolidating its private builders.
 // Oversized batches are still measured exactly; dispatch must split them.
 const bytes={milvus:[[75648,386330,707034],[87397,762298,1458970],[139376,2425626,4785626]],
  elasticsearch:[[5564,178048,356096],[5564,178048,356096],[57543,1841376,3682752]]};
 const bodyDigests=[
  ['7138879c73e1b6505b8011108b6aa39e1bca1fbc9a894ac85a3e7c3be7c678f4','490ddaf94ff739868f31d38e73523482938c1d948e610182c7ff63aac4b41034','6a279a63c73a62b75ec2aa553657dddbb0ab04195a55ec7311e8f84ce0c3ee3f'],
  ['ad096aa2256e63ac78d3c932ebf715501bd389fabaa33d0c152f1d00077a7b06','a766d2dd8f98895650a144941aaf45dbc0ba6509ec23d511d82e8dc8a661272f','2d39a60471854faeb712b01dc35320437d320d4000d450cd575cf427356bfb6d'],
  ['95c89cd2c2b500e8e8a4df78ff179951c669d736dcc8e977b3f56720decfc8f6','a3404aee89fc4d1ac3c608c0afcb3ddb8a69c9eb2e81bad779fd2131639cba4e','9567f5c20597264a87feeecaa2a2fc09f76c24979dca827019de8b961bc7b65c'],
 ];
 for(const provider of ['milvus','elasticsearch'])for(const [variant,options] of variants.entries()){
  const {binding,row}=fixture(provider,provider==='milvus'?'123':'index_fixture',options),fake=provider==='milvus'?fakeMilvus(binding):fakeEs(binding);
  const port=(provider==='milvus'?a.createCorpusMilvusProviderPort:a.createCorpusElasticsearchProviderPort)({enabled:true,client:fake.client,backend:binding,assertBackendBinding:async()=>{assert.fail('measurement must not contact a backend');}});
  for(const [index,count] of counts.entries()){
   const draft={binding,sequence:3,kind:'insert',rows:Array(count).fill(row)};
   assert.equal(port.measure(draft),bytes[provider][variant][index]);
   if(provider==='elasticsearch')assert.equal(sha(a.encodeCorpusElasticsearchBulk(draft)),'sha256:'+bodyDigests[variant][index]);
  }
  assert.equal(fake.mutations,0);
 }
 for(const provider of ['milvus','elasticsearch']){
  const {binding}=fixture(provider),fake=provider==='milvus'?fakeMilvus(binding):fakeEs(binding);
  const port=(provider==='milvus'?a.createCorpusMilvusProviderPort:a.createCorpusElasticsearchProviderPort)({enabled:true,client:fake.client,backend:binding,assertBackendBinding:async()=>{assert.fail('measurement must not contact a backend');}});
  const controls=provider==='milvus'?{create:67435,index:65759,flush:65620,load:65617}:{create:2217,refresh:55,write_block:149};
  for(const [kind,expected] of Object.entries(controls))assert.equal(port.measure({binding,sequence:1,kind,rows:[]}),expected);
 }
});
test('public bulk encoding still rejects malformed rows and crossed bindings before encoding',()=>{
 const {binding,row}=fixture('elasticsearch','index_fixture'),draft={binding,sequence:3,kind:'insert',rows:[row]};let accessorReads=0;
 const accessor={...row};Object.defineProperty(accessor,'content',{enumerable:true,get(){accessorReads++;return row.content;}});
 const {rowDigest:ignored,...body}=row;void ignored;const crossed={...body,tenantId:'other-tenant'};
 for(const altered of [{...draft,rows:[]},{...draft,rows:Array(65).fill(row)},
  {...draft,kind:'create',rows:[]},{...draft,binding:fixture('milvus','123').binding},
  {...draft,rows:[{...row,content:'changed'}]},{...draft,rows:[{...crossed,rowDigest:computeCorpusPhysicalRowDigest(crossed)}]},
  {...draft,rows:[accessor]},{...draft,rows:[new Proxy(row,{})]}])assert.throws(()=>a.encodeCorpusElasticsearchBulk(altered));
 assert.equal(accessorReads,0);
});
test('self-consistent incorrect wire measurements fail before backend admission',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const {binding}=fixture(provider),fake=provider==='milvus'?fakeMilvus(binding):fakeEs(binding);let admissions=0;
  const port=(provider==='milvus'?a.createCorpusMilvusProviderPort:a.createCorpusElasticsearchProviderPort)({enabled:true,client:fake.client,backend:binding,assertBackendBinding:async()=>{admissions++;}});
  const draft={binding,sequence:1,kind:'create',rows:[]},command=core.createCorpusProviderCommand(draft,port.measure(draft)-1);
  await assert.rejects(port.execute({},command,new AbortController().signal));
  assert.equal(admissions,0);assert.equal(fake.mutations,0);
  if(provider==='milvus')assert.equal(fake.reads,0);
 }
});
test('read-only observation checks marker, IDs, aliases, cluster and private admission',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const {binding}=fixture(provider,provider==='milvus'?'123':'index_fixture'),fake=provider==='milvus'?fakeMilvus(binding):fakeEs(binding),admissions=[];
  const port=(provider==='milvus'?a.createCorpusMilvusProviderPort:a.createCorpusElasticsearchProviderPort)({enabled:true,client:fake.client,backend:binding,
   assertBackendBinding:async input=>{admissions.push(input);}});
  const result=await port.observe(binding,new AbortController().signal);
  assert.equal(result.observation,'matching');assert.equal(result.resourceId,binding.resourceId);assert.match(result.observationDigest,/^sha256:/);
  assert.equal(fake.mutations,0);assert.ok(admissions.length>=2);assert.equal(admissions[0].operationId,binding.operationId);
  if(provider==='milvus')fake.client.listAliases=async()=>({status:{error_code:'Success'},aliases:['foreign']});
  else fake.client.indices.get=async()=>({[binding.reservedName]:{settings:{index:{uuid:'replacement'}},aliases:{foreign:{}},mappings:a.buildCorpusElasticsearchMapping(binding)}});
  assert.equal((await port.observe(binding,new AbortController().signal)).observation,'mismatch');assert.equal(fake.mutations,0);
 }
 const {binding}=fixture('elasticsearch'),fake=fakeEs(binding);
 fake.client.info=async()=>({cluster_uuid:'other-backend'});
 const port=a.createCorpusElasticsearchProviderPort({enabled:true,client:fake.client,backend:binding,assertBackendBinding:async()=>{}});
 await assert.rejects(port.observe(binding,new AbortController().signal));assert.equal(fake.mutations,0);
});

test('trusted readback identity requires a finished vector index without changing writer admission',async()=>{
 const {binding}=fixture('milvus','123'),fake=fakeMilvus(binding);
 const index={field_name:'embedding',index_name:'corpus_embedding_v1',state:'Finished',
  params:[{key:'index_type',value:'HNSW'},{key:'metric_type',value:'COSINE'},{key:'params',value:'{"M":16,"efConstruction":128}'}]};
 fake.client.describeIndex=async()=>({status:{error_code:'Success'},index_descriptions:[index]});
 await a.inspectCorpusMilvusSealIdentity(fake.client,binding);
 for(const state of ['InProgress','Failed',undefined]){index.state=state;await assert.rejects(a.inspectCorpusMilvusSealIdentity(fake.client,binding));}
 assert.equal(fake.mutations,0);
});
test('forged data-only permits and mutated command digests never reach a mutation',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const {binding}=fixture(provider),fake=provider==='milvus'?fakeMilvus(binding):fakeEs(binding);
  if(provider==='milvus')fake.client.hasCollection=async()=>({status:{error_code:'Success'},value:false});
  else fake.client.indices.get=async()=>{throw Object.assign(new Error('missing'),{statusCode:404});};
  const port=(provider==='milvus'?a.createCorpusMilvusProviderPort:a.createCorpusElasticsearchProviderPort)({enabled:true,client:fake.client,backend:binding,assertBackendBinding:async()=>{}});
  const draft={binding,sequence:1,kind:'create',rows:[]},command=core.createCorpusProviderCommand(draft,port.measure(draft));
  await assert.rejects(port.execute({kind:'corpus-provider-permit/v1'},command,new AbortController().signal));
  assert.equal(fake.mutations,0);
  await assert.rejects(port.execute({kind:'corpus-provider-permit/v1'},{...command,commandDigest:sha('tampered')},new AbortController().signal));
  assert.equal(fake.mutations,0);
 }
});
function executableSdk(provider,binding,{partial=false}={}){
 const mutations=[];let exists=false,blocked=false,mapping;
 const ok={status:{error_code:'Success'}};
 if(provider==='milvus'){
  const schema=a.buildCorpusMilvusCollectionSchema(binding);
  return {mutations,client:{config:{maxRetries:0},isGlobal:false,channelOptions:{'grpc.enable_retries':0},channelPool:{},
   async hasCollection(){return {...ok,value:exists};},async describeCollection(){return {...ok,collection_name:binding.reservedName,collectionID:'123',
    schema:{name:binding.reservedName,description:schema.description,enable_dynamic_field:false,fields:schema.fields.map(field=>({...field,dataType:field.data_type}))}};},
   async listAliases(){return {...ok,aliases:[]};},async createCollection(){mutations.push('create');exists=true;return ok;},
   async createIndex(){mutations.push('index');return ok;},async describeIndex(){return {...ok,index_descriptions:[{field_name:'embedding',index_name:'corpus_embedding_v1',
    params:[{key:'index_type',value:'HNSW'},{key:'metric_type',value:'COSINE'},{key:'params',value:'{"M":16,"efConstruction":128}'}]}]};},
   async insert(){throw new Error('Unsafe public insert must not run');},
   async _insert({data},upsert,enableCache){assert.equal(upsert,false);assert.equal(enableCache,false);mutations.push('insert');
    if(partial)return {status:{error_code:'SchemaMismatch'}};return {...ok,insert_cnt:String(data.length),err_index:[]};},
   async flushSync(){mutations.push('flush');return ok;},async loadCollectionSync(){mutations.push('load');return ok;}}};
 }
 return {mutations,client:{transport:{[Symbol('max retries')]:0},async info(_input,options){assert.equal(options.maxRetries,0);return {cluster_uuid:'cluster-fixture'};},
  indices:{async get(){if(!exists)throw Object.assign(new Error('missing'),{statusCode:404});return {[binding.reservedName]:{
    settings:{index:{uuid:'index_fixture',blocks:{write:String(blocked)}}},aliases:{},mappings:mapping}};},
   async create(input,options){assert.equal(options.maxRetries,0);mutations.push('create');exists=true;mapping=input.mappings;return {acknowledged:true,index:binding.reservedName};},
   async refresh(_input,options){assert.equal(options.maxRetries,0);mutations.push('refresh');return {_shards:{failed:0,successful:1}};},
   async addBlock(_input,options){assert.equal(options.maxRetries,0);mutations.push('write_block');blocked=true;return {acknowledged:true,indices:[{name:binding.reservedName,blocked:true}]};}},
  async bulk({body},options){assert.equal(options.maxRetries,0);mutations.push('insert');
   const lines=body.trimEnd().split('\n'),items=[];for(let index=0;index<lines.length;index+=2){const meta=JSON.parse(lines[index]).create;
    items.push({create:{_index:meta._index,_id:meta._id,status:partial?409:201,...(partial?{error:{type:'version_conflict_engine_exception'}}:{})}});}
   return {errors:partial,items};}}};
}
test('structurally injected owner and journal cannot authorize even a correctly configured SDK port',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const x=dispatchFixture({count:3,provider});
  if(provider==='elasticsearch'){x.operation.backendIdentity='elasticsearch-cluster:cluster-fixture';x.operation.ownerMarker=core.corpusProviderOwnerMarker(x.operation);}
  const binding=core.corpusProviderBinding(x.operation),fake=executableSdk(provider,binding);
  const port=(provider==='milvus'?a.createCorpusMilvusProviderPort:a.createCorpusElasticsearchProviderPort)({
   enabled:true,client:fake.client,backend:{backendId:binding.backendId,backendIdentity:binding.backendIdentity},assertBackendBinding:async()=>{}});
  await assert.rejects(runCorpusProviderDispatch({...x,port}),error=>error.code==='CORPUS_DISPATCH_UNKNOWN');
  assert.equal(fake.mutations.length,0);assert.equal(x.operation.state,'unknown');
 }
});
test('pinned SDK cache-disabled insert makes one RPC on SchemaMismatch and protobuf fits measured bound',async()=>{
 const require=createRequire(import.meta.url),sdkDirectory=path.dirname(require.resolve('@zilliz/milvus2-sdk-node'));
 const protobuf=require(require.resolve('protobufjs',{paths:[sdkDirectory]}));
 const schemaRoot=protobuf.Root.fromJSON(require(path.join(sdkDirectory,'proto-json/milvus.base.js')).default);
 const InsertRequest=schemaRoot.lookupType('milvus.proto.milvus.InsertRequest');
 const camel=value=>Buffer.isBuffer(value)?value:Array.isArray(value)?value.map(camel):value&&typeof value==='object'?
  Object.fromEntries(Object.entries(value).map(([key,child])=>[key.replace(/_([a-z])/g,(_match,letter)=>letter.toUpperCase()),camel(child)])):value;
 const method=Reflect.get(MilvusClient.prototype,'_insert');assert.equal(typeof method,'function');
 for(const count of [1,64]){
  const {binding,row}=fixture('milvus','123'),schema=a.buildCorpusMilvusCollectionSchema(binding),fake=fakeMilvus(binding);
  const port=a.createCorpusMilvusProviderPort({enabled:true,client:fake.client,backend:binding,assertBackendBinding:async()=>{}});
  let calls=0,captured;
  const context={async describeCollection(){return {status:{error_code:'Success'},properties:[],update_timestamp:'1',
   schema:{...schema,fields:schema.fields.map(field=>({...field,data_type:DataType[field.data_type],element_type:'None'}))}};},
   channelPool:{async acquire(){return {Insert(params,_options,callback){calls++;captured=params;
    callback(null,{status:{error_code:calls===1?'SchemaMismatch':'Success'}});}};},release(){}},_insert:method};
  const rows=Array(count).fill(row),response=await Reflect.apply(method,context,[{collection_name:binding.reservedName,data:rows.map(a.corpusPhysicalRowToMilvus),timeout:30000},false,false]);
  assert.equal(response.status.error_code,'SchemaMismatch');assert.equal(calls,1);
  // gRPC proto-loader uses keepCase; protobufjs' bundled JSON uses camelCase.
  const encoded=InsertRequest.encode(InsertRequest.fromObject(camel(captured))).finish();
  assert.ok(encoded.byteLength>=3072*count);assert.ok(encoded.byteLength<=port.measure({binding,sequence:3,kind:'insert',rows}));
 }
});
