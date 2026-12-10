import type {DocumentSearchItem} from '../../lib/documents/document-search-contract';
import type {PublicationCandidateStage,PublicationCandidateDecision} from '../../lib/documents/publication-candidate-stages';
import {parsePublicationRetrievalPolicy,type PublicationRetrievalPolicy} from '../../lib/documents/publication-retrieval-policy';
import {
  captureSearchDebugContext,projectSearchDebugSnapshot,
  type SearchDebugScope,type SearchDebugConfiguration,type SearchDebugContext,type SearchDebugSnapshot,
} from './search-debug-state';

export type {SearchDebugScope,SearchDebugConfiguration,SearchDebugContext,SearchDebugSnapshot} from './search-debug-state';
export type {DocumentSearchItem} from '../../lib/documents/document-search-contract';

export interface SearchDiagnostics {
  status?: string;
  mode?: string;
  denseCandidateCount?: number;
  lexicalCandidateCount?: number;
  fusedCandidateCount?: number;
  failureCode?: string;
  retrievalPolicy?: PublicationRetrievalPolicy;
  policyDigest?: string;
  rerank?: {threshold?: {stage:'rerank';value:number;rejectedCount:number}};
  candidateStages?: PublicationCandidateStage[];
}
export interface SearchDebugResponse {
  results: DocumentSearchItem[];
  diagnostics: SearchDiagnostics;
  elapsedMs: number|null;
}
export interface SearchDebugRequest {readonly context:SearchDebugContext}
export interface SearchDebugCompletion {readonly payload:SearchDebugResponse;readonly snapshot:SearchDebugSnapshot}
export interface SearchDebugClient {
  prepare(input:{sequence:number;body:Readonly<Record<string,unknown>>;headers?:HeadersInit;configuration:SearchDebugConfiguration|null}):SearchDebugRequest;
  run(request:SearchDebugRequest,signal?:AbortSignal):Promise<SearchDebugCompletion>;
}
export class SearchDebugRequestError extends Error {
  readonly snapshot:SearchDebugSnapshot;
  constructor(message:string,snapshot:SearchDebugSnapshot){super(message);this.name='SearchDebugRequestError';this.snapshot=snapshot;}
}

const ENDPOINT='/rag-api/document-search';
const REQUEST_BYTES=64*1024,RESPONSE_BYTES=1024*1024,TIMEOUT_MS=30_000;
const STRATEGIES=['hybrid','semantic','keyword'];
const FILE_TYPES=['pdf','docx','xlsx','csv','markdown','json','text','url','youtube'];
const STAGES=['dense','lexical','fusion','parent-dedup','rerank','context'];
const SCORE_KINDS=['cosine','bm25','rrf','weighted','retrieval','provider-relevance','context-selection'];
const DECISIONS=['retained','threshold','top-k','zero-weight','parent-duplicate','context-budget','context-truncated'];
const HASH=/^sha256:[a-f0-9]{64}$/;
function invalidRequest():never{throw new Error('检索请求无效或超过允许大小，请检查输入后重新搜索。');}
function invalidResponse():never{throw new Error('无法读取有效的检索响应，请稍后重试。');}
function object(value:unknown):Record<string,unknown>|null{return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;}
function finite(value:unknown):value is number{return typeof value==='number'&&Number.isFinite(value);}
function count(value:unknown,maximum=1_000_000):value is number{return Number.isSafeInteger(value)&&(value as number)>=0&&(value as number)<=maximum;}
function text(value:unknown,maximum:number,empty=false):value is string{return typeof value==='string'&&value.length<=maximum&&(empty||value.length>0);}
function identifier(value:unknown,maximum:number):value is string{return text(value,maximum)&&!/\p{Cc}/u.test(value);}

/** Copy data descriptors into ordinary JSON containers. Do not run accessors,
 * inherited toJSON hooks or reread the caller's mutable body after issuance. */
function requestJson(input:unknown):string{
  let visited=0;const seen=new WeakSet<object>();
  function copy(value:unknown,depth:number):unknown{
    if(++visited>10_000||depth>16)invalidRequest();
    if(value===null||typeof value==='boolean')return value;
    if(typeof value==='string'){if(value.length>REQUEST_BYTES)invalidRequest();return value;}
    if(typeof value==='number'){if(!Number.isFinite(value))invalidRequest();return value;}
    if(value===undefined)return undefined;
    if(typeof value!=='object'||seen.has(value))invalidRequest();
    seen.add(value);
    try{
      const descriptors=Object.getOwnPropertyDescriptors(value);
      if(Array.isArray(value)){
        const length=descriptors.length?.value;if(!count(length,4096))invalidRequest();
        const result=[];
        for(let index=0;index<length;index++){
          const descriptor=descriptors[String(index)];
          if(descriptor&&!Object.hasOwn(descriptor,'value'))invalidRequest();
          result.push(copy(descriptor?.value,depth+1)??null);
        }
        return result;
      }
      const result:Record<string,unknown>={};
      for(const [key,descriptor] of Object.entries(descriptors)){
        if(!descriptor.enumerable)continue;
        if(!Object.hasOwn(descriptor,'value'))invalidRequest();
        const copied=copy(descriptor.value,depth+1);
        if(copied!==undefined)Object.defineProperty(result,key,{value:copied,enumerable:true,writable:true,configurable:true});
      }
      return result;
    }finally{seen.delete(value);}
  }
  try{
    const body=object(copy(input,0));
    if(!body||Object.keys(body).some(key=>!['query','strategy','topK','documentId','fileType','metadataFilter','retrieval'].includes(key)))invalidRequest();
    if(typeof body.query!=='string'||!body.query.trim()||body.query.trim().length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body.query.trim()))invalidRequest();
    if(body.strategy!==undefined&&(typeof body.strategy!=='string'||!STRATEGIES.includes(body.strategy)))invalidRequest();
    if(body.topK!==undefined&&(!count(body.topK,100)||body.topK<1))invalidRequest();
    if(body.documentId!==undefined&&(!identifier(body.documentId,256)||body.documentId!==body.documentId.trim()))invalidRequest();
    if(body.fileType!==undefined&&(typeof body.fileType!=='string'||!FILE_TYPES.includes(body.fileType)))invalidRequest();
    if(body.metadataFilter!==undefined&&(!Array.isArray(body.metadataFilter)||body.metadataFilter.length>64))invalidRequest();
    if(body.retrieval!==undefined)parsePublicationRetrievalPolicy(body.retrieval,typeof body.topK==='number'?body.topK:12);
    const result=JSON.stringify(body);if(new TextEncoder().encode(result).byteLength>REQUEST_BYTES)invalidRequest();return result;
  }catch{invalidRequest();}
}

function discard(response:Response):void{try{void response.body?.cancel().catch(()=>undefined);}catch{/* Already consumed or locked. */}}
function abortable<T>(promise:Promise<T>,signal:AbortSignal,late?:(value:T)=>void):Promise<T>{
  return new Promise((resolve,reject)=>{
    let settled=false;
    const cleanup=()=>signal.removeEventListener('abort',aborted);
    const aborted=()=>{if(!settled){settled=true;cleanup();reject(signal.reason);}};
    signal.addEventListener('abort',aborted,{once:true});
    // A transport can synchronously abort before returning its rejected promise.
    // Attach both handlers before checking the signal to avoid an unhandled tail.
    promise.then(value=>{if(settled){late?.(value);return;}settled=true;cleanup();resolve(value);},error=>{if(!settled){settled=true;cleanup();reject(error);}});
    if(signal.aborted)aborted();
  });
}
async function readJson(response:Response,signal:AbortSignal):Promise<unknown>{
  const declared=response.headers.get('content-length');
  if(declared!==null&&(!/^\d+$/.test(declared)||Number(declared)>RESPONSE_BYTES)){discard(response);invalidResponse();}
  if(!response.body)invalidResponse();
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let size=0,body='';
  try{
    while(true){
      signal.throwIfAborted();const part=await abortable(reader.read(),signal);if(part.done)break;
      size+=part.value.byteLength;if(size>RESPONSE_BYTES)invalidResponse();body+=decoder.decode(part.value,{stream:true});
    }
    signal.throwIfAborted();return JSON.parse(body+decoder.decode());
  }catch{
    try{void reader.cancel().catch(()=>undefined);}catch{/* A body cancellation cannot hold the UI open. */}
    signal.throwIfAborted();invalidResponse();
  }finally{reader.releaseLock();}
}

function resultStages(input:unknown):DocumentSearchItem['stages']|undefined{
  const value=object(input);
  if(!value||typeof value.scoreKind!=='string'||!['rrf','weighted','cosine','bm25'].includes(value.scoreKind)
    ||!(value.denseScore===null||finite(value.denseScore))||!(value.lexicalScore===null||finite(value.lexicalScore))||!finite(value.fusionScore))return;
  return {denseScore:value.denseScore as number|null,lexicalScore:value.lexicalScore as number|null,fusionScore:value.fusionScore,scoreKind:value.scoreKind as NonNullable<DocumentSearchItem['stages']>['scoreKind']};
}
function highlights(input:unknown,maximum:number):{start:number;end:number}[]|undefined{
  if(!Array.isArray(input)||input.length>200)return;
  const result=[];
  for(const entry of input){const value=object(entry);if(!value||!count(value.start,maximum)||!count(value.end,maximum)||value.end<=value.start)return;result.push({start:value.start,end:value.end});}
  return result;
}
function resultItem(input:unknown):DocumentSearchItem{
  const value=object(input);
  if(!value||!identifier(value.id,1024)||!identifier(value.documentId,256)||!identifier(value.documentVersion,256)
    ||!text(value.title,4096)||!text(value.snippet,16*1024,true)||!finite(value.score)
    ||typeof value.trustLevel!=='string'||!['trusted','reviewed','external','quarantined'].includes(value.trustLevel)
    ||typeof value.match!=='string'||!STRATEGIES.includes(value.match))invalidResponse();
  const result:DocumentSearchItem={id:value.id,documentId:value.documentId,documentVersion:value.documentVersion,title:value.title,snippet:value.snippet,
    score:value.score,trustLevel:value.trustLevel as DocumentSearchItem['trustLevel'],match:value.match as DocumentSearchItem['match']};
  if(value.page!==undefined){if(!count(value.page)||value.page<1)invalidResponse();result.page=value.page;}
  if(value.rerankScore!==undefined){if(!finite(value.rerankScore))invalidResponse();result.rerankScore=value.rerankScore;}
  if(value.chunkIndex!==undefined){if(!count(value.chunkIndex))invalidResponse();result.chunkIndex=value.chunkIndex;}
  if(value.totalChunks!==undefined){if(!count(value.totalChunks)||value.totalChunks<1)invalidResponse();result.totalChunks=value.totalChunks;}
  const stages=resultStages(value.stages);if(stages)result.stages=stages;
  const rawHighlights=object(value.highlights);
  if(rawHighlights){const content=highlights(rawHighlights.content,result.snippet.length),source=highlights(rawHighlights.source,result.title.length);if(content||source)result.highlights={...(content?{content}:{}),...(source?{source}:{})};}
  return result;
}
function completePolicy(input:unknown):PublicationRetrievalPolicy|undefined{
  const value=object(input),fusion=object(value?.fusion);
  if(!value||!fusion||!['denseCandidateK','lexicalCandidateK','lexicalProfile','fusion'].every(key=>Object.hasOwn(value,key)))return;
  if(fusion.mode==='rrf'&&!Object.hasOwn(fusion,'rankConstant')||fusion.mode==='weighted'&&(!Object.hasOwn(fusion,'semanticWeight')||!Object.hasOwn(fusion,'keywordWeight')))return;
  try{return parsePublicationRetrievalPolicy(value,1);}catch{return;}
}
function candidateStages(input:unknown):PublicationCandidateStage[]|undefined{
  if(!Array.isArray(input)||input.length>6)return;
  const seen=new Set<string>(),result:PublicationCandidateStage[]=[];
  for(const raw of input){
    const value=object(raw);
    if(!value||typeof value.stage!=='string'||!STAGES.includes(value.stage)||seen.has(value.stage)
      ||typeof value.status!=='string'||!['completed','disabled','empty'].includes(value.status)||typeof value.scoreKind!=='string'||!SCORE_KINDS.includes(value.scoreKind)
      ||!count(value.totalCount)||!count(value.retainedCount)||!count(value.omittedCount)||value.retainedCount>value.totalCount
      ||!Array.isArray(value.candidates)||value.candidates.length>50||value.candidates.length>value.totalCount||value.omittedCount!==value.totalCount-value.candidates.length)return;
    const candidates:PublicationCandidateStage['candidates']=[];
    for(let index=0;index<value.candidates.length;index++){
      const row=object(value.candidates[index]);
      if(!row||!identifier(row.documentId,256)||!(row.documentVersion===null||identifier(row.documentVersion,256))
        ||!(row.generation===null||identifier(row.generation,256))||!identifier(row.chunkId,1024)||!(row.score===null||finite(row.score))
        ||typeof row.decision!=='string'||!DECISIONS.includes(row.decision)||row.position!==index+1)return;
      candidates.push({documentId:row.documentId,documentVersion:row.documentVersion as string|null,generation:row.generation as string|null,
        chunkId:row.chunkId,score:row.score as number|null,decision:row.decision as PublicationCandidateDecision,position:index+1});
    }
    seen.add(value.stage);result.push({stage:value.stage as PublicationCandidateStage['stage'],status:value.status as PublicationCandidateStage['status'],scoreKind:value.scoreKind as PublicationCandidateStage['scoreKind'],
      totalCount:value.totalCount,retainedCount:value.retainedCount,omittedCount:value.omittedCount,candidates});
  }
  return result;
}
function searchResponse(input:unknown,snapshot:SearchDebugSnapshot):SearchDebugResponse{
  const body=object(input);if(!body||body.success!==true||!Array.isArray(body.results)||body.results.length>100)invalidResponse();
  if(body.count!==undefined&&(!count(body.count,100)||body.count!==body.results.length))invalidResponse();
  const results=body.results.map(resultItem),projected=snapshot.diagnostics,diagnostics:SearchDiagnostics={};
  for(const field of ['status','mode','denseCandidateCount','lexicalCandidateCount','fusedCandidateCount','failureCode','policyDigest'] as const){
    const value=projected[field];if(value!==null)Object.assign(diagnostics,{[field]:value});
  }
  const raw=object(body.diagnostics),policy=completePolicy(raw?.retrievalPolicy);if(policy)diagnostics.retrievalPolicy=policy;
  const stages=candidateStages(raw?.candidateStages);if(stages)diagnostics.candidateStages=stages;
  const threshold=object(object(raw?.rerank)?.threshold);
  if(threshold?.stage==='rerank'&&finite(threshold.value)&&count(threshold.rejectedCount))diagnostics.rerank={threshold:{stage:'rerank',value:threshold.value,rejectedCount:threshold.rejectedCount}};
  if(diagnostics.policyDigest&&!HASH.test(diagnostics.policyDigest))delete diagnostics.policyDigest;
  return {results,diagnostics,elapsedMs:snapshot.elapsedMs};
}

export function createSearchDebugClient({fetcher,scope,now=()=>new Date().toISOString()}: {
  fetcher:typeof fetch;scope:SearchDebugScope;now?:()=>string;
}):SearchDebugClient{
  const ownedScope=captureSearchDebugContext({scope,sequence:1,configuration:null,startedAt:'1970-01-01T00:00:00.000Z'}).scope;
  const issued=new WeakMap<SearchDebugRequest,{body:string;headers:Headers}>();
  function prepare({sequence,body,headers,configuration}:Parameters<SearchDebugClient['prepare']>[0]):SearchDebugRequest{
    try{
      const serialized=requestJson(body),snapshotHeaders=new Headers(headers);snapshotHeaders.set('content-type','application/json');
      const context=captureSearchDebugContext({scope:ownedScope,sequence,configuration,startedAt:now()}),request=Object.freeze({context});
      issued.set(request,{body:serialized,headers:snapshotHeaders});return request;
    }catch{invalidRequest();}
  }
  async function run(request:SearchDebugRequest,signal?:AbortSignal):Promise<SearchDebugCompletion>{
    const prepared=issued.get(request);if(!prepared)throw new Error('检索请求凭据无效，请重新搜索。');issued.delete(request);
    const context=request.context,bounded=AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS),...(signal?[signal]:[])]);
    let payload:unknown=null,httpStatus:number|null=null,clientFailure:'invalid-response'|'transport'='transport';
    try{
      bounded.throwIfAborted();
      const response=await abortable(Promise.resolve(fetcher(ENDPOINT,{method:'POST',cache:'no-store',signal:bounded,headers:new Headers(prepared.headers),body:prepared.body})),bounded,discard);
      bounded.throwIfAborted();httpStatus=response.status;clientFailure='invalid-response';payload=await readJson(response,bounded);bounded.throwIfAborted();
      const success=response.ok&&object(payload)?.success===true;
      const snapshot=projectSearchDebugSnapshot(context,payload,{status:success?'success':'failed',httpStatus,finishedAt:now()});
      if(!success)throw new SearchDebugRequestError(httpStatus===409?'知识库配置已变化，请刷新字段后重新搜索。':'文档搜索暂不可用，请稍后重试。',snapshot);
      if(snapshot.configurationMatches===false)throw new SearchDebugRequestError('检索响应配置无法与当前知识库核对，请刷新字段后重新搜索。',snapshot);
      const result=searchResponse(payload,snapshot);bounded.throwIfAborted();return Object.freeze({payload:result,snapshot});
    }catch(error){
      if(error instanceof SearchDebugRequestError)throw error;
      const aborted=bounded.aborted,status=aborted?(bounded.reason?.name==='TimeoutError'?'timeout':'cancelled'):'failed';
      const snapshot=projectSearchDebugSnapshot(context,payload,{status,httpStatus,finishedAt:now(),clientFailure:aborted?null:clientFailure});
      const message=status==='cancelled'?'检索已取消。':status==='timeout'?'检索已超时，请稍后重试。':httpStatus===409?'知识库配置已变化，请刷新字段后重新搜索。':'文档搜索暂不可用，请稍后重试。';
      throw new SearchDebugRequestError(message,snapshot);
    }
  }
  return Object.freeze({prepare,run});
}
