import {createHash} from 'node:crypto';

export interface CorpusBuildScope {tenantId:string;corpusId:string}
export interface CorpusBuildEmbedding {provider:'ollama'|'openai'|'siliconflow'|'custom';model:string;revision:string;dimension:768;indexSchema:'milvus-publication/v1'}
export interface CorpusBuildMember {
  documentId:string;documentGeneration:string;headRevision:string;assetId:string;assetRevision:string;
  contentVersion:string;manifestDigest:string;canonicalMetadataDigest:string;chunkCount:number;shardId:number;
  sourceBytes:string;metadataBytes:string;preparedPayloadBytes:string;manifestBytes:string;
}
export interface CorpusBuildShard {shardId:number;documentCount:number;chunkCount:number}
export interface CorpusBuildReceipt extends CorpusBuildScope {
  profile:'corpus-build-foundation/v1';requestId:string;state:'pending'|'building'|'abandoned';
  layoutMode:'document';activeRootId:null;providerDispatchAllowed:false;physicalDeletionAuthorized:false;
  configHeadVersion:string;configRevision:string;configDigest:string;indexFingerprint:string;embedding:CorpusBuildEmbedding;
  hashProfile:'sha256-docid/v1';shardCount:8;memberDigest:string;sourceFingerprint:string;layoutDigest:string;snapshotDigest:string;
  documentCount:number;chunkCount:number;sourceBytes:string;metadataBytes:string;preparedPayloadBytes:string;manifestBytes:string;
  shards:CorpusBuildShard[];fence:string;leaseExpiresAt:string|null;
}
export interface CorpusBuildLeaseReceipt {receipt:CorpusBuildReceipt;lease:{token:string;fence:string;expiresAt:string}}
export interface CorpusBuildMemberPage {items:CorpusBuildMember[];nextAfter:string|null}
export interface CorpusBuildBinding {scope:CorpusBuildScope;requestId:string}
export const CORPUS_BUILD_LIMITS=Object.freeze({documents:1000,chunks:100000,shardChunks:13500,dimension:768,
  sourcePerDocument:50*1024*1024,metadataPerDocument:64*1024,manifestPerDocument:256*1024,
  sourceBytes:8*1024*1024*1024,metadataBytes:32*1024*1024,preparedPayloadBytes:2*1024*1024*1024,manifestBytes:64*1024*1024,dtoBytes:1024*1024});
export const CORPUS_BUILD_MEMBER_FIELDS=Object.freeze(['documentId','documentGeneration','headRevision','assetId','assetRevision','contentVersion',
  'manifestDigest','canonicalMetadataDigest','chunkCount','shardId','sourceBytes','metadataBytes','preparedPayloadBytes','manifestBytes'] as const);
const RECEIPT_FIELDS=['profile','requestId','tenantId','corpusId','state','layoutMode','activeRootId','providerDispatchAllowed','physicalDeletionAuthorized',
  'configHeadVersion','configRevision','configDigest','indexFingerprint','embedding','hashProfile','shardCount','memberDigest','sourceFingerprint','layoutDigest',
  'snapshotDigest','documentCount','chunkCount','sourceBytes','metadataBytes','preparedPayloadBytes','manifestBytes','shards','fence','leaseExpiresAt'];
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA=/^sha256:[a-f0-9]{64}$/;
const MAX=BigInt('9223372036854775807');

/** Matches the frozen prototype byte-for-byte; the NUL is binary framing. */
export function corpusBuildShardId(documentId:string):number {
  text(documentId,256);
  return createHash('sha256').update('index-layout/shard/v1\0','utf8').update(documentId,'utf8').digest().readUInt32BE(0)%8;
}
export function corpusBuildFrameHash(values:readonly string[]):string {
  if(!Array.isArray(values)||values.length>15000)throw invalid();
  const digest=createHash('sha256');let total=0;
  for(const value of values){if(typeof value!=='string')throw invalid();const bytes=Buffer.from(value,'utf8');
    // Supported fields are bounded source identifiers/digests, never content or metadata bodies.
    total+=4+bytes.length;if(bytes.length>4096||total>CORPUS_BUILD_LIMITS.dtoBytes)throw invalid();const size=Buffer.allocUnsafe(4);size.writeUInt32BE(bytes.length);digest.update(size).update(bytes);}
  return 'sha256:'+digest.digest('hex');
}
export function compareCorpusBuildDocumentIds(left:string,right:string):number {return Buffer.compare(Buffer.from(left,'utf8'),Buffer.from(right,'utf8'));}
export function corpusBuildMemberDigest(members:readonly CorpusBuildMember[]):string {
  return corpusBuildFrameHash(['corpus-build/members/v1',String(members.length),...members.flatMap(member=>CORPUS_BUILD_MEMBER_FIELDS.map(field=>String(member[field])))]);
}
type DigestFacts=Pick<CorpusBuildReceipt,'tenantId'|'corpusId'|'configHeadVersion'|'configRevision'|'configDigest'|'indexFingerprint'|'embedding'|'hashProfile'|
  'memberDigest'|'documentCount'|'chunkCount'|'sourceBytes'|'metadataBytes'|'preparedPayloadBytes'|'manifestBytes'|'shards'>;
export function computeCorpusBuildDigests(facts:DigestFacts){
  const sourceFingerprint=corpusBuildFrameHash(['corpus-build/source/v1',facts.tenantId,facts.corpusId,facts.configHeadVersion,facts.configRevision,facts.configDigest,facts.indexFingerprint,facts.memberDigest]);
  const embedding=facts.embedding;
  const layoutDigest=corpusBuildFrameHash(['corpus-build/layout/v1',facts.hashProfile,'8',embedding.provider,embedding.model,embedding.revision,String(embedding.dimension),embedding.indexSchema,
    facts.indexFingerprint,facts.memberDigest,...facts.shards.flatMap(shard=>[String(shard.shardId),String(shard.documentCount),String(shard.chunkCount)])]);
  const snapshotDigest=corpusBuildFrameHash(['corpus-build/snapshot/v1',facts.tenantId,facts.corpusId,facts.configHeadVersion,facts.configRevision,facts.configDigest,facts.indexFingerprint,
    facts.memberDigest,sourceFingerprint,layoutDigest,String(facts.documentCount),String(facts.chunkCount),facts.sourceBytes,facts.metadataBytes,facts.preparedPayloadBytes,facts.manifestBytes]);
  return {sourceFingerprint,layoutDigest,snapshotDigest};
}
export function summarizeCorpusBuildMembers(values:readonly CorpusBuildMember[]){
  if(!Array.isArray(values)||!values.length||values.length>CORPUS_BUILD_LIMITS.documents)throw invalid();
  const members=values.map(parseCorpusBuildMember);assertMemberOrder(members);
  const shards=Array.from({length:8},(_,shardId)=>({shardId,documentCount:0,chunkCount:0}));
  let chunkCount=0;const totals={sourceBytes:BigInt(0),metadataBytes:BigInt(0),preparedPayloadBytes:BigInt(0),manifestBytes:BigInt(0)};
  for(const member of members){chunkCount+=member.chunkCount;const shard=shards[member.shardId];shard.documentCount++;shard.chunkCount+=member.chunkCount;
    for(const key of Object.keys(totals)as(keyof typeof totals)[])totals[key]+=BigInt(member[key]);}
  if(chunkCount>CORPUS_BUILD_LIMITS.chunks||shards.some(shard=>shard.chunkCount>CORPUS_BUILD_LIMITS.shardChunks))throw invalid();
  for(const key of Object.keys(totals)as(keyof typeof totals)[])if(totals[key]>BigInt(CORPUS_BUILD_LIMITS[key]))throw invalid();
  dtoBudget(members);
  return {documentCount:members.length,chunkCount,shards,sourceBytes:totals.sourceBytes.toString(),metadataBytes:totals.metadataBytes.toString(),preparedPayloadBytes:totals.preparedPayloadBytes.toString(),manifestBytes:totals.manifestBytes.toString(),memberDigest:corpusBuildMemberDigest(members)};
}
export function parseCorpusBuildMember(value:unknown):CorpusBuildMember {
  const row=closed(value,CORPUS_BUILD_MEMBER_FIELDS);
  const documentId=text(row.documentId,256),shardId=integer(row.shardId,0,7);
  if(shardId!==corpusBuildShardId(documentId))throw invalid();
  return Object.freeze({documentId,documentGeneration:decimal(row.documentGeneration,false),headRevision:decimal(row.headRevision,false),assetId:uuid(row.assetId),assetRevision:decimal(row.assetRevision,false),
    contentVersion:hash(row.contentVersion),manifestDigest:hash(row.manifestDigest),canonicalMetadataDigest:hash(row.canonicalMetadataDigest),chunkCount:integer(row.chunkCount,1,1000),shardId,
    sourceBytes:bytes(row.sourceBytes,CORPUS_BUILD_LIMITS.sourcePerDocument),metadataBytes:bytes(row.metadataBytes,CORPUS_BUILD_LIMITS.metadataPerDocument),preparedPayloadBytes:bytes(row.preparedPayloadBytes,CORPUS_BUILD_LIMITS.preparedPayloadBytes),manifestBytes:bytes(row.manifestBytes,CORPUS_BUILD_LIMITS.manifestPerDocument)});
}
export function parseCorpusBuildReceipt(value:unknown,binding:CorpusBuildBinding):CorpusBuildReceipt {
  const row=closed(value,RECEIPT_FIELDS);
  if(row.profile!=='corpus-build-foundation/v1'||row.layoutMode!=='document'||row.activeRootId!==null||row.providerDispatchAllowed!==false||row.physicalDeletionAuthorized!==false||row.hashProfile!=='sha256-docid/v1'||row.shardCount!==8||typeof row.state!=='string'||!['pending','building','abandoned'].includes(row.state)
    ||row.tenantId!==binding.scope.tenantId||row.corpusId!==binding.scope.corpusId||row.requestId!==binding.requestId)throw invalid();
  const embeddingRow=closed(row.embedding,['provider','model','revision','dimension','indexSchema']);
  if(!['ollama','openai','siliconflow','custom'].includes(String(embeddingRow.provider))||embeddingRow.dimension!==768||embeddingRow.indexSchema!=='milvus-publication/v1')throw invalid();
  const embedding:CorpusBuildEmbedding={provider:embeddingRow.provider as CorpusBuildEmbedding['provider'],model:text(embeddingRow.model,256),revision:hash(embeddingRow.revision),dimension:768,indexSchema:'milvus-publication/v1'};
  if(!Array.isArray(row.shards)||row.shards.length!==8)throw invalid();
  const shards=row.shards.map((value,index)=>{const shard=closed(value,['shardId','documentCount','chunkCount']);if(shard.shardId!==index)throw invalid();const documentCount=integer(shard.documentCount,0,1000),chunkCount=integer(shard.chunkCount,0,13500);if((documentCount===0)!==(chunkCount===0)||chunkCount<documentCount)throw invalid();return Object.freeze({shardId:index,documentCount,chunkCount});});
  const documentCount=integer(row.documentCount,1,1000),chunkCount=integer(row.chunkCount,documentCount,100000);
  if(shards.reduce((n,s)=>n+s.documentCount,0)!==documentCount||shards.reduce((n,s)=>n+s.chunkCount,0)!==chunkCount)throw invalid();
  const configHeadVersion=decimal(row.configHeadVersion,false),configRevision=decimal(row.configRevision,false),fence=decimal(row.fence,true);
  if(BigInt(configRevision)>BigInt(configHeadVersion))throw invalid();
  const leaseExpiresAt=row.leaseExpiresAt===null?null:timestamp(row.leaseExpiresAt);
  if(row.state==='pending'&&(fence!=='0'||leaseExpiresAt!==null)||row.state==='building'&&(fence==='0'||leaseExpiresAt===null)||row.state==='abandoned'&&(fence==='0'||leaseExpiresAt!==null))throw invalid();
  const result:CorpusBuildReceipt={profile:'corpus-build-foundation/v1',requestId:uuid(row.requestId),tenantId:binding.scope.tenantId,corpusId:binding.scope.corpusId,state:row.state as CorpusBuildReceipt['state'],layoutMode:'document',activeRootId:null,providerDispatchAllowed:false,physicalDeletionAuthorized:false,
    configHeadVersion,configRevision,configDigest:hash(row.configDigest),indexFingerprint:hash(row.indexFingerprint),embedding,hashProfile:'sha256-docid/v1',shardCount:8,memberDigest:hash(row.memberDigest),sourceFingerprint:hash(row.sourceFingerprint),layoutDigest:hash(row.layoutDigest),snapshotDigest:hash(row.snapshotDigest),
    documentCount,chunkCount,sourceBytes:bytes(row.sourceBytes,Math.min(CORPUS_BUILD_LIMITS.sourceBytes,documentCount*CORPUS_BUILD_LIMITS.sourcePerDocument)),metadataBytes:bytes(row.metadataBytes,Math.min(CORPUS_BUILD_LIMITS.metadataBytes,documentCount*CORPUS_BUILD_LIMITS.metadataPerDocument)),
    preparedPayloadBytes:bytes(row.preparedPayloadBytes,CORPUS_BUILD_LIMITS.preparedPayloadBytes),manifestBytes:bytes(row.manifestBytes,Math.min(CORPUS_BUILD_LIMITS.manifestBytes,documentCount*CORPUS_BUILD_LIMITS.manifestPerDocument)),shards,fence,leaseExpiresAt};
  const expected=computeCorpusBuildDigests(result);if(expected.sourceFingerprint!==result.sourceFingerprint||expected.layoutDigest!==result.layoutDigest||expected.snapshotDigest!==result.snapshotDigest)throw invalid();
  dtoBudget(result);return deepFreeze(result);
}
export function parseCorpusBuildLease(value:unknown,binding:CorpusBuildBinding):CorpusBuildLeaseReceipt {
  const row=closed(value,['receipt','lease']),receipt=parseCorpusBuildReceipt(row.receipt,binding),leaseRow=closed(row.lease,['token','fence','expiresAt']);
  const lease={token:uuid(leaseRow.token),fence:decimal(leaseRow.fence,false),expiresAt:timestamp(leaseRow.expiresAt)};
  if(receipt.state!=='building'||receipt.fence!==lease.fence||receipt.leaseExpiresAt!==lease.expiresAt)throw invalid();
  return deepFreeze({receipt,lease});
}
export function parseCorpusBuildMemberPage(value:unknown,input:{afterDocumentId?:string;limit?:number}={}):CorpusBuildMemberPage {
  const row=closed(value,['items','nextAfter']),limit=integer(input.limit??50,1,200),after=input.afterDocumentId===undefined?undefined:text(input.afterDocumentId,256);
  if(!Array.isArray(row.items)||row.items.length>limit)throw invalid();const items=row.items.map(parseCorpusBuildMember);assertMemberOrder(items,after);
  const nextAfter=row.nextAfter===null?null:text(row.nextAfter,256);
  if(nextAfter!==null&&(items.length!==limit||items[items.length-1]?.documentId!==nextAfter))throw invalid();
  dtoBudget(row);return deepFreeze({items,nextAfter});
}
export function verifySnapshotMembers(receipt:CorpusBuildReceipt,members:readonly CorpusBuildMember[]):true {
  const summary=summarizeCorpusBuildMembers(members);
  for(const key of ['documentCount','chunkCount','sourceBytes','metadataBytes','preparedPayloadBytes','manifestBytes','memberDigest']as const)if(receipt[key]!==summary[key])throw invalid();
  if(JSON.stringify(receipt.shards)!==JSON.stringify(summary.shards))throw invalid();return true;
}
function assertMemberOrder(items:readonly CorpusBuildMember[],after?:string){let previous=after;for(const item of items){if(previous!==undefined&&compareCorpusBuildDocumentIds(item.documentId,previous)<=0)throw invalid();previous=item.documentId;}}
function closed(value:unknown,fields:readonly string[]):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==[...fields].sort().join(','))throw invalid();return value as Record<string,unknown>;}
function text(value:unknown,max:number):string{if(typeof value!=='string'||!value||value!==value.trim()||value.length>max||/[\u0000-\u001f\u007f]/.test(value)||Buffer.from(value,'utf8').toString('utf8')!==value)throw invalid();return value;}
function hash(value:unknown):string{if(typeof value!=='string'||!SHA.test(value))throw invalid();return value;}
function uuid(value:unknown):string{if(typeof value!=='string'||!UUID.test(value))throw invalid();return value;}
function integer(value:unknown,min:number,max:number):number{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw invalid();return value;}
function decimal(value:unknown,zero:boolean):string{if(typeof value!=='string'||!(zero?/^(0|[1-9][0-9]{0,18})$/:/^[1-9][0-9]{0,18}$/).test(value)||BigInt(value)>MAX)throw invalid();return value;}
function bytes(value:unknown,max:number):string{const number=decimal(value,false);if(BigInt(number)>BigInt(max))throw invalid();return number;}
function timestamp(value:unknown):string{
  if(typeof value!=='string')throw invalid();
  // Date.parse alone accepts date-only values, local time and overflowing February dates.
  const parts=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if(!parts)throw invalid();
  const [year,month,day,hour,minute,second]=parts.slice(1,7).map(Number);
  const leap=year%4===0&&(year%100!==0||year%400===0);
  const days=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31];
  if(year<1||month<1||month>12||day<1||day>days[month-1]||hour>23||minute>59||second>59||!Number.isFinite(Date.parse(value)))throw invalid();
  return new Date(value).toISOString();
}
function dtoBudget(value:unknown){if(Buffer.byteLength(JSON.stringify(value),'utf8')>CORPUS_BUILD_LIMITS.dtoBytes)throw invalid();}
function deepFreeze<T>(value:T):T{if(value&&typeof value==='object'){Object.freeze(value);for(const child of Object.values(value))deepFreeze(child);}return value;}
function invalid(){return new Error('Invalid corpus build protocol.');}
