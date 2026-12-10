import {createHash} from 'node:crypto';
import {types} from 'node:util';
import {corpusBuildShardId} from './corpus-build-protocol';
import {parseKnowledgeMetadataFields,type MetadataField,type MetadataFilter} from '../knowledge/config-schema';
import {parseDocumentMetadata,type DocumentMetadata} from './document-metadata';
import {matchesPublicationMetadataFilter,resolvePublicationMetadataFilter,publicationMetadataFilterDigest} from './publication-metadata-filter';
import type {CorpusCandidateViewData,CorpusCandidateTombstoneFilter} from './corpus-candidate-read';

interface Inactive {onlineActivationAllowed:false;physicalDeletionAuthorized:false}
export interface CorpusCandidateFilterDocument {
 documentId:string;documentGeneration:string;shardId:number;contentVersion:string;manifestDigest:string;
 sourceJson:string;sourceCreatedAt:string;projectionDigest:string;
}
export interface CorpusCandidateFilterDocuments extends Inactive {
 profile:'corpus-candidate-filter-documents/v1';pinId:string;rootId:string;headRevision:string;visibilityEpoch:string;viewDigest:string;
 documentCount:number;documents:CorpusCandidateFilterDocument[];receiptDigest:string;
}
export interface CorpusCandidateFilterMaskData extends Inactive {
 profile:'corpus-candidate-filter-mask/v1';pinId:string;rootId:string;viewDigest:string;predicateDigest:string;
 documentIds:string[];pages:null|number[];maskDigest:string;
}
export interface CorpusCandidateCompiledMetadataFilter extends Omit<CorpusCandidateTombstoneFilter,'milvus'> {
 skip:boolean;milvus?:{expression:string;parameters:Record<string,string|string[]|number|number[]>};
}
export class CorpusCandidateFilterProtocolError extends Error {
 readonly code:'INVALID'|'CAPACITY';
 constructor(code:'INVALID'|'CAPACITY') {super('The private corpus metadata filter could not be verified.');this.name='CorpusCandidateFilterProtocolError';this.code=code;}
}
export const CORPUS_CANDIDATE_FILTER_LIMITS=Object.freeze({documents:1000,snapshotBytes:16*1024*1024,rowBytes:32*1024,sourceBytes:16*1024,requestBytes:32*1024,compiledBytes:256*1024});
const documentFields=['documentId','documentGeneration','shardId','contentVersion','manifestDigest','sourceJson','sourceCreatedAt'];
const flags=['onlineActivationAllowed','physicalDeletionAuthorized'];
const hashPattern=/^sha256:[a-f0-9]{64}$/;
const uuidPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const invalid=()=>new CorpusCandidateFilterProtocolError('INVALID');
const capacity=()=>new CorpusCandidateFilterProtocolError('CAPACITY');
function guard<T>(work:()=>T):T {try{return work();}catch(error){
 if(error&&typeof error==='object'&&!types.isProxy(error)&&Object.getPrototypeOf(error)===CorpusCandidateFilterProtocolError.prototype){const d=Object.getOwnPropertyDescriptor(error,'code');if(d&&'value'in d&&(d.value==='INVALID'||d.value==='CAPACITY'))throw new CorpusCandidateFilterProtocolError(d.value);}
 throw invalid();
}}
function copyData<T>(input:T,maxBytes:number):T {
 const ancestors=new Set<object>();let nodes=0,used=0;
 const charge=(n:number)=>{used+=n;if(used>maxBytes)throw capacity();};
 function walk(value:unknown,depth:number):unknown {
  if(++nodes>200000||depth>16)throw invalid();
  if(value===null){charge(4);return value;}
  if(typeof value==='string'){if(Buffer.from(value,'utf8').toString('utf8')!==value)throw invalid();if(Buffer.byteLength(value,'utf8')>maxBytes)throw capacity();charge(Buffer.byteLength(JSON.stringify(value),'utf8'));return value;}
  if(typeof value==='boolean'){charge(value?4:5);return value;}
  if(typeof value==='number'){if(!Number.isFinite(value))throw invalid();charge(JSON.stringify(value).length);return value;}
  if(!value||typeof value!=='object'||types.isProxy(value)||ancestors.has(value)||Object.getOwnPropertySymbols(value).length)throw invalid();
  const array=Array.isArray(value),prototype=Object.getPrototypeOf(value);
  if(array?prototype!==Array.prototype:prototype!==Object.prototype&&prototype!==null)throw invalid();
  const descriptors=Object.getOwnPropertyDescriptors(value);ancestors.add(value);charge(2);let output:unknown;
  if(array){if(value.length>1000)throw capacity();if(Object.keys(descriptors).length!==value.length+1)throw invalid();
   output=Array.from({length:value.length},(_,i)=>{const d=descriptors[String(i)];if(!d||!('value'in d)||!d.enumerable)throw invalid();if(i)charge(1);return walk(d.value,depth+1);});
  }else output=Object.fromEntries(Object.entries(descriptors).map(([key,d],i)=>{if(!('value'in d)||!d.enumerable||Buffer.from(key,'utf8').toString('utf8')!==key)throw invalid();charge(Buffer.byteLength(JSON.stringify(key),'utf8')+1+(i?1:0));return [key,walk(d.value,depth+1)];}));
  ancestors.delete(value);return output;
 }
 return walk(input,0) as T;
}
function object(value:unknown,fields:readonly string[],optional:readonly string[]=[]):Record<string,unknown> {
 if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();const keys=Object.keys(value);
 if(keys.some(k=>!fields.includes(k)&&!optional.includes(k))||fields.some(k=>!Object.hasOwn(value,k)))throw invalid();return value as Record<string,unknown>;
}
function text(value:unknown,max:number):string {if(typeof value!=='string'||!value||value!==value.trim()||/[\u0000-\u001f\u007f]/.test(value)||Buffer.from(value,'utf8').toString('utf8')!==value)throw invalid();if(Buffer.byteLength(value,'utf8')>max)throw capacity();return value;}
function digest(value:unknown):string {if(typeof value!=='string'||!hashPattern.test(value))throw invalid();return value;}
function uuid(value:unknown):string {if(typeof value!=='string'||!uuidPattern.test(value))throw invalid();return value;}
function integer(value:unknown,min:number,max:number):number {if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw invalid();return value;}
function decimal(value:unknown,allowZero=false):string {if(typeof value!=='string'||!(allowZero?/^(0|[1-9][0-9]{0,18})$/:/^[1-9][0-9]{0,18}$/).test(value)||BigInt(value)>BigInt('9223372036854775807'))throw invalid();return value;}
function inactive(value:Record<string,unknown>){if(value.onlineActivationAllowed!==false||value.physicalDeletionAuthorized!==false)throw invalid();}
function compare(a:string,b:string){return Buffer.compare(Buffer.from(a,'utf8'),Buffer.from(b,'utf8'));}
function freeze<T>(value:T):T {if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}
function timestamp(value:unknown):string {
 const raw=text(value,64);if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(raw)||raw.startsWith('0000'))throw invalid();
 const date=new Date(raw);if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,19)!==raw.slice(0,19))throw invalid();return date.toISOString();
}
function frames(values:readonly string[]):string {const h=createHash('sha256');let total=0;for(const value of values){if(typeof value!=='string'||Buffer.from(value,'utf8').toString('utf8')!==value)throw invalid();const b=Buffer.from(value,'utf8');total+=b.length+4;if(total>CORPUS_CANDIDATE_FILTER_LIMITS.snapshotBytes)throw capacity();const n=Buffer.allocUnsafe(4);n.writeUInt32BE(b.length);h.update(n).update(b);}return 'sha256:'+h.digest('hex');}
function projectionBody(value:unknown):Omit<CorpusCandidateFilterDocument,'projectionDigest'> {
 const r=object(copyData(value,CORPUS_CANDIDATE_FILTER_LIMITS.rowBytes),documentFields,['projectionDigest']);
 const documentId=text(r.documentId,256),shardId=integer(r.shardId,0,7),documentGeneration=decimal(r.documentGeneration);
 if(corpusBuildShardId(documentId)!==shardId||BigInt(documentGeneration)>BigInt(Number.MAX_SAFE_INTEGER))throw invalid();
 if(typeof r.sourceJson!=='string')throw invalid();if(Buffer.byteLength(r.sourceJson,'utf8')>CORPUS_CANDIDATE_FILTER_LIMITS.sourceBytes)throw capacity();timestamp(r.sourceCreatedAt);
 return {documentId,documentGeneration,shardId,contentVersion:digest(r.contentVersion),manifestDigest:digest(r.manifestDigest),sourceJson:r.sourceJson,sourceCreatedAt:r.sourceCreatedAt as string};
}
export function computeCorpusCandidateFilterProjectionDigest(viewDigest:string,pinId:string,value:Omit<CorpusCandidateFilterDocument,'projectionDigest'>):string {return guard(()=>{
 const d=projectionBody(value);return frames(['corpus-candidate/filter-document/v1',digest(viewDigest),uuid(pinId),d.documentId,d.documentGeneration,String(d.shardId),d.contentVersion,d.manifestDigest,d.sourceJson,d.sourceCreatedAt]);
});}
export function computeCorpusCandidateFilterDocumentsDigest(value:Omit<CorpusCandidateFilterDocuments,'receiptDigest'>):string {return guard(()=>{
 const r=object(copyData(value,CORPUS_CANDIDATE_FILTER_LIMITS.snapshotBytes),['profile','pinId','rootId','headRevision','visibilityEpoch','viewDigest','documentCount','documents',...flags],['receiptDigest']);
 if(!Array.isArray(r.documents)||r.documents.length>1000)throw invalid();
 return frames(['corpus-candidate/filter-documents/v1',uuid(r.pinId),uuid(r.rootId),decimal(r.headRevision),decimal(r.visibilityEpoch,true),digest(r.viewDigest),String(integer(r.documentCount,0,1000)),...r.documents.map(row=>digest((row as CorpusCandidateFilterDocument).projectionDigest))]);
});}
function maskBody(value:unknown):Omit<CorpusCandidateFilterMaskData,'maskDigest'> {
 const r=object(copyData(value,1024*1024),['profile','pinId','rootId','viewDigest','predicateDigest','documentIds','pages',...flags],['maskDigest']);inactive(r);
 if(r.profile!=='corpus-candidate-filter-mask/v1'||!Array.isArray(r.documentIds)||r.documentIds.length>1000||r.pages!==null&&!Array.isArray(r.pages))throw invalid();
 const documentIds=r.documentIds.map(id=>text(id,256));for(let i=1;i<documentIds.length;i++)if(compare(documentIds[i-1],documentIds[i])>=0)throw invalid();
 const pages=r.pages===null?null:(r.pages as unknown[]).map(v=>integer(v,0,Number.MAX_SAFE_INTEGER));if(pages)for(let i=1;i<pages.length;i++)if(pages[i-1]>=pages[i])throw invalid();
 return {profile:'corpus-candidate-filter-mask/v1',pinId:uuid(r.pinId),rootId:uuid(r.rootId),viewDigest:digest(r.viewDigest),predicateDigest:digest(r.predicateDigest),documentIds,pages,onlineActivationAllowed:false,physicalDeletionAuthorized:false};
}
export function computeCorpusCandidateFilterMaskDigest(value:Omit<CorpusCandidateFilterMaskData,'maskDigest'>):string {return guard(()=>{const r=maskBody(value);return frames(['corpus-candidate/filter-mask/v1',r.viewDigest,r.pinId,r.rootId,r.predicateDigest,String(r.documentIds.length),...r.documentIds,r.pages===null?'null':String(r.pages.length),...(r.pages??[]).map(String)]);});}
function viewData(value:CorpusCandidateViewData):CorpusCandidateViewData {
 const v=copyData(value,384*1024);if(v.profile!=='corpus-candidate-view/v1'||!v.root||!Array.isArray(v.root.shards)||!Array.isArray(v.tombstones)||v.tombstones.length>1000||typeof v.recipeJson!=='string')throw invalid();
 uuid(v.root.rootId);digest(v.viewDigest);decimal(v.headRevision);decimal(v.visibilityEpoch,true);integer(v.allowedDocumentCount,0,1000);
 integer(v.root.documentCount,1,1000);if(v.root.tenantId!==v.tenantId||v.root.corpusId!==v.corpusId)throw invalid();
 for(let i=0;i<v.tombstones.length;i++){text(v.tombstones[i],256);if(i&&compare(v.tombstones[i-1],v.tombstones[i])>=0)throw invalid();}
 if(v.allowedDocumentCount!==v.root.documentCount-v.tombstones.length||v.onlineActivationAllowed!==false||v.physicalDeletionAuthorized!==false)throw invalid();
 return v;
}
function recipe(view:CorpusCandidateViewData):{fields:MetadataField[];defaults:MetadataFilter[]} {
 if(Buffer.byteLength(view.recipeJson,'utf8')>48*1024)throw capacity();const r=object(copyData(JSON.parse(view.recipeJson),48*1024),['embedding','metadataFields','defaultFilter']);
 const fields=parseKnowledgeMetadataFields(r.metadataFields),defaults=resolvePublicationMetadataFilter(r.defaultFilter,[],fields);return {fields,defaults};
}
function source(row:CorpusCandidateFilterDocument,fields:readonly MetadataField[]):{originalName:string;sourceKind:string;documentMetadata:DocumentMetadata;createdAt:string} {
 const r=object(copyData(JSON.parse(row.sourceJson),CORPUS_CANDIDATE_FILTER_LIMITS.sourceBytes),['originalName','sourceKind','documentMetadata']);
 if(Buffer.byteLength(JSON.stringify(r.documentMetadata),'utf8')>4096)throw capacity();
 return {originalName:text(r.originalName,512),sourceKind:text(r.sourceKind,64),documentMetadata:parseDocumentMetadata(r.documentMetadata,fields),createdAt:timestamp(row.sourceCreatedAt)};
}
/** Data validation only; the reader store separately issues authority. */
export function parseCorpusCandidateFilterDocuments(value:unknown,view:CorpusCandidateViewData,pinId:string):CorpusCandidateFilterDocuments {return guard(()=>{
 const v=viewData(view),r=object(copyData(value,CORPUS_CANDIDATE_FILTER_LIMITS.snapshotBytes),['profile','pinId','rootId','headRevision','visibilityEpoch','viewDigest','documentCount','documents','receiptDigest',...flags]);inactive(r);
 if(r.profile!=='corpus-candidate-filter-documents/v1'||r.pinId!==uuid(pinId)||r.rootId!==v.root.rootId||r.headRevision!==v.headRevision||r.visibilityEpoch!==v.visibilityEpoch||r.viewDigest!==v.viewDigest||!Array.isArray(r.documents))throw invalid();
 const documentCount=integer(r.documentCount,0,1000);if(documentCount!==v.allowedDocumentCount||r.documents.length!==documentCount)throw invalid();const {fields}=recipe(v);
 const documents=r.documents.map(value=>{const d=projectionBody(value),raw=object(value,[...documentFields,'projectionDigest']);
  if(v.tombstones.includes(d.documentId)||!v.root.shards.some(s=>s.shardId===d.shardId)||digest(raw.projectionDigest)!==computeCorpusCandidateFilterProjectionDigest(v.viewDigest,pinId,d))throw invalid();
  const row={...d,projectionDigest:raw.projectionDigest as string};source(row,fields);return row;
 });
 for(let i=1;i<documents.length;i++)if(compare(documents[i-1].documentId,documents[i].documentId)>=0)throw invalid();
 const result:CorpusCandidateFilterDocuments={profile:'corpus-candidate-filter-documents/v1',pinId,rootId:v.root.rootId,headRevision:v.headRevision,visibilityEpoch:v.visibilityEpoch,viewDigest:v.viewDigest,documentCount,documents,receiptDigest:digest(r.receiptDigest),onlineActivationAllowed:false,physicalDeletionAuthorized:false};
 if(result.receiptDigest!==computeCorpusCandidateFilterDocumentsDigest(result))throw invalid();return freeze(result);
});}
export function createCorpusCandidateFilterMaskData(snapshot:CorpusCandidateFilterDocuments,view:CorpusCandidateViewData,requestedFilter:unknown=[]):CorpusCandidateFilterMaskData {return guard(()=>{
 const v=viewData(view),captured=copyData(snapshot,CORPUS_CANDIDATE_FILTER_LIMITS.snapshotBytes),s=parseCorpusCandidateFilterDocuments(captured,v,uuid(captured.pinId)),{fields,defaults}=recipe(v),request=copyData(requestedFilter,CORPUS_CANDIDATE_FILTER_LIMITS.requestBytes);
 if(Array.isArray(request)&&request.length+defaults.length>32)throw capacity();const filters=resolvePublicationMetadataFilter(defaults,request,fields),documentFilters=filters.filter(f=>f.field!=='page_number');
 const documentIds=s.documents.filter(row=>matchesPublicationMetadataFilter(source(row,fields),{},documentFilters,fields)).map(row=>row.documentId);
 let pages:number[]|null=null;for(const f of filters.filter(f=>f.field==='page_number')){const values=(f.operator==='in'?f.value as unknown[]:[f.value]).filter((v):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0),selected=[...new Set(values)].sort((a,b)=>a-b);pages=pages===null?selected:pages.filter(n=>selected.includes(n));}
 const body:Omit<CorpusCandidateFilterMaskData,'maskDigest'>={profile:'corpus-candidate-filter-mask/v1',pinId:s.pinId,rootId:s.rootId,viewDigest:s.viewDigest,predicateDigest:publicationMetadataFilterDigest(filters,fields),documentIds,pages,onlineActivationAllowed:false,physicalDeletionAuthorized:false};
 return freeze({...body,maskDigest:computeCorpusCandidateFilterMaskDigest(body)});
});}
/** Pure data compiler; callers must validate the store-issued mask first. */
export function compileCorpusCandidateMetadataFilterData(baseTombstoneFilters:readonly CorpusCandidateTombstoneFilter[],maskData:CorpusCandidateFilterMaskData):CorpusCandidateCompiledMetadataFilter[] {return guard(()=>{
 const base=copyData(baseTombstoneFilters,CORPUS_CANDIDATE_FILTER_LIMITS.compiledBytes),mask=maskBody(maskData),original=copyData(maskData,1024*1024);
 if(digest(original.maskDigest)!==computeCorpusCandidateFilterMaskDigest(mask)||!Array.isArray(base)||base.length>16||base.length%2)throw invalid();
 const pairs=new Map<number,Set<string>>(),generations=new Map<number,string>();
 const result=base.map(value=>{
  if(value.provider!=='milvus'&&value.provider!=='elasticsearch')throw invalid();const r=object(value,['provider','shardId','physicalGeneration','backendId','resourceReferenceId','resourceId','resourceName',value.provider]);
  const shardId=integer(r.shardId,0,7),generation=uuid(r.physicalGeneration),seen=pairs.get(shardId)??new Set<string>();if(seen.has(value.provider)||generations.has(shardId)&&generations.get(shardId)!==generation)throw invalid();seen.add(value.provider);pairs.set(shardId,seen);generations.set(shardId,generation);
  uuid(r.backendId);uuid(r.resourceReferenceId);text(r.resourceId,256);text(r.resourceName,128);
  const ids=mask.documentIds.filter(id=>corpusBuildShardId(id)===shardId),skip=ids.length===0||mask.pages?.length===0;
  if(value.provider==='milvus'){
   const m=object(r.milvus,['expression','parameters']);text(m.expression,256*1024);if(!m.parameters||typeof m.parameters!=='object'||Array.isArray(m.parameters))throw invalid();
   if(['allowedDocumentIds','allowedPages','noCandidates'].some(k=>Object.hasOwn(m.parameters as object,k)))throw invalid();
   const originalParameters=m.parameters as Record<string,string|string[]|number|number[]>;
   const milvus=skip?{expression:'id == {noCandidates}',parameters:{noCandidates:''}}:{expression:m.expression+' && document_id in {allowedDocumentIds}'+(mask.pages===null?'':' && page in {allowedPages}'),parameters:{...originalParameters,allowedDocumentIds:ids,...(mask.pages===null?{}:{allowedPages:mask.pages})}};
   return {...value,skip,milvus};
  }
  const e=object(r.elasticsearch,['query']);const query=skip?{match_none:{}}:{bool:{filter:[e.query,{terms:{document_id:ids}},...(mask.pages===null?[]:[{terms:{page:mask.pages}}])]}};
  return {...value,skip,elasticsearch:{query}};
 });
 if([...pairs.values()].some(s=>s.size!==2)||mask.documentIds.some(id=>!pairs.has(corpusBuildShardId(id))))throw invalid();
 copyData(result,CORPUS_CANDIDATE_FILTER_LIMITS.compiledBytes);return freeze(result);
});}
