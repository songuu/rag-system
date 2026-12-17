import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { ChatCompletionInputError, createChatCompletion, parseChatCompletionRequest } from '@/lib/openai-compatible/chat-contract';
import { createFinalChatCompletionStream, createLiveChatCompletionStream } from '@/lib/openai-compatible/chat-stream';
import { isOpenAiCompatLiveStreamingEnabled } from '@/lib/rag/core/streaming-policy';
import { RagSecurityError, resolveRagSecurityContext } from '@/lib/security/request-context';
import { REQUEST_LIMITS, readJsonObjectWithLimit, RequestValidationError } from '@/lib/security/request-validation';

export const runtime = 'nodejs';
export const maxDuration = 390;

export async function POST(request: Request) {
  const requestId = randomUUID();
  try {
    if (request.signal.aborted) return failure(499, requestId);
    // An API credential must be supplied even when the browser has a session.
    // In OIDC mode the shared resolver authenticates it and rechecks membership.
    if (!request.headers.has('authorization')) return failure(401, requestId);
    const security = await resolveRagSecurityContext(request, { capability: 'query', requestIdFactory: () => requestId });
    if (security.accessMode !== 'oidc'
      || process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() !== 'active') {
      return failure(503, requestId);
    }
    const { question, stream } = parseChatCompletionRequest(await readJsonObjectWithLimit(request, REQUEST_LIMITS.askJsonBytes));
    if (request.signal.aborted) return failure(499, requestId);

    // Re-enter the canonical Ask boundary so revocation and scope are checked
    // again immediately before execution. Never forward cookies or tuning input.
    const liveStreaming = stream && isOpenAiCompatLiveStreamingEnabled();
    const { POST: ask } = await import('@/app/api/ask/route');
    const nativeRequest = new NextRequest(new URL('/api/ask', request.url), {
      method: 'POST', signal: request.signal,
      headers: {
        authorization: request.headers.get('authorization')!,
        'content-type': 'application/json',
        accept: liveStreaming ? 'text/event-stream' : 'application/json',
        'x-request-id': requestId,
        'x-rag-workspace-id': security.tenantId, 'x-rag-corpus-id': security.corpusId,
      },
      body: JSON.stringify({ question, corpusId: security.corpusId, executionMode: 'sync', storageBackend: 'milvus', similarityThreshold: 0 }),
    });
    const native = await ask(nativeRequest);
    if (request.signal.aborted) return failure(499, requestId);
    if (!native.ok) return failure(native.status, requestId, native.headers.get('retry-after'));
    if (liveStreaming && native.body && native.headers.get('content-type')?.includes('text/event-stream')) {
      const liveBody = createLiveChatCompletionStream(requestId, native.body, {
        signal: request.signal,
        onBeforeFinish: async () => {
          try {
            const delivery = await resolveRagSecurityContext(request, { capability: 'query', requestIdFactory: () => requestId });
            return delivery.accessMode === 'oidc'
              && process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() === 'active'
              && delivery.tenantId === security.tenantId
              && delivery.corpusId === security.corpusId
              && delivery.actorId === security.actorId;
          } catch {
            return false;
          }
        },
      });
      return new Response(liveBody, {
        headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-request-id': requestId },
      });
    }
    const result: unknown = await native.json();
    if (!result || typeof result !== 'object' || !('success' in result) || result.success !== true
      || !('answer' in result) || typeof result.answer !== 'string' || !result.answer.trim()) {
      return failure(502, requestId);
    }
    if(stream){
      // No event is committed until Ask has produced its final answer and the
      // same credential is still authorized. Provider drafts stay inside Ask.
      const delivery=await resolveRagSecurityContext(request,{capability:'query',requestIdFactory:()=>requestId});
      if(request.signal.aborted)return failure(499,requestId);
      if(delivery.accessMode!=='oidc'||process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase()!=='active')return failure(503,requestId);
      if(delivery.tenantId!==security.tenantId||delivery.corpusId!==security.corpusId||delivery.actorId!==security.actorId)return failure(404,requestId);
      return new Response(createFinalChatCompletionStream(requestId,result.answer,{signal:request.signal}),{
        headers:{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store','x-accel-buffering':'no','x-request-id':requestId},
      });
    }
    return Response.json(createChatCompletion(requestId, result.answer), {
      headers: { 'cache-control': 'no-store', 'x-request-id': requestId },
    });
  } catch (error) {
    if (request.signal.aborted) return failure(499, requestId);
    if (error instanceof ChatCompletionInputError) {
      return failure(error.status, requestId, null, { message: error.message, param: error.param, code: error.code });
    }
    if (error instanceof RagSecurityError || error instanceof RequestValidationError) {
      return failure(error.status, requestId);
    }
    return failure(502, requestId);
  }
}

const ERRORS: Record<number, { message: string; type: string; code: string }> = {
  400: { message: 'Invalid request.', type: 'invalid_request_error', code: 'invalid_request' },
  401: { message: 'A valid scoped API credential is required.', type: 'authentication_error', code: 'invalid_api_key' },
  403: { message: 'This operation is not permitted.', type: 'permission_error', code: 'permission_denied' },
  404: { message: 'The requested resource is unavailable.', type: 'invalid_request_error', code: 'resource_not_found' },
  409: { message: 'The knowledge base changed. Retry the request.', type: 'invalid_request_error', code: 'resource_changed' },
  413: { message: 'The request body is too large.', type: 'invalid_request_error', code: 'request_too_large' },
  422: { message: 'The request parameters are unsupported.', type: 'invalid_request_error', code: 'invalid_parameter' },
  429: { message: 'Too many requests. Retry later.', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
  499: { message: 'The request was cancelled.', type: 'invalid_request_error', code: 'request_cancelled' },
  502: { message: 'The answer service returned an invalid response.', type: 'server_error', code: 'invalid_upstream_response' },
  503: { message: 'The answer service is unavailable.', type: 'server_error', code: 'service_unavailable' },
  504: { message: 'The answer service timed out.', type: 'server_error', code: 'request_timeout' },
};

function failure(
  status: number, requestId: string, retryAfter: string | null = null,
  detail?: { message: string; param: string | null; code: string },
) {
  // Native errors can contain provider configuration and source details. Return
  // only stable public errors, including for unexpected status codes.
  const safeStatus = Object.hasOwn(ERRORS, status) ? status : 502;
  const headers = new Headers({ 'cache-control': 'no-store', 'x-request-id': requestId });
  if ([429, 503].includes(safeStatus) && retryAfter && /^\d{1,4}$/.test(retryAfter)
    && Number(retryAfter) >= 1 && Number(retryAfter) <= 3600) headers.set('retry-after', retryAfter);
  return Response.json({ error: { ...ERRORS[safeStatus], param: null, ...detail } }, { status: safeStatus, headers });
}
