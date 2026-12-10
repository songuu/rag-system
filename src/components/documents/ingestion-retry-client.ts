import {parseIngestionRetryEligibility,type IngestionRetryEligibility} from '../../lib/documents/ingestion-retry-eligibility';
import {loadPublicationRecords,isPublicationPending,type PublicationRecord} from './publication-client';
import type {PublicationStorage} from './publication-storage';
import {acceptRetryIntent,beginRetryIntent,readRetryJournal,rejectRetryIntent,type IngestionRecoveryState,type RetryJournal} from './ingestion-retry-state';

export interface IngestionRecoveryScope {readonly mode:'oidc'|'legacy';readonly principalId:string|null;readonly tenantId:string|null;readonly corpusId:string|null}
export interface IngestionRecoveryLocks {request<T>(name:string,options:{signal:AbortSignal},work:()=>Promise<T>):Promise<T>}
export interface IngestionRecoveryOptions {readonly scope:IngestionRecoveryScope;readonly locks?:IngestionRecoveryLocks|null}
export interface IngestionRecoveryResult {readonly outcome:'accepted'|'rejected'|'unknown';readonly child?:PublicationRecord;readonly reason?:string}
interface Observation extends IngestionRecoveryResult {readonly eligibility?:IngestionRetryEligibility}
interface ResponseBody {response:Response;body:unknown}
type JsonRequest=(url:string,init:RequestInit,signal:AbortSignal)=>Promise<ResponseBody>;
const URL_ROOT='/rag-api/documents/publications';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KNOWN_REJECTION:Readonly<Record<string,number>>=Object.freeze({
  INGESTION_RETRY_INVALID:400,INGESTION_RETRY_NOT_FOUND:404,INGESTION_RETRY_NOT_ELIGIBLE:409,
  INGESTION_RETRY_SOURCE_UNAVAILABLE:409,INGESTION_RETRY_LIMIT:409,INGESTION_RETRY_CONFLICT:409,
  INGESTION_RETRY_CANCELLED:409,INGESTION_RETRY_UNAVAILABLE:503,KNOWLEDGE_CONFIG_CHANGED:409,
  KNOWLEDGE_CONFIG_INVALID:400,KNOWLEDGE_CONFIG_UNSUPPORTED:422,KNOWLEDGE_CONFIG_REINDEX_REQUIRED:409,
  MODEL_NOT_ALLOWED:403,REQUEST_BODY_TOO_LARGE:413,
});
const unknown=():Observation=>({outcome:'unknown'});
const fail=()=>new Error('恢复操作无法确认，请核对原请求。');
const readSignal=(signal:AbortSignal)=>AbortSignal.any([signal,AbortSignal.timeout(10_000)]);
const journalGeneration=(journal:RetryJournal)=>JSON.stringify([journal.attempts,journal.intent?.retryRequestId??null,journal.state.kind]);
function object(value:unknown):Record<string,unknown>|null{return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;}
function childRecord(parent:PublicationRecord,body:IngestionRetryEligibility):PublicationRecord|undefined{
  const child=body.child;if(!child)return undefined;
  return Object.freeze({requestId:child.retryRequestId,documentId:'upload:'+child.retryRequestId,name:parent.name,
    createdAt:child.createdAt,phase:child.ingestionState==='failed'||child.ingestionState==='cancelled'?'failed':'pending'});
}
function scopeKey(scope:IngestionRecoveryScope):string{
  if(!scope||!['oidc','legacy'].includes(scope.mode))throw fail();
  const fields=[scope.principalId,scope.tenantId,scope.corpusId];
  if(fields.some(value=>value!==null&&(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)))
    ||scope.mode==='oidc'&&fields.some(value=>value===null))throw fail();
  return JSON.stringify([scope.mode,...fields]);
}
function acceptedPair(value:unknown,parentRequestId:string,retryRequestId:string):{rootRequestId:string;depth:number}|null{
  const v=object(value);
  if(!v||Object.keys(v).length!==11||v.success!==true||v.status!=='accepted'||v.parentRequestId!==parentRequestId||v.retryRequestId!==retryRequestId
    ||v.requestId!==retryRequestId||v.documentId!=='upload:'+retryRequestId||v.backendVerified!==false
    ||typeof v.rootRequestId!=='string'||!UUID.test(v.rootRequestId)||v.rootRequestId===retryRequestId
    ||!Number.isInteger(v.depth)||Number(v.depth)<1||Number(v.depth)>3||typeof v.replayed!=='boolean'
    ||!['queued','running','prepared','failed','cancelled'].includes(String(v.ingestionState)))return null;
  return {rootRequestId:v.rootRequestId,depth:Number(v.depth)};
}

/** A recovery engine owns only the separate intent journal. Task proof stays in its parent client. */
export function createIngestionRecovery(options:IngestionRecoveryOptions,dependencies:{
  storage:PublicationStorage;request:JsonRequest;cancellationBlocked:(record:PublicationRecord)=>boolean;
}){
  const namespace=scopeKey(options.scope),providedLocks=options.locks,identitySupported=options.scope.mode==='oidc';
  function locks():IngestionRecoveryLocks|null{
    if(providedLocks!==undefined)return providedLocks;
    try{
      if(typeof window==='undefined'||typeof navigator==='undefined'||!navigator.locks?.request)return null;
      const native=navigator.locks;
      return {request:async<T>(name:string,settings:{signal:AbortSignal},work:()=>Promise<T>):Promise<T>=>await native.request(name,settings,work)};
    }catch{return null;}
  }
  const supported=()=>identitySupported&&locks()!==null;
  const state=(record:PublicationRecord):IngestionRecoveryState=>Object.freeze({...readRetryJournal(dependencies.storage,record).state,
    supported:supported(),...(!identitySupported?{reason:'IDENTITY_REQUIRED'}:!supported()?{reason:'BROWSER_UNSUPPORTED'}:{})});
  const generation=(record:PublicationRecord)=>journalGeneration(readRetryJournal(dependencies.storage,record));
  const inspect=async(parent:PublicationRecord,signal:AbortSignal):Promise<IngestionRetryEligibility>=>{
    signal.throwIfAborted();
    const bounded=readSignal(signal);
    const {response,body}=await dependencies.request(URL_ROOT+'?'+new URLSearchParams({action:'retry-eligibility',parentRequestId:parent.requestId}),{cache:'no-store'},bounded);
    signal.throwIfAborted();if(!response.ok)throw fail();return parseIngestionRetryEligibility(body,parent.requestId);
  };

  async function reconcile(parent:PublicationRecord,signal:AbortSignal,current:()=>void):Promise<Observation>{
    const initial=readRetryJournal(dependencies.storage,parent);
    if(initial.state.kind==='accepted')return {outcome:'accepted',child:initial.state.child};
    if(initial.state.kind==='rejected')return {outcome:'rejected',reason:initial.state.reason};
    if(initial.state.kind!=='unknown'||!initial.intent)return unknown();
    const retryRequestId=initial.intent.retryRequestId;
    try{
      const bounded=readSignal(signal);
      const {response,body}=await dependencies.request(URL_ROOT+'?'+new URLSearchParams({action:'retry',parentRequestId:parent.requestId,retryRequestId}),{cache:'no-store'},bounded);
      current();signal.throwIfAborted();if(!response.ok)return unknown();
      const proof=acceptedPair(body,parent.requestId,retryRequestId);if(!proof)return unknown();
      // Eligibility supplies canonical creation time only after this exact pair is accepted.
      const eligibility=await inspect(parent,signal);current();signal.throwIfAborted();
      if(eligibility.child?.retryRequestId!==retryRequestId||eligibility.child.rootRequestId!==proof.rootRequestId||eligibility.child.depth!==proof.depth)return unknown();
      const child=childRecord(parent,eligibility)!;
      const latest=readRetryJournal(dependencies.storage,parent);
      if(latest.state.kind==='accepted'&&latest.state.child?.requestId===retryRequestId)return {outcome:'accepted',child:latest.state.child,eligibility};
      if(latest.state.kind!=='unknown'||latest.intent?.retryRequestId!==retryRequestId)return unknown();
      const saved=acceptRetryIntent(dependencies.storage,parent,retryRequestId,child);
      return saved.kind==='accepted'?{outcome:'accepted',child:saved.child,eligibility}:unknown();
    }catch{
      current();signal.throwIfAborted();
      // Another tab's read may have appended the same immutable resolution.
      const latest=readRetryJournal(dependencies.storage,parent).state;
      return latest.kind==='accepted'&&latest.child?.requestId===retryRequestId?{outcome:'accepted',child:latest.child}:unknown();
    }
  }

  async function observe(parent:PublicationRecord,signal:AbortSignal,current:()=>void):Promise<IngestionRetryEligibility|undefined>{
    const before=readRetryJournal(dependencies.storage,parent);
    if(before.state.kind==='corrupt')return undefined;
    if(before.state.kind==='unknown')return (await reconcile(parent,signal,current)).eligibility;
    const eligibility=await inspect(parent,signal);current();signal.throwIfAborted();return eligibility;
  }

  async function recover(parent:PublicationRecord,signal:AbortSignal,current:()=>void,expectedGeneration:string):Promise<IngestionRecoveryResult>{
    // Fixed-instance journals live only in a mount. A lock cannot preserve an
    // unknown dispatch across its independent tabs, so recovery remains read-only.
    if(!identitySupported)throw new Error('缺少可核对的账号身份，当前仅可查询任务状态。');
    const manager=locks();if(!manager)throw new Error('当前浏览器暂不支持安全恢复，请保留原请求。');
    signal.throwIfAborted();
    return manager.request('rag.ingestion-retry.v1:'+namespace+':'+parent.requestId,{signal},async()=>{
      current();signal.throwIfAborted();
      const prior=readRetryJournal(dependencies.storage,parent);
      if(prior.state.kind==='accepted')return {outcome:'accepted',child:prior.state.child};
      if(prior.state.kind==='unknown')return reconcile(parent,signal,current);
      if(prior.state.kind==='corrupt')throw fail();
      // A queued tab's old action may only observe the attempt that appeared
      // since its GET began. An internal GET cannot substitute for a new manual observation.
      if(journalGeneration(prior)!==expectedGeneration)return reconcile(parent,signal,current);
      if(dependencies.cancellationBlocked(parent))throw new Error('取消结果待核对，请先核对原任务。');
      const eligibility=await inspect(parent,signal);current();signal.throwIfAborted();
      if(generation(parent)!==expectedGeneration)return reconcile(parent,signal,current);
      if(eligibility.child)return {outcome:'accepted',child:childRecord(parent,eligibility)};
      if(!eligibility.eligibility.allowed)return {outcome:'rejected',reason:eligibility.eligibility.reason};
      if(loadPublicationRecords(dependencies.storage).filter(isPublicationPending).length>=20)throw new Error('待确认请求较多，请先查询已有发布状态。');
      const intent=beginRetryIntent(dependencies.storage,parent,crypto.randomUUID(),new Date().toISOString());
      // Everything after persistence may have dispatched; failures retain this original pair.
      try{
        current();signal.throwIfAborted();
        const {response,body}=await dependencies.request(URL_ROOT+'?action=retry',{
          method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({parentRequestId:parent.requestId,retryRequestId:intent.retryRequestId}),
        },signal);
        current();signal.throwIfAborted();
        const failure=object(body),detail=object(failure?.error),code=detail?.code;
        if(failure?.success===false&&Object.keys(failure).length===2&&detail&&Object.keys(detail).length===2
          &&typeof detail.message==='string'&&typeof code==='string'&&KNOWN_REJECTION[code]===response.status){
          const latest=readRetryJournal(dependencies.storage,parent);
          if(latest.state.kind==='accepted')return {outcome:'accepted',child:latest.state.child};
          if(latest.state.kind==='unknown'&&latest.intent?.retryRequestId===intent.retryRequestId){
            rejectRetryIntent(dependencies.storage,parent,intent.retryRequestId,code);return {outcome:'rejected',reason:code};
          }
          return unknown();
        }
      }catch{if(signal.aborted)return unknown();current();}
      if(signal.aborted)return unknown();
      try{return await reconcile(parent,signal,current);}catch{return unknown();}
    });
  }
  return Object.freeze({state,generation,inspect,observe,recover});
}
