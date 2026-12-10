import {randomUUID} from 'node:crypto';
import {queryPostgres,type PostgresQueryClient} from '../postgres/client';
import type {CorpusBuildScope} from './corpus-build-protocol';
import {CorpusRootError,copyCorpusRootData,freezeCorpusRootData,corpusRootClosed,corpusRootInvalid,corpusRootUuid,corpusRootDecimal,corpusRootHash,corpusRootInteger,parseCorpusRootScope,parseCorpusRootActor,parseCorpusRootTrust,parseCorpusRoot,computeCorpusRootViewDigest,mapCorpusRootError,type CorpusRootActor,type CorpusRootViewData} from './corpus-root-publication';

declare const issuedView:unique symbol;
/** The brand describes issuance; the private WeakMap enforces it at runtime. */
export type CorpusRootView=CorpusRootViewData&{readonly [issuedView]:true};
export interface CorpusRootReaderPin {readonly pinId:string}
export interface CorpusRootReaderPinReceipt {profile:'corpus-reader-pin/v1';pinId:string;state:'active'|'unknown'|'released';rootId:string;headRevision:string;visibilityEpoch:string;viewDigest:string;resourceVectorDigest:string;resourceCount:number;onlineActivationAllowed:false;physicalDeletionAuthorized:false}
interface ViewIssue {store:PostgresCorpusRootReaderStore}
interface PinIssue {store:PostgresCorpusRootReaderStore;scope:CorpusBuildScope;view:CorpusRootView;pinId:string;secret:string;state:'acquiring'|'active'|'unknown'|'released'}
const clients=new WeakMap<PostgresCorpusRootReaderStore,PostgresQueryClient>();
const views=new WeakMap<object,ViewIssue>();
// Secret material is reachable only through an authentic, non-copyable handle.
const pins=new WeakMap<object,PinIssue>();

export function parseCorpusRootViewData(value:unknown):CorpusRootViewData {
  const r=corpusRootClosed(copyCorpusRootData(value),['profile','tenantId','corpusId','actor','trust','headRevision','visibilityEpoch','aclFingerprint','root','viewDigest','onlineActivationAllowed','physicalDeletionAuthorized']);
  if(r.profile!=='corpus-root-view/v1'||r.onlineActivationAllowed!==false||r.physicalDeletionAuthorized!==false)throw corpusRootInvalid();
  const scope=parseCorpusRootScope({tenantId:r.tenantId,corpusId:r.corpusId}),actor=parseCorpusRootActor(r.actor),trust=parseCorpusRootTrust(r.trust,actor),root=parseCorpusRoot(r.root),headRevision=corpusRootDecimal(r.headRevision),visibilityEpoch=corpusRootDecimal(r.visibilityEpoch,true);
  if(JSON.stringify(trust)!==JSON.stringify(r.trust)||root.tenantId!==scope.tenantId||root.corpusId!==scope.corpusId||root.generation!==headRevision||BigInt(visibilityEpoch)<BigInt(root.publishedVisibilityEpoch))throw corpusRootInvalid();
  const view:CorpusRootViewData={profile:'corpus-root-view/v1',...scope,actor,trust,headRevision,visibilityEpoch,aclFingerprint:corpusRootHash(r.aclFingerprint),root,viewDigest:corpusRootHash(r.viewDigest),onlineActivationAllowed:false,physicalDeletionAuthorized:false};
  if(view.viewDigest!==computeCorpusRootViewDigest(view))throw corpusRootInvalid();return freezeCorpusRootData(view);
}
export function parseCorpusRootReaderPin(value:unknown):CorpusRootReaderPinReceipt {
  const r=corpusRootClosed(copyCorpusRootData(value),['profile','pinId','state','rootId','headRevision','visibilityEpoch','viewDigest','resourceVectorDigest','resourceCount','onlineActivationAllowed','physicalDeletionAuthorized']);
  if(r.profile!=='corpus-reader-pin/v1'||r.state!=='active'&&r.state!=='unknown'&&r.state!=='released'||r.onlineActivationAllowed!==false||r.physicalDeletionAuthorized!==false)throw corpusRootInvalid();
  const resourceCount=corpusRootInteger(r.resourceCount,2,16);if(resourceCount%2)throw corpusRootInvalid();
  return freezeCorpusRootData({profile:'corpus-reader-pin/v1',pinId:corpusRootUuid(r.pinId),state:r.state,rootId:corpusRootUuid(r.rootId),headRevision:corpusRootDecimal(r.headRevision),visibilityEpoch:corpusRootDecimal(r.visibilityEpoch,true),viewDigest:corpusRootHash(r.viewDigest),resourceVectorDigest:corpusRootHash(r.resourceVectorDigest),resourceCount,onlineActivationAllowed:false,physicalDeletionAuthorized:false});
}
/** Private metadata adapter. Neither DTO parsing nor JavaScript issuance replaces SQL admission. */
export class PostgresCorpusRootReaderStore {
  constructor(client:PostgresQueryClient){if(!client||typeof client.query!=='function')throw corpusRootInvalid();clients.set(this,client);}
  async readView(input:{scope:CorpusBuildScope;actor:CorpusRootActor;trust:readonly string[]}):Promise<CorpusRootView|undefined>{
    const r=corpusRootClosed(copyCorpusRootData(input),['scope','actor','trust']),scope=parseCorpusRootScope(r.scope),actor=parseCorpusRootActor(r.actor),trust=parseCorpusRootTrust(r.trust,actor);
    return call(this,'rag_read_corpus_root_view($1,$2,$3::jsonb,$4::text[])',[scope.tenantId,scope.corpusId,JSON.stringify(actor),trust],false,undefined,value=>{
      if(value===null)return undefined;const parsed=parseCorpusRootViewData(value);
      if(parsed.tenantId!==scope.tenantId||parsed.corpusId!==scope.corpusId||JSON.stringify(parsed.actor)!==JSON.stringify(actor)||JSON.stringify(parsed.trust)!==JSON.stringify(trust))throw corpusRootInvalid();
      const view=parsed as CorpusRootView;views.set(view,{store:this});return view;
    });
  }
  async acquireReaderPin(input:{scope:CorpusBuildScope;view:CorpusRootView}):Promise<CorpusRootReaderPin>{return acquirePin(this,input);}
  async readReaderPin(input:{pin:CorpusRootReaderPin;requireCurrent:boolean}):Promise<CorpusRootReaderPinReceipt>{
    const r=corpusRootClosed(copyCorpusRootData(input),['pin','requireCurrent']);if(typeof r.requireCurrent!=='boolean')throw corpusRootInvalid();
    return readPin(this,originalProperty(input,'pin'),r.requireCurrent);
  }
  async assertCurrent(input:{pin:CorpusRootReaderPin}):Promise<CorpusRootReaderPinReceipt>{corpusRootClosed(copyCorpusRootData(input),['pin']);return readPin(this,originalProperty(input,'pin'),true);}
  /** Ordinary callers can retain protection; only the complete work boundary may release it. */
  async finishReaderPin(input:{pin:CorpusRootReaderPin;outcome:'unknown'}):Promise<CorpusRootReaderPinReceipt>{const r=corpusRootClosed(copyCorpusRootData(input),['pin','outcome']);if(r.outcome!=='unknown')throw corpusRootInvalid();return finishPin(this,originalProperty(input,'pin'),false);}
}
function originalProperty(value:object,key:string):object {return Object.getOwnPropertyDescriptor(value,key)!.value as object;}
function issue(store:PostgresCorpusRootReaderStore,pin:object):PinIssue {const found=pins.get(pin);if(!found||found.store!==store||!clients.has(store))throw corpusRootInvalid();return found;}
function checkReceipt(receipt:CorpusRootReaderPinReceipt,p:PinIssue){if(receipt.pinId!==p.pinId||receipt.rootId!==p.view.root.rootId||receipt.headRevision!==p.view.headRevision||receipt.visibilityEpoch!==p.view.visibilityEpoch||receipt.viewDigest!==p.view.viewDigest||receipt.resourceVectorDigest!==p.view.root.resourceVectorDigest||receipt.resourceCount!==p.view.root.shards.length*2)throw corpusRootInvalid();}
async function acquirePin(store:PostgresCorpusRootReaderStore,input:{scope:CorpusBuildScope;view:CorpusRootView}):Promise<CorpusRootReaderPin>{
  const r=corpusRootClosed(copyCorpusRootData(input),['scope','view']),scope=parseCorpusRootScope(r.scope),view=originalProperty(input,'view') as CorpusRootView;
  if(views.get(view)?.store!==store||view.tenantId!==scope.tenantId||view.corpusId!==scope.corpusId)throw corpusRootInvalid();
  // Capture both UUIDs and the exact immutable view before the first asynchronous call.
  const pinId=randomUUID(),secret=randomUUID(),handle=freezeCorpusRootData({pinId}),p:PinIssue={store,scope,view,pinId,secret,state:'acquiring'};pins.set(handle,p);
  try{await call(store,'rag_acquire_corpus_reader_pin($1::uuid,$2::uuid,$3,$4,$5::jsonb,$6::text[],$7::jsonb)',[pinId,secret,scope.tenantId,scope.corpusId,JSON.stringify(view.actor),view.trust,JSON.stringify(view)],'pin',{pinId},value=>{const receipt=parseCorpusRootReaderPin(value);checkReceipt(receipt,p);if(receipt.state!=='active')throw corpusRootInvalid();return receipt;});p.state='active';return handle;}
  catch(error){p.state='unknown';const safe=error instanceof CorpusRootError?error:new CorpusRootError('CORPUS_ROOT_PIN_UNKNOWN',{pinId});attachPin(safe,handle);throw safe;}
}
async function readPin(store:PostgresCorpusRootReaderStore,handle:object,requireCurrent:boolean):Promise<CorpusRootReaderPinReceipt>{
  const p=issue(store,handle);if(requireCurrent&&p.state!=='active')throw new CorpusRootError('CORPUS_ROOT_CONFLICT',{pinId:p.pinId});
  return call(store,'rag_read_corpus_reader_pin($1::uuid,$2::uuid,$3,$4,$5::boolean)',[p.pinId,p.secret,p.scope.tenantId,p.scope.corpusId,requireCurrent],false,{pinId:p.pinId},value=>{const receipt=parseCorpusRootReaderPin(value);checkReceipt(receipt,p);if(receipt.state==='unknown'||receipt.state==='released')p.state=receipt.state;if(requireCurrent&&receipt.state!=='active')throw corpusRootInvalid();return receipt;});
}
async function finishPin(store:PostgresCorpusRootReaderStore,handle:object,settled:boolean):Promise<CorpusRootReaderPinReceipt>{
  const p=issue(store,handle);if(settled&&p.state!=='active')throw new CorpusRootError('CORPUS_ROOT_PIN_UNKNOWN',{pinId:p.pinId});
  // A failed finish cannot be retried as a release, even if the original ACK was merely lost.
  if(!settled&&p.state==='released')throw new CorpusRootError('CORPUS_ROOT_CONFLICT',{pinId:p.pinId});
  try{return await call(store,'rag_finish_corpus_reader_pin($1::uuid,$2::uuid,$3,$4,$5::boolean)',[p.pinId,p.secret,p.scope.tenantId,p.scope.corpusId,settled],'pin',{pinId:p.pinId},value=>{const receipt=parseCorpusRootReaderPin(value);checkReceipt(receipt,p);if(receipt.state!==(settled?'released':'unknown'))throw corpusRootInvalid();p.state=receipt.state;return receipt;});}
  catch(error){p.state='unknown';attachPin(error,handle);throw error;}
}
function attachPin(error:unknown,handle:object){if(error&&typeof error==='object'){try{Object.defineProperty(error,'pin',{value:handle,enumerable:false,configurable:true});}catch{/* Frozen work failures retain their original identity. */}}}
async function call<T>(store:PostgresCorpusRootReaderStore,expression:string,values:unknown[],mutation:'pin'|false,identity:{pinId:string}|undefined,parse:(value:unknown)=>T):Promise<T>{
  const client=clients.get(store);if(!client)throw corpusRootInvalid();try{const result=await queryPostgres<{result:unknown}>(client,'select public.'+expression+' as result',values,'control private corpus root reader');if(result.rows.length!==1)throw corpusRootInvalid();return parse(result.rows[0]?.result);}catch(error){throw mapCorpusRootError(error,mutation,identity);}
}
/** Start every private RPC through track, so detached work remains inside the pin boundary. */
export interface CorpusRootReaderWork {track<T>(work:()=>Promise<T>|T):Promise<T>}
/** Pin lifetime follows every tracked task, including tasks detached from the callback result. */
export async function withCorpusRootReaderPin<T>(input:{store:PostgresCorpusRootReaderStore;scope:CorpusBuildScope;view:CorpusRootView;signal?:AbortSignal},work:(boundary:CorpusRootReaderWork)=>Promise<T>):Promise<T>{
  const {store,signal}=input;signal?.throwIfAborted();const pin=await acquirePin(store,{scope:input.scope,view:input.view});
  const started:Promise<unknown>[]=[];let accepting=true,result:T|undefined,failure:unknown,failed=false;
  const boundary:CorpusRootReaderWork=Object.freeze({track<R>(task:()=>Promise<R>|R):Promise<R>{if(!accepting||typeof task!=='function')throw corpusRootInvalid();const promise=Promise.resolve().then(task);started.push(promise);void promise.catch(()=>undefined);return promise;}});
  try{signal?.throwIfAborted();await readPin(store,pin,true);signal?.throwIfAborted();result=await work(boundary);}
  catch(error){failed=true;failure=error;}
  finally{accepting=false;}
  // Never race this drainage against an outer timeout: that could release live RPCs.
  const settled=await Promise.allSettled(started);const rejected=settled.find(item=>item.status==='rejected');if(!failed&&rejected?.status==='rejected'){failed=true;failure=rejected.reason;}
  try{if(failed)throw failure;signal?.throwIfAborted();await readPin(store,pin,true);signal?.throwIfAborted();await finishPin(store,pin,true);signal?.throwIfAborted();return result as T;}
  catch(error){try{await finishPin(store,pin,false);}catch{/* Preserve the primary failure; the original handle remains available for reconciliation. */}attachPin(error,pin);throw error;}
}
