import {createHash,type Hash} from 'node:crypto';
import {types} from 'node:util';
import {canonicalJson} from '../rag/eval/canonical-json';
import type {MetadataField} from '../knowledge/config-schema';
import type {RagTrustLevel} from '../security/retrieval-scope';
import {parseDocumentMetadata,type DocumentMetadata} from './document-metadata';
import {createPublicationChunk} from './milvus-publication-generation';
import {decodePreparedPublicationChunk,type DecodedPreparedPublicationChunk} from './prepared-publication-chunk';
import {corpusBuildFrameHash,corpusBuildShardId,parseCorpusBuildMember,type CorpusBuildEmbedding,type CorpusBuildMember,type CorpusBuildScope} from './corpus-build-protocol';
import {parseCorpusShardIntentPlan,type CorpusShardIntentPlan} from './corpus-shard-intents';

export interface CorpusPreparedSource {originalName:string;sourceKind:string;documentMetadata:DocumentMetadata}
export interface CorpusPhysicalFilterMetadata {
  filename:string;file_type:string;uploaded_at:string;page_number:number|null;custom:DocumentMetadata;
}
export interface CorpusPhysicalRow {
  profile:'corpus-physical-row/v1';tenantId:string;corpusId:string;shardId:number;physicalGeneration:string;
  indexFingerprint:string;embeddingRevision:string;embeddingDimension:768;
  documentId:string;documentGeneration:string;contentVersion:string;chunkIndex:number;logicalChunkId:string;
  sourceManifestDigest:string;sourceDescriptorDigest:string;canonicalMetadataDigest:string;
  trustLevel:RagTrustLevel;content:string;embeddingBase64:string;source:string|null;page:number|null;
  startOffset:number|null;endOffset:number|null;filterMetadata:CorpusPhysicalFilterMetadata;rowDigest:string;
}
export interface CorpusPhysicalSourceRow {
  member:CorpusBuildMember;source:CorpusPreparedSource;sourceCreatedAt:string;
  payload:unknown;sourceDescriptorDigest:string;logicalChunkId:string;
}
export interface CorpusPhysicalRowBinding {
  scope:CorpusBuildScope;shardId:number;physicalGeneration:string;indexFingerprint:string;embedding:CorpusBuildEmbedding;
}
export const CORPUS_PHYSICAL_ROW_LIMITS=Object.freeze({rowBytes:512*1024,frameFieldBytes:256*1024,dimension:768});
const ROW_FIELDS=['profile','tenantId','corpusId','shardId','physicalGeneration','indexFingerprint','embeddingRevision','embeddingDimension',
  'documentId','documentGeneration','contentVersion','chunkIndex','logicalChunkId','sourceManifestDigest','sourceDescriptorDigest','canonicalMetadataDigest',
  'trustLevel','content','embeddingBase64','source','page','startOffset','endOffset','filterMetadata'] as const;
const SHA=/^sha256:[a-f0-9]{64}$/;
const SCOPE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID_V4=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TRUST=['trusted','reviewed','external','quarantined'];
const validatedRows=new WeakSet<object>();

/** Only immutable source metadata is projected; storage/lifecycle envelopes and
 * opaque per-chunk metadata never become provider filter fields. */
export function parseCorpusPreparedSource(value:unknown,metadataFields?:readonly MetadataField[]):CorpusPreparedSource {
  try {
    const source=closed(JSON.parse(canonicalJson(value)),['originalName','sourceKind','documentMetadata']);
    return freeze({originalName:text(source.originalName,512),sourceKind:text(source.sourceKind,64),documentMetadata:parseDocumentMetadata(source.documentMetadata,metadataFields)});
  }catch{throw invalid();}
}

/** Compatibility uses the existing constructor, including its 256 UTF8-byte
 * document ID limit. Wider foundation IDs have no supported legacy logical ID.
 * Decimal bigint identities also fail before any lossy conversion. */
export function corpusPreparedLogicalChunkId(scope:CorpusBuildScope,member:CorpusBuildMember,chunk:DecodedPreparedPublicationChunk):string {
  const generation=safeGeneration(member.documentGeneration);
  return createPublicationChunk({...scope,enforceIsolation:true,allowedTrustLevels:[chunk.descriptor.trustLevel]},
    {documentId:member.documentId,generation,documentVersion:member.contentVersion,trustLevel:chunk.descriptor.trustLevel,
      chunkIndex:chunk.chunkIndex,content:chunk.content,embedding:[...chunk.vector]},chunk.vector.length).id;
}

/** Constructs a data record, never a provider grant, journal receipt or seal. */
export function createCorpusPhysicalRow(input:{plan:CorpusShardIntentPlan;embedding:CorpusBuildEmbedding;shardId:number;row:CorpusPhysicalSourceRow;metadataFields?:readonly MetadataField[]}):CorpusPhysicalRow {
  try {
    const plan=parseCorpusShardIntentPlan(JSON.parse(canonicalJson(input.plan)),{scope:input.plan,requestId:input.plan.requestId},input.plan.buildFence);
    const embedding=parseCorpusPhysicalEmbedding(input.embedding,plan),shardId=integer(input.shardId,0,7),shard=plan.shards[shardId];
    if(!shard.physicalGeneration)throw invalid();
    return createCorpusPhysicalRowFromBinding({binding:{scope:{tenantId:plan.tenantId,corpusId:plan.corpusId},shardId,
      physicalGeneration:shard.physicalGeneration,indexFingerprint:plan.indexFingerprint,embedding},row:input.row,metadataFields:input.metadataFields});
  }catch{throw invalid();}
}

/** Reconstructs data from a caller-verified binding; it issues no source, root or
 * plan authority. Reused shards must bind their actual root physical generation. */
export function createCorpusPhysicalRowFromBinding(input:{binding:CorpusPhysicalRowBinding;row:CorpusPhysicalSourceRow;metadataFields?:readonly MetadataField[]}):CorpusPhysicalRow {
  try {
    const args=closed(input,['binding','row'],['metadataFields']);
    const binding=closed(args.binding,['scope','shardId','physicalGeneration','indexFingerprint','embedding']);
    const scope=closed(binding.scope,['tenantId','corpusId']),tenantId=text(scope.tenantId,128),corpusId=text(scope.corpusId,128);
    const shardId=integer(binding.shardId,0,7),physicalGeneration=text(binding.physicalGeneration,36),indexFingerprint=hash(binding.indexFingerprint);
    if(!SCOPE.test(tenantId)||!SCOPE.test(corpusId)||!UUID_V4.test(physicalGeneration))throw invalid();
    const embedding=parseCorpusPhysicalEmbedding(binding.embedding);
    // Each field keeps its own existing budget; the source-row envelope can be
    // larger than canonicalJson's unrelated 256KiB object limit.
    const supplied=closed(args.row,['member','source','sourceCreatedAt','payload','sourceDescriptorDigest','logicalChunkId']);
    const member=parseCorpusBuildMember(JSON.parse(canonicalJson(supplied.member)));
    if(member.shardId!==shardId)throw invalid();
    const source=parseCorpusPreparedSource(supplied.source,input.metadataFields);
    const payload=JSON.parse(canonicalJson(supplied.payload)) as Record<string,unknown>;
    const decoded=decodePreparedPublicationChunk({payload,chunkIndex:integer(payload.chunkIndex,0,member.chunkCount-1),dimension:embedding.dimension,
      sourceDescriptorDigest:hash(supplied.sourceDescriptorDigest)});
    const logicalChunkId=corpusPreparedLogicalChunkId({tenantId,corpusId},member,decoded);
    if(logicalChunkId!==supplied.logicalChunkId)throw invalid();
    const descriptor=decoded.descriptor;
    const body:Omit<CorpusPhysicalRow,'rowDigest'>={profile:'corpus-physical-row/v1',tenantId,corpusId,shardId,
      physicalGeneration,indexFingerprint,embeddingRevision:embedding.revision,embeddingDimension:768,
      documentId:member.documentId,documentGeneration:member.documentGeneration,contentVersion:member.contentVersion,chunkIndex:decoded.chunkIndex,logicalChunkId,
      sourceManifestDigest:member.manifestDigest,sourceDescriptorDigest:hash(supplied.sourceDescriptorDigest),canonicalMetadataDigest:member.canonicalMetadataDigest,
      trustLevel:descriptor.trustLevel,content:decoded.content,embeddingBase64:decoded.embeddingBase64,source:descriptor.source,page:descriptor.page,
      startOffset:descriptor.startOffset??null,endOffset:descriptor.endOffset??null,
      filterMetadata:{filename:source.originalName,file_type:source.sourceKind,uploaded_at:timestamp(supplied.sourceCreatedAt),page_number:descriptor.page,custom:source.documentMetadata}};
    return parseCorpusPhysicalRow({...body,rowDigest:computeCorpusPhysicalRowDigest(body)},input.metadataFields);
  }catch{throw invalid();}
}

/** Checks the wire payload/digest, not its provenance. Consumers still bind it to
 * an authoritative feed and a complete frozen plan before any external operation. */
export function parseCorpusPhysicalRow(value:unknown,metadataFields?:readonly MetadataField[]):CorpusPhysicalRow {
  try {
    // Only this parser's detached, deeply frozen output can skip repeated data
    // validation. Explicit schemas and all source/owner authority remain live.
    if(metadataFields===undefined&&value!==null&&typeof value==='object'&&validatedRows.has(value))return value as CorpusPhysicalRow;
    const input=closed(value,[...ROW_FIELDS,'rowDigest']);
    // Canonicalize bounded fields separately: a shard, or even a large row, must
    // not be squeezed through the unrelated 256KiB canonical-object limit.
    const canonicalFields=Object.fromEntries([...ROW_FIELDS,'rowDigest'].map(key=>[key,canonicalJson(input[key])]));
    const row=Object.fromEntries(Object.entries(canonicalFields).map(([key,encoded])=>[key,JSON.parse(encoded)])) as unknown as CorpusPhysicalRow;
    if(row.profile!=='corpus-physical-row/v1'||!SCOPE.test(text(row.tenantId,128))||!SCOPE.test(text(row.corpusId,128))
      ||!UUID_V4.test(text(row.physicalGeneration,36))||row.embeddingDimension!==768||!TRUST.includes(row.trustLevel))throw invalid();
    const shardId=integer(row.shardId,0,7);
    if(corpusBuildShardId(row.documentId)!==shardId)throw invalid();
    const generation=safeGeneration(row.documentGeneration),chunkIndex=integer(row.chunkIndex,0,999);
    for(const key of ['contentVersion','sourceManifestDigest','sourceDescriptorDigest','canonicalMetadataDigest','indexFingerprint','embeddingRevision','rowDigest'] as const)hash(row[key]);
    if(typeof row.content!=='string'||!row.content.trim()||Buffer.byteLength(row.content,'utf8')>65000)throw invalid();
    if(row.source!==null)text(row.source,8000);
    if(row.page!==null)integer(row.page,0,Number.MAX_SAFE_INTEGER);
    if(row.startOffset===null?row.endOffset!==null:integer(row.endOffset,0,Number.MAX_SAFE_INTEGER)<integer(row.startOffset,0,Number.MAX_SAFE_INTEGER))throw invalid();
    const filter=closed(row.filterMetadata,['filename','file_type','uploaded_at','page_number','custom']);
    text(filter.filename,512);text(filter.file_type,64);
    if(timestamp(filter.uploaded_at)!==filter.uploaded_at||filter.page_number!==row.page)throw invalid();
    row.filterMetadata.custom=parseDocumentMetadata(filter.custom,metadataFields);
    if(typeof row.embeddingBase64!=='string')throw invalid();
    const bytes=Buffer.from(row.embeddingBase64,'base64');
    if(bytes.length!==768*4||bytes.toString('base64')!==row.embeddingBase64)throw invalid();
    const vector=Array.from({length:768},(_,index)=>bytes.readFloatLE(index*4));
    if(vector.some(value=>!Number.isFinite(value)))throw invalid();
    const logical=createPublicationChunk({tenantId:row.tenantId,corpusId:row.corpusId,enforceIsolation:true,allowedTrustLevels:[row.trustLevel]},
      {documentId:row.documentId,generation,documentVersion:row.contentVersion,trustLevel:row.trustLevel,chunkIndex,content:row.content,embedding:vector},768).id;
    if(logical!==row.logicalChunkId)throw invalid();
    // Reuse only this call's detached snapshot. Metadata is validated against
    // the current schema above, so its final value must be encoded again.
    canonicalFields.filterMetadata=canonicalJson(row.filterMetadata);
    if(physicalRowDigest(key=>canonicalFields[key])!==row.rowDigest||Buffer.byteLength(JSON.stringify(row),'utf8')>CORPUS_PHYSICAL_ROW_LIMITS.rowBytes)throw invalid();
    const parsed=freeze(row);validatedRows.add(parsed);return parsed;
  }catch{throw invalid();}
}

/** Deterministic independent digest; does not assert that its input is an admitted row. */
export function computeCorpusPhysicalRowDigest(value:Omit<CorpusPhysicalRow,'rowDigest'>):string {
  const body=closed(value,ROW_FIELDS);return physicalRowDigest(key=>canonicalJson(body[key]));
}
function physicalRowDigest(encode:(key:typeof ROW_FIELDS[number])=>string):string {
  const digest=createHash('sha256');let bytes=0;
  for(const key of ROW_FIELDS)bytes+=updateCorpusProtocolFrames(digest,[key,encode(key)]);
  if(bytes>CORPUS_PHYSICAL_ROW_LIMITS.rowBytes)throw invalid();
  return 'sha256:'+digest.digest('hex');
}

/** Length framing is shared with streamed manifests; callers supply a separate
 * domain/profile and maintain their own cumulative byte budget. */
export function updateCorpusProtocolFrames(digest:Hash,values:readonly string[]):number {
  let total=0;
  for(const value of values){
    if(typeof value!=='string')throw invalid();
    const bytes=Buffer.from(value,'utf8');if(bytes.length>CORPUS_PHYSICAL_ROW_LIMITS.frameFieldBytes||bytes.toString('utf8')!==value)throw invalid();
    const length=Buffer.allocUnsafe(4);length.writeUInt32BE(bytes.length);digest.update(length).update(bytes);total+=4+bytes.length;
  }
  return total;
}

export function parseCorpusPhysicalEmbedding(value:unknown,plan?:CorpusShardIntentPlan):CorpusBuildEmbedding {
  const row=closed(JSON.parse(canonicalJson(value)),['provider','model','revision','dimension','indexSchema']);
  if(typeof row.provider!=='string'||!['ollama','openai','siliconflow','custom'].includes(row.provider)||row.dimension!==768||row.indexSchema!=='milvus-publication/v1')throw invalid();
  const embedding:CorpusBuildEmbedding={provider:row.provider as CorpusBuildEmbedding['provider'],model:text(row.model,256),revision:hash(row.revision),dimension:768,indexSchema:'milvus-publication/v1'};
  if(plan){
    const expected=corpusBuildFrameHash(['corpus-build/layout/v1',plan.hashProfile,'8',embedding.provider,embedding.model,embedding.revision,String(embedding.dimension),embedding.indexSchema,
      plan.indexFingerprint,plan.memberDigest,...plan.shards.flatMap(shard=>[String(shard.shardId),String(shard.documentCount),String(shard.chunkCount)])]);
    if(expected!==plan.layoutDigest)throw invalid();
  }
  return freeze(embedding);
}
function closed(value:unknown,fields:readonly string[],optionalFields:readonly string[]=[]):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value)||types.isProxy(value))throw invalid();
  const prototype=Object.getPrototypeOf(value);if(prototype!==Object.prototype&&prototype!==null)throw invalid();
  const descriptors=Object.getOwnPropertyDescriptors(value);
  const expected=[...fields,...optionalFields.filter(field=>Object.hasOwn(descriptors,field))];
  if(Reflect.ownKeys(value).length!==expected.length||Object.keys(descriptors).sort().join(',')!==expected.sort().join(',')
    ||Object.values(descriptors).some(item=>!Object.hasOwn(item,'value')||!item.enumerable))throw invalid();
  return value as Record<string,unknown>;
}
function safeGeneration(value:unknown):number{
  if(typeof value!=='string'||!/^([1-9][0-9]{0,18})$/.test(value)||BigInt(value)>BigInt(Number.MAX_SAFE_INTEGER))throw invalid();return Number(value);
}
function integer(value:unknown,min:number,max:number):number{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw invalid();return value;}
function hash(value:unknown):string{if(typeof value!=='string'||!SHA.test(value))throw invalid();return value;}
function text(value:unknown,max:number):string{if(typeof value!=='string'||!value||value!==value.trim()||Buffer.byteLength(value,'utf8')>max||/[\u0000-\u001f\u007f]/.test(value)||Buffer.from(value,'utf8').toString('utf8')!==value)throw invalid();return value;}
function timestamp(value:unknown):string{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value)||value.startsWith('0000'))throw invalid();
  const date=new Date(value);if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,19)!==value.slice(0,19))throw invalid();return date.toISOString();
}
function freeze<T>(value:T):T{if(value&&typeof value==='object'){Object.freeze(value);for(const child of Object.values(value))freeze(child);}return value;}
function invalid():Error{return new Error('Invalid corpus physical row protocol.');}
