import type {PublicationStorage} from './publication-storage';
import {
  beginLifecycleOperation, getLifecycleOperation, listLifecycleOperations,
  parseLifecycleProof, parseLifecycleReceipt, parseLifecycleState,
  recordLifecycleReceipt, recordLifecycleRejection,
  type LifecycleAction, type LifecycleDocument, type LifecycleOperation,
  type LifecycleOperationView, type LifecycleProof, type LifecycleState,
} from './lifecycle-state';

export type {LifecycleAction, LifecycleDocument, LifecycleOperation, LifecycleOperationView, LifecycleProof, LifecycleReceipt, LifecycleState} from './lifecycle-state';

export interface LifecycleStateSnapshot {
  readonly document: LifecycleDocument;
  readonly state: LifecycleState;
  readonly sequence: number;
}
export interface LifecycleClient {
  operations(): readonly LifecycleOperationView[];
  readState(document: LifecycleDocument, signal?: AbortSignal): Promise<LifecycleStateSnapshot>;
  mutate(snapshot: LifecycleStateSnapshot, action: LifecycleAction, signal?: AbortSignal): Promise<LifecycleOperationView>;
  reconcile(operation: LifecycleOperation, signal?: AbortSignal): Promise<LifecycleOperationView>;
  readProof(document: LifecycleDocument, cleanupRequestId: string, signal?: AbortSignal): Promise<LifecycleProof | null>;
}
export class LifecycleReadSupersededError extends Error {
  constructor() { super('已有更新的文档状态核对，此次旧结果已忽略。'); this.name = 'LifecycleReadSupersededError'; }
}

const URL = '/rag-api/documents/lifecycle';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_REVISION = BigInt('9223372036854775807');
const READ_TIMEOUT = 10_000, WRITE_TIMEOUT = 30_000;
const STATUS_BYTES = 64 * 1024, PROOF_BYTES = 1024 * 1024;

// Only explicit endpoint refusals can settle an unaccepted write. Generic
// HTTP errors or GET authorization failures do not establish rollback.
const REJECTIONS: Readonly<Record<string, number>> = Object.freeze({
  PUBLICATION_LIFECYCLE_INVALID: 400, PUBLICATION_LIFECYCLE_NOT_FOUND: 404, PUBLICATION_LIFECYCLE_CONFLICT: 409,
  PUBLICATION_REENABLE_INVALID: 400, PUBLICATION_REENABLE_NOT_FOUND: 404, PUBLICATION_REENABLE_CONFLICT: 409,
  PUBLICATION_REENABLE_REPREPARATION_REQUIRED: 409, PUBLICATION_REENABLE_PREPARATION_REQUIRED: 409,
  PUBLICATION_REENABLE_REINDEX_REQUIRED: 409, PUBLICATION_REENABLE_CONFIG_CHANGED: 409, PUBLICATION_REENABLE_FORBIDDEN: 403,
  KNOWLEDGE_CONFIG_INVALID: 422, KNOWLEDGE_CONFIG_UNSUPPORTED: 422, KNOWLEDGE_CONFIG_CONFLICT: 409,
  KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED: 409, KNOWLEDGE_CONFIG_NOT_FOUND: 404,
  KNOWLEDGE_CONFIG_CHANGED: 409, KNOWLEDGE_CONFIG_REINDEX_REQUIRED: 409, RAG_MODEL_FORBIDDEN: 403,
  RAG_CORPUS_INVALID: 400, RAG_CORPUS_FORBIDDEN: 404, RAG_AUTH_INVALID: 401,
  RAG_CSRF_FORBIDDEN: 403, RAG_CAPABILITY_FORBIDDEN: 403, RAG_PRINCIPAL_CHANGED: 409,
});

function boundedSignal(timeout: number, signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
}
function discard(response: Response): void {
  try { void response.body?.cancel().catch(() => undefined); } catch { /* Already consumed. */ }
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let finished = false;
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => { if (!finished) { finished = true; cleanup(); reject(signal.reason); } };
    signal.addEventListener('abort', abort, {once: true});
    // Attach a rejection handler even if invocation synchronously aborted.
    promise.then(value => {
      if (finished) { late?.(value); return; }
      finished = true; cleanup(); resolve(value);
    }, error => { if (!finished) { finished = true; cleanup(); reject(error); } });
    if (signal.aborted) abort();
  });
}
async function jsonBody(response: Response, signal: AbortSignal, maximum: number): Promise<unknown> {
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    discard(response); throw new Error('文档操作响应超过允许大小。');
  }
  if (!response.body) throw new Error('文档操作响应为空。');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', {fatal: true});
  let size = 0, text = '';
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) throw new Error('response limit');
      text += decoder.decode(chunk.value, {stream: true});
    }
    signal.throwIfAborted();
    return JSON.parse(text + decoder.decode());
  } catch {
    try { void reader.cancel().catch(() => undefined); } catch { /* Preserve the original bounded failure. */ }
    signal.throwIfAborted();
    throw new Error('无法解析文档操作响应，请核对原请求。');
  } finally { reader.releaseLock(); }
}
function checkedDocument(input: LifecycleDocument): LifecycleDocument {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || typeof input.documentId !== 'string' || !input.documentId || input.documentId.length > 256
    || input.documentId !== input.documentId.trim() || /[\u0000-\u001f\u007f]/.test(input.documentId)
    || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 1024) {
    throw new Error('文档操作标识无效，请读取当前文档状态。');
  }
  return Object.freeze({documentId: input.documentId, name: input.name});
}
function checkedUuid(value: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('原操作请求 ID 无效。');
  return value.toLowerCase();
}
function rejectedCode(payload: unknown, status: number): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const body = payload as Record<string, unknown>;
  const error = body.error && typeof body.error === 'object' && !Array.isArray(body.error) ? body.error as Record<string, unknown> : null;
  const code = error?.code;
  return body.success === false && body.physicalDeletionAuthorized === false && typeof code === 'string'
    && Object.hasOwn(REJECTIONS, code) && REJECTIONS[code] === status ? code : null;
}

export function createLifecycleClient({fetcher, storage, uuid = () => crypto.randomUUID(), now = () => new Date().toISOString()}: {
  fetcher: typeof fetch;
  storage: PublicationStorage;
  uuid?: () => string;
  now?: () => string;
}): LifecycleClient {
  const stateReads = new Map<string, number>(), completed = new Map<string, number>();
  const receiptReads = new Map<string, number>(), proofReads = new Map<string, number>();
  const issued = new WeakMap<LifecycleStateSnapshot, {documentId: string; sequence: number}>();
  const writing = new Set<string>();
  function advance(map: Map<string, number>, key: string): number {
    const value = (map.get(key) ?? 0) + 1; map.set(key, value); return value;
  }
  const operations = () => listLifecycleOperations(storage);

  async function get(query: URLSearchParams, signal: AbortSignal, maximum = STATUS_BYTES): Promise<unknown> {
    signal.throwIfAborted();
    const response = await abortable(fetcher(`${URL}?${query}`, {signal, cache: 'no-store'}), signal, discard);
    signal.throwIfAborted();
    if (!response.ok) { discard(response); throw new Error('无法读取原文档操作状态。'); }
    return jsonBody(response, signal, maximum);
  }
  async function readState(input: LifecycleDocument, signal?: AbortSignal): Promise<LifecycleStateSnapshot> {
    const document = checkedDocument(input); signal?.throwIfAborted();
    const sequence = advance(stateReads, document.documentId), bounded = boundedSignal(READ_TIMEOUT, signal);
    const current = () => {
      bounded.throwIfAborted();
      if (stateReads.get(document.documentId) !== sequence) throw new LifecycleReadSupersededError();
    };
    try {
      const payload = await get(new URLSearchParams({documentId: document.documentId}), bounded);
      current();
      const state = Object.freeze({...parseLifecycleState(payload, document.documentId)});
      const snapshot = Object.freeze({document, state, sequence});
      issued.set(snapshot, {documentId: document.documentId, sequence}); completed.set(document.documentId, sequence);
      return snapshot;
    } catch (error) {
      current();
      if (error instanceof LifecycleReadSupersededError) throw error;
      throw new Error('无法读取当前文档状态，请稍后重新核对。');
    }
  }
  async function reconcile(input: LifecycleOperation, signal?: AbortSignal): Promise<LifecycleOperationView> {
    signal?.throwIfAborted();
    // Validate the immutable intent before issuing any status request.
    const stored = getLifecycleOperation(storage, input), operation = stored.operation;
    const sequence = advance(receiptReads, operation.requestId), bounded = boundedSignal(READ_TIMEOUT, signal);
    const current = () => {
      bounded.throwIfAborted();
      if (receiptReads.get(operation.requestId) !== sequence) throw new LifecycleReadSupersededError();
    };
    try {
      const payload = await get(new URLSearchParams({documentId: operation.documentId, requestId: operation.requestId, action: operation.action}), bounded);
      current();
      const receipt = parseLifecycleReceipt(payload, operation);
      return receipt ? recordLifecycleReceipt(storage, operation, receipt) : getLifecycleOperation(storage, operation);
    } catch (error) {
      current();
      if (error instanceof LifecycleReadSupersededError) throw error;
      throw new Error('无法核对原文档操作，请保留原请求 ID 后稍后查询。');
    }
  }
  async function readProof(input: LifecycleDocument, cleanupRequestId: string, signal?: AbortSignal): Promise<LifecycleProof | null> {
    const document = checkedDocument(input), requestId = checkedUuid(cleanupRequestId); signal?.throwIfAborted();
    const sequence = advance(proofReads, document.documentId), bounded = boundedSignal(READ_TIMEOUT, signal);
    const current = () => {
      bounded.throwIfAborted();
      if (proofReads.get(document.documentId) !== sequence) throw new LifecycleReadSupersededError();
    };
    try {
      const payload = await get(new URLSearchParams({documentId: document.documentId, cleanupRequestId: requestId}), bounded, PROOF_BYTES);
      current(); return parseLifecycleProof(payload, document.documentId, requestId);
    } catch (error) {
      current();
      if (error instanceof LifecycleReadSupersededError) throw error;
      throw new Error('无法读取原清理证明，请核对清理请求 ID。');
    }
  }
  async function mutate(snapshot: LifecycleStateSnapshot, action: LifecycleAction, signal?: AbortSignal): Promise<LifecycleOperationView> {
    signal?.throwIfAborted();
    const proof = issued.get(snapshot);
    if (!proof || completed.get(proof.documentId) !== proof.sequence || writing.has(proof.documentId)
      || action !== 'revoke' && action !== 'enable') throw new Error('请先读取当前文档状态，再发起操作。');
    const document = snapshot.document, state = snapshot.state;
    if (state.lifecycle !== 'active' || BigInt(state.headRevision) < BigInt(1) || BigInt(state.headRevision) >= MAX_REVISION
      || action === 'revoke' && !state.enabled || action === 'enable' && state.enabled
      || state.reenableState === 'queued' || state.reenableState === 'publishing') throw new Error('当前文档阶段不能执行此操作，请先核对状态。');
    if (operations().some(view => view.operation.documentId === document.documentId && (view.status === 'unknown' || view.status === 'pending'))) {
      throw new Error('当前文档仍有未完成操作，请查询原请求。');
    }
    writing.add(document.documentId);
    let intentSaved = false;
    try {
      const bounded = boundedSignal(WRITE_TIMEOUT, signal);
      bounded.throwIfAborted();
      const operation: LifecycleOperation = Object.freeze({version: 1, requestId: checkedUuid(uuid()),
        documentId: document.documentId, name: document.name, action, expectedRevision: state.headRevision, createdAt: now()});
      beginLifecycleOperation(storage, operation);
      intentSaved = true;
      issued.delete(snapshot); completed.delete(document.documentId); advance(stateReads, document.documentId);
      let refusal: string | null = null;
      try {
        bounded.throwIfAborted();
        const response = await abortable(fetcher(URL, {method: 'POST', cache: 'no-store', signal: bounded,
          headers: {'Content-Type': 'application/json'}, body: JSON.stringify({documentId: operation.documentId,
            requestId: operation.requestId, action: operation.action, expectedRevision: operation.expectedRevision})}), bounded, discard);
        if (response.status >= 400 && response.status < 500) {
          refusal = rejectedCode(await jsonBody(response, bounded, STATUS_BYTES), response.status);
        } else discard(response);
      } catch { /* An invocation failure cannot prove that its immutable intent was not committed. */ }
      if (!bounded.aborted) {
        try { await reconcile(operation, bounded); } catch { /* Keep unknown when the original GET cannot be verified. */ }
      }
      const observed = getLifecycleOperation(storage, operation);
      if (!bounded.aborted && observed.status === 'unknown' && refusal) return recordLifecycleRejection(storage, operation, refusal);
      return observed;
    } finally {
      // Reads that raced this write can still describe its pre-commit head.
      // Neither success nor a CAS refusal makes those credentials current.
      if (intentSaved) { completed.delete(document.documentId); advance(stateReads, document.documentId); }
      writing.delete(document.documentId);
    }
  }
  // Storage and browser identity are accessed only by explicit operations.
  return Object.freeze({operations, readState, mutate, reconcile, readProof});
}
