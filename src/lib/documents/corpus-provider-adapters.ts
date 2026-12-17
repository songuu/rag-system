import {CorpusProviderAdapterError,parseCorpusProviderSchemaBinding as binding,buildCorpusMilvusCollectionSchema,buildCorpusElasticsearchMapping,
 inspectCorpusMilvusResource as inspectMilvus,assertCorpusMilvusResourceIndex as assertMilvusIndex,inspectCorpusElasticsearchResource as inspectEs} from './corpus-provider-schema';
export {CorpusProviderAdapterError,buildCorpusMilvusCollectionSchema,buildCorpusElasticsearchMapping,inspectCorpusMilvusSealIdentity,inspectCorpusElasticsearchSealIdentity} from './corpus-provider-schema';
export type {CorpusMilvusSealIdentityClient,CorpusElasticsearchSealIdentityClient} from './corpus-provider-schema';
import {type MilvusClient,type RowData} from '@zilliz/milvus2-sdk-node';
import type {Client,estypes} from '@elastic/elasticsearch';
import {corpusBuildFrameHash} from './corpus-build-protocol';
import {parseCorpusPhysicalRow,type CorpusPhysicalRow} from './corpus-physical-row';
import {copyCorpusDispatchData,createCorpusProviderCommand,CORPUS_PROVIDER_LIMITS,
  type CorpusProvider,type CorpusProviderBinding,type CorpusProviderCommandDraft,type CorpusProviderCommand,type CorpusProviderPort,
  type CorpusProviderObservation,type CorpusProviderPermit} from './corpus-provider-dispatch';
import {consumeCorpusProviderPermit} from './corpus-provider-dispatch-runtime';
import {flushCorpusMilvusOnce,loadCorpusMilvusOnce} from './corpus-provider-milvus-completion';

type MilvusSdk=Pick<MilvusClient,'config'|'channelOptions'|'channelPool'|'isGlobal'|'hasCollection'|'describeCollection'|'listAliases'|
  'createCollection'|'createIndex'|'describeIndex'|'insert'|'flush'|'getFlushState'|'loadCollectionAsync'|'getLoadingProgress'>;
type ElasticsearchSdk=Pick<Client,'transport'|'info'|'indices'|'bulk'>;
export interface CorpusBackendAdmission extends Pick<CorpusProviderBinding,'provider'|'backendId'|'backendIdentity'|'reservedName'|'operationId'> {
  phase:'before'|'after';kind:CorpusProviderCommandDraft['kind']|'observe';
}
interface Options<T> {
  enabled?:boolean;client:T;backend:{backendId:string;backendIdentity:string};
  /** Trusted deployment dependency: verifies the endpoint/backend and credential
   * exact-resource scope. A caller's successful callback is not an independent
   * production isolation proof. There is no automatic backend attestation. */
  assertBackendBinding:(input:CorpusBackendAdmission)=>Promise<void>;
}
const PROFILE='corpus-provider-schema/v1';
const RAW_TO_WIRE=Object.freeze({
  profile:'profile',tenantId:'tenant_id',corpusId:'corpus_id',shardId:'shard_id',physicalGeneration:'physical_generation',
  indexFingerprint:'index_fingerprint',embeddingRevision:'embedding_revision',embeddingDimension:'embedding_dimension',
  documentId:'document_id',documentGeneration:'document_generation',contentVersion:'content_version',chunkIndex:'chunk_index',
  logicalChunkId:'id',sourceManifestDigest:'source_manifest_digest',sourceDescriptorDigest:'source_descriptor_digest',
  canonicalMetadataDigest:'canonical_metadata_digest',trustLevel:'trust_level',content:'content',source:'source',page:'page',
  startOffset:'start_offset',endOffset:'end_offset',filterMetadata:'filter_metadata',rowDigest:'row_digest',
});
/** A separate exact-resource role; never widens the older document writer roles. */
export function buildCorpusElasticsearchWriterRole(input:CorpusProviderBinding){
  const value=binding(input,'elasticsearch');
  // GET / verifies cluster_uuid before each operation and requires monitor.
  return {cluster:['monitor'],indices:[{names:[value.reservedName],privileges:['create_index','create_doc','read','view_index_metadata','manage'],
    allow_restricted_indices:false}],applications:[],run_as:[],metadata:{profile:PROFILE,operation_id:value.operationId}};
}
export function corpusPhysicalRowToElasticsearch(input:CorpusPhysicalRow):Record<string,unknown>{
  const row=parseCorpusPhysicalRow(input);
  return {...Object.fromEntries(Object.entries(RAW_TO_WIRE).map(([key,name])=>[name,row[key as keyof CorpusPhysicalRow]])),embedding_base64:row.embeddingBase64};
}
export function corpusPhysicalRowFromElasticsearch(input:unknown):CorpusPhysicalRow {
  const row=object(copyCorpusDispatchData(input,512*1024));
  if(Object.keys(row).sort().join(',')!==[...Object.values(RAW_TO_WIRE),'embedding_base64'].sort().join(','))throw invalid();
  return parseCorpusPhysicalRow({...Object.fromEntries(Object.entries(RAW_TO_WIRE).map(([key,name])=>[key,row[name]])),embeddingBase64:row.embedding_base64});
}
export function corpusPhysicalRowToMilvus(input:CorpusPhysicalRow):RowData {
  const row=parseCorpusPhysicalRow(input),bytes=Buffer.from(row.embeddingBase64,'base64');
  return {...Object.fromEntries(Object.entries(RAW_TO_WIRE).map(([key,name])=>[name,row[key as keyof CorpusPhysicalRow]])),
    embedding:Array.from({length:768},(_,index)=>bytes.readFloatLE(index*4))} as RowData;
}
export function corpusPhysicalRowFromMilvus(input:unknown):CorpusPhysicalRow {
  const row=object(copyCorpusDispatchData(input,512*1024)),vector=row.embedding;
  if(Object.keys(row).sort().join(',')!==[...Object.values(RAW_TO_WIRE),'embedding'].sort().join(',')||!Array.isArray(vector)||vector.length!==768)throw invalid();
  const bytes=Buffer.alloc(3072);
  vector.forEach((value,index)=>{if(typeof value!=='number'||!Number.isFinite(value)||Math.fround(value)!==value)throw invalid();bytes.writeFloatLE(value,index*4);});
  const physical=Object.fromEntries(Object.entries(RAW_TO_WIRE).map(([key,name])=>[key,row[name]]));
  // Int64 result decoding is SDK-configurable; these fields are already bounded
  // by the physical row format and are converted only after exact integer checks.
  for(const key of ['shardId','embeddingDimension','chunkIndex','page','startOffset','endOffset'])if(typeof physical[key]==='string'){
    if(!/^(0|[1-9][0-9]*)$/.test(physical[key] as string)||BigInt(physical[key] as string)>BigInt(Number.MAX_SAFE_INTEGER))throw invalid();
    physical[key]=Number(physical[key]);
  }
  return parseCorpusPhysicalRow({...physical,embeddingBase64:bytes.toString('base64')});
}
function checkedDraft(input:CorpusProviderCommandDraft,provider:CorpusProvider){
  const value=copyCorpusDispatchData(input,32*1024*1024),b=binding(value.binding,provider);
  return createCorpusProviderCommand({...value,binding:b},1);
}
export function encodeCorpusElasticsearchBulk(input:CorpusProviderCommandDraft):string {
  return encodeElasticsearchBulkFromChecked(checkedDraft(input,'elasticsearch'));
}
// Private builders receive this module's detached, frozen command. Repeating
// draft validation here adds work without checking a new input boundary.
function encodeElasticsearchBulkFromChecked(command:CorpusProviderCommand):string {
  if(command.kind!=='insert')throw invalid();
  return command.rows.map(row=>JSON.stringify({create:{_index:command.binding.reservedName,_id:row.logicalChunkId}})+'\n'+
    JSON.stringify(corpusPhysicalRowToElasticsearch(row))+'\n').join('');
}
function elasticsearchRequestFromChecked(command:CorpusProviderCommand){
  const index=command.binding.reservedName;
  switch(command.kind){
    case 'create':return {index,mappings:buildCorpusElasticsearchMapping(command.binding),settings:{number_of_shards:1,number_of_replicas:0}};
    case 'insert':return encodeElasticsearchBulkFromChecked(command);
    case 'refresh':return {index};
    case 'write_block':return {index,block:'write' as const,allow_no_indices:false,ignore_unavailable:false,expand_wildcards:'none' as const};
    default:throw invalid();
  }
}
function milvusRequestFromChecked(command:CorpusProviderCommand){
  const collection_name=command.binding.reservedName,timeout=30000;
  switch(command.kind){
    case 'create':return {...buildCorpusMilvusCollectionSchema(command.binding),timeout};
    case 'index':return {collection_name,field_name:'embedding',index_name:'corpus_embedding_v1',index_type:'HNSW',metric_type:'COSINE',params:{M:16,efConstruction:128},timeout};
    case 'insert':return {collection_name,data:command.rows.map(corpusPhysicalRowToMilvus),timeout};
    case 'flush':return {collection_names:[collection_name],timeout};
    case 'load':return {collection_name,timeout};
    default:throw invalid();
  }
}
function assertMilvusNoRetries(client:MilvusSdk){
  if(!client||client.config.maxRetries!==0||client.isGlobal!==false||client.channelOptions['grpc.enable_retries']!==0
    ||(client.channelPool as unknown as Record<string,unknown>).__failoverHandler!==undefined||typeof Reflect.get(client,'_insert')!=='function')throw invalid();
}
function assertEsNoRetries(client:ElasticsearchSdk){
  const transport=client?.transport as unknown as object;
  const keys=transport&&Object.getOwnPropertySymbols(transport).filter(key=>key.description==='max retries');
  // This deliberately fails closed if a future transport stops exposing the
  // pinned SDK's retry setting. Per-request maxRetries is also forced to zero.
  if(!keys||keys.length!==1||(transport as Record<symbol,unknown>)[keys[0]]!==0)throw invalid();
}
function assertOptions<T>(options:Options<T>,provider:CorpusProvider){
  if(options?.enabled!==true||typeof options.assertBackendBinding!=='function'||!options.backend||typeof options.backend.backendId!=='string'
    ||typeof options.backend.backendIdentity!=='string'||!options.backend.backendIdentity)throw invalid();
  if(provider==='elasticsearch'&&!/^elasticsearch-cluster:[A-Za-z0-9_-]{1,128}$/.test(options.backend.backendIdentity))throw invalid();
}
async function admitted<T>(options:Options<T>,b:CorpusProviderBinding,kind:CorpusBackendAdmission['kind'],phase:CorpusBackendAdmission['phase'],signal:AbortSignal){
  aborted(signal);
  if(b.backendId!==options.backend.backendId||b.backendIdentity!==options.backend.backendIdentity)throw invalid();
  await options.assertBackendBinding({provider:b.provider,backendId:b.backendId,backendIdentity:b.backendIdentity,reservedName:b.reservedName,
    operationId:b.operationId,kind,phase});aborted(signal);
}
function measureMilvus(draft:CorpusProviderCommandDraft):number{
  return measureMilvusFromChecked(checkedDraft(draft,'milvus'));
}
function measureMilvusFromChecked(command:CorpusProviderCommand):number{
  const request=milvusRequestFromChecked(command);
  // A conservative protobuf upper bound: JSON covers every scalar/string/key;
  // add all packed Float32 bytes, 64KiB fixed envelope/schema tags plus 4KiB per
  // row for protobuf column/null/presence overhead. Unlike base64 length this
  // remains conservative for a vector made entirely of one-character zeros.
  return Buffer.byteLength(JSON.stringify(request),'utf8')+65536+command.rows.length*(768*4+4096);
}
function measureEs(draft:CorpusProviderCommandDraft):number{
  return measureElasticsearchFromChecked(checkedDraft(draft,'elasticsearch'));
}
function measureElasticsearchFromChecked(command:CorpusProviderCommand):number{
  const request=elasticsearchRequestFromChecked(command);return Buffer.byteLength(typeof request==='string'?request:JSON.stringify(request),'utf8');
}
function checkedCommand(command:CorpusProviderCommand,provider:CorpusProvider,measure:(checked:CorpusProviderCommand)=>number){
  const value=copyCorpusDispatchData(command,32*1024*1024),parsed=createCorpusProviderCommand(value,value.encodedBytes);
  if(parsed.binding.provider!==provider||parsed.commandDigest!==value.commandDigest||measure(parsed)!==parsed.encodedBytes
    ||parsed.encodedBytes>CORPUS_PROVIDER_LIMITS.wireBytes)throw invalid();
  return parsed;
}
function success(input:unknown){const row=object(input),status=row.status===undefined?row:object(row.status);if(status.error_code!=='Success'||status.code!==undefined&&status.code!==0)throw invalid();}
function acknowledgement(command:CorpusProviderCommand,resourceId:string){
  return {resourceId,acknowledgementDigest:corpusBuildFrameHash(['corpus-provider-ack/v1',command.binding.provider,command.binding.operationId,
    command.commandDigest,command.kind,resourceId])};
}
function observation(b:CorpusProviderBinding,result:{state:CorpusProviderObservation['observation'];id:string|null}):CorpusProviderObservation {
  return {resourceId:result.id,observation:result.state,observationDigest:corpusBuildFrameHash(['corpus-provider-observation/v1',b.provider,b.operationId,
    b.backendId,b.backendIdentity,b.ownerMarker,result.state,result.id??''])};
}
/** Private configured transport. It issues neither backend attestation nor seal. */
export function createCorpusMilvusProviderPort(input:Options<MilvusSdk>):CorpusProviderPort & {productionAuthorized:false}{
  assertOptions(input,'milvus');
  const backend=Object.freeze({backendId:input.backend.backendId,backendIdentity:input.backend.backendIdentity}),
    options=Object.freeze({client:input.client,backend,assertBackendBinding:input.assertBackendBinding});
  assertMilvusNoRetries(options.client);
  return Object.freeze({provider:'milvus' as const,backend,productionAuthorized:false as const,measure:measureMilvus,
    async observe(input:CorpusProviderBinding,signal:AbortSignal){
      try{const b=binding(input,'milvus');assertMilvusNoRetries(options.client);await admitted(options,b,'observe','before',signal);
        const result=await inspectMilvus(options.client,b);await admitted(options,b,'observe','after',signal);return observation(b,result);
      }catch{throw invalid();}
    },
    async execute(permit:CorpusProviderPermit,input:CorpusProviderCommand,signal:AbortSignal){
      try{
        const command=checkedCommand(input,'milvus',measureMilvusFromChecked),b=command.binding;assertMilvusNoRetries(options.client);
        await admitted(options,b,command.kind,'before',signal);
        const before=await inspectMilvus(options.client,b);
        if(command.kind==='create'?before.state!=='absent':before.state!=='matching'||!b.resourceId)throw invalid();
        if(['insert','flush','load'].includes(command.kind))await assertMilvusIndex(options.client,b);
        const request=milvusRequestFromChecked(command);
        await consumeCorpusProviderPermit(permit,input,{requirePostgresIssuer:true});aborted(signal);assertMilvusNoRetries(options.client);
        let result:unknown;
        switch(command.kind){
          case 'create':result=await options.client.createCollection(request as ReturnType<typeof buildCorpusMilvusCollectionSchema>);break;
          case 'index':result=await options.client.createIndex(request as Parameters<MilvusSdk['createIndex']>[0]);break;
          case 'insert':
            // The pinned SDK's public insert() silently repeats SchemaMismatch
            // requests even with maxRetries=0. Its _insert third argument false
            // disables that replay AND forces fresh schema. Fail closed above
            // if this SDK compatibility hook disappears; never fall back to insert.
            result=await Reflect.apply(Reflect.get(options.client,'_insert'),options.client,[request,false,false]);break;
          case 'flush':
            await flushCorpusMilvusOnce({client:options.client,collectionName:b.reservedName,signal,
              assertCurrent:()=>admitted(options,b,command.kind,'before',signal)});
            result={status:{error_code:'Success'}};break;
          case 'load':
            await loadCorpusMilvusOnce({client:options.client,collectionName:b.reservedName,signal,
              assertCurrent:()=>admitted(options,b,command.kind,'before',signal)});
            result={status:{error_code:'Success'}};break;
          default:throw invalid();
        }
        success(result);
        if(command.kind==='insert'){const inserted=object(result);
          if(String(inserted.insert_cnt)!==String(command.rows.length)||Array.isArray(inserted.err_index)&&inserted.err_index.length)throw invalid();}
        const after=await inspectMilvus(options.client,b);
        if(after.state!=='matching'||!after.id)throw invalid();
        if(command.kind!=='create')await assertMilvusIndex(options.client,{...b,resourceId:after.id});
        await admitted(options,b,command.kind,'after',signal);
        return acknowledgement(command,after.id);
      }catch{throw invalid();}
    },
  });
}
/** Exact-resource ES transport; every request overrides retries to zero. */
export function createCorpusElasticsearchProviderPort(input:Options<ElasticsearchSdk>):CorpusProviderPort & {productionAuthorized:false}{
  assertOptions(input,'elasticsearch');
  const backend=Object.freeze({backendId:input.backend.backendId,backendIdentity:input.backend.backendIdentity}),
    options=Object.freeze({client:input.client,backend,assertBackendBinding:input.assertBackendBinding});
  assertEsNoRetries(options.client);
  return Object.freeze({provider:'elasticsearch' as const,backend,productionAuthorized:false as const,measure:measureEs,
    async observe(input:CorpusProviderBinding,signal:AbortSignal){
      try{const b=binding(input,'elasticsearch');assertEsNoRetries(options.client);await admitted(options,b,'observe','before',signal);
        const result=await inspectEs(options.client,b,signal);await admitted(options,b,'observe','after',signal);return observation(b,result);
      }catch{throw invalid();}
    },
    async execute(permit:CorpusProviderPermit,input:CorpusProviderCommand,signal:AbortSignal){
      try{
        const command=checkedCommand(input,'elasticsearch',measureElasticsearchFromChecked),b=command.binding;assertEsNoRetries(options.client);
        await admitted(options,b,command.kind,'before',signal);
        const before=await inspectEs(options.client,b,signal);
        if(command.kind==='create'?before.state!=='absent':before.state!=='matching'||!b.resourceId||before.blocked)throw invalid();
        const request=elasticsearchRequestFromChecked(command);
        await consumeCorpusProviderPermit(permit,input,{requirePostgresIssuer:true});aborted(signal);assertEsNoRetries(options.client);
        const transport={signal,maxRetries:0};
        if(command.kind==='create'){
          const result=await options.client.indices.create(request as estypes.IndicesCreateRequest,transport);
          if(result.acknowledged!==true||result.index!==b.reservedName)throw invalid();
        }else if(command.kind==='insert'){
          // Passing the pre-encoded NDJSON body avoids a second serializer whose
          // size or index metadata could differ from the journalled measurement.
          const result=await options.client.bulk({body:request as string} as unknown as estypes.BulkRequest,transport);
          if(result.errors!==false||!Array.isArray(result.items)||result.items.length!==command.rows.length)throw invalid();
          for(let index=0;index<result.items.length;index++){const item=result.items[index].create;
            if(!item||item.status!==201||item._index!==b.reservedName||item._id!==command.rows[index].logicalChunkId||item.error)throw invalid();}
        }else if(command.kind==='refresh'){
          const result=await options.client.indices.refresh(request as estypes.IndicesRefreshRequest,transport);
          if(!result._shards||result._shards.failed!==0||result._shards.successful<1)throw invalid();
        }else if(command.kind==='write_block'){
          const result=await options.client.indices.addBlock(request as estypes.IndicesAddBlockRequest,transport);
          if(result.acknowledged!==true||!Array.isArray(result.indices)||result.indices.length!==1||result.indices[0].name!==b.reservedName
            ||result.indices[0].blocked!==true)throw invalid();
        }else throw invalid();
        const after=await inspectEs(options.client,b,signal);
        if(after.state!=='matching'||!after.id||(command.kind==='write_block'?!after.blocked:after.blocked))throw invalid();
        await admitted(options,b,command.kind,'after',signal);
        return acknowledgement(command,after.id);
      }catch{throw invalid();}
    },
  });
}
function object(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
function aborted(signal:AbortSignal){if(!signal||signal.aborted)throw invalid();}
function invalid(){return new CorpusProviderAdapterError();}
