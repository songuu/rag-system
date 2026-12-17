import {
  ContextCompressionError,
  type CanonicalMessage,
  type CanonicalToolCall,
  type CanonicalToolDefinition,
  type CompressionModelTransport,
  type ModelContextProfile,
  type NormalizedProviderUsage,
  type TransportCompletionRequest,
  type TransportCompletionResponse,
} from './types';
import { normalizeProviderUsage } from './usage-normalizer';
import { serializeRequestForPrefixComparison } from './prefix-layout';
import { HISTORY_SEARCH_TOOL_NAME } from './history-search-tool';

type FetchLike = typeof globalThis.fetch;

/**
 * Classifies HTTP status / vendor error payloads into structured ContextCompressionError
 * so the compaction engine can distinguish:
 * - CONTEXT_LENGTH_EXCEEDED -> trigger rolling shrink
 * - PROVIDER_BILLING_OR_QUOTA (402 / quota exhausted) -> trigger model failover
 * - PROVIDER_TRANSIENT_FAILURE (429 / 5xx / network) -> retry with backoff, then degrade
 */
export function classifyProviderHttpError(
  status: number,
  bodyText: string
): ContextCompressionError {
  const lower = bodyText.toLowerCase();
  if (
    status === 400
    && (lower.includes('context_length_exceeded')
      || lower.includes('maximum context length')
      || lower.includes('context exceeded')
      || lower.includes('prompt is too long')
      || lower.includes('token limit'))
  ) {
    return new ContextCompressionError(
      'CONTEXT_LENGTH_EXCEEDED',
      `Provider reported context window exceeded (HTTP ${status}).`,
      { status: 400, retryable: false }
    );
  }
  if (
    status === 402
    || lower.includes('insufficient_quota')
    || lower.includes('insufficient balance')
    || lower.includes('billing')
  ) {
    return new ContextCompressionError(
      'PROVIDER_BILLING_OR_QUOTA',
      `Provider billing or quota error (HTTP ${status}).`,
      { status: 402, retryable: false }
    );
  }
  if (status === 429 || status >= 500 || status === 408) {
    return new ContextCompressionError(
      'PROVIDER_TRANSIENT_FAILURE',
      `Provider transient failure (HTTP ${status}).`,
      { status, retryable: true }
    );
  }
  return new ContextCompressionError(
    'PROVIDER_TRANSIENT_FAILURE',
    `Provider request failed (HTTP ${status}).`,
    { status, retryable: false }
  );
}

/**
 * Direct HTTP OpenAI-compatible transport supporting:
 * - Chat Completions (`/chat/completions`) including DeepSeek raw `prompt_cache_hit_tokens`
 * - OpenAI Responses API (`/responses`) including `previous_response_id` & server-side `compaction` items
 */
export function createOpenAiCompatTransport(options: {
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
  headers?: Record<string, string>;
}): CompressionModelTransport {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const cleanBase = options.baseUrl.replace(/\/+$/, '');

  return {
    async complete(request: TransportCompletionRequest): Promise<TransportCompletionResponse> {
      request.signal?.throwIfAborted();
      const started = performance.now();
      const useResponses = request.profile.dialect === 'openai_responses';
      const endpoint = useResponses
        ? `${cleanBase}/responses`
        : `${cleanBase}/chat/completions`;

      const body = useResponses
        ? buildResponsesApiPayload(request)
        : buildChatCompletionsPayload(request);

      let response: Response;
      try {
        response = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
            ...(options.headers ?? {}),
          },
          body: JSON.stringify(body),
          signal: request.signal,
        });
      } catch (error) {
        if (request.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw new ContextCompressionError('ABORTED', 'Provider request aborted.', {
            status: 499,
            retryable: false,
            cause: error,
          });
        }
        throw new ContextCompressionError(
          'PROVIDER_TRANSIENT_FAILURE',
          'Network error communicating with provider.',
          { status: 503, retryable: true, cause: error }
        );
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw classifyProviderHttpError(response.status, text);
      }

      const json = (await response.json()) as Record<string, unknown>;
      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      const usage = normalizeProviderUsage(json);

      if (useResponses) {
        const { text, toolCalls, stopReason } = parseResponsesApiOutput(json);
        return {
          text,
          toolCalls,
          stopReason,
          usage,
          provider: request.profile.provider,
          modelName: request.profile.modelName,
          latencyMs,
        };
      }

      const { text, toolCalls, stopReason } = parseChatCompletionsOutput(json);
      return {
        text,
        toolCalls,
        stopReason,
        usage,
        provider: request.profile.provider,
        modelName: request.profile.modelName,
        latencyMs,
      };
    },
  };
}

/**
 * Direct HTTP Ollama `/api/chat` transport supporting native tools, tool messages,
 * `num_ctx`, and `prompt_eval_count` / `eval_count` usage capture.
 */
export function createOllamaChatTransport(options: {
  baseUrl: string;
  fetchImpl?: FetchLike;
}): CompressionModelTransport {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const cleanBase = options.baseUrl.replace(/\/+$/, '');

  return {
    async complete(request: TransportCompletionRequest): Promise<TransportCompletionResponse> {
      request.signal?.throwIfAborted();
      const started = performance.now();

      const ollamaMessages = request.messages.map(msg => ({
        role: msg.role,
        content: msg.content,
        ...(msg.toolCalls && msg.toolCalls.length > 0
          ? {
              tool_calls: msg.toolCalls.map(tc => ({
                id: tc.id,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments: safeJsonParse(tc.argumentsJson),
                },
              })),
            }
          : {}),
        ...(msg.toolCallId ? { tool_call_id: msg.toolCallId } : {}),
        ...(msg.toolName ? { tool_name: msg.toolName } : {}),
      }));

      const payload: Record<string, unknown> = {
        model: request.profile.modelName,
        messages: ollamaMessages,
        stream: false,
        options: {
          num_ctx: request.profile.contextWindowTokens,
          num_predict: request.maxOutputTokens,
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        },
        ...(request.tools.length > 0
          ? {
              tools: request.tools.map(t => ({
                type: 'function',
                function: {
                  name: t.name,
                  description: t.description,
                  parameters: t.parameters,
                },
              })),
            }
          : {}),
      };

      let response: Response;
      try {
        response = await fetchFn(`${cleanBase}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: request.signal,
        });
      } catch (error) {
        if (request.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw new ContextCompressionError('ABORTED', 'Ollama request aborted.', {
            status: 499,
            retryable: false,
            cause: error,
          });
        }
        throw new ContextCompressionError(
          'PROVIDER_TRANSIENT_FAILURE',
          'Network error communicating with Ollama.',
          { status: 503, retryable: true, cause: error }
        );
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw classifyProviderHttpError(response.status, text);
      }

      const json = (await response.json()) as Record<string, unknown>;
      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      const usage = normalizeProviderUsage(json);
      const message = (json.message ?? {}) as Record<string, unknown>;
      const text = typeof message.content === 'string' ? message.content : '';
      const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const toolCalls: CanonicalToolCall[] = rawCalls.map((call, idx) => {
        const rec = call as Record<string, unknown>;
        const fn = (rec.function ?? {}) as Record<string, unknown>;
        return {
          id: typeof rec.id === 'string' && rec.id ? rec.id : `ollama-tc-${Date.now()}-${idx}`,
          name: String(fn.name ?? ''),
          argumentsJson:
            typeof fn.arguments === 'string'
              ? fn.arguments
              : JSON.stringify(fn.arguments ?? {}),
        };
      });

      const doneReason = String(json.done_reason ?? 'stop');
      const stopReason: TransportCompletionResponse['stopReason'] =
        toolCalls.length > 0
          ? 'tool_calls'
          : doneReason === 'length'
          ? 'length'
          : 'stop';

      return {
        text,
        toolCalls,
        stopReason,
        usage,
        provider: request.profile.provider,
        modelName: request.profile.modelName,
        latencyMs,
      };
    },
  };
}

/**
 * Failover wrapper: routes calls to `primary`, and on billing/quota errors (402)
 * or exhausted primary failures automatically delegates to `fallback` with `fallbackProfile`.
 * If the request exceeds `fallbackProfile`'s window, throws `CONTEXT_LENGTH_EXCEEDED`
 * tagged with failover context so the CompactionEngine invokes `rolling_chunk`!
 */
export function createFailoverTransport(input: {
  primary: CompressionModelTransport;
  fallback: CompressionModelTransport;
  fallbackProfile: ModelContextProfile;
  shouldFailover?: (error: unknown) => boolean;
}): CompressionModelTransport {
  const shouldFailover =
    input.shouldFailover
    ?? (error =>
      error instanceof ContextCompressionError
      && (error.code === 'PROVIDER_BILLING_OR_QUOTA'
        || error.code === 'PROVIDER_TRANSIENT_FAILURE'));

  return {
    async complete(request: TransportCompletionRequest): Promise<TransportCompletionResponse> {
      try {
        return await input.primary.complete(request);
      } catch (error) {
        if (!shouldFailover(error)) throw error;
        const fallbackResp = await input.fallback.complete({
          ...request,
          profile: input.fallbackProfile,
          maxOutputTokens: Math.min(request.maxOutputTokens, input.fallbackProfile.maxOutputTokens),
        });
        return {
          ...fallbackResp,
          servedByProfile: input.fallbackProfile,
          failoverFromProfileId: request.profile.id,
        };
      }
    },
  };
}

// ==================== Real Compressed Radix-Tree KV-Cache Simulator ====================

interface RadixNode {
  edge: string[];
  children: Map<string, RadixNode>;
  expiresAt: number | null;
  lastAccess: number;
}

export interface SimulatorFaultScript {
  /** Inject error on specific 1-based call numbers. */
  failOnCall?: Map<number, ContextCompressionError>;
  /** Emit OpenAI Responses server-side compaction marker on specific call numbers. */
  serverCompactionOnCall?: Set<number>;
  /** Trigger `search_conversation_history` tool call when user prompt matches regex. */
  historyRecallPattern?: RegExp;
  /** Simulated vendor tokenizer inflation factor (for testing EMA calibration). */
  vendorTokenMultiplier?: number;
}

export interface RecordedSimulatorCall {
  callNumber: number;
  operation: string;
  profileId: string;
  dialect: string;
  toolNames: string[];
  messageCount: number;
  prefixUnitsTotal: number;
  prefixUnitsCached: number;
  cacheHitRatio: number;
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  latencyMs: number;
  serverCompactionTriggered: boolean;
}

/**
 * Deterministic LLM + Compressed Radix-Tree KV-Cache simulator (analogous to SGLang RadixAttention).
 *
 * Implements an exact token-prefix radix tree per model:
 * - Tool definitions sit at token index 0 (just like real OpenAI/DeepSeek/Anthropic servers).
 * - Matching stops at the VERY FIRST mismatched unit (proving sliding window & tool drift destroy cache).
 * - Path compression stores non-branching token runs in a single node (orders-of-magnitude lower memory).
 * - Respects `profile.kvCache.ttlSeconds` against a controllable clock `now()` and bounds total nodes/history.
 * - Enforces hard `contextWindowTokens` rejection (`CONTEXT_LENGTH_EXCEEDED`) when input > limit.
 */
export class KvCachePrefixTrieSimulator implements CompressionModelTransport {
  private readonly roots = new Map<string, RadixNode>();
  private readonly now: () => number;
  private readonly script: SimulatorFaultScript;
  private readonly maxNodesPerModel: number;
  private readonly maxRecordedCalls: number;
  private readonly nodeCounts = new Map<string, number>();
  private callCounter = 0;
  readonly recordedCalls: RecordedSimulatorCall[] = [];

  constructor(
    options: {
      now?: () => number;
      script?: SimulatorFaultScript;
      maxNodesPerModel?: number;
      maxRecordedCalls?: number;
    } = {}
  ) {
    this.now = options.now ?? (() => Date.now());
    this.script = options.script ?? {};
    this.maxNodesPerModel = Math.max(500, options.maxNodesPerModel ?? 25_000);
    this.maxRecordedCalls = Math.max(50, options.maxRecordedCalls ?? 2_000);
  }

  resetCache(): void {
    this.roots.clear();
    this.nodeCounts.clear();
  }

  async complete(request: TransportCompletionRequest): Promise<TransportCompletionResponse> {
    request.signal?.throwIfAborted();
    this.callCounter += 1;
    const callNumber = this.callCounter;

    const injectedError = this.script.failOnCall?.get(callNumber);
    if (injectedError) {
      throw injectedError;
    }

    const currentNow = this.now();
    const units = serializeRequestForPrefixComparison(request.tools, request.messages);
    const multiplier = this.script.vendorTokenMultiplier ?? 1.0;
    const promptTokens = Math.max(1, Math.ceil(units.length * multiplier));

    // Hard provider context window enforcement (matches Section I of article!).
    if (promptTokens > request.profile.contextWindowTokens) {
      throw new ContextCompressionError(
        'CONTEXT_LENGTH_EXCEEDED',
        `Simulated provider rejected request: promptTokens (${promptTokens}) > contextWindowTokens (${request.profile.contextWindowTokens}).`,
        { status: 400, retryable: false }
      );
    }

    // Compressed Radix-Tree exact prefix match + write with TTL & bounded memory.
    const cacheKey = `${request.profile.provider}:${request.profile.modelName}`;
    let root = this.roots.get(cacheKey);
    if (!root) {
      root = { edge: [], children: new Map(), expiresAt: null, lastAccess: callNumber };
      this.roots.set(cacheKey, root);
      this.nodeCounts.set(cacheKey, 1);
    }

    const ttlMs =
      request.profile.kvCache.ttlSeconds === null
        ? null
        : request.profile.kvCache.ttlSeconds * 1000;
    const nextExpiry = ttlMs === null ? null : currentNow + ttlMs;

    let node = root;
    let pos = 0;
    let matchedUnits = 0;
    let matching = request.profile.kvCache.supportsPrefixCache;
    let createdNodes = 0;

    while (pos < units.length) {
      const firstToken = units[pos];
      const child = node.children.get(firstToken);
      if (!child) {
        const leaf: RadixNode = {
          edge: units.slice(pos),
          children: new Map(),
          expiresAt: nextExpiry,
          lastAccess: callNumber,
        };
        node.children.set(firstToken, leaf);
        createdNodes += 1;
        break;
      }

      const maxCheck = Math.min(child.edge.length, units.length - pos);
      let lcp = 0;
      while (lcp < maxCheck && child.edge[lcp] === units[pos + lcp]) {
        lcp += 1;
      }

      const unexpired = child.expiresAt === null || child.expiresAt > currentNow;
      if (matching && unexpired) {
        matchedUnits += lcp;
      } else {
        matching = false;
      }

      if (lcp === child.edge.length) {
        child.expiresAt = nextExpiry;
        child.lastAccess = callNumber;
        node = child;
        pos += lcp;
        continue;
      }

      // Split edge at mismatch point `lcp` (classic RadixAttention node split).
      const mid: RadixNode = {
        edge: child.edge.slice(0, lcp),
        children: new Map(),
        expiresAt: nextExpiry,
        lastAccess: callNumber,
      };
      child.edge = child.edge.slice(lcp);
      mid.children.set(child.edge[0], child);
      node.children.set(mid.edge[0], mid);
      createdNodes += 1;
      pos += lcp;

      if (pos < units.length) {
        const leaf: RadixNode = {
          edge: units.slice(pos),
          children: new Map(),
          expiresAt: nextExpiry,
          lastAccess: callNumber,
        };
        mid.children.set(leaf.edge[0], leaf);
        createdNodes += 1;
      }
      break;
    }

    const totalNodes = (this.nodeCounts.get(cacheKey) ?? 1) + createdNodes;
    if (totalNodes > this.maxNodesPerModel) {
      this.evictStaleBranches(cacheKey, root, currentNow);
    } else {
      this.nodeCounts.set(cacheKey, totalNodes);
    }

    const cachedTokens = Math.min(promptTokens, Math.floor(matchedUnits * multiplier));
    const uncachedTokens = Math.max(0, promptTokens - cachedTokens);
    // Simulated TTFT/prefill latency: uncached tokens cost ~0.18ms/tok vs cached ~0.01ms/tok.
    const latencyMs = Math.max(8, Math.round(uncachedTokens * 0.18 + cachedTokens * 0.01 + 15));

    const lastMessage = request.messages[request.messages.length - 1];
    const hasHistoryTool = request.tools.some(t => t.name === HISTORY_SEARCH_TOOL_NAME);

    let text = '';
    let toolCalls: CanonicalToolCall[] = [];
    let stopReason: TransportCompletionResponse['stopReason'] = 'stop';

    if (request.operation.startsWith('context_compaction')) {
      text = synthesizeDeterministicSummary(request.messages);
    } else if (
      hasHistoryTool
      && lastMessage?.role === 'user'
      && this.shouldInvokeHistorySearch(lastMessage.content, request.messages)
    ) {
      const recallQuery = extractRecallQuery(lastMessage.content);
      toolCalls = [
        {
          id: `sim-tc-${callNumber}`,
          name: HISTORY_SEARCH_TOOL_NAME,
          argumentsJson: JSON.stringify({ query: recallQuery, limit: 3 }),
        },
      ];
      stopReason = 'tool_calls';
    } else if (lastMessage?.role === 'tool') {
      text = synthesizeAnswerFromToolRecall(request.messages);
    } else {
      text = synthesizeDeterministicReply(request.messages);
    }

    const outputTokens = Math.max(12, Math.ceil(serializeRequestForPrefixComparison([], [{ role: 'assistant', content: text, toolCalls }]).length * multiplier));
    const reasoningTokens =
      request.profile.dialect === 'deepseek_chat' || request.profile.dialect === 'openai_responses'
        ? Math.max(4, Math.round(outputTokens * 0.22))
        : 0;
    const serverCompactionTriggered =
      request.profile.supportsServerCompaction
      && (this.script.serverCompactionOnCall?.has(callNumber) ?? false);

    const usage: NormalizedProviderUsage = {
      measurement: 'provider',
      inputTokens: promptTokens,
      outputTokens,
      totalTokens: promptTokens + outputTokens,
      cachedInputTokens: cachedTokens,
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      ...(request.profile.dialect === 'openai_responses'
        ? { providerResponseId: `resp_sim_${callNumber}` }
        : {}),
      ...(serverCompactionTriggered
        ? {
            serverCompactionDetected: true,
            serverCompactionOpaqueItem: {
              type: 'compaction',
              encrypted_content: `enc_opaque_blob_call_${callNumber}`,
            },
          }
        : {}),
      rawVendorFormat:
        request.profile.dialect === 'deepseek_chat'
          ? 'deepseek'
          : request.profile.dialect === 'openai_responses'
          ? 'openai_responses'
          : request.profile.dialect === 'anthropic_compat'
          ? 'anthropic'
          : request.profile.dialect === 'ollama_chat'
          ? 'ollama'
          : 'openai_chat',
    };

    if (this.recordedCalls.length >= this.maxRecordedCalls) {
      this.recordedCalls.shift();
    }
    this.recordedCalls.push({
      callNumber,
      operation: request.operation,
      profileId: request.profile.id,
      dialect: request.profile.dialect,
      toolNames: request.tools.map(t => t.name),
      messageCount: request.messages.length,
      prefixUnitsTotal: units.length,
      prefixUnitsCached: matchedUnits,
      cacheHitRatio: units.length > 0 ? matchedUnits / units.length : 0,
      promptTokens,
      cachedTokens,
      outputTokens,
      latencyMs,
      serverCompactionTriggered,
    });

    return {
      text,
      toolCalls,
      stopReason,
      usage,
      provider: request.profile.provider,
      modelName: request.profile.modelName,
      latencyMs,
    };
  }

  private evictStaleBranches(cacheKey: string, root: RadixNode, currentNow: number): void {
    // First evict expired top-level branches; if still over cap, evict least-recently-accessed subtrees.
    const pruneNode = (parent: RadixNode): number => {
      let kept = 1;
      for (const [key, child] of parent.children.entries()) {
        if (child.expiresAt !== null && child.expiresAt <= currentNow) {
          parent.children.delete(key);
        } else {
          kept += pruneNode(child);
        }
      }
      return kept;
    };

    let remaining = pruneNode(root);
    if (remaining > this.maxNodesPerModel) {
      const entries = [...root.children.entries()].sort(
        (a, b) => a[1].lastAccess - b[1].lastAccess
      );
      const dropCount = Math.max(1, Math.ceil(entries.length * 0.4));
      for (let i = 0; i < dropCount; i += 1) {
        root.children.delete(entries[i][0]);
      }
      remaining = pruneNode(root);
    }
    this.nodeCounts.set(cacheKey, remaining);
  }

  private shouldInvokeHistorySearch(
    userContent: string,
    messages: readonly CanonicalMessage[]
  ): boolean {
    if (this.script.historyRecallPattern) {
      return this.script.historyRecallPattern.test(userContent);
    }
    const hasPriorSummary = messages.some(
      m =>
        m.role === 'system'
        && (m.meta?.isEpochSummary === true
          || m.content.includes('<conversation_memory authority="non-citable" epoch="'))
    );
    return (
      hasPriorSummary
      && /(?:之前|最早|前面|回忆|查一下历史|原话|recall|earlier|history)/i.test(
        userContent
      )
    );
  }
}

function buildChatCompletionsPayload(request: TransportCompletionRequest): Record<string, unknown> {
  return {
    model: request.profile.modelName,
    messages: request.messages.map(msg => ({
      role: msg.role,
      content: msg.content,
      ...(msg.toolCalls && msg.toolCalls.length > 0
        ? {
            tool_calls: msg.toolCalls.map(tc => ({
              id: tc.id,
              type: 'function',
              function: {
                name: tc.name,
                arguments: tc.argumentsJson,
              },
            })),
          }
        : {}),
      ...(msg.toolCallId ? { tool_call_id: msg.toolCallId } : {}),
      ...(msg.name ? { name: msg.name } : {}),
    })),
    max_tokens: request.maxOutputTokens,
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((t: CanonicalToolDefinition) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          })),
        }
      : {}),
  };
}

function buildResponsesApiPayload(request: TransportCompletionRequest): Record<string, unknown> {
  return {
    model: request.profile.modelName,
    ...(request.previousResponseId ? { previous_response_id: request.previousResponseId } : {}),
    input: request.messages.map(msg => {
      if (msg.role === 'tool') {
        return {
          type: 'function_call_output',
          call_id: msg.toolCallId ?? '',
          output: msg.content,
        };
      }
      return {
        role: msg.role,
        content: msg.content,
      };
    }),
    max_output_tokens: request.maxOutputTokens,
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map(t => ({
            type: 'function',
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        }
      : {}),
  };
}

function parseChatCompletionsOutput(json: Record<string, unknown>): {
  text: string;
  toolCalls: CanonicalToolCall[];
  stopReason: TransportCompletionResponse['stopReason'];
} {
  const choices = Array.isArray(json.choices) ? json.choices : [];
  const first = (choices[0] ?? {}) as Record<string, unknown>;
  const message = (first.message ?? {}) as Record<string, unknown>;
  const text = typeof message.content === 'string' ? message.content : '';
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const toolCalls: CanonicalToolCall[] = rawCalls.map((call, idx) => {
    const rec = call as Record<string, unknown>;
    const fn = (rec.function ?? {}) as Record<string, unknown>;
    return {
      id: typeof rec.id === 'string' && rec.id ? rec.id : `tc-${idx}`,
      name: String(fn.name ?? ''),
      argumentsJson:
        typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    };
  });

  const reason = String(first.finish_reason ?? 'stop');
  const stopReason: TransportCompletionResponse['stopReason'] =
    reason === 'tool_calls' || toolCalls.length > 0
      ? 'tool_calls'
      : reason === 'length'
      ? 'length'
      : reason === 'content_filter'
      ? 'content_filter'
      : 'stop';

  return { text, toolCalls, stopReason };
}

function parseResponsesApiOutput(json: Record<string, unknown>): {
  text: string;
  toolCalls: CanonicalToolCall[];
  stopReason: TransportCompletionResponse['stopReason'];
} {
  const output = Array.isArray(json.output) ? json.output : [];
  const textParts: string[] = [];
  const toolCalls: CanonicalToolCall[] = [];

  if (typeof json.output_text === 'string' && json.output_text) {
    textParts.push(json.output_text);
  }

  for (const item of output) {
    const rec = item as Record<string, unknown>;
    if (rec.type === 'message' && Array.isArray(rec.content)) {
      for (const block of rec.content) {
        const b = block as Record<string, unknown>;
        if ((b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') {
          textParts.push(b.text);
        }
      }
    } else if (rec.type === 'function_call') {
      toolCalls.push({
        id: String(rec.call_id ?? rec.id ?? `resp-tc-${toolCalls.length}`),
        name: String(rec.name ?? ''),
        argumentsJson:
          typeof rec.arguments === 'string' ? rec.arguments : JSON.stringify(rec.arguments ?? {}),
      });
    }
  }

  const incomplete = (json.incomplete_details ?? {}) as Record<string, unknown>;
  const stopReason: TransportCompletionResponse['stopReason'] =
    toolCalls.length > 0
      ? 'tool_calls'
      : json.status === 'incomplete' && incomplete.reason === 'max_output_tokens'
      ? 'length'
      : json.status === 'incomplete' && incomplete.reason === 'content_filter'
      ? 'content_filter'
      : 'stop';

  return {
    text: textParts.join('\n').trim(),
    toolCalls,
    stopReason,
  };
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function synthesizeDeterministicSummary(messages: readonly CanonicalMessage[]): string {
  const userMsgs = messages.filter(
    m =>
      m.role === 'user'
      && !m.content.includes('请把你知道的本对话至今的全部重要内容总结')
      && !m.content.includes('请把以上这段历史对话')
      && !m.content.includes('系统检测到服务端已完成上下文压缩')
  );
  const assistantMsgs = messages.filter(m => m.role === 'assistant' && m.content.trim().length > 0);
  const identifierMatches = new Set<string>();
  const constraints: string[] = [];

  for (const msg of [...userMsgs, ...assistantMsgs]) {
    for (const id of msg.content.match(/[A-Za-z0-9_.-]+\.(?:ts|tsx|mjs|py|sql|md|json)|[A-Z]{2,}-\d+|00\d{2}/g) ?? []) {
      identifierMatches.add(id);
    }
    if (/(?:不要|禁止|必须|约束|要求|限制)/.test(msg.content)) {
      constraints.push(msg.content.slice(0, 80));
    }
  }

  const recentTopics = userMsgs
    .slice(-4)
    .map((m, i) => `- 话题${i + 1}: ${m.content.slice(0, 70)}`)
    .join('\n');

  return [
    '### 1. 用户目标与硬性约束',
    constraints.length > 0
      ? constraints.slice(0, 3).map(c => `- ${c}`).join('\n')
      : `- 围绕 ${userMsgs[0]?.content.slice(0, 60) ?? '当前会话主题'} 持续推进`,
    '### 2. 已确认事实与结论',
    recentTopics || '- 已完成前置多轮讨论并保持上下文连续性',
    '### 3. 关键标识符与定位信息',
    identifierMatches.size > 0
      ? `- ${[...identifierMatches].slice(0, 8).join(', ')}`
      : '- 无特定代码/文档标识符',
    '### 4. 用户纠正与禁区',
    '- 不编造未提及信息，不将历史摘要混淆为知识库引用',
    '### 5. 未完成任务与下一步',
    `- 继续响应用户后续关于「${userMsgs[userMsgs.length - 1]?.content.slice(0, 45) ?? '当前任务'}」的追问`,
  ].join('\n');
}

function extractRecallQuery(userContent: string): string {
  const quoted = userContent.match(/[「"'《]([^」"'》]+)[」"'》]/);
  if (quoted?.[1]) return quoted[1];
  const identifier = userContent.match(/[A-Za-z0-9_.-]+\.(?:ts|py|sql|md)|[A-Z]{2,}-\d+|\d{3,}/);
  if (identifier?.[0]) return identifier[0];
  return userContent.replace(/(?:请|帮我|查一下|之前|最早|前面|历史|原话|是什么|？|\?)/g, ' ').trim().slice(0, 40) || userContent.slice(0, 30);
}

function synthesizeAnswerFromToolRecall(messages: readonly CanonicalMessage[]): string {
  const lastTool = [...messages].reverse().find(m => m.role === 'tool');
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  if (!lastTool) return '已检索历史记录，但未找到匹配内容。';
  try {
    const cleaned = lastTool.content
      .replace(/^<conversation_history_recall[^>]*>\s*/i, '')
      .replace(/\s*<\/conversation_history_recall>$/i, '');
    const parsed = JSON.parse(cleaned) as {
      hits?: Array<{ seq: number; role: string; snippet: string }>;
    };
    const hits = parsed.hits ?? [];
    if (hits.length === 0) {
      return `已调用 \`${HISTORY_SEARCH_TOOL_NAME}\` 查询数据库全量历史，未命中与「${lastUser?.content.slice(0, 30) ?? ''}」直接相关的历史原文。`;
    }
    const top = hits[0];
    return `已通过 \`${HISTORY_SEARCH_TOOL_NAME}\` 从数据库完整历史（第 #${top.seq} 条 ${top.role} 消息）召回原文：「${top.snippet}」。`;
  } catch {
    return `已检索数据库历史记录：${lastTool.content.slice(0, 180)}`;
  }
}

function synthesizeDeterministicReply(messages: readonly CanonicalMessage[]): string {
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  const hasSummary = messages.some(
    m =>
      m.role === 'system'
      && (m.meta?.isEpochSummary === true
        || m.content.includes('<conversation_memory authority="non-citable" epoch="'))
  );
  const turnCount = messages.filter(m => m.role === 'user').length;
  const snippet = (lastUser?.content ?? '').slice(0, 90);
  return `${hasSummary ? '[已携带历史 Epoch 摘要续聊] ' : ''}已收到第 ${turnCount} 轮上下文中的问题：「${snippet}」。系统已保持 Zone 0 工具定义与 Zone 1 System Prompt 不变，以便前缀 KV 缓存持续命中。`;
}
