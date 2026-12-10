import {parsePublicationRecords,type PublicationRecord} from './publication-client';
import type {PublicationStorage} from './publication-storage';

export const INGESTION_RETRY_JOURNAL_PREFIX='rag.ingestion-retry.v1:';
export const INGESTION_RETRY_LOCAL_ATTEMPTS=16;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CODE=/^[A-Z][A-Z0-9_]{0,63}$/;
export interface RetryIntent {
  readonly version:1;readonly parentRequestId:string;readonly parentDocumentId:string;
  readonly parentName:string;readonly parentCreatedAt:string;readonly retryRequestId:string;readonly requestedAt:string;
}
export interface IngestionRecoveryState {
  readonly kind:'none'|'unknown'|'accepted'|'rejected'|'corrupt';readonly blocked:boolean;
  readonly supported:boolean;readonly child?:PublicationRecord;readonly reason?:string;readonly retryRequestId?:string;
}
interface Resolution {readonly intent:string;readonly kind:'accepted'|'rejected';readonly child?:PublicationRecord;readonly reason?:string}
export interface RetryJournal {readonly state:IngestionRecoveryState;readonly intent?:RetryIntent;readonly attempts:number}
const invalid=()=>new Error('恢复记录无法核对，请保留原请求并恢复浏览器存储。');
function obj(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
function keys(value:Record<string,unknown>,allowed:string[]){if(Object.keys(value).length!==allowed.length||Object.keys(value).some(k=>!allowed.includes(k)))throw invalid();}
function record(input:PublicationRecord):PublicationRecord{
  const value=obj(input);
  if(typeof value.requestId!=='string'||value.requestId.length!==36||typeof value.documentId!=='string'||value.documentId.length!==43
    ||typeof value.name!=='string'||value.name.length>200||typeof value.createdAt!=='string'||value.createdAt.length>64)throw invalid();
  const parsed=parsePublicationRecords(JSON.stringify([{requestId:value.requestId,documentId:value.documentId,name:value.name,createdAt:value.createdAt,phase:value.phase}]))[0];
  if(!parsed||!UUID.test(parsed.requestId))throw invalid();return Object.freeze(parsed);
}
function iso(value:unknown):value is string{return typeof value==='string'&&value.length===24&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;}
function intentValue(value:unknown,parent:PublicationRecord):RetryIntent{
  const v=obj(value);keys(v,['version','parentRequestId','parentDocumentId','parentName','parentCreatedAt','retryRequestId','requestedAt']);
  if(v.version!==1||v.parentRequestId!==parent.requestId||v.parentDocumentId!==parent.documentId||v.parentName!==parent.name||v.parentCreatedAt!==parent.createdAt
    ||typeof v.retryRequestId!=='string'||!UUID.test(v.retryRequestId)||v.retryRequestId===parent.requestId||!iso(v.requestedAt))throw invalid();
  return Object.freeze(v) as unknown as RetryIntent;
}
function resolutionValue(value:unknown,intent:RetryIntent,parent:PublicationRecord):Resolution{
  const v=obj(value);
  if(v.intent!==JSON.stringify(intent))throw invalid();
  if(v.kind==='accepted'){
    keys(v,['intent','kind','child']);keys(obj(v.child),['requestId','documentId','name','createdAt','phase']);const child=record(obj(v.child) as unknown as PublicationRecord);
    if(child.requestId!==intent.retryRequestId||child.name!==parent.name||!iso(child.createdAt)||!['pending','failed'].includes(child.phase))throw invalid();
    return Object.freeze({intent:v.intent as string,kind:'accepted',child});
  }
  keys(v,['intent','kind','reason']);
  if(v.kind!=='rejected'||typeof v.reason!=='string'||!CODE.test(v.reason))throw invalid();
  return Object.freeze({intent:v.intent as string,kind:'rejected',reason:v.reason});
}
function entries(storage:PublicationStorage,prefix:string):string[]{
  const all=typeof storage.listKeys==='function'?storage.listKeys():Array.from({length:checkedLength(storage.length)},(_,i)=>storage.key(i)).filter((k):k is string=>k!==null);
  if(all.length>4096||new Set(all).size!==all.length)throw invalid();return all.filter(k=>k.startsWith(prefix));
}
function checkedLength(length:number){if(!Number.isSafeInteger(length)||length<0||length>4096)throw invalid();return length;}
function access<T>(verb:string,work:()=>T):T{try{return work();}catch(cause){throw new Error(`无法${verb}本地恢复记录，请核对原请求。`,{cause});}}
function state(kind:IngestionRecoveryState['kind'],extra:Partial<IngestionRecoveryState>={}):IngestionRecoveryState{
  return Object.freeze({kind,blocked:kind==='unknown'||kind==='corrupt',supported:false,...extra});
}

/** The pointer is not CAS. Allocation and dispatch are serialized by the caller's Web Lock. */
export function readRetryJournal(storage:PublicationStorage,input:PublicationRecord):RetryJournal{
  const parent=record(input),prefix=INGESTION_RETRY_JOURNAL_PREFIX+parent.requestId+':';
  return access('读取',()=>{
    const found=entries(storage,prefix);
    if(found.length===0)return {state:state('none'),attempts:0};
    try{
      const currentRaw=storage.getItem(prefix+'current');if(currentRaw===null||currentRaw.length>128)throw invalid();
      const current=obj(JSON.parse(currentRaw));keys(current,['version','retryRequestId']);
      if(current.version!==1||typeof current.retryRequestId!=='string'||!UUID.test(current.retryRequestId))throw invalid();
      const intents=new Map<string,RetryIntent>(),resolutions=new Map<string,Resolution>();
      for(const key of found){
        if(key===prefix+'current')continue;
        const tail=key.slice(prefix.length),match=/^([0-9a-f-]{36}):(intent|resolved)$/.exec(tail);
        if(!match||!UUID.test(match[1]))throw invalid();
        if(match[2]==='intent'){
          const raw=storage.getItem(key);if(raw===null||raw.length>2048)throw invalid();
          const parsed=intentValue(JSON.parse(raw),parent);if(parsed.retryRequestId!==match[1])throw invalid();intents.set(match[1],parsed);
        }
      }
      if(intents.size<1||intents.size>INGESTION_RETRY_LOCAL_ATTEMPTS||!intents.has(current.retryRequestId))throw invalid();
      for(const key of found){
        if(!key.endsWith(':resolved'))continue;
        const id=key.slice(prefix.length,-':resolved'.length),intent=intents.get(id),raw=storage.getItem(key);
        if(!intent||raw===null||raw.length>4096)throw invalid();resolutions.set(id,resolutionValue(JSON.parse(raw),intent,parent));
      }
      // A lost/overwritten pointer must never hide another unresolved dispatch.
      if([...intents.keys()].some(id=>id!==current.retryRequestId&&!resolutions.has(id)))throw invalid();
      const intent=intents.get(current.retryRequestId)!,resolved=resolutions.get(current.retryRequestId);
      return {intent,attempts:intents.size,state:resolved?state(resolved.kind,{retryRequestId:intent.retryRequestId,
        ...(resolved.child?{child:resolved.child}:{}),...(resolved.reason?{reason:resolved.reason}:{})}):state('unknown',{retryRequestId:intent.retryRequestId})};
    }catch{return {state:state('corrupt'),attempts:INGESTION_RETRY_LOCAL_ATTEMPTS};}
  });
}

export function beginRetryIntent(storage:PublicationStorage,input:PublicationRecord,retryRequestId:string,requestedAt:string):RetryIntent{
  const parent=record(input),prior=readRetryJournal(storage,parent);
  if(!['none','rejected'].includes(prior.state.kind)||prior.attempts>=INGESTION_RETRY_LOCAL_ATTEMPTS)throw invalid();
  const intent=intentValue({version:1,parentRequestId:parent.requestId,parentDocumentId:parent.documentId,parentName:parent.name,
    parentCreatedAt:parent.createdAt,retryRequestId,requestedAt},parent);
  const prefix=INGESTION_RETRY_JOURNAL_PREFIX+parent.requestId+':';
  access('保存',()=>{
    if(storage.getItem(prefix+retryRequestId+':intent')!==null)throw invalid();
    storage.setItem(prefix+retryRequestId+':intent',JSON.stringify(intent));
    storage.setItem(prefix+'current',JSON.stringify({version:1,retryRequestId}));
  });
  const saved=readRetryJournal(storage,parent);
  if(saved.state.kind!=='unknown'||saved.intent?.retryRequestId!==retryRequestId)throw invalid();return saved.intent;
}
function settle(storage:PublicationStorage,input:PublicationRecord,retryRequestId:string,value:{kind:'accepted';child:PublicationRecord}|{kind:'rejected';reason:string}){
  const parent=record(input),journal=readRetryJournal(storage,parent);
  if(journal.state.kind!=='unknown'||journal.intent?.retryRequestId!==retryRequestId)throw invalid();
  const candidate=resolutionValue({intent:JSON.stringify(journal.intent),...value},journal.intent,parent);
  const key=INGESTION_RETRY_JOURNAL_PREFIX+parent.requestId+':'+retryRequestId+':resolved';
  access('保存',()=>{if(storage.getItem(key)!==null)throw invalid();storage.setItem(key,JSON.stringify(candidate));});
  return readRetryJournal(storage,parent).state;
}
export function acceptRetryIntent(storage:PublicationStorage,parent:PublicationRecord,retryRequestId:string,child:PublicationRecord){return settle(storage,parent,retryRequestId,{kind:'accepted',child});}
export function rejectRetryIntent(storage:PublicationStorage,parent:PublicationRecord,retryRequestId:string,reason:string){return settle(storage,parent,retryRequestId,{kind:'rejected',reason});}
