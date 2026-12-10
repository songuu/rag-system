import {createHash} from 'node:crypto';
import {types} from 'node:util';
import {ConsistencyLevelEnum,type MilvusClient} from '@zilliz/milvus2-sdk-node';
import type {Client} from '@elastic/elasticsearch';
import {corpusBuildFrameHash,compareCorpusBuildDocumentIds,type CorpusBuildEmbedding,type CorpusBuildMember} from './corpus-build-protocol';
import type {CorpusShardIntentPlan} from './corpus-shard-intents';
import {parseCorpusPhysicalRow,type CorpusPhysicalRow} from './corpus-physical-row';
import {createCorpusStreamedManifest,type CorpusStreamedManifestReceipt} from './corpus-streamed-manifest';
import {copyCorpusDispatchData,createCorpusProviderCommand,type CorpusProvider,type CorpusProviderBinding} from './corpus-provider-dispatch';
import {corpusPhysicalRowFromMilvus,corpusPhysicalRowFromElasticsearch,corpusPhysicalRowToMilvus,corpusPhysicalRowToElasticsearch,
  inspectCorpusMilvusSealIdentity,inspectCorpusElasticsearchSealIdentity} from './corpus-provider-adapters';

export const CORPUS_SEAL_OBSERVER_LIMITS=Object.freeze({rows:13500,descriptorBytes:16*1024*1024,pageBytes:1024*1024,pageRows:64,pageEnvelopeBytes:128*1024,rowEnvelopeBytes:4096});
export type CorpusSealMilvusClient=Pick<MilvusClient,'config'|'channelOptions'|'channelPool'|'isGlobal'|'hasCollection'|'describeCollection'|'listAliases'|'describeIndex'|'query'>;
export type CorpusSealElasticsearchClient=Pick<Client,'transport'|'info'|'indices'|'openPointInTime'|'search'|'closePointInTime'>;
export interface CorpusSealExpectedIndex {
  readonly profile:'corpus-seal-expectations/v1';readonly manifest:CorpusStreamedManifestReceipt;
  readonly descriptorCount:number;readonly descriptorBytes:number;
}
export interface CorpusSealReadbackObservation {
  readonly profile:'corpus-seal-observation/v1';readonly provider:CorpusProvider;readonly binding:CorpusProviderBinding;
  readonly manifestDigest:string;readonly rowCount:number;readonly descriptorBytes:number;readonly schemaDigest:string;readonly readbackDigest:string;
  readonly productionAuthorized:false;readonly writerDrained:false;
}
interface Descriptor {logicalChunkId:string;documentId:string;documentGeneration:string;chunkIndex:number;sourceDescriptorDigest:string;rowDigest:string;milvusResponseBytes:number}
interface ExpectedState {descriptors:readonly Descriptor[];byId:ReadonlyMap<string,Descriptor>;digest:string;maxEsResponseBytes:number}
const expectedIndexes=new WeakMap<object,ExpectedState>();
const FIELDS=['id','profile','tenant_id','corpus_id','document_id','document_generation','physical_generation','shard_id','index_fingerprint','embedding_revision','embedding_dimension',
  'content_version','chunk_index','source_manifest_digest','source_descriptor_digest','canonical_metadata_digest','trust_level','content','source','page','start_offset','end_offset','filter_metadata','row_digest','embedding'];
export class CorpusSealObserverError extends Error {
  readonly code='CORPUS_SEAL_OBSERVATION_UNAVAILABLE';
  constructor(){super('Corpus resource readback could not be completely verified.');this.name='CorpusSealObserverError';}
}

/** The index is bounded metadata, not a write/drain capability. Every source row
 * is consumed once through the existing complete frozen manifest validator. */
export async function buildCorpusSealExpectedIndex(input:{plan:CorpusShardIntentPlan;members:readonly CorpusBuildMember[];embedding:CorpusBuildEmbedding;shardId:number;
  rows:AsyncIterable<CorpusPhysicalRow>|Iterable<CorpusPhysicalRow>;signal?:AbortSignal}):Promise<CorpusSealExpectedIndex>{
  try{
    const stream=createCorpusStreamedManifest(input),descriptors:Descriptor[]=[],byId=new Map<string,Descriptor>();let descriptorBytes=0,maxEsResponseBytes=0;
    for await(const value of input.rows){checkSignal(input.signal);const row=parseCorpusPhysicalRow(value);stream.append(row);
      // The pinned SDK Query returns only {status,data}; its decoded fields_data
      // is not retained in that result. JSON bytes cover escaped scalar values;
      // add raw F32 bytes for protobuf plus bounded per-row/response envelopes.
      // Only these small upper bounds survive, never the wire rows or vectors.
      const milvusResponseBytes=Buffer.byteLength(JSON.stringify(corpusPhysicalRowToMilvus(row)),'utf8')+3072+CORPUS_SEAL_OBSERVER_LIMITS.rowEnvelopeBytes;
      const esResponseBytes=Buffer.byteLength(JSON.stringify(corpusPhysicalRowToElasticsearch(row)),'utf8')+CORPUS_SEAL_OBSERVER_LIMITS.rowEnvelopeBytes;
      if(Math.max(milvusResponseBytes,esResponseBytes)+CORPUS_SEAL_OBSERVER_LIMITS.pageEnvelopeBytes>CORPUS_SEAL_OBSERVER_LIMITS.pageBytes)throw invalid();
      maxEsResponseBytes=Math.max(maxEsResponseBytes,esResponseBytes);
      const item=Object.freeze({logicalChunkId:row.logicalChunkId,documentId:row.documentId,documentGeneration:row.documentGeneration,chunkIndex:row.chunkIndex,
        sourceDescriptorDigest:row.sourceDescriptorDigest,rowDigest:row.rowDigest,milvusResponseBytes});
      descriptorBytes+=Buffer.byteLength(JSON.stringify(item),'utf8');
      if(descriptors.length>=CORPUS_SEAL_OBSERVER_LIMITS.rows||descriptorBytes>CORPUS_SEAL_OBSERVER_LIMITS.descriptorBytes||byId.has(item.logicalChunkId))throw invalid();
      descriptors.push(item);byId.set(item.logicalChunkId,item);
    }
    checkSignal(input.signal);const manifest=stream.finish(),index=Object.freeze({profile:'corpus-seal-expectations/v1' as const,manifest,descriptorCount:descriptors.length,descriptorBytes});
    const hash=createHash('sha256');for(const item of descriptors)frame(hash,[item.documentId,item.documentGeneration,String(item.chunkIndex),item.logicalChunkId,item.sourceDescriptorDigest,item.rowDigest]);
    expectedIndexes.set(index,{descriptors:Object.freeze(descriptors),byId,digest:'sha256:'+hash.digest('hex'),maxEsResponseBytes});return index;
  }catch{throw invalid();}
}
interface ObserveInput {binding:CorpusProviderBinding;expected:CorpusSealExpectedIndex;assertCurrent?:()=>Promise<void>;signal?:AbortSignal;timeoutMs?:number}

/** Explicit Strong queries avoid the pinned SDK iterator's weaker implicit
 * count. Point reads plus exact global counts establish a visible-set bijection.
 * Hidden physical PK versions and RPC drainage still require trusted lineage. */
export async function observeCorpusMilvusSeal(input:ObserveInput&{client:CorpusSealMilvusClient}):Promise<CorpusSealReadbackObservation>{
  let stopped=false;let checkTail:Promise<void>=Promise.resolve();const actualWorks=new Set<Promise<unknown>>();
  try{
    const originalCurrent=input.assertCurrent,signal=input.signal;
    if(originalCurrent!==undefined&&typeof originalCurrent!=='function')throw invalid();
    const running=()=>{if(stopped)throw invalid();checkSignal(signal);};
    // Serialize the actual owner checks so parallel reads cannot all renew the
    // same lease. Keep the rejected tail: failed authority is never retried.
    const assertCurrent=originalCurrent===undefined?undefined:()=>{
      checkTail=checkTail.then(async()=>{running();await originalCurrent();});return checkTail;
    };
    const {binding:b,expected,state,call:boundedCall}=prepare({...input,assertCurrent},'milvus');const client=input.client;
    const call=async<T>(work:()=>Promise<T>):Promise<T>=>{
      try{return await boundedCall(()=>{
        running();const actual=Promise.resolve(work());actualWorks.add(actual);
        void actual.then(()=>{actualWorks.delete(actual);},()=>{actualWorks.delete(actual);});return actual;
      });}catch(error){stopped=true;throw error;}
    };
    if(client.config.maxRetries!==0||client.isGlobal!==false||client.channelOptions['grpc.enable_retries']!==0
      ||(client.channelPool as unknown as Record<string,unknown>).__failoverHandler!==undefined)throw invalid();
    // Identity inspection is a sequence of RPCs. A late ACK after stop must
    // settle that sequence without issuing its remaining metadata reads.
    const identityClient={
      hasCollection:(...args:Parameters<CorpusSealMilvusClient['hasCollection']>)=>{running();return client.hasCollection(...args);},
      describeCollection:(...args:Parameters<CorpusSealMilvusClient['describeCollection']>)=>{running();return client.describeCollection(...args);},
      listAliases:(...args:Parameters<CorpusSealMilvusClient['listAliases']>)=>{running();return client.listAliases(...args);},
      describeIndex:(...args:Parameters<CorpusSealMilvusClient['describeIndex']>)=>{running();return client.describeIndex(...args);},
    };
    const identity=await call(()=>inspectCorpusMilvusSealIdentity(identityClient,b));
    const count=async()=>{const response=await call(()=>client.query({collection_name:b.reservedName,consistency_level:ConsistencyLevelEnum.Strong,
      output_fields:['count(*)'],filter:'',timeout:input.timeoutMs??30000}));const data=milvusData(response);
      if(data.length!==1||integer(object(data[0])['count(*)'])!==expected.descriptorCount)throw invalid();};
    await count();const seen=new Set<string>();
    for(let offset=0;offset<state.descriptors.length;){
      const wave:Descriptor[][]=[];
      while(wave.length<4&&offset<state.descriptors.length){
        const batch:Descriptor[]=[];let bytes=CORPUS_SEAL_OBSERVER_LIMITS.pageEnvelopeBytes;
        while(batch.length<CORPUS_SEAL_OBSERVER_LIMITS.pageRows&&offset+batch.length<state.descriptors.length){
          const next=state.descriptors[offset+batch.length];if(bytes+next.milvusResponseBytes>CORPUS_SEAL_OBSERVER_LIMITS.pageBytes)break;
          batch.push(next);bytes+=next.milvusResponseBytes;
        }
        if(!batch.length)throw invalid();offset+=batch.length;wave.push(batch);
      }
      // Each task returns only completion. Do not retain a wave of wire rows
      // or let a fast batch begin the next wave before every peer has settled.
      const results=await Promise.allSettled(wave.map(async batch=>{
        try{
          running();const group=new Set(batch.map(item=>item.logicalChunkId));
          const response=await call(()=>client.query({collection_name:b.reservedName,consistency_level:ConsistencyLevelEnum.Strong,output_fields:FIELDS,
            filter:'id in '+JSON.stringify([...group]),limit:batch.length,timeout:input.timeoutMs??30000}));
          const rows=milvusData(response);if(rows.length!==batch.length)throw invalid();
          for(const value of rows){const row=corpusPhysicalRowFromMilvus(value);if(!group.delete(row.logicalChunkId))throw invalid();accept(row,b,state,seen);}
          if(group.size)throw invalid();
        }catch{stopped=true;throw invalid();}
      }));
      if(results.some(result=>result.status==='rejected'))throw invalid();
    }
    if(seen.size!==expected.descriptorCount)throw invalid();await count();const after=await call(()=>inspectCorpusMilvusSealIdentity(identityClient,b));
    if(after.resourceId!==identity.resourceId||after.schemaDigest!==identity.schemaDigest)throw invalid();
    return receipt(b,expected,state,identity.schemaDigest,seen.size);
  }catch{stopped=true;throw invalid();}
  finally{
    stopped=true;
    // A timeout/abort race is not a native ACK. Keep the real work and owner
    // callback promises alive until drained before the service retires actors.
    await Promise.allSettled([checkTail,...actualWorks]);
  }
}

/** One match-all PIT reads every visible document; a clean result is data, not
 * proof that an old writer or an unacknowledged mutation has drained. */
export async function observeCorpusElasticsearchSeal(input:ObserveInput&{client:CorpusSealElasticsearchClient}):Promise<CorpusSealReadbackObservation>{
  let pitId:string|undefined,failed=false;
  try{
    const {binding:b,expected,state,call,signal}=prepare(input,'elasticsearch'),client=input.client;
    const keys=Object.getOwnPropertySymbols(client.transport).filter(key=>key.description==='max retries');
    if(keys.length!==1||(client.transport as unknown as Record<symbol,unknown>)[keys[0]]!==0)throw invalid();
    const identity=await call(()=>inspectCorpusElasticsearchSealIdentity(client,b,signal));
    const opened=object(await call(()=>client.openPointInTime({index:b.reservedName,keep_alive:'1m',allow_partial_search_results:false},{signal,maxRetries:0})));
    pitId=text(opened.id,65536);if(object(opened._shards).failed!==0)throw invalid();
    const pageRows=Math.min(CORPUS_SEAL_OBSERVER_LIMITS.pageRows,Math.floor((CORPUS_SEAL_OBSERVER_LIMITS.pageBytes-CORPUS_SEAL_OBSERVER_LIMITS.pageEnvelopeBytes)/state.maxEsResponseBytes));
    if(!Number.isSafeInteger(pageRows)||pageRows<1)throw invalid();const seen=new Set<string>();let after:[string,number]|undefined;
    while(seen.size<expected.descriptorCount){
      const size=Math.min(pageRows,expected.descriptorCount-seen.size);
      const raw=await call(()=>client.search({pit:{id:pitId!,keep_alive:'1m'},size,track_total_hits:true,query:{match_all:{}},
        sort:[{id:'asc'},{_shard_doc:'asc'}],...(after?{search_after:after}:{})},{signal,maxRetries:0}),value=>{const descriptor=Object.getOwnPropertyDescriptor(object(value),'pit_id');
        if(descriptor&&Object.hasOwn(descriptor,'value'))pitId=text(descriptor.value,65536);});
      const response=object(raw);pitId=text(response.pit_id,65536);
      const hits=object(response.hits),total=object(hits.total),items=hits.hits;
      if(response.timed_out!==false||object(response._shards).failed!==0||total.relation!=='eq'||typeof total.value!=='number'||integer(total.value)!==expected.descriptorCount
        ||!Array.isArray(items)||items.length<1||items.length>size)throw invalid();
      for(const value of items){const hit=object(value),row=corpusPhysicalRowFromElasticsearch(hit._source);
        if(hit._index!==b.reservedName||hit._id!==row.logicalChunkId||!Array.isArray(hit.sort)||hit.sort.length!==2||hit.sort[0]!==row.logicalChunkId
          ||typeof hit.sort[1]!=='number'||integer(hit.sort[1])===null||after&&compareCorpusBuildDocumentIds(row.logicalChunkId,after[0])<=0)throw invalid();
        accept(row,b,state,seen);after=[row.logicalChunkId,Number(hit.sort[1])];
      }
    }
    const finalIdentity=await call(()=>inspectCorpusElasticsearchSealIdentity(client,b,signal));
    if(finalIdentity.resourceId!==identity.resourceId||finalIdentity.schemaDigest!==identity.schemaDigest)throw invalid();
    return receipt(b,expected,state,identity.schemaDigest,seen.size);
  }catch{failed=true;throw invalid();}
  finally{if(pitId){try{const closed=object(copyCorpusDispatchData(await bounded(()=>input.client.closePointInTime({id:pitId!},{maxRetries:0}),input.timeoutMs??30000),1024*1024));
      if(closed.succeeded!==true)throw invalid();}catch{if(!failed)throw invalid();}}}
}

function prepare(input:ObserveInput,provider:CorpusProvider){
  const state=input.expected&&typeof input.expected==='object'?expectedIndexes.get(input.expected):undefined;if(!state)throw invalid();
  const binding=copyCorpusDispatchData(input.binding),manifest=input.expected.manifest;
  createCorpusProviderCommand({binding,sequence:1,kind:'create',rows:[]},1);
  if(binding.provider!==provider||binding.resourceId===null||binding.requestId!==manifest.requestId||binding.tenantId!==manifest.tenantId||binding.corpusId!==manifest.corpusId
    ||binding.buildFence!==manifest.buildFence||binding.attemptId!==manifest.attemptId||binding.planDigest!==manifest.planDigest||binding.snapshotDigest!==manifest.snapshotDigest
    ||binding.indexFingerprint!==manifest.indexFingerprint||binding.shardId!==manifest.shardId||binding.physicalGeneration!==manifest.physicalGeneration)throw invalid();
  const timeout=input.timeoutMs??30000;if(!Number.isSafeInteger(timeout)||timeout<1||timeout>30000||input.assertCurrent!==undefined&&typeof input.assertCurrent!=='function')throw invalid();
  const signal=input.signal??new AbortController().signal;
  const call=async<T>(work:()=>Promise<T>,beforeCopy?:(result:T)=>void):Promise<T>=>{
    checkSignal(signal);if(input.assertCurrent)await bounded(input.assertCurrent,timeout,signal);checkSignal(signal);
    const result=await bounded(work,timeout,signal);beforeCopy?.(result);const copied=copyCorpusDispatchData(result,CORPUS_SEAL_OBSERVER_LIMITS.pageBytes);
    if(input.assertCurrent)await bounded(input.assertCurrent,timeout,signal);checkSignal(signal);return copied;
  };
  return {binding:Object.freeze(binding),expected:input.expected,state,call,signal};
}
function accept(row:CorpusPhysicalRow,b:CorpusProviderBinding,state:ExpectedState,seen:Set<string>){
  const descriptor=state.byId.get(row.logicalChunkId);
  if(!descriptor||seen.has(row.logicalChunkId)||row.tenantId!==b.tenantId||row.corpusId!==b.corpusId||row.shardId!==b.shardId||row.physicalGeneration!==b.physicalGeneration
    ||row.indexFingerprint!==b.indexFingerprint||row.documentId!==descriptor.documentId||row.documentGeneration!==descriptor.documentGeneration
    ||row.chunkIndex!==descriptor.chunkIndex||row.sourceDescriptorDigest!==descriptor.sourceDescriptorDigest||row.rowDigest!==descriptor.rowDigest)throw invalid();
  seen.add(row.logicalChunkId);
}
function receipt(binding:CorpusProviderBinding,expected:CorpusSealExpectedIndex,state:ExpectedState,schemaDigest:string,rowCount:number):CorpusSealReadbackObservation {
  if(rowCount!==expected.descriptorCount)throw invalid();
  const readbackDigest=corpusBuildFrameHash(['corpus-seal-readback/v1',binding.provider,binding.operationId,binding.backendId,binding.backendIdentity,binding.resourceId!,
    binding.ownerMarker,binding.planDigest,binding.physicalGeneration,expected.manifest.manifestDigest,String(rowCount),state.digest,schemaDigest]);
  return Object.freeze({profile:'corpus-seal-observation/v1',provider:binding.provider,binding,manifestDigest:expected.manifest.manifestDigest,rowCount,
    descriptorBytes:expected.descriptorBytes,schemaDigest,readbackDigest,productionAuthorized:false,writerDrained:false});
}
function milvusData(value:unknown):unknown[]{const row=object(value),status=object(row.status);
  if(status.error_code!=='Success'||status.code!==undefined&&status.code!==0||!Array.isArray(row.data))throw invalid();return row.data;}
function object(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value)||types.isProxy(value))throw invalid();
  const proto=Object.getPrototypeOf(value);if(proto!==Object.prototype&&proto!==null)throw invalid();
  const descriptors=Object.getOwnPropertyDescriptors(value);
  if(Object.getOwnPropertySymbols(value).length||Object.values(descriptors).some(item=>!Object.hasOwn(item,'value')||!item.enumerable))throw invalid();
  return value as Record<string,unknown>;
}
function integer(value:unknown):number|null {if(typeof value==='string'){if(!/^(0|[1-9][0-9]*)$/.test(value))return null;value=Number(value);}return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;}
function text(value:unknown,max:number):string{if(typeof value!=='string'||!value||Buffer.byteLength(value,'utf8')>max||/[\u0000-\u001f\u007f]/.test(value))throw invalid();return value;}
function checkSignal(signal?:AbortSignal){if(signal?.aborted)throw invalid();}
function frame(digest:ReturnType<typeof createHash>,values:readonly string[]){for(const value of values){const bytes=Buffer.from(value,'utf8'),length=Buffer.allocUnsafe(4);length.writeUInt32BE(bytes.length);digest.update(length).update(bytes);}}
async function bounded<T>(work:()=>Promise<T>,timeoutMs:number,signal?:AbortSignal):Promise<T>{let timer:ReturnType<typeof setTimeout>|undefined,onAbort:(()=>void)|undefined;
  try{return await Promise.race([Promise.resolve().then(work),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(invalid()),timeoutMs);if(signal){onAbort=()=>reject(invalid());signal.addEventListener('abort',onAbort,{once:true});if(signal.aborted)onAbort();}})]);}
  finally{if(timer)clearTimeout(timer);if(onAbort)signal?.removeEventListener('abort',onAbort);}}
function invalid(){return new CorpusSealObserverError();}
