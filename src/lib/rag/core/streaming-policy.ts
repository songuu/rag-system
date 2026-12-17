/**
 * Server-owned live token streaming policy.
 *
 * By default (`false`), both `/api/ask` (Unified Publication) and
 * `/api/v1/chat/completions` preserve strict post-generation verification
 * before releasing text frames to clients.
 *
 * When operators explicitly enable `RAG_LIVE_TOKEN_STREAMING=true`,
 * incremental LLM tokens stream immediately as SSE `answer_delta` frames to
 * minimize TTFT while keeping post-stream citation validation and atomic
 * client draft retraction (`validation.shouldRetractDraft`) active.
 */

export function isLiveTokenStreamingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.RAG_LIVE_TOKEN_STREAMING?.trim().toLowerCase() === 'true';
}

export function isOpenAiCompatLiveStreamingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.RAG_OPENAI_COMPAT_LIVE_STREAMING?.trim().toLowerCase() === 'true';
}

export function isPublicationBoundedAgentEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.RAG_AGENTIC_RETRIEVAL_MODE?.trim().toLowerCase() === 'bounded';
}
