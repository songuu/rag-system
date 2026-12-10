import { catalogPageUrl, type CatalogPageOptions } from './catalog-client';
import { ragAuthFetch as fetch } from '../../lib/security/auth-client';
import { INGESTION_MAX_SOURCE_BYTES, INGESTION_PREVIEW_MAX_BYTES } from '../../lib/documents/ingestion-job-store';
import { parseChunkSourceMap, type ChunkSourceMap } from '../../lib/documents/source-map-contract';
import { DOCUMENT_PREPARATION_LIMITS, type DocumentOcrState } from '../../lib/documents/document-preparation-error';
import {parseMetadataSchema,metadataRequestHeaders,parseDocumentMetadataValues,type MetadataSchema,type DocumentMetadataValues} from '../../lib/documents/metadata-form-contract';

export interface PublicationMetadataInput {schema:MetadataSchema;values:DocumentMetadataValues}
function snapshotMetadata(input?:PublicationMetadataInput){
  if(!input)return undefined;
  const schema=parseMetadataSchema({success:true,...input.schema});
  if(!schema.enabled)throw new Error('请刷新当前知识库的元数据字段后提交。');
  return {schema,values:Object.freeze(parseDocumentMetadataValues(input.values,schema.fields)),headers:metadataRequestHeaders(schema)};
}

export type PublicationPhase = 'pending' | 'unknown' | 'published' | 'failed' | 'superseded' | 'revoked';
export type PublicationRecord = { requestId: string; documentId: string; name: string; createdAt: string; phase: PublicationPhase };
export type PublicationCapability = { mode: 'legacy' | 'unified'; acceptsUploads: boolean };
export const PUBLICATION_STORAGE_KEY = 'rag.document-publications.v1';
export const PUBLICATION_RECORD_PREFIX = 'rag.document-publication.v2:';
export const PUBLICATION_MAX_BYTES = INGESTION_MAX_SOURCE_BYTES;
export const PUBLICATION_PREVIEW_MAX_BYTES = INGESTION_PREVIEW_MAX_BYTES;
export const PUBLICATION_ACCEPTED_FILES = '.txt,.md,.markdown,.pdf,.docx,.xlsx,.csv,.json';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parsePublicationCapability(value: unknown): PublicationCapability {
  const body = object(value);
  if (body.success !== true || !['legacy', 'unified'].includes(String(body.mode)) || typeof body.acceptsUploads !== 'boolean') {
    throw new Error('无法确认文档发布服务状态，请刷新后重试。');
  }
  return { mode: body.mode as PublicationCapability['mode'], acceptsUploads: body.acceptsUploads };
}

export async function fetchDocumentWorkspace(fetcher: typeof fetch = fetch, signal?: AbortSignal, page: CatalogPageOptions = {}) {
  signal?.throwIfAborted();
  const capabilityResponse=await fetcher('/rag-api/documents/publications?action=capabilities',{signal,cache:'no-store'});
  if(!capabilityResponse.ok)throw new Error('无法确认文档发布服务状态，请刷新后重试。');
  const capability=parsePublicationCapability(await capabilityResponse.json());
  signal?.throwIfAborted();
  const catalogUrl=capability.mode==='unified'?catalogPageUrl(page):'/rag-api/documents';
  const [catalog,health,milvus,pipeline]=await Promise.all([
    fetcher(catalogUrl,{signal,cache:'no-store'}),fetcher('/rag-api/health',{signal,cache:'no-store'}),
    capability.mode==='legacy'?fetcher('/rag-api/milvus?action=status',{signal,cache:'no-store'}):null,
    capability.mode==='legacy'?fetcher('/rag-api/pipeline?action=info',{signal,cache:'no-store'}):null,
  ]);
  return {capability,catalog,health,milvus,pipeline};
}

export function parsePublicationRecords(value: string | null): PublicationRecord[] {
  if (!value) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is PublicationRecord => {
    const row = object(item);
    return typeof row.requestId === 'string' && UUID.test(row.requestId) && row.documentId === `upload:${row.requestId}`
      && typeof row.name === 'string' && row.name.length > 0 && row.name.length <= 200
      && typeof row.createdAt === 'string' && Number.isFinite(Date.parse(row.createdAt))
      && ['pending', 'unknown', 'published', 'failed', 'superseded', 'revoked'].includes(String(row.phase));
  }).map(({ requestId, documentId, name, createdAt, phase }) => ({ requestId, documentId, name, createdAt, phase }));
}

type PublicationStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;
const PHASE_PRECEDENCE: PublicationPhase[] = ['revoked', 'superseded', 'published', 'failed', 'pending', 'unknown'];

/** Each identity has its own atomic storage entry. A stale tab cannot replace
 * another tab's request list. Phase observations are independent append-only
 * keys, so racing tabs cannot overwrite a terminal result with stale state. */
export function loadPublicationRecords(storage: PublicationStorage): PublicationRecord[] {
  const records = new Map(parsePublicationRecords(storage.getItem(PUBLICATION_STORAGE_KEY)).map(record => [record.requestId, record]));
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(PUBLICATION_RECORD_PREFIX)) continue;
    const value = storage.getItem(key);
    const record = parsePublicationRecords(value ? `[${value}]` : null)[0];
    if (record && key === PUBLICATION_RECORD_PREFIX + record.requestId) records.set(record.requestId, record);
  }
  return [...records.values()].filter(record => storage.getItem(PUBLICATION_RECORD_PREFIX + record.requestId + ':dismissed') !== 'true')
    .map(record => ({ ...record, phase: PHASE_PRECEDENCE.find(phase => phase === record.phase
      || storage.getItem(`${PUBLICATION_RECORD_PREFIX}${record.requestId}:phase:${phase}`) === 'true')! }))
    .sort((left, right) => Number(isPublicationPending(right)) - Number(isPublicationPending(left))
    || right.createdAt.localeCompare(left.createdAt) || left.requestId.localeCompare(right.requestId));
}

function writePublicationRecord(storage: PublicationStorage, incoming: PublicationRecord): void {
  const record = parsePublicationRecords(JSON.stringify([incoming]))[0];
  if (!record) throw new Error('发布记录无效。');
  const key = PUBLICATION_RECORD_PREFIX + record.requestId;
  const previousValue = storage.getItem(key);
  const previous = parsePublicationRecords(previousValue ? `[${previousValue}]` : null)[0];
  if (previous && (previous.documentId !== record.documentId || previous.name !== record.name || previous.createdAt !== record.createdAt)) {
    throw new Error('发布请求标识已被使用，请查询原请求。');
  }
  // The identity is written once. Concurrent phase updates have disjoint keys
  // and remain monotone even if their getItem/setItem operations interleave.
  if (!previous) storage.setItem(key, JSON.stringify({ ...record, phase: 'unknown' }));
  storage.setItem(`${key}:phase:${record.phase}`, 'true');
}

export function savePublicationRecords(storage: PublicationStorage, incoming: readonly PublicationRecord[]): PublicationRecord[] {
  // Finish all independent writes before removing the legacy aggregate, so a
  // partial migration preserves every previously saved request identity.
  for (const record of parsePublicationRecords(storage.getItem(PUBLICATION_STORAGE_KEY))) writePublicationRecord(storage, record);
  for (const record of incoming) writePublicationRecord(storage, record);
  storage.removeItem(PUBLICATION_STORAGE_KEY);
  return loadPublicationRecords(storage);
}

export function dismissPublicationRecord(storage: PublicationStorage, requestId: string): PublicationRecord[] {
  const records = savePublicationRecords(storage, []);
  const record = records.find(item => item.requestId === requestId);
  if (!record || isPublicationPending(record)) throw new Error('结果待确认的发布请求不能移除。');
  // A tombstone prevents another open tab's late observation from restoring
  // a record the user already dismissed. Unknown identities cannot be hidden.
  storage.setItem(PUBLICATION_RECORD_PREFIX + requestId + ':dismissed', 'true');
  return loadPublicationRecords(storage);
}

export function publicationPhase(payload: unknown, expectedRequestId: string): PublicationPhase {
  const body = object(payload); const status = object(body.status);
  if (body.success !== true || body.requestId !== expectedRequestId) return 'unknown';
  if (status.currentlyActive === true && status.attemptState === 'published') return 'published';
  if (['failed', 'superseded', 'revoked'].includes(String(status.attemptState))) return status.attemptState as PublicationPhase;
  if (status.queueState === 'queued' || status.attemptState === 'queued' || status.attemptState === 'staging') return 'pending';
  return 'unknown';
}

export function isPublicationPending(record: PublicationRecord): boolean {
  return record.phase === 'pending' || record.phase === 'unknown';
}

export function validatePublicationFile(file: File): void {
  if (!file.size || file.size > PUBLICATION_MAX_BYTES || file.name.length > 200 || /[\\/\u0000-\u001f\u007f]/.test(file.name)
    || !PUBLICATION_ACCEPTED_FILES.split(',').some(extension => file.name.toLowerCase().endsWith(extension))) {
    throw new Error('请选择不超过 50MiB 的 PDF、DOCX、XLSX、CSV、Markdown、TXT 或 JSON 文件。');
  }
}

export class PublicationRequestRejectedError extends Error {
  readonly requestId: string;
  constructor(requestId: string, message: string) { super(message); this.name = 'PublicationRequestRejectedError'; this.requestId = requestId; }
}

export type PublicationPreviewChunk = Readonly<{
  content: string; startOffset: number; endOffset: number; pageNumber?: number; headingPath: readonly string[];
  sourceMap?: ChunkSourceMap;
  processedStartOffset?: number; processedEndOffset?: number;
  parentId?: string; childIndex?: number; childContent?: string; childStartOffset?: number; childEndOffset?: number;
  processedChildStartOffset?: number; processedChildEndOffset?: number;
}>;
export type PublicationPreview = Readonly<{
  chunkHash: string; configurationDigest: string;
  sourceTextHash?: string; processedTextHash?: string; rawSourceTextHash?: string; ocrState?: DocumentOcrState;
  parentChild?: Readonly<{ childSizeChars: number; childOverlapChars: number }>;
  chunks: readonly PublicationPreviewChunk[];
}>;
export type PreviewedPublicationFile = Readonly<{record:Readonly<PublicationRecord>;preview:PublicationPreview}>;
// Keep bytes and the binding hash outside component state/localStorage. A caller
// cannot pair a displayed preview with a different file or replay a sent request.
const previewSnapshots = new WeakMap<PreviewedPublicationFile,{body:Blob;filename:string;contentType:string;dispatched:boolean;metadata?:ReturnType<typeof snapshotMetadata>}>();

async function publicationPreviewSource(file:File,record:PublicationRecord,signal?:AbortSignal) {
  if (!UUID.test(record.requestId) || record.documentId !== `upload:${record.requestId}`) throw new Error('发布请求标识无效。');
  validatePublicationFile(file);
  if(file.size>PUBLICATION_PREVIEW_MAX_BYTES)throw new Error('超过 2MiB 的文件使用异步入库，暂不提供同步分块预览。');
  const filename=file.name,contentType=file.type||'application/octet-stream';
  const bytes=new Uint8Array(await readPublicationFile(file,signal));
  signal?.throwIfAborted();
  if(bytes.length!==file.size)throw new Error('文件读取结果与所选文件不一致。');
  let binary='';
  for(let offset=0;offset<bytes.length;offset+=0x8000) binary+=String.fromCharCode(...bytes.subarray(offset,offset+0x8000));
  return {body:JSON.stringify({requestId:record.requestId,filename,contentType,contentBase64:btoa(binary)}),
    source:new Blob([bytes],{type:contentType}),filename,contentType};
}

function parsePublicationPreview(value:unknown):PublicationPreview {
  const body=object(value), hash=/^sha256:[a-f0-9]{64}$/;
  const invalid=()=>new Error('分块预览无效，请重新预览。');
  if(body.success!==true||typeof body.chunkHash!=='string'||!hash.test(body.chunkHash)
    ||typeof body.configurationDigest!=='string'||!hash.test(body.configurationDigest)
    ||!Array.isArray(body.chunks)||body.chunks.length<1||body.chunks.length>1000)throw invalid();
  for(const key of ['sourceTextHash','processedTextHash','rawSourceTextHash']) {
    if(body[key]!==undefined&&(typeof body[key]!=='string'||!hash.test(body[key] as string)))throw invalid();
  }
  if(body.ocrState!==undefined&&!['not-applicable','not-requested','not-needed','required','unsupported','requested'].includes(String(body.ocrState)))throw invalid();
  let parentChild:PublicationPreview['parentChild'];
  if(body.parentChild!==undefined) {
    const recipe=object(body.parentChild);
    if(Object.keys(recipe).length!==2||!validOffset(recipe.childSizeChars,16,4000)
      ||!validOffset(recipe.childOverlapChars,0,Number(recipe.childSizeChars)/2))throw invalid();
    parentChild=Object.freeze({childSizeChars:Number(recipe.childSizeChars),childOverlapChars:Number(recipe.childOverlapChars)});
  }
  let previousStart=-1;
  let projectionIdentity:string|undefined;
  const chunks=body.chunks.map(value=>{
    const c=object(value);
    if(typeof c.content!=='string'||!c.content.trim()||c.content.length>65000
      ||!validOffset(c.startOffset,0,2000000)||!validOffset(c.endOffset,Number(c.startOffset)+1,2000000)
      ||Number(c.startOffset)<previousStart
      ||c.pageNumber!==undefined&&(!Number.isSafeInteger(c.pageNumber)||Number(c.pageNumber)<1||Number(c.pageNumber)>1000)
      ||c.headingPath!==undefined&&(!Array.isArray(c.headingPath)||c.headingPath.length>DOCUMENT_PREPARATION_LIMITS.headingDepth||c.headingPath.some(h=>typeof h!=='string'||h.length>DOCUMENT_PREPARATION_LIMITS.headingLength)))throw invalid();
    let sourceMap:ChunkSourceMap|undefined;
    if(c.sourceMap!==undefined) {
      try { sourceMap=parseChunkSourceMap(c.sourceMap); } catch { throw invalid(); }
      if(sourceMap.sourceStartOffset!==c.startOffset||sourceMap.sourceEndOffset!==c.endOffset
        ||sourceMap.processedEndOffset-sourceMap.processedStartOffset!==c.content.length
        ||body.sourceTextHash!==undefined&&sourceMap.originalTextHash!==body.sourceTextHash
        ||body.processedTextHash!==undefined&&sourceMap.processedTextHash!==body.processedTextHash)throw invalid();
      const identity=JSON.stringify([sourceMap.originalTextHash,sourceMap.processedTextHash,sourceMap.originalTextLength,
        sourceMap.processedTextLength,sourceMap.recipeDigest,sourceMap.flags]);
      if(projectionIdentity!==undefined&&projectionIdentity!==identity)throw invalid();
      projectionIdentity=identity;
      sourceMap=Object.freeze({...sourceMap,flags:Object.freeze({...sourceMap.flags}),
        spans:Object.freeze(sourceMap.spans.map(span=>Object.freeze({...span})))});
    } else if(Number(c.endOffset)-Number(c.startOffset)!==c.content.length)throw invalid();
    const processedStart=sourceMap?.processedStartOffset??Number(c.startOffset),processedEnd=sourceMap?.processedEndOffset??Number(c.endOffset);
    const hasProcessed=c.processedStartOffset!==undefined||c.processedEndOffset!==undefined;
    if(hasProcessed&&(c.processedStartOffset!==processedStart||c.processedEndOffset!==processedEnd))throw invalid();
    const hasChild=['parentId','childIndex','childContent','childStartOffset','childEndOffset','processedChildStartOffset','processedChildEndOffset']
      .some(key=>c[key]!==undefined);
    let child:Pick<PublicationPreviewChunk,'parentId'|'childIndex'|'childContent'|'childStartOffset'|'childEndOffset'|'processedChildStartOffset'|'processedChildEndOffset'>={};
    if(hasChild) {
      const hasProcessedChild=c.processedChildStartOffset!==undefined||c.processedChildEndOffset!==undefined;
      const childStart=hasProcessedChild?c.processedChildStartOffset:sourceMap?undefined:c.childStartOffset;
      const childEnd=hasProcessedChild?c.processedChildEndOffset:sourceMap?undefined:c.childEndOffset;
      if(typeof c.parentId!=='string'||!c.parentId.trim()||c.parentId.length>200||!validOffset(c.childIndex,0,999)
        ||typeof c.childContent!=='string'||!c.childContent.trim()
        ||!validOffset(c.childStartOffset,Number(c.startOffset),Number(c.endOffset)-1)
        ||!validOffset(c.childEndOffset,Number(c.childStartOffset)+1,Number(c.endOffset))
        ||!validOffset(childStart,processedStart,processedEnd-1)||!validOffset(childEnd,Number(childStart)+1,processedEnd)
        ||c.content.slice(Number(childStart)-processedStart,Number(childEnd)-processedStart)!==c.childContent
        ||!sourceMap&&(childStart!==c.childStartOffset||childEnd!==c.childEndOffset))throw invalid();
      child={parentId:c.parentId,childIndex:Number(c.childIndex),childContent:c.childContent,
        childStartOffset:Number(c.childStartOffset),childEndOffset:Number(c.childEndOffset),
        ...(hasProcessedChild?{processedChildStartOffset:Number(childStart),processedChildEndOffset:Number(childEnd)}:{})};
    }
    previousStart=Number(c.startOffset);
    return Object.freeze({content:c.content,startOffset:Number(c.startOffset),endOffset:Number(c.endOffset),
      ...(c.pageNumber===undefined?{}:{pageNumber:Number(c.pageNumber)}),headingPath:Object.freeze([...(c.headingPath as string[]|undefined??[])]),
      ...(sourceMap?{sourceMap}:{}),...(hasProcessed?{processedStartOffset:processedStart,processedEndOffset:processedEnd}:{}),...child});
  });
  return Object.freeze({chunkHash:body.chunkHash,configurationDigest:body.configurationDigest,chunks:Object.freeze(chunks),
    ...(body.sourceTextHash===undefined?{}:{sourceTextHash:body.sourceTextHash as string}),
    ...(body.processedTextHash===undefined?{}:{processedTextHash:body.processedTextHash as string}),
    ...(body.rawSourceTextHash===undefined?{}:{rawSourceTextHash:body.rawSourceTextHash as string}),
    ...(body.ocrState===undefined?{}:{ocrState:body.ocrState as DocumentOcrState}),...(parentChild?{parentChild}:{})});
}

function validOffset(value:unknown,min:number,max:number):value is number {
  return Number.isSafeInteger(value)&&(value as number)>=min&&(value as number)<=max;
}

export async function previewPublicationFile(file:File,record:PublicationRecord,fetcher:typeof fetch=fetch,signal?:AbortSignal,metadataInput?:PublicationMetadataInput):Promise<PreviewedPublicationFile> {
  const identity=Object.freeze({...record});
  const metadata=snapshotMetadata(metadataInput);
  const {body,source,filename,contentType}=await publicationPreviewSource(file,identity,signal);
  signal?.throwIfAborted();
  const response=await fetcher('/rag-api/documents/publications/preview',{method:'POST',signal,cache:'no-store',headers:{'Content-Type':'application/json',...metadata?.headers},
    body:metadata?JSON.stringify({...JSON.parse(body),documentMetadata:metadata.values}):body});
  if(!response.ok)throw new Error(response.status===409?'知识库配置已变化，请刷新字段后重新预览。':'无法生成分块预览，请检查文件或稍后重试。');
  const payload=await response.json();
  if(metadata){
    const echoed=parseDocumentMetadataValues(object(payload).documentMetadata,metadata.schema.enabled?metadata.schema.fields:[]);
    if(JSON.stringify(Object.entries(echoed).sort())!==JSON.stringify(Object.entries(metadata.values).sort()))throw new Error('预览返回的元数据与填写值不一致，请重新预览。');
  }
  const preview=parsePublicationPreview(payload);signal?.throwIfAborted();
  const snapshot=Object.freeze({record:identity,preview});
  previewSnapshots.set(snapshot,{body:source,filename,contentType,dispatched:false,metadata});
  return snapshot;
}

export async function submitPreviewedPublicationFile(snapshot:PreviewedPublicationFile,storage:PublicationStorage,
  fetcher:typeof fetch=fetch,signal?:AbortSignal):Promise<{phase:PublicationPhase;records:PublicationRecord[]}> {
  const prepared=previewSnapshots.get(snapshot);
  if(!prepared||prepared.dispatched)throw new Error('此预览已经提交或失效，请重新预览；结果未知的请求请查询原状态。');
  signal?.throwIfAborted();
  if(loadPublicationRecords(storage).filter(isPublicationPending).length>=20)throw new Error('待确认请求较多，请先查询已有发布状态。');
  const record=snapshot.record;
  savePublicationRecords(storage,[{...record,phase:'unknown'}]);
  prepared.dispatched=true;
  try {
    const phase=await submitPublicationBody(prepared.body,prepared.filename,prepared.contentType,record,fetcher,signal,snapshot.preview.chunkHash,prepared.metadata);
    return {phase,records:savePublicationRecords(storage,[{...record,phase}])};
  } catch(error) {
    if(error instanceof PublicationRequestRejectedError)savePublicationRecords(storage,[{...record,phase:'failed'}]);
    throw error;
  }
}

class PublicationBeforeDispatchError extends PublicationRequestRejectedError {
  constructor(requestId: string, cause: unknown) {
    super(requestId, '文件读取或提交准备已取消，文档尚未发送。请重新选择后提交。');
    this.name = 'PublicationBeforeDispatchError';
    this.cause = cause;
  }
}

async function readPublicationFile(file: File, signal?: AbortSignal): Promise<ArrayBuffer> {
  signal?.throwIfAborted();
  if (!signal) return file.arrayBuffer();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([file.arrayBuffer(), new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException('cancelled', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]);
  } finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
}

/** The caller saves this identity before dispatch. Retrying only queries its
 * status; it never sends the bytes again after an unknown response. */
export async function submitPublicationFile(file: File, record: PublicationRecord,
  fetcher: typeof fetch = fetch, signal?: AbortSignal,metadataInput?:PublicationMetadataInput): Promise<PublicationPhase> {
  const identity=Object.freeze({...record});
  try {
    if (!UUID.test(identity.requestId) || identity.documentId !== `upload:${identity.requestId}`) throw new Error('发布请求标识无效。');
    validatePublicationFile(file);
    signal?.throwIfAborted();
    // A Blob is streamed by the browser; reading it into JS would double the
    // upload memory and turn local preparation failures into ambiguous sends.
    const metadata=snapshotMetadata(metadataInput);
    return await submitPublicationBody(file,file.name,file.type||'application/octet-stream',identity,fetcher,signal,undefined,metadata);
  } catch (error) {
    // No HTTP operation has been invoked yet. These failures are definite and
    // must not consume unresolved-request capacity as an ambiguous enqueue.
    if(error instanceof PublicationRequestRejectedError)throw error;
    throw new PublicationBeforeDispatchError(identity.requestId, error);
  }
}

async function submitPublicationBody(requestBody:Blob,filename:string,contentType:string,record:Readonly<PublicationRecord>,
  fetcher:typeof fetch,signal?:AbortSignal,expectedChunkHash?:string,metadata?:ReturnType<typeof snapshotMetadata>):Promise<PublicationPhase> {
  let headers: Headers;
  try {
    headers=new Headers({'Content-Type':contentType,'x-rag-request-id':record.requestId,'x-rag-filename':encodeURIComponent(filename),
      ...(expectedChunkHash?{'x-rag-expected-chunk-hash':expectedChunkHash}:{}),...metadata?.headers,
      ...(metadata?{'x-rag-document-metadata':encodeURIComponent(JSON.stringify(metadata.values))}:{})});
    signal?.throwIfAborted();
  } catch(error) { throw new PublicationBeforeDispatchError(record.requestId,error); }
  try {
    const response = await fetcher('/rag-api/documents/publications', { method: 'POST', signal,
      headers, body: requestBody });
    let body: Record<string, unknown> = {};
    try { body = object(await response.json()); } catch { /* HTTP rejection can still be definite without a JSON body. */ }
    if (response.status === 202 && body.success === true && body.status === 'accepted'
      && body.requestId === record.requestId && body.documentId === record.documentId) return 'pending';
    if(response.status===409&&object(body.error).code==='PUBLICATION_PREVIEW_CHANGED')throw new PublicationRequestRejectedError(record.requestId,'分块配置或解析结果已变化，请重新预览后提交。');
    if(response.status===409&&object(body.error).code==='KNOWLEDGE_CONFIG_CHANGED')throw new PublicationRequestRejectedError(record.requestId,'知识库配置已变化，此请求未受理，请刷新字段后重新预览。');
    if (response.status === 409 || body.status === 'unknown') return 'unknown';
    if ([400, 401, 403, 404, 413, 415, 422, 429].includes(response.status)) {
      const error = object(body.error);
      throw new PublicationRequestRejectedError(record.requestId, typeof error.message === 'string' ? error.message : '此请求未受理，请修正后重新提交。');
    }
    return 'unknown';
  } catch (error) {
    // A rejected HTTP response has a definite user-facing message; network,
    // body parsing and cancellation failures cannot prove enqueue did not commit.
    if (error instanceof PublicationRequestRejectedError) throw error;
    return 'unknown';
  }
}

/** Persist the operation and its definite rejection together with the network
 * workflow. Transport errors keep the original identity unresolved. */
export async function submitStoredPublicationFile(file: File, record: PublicationRecord, storage: PublicationStorage,
  fetcher: typeof fetch = fetch, signal?: AbortSignal,metadataInput?:PublicationMetadataInput): Promise<{ phase: PublicationPhase; records: PublicationRecord[] }> {
  const identity=Object.freeze({...record});
  validatePublicationFile(file);
  signal?.throwIfAborted();
  // Validate before writing even the operation identity into durable storage.
  const metadata=snapshotMetadata(metadataInput);
  if (loadPublicationRecords(storage).filter(isPublicationPending).length >= 20) throw new Error('待确认请求较多，请先查询已有发布状态。');
  savePublicationRecords(storage, [{ ...identity, phase: 'unknown' }]);
  try {
    const phase = await submitPublicationFile(file, identity, fetcher, signal,metadata);
    return { phase, records: savePublicationRecords(storage, [{ ...identity, phase }]) };
  } catch (error) {
    if (error instanceof PublicationRequestRejectedError) savePublicationRecords(storage, [{ ...identity, phase: 'failed' }]);
    throw error;
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
