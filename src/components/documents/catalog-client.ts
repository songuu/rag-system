import type { PublicationCatalogDocument, PublicationCatalogPage, PublicationCatalogSummary } from '../../lib/documents/publication-catalog-contract';

export interface CatalogPageOptions { pageSize?: number; cursor?: string; includeInactive?: boolean }
export interface CatalogClientResponse {
  documents: PublicationCatalogDocument[];
  summary: PublicationCatalogSummary;
  page: PublicationCatalogPage['page'] | null;
  summaryScope: 'page' | 'catalog';
}
const CURSOR=/^[A-Za-z0-9_-]{1,512}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STATUSES=new Set(['ready','pending','failed','disabled','unknown','stale']);
const TRUST=new Set(['trusted','reviewed','external','quarantined']);

export function catalogPageUrl(options: CatalogPageOptions = {}): string {
  const pageSize=options.pageSize??50;
  if(!Number.isSafeInteger(pageSize)||pageSize<1||pageSize>200||options.cursor!==undefined&&(typeof options.cursor!=='string'||!CURSOR.test(options.cursor)))throw invalid();
  if(options.includeInactive!==undefined&&typeof options.includeInactive!=='boolean')throw invalid();
  const query=new URLSearchParams({pageSize:String(pageSize)});
  if(options.cursor!==undefined)query.set('cursor',options.cursor);
  if(options.includeInactive===true)query.set('includeInactive','true');
  return '/rag-api/documents?'+query;
}

/** The response remains a bounded summary. No raw metadata enters UI state. */
export function parseCatalogResponse(value:unknown,mode:'legacy'|'unified'):CatalogClientResponse {
  const body=record(value),unified=mode==='unified';
  if(body.success!==true||body.summaryScope!==(unified?'page':'catalog')||!Array.isArray(body.documents)||body.documents.length>(unified?200:1000))throw invalid();
  const documents=body.documents.map(item=>parseDocument(item,unified));
  if(new Set(documents.map(item=>item.id)).size!==documents.length||unified&&documents.some((item,index)=>index>0&&item.id<=documents[index-1].id))throw invalid();
  let page:CatalogClientResponse['page']=null;
  if(unified){
    const row=record(body.page),pageSize=integer(row.pageSize);
    if(pageSize<1||pageSize>200||documents.length>pageSize||typeof row.hasMore!=='boolean'||row.nextCursor!==null&&(typeof row.nextCursor!=='string'||!CURSOR.test(row.nextCursor))||row.hasMore!==(row.nextCursor!==null)||row.hasMore&&documents.length===0)throw invalid();
    page={pageSize,hasMore:row.hasMore,nextCursor:row.nextCursor as string|null};
  }else if(body.page!==null)throw invalid();
  const summary=parseSummary(body.summary,documents);
  return {documents,summary,page,summaryScope:unified?'page':'catalog'};
}

function parseDocument(value:unknown,unified:boolean):PublicationCatalogDocument {
  const row=record(value),id=text(row.id,128);
  if(unified&&!UUID.test(id)||!TRUST.has(String(row.trustLevel))||!STATUSES.has(String(row.milvusStatus))||!STATUSES.has(String(row.elasticsearchStatus))||typeof row.enabled!=='boolean'||!['active','deleting'].includes(String(row.lifecycle)))throw invalid();
  const headRevision=row.headRevision??null;
  if(headRevision!==null&&(typeof headRevision!=='string'||!/^(0|[1-9][0-9]{0,18})$/.test(headRevision)||headRevision.length===19&&headRevision>'9223372036854775807'))throw invalid();
  return {id,documentId:text(row.documentId,256),name:text(row.name,1024),contentType:text(row.contentType,256),sourceKind:text(row.sourceKind,128),
    byteSize:integer(row.byteSize),chunkCount:row.chunkCount===null?null:integer(row.chunkCount),documentVersion:text(row.documentVersion,256),
    trustLevel:row.trustLevel as PublicationCatalogDocument['trustLevel'],createdAt:timestamp(row.createdAt),updatedAt:timestamp(row.updatedAt),
    milvusStatus:row.milvusStatus as PublicationCatalogDocument['milvusStatus'],elasticsearchStatus:row.elasticsearchStatus as PublicationCatalogDocument['elasticsearchStatus'],
    enabled:row.enabled,lifecycle:row.lifecycle as PublicationCatalogDocument['lifecycle'],headRevision};
}
function parseSummary(value:unknown,documents:readonly PublicationCatalogDocument[]):PublicationCatalogSummary {
  const row=record(value),enabled=documents.filter(item=>item.enabled&&item.lifecycle==='active'),disabled=documents.filter(item=>!item.enabled||item.lifecycle!=='active');
  const sum=(items:readonly PublicationCatalogDocument[])=>items.some(item=>item.chunkCount===null)?null:integer(items.reduce((count,item)=>count+item.chunkCount!,0));
  const expected={documentCount:documents.length,enabledDocumentCount:enabled.length,disabledDocumentCount:disabled.length,
    chunkCount:sum(documents),searchableChunkCount:sum(enabled),disabledChunkCount:sum(disabled),byteSize:integer(documents.reduce((total,item)=>total+item.byteSize,0)),
    syncedCount:null,lexicalProjectedCount:documents.filter(item=>item.elasticsearchStatus==='ready').length};
  if(!['off','shadow','active'].includes(String(row.elasticsearchMode))||Object.entries(expected).some(([key,number])=>row[key]!==number))throw invalid();
  return {...expected,elasticsearchMode:row.elasticsearchMode as PublicationCatalogSummary['elasticsearchMode']};
}
function record(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
function text(value:unknown,max:number):string{if(typeof value!=='string'||!value||value.length>max||/[\u0000-\u001f\u007f]/.test(value))throw invalid();return value;}
function integer(value:unknown):number{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw invalid();return value;}
function timestamp(value:unknown):string{if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))throw invalid();return value;}
function invalid(){return new Error('文档目录分页响应无效，请刷新后重试。');}

/** Abort is advisory; the epoch also rejects non-cooperative late responses. */
export function createCatalogRequestGate(){
  let epoch=0,controller:AbortController|undefined;
  return {
    begin(externalSignal?:AbortSignal){
      // An already-cancelled polling task must not supersede a live page read.
      if(externalSignal?.aborted)return {signal:externalSignal,current:()=>false,latest:()=>false};
      const version=++epoch;controller?.abort();controller=new AbortController();
      const signal=externalSignal?AbortSignal.any([controller.signal,externalSignal]):controller.signal;
      return {signal,current:()=>version===epoch&&!signal.aborted,latest:()=>version===epoch};
    },
    cancel(){epoch++;controller?.abort();controller=undefined;},
  };
}

/** Cancellation must settle UI ownership even if a transport ignores its signal. */
export async function catalogReadWithin<T>(work:()=>Promise<T>,signal:AbortSignal):Promise<T>{
  let onAbort:(()=>void)|undefined;
  try{
    signal.throwIfAborted();
    return await Promise.race([Promise.resolve().then(work),new Promise<never>((_resolve,reject)=>{
      onAbort=()=>reject(signal.reason??new DOMException('目录读取已取消。','AbortError'));
      signal.addEventListener('abort',onAbort,{once:true});
    })]);
  }finally{if(onAbort)signal.removeEventListener('abort',onAbort);}
}
