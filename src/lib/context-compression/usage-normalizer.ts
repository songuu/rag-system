import type { KvCachePricingProfile, NormalizedProviderUsage } from './types';

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Extracts normalized token usage, KV-cache hit tokens, reasoning tokens, and
 * OpenAI Responses API server-side compaction markers from any vendor payload:
 * - LangChain `AIMessage` (`usage_metadata` + `response_metadata`)
 * - OpenAI Chat Completions (`usage.prompt_tokens_details.cached_tokens`)
 * - OpenAI Responses API (`usage.input_tokens_details.cached_tokens` + `output[].type === 'compaction'`)
 * - DeepSeek (`usage.prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`)
 * - Anthropic (`usage.cache_read_input_tokens` / `cache_creation_input_tokens`)
 * - Ollama (`prompt_eval_count` / `eval_count`)
 * - LangChain `withStructuredOutput(..., { includeRaw: true })` (`{ raw, parsed }`)
 */
export function normalizeProviderUsage(payload: unknown): NormalizedProviderUsage {
  const root = asRecord(payload);
  // Unwrap `{ raw, parsed }` returned by LangChain `withStructuredOutput(..., { includeRaw: true })`.
  const target = root.raw && typeof root.raw === 'object' ? asRecord(root.raw) : root;

  const usageMetadata = asRecord(target.usage_metadata);
  const responseMetadata = asRecord(target.response_metadata);
  const directUsage = asRecord(target.usage);
  const metaUsage = asRecord(responseMetadata.usage ?? responseMetadata.tokenUsage);

  // Merge raw vendor usage candidates (prefer explicit direct usage over nested metadata).
  const rawUsage = Object.keys(directUsage).length > 0 ? directUsage : metaUsage;

  const providerResponseId =
    typeof target.id === 'string' && target.id.startsWith('resp_')
      ? target.id
      : typeof responseMetadata.id === 'string' && responseMetadata.id.startsWith('resp_')
      ? responseMetadata.id
      : typeof target.response_id === 'string'
      ? target.response_id
      : undefined;

  // Detect OpenAI Responses API server-side compaction item(s) in `output` or `response_metadata.output`.
  const outputItems = Array.isArray(target.output)
    ? target.output
    : Array.isArray(responseMetadata.output)
    ? responseMetadata.output
    : [];
  const compactionItem = outputItems.find(item => {
    const rec = asRecord(item);
    return rec.type === 'compaction' || rec.type === 'context_compaction';
  });
  const serverCompactionDetected =
    compactionItem !== undefined
    || target.server_compaction_performed === true
    || responseMetadata.server_compaction_performed === true;

  // 1. Input tokens
  const lcInput = asTokenCount(usageMetadata.input_tokens);
  const oaiPrompt = asTokenCount(rawUsage.prompt_tokens);
  const respInput = asTokenCount(rawUsage.input_tokens);
  const ollamaPrompt = asTokenCount(target.prompt_eval_count ?? responseMetadata.prompt_eval_count);

  const deepseekHit = asTokenCount(rawUsage.prompt_cache_hit_tokens);
  const deepseekMiss = asTokenCount(rawUsage.prompt_cache_miss_tokens);
  const anthropicCacheRead = asTokenCount(rawUsage.cache_read_input_tokens);
  const anthropicCacheCreate = asTokenCount(rawUsage.cache_creation_input_tokens);

  // Anthropic's `usage.input_tokens` excludes cache_read and cache_creation; sum them for true prompt size.
  const isAnthropicShape =
    anthropicCacheRead !== undefined || anthropicCacheCreate !== undefined;
  const inputTokens = isAnthropicShape && respInput !== undefined
    ? respInput + (anthropicCacheRead ?? 0) + (anthropicCacheCreate ?? 0)
    : lcInput
      ?? oaiPrompt
      ?? respInput
      ?? ollamaPrompt
      ?? (deepseekHit !== undefined && deepseekMiss !== undefined
        ? deepseekHit + deepseekMiss
        : undefined);

  // 2. Output tokens
  const lcOutput = asTokenCount(usageMetadata.output_tokens);
  const oaiCompletion = asTokenCount(rawUsage.completion_tokens);
  const respOutput = asTokenCount(rawUsage.output_tokens);
  const ollamaEval = asTokenCount(target.eval_count ?? responseMetadata.eval_count);
  const outputTokens = lcOutput ?? oaiCompletion ?? respOutput ?? ollamaEval;

  // 3. Cached input tokens (check every vendor field)
  const lcInputDetails = asRecord(usageMetadata.input_token_details);
  const oaiPromptDetails = asRecord(rawUsage.prompt_tokens_details);
  const respInputDetails = asRecord(rawUsage.input_tokens_details);

  const cachedInputTokens =
    asTokenCount(lcInputDetails.cache_read)
    ?? deepseekHit
    ?? asTokenCount(oaiPromptDetails.cached_tokens)
    ?? asTokenCount(respInputDetails.cached_tokens)
    ?? anthropicCacheRead;

  // 4. Cache creation tokens (Anthropic / LangChain)
  const cacheCreationTokens =
    asTokenCount(lcInputDetails.cache_creation) ?? anthropicCacheCreate;

  // 5. Reasoning tokens
  const lcOutputDetails = asRecord(usageMetadata.output_token_details);
  const oaiCompletionDetails = asRecord(rawUsage.completion_tokens_details);
  const respOutputDetails = asRecord(rawUsage.output_tokens_details);
  const reasoningTokens =
    asTokenCount(lcOutputDetails.reasoning)
    ?? asTokenCount(oaiCompletionDetails.reasoning_tokens)
    ?? asTokenCount(respOutputDetails.reasoning_tokens);

  // 6. Total tokens
  const totalTokens =
    asTokenCount(usageMetadata.total_tokens)
    ?? asTokenCount(rawUsage.total_tokens)
    ?? (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined);

  // 7. Vendor format classification
  let rawVendorFormat: NormalizedProviderUsage['rawVendorFormat'] = 'unknown';
  if (deepseekHit !== undefined || deepseekMiss !== undefined) {
    rawVendorFormat = 'deepseek';
  } else if (isAnthropicShape) {
    rawVendorFormat = 'anthropic';
  } else if (respInputDetails.cached_tokens !== undefined || providerResponseId !== undefined) {
    rawVendorFormat = 'openai_responses';
  } else if (oaiPrompt !== undefined || oaiCompletion !== undefined) {
    rawVendorFormat = 'openai_chat';
  } else if (lcInput !== undefined || lcOutput !== undefined) {
    rawVendorFormat = 'langchain_usage_metadata';
  } else if (ollamaPrompt !== undefined || ollamaEval !== undefined) {
    rawVendorFormat = 'ollama';
  }

  const hasInput = inputTokens !== undefined;
  const hasOutput = outputTokens !== undefined;
  const measurement: NormalizedProviderUsage['measurement'] =
    hasInput && hasOutput ? 'provider' : hasInput || hasOutput ? 'partial' : 'unavailable';

  return {
    measurement,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(providerResponseId ? { providerResponseId } : {}),
    ...(serverCompactionDetected ? { serverCompactionDetected: true } : {}),
    ...(compactionItem !== undefined ? { serverCompactionOpaqueItem: compactionItem } : {}),
    rawVendorFormat,
  };
}

/**
 * Computes exact cost in micro-USD using ceiling integer arithmetic,
 * separating cached input tokens from uncached input tokens.
 */
export function computeCacheAwareCostMicroUsd(
  usage: Pick<
    NormalizedProviderUsage,
    'inputTokens' | 'cachedInputTokens' | 'cacheCreationTokens' | 'outputTokens'
  >,
  pricing: KvCachePricingProfile
): number {
  const totalInput = Math.max(0, usage.inputTokens ?? 0);
  const cached = Math.min(totalInput, Math.max(0, usage.cachedInputTokens ?? 0));
  const cacheCreate = Math.min(
    Math.max(0, totalInput - cached),
    Math.max(0, usage.cacheCreationTokens ?? 0)
  );
  const uncached = Math.max(0, totalInput - cached - cacheCreate);
  const output = Math.max(0, usage.outputTokens ?? 0);

  const ceilPerMillion = (tokens: number, rateMicroUsdPer1M: number): number => {
    if (tokens <= 0 || rateMicroUsdPer1M <= 0) return 0;
    return Math.ceil((tokens * rateMicroUsdPer1M) / 1_000_000);
  };

  return (
    ceilPerMillion(uncached, pricing.inputPriceMicroUsdPer1M)
    + ceilPerMillion(cached, pricing.cachedInputPriceMicroUsdPer1M)
    + ceilPerMillion(cacheCreate, pricing.cacheCreationPriceMicroUsdPer1M ?? pricing.inputPriceMicroUsdPer1M)
    + ceilPerMillion(output, pricing.outputPriceMicroUsdPer1M)
  );
}

/**
 * Computes prefix KV-cache hit ratio in [0, 1].
 */
export function computeCacheHitRatio(
  inputTokens: number | undefined,
  cachedInputTokens: number | undefined
): number {
  if (!inputTokens || inputTokens <= 0) return 0;
  const cached = Math.min(inputTokens, Math.max(0, cachedInputTokens ?? 0));
  return cached / inputTokens;
}
