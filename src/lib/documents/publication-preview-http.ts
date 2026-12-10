import { randomUUID } from 'node:crypto';
import { resolveRagSecurityContext, RagSecurityError } from '../security/request-context';
import { readJsonObjectWithLimit, RequestValidationError } from '../security/request-validation';
import { createStableErrorLog } from '../security/error-redaction';
import { resolveKnowledgeConfig, assertKnowledgeConfigPrecondition } from '../knowledge/config-resolver';
import { KnowledgeConfigError } from '../knowledge/config-store';
import { previewUploadedPublication } from './publication-upload';
import { DocumentPreparationError } from './document-preparation-error';
import { SourcePreprocessingError } from './source-preprocessing';
import { IngestionError } from './ingestion-job-store';

export interface PublicationPreviewHttpDependencies {
  authenticate?: typeof resolveRagSecurityContext;
  resolveKnowledge?: typeof resolveKnowledgeConfig;
  preview?: typeof previewUploadedPublication;
  /** Server-owned limits; the HTTP payload and query cannot extend either budget. */
  budget?: Readonly<{ totalTimeoutMs?: number; idleTimeoutMs?: number }>;
}
const HEADERS = { 'Cache-Control': 'no-store', Vary: 'Cookie, Authorization, x-rag-workspace-id, x-rag-corpus-id' };
const PREVIEW_TOTAL_TIMEOUT_MS = 30_000, PREVIEW_BODY_IDLE_TIMEOUT_MS = 5_000;

function resolveBudget(value: PublicationPreviewHttpDependencies['budget']) {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['totalTimeoutMs', 'idleTimeoutMs'].includes(key)))) {
    throw new Error('Invalid publication preview budget.');
  }
  const totalTimeoutMs = value?.totalTimeoutMs === undefined ? PREVIEW_TOTAL_TIMEOUT_MS : value.totalTimeoutMs;
  const idleTimeoutMs = value?.idleTimeoutMs === undefined ? PREVIEW_BODY_IDLE_TIMEOUT_MS : value.idleTimeoutMs;
  if (!Number.isSafeInteger(totalTimeoutMs) || totalTimeoutMs < 1 || totalTimeoutMs > PREVIEW_TOTAL_TIMEOUT_MS
    || !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > PREVIEW_BODY_IDLE_TIMEOUT_MS) {
    throw new Error('Invalid publication preview budget.');
  }
  return { totalTimeoutMs, idleTimeoutMs };
}

function executionBudget(signal: AbortSignal, totalTimeoutMs: number) {
  const controller = new AbortController(), deadline = performance.now() + totalTimeoutMs;
  let failure: RequestValidationError | undefined;
  const stop = (cancelled = false) => {
    if (failure) return;
    failure = cancelled
      ? new RequestValidationError('PUBLICATION_PREVIEW_CANCELLED', '分块预览已取消。', 400)
      : new RequestValidationError('PUBLICATION_PREVIEW_TIMEOUT', '分块预览已超时，请稍后重试。', 408);
    controller.abort(failure);
  };
  const onAbort = () => stop(true);
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(stop, totalTimeoutMs);
  const assertActive = () => {
    if (signal.aborted) stop(true);
    if (performance.now() >= deadline) stop();
    if (failure) throw failure;
  };
  return {
    signal: controller.signal, assertActive,
    remaining: () => {
      assertActive();
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) { stop(); assertActive(); }
      return remaining;
    },
    async run<T>(operation: () => Promise<T>, idleTimeoutMs?: number): Promise<T> {
      assertActive();
      let abort: (() => void) | undefined, idleTimer: ReturnType<typeof setTimeout> | undefined;
      const stopped = new Promise<never>((_, reject) => {
        abort = () => reject(failure);
        controller.signal.addEventListener('abort', abort, { once: true });
        if (idleTimeoutMs !== undefined) idleTimer = setTimeout(stop, idleTimeoutMs);
        if (controller.signal.aborted) abort();
      });
      try {
        assertActive();
        // Attach both race handlers before starting work; a synchronous abort+throw must not orphan its rejection.
        const work = Promise.resolve().then(() => { assertActive(); return operation(); });
        const result = await Promise.race([work, stopped]);
        assertActive();
        return result;
      } finally {
        if (abort) controller.signal.removeEventListener('abort', abort);
        if (idleTimer) clearTimeout(idleTimer);
      }
    },
    dispose() { clearTimeout(timer); signal.removeEventListener('abort', onAbort); },
  };
}

/** A non-cooperating source cannot keep JSON admission pending or delay its cancellation response. */
function boundedBodyRequest(request: Request, budget: ReturnType<typeof executionBudget>, idleTimeoutMs: number) {
  budget.assertActive();
  const body = request.body;
  if (!body) return { request, dispose() {} };
  const reader = body.getReader();
  let completed = false, disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    // Stream cancel hooks may never settle. Releasing the lock also rejects any abandoned pending read.
    if (!completed) { try { void reader.cancel().catch(() => {}); } catch { /* Best effort only. */ } }
    try { reader.releaseLock(); } catch { /* A failed source must not mask the public error. */ }
  };
  const bounded = new ReadableStream<Uint8Array>({
    async pull(target) {
      try {
        const read = await budget.run(() => reader.read(), idleTimeoutMs);
        if (read.done) { completed = true; target.close(); dispose(); }
        else { budget.assertActive(); target.enqueue(read.value); }
      } catch (error) { target.error(error); dispose(); }
    },
    cancel() { dispose(); },
  }, { highWaterMark: 0 });
  const init: RequestInit & { duplex: 'half' } = {
    method: request.method, headers: request.headers, body: bounded, signal: budget.signal, duplex: 'half',
  };
  try { return { request: new Request(request.url, init), dispose }; }
  catch (error) { dispose(); throw error; }
}

/** Both preview URLs use the same authorized, bounded preparation contract. */
export function createPublicationPreviewHandler(dependencies: PublicationPreviewHttpDependencies = {}) {
  const { totalTimeoutMs, idleTimeoutMs } = resolveBudget(dependencies.budget);
  return async (request: Request, corpusId?: string): Promise<Response> => {
    const requestId = randomUUID();
    const respond = (body: unknown, status: number) => Response.json(body, { status, headers: HEADERS });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...HEADERS, Allow: 'POST' } });
    try {
      const query = new URL(request.url).searchParams;
      const queryCorpus = query.get('corpusId') || undefined;
      const requestedCorpusId = corpusId ?? queryCorpus;
      const security = await (dependencies.authenticate ?? resolveRagSecurityContext)(request, {
        capability: 'ingest', requestedCorpusId, requestIdFactory: () => requestId,
      });
      // Authenticate first, including header/path conflicts, before exposing any parser or config behavior.
      if (query.getAll('corpusId').length > 1 || corpusId !== undefined && queryCorpus !== undefined && corpusId.trim() !== queryCorpus.trim()) {
        throw new RequestValidationError('RAG_CORPUS_INVALID', 'Conflicting knowledge base selections.');
      }
      if (requestedCorpusId !== undefined && security.corpusId !== requestedCorpusId.trim()) {
        throw new RagSecurityError({ code: 'RAG_CORPUS_FORBIDDEN', status: 404,
          message: 'The requested resource is unavailable.', requestId });
      }
      const knowledge = await (dependencies.resolveKnowledge ?? resolveKnowledgeConfig)({ tenantId: security.tenantId, corpusId: security.corpusId });
      assertKnowledgeConfigPrecondition(knowledge,request.headers.get('x-rag-knowledge-config-revision'));
      const budget = executionBudget(request.signal, totalTimeoutMs);
      let disposeBody = () => {};
      try {
        const bounded = boundedBodyRequest(request, budget, idleTimeoutMs);
        disposeBody = bounded.dispose;
        const input = await budget.run(() => readJsonObjectWithLimit(bounded.request, 2_850_000));
        const preview = await budget.run(() => (dependencies.preview ?? previewUploadedPublication)(input, budget.signal, budget.remaining(), knowledge));
        return respond({ success: true, ...preview }, 200);
      } finally { disposeBody(); budget.dispose(); }
    } catch (error) {
      if (error instanceof RagSecurityError) return respond({ success: false, ...error.toResponseBody() }, error.status);
      console.error(`[Publication preview] requestId=${requestId}`, createStableErrorLog(error));
      if (error instanceof DocumentPreparationError || error instanceof SourcePreprocessingError
        || error instanceof KnowledgeConfigError || error instanceof RequestValidationError || error instanceof IngestionError) {
        return respond({ success: false, error: { code: error.code, message: error.message, requestId,
          ...(error instanceof DocumentPreparationError && error.ocrState ? { ocrState: error.ocrState } : {}) } }, error.status);
      }
      // The small legacy envelope retains its public validation/busy behavior without trusting arbitrary error statuses.
      if (error instanceof Error && error.message === 'Invalid publication request.'
        && 'code' in error && error.code === 'INGESTION_INVALID' && 'status' in error && error.status === 400) {
        return respond({ success: false, error: { code: 'INVALID_PUBLICATION_REQUEST', message: '发布请求参数无效。', requestId } }, 400);
      }
      if (error instanceof Error && error.message === 'Publication preparation is busy.' && 'status' in error && error.status === 429) {
        return respond({ success: false, error: { code: 'PUBLICATION_PREVIEW_BUSY', message: '分块预览繁忙，请稍后重试。', requestId } }, 429);
      }
      return respond({ success: false, error: { code: 'PUBLICATION_PREVIEW_UNAVAILABLE', message: '无法生成分块预览。', requestId } }, 503);
    }
  };
}

export const handlePublicationPreview = createPublicationPreviewHandler();
