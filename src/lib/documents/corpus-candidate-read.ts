import {createHash,randomUUID} from 'node:crypto';
import {types} from 'node:util';
import {PostgresQueryError,queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {parseKnowledgeMetadataFields,parseKnowledgeMetadataFilter,type MetadataField,type MetadataFilter} from '../knowledge/config-schema';
import type {RagTrustLevel} from '../security/retrieval-scope';
import {corpusBuildShardId,parseCorpusBuildMember,type CorpusBuildScope,type CorpusBuildEmbedding,type CorpusBuildMember} from './corpus-build-protocol';
import {parseCorpusRoot,parseCorpusRootActor,parseCorpusRootScope,parseCorpusRootTrust,type CorpusRoot,type CorpusRootActor} from './corpus-root-protocol';
import {createCorpusPhysicalRowFromBinding,parseCorpusPhysicalEmbedding,type CorpusPhysicalFilterMetadata} from './corpus-physical-row';
import {matchesPublicationMetadataFilter,parsePublicationMetadataFilter} from './publication-metadata-filter';
import {CorpusCandidateFilterProtocolError,parseCorpusCandidateFilterDocuments,createCorpusCandidateFilterMaskData,compileCorpusCandidateMetadataFilterData,
 type CorpusCandidateFilterMaskData,type CorpusCandidateCompiledMetadataFilter} from './corpus-candidate-filter-protocol';
import {parseCorpusQueryResourceProofs,type CorpusQueryResourceProofs} from './corpus-query-resources';

interface Inactive {onlineActivationAllowed:false;physicalDeletionAuthorized:false}
export interface CorpusCandidate {provider:'milvus'|'elasticsearch';shardId:number;physicalGeneration:string;documentId:string;documentGeneration:string;chunkIndex:number;logicalChunkId:string;rowDigest:string}
export interface CorpusCandidateRecipe {embedding:CorpusBuildEmbedding;metadataFields:MetadataField[];defaultFilter:MetadataFilter[]}
export interface CorpusCandidateViewData extends CorpusBuildScope,Inactive {profile:'corpus-candidate-view/v1';actor:CorpusRootActor;trust:string[];headRevision:string;visibilityEpoch:string;aclFingerprint:string;root:CorpusRoot;recipeJson:string;recipeDigest:string;tombstones:string[];tombstoneDigest:string;allowedDocumentCount:number;viewDigest:string}
declare const issuedView:unique symbol;
export type CorpusCandidateView=CorpusCandidateViewData&{readonly [issuedView]:true};
export interface CorpusCandidateReaderPin {readonly pinId:string}
declare const issuedFilterMask:unique symbol;
export type CorpusCandidateFilterMask=CorpusCandidateFilterMaskData&{readonly [issuedFilterMask]:true};
export interface CorpusCandidateReaderPinReceipt extends Inactive {profile:'corpus-candidate-pin/v1';pinId:string;state:'active'|'unknown'|'released';rootId:string;headRevision:string;visibilityEpoch:string;viewDigest:string;resourceVectorDigest:string;resourceCount:number}
export interface CorpusCandidateProjection {ordinal:number;candidate:CorpusCandidate;memberJson:string;sourceJson:string;sourceCreatedAt:string;payloadJson:string;sourceDescriptorDigest:string;logicalChunkId:string;projectionDigest:string}
export interface CorpusCandidatePage extends Inactive {profile:'corpus-candidate-page/v1';pinId:string;rootId:string;headRevision:string;visibilityEpoch:string;viewDigest:string;requestDigest:string;rows:CorpusCandidateProjection[];receiptDigest:string}
declare const issuedCandidate:unique symbol;
export interface CorpusVerifiedCandidate extends CorpusBuildScope,CorpusCandidate,Inactive {profile:'corpus-verified-candidate/v1';rootId:string;headRevision:string;visibilityEpoch:string;viewDigest:string;contentVersion:string;sourceManifestDigest:string;sourceDescriptorDigest:string;canonicalMetadataDigest:string;trustLevel:RagTrustLevel;content:string;source:string|null;page:number|null;startOffset:number|null;endOffset:number|null;filterMetadata:CorpusPhysicalFilterMetadata;readonly [issuedCandidate]:true}
export type CorpusCandidateErrorCode='CORPUS_CANDIDATE_INVALID'|'CORPUS_CANDIDATE_FORBIDDEN'|'CORPUS_CANDIDATE_NOT_FOUND'|'CORPUS_CANDIDATE_CONFLICT'|'CORPUS_CANDIDATE_CAPACITY_EXCEEDED'|'CORPUS_CANDIDATE_SOURCE_CHANGED'|'CORPUS_CANDIDATE_CONFIG_CHANGED'|'CORPUS_CANDIDATE_UNAVAILABLE'|'CORPUS_CANDIDATE_PIN_UNKNOWN';
/** Closed diagnostics never retain a backend error, query or secret as cause. */
export class CorpusCandidateError extends Error {
  readonly code:CorpusCandidateErrorCode;readonly status:number;readonly pinId?:string;
  constructor(code:CorpusCandidateErrorCode,identity?:{pinId:string}){
    super(code==='CORPUS_CANDIDATE_PIN_UNKNOWN'?'Corpus candidate pin outcome is unknown; reconcile the original pin.':'The private corpus candidate could not be verified.');
    this.name='CorpusCandidateError';this.code=code;this.pinId=identity?.pinId;
    this.status=code==='CORPUS_CANDIDATE_INVALID'?400:code==='CORPUS_CANDIDATE_FORBIDDEN'?403:code==='CORPUS_CANDIDATE_NOT_FOUND'?404:code==='CORPUS_CANDIDATE_CAPACITY_EXCEEDED'?422:['CORPUS_CANDIDATE_CONFLICT','CORPUS_CANDIDATE_SOURCE_CHANGED','CORPUS_CANDIDATE_CONFIG_CHANGED'].includes(code)?409:503;
  }
  toJSON(){return {name:this.name,code:this.code,status:this.status,message:this.message,...(this.pinId?{pinId:this.pinId}:{})};}
}
export const CORPUS_CANDIDATE_LIMITS=Object.freeze({viewBytes:384*1024,recipeBytes:48*1024,tombstoneBytes:256*1024,tombstones:1000,filterBytes:256*1024,candidates:64,requestBytes:64*1024,rowBytes:768*1024,pageBytes:1024*1024});
const FLAGS=['onlineActivationAllowed','physicalDeletionAuthorized'];
const ERROR_CODES=new Set<CorpusCandidateErrorCode>(['CORPUS_CANDIDATE_INVALID','CORPUS_CANDIDATE_FORBIDDEN','CORPUS_CANDIDATE_NOT_FOUND','CORPUS_CANDIDATE_CONFLICT','CORPUS_CANDIDATE_CAPACITY_EXCEEDED','CORPUS_CANDIDATE_SOURCE_CHANGED','CORPUS_CANDIDATE_CONFIG_CHANGED','CORPUS_CANDIDATE_UNAVAILABLE','CORPUS_CANDIDATE_PIN_UNKNOWN']);
const nativeAbortPrototype=AbortSignal.prototype;
const nativeAbortState=Object.getOwnPropertyDescriptor(nativeAbortPrototype,'aborted')!.get!;
const nativeAbortCheck=nativeAbortPrototype.throwIfAborted;
const CANDIDATE_FIELDS=['provider','shardId','physicalGeneration','documentId','documentGeneration','chunkIndex','logicalChunkId','rowDigest'] as const;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const clients=new WeakMap<PostgresCorpusCandidateReaderStore,PostgresQueryClient>();
const views=new WeakMap<object,{store:PostgresCorpusCandidateReaderStore;recipe:CorpusCandidateRecipe}>();
interface PinIssue {store:PostgresCorpusCandidateReaderStore;scope:CorpusBuildScope;view:CorpusCandidateView;pinId:string;secret:string;canonicalBytes:number;state:'acquiring'|'active'|'unknown'|'released'}
const pins=new WeakMap<object,PinIssue>();
const candidates=new WeakMap<object,{store:PostgresCorpusCandidateReaderStore;view:CorpusCandidateView;member:CorpusBuildMember;metadata:Record<string,unknown>}>();
type FilterHeader={documentGeneration:string;shardId:number;contentVersion:string;manifestDigest:string};
const filterMasks=new WeakMap<object,{store:PostgresCorpusCandidateReaderStore;view:CorpusCandidateView;pin:PinIssue;headers:Map<string,FilterHeader>}>();
const PROVENANCE_FIELDS=['chunkProfile','parentId','startOffset','endOffset','childIndex','childStartOffset','childEndOffset','childTextHash','parentTextHash','sourceMap','sourceTextHash','sourceTextLength','processedTextHash','processedTextLength','processedStartOffset','processedEndOffset','sourceRegions','parsedPageCount','pageNumber','headingPath'] as const;
const invalid=()=>new CorpusCandidateError('CORPUS_CANDIDATE_INVALID');
const capacity=()=>new CorpusCandidateError('CORPUS_CANDIDATE_CAPACITY_EXCEEDED');
function exactErrorCode(error:unknown,prototype:object):string|undefined {
  if(!error||typeof error!=='object'||types.isProxy(error)||Object.getPrototypeOf(error)!==prototype)return undefined;
  const d=Object.getOwnPropertyDescriptor(error,'code');return d&&'value'in d&&typeof d.value==='string'?d.value:undefined;
}
function guarded<T>(work:()=>T):T {try{return work();}catch(error){const code=exactErrorCode(error,CorpusCandidateError.prototype);throw code&&ERROR_CODES.has(code as CorpusCandidateErrorCode)?new CorpusCandidateError(code as CorpusCandidateErrorCode):invalid();}}
function bytes(value:unknown,max:number):string {if(typeof value!=='string'||Buffer.from(value,'utf8').toString('utf8')!==value)throw invalid();if(Buffer.byteLength(value,'utf8')>max)throw capacity();return value;}
function budget(value:unknown,max:number){if(Buffer.byteLength(JSON.stringify(value),'utf8')>max)throw capacity();}
function text(value:unknown,max:number):string {const result=bytes(value,max);if(!result||result!==result.trim()||/[\u0000-\u001f\u007f]/.test(result))throw invalid();return result;}
function integer(value:unknown,min:number,max:number):number {if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw invalid();return value;}
function hash(value:unknown):string {if(typeof value!=='string'||!/^sha256:[a-f0-9]{64}$/.test(value))throw invalid();return value;}
function uuid(value:unknown):string {if(typeof value!=='string'||!UUID.test(value))throw invalid();return value;}
function decimal(value:unknown,zero=false):string {if(typeof value!=='string'||!(zero?/^(0|[1-9][0-9]{0,18})$/:/^[1-9][0-9]{0,18}$/).test(value)||BigInt(value)>BigInt('9223372036854775807'))throw invalid();return value;}
function inactive(row:Record<string,unknown>){if(row.onlineActivationAllowed!==false||row.physicalDeletionAuthorized!==false)throw invalid();}
function freeze<T>(value:T):T {if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}
/** Copy descriptors, never evaluate accessors/toJSON or proxy traps. */
export function copyCorpusCandidateData<T>(value:T,maxBytes=CORPUS_CANDIDATE_LIMITS.pageBytes):T {
  const ancestors=new Set<object>();let nodes=0;
  function walk(item:unknown,depth:number):unknown {
    if(++nodes>30000||depth>16)throw invalid();
    if(item===null||typeof item==='boolean')return item;
    if(typeof item==='string')return bytes(item,maxBytes);
    if(typeof item==='number'){if(!Number.isFinite(item))throw invalid();return item;}
    if(!item||typeof item!=='object'||types.isProxy(item)||ancestors.has(item)||Object.getOwnPropertySymbols(item).length)throw invalid();
    const array=Array.isArray(item),proto=Object.getPrototypeOf(item);
    if(array?proto!==Array.prototype:proto!==Object.prototype&&proto!==null)throw invalid();
    const descriptors=Object.getOwnPropertyDescriptors(item);ancestors.add(item);let result:unknown;
    if(array){if(item.length>1000)throw capacity();if(Object.keys(descriptors).length!==item.length+1)throw invalid();result=Array.from({length:item.length},(_,index)=>{const d=descriptors[String(index)];if(!d||!('value'in d)||!d.enumerable)throw invalid();return walk(d.value,depth+1);});}
    else result=Object.fromEntries(Object.entries(descriptors).map(([key,d])=>{if(!('value'in d)||!d.enumerable)throw invalid();return [key,walk(d.value,depth+1)];}));
    ancestors.delete(item);return result;
  }
  const result=walk(value,0);budget(result,maxBytes);return result as T;
}
function closed(value:unknown,fields:readonly string[]):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==[...fields].sort().join(','))throw invalid();return value as Record<string,unknown>;}
function original(value:unknown,key:string):object {if(!value||typeof value!=='object'||types.isProxy(value))throw invalid();const d=Object.getOwnPropertyDescriptor(value,key);if(!d||!('value'in d))throw invalid();return d.value as object;}
// Existing foundation framing imposes a 4KiB field ceiling. This profile includes
// raw PG JSONB text, so it uses the same framing with its own explicit budgets.
function frameHash(values:readonly string[]):string {const digest=createHash('sha256');let total=0;for(const value of values){const field=bytes(value,CORPUS_CANDIDATE_LIMITS.rowBytes),encoded=Buffer.from(field,'utf8'),size=Buffer.allocUnsafe(4);total+=encoded.length+4;if(total>2*CORPUS_CANDIDATE_LIMITS.pageBytes)throw capacity();size.writeUInt32BE(encoded.length);digest.update(size).update(encoded);}return 'sha256:'+digest.digest('hex');}
const hitFrames=(hit:CorpusCandidate)=>CANDIDATE_FIELDS.map(field=>String(hit[field]));
export function computeCorpusCandidateRecipeDigest(rootDigest:string,recipeJson:string):string {return frameHash(['corpus-candidate/recipe/v1',hash(rootDigest),bytes(recipeJson,CORPUS_CANDIDATE_LIMITS.recipeBytes)]);}
export function computeCorpusCandidateTombstoneDigest(input:Pick<CorpusCandidateViewData,'tenantId'|'corpusId'|'root'|'tombstones'>):string {const v=copyCorpusCandidateData(input);return frameHash(['corpus-candidate/tombstones/v1',v.tenantId,v.corpusId,v.root.rootId,String(v.tombstones.length),...v.tombstones]);}
export function computeCorpusCandidateViewDigest(input:Omit<CorpusCandidateViewData,'viewDigest'>):string {const v=copyCorpusCandidateData(input,CORPUS_CANDIDATE_LIMITS.viewBytes);return frameHash(['corpus-candidate/view/v1',v.tenantId,v.corpusId,v.actor.actorId,v.actor.accessMode,v.actor.role,v.actor.apiCredentialId??'null',String(v.trust.length),...v.trust,v.headRevision,v.visibilityEpoch,v.aclFingerprint,v.root.rootDigest,v.root.resourceVectorDigest,v.recipeDigest,v.tombstoneDigest,String(v.allowedDocumentCount)]);}
export function computeCorpusCandidateRequestDigest(viewDigest:string,input:readonly CorpusCandidate[]):string {const items=parseCorpusCandidates(input);return frameHash(['corpus-candidate/request/v1',hash(viewDigest),String(items.length),...items.flatMap(hitFrames)]);}
export function computeCorpusCandidateProjectionDigest(viewDigest:string,pinId:string,input:Omit<CorpusCandidateProjection,'projectionDigest'>):string {const r=copyCorpusCandidateData(input,CORPUS_CANDIDATE_LIMITS.rowBytes);return frameHash(['corpus-candidate/projection/v1',hash(viewDigest),uuid(pinId),String(r.ordinal),...hitFrames(r.candidate),r.memberJson,r.sourceJson,r.sourceCreatedAt,r.payloadJson,r.sourceDescriptorDigest,r.logicalChunkId]);}
export function computeCorpusCandidatePageDigest(input:Omit<CorpusCandidatePage,'receiptDigest'>):string {const r=copyCorpusCandidateData(input);return frameHash(['corpus-candidate/page/v1',r.pinId,r.rootId,r.headRevision,r.visibilityEpoch,r.viewDigest,r.requestDigest,String(r.rows.length),...r.rows.map(row=>row.projectionDigest)]);}

export function parseCorpusCandidateRecipe(value:unknown):CorpusCandidateRecipe {return guarded(()=>{
  const r=closed(copyCorpusCandidateData(value,CORPUS_CANDIDATE_LIMITS.recipeBytes),['embedding','metadataFields','defaultFilter']),metadataFields=parseKnowledgeMetadataFields(r.metadataFields);
  return freeze({embedding:parseCorpusPhysicalEmbedding(r.embedding),metadataFields,defaultFilter:parseKnowledgeMetadataFilter(r.defaultFilter,metadataFields)});
});}
export function parseCorpusCandidateViewData(value:unknown):CorpusCandidateViewData {return guarded(()=>{
  const r=closed(copyCorpusCandidateData(value,CORPUS_CANDIDATE_LIMITS.viewBytes),['profile','tenantId','corpusId','actor','trust','headRevision','visibilityEpoch','aclFingerprint','root','recipeJson','recipeDigest','tombstones','tombstoneDigest','allowedDocumentCount','viewDigest',...FLAGS]);inactive(r);
  if(r.profile!=='corpus-candidate-view/v1')throw invalid();const scope=parseCorpusRootScope({tenantId:r.tenantId,corpusId:r.corpusId}),actor=parseCorpusRootActor(r.actor),trust=parseCorpusRootTrust(r.trust,actor),root=parseCorpusRoot(r.root);
  const headRevision=decimal(r.headRevision),visibilityEpoch=decimal(r.visibilityEpoch,true),recipeJson=bytes(r.recipeJson,CORPUS_CANDIDATE_LIMITS.recipeBytes);parseCorpusCandidateRecipe(JSON.parse(recipeJson));
  if(JSON.stringify(trust)!==JSON.stringify(r.trust)||root.tenantId!==scope.tenantId||root.corpusId!==scope.corpusId||root.generation!==headRevision||BigInt(visibilityEpoch)<BigInt(root.publishedVisibilityEpoch))throw invalid();
  if(!Array.isArray(r.tombstones))throw invalid();if(r.tombstones.length>CORPUS_CANDIDATE_LIMITS.tombstones)throw capacity();budget(r.tombstones,CORPUS_CANDIDATE_LIMITS.tombstoneBytes);
  const tombstones=r.tombstones.map(value=>text(value,256));for(let i=1;i<tombstones.length;i++)if(Buffer.compare(Buffer.from(tombstones[i-1]),Buffer.from(tombstones[i]))>=0)throw invalid();
  const allowedDocumentCount=integer(r.allowedDocumentCount,0,root.documentCount);if(allowedDocumentCount!==root.documentCount-tombstones.length)throw invalid();
  const v:CorpusCandidateViewData={profile:'corpus-candidate-view/v1',...scope,actor,trust,headRevision,visibilityEpoch,aclFingerprint:hash(r.aclFingerprint),root,recipeJson,recipeDigest:hash(r.recipeDigest),tombstones,tombstoneDigest:hash(r.tombstoneDigest),allowedDocumentCount,viewDigest:hash(r.viewDigest),onlineActivationAllowed:false,physicalDeletionAuthorized:false};
  if(v.recipeDigest!==computeCorpusCandidateRecipeDigest(root.rootDigest,recipeJson)||v.tombstoneDigest!==computeCorpusCandidateTombstoneDigest(v)||v.viewDigest!==computeCorpusCandidateViewDigest(v))throw invalid();return freeze(v);
});}
export function parseCorpusCandidateReaderPin(value:unknown):CorpusCandidateReaderPinReceipt {return guarded(()=>{
  const r=closed(copyCorpusCandidateData(value,4096),['profile','pinId','state','rootId','headRevision','visibilityEpoch','viewDigest','resourceVectorDigest','resourceCount',...FLAGS]);inactive(r);
  if(r.profile!=='corpus-candidate-pin/v1'||r.state!=='active'&&r.state!=='unknown'&&r.state!=='released')throw invalid();const resourceCount=integer(r.resourceCount,2,16);if(resourceCount%2)throw invalid();
  return freeze({profile:'corpus-candidate-pin/v1',pinId:uuid(r.pinId),state:r.state,rootId:uuid(r.rootId),headRevision:decimal(r.headRevision),visibilityEpoch:decimal(r.visibilityEpoch,true),viewDigest:hash(r.viewDigest),resourceVectorDigest:hash(r.resourceVectorDigest),resourceCount,onlineActivationAllowed:false,physicalDeletionAuthorized:false});
});}
function parseHit(value:unknown):CorpusCandidate {const r=closed(value,CANDIDATE_FIELDS);if(r.provider!=='milvus'&&r.provider!=='elasticsearch')throw invalid();const documentId=text(r.documentId,256),shardId=integer(r.shardId,0,7),documentGeneration=decimal(r.documentGeneration);if(corpusBuildShardId(documentId)!==shardId||BigInt(documentGeneration)>BigInt(Number.MAX_SAFE_INTEGER)||typeof r.logicalChunkId!=='string'||!/^pub:[a-f0-9]{64}$/.test(r.logicalChunkId))throw invalid();return freeze({provider:r.provider,shardId,physicalGeneration:uuid(r.physicalGeneration),documentId,documentGeneration,chunkIndex:integer(r.chunkIndex,0,999),logicalChunkId:r.logicalChunkId,rowDigest:hash(r.rowDigest)});}
export function parseCorpusCandidates(value:unknown):CorpusCandidate[] {return guarded(()=>{const r=copyCorpusCandidateData(value,CORPUS_CANDIDATE_LIMITS.requestBytes);if(!Array.isArray(r))throw invalid();if(r.length<1||r.length>CORPUS_CANDIDATE_LIMITS.candidates)throw capacity();const parsed=r.map(parseHit);if(new Set(parsed.map(hit=>hit.logicalChunkId)).size!==parsed.length)throw invalid();return freeze(parsed);});}
export function parseCorpusCandidatePageData(value:unknown):CorpusCandidatePage {return guarded(()=>{
  const r=closed(copyCorpusCandidateData(value),['profile','pinId','rootId','headRevision','visibilityEpoch','viewDigest','requestDigest','rows','receiptDigest',...FLAGS]);inactive(r);if(r.profile!=='corpus-candidate-page/v1'||!Array.isArray(r.rows)||r.rows.length<1||r.rows.length>64)throw invalid();
  const pinId=uuid(r.pinId),viewDigest=hash(r.viewDigest),rows=r.rows.map((value,index)=>{budget(value,CORPUS_CANDIDATE_LIMITS.rowBytes);const p=closed(value,['ordinal','candidate','memberJson','sourceJson','sourceCreatedAt','payloadJson','sourceDescriptorDigest','logicalChunkId','projectionDigest']);
    const row:CorpusCandidateProjection={ordinal:integer(p.ordinal,0,63),candidate:parseHit(p.candidate),memberJson:bytes(p.memberJson,256*1024),sourceJson:bytes(p.sourceJson,48*1024),sourceCreatedAt:text(p.sourceCreatedAt,64),payloadJson:bytes(p.payloadJson,256*1024),sourceDescriptorDigest:hash(p.sourceDescriptorDigest),logicalChunkId:text(p.logicalChunkId,68),projectionDigest:hash(p.projectionDigest)};
    if(row.ordinal!==index||row.logicalChunkId!==row.candidate.logicalChunkId||row.projectionDigest!==computeCorpusCandidateProjectionDigest(viewDigest,pinId,row))throw invalid();return row;});
  const page:CorpusCandidatePage={profile:'corpus-candidate-page/v1',pinId,rootId:uuid(r.rootId),headRevision:decimal(r.headRevision),visibilityEpoch:decimal(r.visibilityEpoch,true),viewDigest,requestDigest:hash(r.requestDigest),rows,receiptDigest:hash(r.receiptDigest),onlineActivationAllowed:false,physicalDeletionAuthorized:false};
  if(page.receiptDigest!==computeCorpusCandidatePageDigest(page))throw invalid();return freeze(page);
});}

function mapError(error:unknown,mutation:boolean,pinId?:string):CorpusCandidateError {
  if(types.isProxy(error))return new CorpusCandidateError(mutation?'CORPUS_CANDIDATE_PIN_UNKNOWN':'CORPUS_CANDIDATE_UNAVAILABLE',pinId?{pinId}:undefined);
  const ownCode=exactErrorCode(error,CorpusCandidateError.prototype);if(ownCode&&ERROR_CODES.has(ownCode as CorpusCandidateErrorCode))return safeWorkError(error,pinId);
  const codes:Record<string,CorpusCandidateErrorCode>={'22023':'CORPUS_CANDIDATE_INVALID','42501':'CORPUS_CANDIDATE_FORBIDDEN',P0002:'CORPUS_CANDIDATE_NOT_FOUND',P0001:'CORPUS_CANDIDATE_CONFLICT',P0038:'CORPUS_CANDIDATE_SOURCE_CHANGED',P0039:'CORPUS_CANDIDATE_CONFIG_CHANGED','55P03':'CORPUS_CANDIDATE_CONFLICT','54000':'CORPUS_CANDIDATE_CAPACITY_EXCEEDED'};
  const sqlCode=exactErrorCode(error,PostgresQueryError.prototype);
  return new CorpusCandidateError(sqlCode&&Object.hasOwn(codes,sqlCode)?codes[sqlCode]:mutation?'CORPUS_CANDIDATE_PIN_UNKNOWN':'CORPUS_CANDIDATE_UNAVAILABLE',pinId?{pinId}:undefined);
}
async function call<T>(store:PostgresCorpusCandidateReaderStore,expression:string,values:unknown[],mutation:boolean,pinId:string|undefined,parse:(value:unknown)=>T):Promise<T>{
  const client=clients.get(store);if(!client)throw invalid();try{const result=await queryPostgres<{result:unknown}>(client,'select public.'+expression+' as result',values,'control private corpus candidate reader');if(result.rows.length!==1)throw invalid();return parse(result.rows[0]?.result);}catch(error){throw mapError(error,mutation,pinId);}
}
function pinIssue(store:PostgresCorpusCandidateReaderStore,handle:object):PinIssue {const p=pins.get(handle);if(!p||p.store!==store||!clients.has(store))throw invalid();return p;}
function attachPin(error:unknown,handle:object){if(error&&typeof error==='object')try{Object.defineProperty(error,'pin',{value:handle,enumerable:false,configurable:true});}catch{/* A frozen work error keeps its identity; the pin remains protected. */}}
function checkReceipt(receipt:CorpusCandidateReaderPinReceipt,p:PinIssue){if(receipt.pinId!==p.pinId||receipt.rootId!==p.view.root.rootId||receipt.headRevision!==p.view.headRevision||receipt.visibilityEpoch!==p.view.visibilityEpoch||receipt.viewDigest!==p.view.viewDigest||receipt.resourceVectorDigest!==p.view.root.resourceVectorDigest||receipt.resourceCount!==p.view.root.shards.length*2)throw invalid();}
/** Private SQL admission and local issuance are both required for every read. */
export class PostgresCorpusCandidateReaderStore {
  constructor(client:PostgresQueryClient){if(!client||typeof client.query!=='function')throw invalid();clients.set(this,client);}
  getRecipe(view:CorpusCandidateView):CorpusCandidateRecipe {const issued=views.get(view);if(!issued||issued.store!==this)throw invalid();return issued.recipe;}
  async readView(input:{scope:CorpusBuildScope;actor:CorpusRootActor;trust:readonly string[]}):Promise<CorpusCandidateView|undefined>{
    const r=closed(copyCorpusCandidateData(input,65536),['scope','actor','trust']),scope=guarded(()=>parseCorpusRootScope(r.scope)),actor=guarded(()=>parseCorpusRootActor(r.actor)),trust=guarded(()=>parseCorpusRootTrust(r.trust,actor));
    return call(this,'rag_read_corpus_candidate_view($1,$2,$3::jsonb,$4::text[])',[scope.tenantId,scope.corpusId,JSON.stringify(actor),trust],false,undefined,value=>{if(value===null)return undefined;const view=parseCorpusCandidateViewData(value) as CorpusCandidateView;
      if(view.tenantId!==scope.tenantId||view.corpusId!==scope.corpusId||JSON.stringify(view.actor)!==JSON.stringify(actor)||JSON.stringify(view.trust)!==JSON.stringify(trust))throw invalid();views.set(view,{store:this,recipe:parseCorpusCandidateRecipe(JSON.parse(view.recipeJson))});return view;});
  }
  async acquireReaderPin(input:{scope:CorpusBuildScope;view:CorpusCandidateView}):Promise<CorpusCandidateReaderPin>{return acquirePin(this,input);}
  async readReaderPin(input:{pin:CorpusCandidateReaderPin;requireCurrent:boolean}):Promise<CorpusCandidateReaderPinReceipt>{const r=closed(copyCorpusCandidateData(input),['pin','requireCurrent']);if(typeof r.requireCurrent!=='boolean')throw invalid();return readPin(this,original(input,'pin'),r.requireCurrent);}
  async assertCurrent(input:{pin:CorpusCandidateReaderPin}):Promise<CorpusCandidateReaderPinReceipt>{closed(copyCorpusCandidateData(input),['pin']);return readPin(this,original(input,'pin'),true);}
  /** Only the complete work boundary can release; unknown never grants release. */
  async finishReaderPin(input:{pin:CorpusCandidateReaderPin;outcome:'unknown'}):Promise<CorpusCandidateReaderPinReceipt>{const r=closed(copyCorpusCandidateData(input),['pin','outcome']);if(r.outcome!=='unknown')throw invalid();return finishPin(this,original(input,'pin'),false);}
  async readResourceProofs(input:{pin:CorpusCandidateReaderPin}):Promise<CorpusQueryResourceProofs>{
    closed(copyCorpusCandidateData(input),['pin']);const handle=original(input,'pin'),p=pinIssue(this,handle);
    if(p.state!=='active')throw new CorpusCandidateError('CORPUS_CANDIDATE_CONFLICT',{pinId:p.pinId});
    try{return await call(this,'rag_read_corpus_query_resource_proofs($1::uuid,$2::uuid,$3,$4)',[p.pinId,p.secret,p.scope.tenantId,p.scope.corpusId],false,p.pinId,value=>guarded(()=>parseCorpusQueryResourceProofs(value,p.view,p.pinId)));}
    catch(error){p.state='unknown';attachPin(error,handle);throw error;}
  }
  async readFilterMask(input:{pin:CorpusCandidateReaderPin;metadataFilter:unknown}):Promise<CorpusCandidateFilterMask>{
    const r=closed(copyCorpusCandidateData(input,65536),['pin','metadataFilter']),handle=original(input,'pin'),p=pinIssue(this,handle);
    if(p.state!=='active')throw new CorpusCandidateError('CORPUS_CANDIDATE_CONFLICT',{pinId:p.pinId});
    const recipe=views.get(p.view)!.recipe;
    const requested=guarded(()=>parsePublicationMetadataFilter(r.metadataFilter,recipe.metadataFields));
    if(requested.length+recipe.defaultFilter.length>32)throw capacity();
    try{return await call(this,'rag_read_corpus_candidate_filter_documents($1::uuid,$2::uuid,$3,$4)',[p.pinId,p.secret,p.scope.tenantId,p.scope.corpusId],false,p.pinId,value=>{
      const documents=filterProtocol(()=>parseCorpusCandidateFilterDocuments(value,p.view,p.pinId));
      const mask=filterProtocol(()=>createCorpusCandidateFilterMaskData(documents,p.view,requested)) as CorpusCandidateFilterMask;
      const headers=new Map(documents.documents.map(({documentId,documentGeneration,shardId,contentVersion,manifestDigest})=>[documentId,{documentGeneration,shardId,contentVersion,manifestDigest}]));
      filterMasks.set(mask,{store:this,view:p.view,pin:p,headers});return mask;
    });}catch(error){p.state='unknown';attachPin(error,handle);throw error;}
  }
  async readCandidates(input:{pin:CorpusCandidateReaderPin;candidates:readonly CorpusCandidate[]}):Promise<CorpusVerifiedCandidate[]>{
    const r=closed(copyCorpusCandidateData(input),['pin','candidates']),batch=parseCorpusCandidates(r.candidates),handle=original(input,'pin'),p=pinIssue(this,handle);if(p.state!=='active')throw new CorpusCandidateError('CORPUS_CANDIDATE_CONFLICT',{pinId:p.pinId});
    const view=p.view,recipe=views.get(view)!.recipe;
    for(const hit of batch){const shard=view.root.shards.find(shard=>shard.shardId===hit.shardId);if(!shard||shard.physicalGeneration!==hit.physicalGeneration||!shard.providers.some(provider=>provider.provider===hit.provider)||view.tombstones.includes(hit.documentId))throw new CorpusCandidateError('CORPUS_CANDIDATE_CONFLICT',{pinId:p.pinId});}
    try{return await call(this,'rag_read_corpus_candidate_chunks($1::uuid,$2::uuid,$3,$4,$5::jsonb)',[p.pinId,p.secret,p.scope.tenantId,p.scope.corpusId,JSON.stringify(batch)],false,p.pinId,value=>guarded(()=>{
      const page=parseCorpusCandidatePageData(value);if(page.pinId!==p.pinId||page.rootId!==view.root.rootId||page.headRevision!==view.headRevision||page.visibilityEpoch!==view.visibilityEpoch||page.viewDigest!==view.viewDigest||page.requestDigest!==computeCorpusCandidateRequestDigest(view.viewDigest,batch)||page.rows.length!==batch.length)throw invalid();
      // Verify the entire batch before issuing any candidate authority.
      const details:{member:CorpusBuildMember;metadata:Record<string,unknown>}[]=[];
      const safe=page.rows.map((projection,index)=>{const hit=batch[index];if(hitFrames(projection.candidate).join('\0')!==hitFrames(hit).join('\0'))throw invalid();
        const member=parseCorpusBuildMember(JSON.parse(projection.memberJson));if(member.documentId!==hit.documentId||member.documentGeneration!==hit.documentGeneration||member.shardId!==hit.shardId||hit.chunkIndex>=member.chunkCount)throw invalid();
        const row=createCorpusPhysicalRowFromBinding({binding:{scope:p.scope,shardId:hit.shardId,physicalGeneration:view.root.shards.find(shard=>shard.shardId===hit.shardId)!.physicalGeneration,indexFingerprint:view.root.indexFingerprint,embedding:recipe.embedding},row:{member,source:JSON.parse(projection.sourceJson),sourceCreatedAt:projection.sourceCreatedAt,payload:JSON.parse(projection.payloadJson),sourceDescriptorDigest:projection.sourceDescriptorDigest,logicalChunkId:projection.logicalChunkId},metadataFields:recipe.metadataFields});
        if(row.documentId!==hit.documentId||row.documentGeneration!==hit.documentGeneration||row.chunkIndex!==hit.chunkIndex||row.logicalChunkId!==hit.logicalChunkId||row.rowDigest!==hit.rowDigest||!view.trust.includes(row.trustLevel))throw invalid();
        if(!matchesPublicationMetadataFilter({originalName:row.filterMetadata.filename,sourceKind:row.filterMetadata.file_type,createdAt:row.filterMetadata.uploaded_at,documentMetadata:row.filterMetadata.custom},{page:row.page??undefined},recipe.defaultFilter,recipe.metadataFields))throw new CorpusCandidateError('CORPUS_CANDIDATE_CONFLICT',{pinId:p.pinId});
        const payload=JSON.parse(projection.payloadJson) as {metadataJson:string},metadata=JSON.parse(payload.metadataJson) as Record<string,unknown>;
        details.push({member,metadata:freeze(Object.fromEntries(PROVENANCE_FIELDS.filter(key=>Object.hasOwn(metadata,key)).map(key=>[key,metadata[key]])))});
        return freeze({profile:'corpus-verified-candidate/v1',...p.scope,...hit,rootId:view.root.rootId,headRevision:view.headRevision,visibilityEpoch:view.visibilityEpoch,viewDigest:view.viewDigest,contentVersion:row.contentVersion,sourceManifestDigest:row.sourceManifestDigest,sourceDescriptorDigest:row.sourceDescriptorDigest,canonicalMetadataDigest:row.canonicalMetadataDigest,trustLevel:row.trustLevel,content:row.content,source:row.source,page:row.page,startOffset:row.startOffset,endOffset:row.endOffset,filterMetadata:row.filterMetadata,onlineActivationAllowed:false,physicalDeletionAuthorized:false}) as CorpusVerifiedCandidate;
      });p.canonicalBytes+=Buffer.byteLength(JSON.stringify(page),'utf8');for(const [index,item] of safe.entries())candidates.set(item,{store:this,view,...details[index]});return freeze(safe);
    }));}catch(error){p.state='unknown';attachPin(error,handle);throw error;}
  }
  /** Origin issuance only: freshness still requires the pin's final current check. */
  isVerifiedCandidate(value:unknown):value is CorpusVerifiedCandidate {return !!value&&typeof value==='object'&&candidates.get(value)?.store===this;}
}
async function acquirePin(store:PostgresCorpusCandidateReaderStore,input:{scope:CorpusBuildScope;view:CorpusCandidateView}):Promise<CorpusCandidateReaderPin>{
  const r=closed(copyCorpusCandidateData(input,CORPUS_CANDIDATE_LIMITS.pageBytes),['scope','view']),scope=guarded(()=>parseCorpusRootScope(r.scope)),view=original(input,'view') as CorpusCandidateView;
  if(views.get(view)?.store!==store||view.tenantId!==scope.tenantId||view.corpusId!==scope.corpusId)throw invalid();
  const pinId=randomUUID(),secret=randomUUID(),handle=freeze({pinId}),p:PinIssue={store,scope,view,pinId,secret,canonicalBytes:0,state:'acquiring'};pins.set(handle,p);
  try{await call(store,'rag_acquire_corpus_candidate_reader_pin($1::uuid,$2::uuid,$3,$4,$5::jsonb,$6::text[],$7::jsonb)',[pinId,secret,scope.tenantId,scope.corpusId,JSON.stringify(view.actor),[...view.trust],JSON.stringify(view)],true,pinId,value=>{const receipt=parseCorpusCandidateReaderPin(value);checkReceipt(receipt,p);if(receipt.state!=='active')throw invalid();return receipt;});p.state='active';return handle;}
  catch(error){p.state='unknown';attachPin(error,handle);throw error;}
}
async function readPin(store:PostgresCorpusCandidateReaderStore,handle:object,requireCurrent:boolean):Promise<CorpusCandidateReaderPinReceipt>{
  const p=pinIssue(store,handle);if(requireCurrent&&p.state!=='active')throw new CorpusCandidateError('CORPUS_CANDIDATE_CONFLICT',{pinId:p.pinId});
  try{return await call(store,'rag_read_corpus_candidate_reader_pin($1::uuid,$2::uuid,$3,$4,$5::boolean)',[p.pinId,p.secret,p.scope.tenantId,p.scope.corpusId,requireCurrent],false,p.pinId,value=>{const receipt=parseCorpusCandidateReaderPin(value);checkReceipt(receipt,p);if(receipt.state==='unknown'||receipt.state==='released')p.state=receipt.state;if(requireCurrent&&receipt.state!=='active')throw invalid();return receipt;});}
  catch(error){if(requireCurrent)p.state='unknown';attachPin(error,handle);throw error;}
}
async function finishPin(store:PostgresCorpusCandidateReaderStore,handle:object,settled:boolean):Promise<CorpusCandidateReaderPinReceipt>{
  const p=pinIssue(store,handle);if(settled&&p.state!=='active')throw new CorpusCandidateError('CORPUS_CANDIDATE_PIN_UNKNOWN',{pinId:p.pinId});if(!settled&&p.state==='released')throw new CorpusCandidateError('CORPUS_CANDIDATE_CONFLICT',{pinId:p.pinId});
  try{return await call(store,'rag_finish_corpus_candidate_reader_pin($1::uuid,$2::uuid,$3,$4,$5::boolean)',[p.pinId,p.secret,p.scope.tenantId,p.scope.corpusId,settled],true,p.pinId,value=>{const receipt=parseCorpusCandidateReaderPin(value);checkReceipt(receipt,p);if(receipt.state!==(settled?'released':'unknown'))throw invalid();p.state=receipt.state;return receipt;});}
  catch(error){p.state='unknown';attachPin(error,handle);throw error;}
}
export interface CorpusCandidateReaderWork {track<T>(work:()=>Promise<T>|T):Promise<T>;readCandidates(candidates:readonly CorpusCandidate[]):Promise<CorpusVerifiedCandidate[]>;readFilterMask(input:{metadataFilter:unknown}):Promise<CorpusCandidateFilterMask>;readResourceProofs():Promise<CorpusQueryResourceProofs>;canonicalBytes():number}
function safeWorkError(error:unknown,pinId?:string):CorpusCandidateError {
  let code:CorpusCandidateErrorCode='CORPUS_CANDIDATE_UNAVAILABLE';
  const ownCode=exactErrorCode(error,CorpusCandidateError.prototype);if(ownCode&&ERROR_CODES.has(ownCode as CorpusCandidateErrorCode))code=ownCode as CorpusCandidateErrorCode;
  // Even an existing domain error can have provider text attached to message/cause.
  return new CorpusCandidateError(code,pinId?{pinId}:undefined);
}
function captureAbortCheck(signal:unknown):()=>void {
  if(signal===undefined)return()=>{};
  // Use captured native methods so caller overrides cannot execute during admission.
  return()=>{
    // Recheck after every await: a genuine signal can acquire accessors while SQL runs.
    if(!signal||typeof signal!=='object'||types.isProxy(signal)||Object.getPrototypeOf(signal)!==nativeAbortPrototype)throw invalid();
    for(const key of Reflect.ownKeys(signal)){const d=Object.getOwnPropertyDescriptor(signal,key);if(!d||!('value'in d))throw invalid();}
    try{nativeAbortState.call(signal);}catch{throw invalid();}
    try{nativeAbortCheck.call(signal);}catch{throw new CorpusCandidateError('CORPUS_CANDIDATE_UNAVAILABLE');}
  };
}
export async function withCorpusCandidateReaderPin<T>(input:{store:PostgresCorpusCandidateReaderStore;scope:CorpusBuildScope;view:CorpusCandidateView;signal?:AbortSignal},work:(boundary:CorpusCandidateReaderWork)=>Promise<T>):Promise<T>{
  // Capture the plain request and authentic store/view references before acquire.
  const descriptors=guarded(()=>{if(!input||types.isProxy(input))throw invalid();const d=Object.getOwnPropertyDescriptors(input);if(Object.getOwnPropertySymbols(input).length||Object.keys(d).some(key=>!['store','scope','view','signal'].includes(key))||['store','scope','view'].some(key=>!d[key])||Object.values(d).some(item=>!('value'in item)||!item.enumerable))throw invalid();return d;});
  const store=descriptors.store.value as PostgresCorpusCandidateReaderStore,view=descriptors.view.value as CorpusCandidateView,scope=guarded(()=>parseCorpusRootScope(copyCorpusCandidateData(descriptors.scope.value))),signal=descriptors.signal?.value as AbortSignal|undefined;
  if(typeof work!=='function'||!clients.has(store))throw invalid();const checkAbort=captureAbortCheck(signal);checkAbort();const pin=await acquirePin(store,{scope,view});
  const started:Promise<unknown>[]=[];let accepting=true,result:T|undefined,failure:unknown,failed=false;
  function track<R>(task:()=>Promise<R>|R):Promise<R>{if(!accepting||typeof task!=='function')throw invalid();const promise=Promise.resolve().then(task);started.push(promise);void promise.catch(()=>undefined);return promise;}
  const boundary:CorpusCandidateReaderWork=Object.freeze({track,readCandidates(batch:readonly CorpusCandidate[]){const captured=parseCorpusCandidates(batch);return track(()=>store.readCandidates({pin,candidates:captured}));},
    readResourceProofs(){return track(()=>store.readResourceProofs({pin}));},canonicalBytes(){return pinIssue(store,pin).canonicalBytes;},
    readFilterMask(input:{metadataFilter:unknown}){const captured=closed(copyCorpusCandidateData(input,65536),['metadataFilter']);return track(()=>store.readFilterMask({pin,metadataFilter:captured.metadataFilter}));}});
  try{checkAbort();await readPin(store,pin,true);checkAbort();result=await work(boundary);}catch(error){failed=true;failure=error;}finally{accepting=false;}
  // Detached provider and SQL work must settle before either release or unknown.
  const settled=await Promise.allSettled(started),rejected=settled.find(item=>item.status==='rejected');if(!failed&&rejected?.status==='rejected'){failed=true;failure=rejected.reason;}
  try{if(failed)throw failure;checkAbort();await readPin(store,pin,true);checkAbort();await finishPin(store,pin,true);checkAbort();return result as T;}
  catch(error){try{await finishPin(store,pin,false);}catch{/* Preserve the primary error and original nonsecret reconciliation handle. */}const safe=safeWorkError(error,pin.pinId);attachPin(safe,pin);throw safe;}
}

export interface CorpusCandidateTombstoneFilter {provider:'milvus'|'elasticsearch';shardId:number;physicalGeneration:string;backendId:string;resourceReferenceId:string;resourceId:string;resourceName:string;milvus?:{expression:string;parameters:Record<string,string|string[]|number>};elasticsearch?:{query:unknown}}
/** Compiles scope/trust/current tombstones only. Custom metadata pre-recall
 * compilation remains outside this profile; canonical post-read checks apply. */
export function compileCorpusCandidateTombstoneFilters(input:{store:PostgresCorpusCandidateReaderStore;view:CorpusCandidateView}):readonly CorpusCandidateTombstoneFilter[]{
  const view=original(input,'view') as CorpusCandidateView,store=original(input,'store') as PostgresCorpusCandidateReaderStore;
  const d=Object.getOwnPropertyDescriptors(input);if(types.isProxy(input)||Reflect.ownKeys(d).length!==2||Object.keys(d).sort().join(',')!=='store,view'||Object.values(d).some(item=>!('value'in item)||!item.enumerable)||views.get(view)?.store!==store||!clients.has(store))throw invalid();
  const result:CorpusCandidateTombstoneFilter[]=[];
  for(const shard of view.root.shards){const tombstones=view.tombstones.filter(id=>corpusBuildShardId(id)===shard.shardId);for(const provider of shard.providers){
    const entry:CorpusCandidateTombstoneFilter={provider:provider.provider,shardId:shard.shardId,physicalGeneration:shard.physicalGeneration,backendId:provider.backendId,resourceReferenceId:provider.resourceReferenceId,resourceId:provider.resourceId,resourceName:provider.resourceName};
    if(provider.provider==='milvus'){
      const parameters:Record<string,string|string[]|number>={tenantId:view.tenantId,corpusId:view.corpusId,shardId:shard.shardId,physicalGeneration:shard.physicalGeneration,trustLevels:[...view.trust]};
      const terms=['tenant_id == {tenantId}','corpus_id == {corpusId}','shard_id == {shardId}','physical_generation == {physicalGeneration}','trust_level in {trustLevels}'];
      tombstones.forEach((id,index)=>{parameters['tombstone'+index]=id;terms.push('document_id != {tombstone'+index+'}');});entry.milvus={expression:terms.join(' && '),parameters};
    }else entry.elasticsearch={query:{bool:{filter:[{term:{tenant_id:view.tenantId}},{term:{corpus_id:view.corpusId}},{term:{shard_id:shard.shardId}},{term:{physical_generation:shard.physicalGeneration}},{terms:{trust_level:[...view.trust]}}],must_not:tombstones.length?[{terms:{document_id:tombstones}}]:[]}}};
    result.push(entry);budget(result,CORPUS_CANDIDATE_LIMITS.filterBytes);
  }}return freeze(result);
}

function filterProtocol<T>(work:()=>T):T {try{return work();}catch(error){throw exactErrorCode(error,CorpusCandidateFilterProtocolError.prototype)==='CAPACITY'?capacity():invalid();}}
/** A copied mask cannot authorize provider work, nor can a settled/unknown pin. */
export function compileCorpusCandidateMetadataFilters(input:{store:PostgresCorpusCandidateReaderStore;mask:CorpusCandidateFilterMask}):readonly CorpusCandidateCompiledMetadataFilter[]{
  const store=original(input,'store') as PostgresCorpusCandidateReaderStore,mask=original(input,'mask') as CorpusCandidateFilterMask;
  const d=Object.getOwnPropertyDescriptors(input);
  if(Reflect.ownKeys(d).length!==2||Object.keys(d).sort().join(',')!=='mask,store'||Object.values(d).some(item=>!('value'in item)||!item.enumerable))throw invalid();
  const issue=filterMasks.get(mask);if(!issue||issue.store!==store||!clients.has(store)||issue.pin.state!=='active'||views.get(issue.view)?.store!==store)throw invalid();
  return filterProtocol(()=>compileCorpusCandidateMetadataFilterData(compileCorpusCandidateTombstoneFilters({store,view:issue.view}),mask));
}

/** The opaque projection remains private; callers receive only citation/parent provenance. */
export function getCorpusVerifiedCandidateDetails(input:{store:PostgresCorpusCandidateReaderStore;view:CorpusCandidateView;candidate:CorpusVerifiedCandidate}):Readonly<{member:CorpusBuildMember;metadata:Record<string,unknown>}>{
 const store=original(input,'store') as PostgresCorpusCandidateReaderStore,view=original(input,'view') as CorpusCandidateView,candidate=original(input,'candidate');
 const d=Object.getOwnPropertyDescriptors(input);if(Object.keys(d).sort().join(',')!=='candidate,store,view'||Reflect.ownKeys(d).length!==3||Object.values(d).some(v=>!('value'in v)||!v.enumerable))throw invalid();
 const issue=candidates.get(candidate);if(!issue||issue.store!==store||issue.view!==view||views.get(view)?.store!==store)throw invalid();
 return freeze({member:issue.member,metadata:issue.metadata});
}
/** Positive membership and canonical post-read checks share the exact pinned header snapshot. */
export function assertCorpusCandidateMaskHit(input:{store:PostgresCorpusCandidateReaderStore;mask:CorpusCandidateFilterMask;candidate:CorpusCandidate|CorpusVerifiedCandidate;header?:{contentVersion:string;trustLevel:RagTrustLevel}}):boolean {
 const store=original(input,'store') as PostgresCorpusCandidateReaderStore,mask=original(input,'mask') as CorpusCandidateFilterMask,value=original(input,'candidate');
 const d=Object.getOwnPropertyDescriptors(input);if(Object.keys(d).some(k=>!['candidate','mask','store','header'].includes(k))||['candidate','mask','store'].some(k=>!d[k])||Reflect.ownKeys(d).length!==Object.keys(d).length||Object.values(d).some(v=>!('value'in v)||!v.enumerable))throw invalid();
 const issued=filterMasks.get(mask);if(!issued||issued.store!==store||issued.pin.state!=='active'||views.get(issued.view)?.store!==store)throw invalid();
 const canonical=candidates.get(value),candidate=canonical?value as CorpusVerifiedCandidate:guarded(()=>parseHit(copyCorpusCandidateData(value))) as CorpusCandidate;
 if(canonical&&(canonical.store!==store||canonical.view!==issued.view))throw invalid();
 const header=issued.headers.get(candidate.documentId),shard=issued.view.root.shards.find(s=>s.shardId===candidate.shardId);
 if(!header||!mask.documentIds.includes(candidate.documentId)||header.documentGeneration!==candidate.documentGeneration||header.shardId!==candidate.shardId||!shard||shard.physicalGeneration!==candidate.physicalGeneration||issued.view.tombstones.includes(candidate.documentId))return false;
 if(d.header){const hints=closed(copyCorpusCandidateData(d.header.value),['contentVersion','trustLevel']);if(hints.contentVersion!==header.contentVersion||typeof hints.trustLevel!=='string'||!issued.view.trust.includes(hints.trustLevel))return false;}
 if(canonical){const safe=candidate as CorpusVerifiedCandidate;return safe.contentVersion===header.contentVersion&&safe.sourceManifestDigest===header.manifestDigest&&(mask.pages===null||safe.page!==null&&mask.pages.includes(safe.page));}
 return true;
}
