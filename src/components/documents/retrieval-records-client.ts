import {
  decodeRetrievalRecordCursor,isRetrievalExecutionId,parseRetrievalRecordPage,retrievalRecordPageSize,
  RETRIEVAL_RECORD_LIMITS,type RetrievalRecordPage,type RetrievalRecordScope,
} from '../../lib/documents/retrieval-record';
import type {KnowledgeWorkspaceSelection} from '../../lib/security/knowledge-workspace-client';

export interface RetrievalRecordsPageOptions {readonly pageSize?:number;readonly cursor?:string;readonly focusExecutionId?:string}
export interface RetrievalRecordObservation {readonly executionId:string|null;readonly state:'scheduled'|'unavailable'|'disabled';readonly epoch:number}
export interface RetrievalRecordsClient {
  readPage(options?:RetrievalRecordsPageOptions,signal?:AbortSignal):Promise<RetrievalRecordPage>;
}
export class RetrievalRecordsUnavailableError extends Error {
  readonly code='RETRIEVAL_RECORDS_UNAVAILABLE';
  constructor(){super('记录暂不可用，请稍后刷新记录。');this.name='RetrievalRecordsUnavailableError';}
}
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ROLES=['viewer','member','admin','owner'];
const discard=(response:Response)=>{try{void response.body?.cancel().catch(()=>{});}catch{/* Late bodies carry no usable page. */}};
function unavailable():never{throw new RetrievalRecordsUnavailableError();}
function abortReason(signal:AbortSignal):DOMException{
  return signal.reason?.name==='TimeoutError'?new DOMException('记录读取已超时。','TimeoutError'):new DOMException('记录读取已取消。','AbortError');
}
async function bounded<T>(work:()=>Promise<T>,signal:AbortSignal,late?:(value:T)=>void):Promise<T>{
  if(signal.aborted)throw abortReason(signal);
  return new Promise<T>((resolve,reject)=>{
    let settled=false;
    const abort=()=>{if(!settled){settled=true;reject(abortReason(signal));}};
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve().then(()=>{if(signal.aborted)throw abortReason(signal);return work();}).then(value=>{
      signal.removeEventListener('abort',abort);
      if(settled||signal.aborted){late?.(value);if(!settled)reject(abortReason(signal));return;}
      settled=true;resolve(value);
    },error=>{signal.removeEventListener('abort',abort);if(!settled){settled=true;reject(error);}});
  });
}
async function readPageBody(response:Response,signal:AbortSignal):Promise<unknown>{
  const length=response.headers.get('content-length');
  if(!response.ok||!response.body||length!==null&&(!/^\d+$/.test(length)||Number(length)>RETRIEVAL_RECORD_LIMITS.pageBytes)){discard(response);unavailable();}
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
  try{
    while(true){
      const part=await bounded(()=>reader.read(),signal);if(part.done)break;
      size+=part.value.byteLength;if(size>RETRIEVAL_RECORD_LIMITS.pageBytes)unavailable();chunks.push(part.value);
    }
    if(signal.aborted)throw abortReason(signal);
    const bytes=new Uint8Array(size);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.byteLength;}
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  }finally{
    try{void reader.cancel().catch(()=>{});}catch{/* A noncooperative stream cannot retain the UI owner. */}
    try{reader.releaseLock();}catch{/* A pending noncooperative read cannot expose a page. */}
  }
}

/** This client only reads safe metadata; it never receives search input or credentials. */
export function createRetrievalRecordsClient({fetcher,selection}:{fetcher:typeof fetch;selection:KnowledgeWorkspaceSelection}):RetrievalRecordsClient{
  if(selection.mode!=='oidc'||!isRetrievalExecutionId(selection.principalId)||typeof selection.tenantId!=='string'||!ID.test(selection.tenantId)
    ||typeof selection.corpusId!=='string'||!ID.test(selection.corpusId)||!selection.role||!ROLES.includes(selection.role))unavailable();
  const scope:RetrievalRecordScope=Object.freeze({actorId:selection.principalId,tenantId:selection.tenantId,corpusId:selection.corpusId});
  const endpoint=`/rag-api/knowledge-bases/${encodeURIComponent(scope.corpusId)}/retrieval-records`;
  async function readPage(options:RetrievalRecordsPageOptions={},signal?:AbortSignal):Promise<RetrievalRecordPage>{
    let budget:AbortSignal|undefined;
    try{
      if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(key=>!['pageSize','cursor','focusExecutionId'].includes(key)))unavailable();
      const pageSize=retrievalRecordPageSize(options.pageSize),cursor=options.cursor,focusExecutionId=options.focusExecutionId;
      if(cursor!==undefined){if(focusExecutionId!==undefined)unavailable();decodeRetrievalRecordCursor(cursor,scope,pageSize);}
      if(focusExecutionId!==undefined&&!isRetrievalExecutionId(focusExecutionId))unavailable();
      budget=AbortSignal.any([AbortSignal.timeout(30_000),...(signal?[signal]:[])]);
      const query=new URLSearchParams({pageSize:String(pageSize)});
      if(cursor!==undefined)query.set('cursor',cursor);if(focusExecutionId!==undefined)query.set('focusExecutionId',focusExecutionId);
      const response=await bounded(()=>fetcher(`${endpoint}?${query}`,{method:'GET',cache:'no-store',signal:budget}),budget,discard);
      const value=await readPageBody(response,budget);
      if(budget.aborted)throw abortReason(budget);
      if(!value||typeof value!=='object'||Array.isArray(value))unavailable();
      const envelope=value as Record<string,unknown>;
      if(envelope.success!==true||Object.keys(envelope).length!==5||Object.keys(envelope).some(key=>!['success','records','nextCursor','hasMore','focus'].includes(key)))unavailable();
      const page=parseRetrievalRecordPage({records:envelope.records,nextCursor:envelope.nextCursor,hasMore:envelope.hasMore,focus:envelope.focus},scope,pageSize);
      if(focusExecutionId===undefined?page.focus!==null:page.focus?.executionId!==focusExecutionId)unavailable();
      if(budget.aborted)throw abortReason(budget);
      return page;
    }catch{if(budget?.aborted)throw abortReason(budget);unavailable();}
  }
  return Object.freeze({readPage});
}
