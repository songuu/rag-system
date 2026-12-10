import {DataType,type MilvusClient} from '@zilliz/milvus2-sdk-node';
import type {Client,estypes} from '@elastic/elasticsearch';
import {types} from 'node:util';
import {canonicalJson} from '../rag/eval/canonical-json';
import {corpusBuildFrameHash} from './corpus-build-protocol';
import type {CorpusProvider,CorpusProviderBinding,CorpusProviderObservation} from './corpus-provider-dispatch';
export type CorpusMilvusSealIdentityClient=Pick<MilvusClient,'hasCollection'|'describeCollection'|'listAliases'|'describeIndex'>;
export type CorpusElasticsearchSealIdentityClient=Pick<Client,'transport'|'info'|'indices'>;
const PROFILE='corpus-provider-schema/v1';
const V4=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const BINDING_FIELDS=['requestId','tenantId','corpusId','buildFence','attemptId','shardId','provider','operationId','physicalGeneration',
  'planDigest','snapshotDigest','indexFingerprint','reservedName','backendId','backendIdentity','ownerMarker','resourceId'];
export class CorpusProviderAdapterError extends Error {
  readonly code='CORPUS_PROVIDER_ADAPTER_UNAVAILABLE';
  constructor(){super('The private corpus provider operation could not be verified.');this.name='CorpusProviderAdapterError';}
}

export function parseCorpusProviderSchemaBinding(input:CorpusProviderBinding,provider?:CorpusProvider):CorpusProviderBinding {
 const v=copyData(input,8192),uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,sha=/^sha256:[a-f0-9]{64}$/;
 const text=(x:unknown,n:number)=>typeof x==='string'&&x.length>0&&x===x.trim()&&Buffer.byteLength(x,'utf8')<=n&&!/[\u0000-\u001f\u007f]/.test(x);
 if(Object.keys(v).sort().join(',')!==BINDING_FIELDS.slice().sort().join(',')||provider&&v.provider!==provider
 ||!['milvus','elasticsearch'].includes(v.provider)||![v.requestId,v.backendId].every(x=>typeof x==='string'&&uuid.test(x))
 ||![v.attemptId,v.operationId,v.physicalGeneration].every(x=>typeof x==='string'&&V4.test(x))
 ||![v.tenantId,v.corpusId].every(x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(x))
 ||typeof v.buildFence!=='string'||!/^[1-9][0-9]{0,18}$/.test(v.buildFence)||BigInt(v.buildFence)>BigInt('9223372036854775807')
 ||!Number.isInteger(v.shardId)||v.shardId<0||v.shardId>7||![v.planDigest,v.snapshotDigest,v.indexFingerprint,v.ownerMarker].every(x=>typeof x==='string'&&sha.test(x))
 ||!text(v.backendIdentity,256)||v.reservedName!=='rag_corpus_'+v.physicalGeneration.replaceAll('-','')
 ||v.resourceId!==null&&(!text(v.resourceId,128)||!(v.provider==='milvus'?/^[1-9][0-9]{0,18}$/:/^[A-Za-z0-9_-]{1,128}$/).test(v.resourceId)||v.provider==='milvus'&&BigInt(v.resourceId)>BigInt('9223372036854775807'))
 ||v.ownerMarker!==corpusBuildFrameHash(['corpus-provider-owner/v1',v.tenantId,v.corpusId,v.requestId,v.buildFence,v.attemptId,v.provider,v.operationId,v.physicalGeneration,v.planDigest,v.backendId,v.backendIdentity]))throw invalid();
 return Object.freeze(v);
}
const binding=parseCorpusProviderSchemaBinding;
function metadata(value:CorpusProviderBinding){
  return {profile:PROFILE,provider:value.provider,operation_id:value.operationId,physical_generation:value.physicalGeneration,
    owner_marker:value.ownerMarker,index_fingerprint:value.indexFingerprint};
}
export function buildCorpusMilvusCollectionSchema(input:CorpusProviderBinding){
  const value=binding(input,'milvus');
  const string=(name:string,max_length:number,nullable=false)=>({name,data_type:DataType.VarChar,max_length,...(nullable?{nullable:true}:{})});
  const integer=(name:string,nullable=false)=>({name,data_type:DataType.Int64,...(nullable?{nullable:true}:{})});
  return {collection_name:value.reservedName,description:canonicalJson(metadata(value)),enable_dynamic_field:false,fields:[
    {...string('id',71),is_primary_key:true,autoID:false},string('profile',64),string('tenant_id',128),string('corpus_id',128),
    string('document_id',256),string('document_generation',19),string('physical_generation',36),integer('shard_id'),
    string('index_fingerprint',71),string('embedding_revision',71),integer('embedding_dimension'),string('content_version',71),
    integer('chunk_index'),string('source_manifest_digest',71),string('source_descriptor_digest',71),string('canonical_metadata_digest',71),
    string('trust_level',32),string('content',65535),{name:'embedding',data_type:DataType.FloatVector,dim:768},
    string('source',8192,true),integer('page',true),integer('start_offset',true),integer('end_offset',true),
    {name:'filter_metadata',data_type:DataType.JSON},string('row_digest',71),
  ]};
}
export function buildCorpusElasticsearchMapping(input:CorpusProviderBinding):estypes.MappingTypeMapping {
  const value=binding(input,'elasticsearch'),keyword={type:'keyword' as const},long={type:'long' as const};
  return {dynamic:'strict',date_detection:false,numeric_detection:false,_meta:metadata(value),dynamic_templates:[
    {custom_strings:{path_match:'filter_metadata.custom.*',match_mapping_type:'string',mapping:{type:'keyword'}}},
    {custom_integers:{path_match:'filter_metadata.custom.*',match_mapping_type:'long',mapping:{type:'double'}}},
    {custom_numbers:{path_match:'filter_metadata.custom.*',match_mapping_type:'double',mapping:{type:'double'}}},
    {custom_booleans:{path_match:'filter_metadata.custom.*',match_mapping_type:'boolean',mapping:{type:'boolean'}}},
  ],properties:{
    id:keyword,profile:keyword,tenant_id:keyword,corpus_id:keyword,document_id:keyword,document_generation:keyword,physical_generation:keyword,
    shard_id:long,index_fingerprint:keyword,embedding_revision:keyword,embedding_dimension:long,content_version:keyword,chunk_index:long,
    source_manifest_digest:keyword,source_descriptor_digest:keyword,canonical_metadata_digest:keyword,trust_level:keyword,
    content:{type:'text',analyzer:'cjk'},embedding_base64:{type:'binary'},source:{type:'keyword',ignore_above:8192},page:long,start_offset:long,end_offset:long,
    filter_metadata:{type:'object',dynamic:'strict',properties:{filename:{type:'keyword',ignore_above:1024},file_type:keyword,
      uploaded_at:{type:'date',format:'strict_date_time'},page_number:long,custom:{type:'object',dynamic:true}}},
    row_digest:keyword,
  }};
}
function success(input:unknown){const row=object(input),status=row.status===undefined?row:object(row.status);
  if(status.error_code!=='Success'||status.code!==undefined&&status.code!==0)throw invalid();}
function fieldType(field:Record<string,unknown>){const value=field.dataType??field.data_type;
  return typeof value==='number'?value:typeof value==='string'?DataType[value as keyof typeof DataType]:undefined;}
function typeParam(field:Record<string,unknown>,key:string){
  if(field[key]!==undefined)return Number(field[key]);
  if(Array.isArray(field.type_params)){const value=field.type_params.map(object).find(item=>item.key===key);return value?Number(value.value):undefined;}
  const params=field.type_params&&typeof field.type_params==='object'?object(field.type_params):{};return params[key]===undefined?undefined:Number(params[key]);
}
export async function inspectCorpusMilvusResource(client:CorpusMilvusSealIdentityClient,b:CorpusProviderBinding):Promise<{state:CorpusProviderObservation['observation'];id:string|null}>{
  const exists=await client.hasCollection({collection_name:b.reservedName});success(exists);
  if(exists.value===false)return {state:'absent',id:null};if(exists.value!==true)throw invalid();
  const found=await client.describeCollection({collection_name:b.reservedName});success(found);
  const expected=buildCorpusMilvusCollectionSchema(b),schema=object(found.schema),fields=schema.fields;
  const id=typeof found.collectionID==='string'&&/^[1-9][0-9]{0,18}$/.test(found.collectionID)?found.collectionID:null;
  let matching=found.collection_name===b.reservedName&&schema.name===b.reservedName&&schema.description===expected.description
    &&schema.enable_dynamic_field===false&&id!==null&&(!b.resourceId||id===b.resourceId)&&Array.isArray(fields)&&fields.length===expected.fields.length;
  if(matching)for(const required of expected.fields){
    const field=(fields as unknown[]).map(object).find(value=>value.name===required.name);
    if(!field||fieldType(field)!==required.data_type||Boolean(field.is_primary_key)!==Boolean('is_primary_key'in required&&required.is_primary_key)
      ||Boolean(field.autoID)!==false||Boolean(field.nullable)!==Boolean('nullable'in required&&required.nullable)
      ||'max_length'in required&&typeParam(field,'max_length')!==required.max_length
      ||'dim'in required&&typeParam(field,'dim')!==required.dim){matching=false;break;}
  }
  const aliases=await client.listAliases({collection_name:b.reservedName});success(aliases);
  if(!Array.isArray(aliases.aliases)||aliases.aliases.length)matching=false;
  return {state:matching?'matching':'mismatch',id};
}
export async function assertCorpusMilvusResourceIndex(client:Pick<MilvusClient,'describeIndex'>,b:CorpusProviderBinding,requireFinished=false){
  const result=await client.describeIndex({collection_name:b.reservedName});success(result);
  const list=result.index_descriptions;if(!Array.isArray(list)||list.length!==1)throw invalid();
  const index=object(list[0]);const params=new Map((Array.isArray(index.params)?index.params:[]).map(item=>{const row=object(item);return [row.key,row.value];}));
  const settings=typeof params.get('params')==='string'?object(JSON.parse(params.get('params') as string)):{};
  if(requireFinished&&index.state!=='Finished'||index.field_name!=='embedding'||index.index_name!=='corpus_embedding_v1'||params.get('index_type')!=='HNSW'
    ||params.get('metric_type')!=='COSINE'||Number(settings.M)!==16||Number(settings.efConstruction)!==128)throw invalid();
}
export function normalizeCorpusElasticsearchMapping(input:unknown):Record<string,unknown>{
  const mapping=copyData(object(input)),properties=object(mapping.properties),filter=object(properties.filter_metadata),filterProps=object(filter.properties),custom=object(filterProps.custom);
  const dynamicFields=custom.properties===undefined?{}:object(custom.properties);
  if(Object.keys(dynamicFields).length>32||Object.values(dynamicFields).some(value=>{
    const field=object(value);return typeof field.type!=='string'||!['keyword','double','boolean'].includes(field.type)||Object.keys(field).some(key=>key!=='type');
  }))throw invalid();
  delete custom.properties;
  for(const field of [filter,custom]){if(field.type===undefined)field.type='object';if(field.dynamic===true||field.dynamic==='true')field.dynamic=true;}
  return mapping;
}
export async function inspectCorpusElasticsearchResource(client:CorpusElasticsearchSealIdentityClient,b:CorpusProviderBinding,signal:AbortSignal):Promise<{state:CorpusProviderObservation['observation'];id:string|null;blocked:boolean}>{
  const info=await client.info({}, {signal,maxRetries:0});
  if(info.cluster_uuid!==b.backendIdentity.slice('elasticsearch-cluster:'.length))throw invalid();
  let response:unknown;
  try{response=await client.indices.get({index:b.reservedName,allow_no_indices:false,ignore_unavailable:false,expand_wildcards:'none'},{signal,maxRetries:0});}
  catch(error){if(statusCode(error)===404)return {state:'absent',id:null,blocked:false};throw error;}
  const records=object(response);if(Object.keys(records).length!==1||!Object.hasOwn(records,b.reservedName))throw invalid();
  const index=object(records[b.reservedName]),settings=object(object(index.settings).index),aliases=object(index.aliases),id=typeof settings.uuid==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(settings.uuid)?settings.uuid:null;
  let matching=id!==null&&(!b.resourceId||b.resourceId===id)&&Object.keys(aliases).length===0;
  try{if(canonicalJson(normalizeCorpusElasticsearchMapping(index.mappings))!==canonicalJson(normalizeCorpusElasticsearchMapping(buildCorpusElasticsearchMapping(b))))matching=false;}catch{matching=false;}
  const blocks=settings.blocks===undefined?{}:object(settings.blocks),blocked=blocks.write===true||blocks.write==='true';
  return {state:matching?'matching':'mismatch',id,blocked};
}
/** Read-only identity facts. This does not attest credentials or drain a writer. */
export async function inspectCorpusMilvusSealIdentity(client:CorpusMilvusSealIdentityClient,input:CorpusProviderBinding):Promise<{resourceId:string;schemaDigest:string}>{
  const b=binding(input,'milvus');if(b.resourceId===null)throw invalid();
  const found=await inspectCorpusMilvusResource(client,b);if(found.state!=='matching'||found.id!==b.resourceId)throw invalid();
  await assertCorpusMilvusResourceIndex(client,b,true);
  return Object.freeze({resourceId:b.resourceId,schemaDigest:corpusBuildFrameHash(['corpus-seal-schema/v1','milvus',
    canonicalJson(buildCorpusMilvusCollectionSchema(b)),canonicalJson({field:'embedding',name:'corpus_embedding_v1',type:'HNSW',metric:'COSINE',M:16,efConstruction:128,state:'Finished'})])});
}
/** A matching 0041 observation alone does not require a block; seal readback does. */
export async function inspectCorpusElasticsearchSealIdentity(client:CorpusElasticsearchSealIdentityClient,input:CorpusProviderBinding,signal:AbortSignal):Promise<{resourceId:string;schemaDigest:string}>{
  const b=binding(input,'elasticsearch');if(b.resourceId===null)throw invalid();
  const found=await inspectCorpusElasticsearchResource(client,b,signal);if(found.state!=='matching'||found.id!==b.resourceId||!found.blocked)throw invalid();
  return Object.freeze({resourceId:b.resourceId,schemaDigest:corpusBuildFrameHash(['corpus-seal-schema/v1','elasticsearch',canonicalJson(normalizeCorpusElasticsearchMapping(buildCorpusElasticsearchMapping(b)))])});
}

/** Bounded plain-data copy: protocol readers never invoke application accessors. */
function copyData<T>(value:T,maxBytes=1024*1024):T {
 const seen=new Set<object>();let nodes=0;
 function visit(v:unknown,depth:number):unknown {
  if(++nodes>100000||depth>32)throw invalid();
  if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
  if(typeof v==='string'){if(Buffer.byteLength(v,'utf8')>maxBytes||Buffer.from(v,'utf8').toString('utf8')!==v)throw invalid();return v;}
  if(!v||typeof v!=='object'||types.isProxy(v)||seen.has(v)||Object.getOwnPropertySymbols(v).length)throw invalid();
  const array=Array.isArray(v),proto=Object.getPrototypeOf(v);if(array?proto!==Array.prototype:proto!==Object.prototype&&proto!==null)throw invalid();
  seen.add(v);const ds=Object.getOwnPropertyDescriptors(v);let result:unknown;
  if(array){if(v.length>10000||Object.keys(ds).length!==v.length+1)throw invalid();result=Array.from({length:v.length},(_,i)=>{const d=ds[String(i)];if(!d||!('value'in d)||!d.enumerable)throw invalid();return visit(d.value,depth+1);});}
  else result=Object.fromEntries(Object.entries(ds).map(([k,d])=>{if(!('value'in d)||!d.enumerable)throw invalid();return[k,visit(d.value,depth+1)];}));
  seen.delete(v);return result;
 }
 const result=visit(value,0);if(Buffer.byteLength(JSON.stringify(result),'utf8')>maxBytes)throw invalid();return result as T;
}
function object(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
function statusCode(error:unknown){const value=error&&typeof error==='object'?error as {statusCode?:unknown;meta?:{statusCode?:unknown}}:{};return value.statusCode??value.meta?.statusCode;}
function invalid(){return new CorpusProviderAdapterError();}


