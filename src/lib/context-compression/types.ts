/**
 * Canonical domain types for KV-cache-friendly context compression.
 *
 * Separation of concerns:
 * - Full raw transcript (`StoredTranscriptMessage`) is strictly append-only.
 * - Working API window (`CanonicalMessage[]`) is derived from the active epoch's
 *   summary (Zone 2) plus messages created in/after the active epoch (Zone 3).
 * - Compression mutates only the active epoch pointer and appends an epoch record.
 */

export type ProviderDialect =
  | 'openai_chat'
  | 'openai_responses'
  | 'deepseek_chat'
  | 'anthropic_compat'
  | 'ollama_chat';

export type CanonicalRole = 'system' | 'user' | 'assistant' | 'tool';

export interface CanonicalToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface CanonicalToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface CanonicalMessage {
  role: CanonicalRole;
  content: string;
  name?: string;
  toolCalls?: CanonicalToolCall[];
  toolCallId?: string;
  toolName?: string;
  /** Non-serialized metadata for internal grouping/accounting only. */
  meta?: {
    seq?: number;
    turnGroupId?: string;
    isEpochSummary?: boolean;
    isArchiveNotice?: boolean;
    authority?: 'citable' | 'non-citable';
  };
}

export interface NormalizedProviderUsage {
  measurement: 'provider' | 'partial' | 'unavailable';
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  providerResponseId?: string;
  serverCompactionDetected?: boolean;
  serverCompactionOpaqueItem?: unknown;
  rawVendorFormat?:
    | 'langchain_usage_metadata'
    | 'openai_chat'
    | 'openai_responses'
    | 'deepseek'
    | 'anthropic'
    | 'ollama'
    | 'unknown';
}

export interface KvCachePricingProfile {
  supportsPrefixCache: boolean;
  /**
   * Approximate KV-cache TTL in seconds.
   * `null` indicates provider-managed indefinite/non-expiring cache (e.g. Codex).
   */
  ttlSeconds: number | null;
  /** Lead window before expiry to proactively trigger idle compression. */
  idleCompressBeforeExpirySeconds: number;
  /** Price per 1M uncached input tokens, in micro-USD (1 USD = 1_000_000 micro-USD). */
  inputPriceMicroUsdPer1M: number;
  /** Price per 1M cache-hit input tokens, in micro-USD. */
  cachedInputPriceMicroUsdPer1M: number;
  /** Price per 1M output tokens, in micro-USD. */
  outputPriceMicroUsdPer1M: number;
  /** Optional cache-write surcharge per 1M tokens (Anthropic). */
  cacheCreationPriceMicroUsdPer1M?: number;
}

export interface ModelContextProfile {
  id: string;
  provider: string;
  modelName: string;
  dialect: ProviderDialect;
  contextWindowTokens: number;
  maxOutputTokens: number;
  /** Headroom reserved specifically for appending the compaction prompt + generating summary. */
  summaryReserveTokens: number;
  /** Buffer ratio (0..0.4) to guard against estimator drift & framing overhead. */
  safetyMarginRatio: number;
  /** Optional multiplier when estimating tokens via an OpenAI-oriented local tokenizer. */
  tokenizerDriftMultiplier: number;
  supportsServerCompaction: boolean;
  kvCache: KvCachePricingProfile;
  failoverTargetId?: string;
}

export type CompactionTriggerReason =
  | 'threshold_preflight'
  | 'provider_context_exceeded'
  | 'provider_server_compaction'
  | 'failover_rolling'
  | 'idle_cache_ttl'
  | 'manual';

export type CompactionStrategy =
  | 'in_prefix_append'
  | 'rolling_chunk'
  | 'server_compaction_bridge'
  | 'fallback_tail_slice';

export type CompactionEpochStatus =
  | 'active'
  | 'compacting'
  | 'completed'
  | 'degraded_truncated'
  | 'failed';

export type IdleCompactionState = 'idle' | 'queued' | 'leased' | 'compacted' | 'skipped';

export interface StoredTranscriptMessage {
  seq: number;
  epochSeq: number;
  turnGroupId: string;
  role: CanonicalRole;
  content: string;
  toolCalls?: CanonicalToolCall[];
  toolCallId?: string;
  toolName?: string;
  estimatedTokens: number;
  estimatorVersion: string;
  usage?: NormalizedProviderUsage;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export interface CompactionEpochRecord {
  epochSeq: number;
  status: CompactionEpochStatus;
  triggerReason: CompactionTriggerReason;
  strategy: CompactionStrategy;
  startMessageSeq: number;
  endMessageSeq: number;
  carriedTailFromSeq: number | null;
  summaryText: string | null;
  summaryTokens: number;
  summarySchemaVersion: string;
  sourceProvider: string;
  sourceModel: string;
  compactionPromptTokens: number | null;
  compactionCachedTokens: number | null;
  compactionOutputTokens: number | null;
  compactionCostMicroUsd: number;
  attemptCount: number;
  idempotencyKey: string;
  createdAt: number;
  completedAt: number | null;
  errorMessage?: string;
}

export interface AgentMemorySnapshot {
  id: string;
  conversationId: string;
  epochSeq: number;
  triggerReason: CompactionTriggerReason;
  summaryText: string;
  structured: {
    goalsAndConstraints: string[];
    decisionsAndFacts: string[];
    identifiersAndRefs: string[];
    correctionsAndProhibitions: string[];
    openTasks: string[];
  };
  createdAt: number;
}

export interface ConversationScope {
  tenantId: string;
  corpusId: string;
  actorId: string;
  conversationId: string;
}

export type ModelContextProfileOverrides = Partial<
  Pick<
    ModelContextProfile,
    | 'contextWindowTokens'
    | 'maxOutputTokens'
    | 'summaryReserveTokens'
    | 'safetyMarginRatio'
    | 'dialect'
    | 'failoverTargetId'
    | 'supportsServerCompaction'
  >
>;

export interface CompressionSessionRecord {
  scope: ConversationScope;
  activeEpochSeq: number;
  revision: number;
  profileId: string;
  profileOverrides?: ModelContextProfileOverrides;
  modelProvider: string;
  modelName: string;
  dialect: ProviderDialect;
  systemPrompt: string;
  /** Active epoch summary (Zone 2) carried into new API windows. */
  activeSummary: string | null;
  /** First transcript `seq` still included verbatim in Zone 3 of the active window. */
  activeWindowStartSeq: number;
  /** SHA-256 of canonical Zone 0 tools + Zone 1 system + Zone 2 summary. */
  prefixFingerprint: string | null;
  toolSchemaHash: string | null;
  /** Authoritative prompt tokens from the last provider response in this epoch. */
  lastProviderPromptTokens: number | null;
  lastProviderCompletionTokens: number | null;
  lastProviderCachedTokens: number | null;
  /** Highest transcript `seq` already accounted for in `lastProviderPromptTokens`. */
  lastProviderCoveredSeq: number;
  lastProviderResponseId: string | null;
  providerCompactionSeen: boolean;
  /** Self-calibrating EMA ratio (actualDelta / estimatedDelta). */
  emaTokenCalibration: number;
  emaSampleCount: number;
  lastProviderCallAt: number | null;
  estimatedCacheExpiresAt: number | null;
  idleCompactionState: IdleCompactionState;
  idleLeaseOwner: string | null;
  idleLeaseExpiresAt: number | null;
  /** Cumulative session telemetry. */
  totals: {
    providerCalls: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    costMicroUsd: number;
    compactionsCompleted: number;
    compactionsDegraded: number;
    prefixDriftCount: number;
    historyRecalls: number;
  };
  createdAt: number;
  updatedAt: number;
}

export interface HistorySearchHit {
  seq: number;
  epochSeq: number;
  role: CanonicalRole;
  turnGroupId: string;
  snippet: string;
  score: number;
  createdAt: number;
  toolName?: string;
}

export interface HistorySearchResult {
  query: string;
  totalMatched: number;
  returnedCount: number;
  truncatedForBudget: boolean;
  hits: HistorySearchHit[];
  contextWindow?: Array<{
    seq: number;
    role: CanonicalRole;
    content: string;
    createdAt: number;
  }>;
}

export interface TransportCompletionRequest {
  profile: ModelContextProfile;
  messages: CanonicalMessage[];
  tools: CanonicalToolDefinition[];
  maxOutputTokens: number;
  temperature?: number;
  previousResponseId?: string | null;
  priority?: 'interactive' | 'background';
  operation: string;
  signal?: AbortSignal;
}

export interface TransportCompletionResponse {
  text: string;
  toolCalls: CanonicalToolCall[];
  stopReason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'unknown';
  usage: NormalizedProviderUsage;
  provider: string;
  modelName: string;
  latencyMs: number;
  /** Set when a failover wrapper served the call from a secondary profile. */
  servedByProfile?: ModelContextProfile;
  failoverFromProfileId?: string;
}

export interface CompressionModelTransport {
  complete(request: TransportCompletionRequest): Promise<TransportCompletionResponse>;
}

export type TokenBreakdownCategory =
  | 'system_prompt'
  | 'tool_definitions'
  | 'epoch_summary'
  | 'injected_context'
  | 'user_messages'
  | 'tool_calls_and_results'
  | 'model_thinking'
  | 'model_reply'
  | 'unattributed';

export type LatencyBreakdownCategory =
  | 'model_wait'
  | 'model_thinking'
  | 'model_reply'
  | 'tool_args'
  | 'tool_exec'
  | 'other_overhead';

export type TokenCategoryCounts = Record<TokenBreakdownCategory, number>;
export type LatencyCategoryMs = Record<LatencyBreakdownCategory, number>;

export interface RequestTelemetryRecord {
  id: string;
  conversationId: string;
  profileId: string;
  provider: string;
  modelName: string;
  epochSeq: number;
  turnNumber: number;
  stepIndex: number;
  operation: string;
  timestamp: number;
  windowLimitTokens: number;
  triggerThresholdTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheHitRatio: number;
  costMicroUsd: number;
  latencyMs: number;
  tokenBreakdown: TokenCategoryCounts;
  latencyBreakdownMs: LatencyCategoryMs;
  toolNamesCalled: string[];
  isCompactionCall: boolean;
  compactionStrategy?: CompactionStrategy;
  messageCountInRequest: number;
}

export type ContextEventKind =
  | 'compaction'
  | 'history_recall'
  | 'failover_switch'
  | 'server_compaction_bridge'
  | 'idle_ttl_compaction'
  | 'degraded_fallback'
  | 'context_injection'
  | 'prefix_drift'
  | 'ask_observation';

export interface ContextEventRecord {
  id: string;
  conversationId: string;
  epochSeq: number;
  kind: ContextEventKind;
  strategy?: CompactionStrategy;
  beforeTokens: number;
  afterTokens: number;
  deltaTokens: number;
  cacheHitRatio?: number;
  detail: string;
  timestamp: number;
}

export class ContextCompressionError extends Error {
  readonly code:
    | 'INVALID_SESSION_ID'
    | 'SESSION_NOT_FOUND'
    | 'CAS_CONFLICT'
    | 'INVALID_MESSAGE_ORDER'
    | 'CONTEXT_LENGTH_EXCEEDED'
    | 'PROVIDER_BILLING_OR_QUOTA'
    | 'PROVIDER_TRANSIENT_FAILURE'
    | 'COMPACTION_INVALID_OUTPUT'
    | 'STORAGE_ERROR'
    | 'ABORTED';
  readonly status: number;
  readonly retryable: boolean;

  constructor(
    code: ContextCompressionError['code'],
    message: string,
    options?: { status?: number; retryable?: boolean; cause?: unknown }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ContextCompressionError';
    this.code = code;
    this.status = options?.status ?? 500;
    this.retryable = options?.retryable ?? false;
  }
}
