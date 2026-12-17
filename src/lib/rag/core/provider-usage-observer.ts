import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { EvalUsageObservation, EvalTokenObservation } from '../eval/usage-metering';
import { withRagSpan } from '../../telemetry/otel';

type Stage = 'generation' | 'embedding' | 'rerank';
export type AskStage = Stage | 'auth' | 'route' | 'queue' | 'warmup' | 'retrieval' | 'citation' | 'validation';
export interface AskStageEvent { stage: AskStage; state: 'started' | 'completed'; elapsedMs: number }

export type AskTokenCategoryKey =
  | 'system_prompt'
  | 'tool_definitions'
  | 'epoch_summary'
  | 'injected_context'
  | 'user_messages'
  | 'tool_calls_and_results'
  | 'model_thinking'
  | 'model_reply'
  | 'unattributed';

export type AskTokenCategoryBreakdown = Record<AskTokenCategoryKey, number>;

export interface AskProviderInvocationMessageLike {
  role?: string;
  content?: unknown;
  toolCalls?: ReadonlyArray<{ name?: string; argumentsJson?: string; args?: unknown }>;
  tool_calls?: ReadonlyArray<{ name?: string; args?: unknown }>;
  toolName?: string;
  toolCallId?: string;
  /** Support LangChain BaseMessage-style `_getType()` without importing LangChain. */
  _getType?: () => string;
}

export interface AskProviderInvocationToolLike {
  name?: string;
  description?: string;
  parameters?: unknown;
}

/**
 * Optional read-only structural context passed at `/api/ask` provider callsites.
 * Inspected in-memory to compute numeric token dissection and Zone 1 prefix hash ONLY;
 * raw prompts, user questions, and retrieved evidence text are NEVER retained.
 */
export interface AskProviderInvocationContext {
  model?: string;
  purpose?: string;
  route?: string;
  messages?: ReadonlyArray<AskProviderInvocationMessageLike>;
  tools?: ReadonlyArray<AskProviderInvocationToolLike>;
  evidenceChunkCount?: number;
  streaming?: boolean;
}

/** Safe, non-PII metadata attached to an active `/api/ask` observation scope. */
export interface AskRequestObservationMetadata {
  requestId: string;
  tenantId: string;
  corpusId: string;
  sessionId?: string;
  route: string;
  model?: string;
  executionMode?: string;
  publicationViewDigest?: string;
  evidenceChunkCount?: number;
  contextTokenBudget?: number;
}

export interface ObservedAskZoneItem {
  zone: 'zone0_tool' | 'zone1_system' | 'zone2_summary' | 'zone3_active';
  category: AskTokenCategoryKey;
  label: string;
  role: string;
  tokens: number;
  itemCount?: number;
  hash?: string;
}

export interface ObservedAskInvocation {
  index: number;
  stage: Stage;
  purpose: string;
  model?: string;
  timestamp: number;
  durationMs: number;
  streaming: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  cacheHitRatio: number;
  providerCompactionDetected: boolean;
  systemPromptHash?: string;
  toolSchemaHash?: string;
  toolNames: string[];
  evidenceChunkCount: number;
  tokenBreakdown: AskTokenCategoryBreakdown;
  zoneItems: ObservedAskZoneItem[];
}

export interface AskExtendedUsageObservation {
  tokens: {
    measurement: EvalTokenObservation['measurement'];
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    cacheCreationTokens?: number;
    reasoningTokens?: number;
    cacheHitRatio?: number;
  };
  calls: Record<Stage, number>;
  latencyMs: {
    total: number;
    generation: number;
    rerank: number;
    phases: Partial<Record<AskStage, number>>;
  };
  providerCompactionDetected: boolean;
  invocations: ObservedAskInvocation[];
}

export interface ObservedAskRecord {
  id: string;
  requestId: string;
  sessionId: string;
  tenantId: string;
  corpusId: string;
  route: string;
  model: string;
  executionMode: string;
  publicationViewDigest?: string;
  timestamp: number;
  status: number;
  totalDurationMs: number;
  phasesMs: Partial<Record<AskStage, number>>;
  calls: Record<Stage, number>;
  tokens: AskExtendedUsageObservation['tokens'];
  evidenceChunkCount: number;
  contextTokenBudget?: number;
  prefixDriftDetected: boolean;
  previousSystemPromptHash?: string;
  currentSystemPromptHash?: string;
  invocations: ObservedAskInvocation[];
}

export interface LocalDevDetailBlock {
  category: AskTokenCategoryKey;
  zone: 'zone0_tool' | 'zone1_system' | 'zone2_summary' | 'zone3_active' | 'zone4_output' | 'meta';
  title: string;
  subtitle?: string;
  role: string;
  tokens: number;
  content: string;
  badges?: string[];
}

export interface LocalDevInvocationDetail {
  invocationIndex: number;
  purpose: string;
  systemPromptText?: string;
  blocks: LocalDevDetailBlock[];
}

export interface LocalDevRecordDetails {
  recordId: string;
  previousSystemPromptText?: string;
  invocations: Record<number, LocalDevInvocationDetail>;
}

interface Interval { start: number; end?: number }
interface CounterBucket { observed: number; total: number }
interface Collector {
  active: boolean;
  cancelled: boolean;
  startedAt: number;
  calls: Record<Stage, number>;
  intervals: Record<Stage, Interval[]>;
  input: CounterBucket;
  output: CounterBucket;
  cachedInput: CounterBucket;
  cacheCreation: CounterBucket;
  reasoning: CounterBucket;
  providerCompactionDetected: boolean;
  phases: Partial<Record<AskStage, Interval[]>>;
  metadata?: AskRequestObservationMetadata;
  invocations: ObservedAskInvocation[];
  localDevInvocationDetails: LocalDevInvocationDetail[];
  onStage?: (event: AskStageEvent) => void;
  onAnswerDelta?: (text: string) => void;
  signal?: AbortSignal;
}

const MAX_OBSERVED_ASK_RECORDS = 200;
const MAX_LOCAL_DEV_DETAIL_RECORDS = 100;
const MAX_LOCAL_DEV_TEXT_CHARS = 16_000;

function isLocalDevInspectionEnabled(): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  const mode = process.env.RAG_ACCESS_MODE?.trim().toLowerCase();
  return !mode || mode === 'local-dev';
}

function boundLocalDevText(text: string): string {
  if (text.length <= MAX_LOCAL_DEV_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_LOCAL_DEV_TEXT_CHARS)}\n\n…（本地详情已截断，原始长度 ${text.length} 字符）`;
}

// Next can load the observer through multiple route chunks during hot reload.
// A process-local registry keeps those calls in the same transient Ask scope.
const registryGlobal = globalThis as typeof globalThis & { __ragAskProviderUsageObserverV1?: {
  storage: AsyncLocalStorage<Collector>;
  responses: WeakMap<Response, EvalUsageObservation>;
  extendedResponses?: WeakMap<Response, AskExtendedUsageObservation>;
  telemetryLog?: ObservedAskRecord[];
  lastSystemPromptHashByScope?: Map<string, string>;
  lastSystemPromptTextByScope?: Map<string, string>;
  localDevDetailsByRecordId?: Map<string, LocalDevRecordDetails>;
  answerStreaming?: AsyncLocalStorage<boolean>;
} };
const registry = registryGlobal.__ragAskProviderUsageObserverV1 ??= {
  storage: new AsyncLocalStorage<Collector>(),
  responses: new WeakMap<Response, EvalUsageObservation>(),
  extendedResponses: new WeakMap<Response, AskExtendedUsageObservation>(),
  telemetryLog: [],
  lastSystemPromptHashByScope: new Map<string, string>(),
  lastSystemPromptTextByScope: new Map<string, string>(),
  localDevDetailsByRecordId: new Map<string, LocalDevRecordDetails>(),
};
const extendedResponses = registry.extendedResponses ??= new WeakMap<Response, AskExtendedUsageObservation>();
const telemetryLog = registry.telemetryLog ??= [];
const lastSystemPromptHashByScope = registry.lastSystemPromptHashByScope ??= new Map<string, string>();
const lastSystemPromptTextByScope = registry.lastSystemPromptTextByScope ??= new Map<string, string>();
const localDevDetailsByRecordId = registry.localDevDetailsByRecordId ??= new Map<string, LocalDevRecordDetails>();
const answerStreaming = registry.answerStreaming ??= new AsyncLocalStorage<boolean>();

/** Associate usage with the SAME response without changing product JSON. */
export async function captureAskProviderUsage<T extends Response>(operation: () => Promise<T>,
  options: { signal?: AbortSignal; onStage?: (event: AskStageEvent) => void; onAnswerDelta?: (text: string) => void } = {}): Promise<T> {
  // Evaluation can wrap the online entry. Reuse its collector instead of
  // making provider calls disappear into a nested, disconnected scope.
  const parent = registry.storage.getStore();
  if (parent?.active) {
    const previous = parent.onStage;
    const previousDelta = parent.onAnswerDelta;
    parent.onStage = options.onStage ?? previous;
    parent.onAnswerDelta = options.onAnswerDelta ?? previousDelta;
    if (options.signal) parent.signal = parent.signal ? AbortSignal.any([parent.signal, options.signal]) : options.signal;
    try { return await operation(); } finally { parent.onStage = previous; parent.onAnswerDelta = previousDelta; }
  }
  const started = performance.now();
  const collector: Collector = {
    active: true,
    cancelled: false,
    startedAt: started,
    calls: { generation: 0, embedding: 0, rerank: 0 },
    intervals: { generation: [], embedding: [], rerank: [] },
    input: { observed: 0, total: 0 },
    output: { observed: 0, total: 0 },
    cachedInput: { observed: 0, total: 0 },
    cacheCreation: { observed: 0, total: 0 },
    reasoning: { observed: 0, total: 0 },
    providerCompactionDetected: false,
    phases: {},
    invocations: [],
    localDevInvocationDetails: [],
    onStage: options.onStage,
    onAnswerDelta: options.onAnswerDelta,
    signal: options.signal,
  };
  const cancel = () => { collector.active = false; collector.cancelled = true; };
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  try {
    const response = await registry.storage.run(collector, operation);
    const ended = performance.now();
    collector.active = false;
    if (response instanceof Response) {
      const timings = Object.entries(collector.phases).map(([stage, intervals]) =>
        `${stage};dur=${wallTime(intervals!, ended).toFixed(1)}`);
      response.headers.set('server-timing', [...timings, `total;dur=${Math.max(0, ended - started).toFixed(1)}`].join(', '));
    }
    if (!collector.cancelled && response instanceof Response) {
      const total = Math.max(0, ended - started);
      registry.responses.set(response, {
        tokens: summarizeTokens(collector),
        calls: { ...collector.calls },
        latencyMs: {
          total,
          generation: Math.min(total, wallTime(collector.intervals.generation, ended)),
          rerank: Math.min(total, wallTime(collector.intervals.rerank, ended)),
        },
      });
      try {
        const extended = buildExtendedUsageSnapshot(collector, ended);
        extendedResponses.set(response, extended);
        recordCompletedAskTelemetry(collector, response.status, extended);
      } catch {
        // Extended Phase 1 observation must never impact Ask responses.
      }
    }
    return response;
  } finally {
    collector.active = false;
    options.signal?.removeEventListener('abort', cancel);
  }
}

/** Attach safe, non-PII scope/route metadata to the current Ask observation scope. */
export function setAskObservationMetadata(meta: Partial<AskRequestObservationMetadata>): void {
  const collector = registry.storage.getStore();
  if (!collector?.active) return;
  collector.metadata = {
    requestId: meta.requestId ?? collector.metadata?.requestId ?? 'unknown',
    tenantId: meta.tenantId ?? collector.metadata?.tenantId ?? 'local-dev',
    corpusId: meta.corpusId ?? collector.metadata?.corpusId ?? 'default',
    ...(meta.sessionId !== undefined
      ? { sessionId: meta.sessionId }
      : collector.metadata?.sessionId !== undefined
        ? { sessionId: collector.metadata.sessionId }
        : {}),
    route: meta.route ?? collector.metadata?.route ?? 'ask',
    ...(meta.model !== undefined
      ? { model: meta.model }
      : collector.metadata?.model !== undefined
        ? { model: collector.metadata.model }
        : {}),
    ...(meta.executionMode !== undefined
      ? { executionMode: meta.executionMode }
      : collector.metadata?.executionMode !== undefined
        ? { executionMode: collector.metadata.executionMode }
        : {}),
    ...(meta.publicationViewDigest !== undefined
      ? { publicationViewDigest: meta.publicationViewDigest }
      : collector.metadata?.publicationViewDigest !== undefined
        ? { publicationViewDigest: collector.metadata.publicationViewDigest }
        : {}),
    ...(meta.evidenceChunkCount !== undefined
      ? { evidenceChunkCount: meta.evidenceChunkCount }
      : collector.metadata?.evidenceChunkCount !== undefined
        ? { evidenceChunkCount: collector.metadata.evidenceChunkCount }
        : {}),
    ...(meta.contextTokenBudget !== undefined
      ? { contextTokenBudget: meta.contextTokenBudget }
      : collector.metadata?.contextTokenBudget !== undefined
        ? { contextTokenBudget: collector.metadata.contextTokenBudget }
        : {}),
  };
}

/** Transport adapters read at invocation time, never capture a request in a cached model. */
export function getAskExecutionSignal(): AbortSignal | undefined {
  return registry.storage.getStore()?.signal;
}

/** Propagates a caller AbortSignal to cached model/embedding clients without mutating them. */
export function withAskExecutionSignal<T>(
  signal: AbortSignal | undefined,
  operation: () => Promise<T>
): Promise<T> {
  if (!signal) return operation();
  const parent = registry.storage.getStore();
  if (parent) {
    const previousSignal = parent.signal;
    parent.signal = previousSignal ? AbortSignal.any([previousSignal, signal]) : signal;
    return operation().finally(() => {
      parent.signal = previousSignal;
    });
  }
  const collector: Collector = {
    active: false,
    cancelled: signal.aborted,
    startedAt: performance.now(),
    calls: { generation: 0, embedding: 0, rerank: 0 },
    intervals: { generation: [], embedding: [], rerank: [] },
    input: { observed: 0, total: 0 },
    output: { observed: 0, total: 0 },
    cachedInput: { observed: 0, total: 0 },
    cacheCreation: { observed: 0, total: 0 },
    reasoning: { observed: 0, total: 0 },
    providerCompactionDetected: false,
    phases: {},
    invocations: [],
    localDevInvocationDetails: [],
    signal,
  };
  return registry.storage.run(collector, operation);
}

/** The route enables drafts only after authorization and selection of a plain
 * legacy answer. Published, mixed and tool workflows keep their final fences. */
export function withAskAnswerStreamingEnabled<T>(operation: () => Promise<T>): Promise<T> {
  return answerStreaming.run(true, operation);
}

export function isAskAnswerStreamingEnabled(): boolean {
  const collector = registry.storage.getStore();
  return Boolean(collector?.active && !collector.signal?.aborted
    && collector.onAnswerDelta && answerStreaming.getStore() === true);
}

export function emitAskAnswerDelta(text: string): void {
  if (!text || !isAskAnswerStreamingEnabled()) return;
  registry.storage.getStore()?.onAnswerDelta?.(text);
}

/** Only fixed stage names and durations leave the collector, never prompts or evidence. */
export async function observeAskStage<T>(stage: AskStage, operation: () => Promise<T>): Promise<T> {
  const collector = registry.storage.getStore();
  if (!collector?.active) return operation();
  const interval: Interval = { start: performance.now() };
  (collector.phases[stage] ??= []).push(interval);
  const notify = (state: AskStageEvent['state']) => {
    try { collector.onStage?.({ stage, state, elapsedMs: Math.max(0, performance.now() - interval.start) }); }
    catch { /* Optional progress reporting must not affect the operation. */ }
  };
  notify('started');
  try {
    return await withRagSpan(
      `rag.ask.${stage}`,
      {
        'rag.stage': stage,
        'rag.route': collector.metadata?.route,
        'rag.execution_mode': collector.metadata?.executionMode,
      },
      operation
    );
  }
  finally { if (collector.active) { interval.end = performance.now(); notify('completed'); } }
}

/** Outside an explicit collector this is a transparent provider invocation. */
export async function observeProviderInvocation<T>(
  stage: Stage,
  operation: () => Promise<T>,
  context?: AskProviderInvocationContext
): Promise<T> {
  const collector = registry.storage.getStore();
  if (!collector?.active || !['generation', 'embedding', 'rerank'].includes(stage)) return operation();
  collector.calls[stage]++;
  const start = performance.now();
  const timestamp = Date.now();
  const interval: Interval = { start };
  collector.intervals[stage].push(interval);
  try {
    const result = await observeAskStage(stage, operation);
    if (stage === 'generation' && collector.active) {
      const durationMs = Math.max(1, Math.round(performance.now() - start));
      await readProviderTokens(collector, result, { durationMs, timestamp, context });
    }
    return result;
  } finally {
    // Fire-and-forget work and non-cooperative providers must not modify a
    // completed or cancelled request's frozen observation.
    if (collector.active) interval.end = performance.now();
  }
}

export function readAskProviderUsage(response: Response): EvalUsageObservation | undefined {
  const value = registry.responses.get(response);
  return value === undefined ? undefined : structuredClone(value);
}

/** Read-only extended usage snapshot (includes KV cache hits, reasoning tokens, and per-call breakdown). */
export function readAskProviderExtendedUsage(response: Response): AskExtendedUsageObservation | undefined {
  const value = extendedResponses.get(response);
  return value === undefined ? undefined : structuredClone(value);
}

/** Read-only snapshot of live provider usage inside an active captureAskProviderUsage scope
 * so runtime budget settlement can record actual measured tokens before returning Response. */
export function peekCurrentAskProviderUsage(): EvalUsageObservation | undefined {
  const collector = registry.storage.getStore();
  if (!collector?.active || collector.cancelled) return undefined;
  const now = performance.now();
  const total = Math.max(0, now - collector.startedAt);
  return {
    tokens: summarizeTokens(collector),
    calls: { ...collector.calls },
    latencyMs: {
      total,
      generation: Math.min(total, wallTime(collector.intervals.generation, now)),
      rerank: Math.min(total, wallTime(collector.intervals.rerank, now)),
    },
  };
}

/** Live read-only extended usage snapshot inside an active captureAskProviderUsage scope. */
export function peekCurrentAskProviderExtendedUsage(): AskExtendedUsageObservation | undefined {
  const collector = registry.storage.getStore();
  if (!collector?.active || collector.cancelled) return undefined;
  return structuredClone(buildExtendedUsageSnapshot(collector, performance.now()));
}

/** Lists bounded in-memory Phase 1 `/api/ask` observation records (zero raw prompt/evidence content). */
export function listObservedAskTelemetry(filter?: {
  tenantId?: string;
  corpusId?: string;
  sessionId?: string;
  limit?: number;
}): ObservedAskRecord[] {
  const filtered = telemetryLog.filter(item => {
    if (filter?.tenantId && item.tenantId !== filter.tenantId) return false;
    if (filter?.corpusId && item.corpusId !== filter.corpusId) return false;
    if (filter?.sessionId && item.sessionId !== filter.sessionId) return false;
    return true;
  });
  const sliced = filter?.limit && filter.limit > 0 ? filtered.slice(-filter.limit) : filtered;
  return structuredClone(sliced);
}

/** Clears the in-memory Phase 1 `/api/ask` observation ring buffer (useful for tests & local reset). */
export function clearObservedAskTelemetry(): void {
  telemetryLog.length = 0;
  lastSystemPromptHashByScope.clear();
  lastSystemPromptTextByScope.clear();
  localDevDetailsByRecordId.clear();
}

/**
 * Opt-in local-dev-only detail reader for `/context-management` category drill-down.
 * Strictly disabled in production and non-local-dev access modes (returns `undefined`).
 */
export function getLocalDevAskInspectionDetails(recordId: string): LocalDevRecordDetails | undefined {
  if (!isLocalDevInspectionEnabled()) return undefined;
  const entry = localDevDetailsByRecordId.get(recordId);
  return entry ? structuredClone(entry) : undefined;
}

function safeProp(target: unknown, key: string): unknown {
  if (!target || typeof target !== 'object') return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function asNonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function firstValidInt(...candidates: unknown[]): number | undefined {
  for (const candidate of candidates) {
    const valid = asNonNegativeSafeInt(candidate);
    if (valid !== undefined) return valid;
  }
  return undefined;
}

function addBucket(bucket: CounterBucket, value: number | undefined): void {
  if (value !== undefined && Number.isSafeInteger(bucket.total + value)) {
    bucket.total += value;
    bucket.observed += 1;
  }
}

function extractNormalizedUsageFields(
  payload: unknown,
  captureLocalDevText: boolean
): {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  providerCompactionDetected: boolean;
  outputTextLength: number;
  outputText?: string;
  reasoningText?: string;
  outputToolCallNames: string[];
  outputToolCallsFormatted?: string;
} {
  // Support LangChain `withStructuredOutput(..., { includeRaw: true })` returning `{ raw, parsed }`.
  const rawEnvelope = safeProp(payload, 'raw');
  const candidate =
    safeProp(payload, 'usage_metadata') === undefined
    && safeProp(payload, 'prompt_eval_count') === undefined
    && safeProp(payload, 'usage') === undefined
    && rawEnvelope && typeof rawEnvelope === 'object'
      ? rawEnvelope
      : payload;

  const usageMeta = safeProp(candidate, 'usage_metadata');
  const respMeta = safeProp(candidate, 'response_metadata');
  const topUsage = safeProp(candidate, 'usage');
  const respUsage = safeProp(respMeta, 'usage') ?? safeProp(respMeta, 'tokenUsage');

  const inputTokenDetails = safeProp(usageMeta, 'input_token_details');
  const outputTokenDetails = safeProp(usageMeta, 'output_token_details');
  const promptTokensDetails =
    safeProp(topUsage, 'prompt_tokens_details')
    ?? safeProp(topUsage, 'input_tokens_details')
    ?? safeProp(respUsage, 'prompt_tokens_details')
    ?? safeProp(respUsage, 'input_tokens_details');
  const completionTokensDetails =
    safeProp(topUsage, 'completion_tokens_details')
    ?? safeProp(topUsage, 'output_tokens_details')
    ?? safeProp(respUsage, 'completion_tokens_details')
    ?? safeProp(respUsage, 'output_tokens_details');

  const inputTokens = firstValidInt(
    safeProp(usageMeta, 'input_tokens'),
    safeProp(topUsage, 'prompt_tokens'),
    safeProp(topUsage, 'input_tokens'),
    safeProp(respUsage, 'promptTokens'),
    safeProp(respUsage, 'prompt_tokens'),
    safeProp(respUsage, 'input_tokens'),
    safeProp(candidate, 'prompt_eval_count')
  );

  const outputTokens = firstValidInt(
    safeProp(usageMeta, 'output_tokens'),
    safeProp(topUsage, 'completion_tokens'),
    safeProp(topUsage, 'output_tokens'),
    safeProp(respUsage, 'completionTokens'),
    safeProp(respUsage, 'completion_tokens'),
    safeProp(respUsage, 'output_tokens'),
    safeProp(candidate, 'eval_count')
  );

  const rawCachedInput = firstValidInt(
    safeProp(inputTokenDetails, 'cache_read'),
    safeProp(promptTokensDetails, 'cached_tokens'),
    safeProp(topUsage, 'prompt_cache_hit_tokens'),
    safeProp(topUsage, 'cache_read_input_tokens'),
    safeProp(respUsage, 'prompt_cache_hit_tokens'),
    safeProp(respUsage, 'promptCacheHitTokens'),
    safeProp(respUsage, 'cache_read_input_tokens'),
    safeProp(candidate, 'prompt_cache_hit_tokens')
  );
  const cachedInputTokens =
    rawCachedInput !== undefined && inputTokens !== undefined
      ? Math.min(rawCachedInput, inputTokens)
      : rawCachedInput;

  const cacheCreationTokens = firstValidInt(
    safeProp(inputTokenDetails, 'cache_creation'),
    safeProp(topUsage, 'cache_creation_input_tokens'),
    safeProp(respUsage, 'cache_creation_input_tokens')
  );

  const rawReasoning = firstValidInt(
    safeProp(outputTokenDetails, 'reasoning'),
    safeProp(completionTokensDetails, 'reasoning_tokens'),
    safeProp(topUsage, 'reasoning_tokens'),
    safeProp(respUsage, 'reasoning_tokens'),
    safeProp(respUsage, 'reasoningTokens')
  );
  const reasoningTokens =
    rawReasoning !== undefined && outputTokens !== undefined
      ? Math.min(rawReasoning, outputTokens)
      : rawReasoning;

  // Detect OpenAI Responses server-side compaction marker if present.
  let providerCompactionDetected = Boolean(safeProp(respMeta, 'compaction'));
  const outputArray = safeProp(candidate, 'output');
  if (!providerCompactionDetected && Array.isArray(outputArray)) {
    for (const item of outputArray) {
      if (safeProp(item, 'type') === 'compaction') {
        providerCompactionDetected = true;
        break;
      }
    }
  }

  // Extract output text length & tool call names; retain bounded text ONLY in local-dev inspection mode.
  let outputTextLength = 0;
  let outputText: string | undefined;
  let reasoningText: string | undefined;
  const content = safeProp(candidate, 'content') ?? safeProp(safeProp(candidate, 'message'), 'content') ?? safeProp(candidate, 'response');
  if (typeof content === 'string') {
    outputTextLength = content.length;
    if (captureLocalDevText && content.trim()) outputText = boundLocalDevText(content);
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      const text = safeProp(part, 'text');
      if (typeof text === 'string') {
        outputTextLength += text.length;
        if (captureLocalDevText) parts.push(text);
      }
    }
    if (captureLocalDevText && parts.length > 0) outputText = boundLocalDevText(parts.join('\n'));
  }

  if (captureLocalDevText) {
    const rawReasoningText =
      safeProp(safeProp(candidate, 'additional_kwargs'), 'reasoning_content')
      ?? safeProp(respMeta, 'reasoning_content')
      ?? safeProp(candidate, 'reasoning_content');
    if (typeof rawReasoningText === 'string' && rawReasoningText.trim()) {
      reasoningText = boundLocalDevText(rawReasoningText);
    }
  }

  const outputToolCallNames: string[] = [];
  const formattedToolCalls: string[] = [];
  const toolCalls = safeProp(candidate, 'tool_calls') ?? safeProp(safeProp(candidate, 'additional_kwargs'), 'tool_calls');
  if (Array.isArray(toolCalls)) {
    for (const tc of toolCalls) {
      const name = safeProp(tc, 'name') ?? safeProp(safeProp(tc, 'function'), 'name');
      if (typeof name === 'string' && name.trim()) {
        outputToolCallNames.push(name.trim());
        if (captureLocalDevText) {
          const args = safeProp(tc, 'args') ?? safeProp(safeProp(tc, 'function'), 'arguments');
          const argsStr = typeof args === 'string' ? args : JSON.stringify(args ?? {}, null, 2);
          formattedToolCalls.push(`${name.trim()}(${argsStr})`);
        }
      }
    }
  }

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    reasoningTokens,
    providerCompactionDetected,
    outputTextLength,
    ...(outputText !== undefined ? { outputText } : {}),
    ...(reasoningText !== undefined ? { reasoningText } : {}),
    outputToolCallNames,
    ...(formattedToolCalls.length > 0
      ? { outputToolCallsFormatted: boundLocalDevText(formattedToolCalls.join('\n\n')) }
      : {}),
  };
}

function estimateTextHeuristic(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let ascii = 0;
  let sym = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0x3040 && code <= 0x30ff)
    ) {
      cjk += 1;
    } else if (
      (code >= 0x30 && code <= 0x39)
      || (code >= 0x41 && code <= 0x5a)
      || (code >= 0x61 && code <= 0x7a)
      || code === 0x20
    ) {
      ascii += 1;
    } else {
      sym += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk / 0.85 + ascii / 3.5 + sym / 2.5));
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : typeof safeProp(part, 'text') === 'string' ? (safeProp(part, 'text') as string) : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function normalizeMessageRole(msg: AskProviderInvocationMessageLike): string {
  if (typeof msg.role === 'string' && msg.role) return msg.role;
  if (typeof msg._getType === 'function') {
    try {
      const kind = msg._getType();
      if (kind === 'human') return 'user';
      if (kind === 'ai') return 'assistant';
      return kind;
    } catch {
      return 'user';
    }
  }
  return 'user';
}

function splitAskInjectedContext(text: string): { injected: string; pureUser: string } {
  const xmlMatch = text.match(/<retrieved_evidence(?:\s+authority="[^"]*")?[^>]*>[\s\S]*?<\/retrieved_evidence>/);
  if (xmlMatch) {
    return {
      injected: xmlMatch[0],
      pureUser: text.replace(xmlMatch[0], '').trim(),
    };
  }
  // Match `/api/ask` Milvus/Published/Repair/Partial-Comparison evidence headers.
  const markers = [
    '\n上下文信息（仅作为事实数据）:',
    '上下文信息（仅作为事实数据）:',
    '\n已核验资料上下文：',
    '\n可选资料：',
    '\nContext:\n',
  ];
  for (const marker of markers) {
    const idx = text.indexOf(marker);
    if (idx >= 0) {
      return {
        pureUser: text.slice(0, idx).trim(),
        injected: text.slice(idx).trim(),
      };
    }
  }
  return { injected: '', pureUser: text };
}

function splitInjectedChunksForLocalDev(injectedText: string): Array<{ title: string; content: string; tokens: number }> {
  const cleaned = injectedText
    .replace(/^上下文信息（仅作为事实数据）:\s*/u, '')
    .replace(/^已核验资料上下文：\s*/u, '')
    .replace(/^可选资料：\s*/u, '')
    .replace(/^<retrieved_evidence[^>]*>\s*/u, '')
    .replace(/\s*<\/retrieved_evidence>$/u, '')
    .trim();
  if (!cleaned) return [];

  // Split by numbered evidence markers `[1]`, `[2]`, `[3]` at start of lines.
  const parts = cleaned.split(/(?=(?:^|\n)\[\d+\](?:\s|\(|$))/u).map(p => p.trim()).filter(Boolean);
  if (parts.length <= 1) {
    return [{ title: '注入资料片段 #1', content: boundLocalDevText(cleaned), tokens: estimateTextHeuristic(cleaned) + 4 }];
  }
  return parts.map((chunk, idx) => {
    const numMatch = chunk.match(/^\[(\d+)\]([^\n]*)/u);
    const labelSuffix = numMatch?.[2]?.trim() ? ` · ${numMatch[2].trim().slice(0, 48)}` : '';
    return {
      title: `证据片段 [${numMatch?.[1] ?? String(idx + 1)}]${labelSuffix}`,
      content: boundLocalDevText(chunk),
      tokens: estimateTextHeuristic(chunk) + 2,
    };
  });
}

function dissectInvocationContext(input: {
  context?: AskProviderInvocationContext;
  providerInputTokens?: number;
  providerOutputTokens?: number;
  providerReasoningTokens?: number;
  outputTextLength: number;
  outputText?: string;
  reasoningText?: string;
  outputToolCallNames: string[];
  outputToolCallsFormatted?: string;
  captureLocalDevText: boolean;
}): {
  tokenBreakdown: AskTokenCategoryBreakdown;
  zoneItems: ObservedAskZoneItem[];
  localDevBlocks: LocalDevDetailBlock[];
  systemPromptText?: string;
  systemPromptHash?: string;
  toolSchemaHash?: string;
  toolNames: string[];
} {
  const breakdown: AskTokenCategoryBreakdown = {
    system_prompt: 0,
    tool_definitions: 0,
    epoch_summary: 0,
    injected_context: 0,
    user_messages: 0,
    tool_calls_and_results: 0,
    model_thinking: 0,
    model_reply: 0,
    unattributed: 0,
  };
  const zoneItems: ObservedAskZoneItem[] = [];
  const localDevBlocks: LocalDevDetailBlock[] = [];
  const toolNames: string[] = [...input.outputToolCallNames];
  let systemPromptHash: string | undefined;
  let toolSchemaHash: string | undefined;

  const tools = input.context?.tools ?? [];
  if (tools.length > 0) {
    try {
      const serializedTools = JSON.stringify(tools);
      toolSchemaHash = createHash('sha256').update(serializedTools).digest('hex').slice(0, 12);
      const totalToolTokens = estimateTextHeuristic(serializedTools) + tools.length * 8;
      breakdown.tool_definitions += totalToolTokens;
      for (const t of tools) {
        const name = typeof t.name === 'string' && t.name ? t.name : 'tool';
        const tTokens = estimateTextHeuristic(JSON.stringify(t)) + 8;
        zoneItems.push({
          zone: 'zone0_tool',
          category: 'tool_definitions',
          label: `Tool: ${name}`,
          role: 'tool_schema',
          tokens: tTokens,
          hash: toolSchemaHash,
        });
        if (input.captureLocalDevText) {
          localDevBlocks.push({
            category: 'tool_definitions',
            zone: 'zone0_tool',
            title: `Tool Schema: ${name}`,
            subtitle: typeof t.description === 'string' ? t.description.slice(0, 120) : undefined,
            role: 'tool_schema',
            tokens: tTokens,
            content: boundLocalDevText(JSON.stringify(t, null, 2)),
            badges: [`sha256:${toolSchemaHash}`],
          });
        }
      }
    } catch {
      // Ignore unserializable tool definitions.
    }
  }

  const messages = input.context?.messages ?? [];
  const systemTexts: string[] = [];
  let userTurnCounter = 0;
  for (const msg of messages) {
    const role = normalizeMessageRole(msg);
    const text = extractMessageText(msg.content);

    if (role === 'system') {
      const memMatch = text.match(
        /<conversation_memory\s+authority="non-citable"\s+epoch="\d+">[\s\S]*?<\/conversation_memory>/
      );
      if (memMatch) {
        const memText = memMatch[0];
        const sysOnly = text.replace(memText, '').trim();
        const memTokens = estimateTextHeuristic(memText) + 4;
        breakdown.epoch_summary += memTokens;
        zoneItems.push({
          zone: 'zone2_summary',
          category: 'epoch_summary',
          label: 'Zone 2 · 对话压缩摘要 (已脱敏)',
          role: 'system (non-citable)',
          tokens: memTokens,
        });
        if (input.captureLocalDevText) {
          localDevBlocks.push({
            category: 'epoch_summary',
            zone: 'zone2_summary',
            title: 'Zone 2 · 压缩摘要记忆 (<conversation_memory>)',
            role: 'system (non-citable)',
            tokens: memTokens,
            content: boundLocalDevText(memText),
            badges: ['authority="non-citable"'],
          });
        }
        if (sysOnly) {
          systemTexts.push(sysOnly);
          const sysTokens = estimateTextHeuristic(sysOnly) + 4;
          breakdown.system_prompt += sysTokens;
        }
      } else {
        systemTexts.push(text);
        const sysTokens = estimateTextHeuristic(text) + 4;
        breakdown.system_prompt += sysTokens;
      }
      continue;
    }

    if (role === 'user') {
      userTurnCounter += 1;
      const { injected, pureUser } = splitAskInjectedContext(text);
      if (injected) {
        const injTokens = estimateTextHeuristic(injected) + 4;
        breakdown.injected_context += injTokens;
        zoneItems.push({
          zone: 'zone3_active',
          category: 'injected_context',
          label: `Zone 3 · 检索证据注入${input.context?.evidenceChunkCount ? ` (${input.context.evidenceChunkCount} chunks)` : ''}`,
          role: 'rag_evidence',
          tokens: injTokens,
          itemCount: input.context?.evidenceChunkCount,
        });
        if (input.captureLocalDevText) {
          const chunks = splitInjectedChunksForLocalDev(injected);
          const rawChunkSum = chunks.reduce((s, c) => s + c.tokens, 0) || 1;
          for (const chunk of chunks) {
            localDevBlocks.push({
              category: 'injected_context',
              zone: 'zone3_active',
              title: chunk.title,
              subtitle: `RAG 检索证据注入 · 路由 ${input.context?.route ?? 'ask'}`,
              role: 'rag_evidence',
              tokens: Math.max(1, Math.round((chunk.tokens / rawChunkSum) * injTokens)),
              content: chunk.content,
              badges: [input.context?.purpose ?? 'answer'],
            });
          }
        }
      }
      if (pureUser) {
        const userTokens = estimateTextHeuristic(pureUser) + 4;
        breakdown.user_messages += userTokens;
        zoneItems.push({
          zone: 'zone3_active',
          category: 'user_messages',
          label: `Zone 3 · 用户提问 #${userTurnCounter}`,
          role: 'user',
          tokens: userTokens,
        });
        if (input.captureLocalDevText) {
          localDevBlocks.push({
            category: 'user_messages',
            zone: 'zone3_active',
            title: `用户消息 #${userTurnCounter}`,
            role: 'user',
            tokens: userTokens,
            content: boundLocalDevText(pureUser.replace(/^用户问题:\s*/u, '').trim() || pureUser),
          });
        }
      }
      continue;
    }

    if (role === 'tool') {
      const toolTokens = estimateTextHeuristic(text) + 6;
      breakdown.tool_calls_and_results += toolTokens;
      if (typeof msg.toolName === 'string' && msg.toolName) toolNames.push(msg.toolName);
      zoneItems.push({
        zone: 'zone3_active',
        category: 'tool_calls_and_results',
        label: `Zone 3 · 工具返回${msg.toolName ? ` (${msg.toolName})` : ''}`,
        role: 'tool',
        tokens: toolTokens,
      });
      if (input.captureLocalDevText) {
        localDevBlocks.push({
          category: 'tool_calls_and_results',
          zone: 'zone3_active',
          title: `工具返回结果${msg.toolName ? `: ${msg.toolName}` : ''}`,
          role: 'tool',
          tokens: toolTokens,
          content: boundLocalDevText(text),
        });
      }
      continue;
    }

    if (role === 'assistant') {
      const tcs = msg.toolCalls ?? msg.tool_calls ?? [];
      if (Array.isArray(tcs) && tcs.length > 0) {
        let tcTokens = 0;
        const tcParts: string[] = [];
        for (const tc of tcs) {
          const name = typeof tc.name === 'string' ? tc.name : 'tool';
          toolNames.push(name);
          const argsText = typeof (tc as { argumentsJson?: string }).argumentsJson === 'string'
            ? (tc as { argumentsJson?: string }).argumentsJson!
            : JSON.stringify(tc.args ?? {}, null, 2);
          tcTokens += 6 + estimateTextHeuristic(name) + estimateTextHeuristic(argsText);
          if (input.captureLocalDevText) tcParts.push(`${name}(${argsText})`);
        }
        if (text.trim()) {
          breakdown.tool_calls_and_results += tcTokens;
          breakdown.model_reply += estimateTextHeuristic(text) + 4;
        } else {
          breakdown.tool_calls_and_results += tcTokens + 4;
        }
        zoneItems.push({
          zone: 'zone3_active',
          category: 'tool_calls_and_results',
          label: `Zone 3 · 模型工具调用 (${tcs.length})`,
          role: 'assistant (tool_call)',
          tokens: tcTokens + (text.trim() ? 0 : 4),
        });
        if (input.captureLocalDevText) {
          localDevBlocks.push({
            category: 'tool_calls_and_results',
            zone: 'zone3_active',
            title: `模型发起工具调用 (${tcs.length} 次)`,
            role: 'assistant (tool_call)',
            tokens: tcTokens + (text.trim() ? 0 : 4),
            content: boundLocalDevText(tcParts.join('\n\n')),
          });
        }
      } else if (text.trim()) {
        const replyTokens = estimateTextHeuristic(text) + 4;
        breakdown.model_reply += replyTokens;
        zoneItems.push({
          zone: 'zone3_active',
          category: 'model_reply',
          label: 'Zone 3 · 历史助手回复',
          role: 'assistant',
          tokens: replyTokens,
        });
        if (input.captureLocalDevText) {
          localDevBlocks.push({
            category: 'model_reply',
            zone: 'zone3_active',
            title: '历史助手回复',
            role: 'assistant',
            tokens: replyTokens,
            content: boundLocalDevText(text),
          });
        }
      }
    }
  }

  let systemPromptText: string | undefined;
  if (systemTexts.length > 0) {
    const joinedSystem = systemTexts.join('\n\n');
    systemPromptHash = createHash('sha256').update(joinedSystem).digest('hex').slice(0, 12);
    if (input.captureLocalDevText) systemPromptText = boundLocalDevText(joinedSystem);
    zoneItems.unshift({
      zone: 'zone1_system',
      category: 'system_prompt',
      label: `Zone 1 · 系统提示词 (sha256:${systemPromptHash})`,
      role: 'system',
      tokens: breakdown.system_prompt,
      hash: systemPromptHash,
    });
    if (input.captureLocalDevText) {
      localDevBlocks.unshift({
        category: 'system_prompt',
        zone: 'zone1_system',
        title: `Zone 1 · 系统提示词 (${input.context?.purpose ?? 'answer'})`,
        subtitle: `sha256:${systemPromptHash} · ${joinedSystem.length} 字符`,
        role: 'system',
        tokens: breakdown.system_prompt,
        content: boundLocalDevText(joinedSystem),
        badges: [`sha256:${systemPromptHash}`],
      });
    }
  }

  // Anchor input slices proportionally to provider authoritative `inputTokens` when present.
  const inputKeys: AskTokenCategoryKey[] = [
    'system_prompt',
    'tool_definitions',
    'epoch_summary',
    'injected_context',
    'user_messages',
    'tool_calls_and_results',
    'model_reply',
  ];
  const estimatedInputSum = inputKeys.reduce((sum, key) => sum + breakdown[key], 0);
  if (input.providerInputTokens !== undefined && input.providerInputTokens > 0) {
    if (estimatedInputSum === 0) {
      breakdown.unattributed += input.providerInputTokens;
    } else if (estimatedInputSum > input.providerInputTokens) {
      const ratio = input.providerInputTokens / estimatedInputSum;
      let assigned = 0;
      for (const key of inputKeys) {
        breakdown[key] = Math.floor(breakdown[key] * ratio);
        assigned += breakdown[key];
      }
      for (const item of zoneItems) {
        item.tokens = Math.floor(item.tokens * ratio);
      }
      for (const block of localDevBlocks) {
        block.tokens = Math.floor(block.tokens * ratio);
      }
      breakdown.unattributed += Math.max(0, input.providerInputTokens - assigned);
    } else {
      breakdown.unattributed += input.providerInputTokens - estimatedInputSum;
    }
  }

  // Output attribution: reasoning vs tool-call arguments vs final reply.
  const outputTotal =
    input.providerOutputTokens
    ?? (input.outputTextLength > 0 ? Math.max(1, Math.ceil(input.outputTextLength / 2.5)) : 0);
  const reasoning = Math.min(outputTotal, Math.max(0, input.providerReasoningTokens ?? 0));
  breakdown.model_thinking += reasoning;
  const remainingOutput = Math.max(0, outputTotal - reasoning);
  if (input.outputToolCallNames.length > 0) {
    breakdown.tool_calls_and_results += remainingOutput;
  } else {
    breakdown.model_reply += remainingOutput;
  }

  if (input.captureLocalDevText) {
    if (reasoning > 0 || input.reasoningText) {
      localDevBlocks.push({
        category: 'model_thinking',
        zone: 'zone4_output',
        title: `模型思考 / 推理过程 (${input.context?.model ?? 'LLM'})`,
        role: 'assistant (reasoning)',
        tokens: reasoning,
        content: input.reasoningText ?? `厂商返回 reasoning_tokens = ${reasoning} tok（该模型未明文返回思考内容，仅上报推理 Token 计数）。`,
        badges: [`${reasoning} tok`],
      });
    }
    if (input.outputToolCallNames.length > 0 && remainingOutput > 0) {
      localDevBlocks.push({
        category: 'tool_calls_and_results',
        zone: 'zone4_output',
        title: `本次响应工具调用 (${input.outputToolCallNames.join(', ')})`,
        role: 'assistant (tool_call)',
        tokens: remainingOutput,
        content: input.outputToolCallsFormatted ?? input.outputToolCallNames.join(', '),
      });
    } else if (remainingOutput > 0 || input.outputText) {
      localDevBlocks.push({
        category: 'model_reply',
        zone: 'zone4_output',
        title: `本次模型生成回复 (${input.context?.purpose ?? 'answer'})`,
        subtitle: input.context?.streaming ? '流式输出' : '标准生成',
        role: 'assistant',
        tokens: remainingOutput,
        content: input.outputText ?? `模型输出长度 ${input.outputTextLength} 字符（约 ${remainingOutput} tok）。`,
        badges: [input.context?.model ?? 'LLM'],
      });
    }
    if (breakdown.unattributed > 0) {
      localDevBlocks.push({
        category: 'unattributed',
        zone: 'meta',
        title: '未归属残差（厂商 Token 锚定对齐差值）',
        role: 'protocol / tokenizer framing',
        tokens: breakdown.unattributed,
        content: [
          `厂商权威输入 input_tokens：${input.providerInputTokens ?? '未上报'}`,
          `本地脚本感知启发式输入估算总和：${estimatedInputSum}`,
          `未归属残差：${breakdown.unattributed} tok`,
          '',
          '说明：未归属部分通常来自两处：① ChatML / JSON 角色分隔符与特殊控制 token（如 <|start_header_id|>、<|eot_id|>）；② 按比例对齐厂商权威 prompt_tokens 时的整数取整余数。',
        ].join('\n'),
        badges: ['anchor_delta'],
      });
    }
  }

  return {
    tokenBreakdown: breakdown,
    zoneItems,
    localDevBlocks,
    ...(systemPromptText !== undefined ? { systemPromptText } : {}),
    systemPromptHash,
    toolSchemaHash,
    toolNames: Array.from(new Set(toolNames)),
  };
}

async function readProviderTokens(
  collector: Collector,
  result: unknown,
  meta: { durationMs: number; timestamp: number; context?: AskProviderInvocationContext }
): Promise<void> {
  try {
    // Raw Ollama callers return Response, while LangChain callers return an
    // AIMessage (or `{ raw, parsed }` for structured outputs). Read a bounded
    // clone so the product's original body and JSON parsing remain untouched.
    const payload = result instanceof Response ? await rawProviderPayload(result) : result;
    if (!collector.active || !payload || typeof payload !== 'object') return;
    const captureLocalDevText = isLocalDevInspectionEnabled();
    const extracted = extractNormalizedUsageFields(payload, captureLocalDevText);

    addBucket(collector.input, extracted.inputTokens);
    addBucket(collector.output, extracted.outputTokens);
    addBucket(collector.cachedInput, extracted.cachedInputTokens);
    addBucket(collector.cacheCreation, extracted.cacheCreationTokens);
    addBucket(collector.reasoning, extracted.reasoningTokens);
    if (extracted.providerCompactionDetected) collector.providerCompactionDetected = true;

    const dissected = dissectInvocationContext({
      context: meta.context,
      providerInputTokens: extracted.inputTokens,
      providerOutputTokens: extracted.outputTokens,
      providerReasoningTokens: extracted.reasoningTokens,
      outputTextLength: extracted.outputTextLength,
      outputText: extracted.outputText,
      reasoningText: extracted.reasoningText,
      outputToolCallNames: extracted.outputToolCallNames,
      outputToolCallsFormatted: extracted.outputToolCallsFormatted,
      captureLocalDevText,
    });

    const cacheHitRatio =
      extracted.inputTokens !== undefined && extracted.inputTokens > 0 && extracted.cachedInputTokens !== undefined
        ? extracted.cachedInputTokens / extracted.inputTokens
        : 0;

    const invIndex = collector.invocations.length + 1;
    collector.invocations.push({
      index: invIndex,
      stage: 'generation',
      purpose: meta.context?.purpose ?? 'generation',
      model: meta.context?.model ?? collector.metadata?.model,
      timestamp: meta.timestamp,
      durationMs: meta.durationMs,
      streaming: Boolean(meta.context?.streaming),
      ...(extracted.inputTokens !== undefined ? { inputTokens: extracted.inputTokens } : {}),
      ...(extracted.outputTokens !== undefined ? { outputTokens: extracted.outputTokens } : {}),
      ...(extracted.cachedInputTokens !== undefined ? { cachedInputTokens: extracted.cachedInputTokens } : {}),
      ...(extracted.cacheCreationTokens !== undefined ? { cacheCreationTokens: extracted.cacheCreationTokens } : {}),
      ...(extracted.reasoningTokens !== undefined ? { reasoningTokens: extracted.reasoningTokens } : {}),
      cacheHitRatio,
      providerCompactionDetected: extracted.providerCompactionDetected,
      ...(dissected.systemPromptHash ? { systemPromptHash: dissected.systemPromptHash } : {}),
      ...(dissected.toolSchemaHash ? { toolSchemaHash: dissected.toolSchemaHash } : {}),
      toolNames: dissected.toolNames,
      evidenceChunkCount: meta.context?.evidenceChunkCount ?? collector.metadata?.evidenceChunkCount ?? 0,
      tokenBreakdown: dissected.tokenBreakdown,
      zoneItems: dissected.zoneItems,
    });

    if (captureLocalDevText) {
      collector.localDevInvocationDetails.push({
        invocationIndex: invIndex,
        purpose: meta.context?.purpose ?? 'generation',
        ...(dissected.systemPromptText !== undefined ? { systemPromptText: dissected.systemPromptText } : {}),
        blocks: dissected.localDevBlocks,
      });
    }
  } catch {
    // Optional metadata can contain getters or malformed provider data. Usage
    // observation must never change a normal response into a product failure.
  }
}

function buildExtendedUsageSnapshot(collector: Collector, ended: number): AskExtendedUsageObservation {
  const baseTokens = summarizeTokens(collector);
  const total = Math.max(0, ended - collector.startedAt);
  const phases: Partial<Record<AskStage, number>> = {};
  for (const [stage, intervals] of Object.entries(collector.phases) as Array<[AskStage, Interval[]]>) {
    phases[stage] = Number(wallTime(intervals, ended).toFixed(1));
  }
  const cachedInputTokens = collector.cachedInput.observed > 0 ? collector.cachedInput.total : undefined;
  const cacheCreationTokens = collector.cacheCreation.observed > 0 ? collector.cacheCreation.total : undefined;
  const reasoningTokens = collector.reasoning.observed > 0 ? collector.reasoning.total : undefined;
  const cacheHitRatio =
    cachedInputTokens !== undefined && baseTokens.inputTokens !== undefined && baseTokens.inputTokens > 0
      ? Number((cachedInputTokens / baseTokens.inputTokens).toFixed(4))
      : undefined;

  return {
    tokens: {
      ...baseTokens,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
    },
    calls: { ...collector.calls },
    latencyMs: {
      total,
      generation: Math.min(total, wallTime(collector.intervals.generation, ended)),
      rerank: Math.min(total, wallTime(collector.intervals.rerank, ended)),
      phases,
    },
    providerCompactionDetected: collector.providerCompactionDetected,
    invocations: collector.invocations.map(inv => ({
      ...inv,
      toolNames: [...inv.toolNames],
      tokenBreakdown: { ...inv.tokenBreakdown },
      zoneItems: inv.zoneItems.map(item => ({ ...item })),
    })),
  };
}

function recordCompletedAskTelemetry(
  collector: Collector,
  status: number,
  extended: AskExtendedUsageObservation
): void {
  // Only persist requests that attached Ask metadata or executed a provider generation call.
  if (!collector.metadata && extended.invocations.length === 0) return;

  const tenantId = collector.metadata?.tenantId ?? 'local-dev';
  const corpusId = collector.metadata?.corpusId ?? 'default';
  const requestId = collector.metadata?.requestId ?? `ask-${Date.now().toString(36)}`;
  const sessionId = collector.metadata?.sessionId?.trim() || `ask-${corpusId}`;
  const model =
    collector.metadata?.model
    ?? extended.invocations.find(i => i.model)?.model
    ?? 'unknown-model';

  // Detect Zone 1 system prompt KV-cache prefix drift across requests within the same Ask session.
  const primaryInvocation =
    extended.invocations.find(i => i.purpose === 'answer' || i.purpose === 'scoped_agent_step')
    ?? extended.invocations.find(i => i.systemPromptHash);
  const currentSystemPromptHash = primaryInvocation?.systemPromptHash;
  const scopeKey = `${tenantId}:${corpusId}:${sessionId}`;
  const previousSystemPromptHash = lastSystemPromptHashByScope.get(scopeKey);
  const prefixDriftDetected = Boolean(
    currentSystemPromptHash
    && previousSystemPromptHash
    && currentSystemPromptHash !== previousSystemPromptHash
  );
  if (currentSystemPromptHash) {
    lastSystemPromptHashByScope.set(scopeKey, currentSystemPromptHash);
    if (lastSystemPromptHashByScope.size > 500) {
      const oldestKey = lastSystemPromptHashByScope.keys().next().value;
      if (oldestKey) lastSystemPromptHashByScope.delete(oldestKey);
    }
  }

  const recordId = `ask-obs-${requestId}-${Date.now().toString(36)}`;
  const record: ObservedAskRecord = {
    id: recordId,
    requestId,
    sessionId,
    tenantId,
    corpusId,
    route: collector.metadata?.route ?? 'ask',
    model,
    executionMode: collector.metadata?.executionMode ?? 'sync',
    ...(collector.metadata?.publicationViewDigest
      ? { publicationViewDigest: collector.metadata.publicationViewDigest }
      : {}),
    timestamp: Date.now(),
    status,
    totalDurationMs: Math.round(extended.latencyMs.total),
    phasesMs: { ...extended.latencyMs.phases },
    calls: { ...extended.calls },
    tokens: { ...extended.tokens },
    evidenceChunkCount:
      collector.metadata?.evidenceChunkCount
      ?? extended.invocations.reduce((max, i) => Math.max(max, i.evidenceChunkCount), 0),
    ...(collector.metadata?.contextTokenBudget !== undefined
      ? { contextTokenBudget: collector.metadata.contextTokenBudget }
      : {}),
    prefixDriftDetected,
    ...(previousSystemPromptHash ? { previousSystemPromptHash } : {}),
    ...(currentSystemPromptHash ? { currentSystemPromptHash } : {}),
    invocations: extended.invocations,
  };

  telemetryLog.push(record);
  if (telemetryLog.length > MAX_OBSERVED_ASK_RECORDS) {
    const removed = telemetryLog.splice(0, telemetryLog.length - MAX_OBSERVED_ASK_RECORDS);
    for (const r of removed) localDevDetailsByRecordId.delete(r.id);
  }

  // Retain opt-in local-dev drill-down blocks ONLY outside production / authenticated modes.
  if (isLocalDevInspectionEnabled() && collector.localDevInvocationDetails.length > 0) {
    const previousSystemPromptText = prefixDriftDetected
      ? lastSystemPromptTextByScope.get(scopeKey)
      : undefined;
    const primaryDetail =
      collector.localDevInvocationDetails.find(d => d.purpose === 'answer' || d.purpose === 'scoped_agent_step')
      ?? collector.localDevInvocationDetails.find(d => d.systemPromptText);
    if (primaryDetail?.systemPromptText) {
      lastSystemPromptTextByScope.set(scopeKey, primaryDetail.systemPromptText);
      if (lastSystemPromptTextByScope.size > 500) {
        const oldestKey = lastSystemPromptTextByScope.keys().next().value;
        if (oldestKey) lastSystemPromptTextByScope.delete(oldestKey);
      }
    }
    const invocationsMap: Record<number, LocalDevInvocationDetail> = {};
    for (const detail of collector.localDevInvocationDetails) {
      invocationsMap[detail.invocationIndex] = detail;
    }
    localDevDetailsByRecordId.set(recordId, {
      recordId,
      ...(previousSystemPromptText !== undefined ? { previousSystemPromptText } : {}),
      invocations: invocationsMap,
    });
    if (localDevDetailsByRecordId.size > MAX_LOCAL_DEV_DETAIL_RECORDS) {
      const oldestRecordId = localDevDetailsByRecordId.keys().next().value;
      if (oldestRecordId) localDevDetailsByRecordId.delete(oldestRecordId);
    }
  }
}

async function rawProviderPayload(response: Response): Promise<unknown> {
  if (!response.ok) return undefined;
  const reader = response.clone().body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 128 * 1024) { void reader.cancel().catch(() => {}); return undefined; }
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { return undefined; }
  finally { reader.releaseLock(); }
}
function summarizeTokens(collector: Collector): EvalTokenObservation {
  const calls = collector.calls.generation;
  if (collector.input.observed === calls && collector.output.observed === calls) {
    return { measurement: 'provider', inputTokens: collector.input.total, outputTokens: collector.output.total };
  }
  if (!collector.input.observed && !collector.output.observed) return { measurement: 'unavailable' };
  return { measurement: 'partial', ...(collector.input.observed ? { inputTokens: collector.input.total } : {}),
    ...(collector.output.observed ? { outputTokens: collector.output.total } : {}) };
}
function wallTime(intervals: readonly Interval[], ended: number): number {
  const ordered = intervals.map(interval => ({ start: interval.start, end: Math.min(interval.end ?? ended, ended) }))
    .sort((left, right) => left.start - right.start);
  let total = 0, lastEnd = -Infinity;
  for (const interval of ordered) {
    total += Math.max(0, interval.end - Math.max(interval.start, lastEnd));
    lastEnd = Math.max(lastEnd, interval.end);
  }
  return total;
}
