import { readJsonObjectWithLimit, REQUEST_LIMITS, RequestValidationError } from '../security/request-validation';

/** Cancel the owned reader as well as rejecting: a dangling slow-body read must
 * not hold a process-wide admission slot after a disconnect or deadline. */
export async function readMcpRequestBody(request: Request, timeoutMs = 5000) {
  if (!request.body) return readJsonObjectWithLimit(request, REQUEST_LIMITS.askJsonBytes);
  const reader = request.body.getReader();
  let stopped = false;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const stop = (error: RequestValidationError) => {
    if (stopped) return;
    stopped = true;
    controller.error(error);
    void reader.cancel(error.code).catch(() => {});
  };
  const abort = () => stop(new RequestValidationError('REQUEST_CANCELLED', 'Request cancelled.', 499));
  const guarded = new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    async pull(value) {
      try {
        const result = await reader.read();
        if (stopped) return;
        if (result.done) { stopped = true; value.close(); }
        else value.enqueue(result.value);
      } catch {
        stop(new RequestValidationError('REQUEST_BODY_UNAVAILABLE', 'Request body unavailable.', 400));
      }
    },
    cancel(reason) { stopped = true; void reader.cancel(reason).catch(() => {}); },
  });
  const timer = setTimeout(() => stop(new RequestValidationError('REQUEST_BODY_TIMEOUT', 'Request body timed out.', 408)), timeoutMs);
  request.signal.addEventListener('abort', abort, { once: true });
  if (request.signal.aborted) abort();
  try {
    const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers: request.headers, body: guarded, duplex: 'half' };
    return await readJsonObjectWithLimit(new Request(request.url, init), REQUEST_LIMITS.askJsonBytes);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', abort);
    // Also stop the source when Content-Length is rejected before the proxy is
    // read. Reader.cancel resolves outstanding reads even for a slow source.
    stopped = true;
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
