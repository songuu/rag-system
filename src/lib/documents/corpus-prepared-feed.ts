import {canonicalJson} from '../rag/eval/canonical-json';
import {types} from 'node:util';
import type {MetadataField} from '../knowledge/config-schema';
import {compareCorpusBuildDocumentIds,parseCorpusBuildMember,type CorpusBuildBinding,type CorpusBuildEmbedding,type CorpusBuildMember} from './corpus-build-protocol';
import {parseCorpusShardIntentPlan,type CorpusShardIntentPlan} from './corpus-shard-intents';
import {decodePreparedPublicationChunk} from './prepared-publication-chunk';
import {corpusPreparedLogicalChunkId,parseCorpusPreparedSource} from './corpus-physical-row';
import type {DocumentMetadata} from './document-metadata';

export interface CorpusPreparedPayload {chunkIndex:number;content:string;embeddingBase64:string;metadataJson:string;descriptorJson:string}
export interface CorpusPreparedSource {originalName:string;sourceKind:string;documentMetadata:DocumentMetadata}
export interface CorpusPreparedFeedRow {
  member:CorpusBuildMember;source:CorpusPreparedSource;sourceCreatedAt:string;payload:CorpusPreparedPayload;
  sourceDescriptorDigest:string;logicalChunkId:string;
}
export interface CorpusPreparedFeedCursor {
  profile:'corpus-prepared-feed-cursor/v1';requestId:string;tenantId:string;corpusId:string;buildFence:string;
  attemptId:string;planDigest:string;shardId:number;limit:number;afterDocumentId:string;afterChunkIndex:number;
}
export interface CorpusPreparedFeedContext extends CorpusBuildBinding {
  buildFence:string;shardId:number;limit:number;cursor?:CorpusPreparedFeedCursor|null;metadataFields?:readonly MetadataField[];
}
export interface CorpusPreparedFeedPage {
  profile:'corpus-prepared-feed/v1';plan:CorpusShardIntentPlan;embedding:CorpusBuildEmbedding;shardId:number;
  rows:readonly CorpusPreparedFeedRow[];nextCursor:string|null;
}
export const CORPUS_PREPARED_FEED_LIMITS=Object.freeze({defaultRows:32,maxRows:64,pageBytes:1024*1024,payloadBytes:256*1024,cursorBytes:8192});
const CURSOR_FIELDS=['profile','requestId','tenantId','corpusId','buildFence','attemptId','planDigest','shardId','limit','afterDocumentId','afterChunkIndex'];
const SHA=/^sha256:[0-9a-f]{64}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const V4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SCOPE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** A bounded ordering position, never a lease token or a provider capability. */
export function encodeCorpusPreparedFeedCursor(value:CorpusPreparedFeedCursor):string {
  const cursor=parseCursor(value),encoded=Buffer.from(canonicalJson(cursor),'utf8').toString('base64url');
  if(Buffer.byteLength(encoded,'utf8')>CORPUS_PREPARED_FEED_LIMITS.cursorBytes)throw invalid();
  return encoded;
}
export function decodeCorpusPreparedFeedCursor(value:unknown,context:Pick<CorpusPreparedFeedContext,'scope'|'requestId'|'buildFence'|'shardId'|'limit'>):CorpusPreparedFeedCursor {
  if(typeof value!=='string'||!value||value.length>CORPUS_PREPARED_FEED_LIMITS.cursorBytes||!/^[A-Za-z0-9_-]+$/.test(value))throw invalid();
  const bytes=Buffer.from(value,'base64url');
  if(bytes.toString('base64url')!==value)throw invalid();
  const encoded=bytes.toString('utf8');
  if(Buffer.from(encoded,'utf8').compare(bytes)!==0)throw invalid();
  const cursor=parseCursor(JSON.parse(encoded));
  if(canonicalJson(cursor)!==encoded)throw invalid();
  assertCursorContext(cursor,context);
  return cursor;
}

/** SQL supplies source authority. This parser checks the bounded, data-only wire protocol. */
export function parseCorpusPreparedFeed(value:unknown,context:CorpusPreparedFeedContext):CorpusPreparedFeedPage {
  dataBudget(value,CORPUS_PREPARED_FEED_LIMITS.pageBytes);
  const row=closed(value,['profile','plan','embedding','shardId','rows','nextCursor']);
  integer(context.limit,1,CORPUS_PREPARED_FEED_LIMITS.maxRows);integer(context.shardId,0,7);
  if(row.profile!=='corpus-prepared-feed/v1'||row.shardId!==context.shardId)throw invalid();
  const plan=parseCorpusShardIntentPlan(row.plan,context,context.buildFence),embedding=parseEmbedding(row.embedding);
  const shard=plan.shards[context.shardId];
  const prior=context.cursor===undefined||context.cursor===null?null:parseCursor(context.cursor);
  if(prior){assertCursorContext(prior,context);assertCursorPlan(prior,plan);}
  if(!Array.isArray(row.rows)||row.rows.length>context.limit||row.rows.length>shard.chunkCount)throw invalid();
  const rows=row.rows.map((value):CorpusPreparedFeedRow=>{
    const entry=closed(value,['member','source','sourceCreatedAt','payload','sourceDescriptorDigest','logicalChunkId']);
    const member=parseCorpusBuildMember(entry.member);
    if(member.shardId!==context.shardId||member.chunkCount>shard.chunkCount||shard.documentCount===0)throw invalid();
    const payloadRow=closed(entry.payload,['chunkIndex','content','embeddingBase64','metadataJson','descriptorJson']);
    dataBudget(payloadRow,CORPUS_PREPARED_FEED_LIMITS.payloadBytes);
    const chunkIndex=integer(payloadRow.chunkIndex,0,member.chunkCount-1),sourceDescriptorDigest=hash(entry.sourceDescriptorDigest);
    const decoded=decodePreparedPublicationChunk({payload:payloadRow,chunkIndex,dimension:embedding.dimension,sourceDescriptorDigest});
    const logicalChunkId=corpusPreparedLogicalChunkId(context.scope,member,decoded);
    if(entry.logicalChunkId!==logicalChunkId)throw invalid();
    return {member,source:parseCorpusPreparedSource(entry.source,context.metadataFields),sourceCreatedAt:timestamp(entry.sourceCreatedAt),
      payload:{chunkIndex,content:decoded.content,embeddingBase64:decoded.embeddingBase64,metadataJson:decoded.metadataJson,descriptorJson:decoded.descriptorJson},
      sourceDescriptorDigest,logicalChunkId};
  });
  let previous:CorpusPreparedFeedRow|undefined;
  for(const item of rows){
    const documentId=item.member.documentId,index=item.payload.chunkIndex;
    if(previous){
      const order=compareCorpusBuildDocumentIds(documentId,previous.member.documentId);
      if(order<0||order===0&&(index!==previous.payload.chunkIndex+1||JSON.stringify(item.member)!==JSON.stringify(previous.member))
        ||order>0&&(index!==0||previous.payload.chunkIndex!==previous.member.chunkCount-1))throw invalid();
      if(order===0&&(canonicalJson(item.source)!==canonicalJson(previous.source)||item.sourceCreatedAt!==previous.sourceCreatedAt))throw invalid();
    }else if(prior){
      const order=compareCorpusBuildDocumentIds(documentId,prior.afterDocumentId);
      if(order<0||order===0&&index!==prior.afterChunkIndex+1||order>0&&index!==0)throw invalid();
    }else if(index!==0)throw invalid();
    previous=item;
  }
  let nextCursor:string|null=null;
  if(row.nextCursor!==null){
    const next=parseCursor(row.nextCursor);assertCursorContext(next,context);assertCursorPlan(next,plan);
    if(!previous||next.afterDocumentId!==previous.member.documentId||next.afterChunkIndex!==previous.payload.chunkIndex)throw invalid();
    nextCursor=encodeCorpusPreparedFeedCursor(next);
  }else if(previous&&previous.payload.chunkIndex!==previous.member.chunkCount-1)throw invalid();
  if(!rows.length&&(row.nextCursor!==null||shard.chunkCount>0&&!prior))throw invalid();
  if(shard.chunkCount===0&&(rows.length||prior))throw invalid();
  if(!prior&&(nextCursor===null?rows.length!==shard.chunkCount:rows.length===shard.chunkCount))throw invalid();
  return deepFreeze({profile:'corpus-prepared-feed/v1',plan,embedding,shardId:context.shardId,rows,nextCursor});
}

function parseCursor(value:unknown):CorpusPreparedFeedCursor {
  dataBudget(value,CORPUS_PREPARED_FEED_LIMITS.cursorBytes);
  const row=closed(value,CURSOR_FIELDS);
  if(row.profile!=='corpus-prepared-feed-cursor/v1'||typeof row.requestId!=='string'||!UUID.test(row.requestId)
    ||typeof row.attemptId!=='string'||!V4.test(row.attemptId)||typeof row.tenantId!=='string'||!SCOPE.test(row.tenantId)
    ||typeof row.corpusId!=='string'||!SCOPE.test(row.corpusId)||typeof row.buildFence!=='string'||!/^[1-9][0-9]{0,18}$/.test(row.buildFence)
    ||BigInt(row.buildFence)>BigInt('9223372036854775807'))throw invalid();
  return Object.freeze({profile:'corpus-prepared-feed-cursor/v1',requestId:row.requestId,tenantId:row.tenantId,corpusId:row.corpusId,buildFence:row.buildFence,
    attemptId:row.attemptId,planDigest:hash(row.planDigest),shardId:integer(row.shardId,0,7),limit:integer(row.limit,1,CORPUS_PREPARED_FEED_LIMITS.maxRows),
    afterDocumentId:documentId(row.afterDocumentId),afterChunkIndex:integer(row.afterChunkIndex,0,999)});
}
function assertCursorContext(cursor:CorpusPreparedFeedCursor,context:Pick<CorpusPreparedFeedContext,'scope'|'requestId'|'buildFence'|'shardId'|'limit'>){
  if(cursor.requestId!==context.requestId||cursor.tenantId!==context.scope.tenantId||cursor.corpusId!==context.scope.corpusId
    ||cursor.buildFence!==context.buildFence||cursor.shardId!==context.shardId||cursor.limit!==context.limit)throw invalid();
}
function assertCursorPlan(cursor:CorpusPreparedFeedCursor,plan:CorpusShardIntentPlan){if(cursor.attemptId!==plan.attemptId||cursor.planDigest!==plan.planDigest)throw invalid();}
function parseEmbedding(value:unknown):CorpusBuildEmbedding {
  const row=closed(value,['provider','model','revision','dimension','indexSchema']);
  if(typeof row.provider!=='string'||!['ollama','openai','siliconflow','custom'].includes(row.provider)||row.dimension!==768||row.indexSchema!=='milvus-publication/v1')throw invalid();
  return {provider:row.provider as CorpusBuildEmbedding['provider'],model:text(row.model,256),revision:hash(row.revision),dimension:768,indexSchema:'milvus-publication/v1'};
}
function closed(value:unknown,fields:readonly string[]):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==[...fields].sort().join(','))throw invalid();return value as Record<string,unknown>;
}
function integer(value:unknown,min:number,max:number):number{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw invalid();return value;}
function hash(value:unknown):string{if(typeof value!=='string'||!SHA.test(value))throw invalid();return value;}
function text(value:unknown,max:number):string{if(typeof value!=='string'||!value||value!==value.trim()||value.length>max||/[\u0000-\u001f\u007f]/.test(value)||Buffer.from(value,'utf8').toString('utf8')!==value)throw invalid();return value;}
function documentId(value:unknown):string{return text(value,256);}
function timestamp(value:unknown):string{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value))throw invalid();
  const parsed=new Date(value),canonical=parsed.toISOString();
  if(canonical.slice(0,19)!==value.slice(0,19))throw invalid();return canonical;
}
function dataBudget(value:unknown,max:number){
  // Check data properties before serialization so an unexpected accessor cannot execute in the operator process.
  let estimated=0,nodes=0;const seen=new Set<object>();
  const visit=(item:unknown,depth:number):void=>{
    if(depth>64||++nodes>100000)throw invalid();
    if(typeof item==='string'){if(Buffer.from(item,'utf8').toString('utf8')!==item)throw invalid();estimated+=Buffer.byteLength(item,'utf8')+2;}
    else if(item===null||typeof item==='boolean'||typeof item==='number'&&Number.isFinite(item))estimated+=8;
    else if(item&&typeof item==='object'){
      if(types.isProxy(item)||seen.has(item)||!Array.isArray(item)&&Object.getPrototypeOf(item)!==Object.prototype&&Object.getPrototypeOf(item)!==null)throw invalid();seen.add(item);
      const keys=Reflect.ownKeys(item);
      for(const key of keys){
        if(Array.isArray(item)&&key==='length')continue;
        if(typeof key!=='string')throw invalid();
        const descriptor=Object.getOwnPropertyDescriptor(item,key);
        if(!descriptor||!Object.hasOwn(descriptor,'value')||!descriptor.enumerable)throw invalid();
        if(Array.isArray(item)&&(!/^(0|[1-9][0-9]*)$/.test(key)||Number(key)>=item.length))throw invalid();
        estimated+=Array.isArray(item)?1:Buffer.byteLength(key,'utf8')+4;visit(descriptor.value,depth+1);
      }
      if(Array.isArray(item)&&keys.length!==item.length+1)throw invalid();seen.delete(item);
    }else throw invalid();
    if(estimated>max)throw invalid();
  };
  visit(value,0);if(Buffer.byteLength(JSON.stringify(value),'utf8')>max)throw invalid();
}
function deepFreeze<T>(value:T):T{if(value&&typeof value==='object'){Object.freeze(value);for(const child of Object.values(value))deepFreeze(child);}return value;}
function invalid(){return new Error('Invalid corpus prepared feed protocol.');}
