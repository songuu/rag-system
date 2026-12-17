import { randomUUID } from 'node:crypto';
import {
  ContextCompressionError,
  type AgentMemorySnapshot,
  type CanonicalMessage,
  type CanonicalToolDefinition,
  type CompactionEpochRecord,
  type CompactionStrategy,
  type CompactionTriggerReason,
  type CompressionModelTransport,
  type CompressionSessionRecord,
  type ModelContextProfile,
  type StoredTranscriptMessage,
} from './types';
import type { ContextCompressionStore } from './store';
import { buildFiveZoneLayout, formatEpochSummaryBlock } from './prefix-layout';
import {
  appendCompactionTailPreservingPrefix,
  assertValidProviderMessageOrder,
  groupAtomicTurns,
  sanitizeForProviderDialect,
  sliceAtomicTailToBudget,
} from './role-ordering';
import {
  buildCompactionTailPrompt,
  parseStructuredMemoryFromSummary,
  SUMMARY_SCHEMA_VERSION,
  validateCompactionSummaryOutput,
} from './summary-prompt';
import {
  computeWindowBudgetThreshold,
  estimateMessageTokens,
  estimateTextTokensHeuristic,
  estimateToolDefinitionsTokens,
} from './token-budget';
import {
  computeCacheAwareCostMicroUsd,
  computeCacheHitRatio,
} from './usage-normalizer';
import {
  dissectCallTiming,
  dissectRequestTokens,
} from './context-insights';

export interface CompactionExecutionOptions {
  store: ContextCompressionStore;
  transport: CompressionModelTransport;
  session: CompressionSessionRecord;
  profile: ModelContextProfile;
  /** Optional fallback profile used for failover rolling shrink (e.g., 1M -> 256k). */
  fallbackProfile?: ModelContextProfile;
  tools: readonly CanonicalToolDefinition[];
  activeMessages: readonly StoredTranscriptMessage[];
  triggerReason: CompactionTriggerReason;
  /** Optional explicit strategy override (defaults to `in_prefix_append`, or `rolling_chunk` for failover). */
  preferredStrategy?: CompactionStrategy;
  priority?: 'interactive' | 'background';
  maxRetries?: number;
  baseBackoffMs?: number;
  maxSummaryWords?: number;
  maxSummaryTokens?: number;
  exportMemorySnapshot?: boolean;
  /** Token estimate of the incoming user turn waiting to be sent after compaction (used by degraded tail-slicer). */
  incomingTurnTokens?: number;
  previousResponseId?: string | null;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface CompactionExecutionResult {
  session: CompressionSessionRecord;
  epoch: CompactionEpochRecord;
  memorySnapshot?: AgentMemorySnapshot;
  rollingPassesExecuted: number;
  degraded: boolean;
}

export async function executeCompaction(
  options: CompactionExecutionOptions
): Promise<CompactionExecutionResult> {
  options.signal?.throwIfAborted();
  const nowFn = options.now ?? (() => Date.now());
  const sleepFn = options.sleep ?? defaultAbortableSleep;
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 120);

  const strategy: CompactionStrategy =
    options.preferredStrategy
    ?? (options.triggerReason === 'failover_rolling'
      ? 'rolling_chunk'
      : options.triggerReason === 'provider_server_compaction'
      ? 'server_compaction_bridge'
      : 'in_prefix_append');

  if (strategy === 'fallback_tail_slice') {
    return commitDegradedTailSlice(options, 1, 'Explicit degraded tail-slice requested.', nowFn);
  }

  if (strategy === 'rolling_chunk') {
    const targetProfile = options.fallbackProfile ?? options.profile;
    return runRollingChunkWithFallback(
      options,
      targetProfile,
      maxRetries,
      baseBackoffMs,
      nowFn,
      sleepFn
    );
  }

  if (strategy === 'server_compaction_bridge') {
    return runServerCompactionBridge(options, maxRetries, baseBackoffMs, nowFn, sleepFn);
  }

  // Default primary path: in_prefix_append (100% prefix KV-cache hit!)
  return runInPrefixAppendWithResilience(options, maxRetries, baseBackoffMs, nowFn, sleepFn);
}

/**
 * Strategy 1: Append compaction prompt at the tail of the current conversation so
 * Zones 0..3 remain byte-identical and hit the provider's prefix KV cache!
 */
async function runInPrefixAppendWithResilience(
  options: CompactionExecutionOptions,
  maxRetries: number,
  baseBackoffMs: number,
  nowFn: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
): Promise<CompactionExecutionResult> {
  const startedAt = nowFn();
  const layout = buildFiveZoneLayout({
    dialect: options.profile.dialect,
    systemPrompt: options.session.systemPrompt,
    tools: options.tools,
    activeSummary: options.session.activeSummary,
    activeEpochSeq: options.session.activeEpochSeq,
    activeTranscript: options.activeMessages,
    volatileTail: [],
  });

  const maxSummaryTokens = Math.min(
    options.maxSummaryTokens ?? 800,
    Math.max(128, options.profile.summaryReserveTokens - 200)
  );
  const tailPrompt = buildCompactionTailPrompt({
    mode: 'in_prefix_append',
    maxSummaryWords: options.maxSummaryWords ?? Math.round(maxSummaryTokens * 0.75),
    maxSummaryTokens,
  });

  // Preserve Zones 0..3 byte-for-byte; only append the tail compaction prompt.
  const requestMessages = appendCompactionTailPreservingPrefix(
    layout.messages,
    tailPrompt,
    options.profile.dialect
  );

  let attempt = 0;
  let lastError: unknown;

  while (attempt <= maxRetries) {
    options.signal?.throwIfAborted();
    attempt += 1;
    try {
      const response = await options.transport.complete({
        profile: options.profile,
        messages: requestMessages,
        tools: layout.zone0Tools,
        maxOutputTokens: Math.min(options.profile.maxOutputTokens, maxSummaryTokens + 128),
        temperature: 0.2,
        priority: options.priority ?? 'interactive',
        operation: 'context_compaction:in_prefix_append',
        signal: options.signal,
      });

      const validation = validateCompactionSummaryOutput(response.text, {
        maxSummaryTokens,
        stopReason: response.stopReason,
      });
      if (!validation.valid) {
        throw new ContextCompressionError(
          'COMPACTION_INVALID_OUTPUT',
          validation.reason ?? 'Invalid compaction summary output.',
          { status: 502, retryable: true }
        );
      }

      const effectiveProfile = response.servedByProfile ?? options.profile;
      const costMicroUsd = computeCacheAwareCostMicroUsd(
        response.usage,
        effectiveProfile.kvCache
      );
      const startSeq =
        options.activeMessages[0]?.seq ?? options.session.activeWindowStartSeq;
      const endSeq =
        options.activeMessages[options.activeMessages.length - 1]?.seq
        ?? Math.max(startSeq, options.session.activeWindowStartSeq);
      const completedAt = nowFn();

      const epoch: CompactionEpochRecord = {
        epochSeq: options.session.activeEpochSeq,
        status: 'completed',
        triggerReason: options.triggerReason,
        strategy: 'in_prefix_append',
        startMessageSeq: startSeq,
        endMessageSeq: endSeq,
        carriedTailFromSeq: null,
        summaryText: validation.normalizedText,
        summaryTokens: validation.estimatedTokens,
        summarySchemaVersion: SUMMARY_SCHEMA_VERSION,
        sourceProvider: effectiveProfile.provider,
        sourceModel: effectiveProfile.modelName,
        compactionPromptTokens: response.usage.inputTokens ?? null,
        compactionCachedTokens: response.usage.cachedInputTokens ?? null,
        compactionOutputTokens: response.usage.outputTokens ?? null,
        compactionCostMicroUsd: costMicroUsd,
        attemptCount: attempt,
        idempotencyKey: `compact:${options.session.scope.conversationId}:e${options.session.activeEpochSeq}:r${options.session.revision}`,
        createdAt: startedAt,
        completedAt,
      };

      const memorySnapshot =
        options.exportMemorySnapshot || options.triggerReason === 'idle_cache_ttl'
          ? buildMemorySnapshot(options.session, epoch, validation.normalizedText, completedAt)
          : undefined;

      const committed = await options.store.commitCompactionEpoch({
        scope: options.session.scope,
        expectedRevision: options.session.revision,
        epoch,
        nextActiveSummary: validation.normalizedText,
        nextActiveWindowStartSeq: endSeq + 1,
        ...(response.servedByProfile
          ? {
              nextProfile: {
                profileId: response.servedByProfile.id,
                modelProvider: response.servedByProfile.provider,
                modelName: response.servedByProfile.modelName,
                dialect: response.servedByProfile.dialect,
              },
            }
          : {}),
        ...(memorySnapshot ? { memorySnapshot } : {}),
        totalsDelta: {
          providerCalls: 1,
          inputTokens: response.usage.inputTokens ?? 0,
          cachedInputTokens: response.usage.cachedInputTokens ?? 0,
          outputTokens: response.usage.outputTokens ?? 0,
          costMicroUsd,
        },
        now: completedAt,
      });

      const compThreshold = computeWindowBudgetThreshold(
        effectiveProfile,
        options.session.emaSampleCount
      );
      await options.store.recordRequestTelemetry?.(options.session.scope, {
        id: `req-cmp-${randomUUID().slice(0, 10)}`,
        conversationId: options.session.scope.conversationId,
        profileId: effectiveProfile.id,
        provider: effectiveProfile.provider,
        modelName: effectiveProfile.modelName,
        epochSeq: epoch.epochSeq,
        turnNumber: Math.max(1, options.session.totals.providerCalls + 1),
        stepIndex: 0,
        operation: 'context_compaction:in_prefix_append',
        timestamp: completedAt,
        windowLimitTokens: effectiveProfile.contextWindowTokens,
        triggerThresholdTokens: compThreshold.triggerThresholdTokens,
        inputTokens: response.usage.inputTokens ?? 0,
        cachedInputTokens: response.usage.cachedInputTokens ?? 0,
        outputTokens: response.usage.outputTokens ?? 0,
        reasoningTokens: response.usage.reasoningTokens ?? 0,
        cacheHitRatio: computeCacheHitRatio(
          response.usage.inputTokens,
          response.usage.cachedInputTokens
        ),
        costMicroUsd,
        latencyMs: response.latencyMs,
        tokenBreakdown: dissectRequestTokens({
          tools: layout.zone0Tools,
          messages: requestMessages,
          providerInputTokens: response.usage.inputTokens,
          providerOutputTokens: response.usage.outputTokens,
          providerReasoningTokens: response.usage.reasoningTokens,
          assistantReplyText: validation.normalizedText,
        }),
        latencyBreakdownMs: dissectCallTiming({
          providerLatencyMs: response.latencyMs,
          toolExecMs: 0,
          overheadMs: Math.max(1, completedAt - startedAt - response.latencyMs),
          outputTokens: response.usage.outputTokens ?? 0,
          reasoningTokens: response.usage.reasoningTokens ?? 0,
          hasToolCalls: false,
        }),
        toolNamesCalled: [],
        isCompactionCall: true,
        compactionStrategy: 'in_prefix_append',
        messageCountInRequest: requestMessages.length,
      });

      const beforeTokens =
        response.usage.inputTokens
        ?? options.activeMessages.reduce((s, m) => s + m.estimatedTokens, 0);
      await options.store.recordContextEvent?.(options.session.scope, {
        id: `ev-cmp-${randomUUID().slice(0, 10)}`,
        conversationId: options.session.scope.conversationId,
        epochSeq: epoch.epochSeq,
        kind:
          options.triggerReason === 'idle_cache_ttl'
            ? 'idle_ttl_compaction'
            : 'compaction',
        strategy: 'in_prefix_append',
        beforeTokens,
        afterTokens: validation.estimatedTokens,
        deltaTokens: validation.estimatedTokens - beforeTokens,
        cacheHitRatio: computeCacheHitRatio(
          response.usage.inputTokens,
          response.usage.cachedInputTokens
        ),
        detail: `前缀追加压缩 Epoch #${epoch.epochSeq}（${beforeTokens} → ${validation.estimatedTokens} tok）`,
        timestamp: completedAt,
      });

      return {
        session: committed.session,
        epoch: committed.epoch,
        ...(memorySnapshot ? { memorySnapshot } : {}),
        rollingPassesExecuted: 1,
        degraded: false,
      };
    } catch (error) {
      lastError = error;
      if (isAbortError(error, options.signal)) {
        throw error;
      }

      // Escalate immediately if context actually exceeded window -> rolling shrink!
      if (
        error instanceof ContextCompressionError
        && error.code === 'CONTEXT_LENGTH_EXCEEDED'
      ) {
        return runRollingChunkWithFallback(
          { ...options, triggerReason: 'provider_context_exceeded' },
          options.profile,
          maxRetries,
          baseBackoffMs,
          nowFn,
          sleepFn
        );
      }

      // Escalate immediately on billing/quota error when a failover profile exists -> rolling shrink on fallback!
      if (
        error instanceof ContextCompressionError
        && error.code === 'PROVIDER_BILLING_OR_QUOTA'
        && options.fallbackProfile
      ) {
        return runRollingChunkWithFallback(
          { ...options, triggerReason: 'failover_rolling' },
          options.fallbackProfile,
          maxRetries,
          baseBackoffMs,
          nowFn,
          sleepFn
        );
      }

      if (error instanceof ContextCompressionError && error.code === 'CAS_CONFLICT') {
        throw error;
      }

      if (attempt <= maxRetries) {
        await sleepFn(baseBackoffMs * 2 ** (attempt - 1), options.signal);
      }
    }
  }

  // Retries exhausted -> gracefully degrade to role-valid atomic tail slice!
  return commitDegradedTailSlice(
    options,
    attempt,
    lastError instanceof Error ? lastError.message : 'Compaction failed after retries.',
    nowFn
  );
}

/**
 * Strategy 2: OpenAI Responses API server-side compaction bridge.
 * After detecting opaque server-side compaction, issues a lightweight summary prompt
 * on the same thread so we own a portable, auditable plaintext summary locally.
 */
async function runServerCompactionBridge(
  options: CompactionExecutionOptions,
  maxRetries: number,
  baseBackoffMs: number,
  nowFn: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
): Promise<CompactionExecutionResult> {
  const startedAt = nowFn();
  const maxSummaryTokens = Math.min(
    options.maxSummaryTokens ?? 800,
    Math.max(128, options.profile.summaryReserveTokens - 128)
  );
  const bridgePrompt = buildCompactionTailPrompt({
    mode: 'server_compaction_bridge',
    maxSummaryWords: options.maxSummaryWords ?? Math.round(maxSummaryTokens * 0.75),
    maxSummaryTokens,
  });

  const bridgeMessages: CanonicalMessage[] = [
    { role: 'system', content: options.session.systemPrompt },
    { role: 'user', content: bridgePrompt },
  ];

  let attempt = 0;
  let lastError: unknown;

  while (attempt <= maxRetries) {
    options.signal?.throwIfAborted();
    attempt += 1;
    try {
      const response = await options.transport.complete({
        profile: options.profile,
        messages: bridgeMessages,
        tools: options.tools.slice(),
        maxOutputTokens: Math.min(options.profile.maxOutputTokens, maxSummaryTokens + 128),
        temperature: 0.2,
        previousResponseId: options.previousResponseId ?? options.session.lastProviderResponseId,
        priority: options.priority ?? 'interactive',
        operation: 'context_compaction:server_compaction_bridge',
        signal: options.signal,
      });

      const validation = validateCompactionSummaryOutput(response.text, {
        maxSummaryTokens,
        stopReason: response.stopReason,
      });
      if (!validation.valid) {
        throw new ContextCompressionError(
          'COMPACTION_INVALID_OUTPUT',
          validation.reason ?? 'Invalid bridge summary output.',
          { status: 502, retryable: true }
        );
      }

      const costMicroUsd = computeCacheAwareCostMicroUsd(
        response.usage,
        options.profile.kvCache
      );
      const startSeq =
        options.activeMessages[0]?.seq ?? options.session.activeWindowStartSeq;
      const endSeq =
        options.activeMessages[options.activeMessages.length - 1]?.seq
        ?? Math.max(startSeq, options.session.activeWindowStartSeq);
      const completedAt = nowFn();

      const epoch: CompactionEpochRecord = {
        epochSeq: options.session.activeEpochSeq,
        status: 'completed',
        triggerReason: 'provider_server_compaction',
        strategy: 'server_compaction_bridge',
        startMessageSeq: startSeq,
        endMessageSeq: endSeq,
        carriedTailFromSeq: null,
        summaryText: validation.normalizedText,
        summaryTokens: validation.estimatedTokens,
        summarySchemaVersion: SUMMARY_SCHEMA_VERSION,
        sourceProvider: options.profile.provider,
        sourceModel: options.profile.modelName,
        compactionPromptTokens: response.usage.inputTokens ?? null,
        compactionCachedTokens: response.usage.cachedInputTokens ?? null,
        compactionOutputTokens: response.usage.outputTokens ?? null,
        compactionCostMicroUsd: costMicroUsd,
        attemptCount: attempt,
        idempotencyKey: `bridge:${options.session.scope.conversationId}:e${options.session.activeEpochSeq}:r${options.session.revision}`,
        createdAt: startedAt,
        completedAt,
      };

      const memorySnapshot = buildMemorySnapshot(
        options.session,
        epoch,
        validation.normalizedText,
        completedAt
      );

      const committed = await options.store.commitCompactionEpoch({
        scope: options.session.scope,
        expectedRevision: options.session.revision,
        epoch,
        nextActiveSummary: validation.normalizedText,
        nextActiveWindowStartSeq: endSeq + 1,
        memorySnapshot,
        totalsDelta: {
          providerCalls: 1,
          inputTokens: response.usage.inputTokens ?? 0,
          cachedInputTokens: response.usage.cachedInputTokens ?? 0,
          outputTokens: response.usage.outputTokens ?? 0,
          costMicroUsd,
        },
        now: completedAt,
      });

      await options.store.recordContextEvent?.(options.session.scope, {
        id: `ev-bridge-${randomUUID().slice(0, 10)}`,
        conversationId: options.session.scope.conversationId,
        epochSeq: epoch.epochSeq,
        kind: 'server_compaction_bridge',
        strategy: 'server_compaction_bridge',
        beforeTokens: response.usage.inputTokens ?? 0,
        afterTokens: validation.estimatedTokens,
        deltaTokens: validation.estimatedTokens - (response.usage.inputTokens ?? 0),
        cacheHitRatio: computeCacheHitRatio(
          response.usage.inputTokens,
          response.usage.cachedInputTokens
        ),
        detail: `Responses 服务端黑盒压缩明文桥接（摘要 ${validation.estimatedTokens} tok）`,
        timestamp: completedAt,
      });

      return {
        session: committed.session,
        epoch: committed.epoch,
        memorySnapshot,
        rollingPassesExecuted: 1,
        degraded: false,
      };
    } catch (error) {
      lastError = error;
      if (isAbortError(error, options.signal)) throw error;
      if (error instanceof ContextCompressionError && error.code === 'CAS_CONFLICT') throw error;
      if (attempt <= maxRetries) {
        await sleepFn(baseBackoffMs * 2 ** (attempt - 1), options.signal);
      }
    }
  }

  return commitDegradedTailSlice(
    options,
    attempt,
    lastError instanceof Error ? lastError.message : 'Server compaction bridge failed.',
    nowFn
  );
}

/**
 * Strategy 3: Rolling staged compression (`[a, b, c, d] -> [ab, c, d] -> [abc, d]`).
 * Essential when failing over from a large context model (e.g. 1M) to a smaller fallback
 * model (e.g. 256k), or recovering from an unexpected `context_length_exceeded`.
 */
async function runRollingChunkWithFallback(
  options: CompactionExecutionOptions,
  targetProfile: ModelContextProfile,
  maxRetries: number,
  baseBackoffMs: number,
  nowFn: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
): Promise<CompactionExecutionResult> {
  const startedAt = nowFn();
  const threshold = computeWindowBudgetThreshold(targetProfile, options.session.emaSampleCount);
  const maxSummaryTokens = Math.min(
    options.maxSummaryTokens ?? 600,
    Math.max(128, Math.floor(targetProfile.summaryReserveTokens * 0.8))
  );
  const systemTokens = estimateTextTokensHeuristic(options.session.systemPrompt) + 32;
  const chunkInputBudget = Math.max(
    180,
    Math.floor((threshold.usableWindowTokens - systemTokens) * 0.65)
  );
  // Stop rolling once `[runningSummary, ...remainingGroups]` fits cleanly inside 65% of trigger threshold.
  const targetFitBudget = Math.max(
    180,
    Math.floor(threshold.triggerThresholdTokens * 0.65) - systemTokens
  );

  const canonicalActive: CanonicalMessage[] = options.activeMessages.map(m => ({
    role: m.role,
    content: m.content,
    ...(m.toolCalls ? { toolCalls: m.toolCalls.map(tc => ({ ...tc })) } : {}),
    ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    ...(m.toolName ? { toolName: m.toolName } : {}),
    meta: { seq: m.seq, turnGroupId: m.turnGroupId },
  }));

  const sanitized = sanitizeForProviderDialect(canonicalActive, targetProfile.dialect, {
    repairDanglingToolCalls: true,
  });
  const bodyMessages = sanitized.messages.filter(m => m.role !== 'system');
  let remainingGroups = groupAtomicTurns(bodyMessages);

  let runningSummary = options.session.activeSummary;
  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;
  let totalCostMicroUsd = 0;
  let totalProviderCalls = 0;
  let passesExecuted = 0;
  let lastError: unknown;

  const maxPasses = Math.max(4, remainingGroups.length + 2);

  while (remainingGroups.length > 0 && passesExecuted < maxPasses) {
    const remainingTokens = remainingGroups.reduce(
      (sum, g) => sum + g.messages.reduce((s, m) => s + estimateMessageTokens(m), 0),
      0
    );
    const currentSummaryTokens = runningSummary
      ? estimateTextTokensHeuristic(runningSummary) + 32
      : 0;

    // After at least 1 pass, if `[runningSummary, ...remainingGroups]` already fits comfortably
    // in targetProfile, preserve remaining tail groups verbatim (exact `[ab, c, d]` / `[abc, d]` behavior!).
    if (passesExecuted > 0 && currentSummaryTokens + remainingTokens <= targetFitBudget) {
      break;
    }

    // Greedily pack leading atomic groups into this chunk (at least 1 group per pass).
    const availableForChunk = Math.max(120, chunkInputBudget - currentSummaryTokens);
    const chunkGroups: typeof remainingGroups = [];
    let chunkTokens = 0;

    for (const group of remainingGroups) {
      const groupTokens = group.messages.reduce((s, m) => s + estimateMessageTokens(m), 0);
      if (chunkGroups.length === 0) {
        chunkGroups.push(group);
        chunkTokens += groupTokens;
        continue;
      }
      if (chunkTokens + groupTokens <= availableForChunk) {
        chunkGroups.push(group);
        chunkTokens += groupTokens;
      } else {
        break;
      }
    }

    // Clip single oversized message inside chunkGroups[0] if one message alone exceeds chunk budget.
    const chunkMessages = chunkGroups
      .flatMap(g => g.messages)
      .map(msg => clipOversizedMessageForRolling(msg, Math.max(120, Math.floor(availableForChunk * 0.85))));

    passesExecuted += 1;
    const chunkPrompt = buildCompactionTailPrompt({
      mode: 'rolling_chunk',
      maxSummaryWords: Math.round(maxSummaryTokens * 0.75),
      maxSummaryTokens,
      chunkIndex: passesExecuted,
      totalChunks: Math.max(passesExecuted, passesExecuted + Math.ceil((remainingGroups.length - chunkGroups.length) / Math.max(1, chunkGroups.length))),
    });

    const leadingSystem: CanonicalMessage[] = [
      {
        role: 'system',
        content: runningSummary
          ? `${options.session.systemPrompt}\n\n${formatEpochSummaryBlock(runningSummary, options.session.activeEpochSeq)}`
          : options.session.systemPrompt,
      },
    ];
    const sanitizedChunk = sanitizeForProviderDialect(
      [...leadingSystem, ...chunkMessages],
      targetProfile.dialect,
      { repairDanglingToolCalls: true }
    );
    const passMessages = appendCompactionTailPreservingPrefix(
      sanitizedChunk.messages,
      chunkPrompt,
      targetProfile.dialect
    );

    let passSuccess = false;
    let attempt = 0;
    while (attempt <= maxRetries) {
      options.signal?.throwIfAborted();
      attempt += 1;
      try {
        const resp = await options.transport.complete({
          profile: targetProfile,
          messages: passMessages,
          tools: [],
          maxOutputTokens: Math.min(targetProfile.maxOutputTokens, maxSummaryTokens + 96),
          temperature: 0.2,
          priority: options.priority ?? 'interactive',
          operation: `context_compaction:rolling_chunk:${passesExecuted}`,
          signal: options.signal,
        });
        const validation = validateCompactionSummaryOutput(resp.text, {
          maxSummaryTokens,
          stopReason: resp.stopReason,
        });
        if (!validation.valid) {
          throw new ContextCompressionError(
            'COMPACTION_INVALID_OUTPUT',
            validation.reason ?? 'Invalid rolling chunk summary.',
            { status: 502, retryable: true }
          );
        }

        runningSummary = validation.normalizedText;
        totalProviderCalls += 1;
        totalPromptTokens += resp.usage.inputTokens ?? 0;
        totalCachedTokens += resp.usage.cachedInputTokens ?? 0;
        totalOutputTokens += resp.usage.outputTokens ?? 0;
        totalCostMicroUsd += computeCacheAwareCostMicroUsd(resp.usage, targetProfile.kvCache);
        passSuccess = true;
        break;
      } catch (error) {
        lastError = error;
        if (isAbortError(error, options.signal)) throw error;
        if (attempt <= maxRetries) {
          await sleepFn(baseBackoffMs * 2 ** (attempt - 1), options.signal);
        }
      }
    }

    if (!passSuccess) {
      return commitDegradedTailSlice(
        { ...options, profile: targetProfile },
        passesExecuted,
        lastError instanceof Error ? lastError.message : 'Rolling chunk pass failed.',
        nowFn
      );
    }

    remainingGroups = remainingGroups.slice(chunkGroups.length);
  }

  const startSeq =
    options.activeMessages[0]?.seq ?? options.session.activeWindowStartSeq;
  const lastActiveSeq =
    options.activeMessages[options.activeMessages.length - 1]?.seq
    ?? Math.max(startSeq, options.session.activeWindowStartSeq);
  const firstRemainingSeq = remainingGroups[0]?.startSeq;
  const nextWindowStartSeq =
    firstRemainingSeq !== undefined ? firstRemainingSeq : lastActiveSeq + 1;
  const compactedEndSeq = Math.max(startSeq, nextWindowStartSeq - 1);
  const completedAt = nowFn();

  const finalSummary = runningSummary ?? '较早对话已完成滚动压缩，详见数据库归档记录。';
  const epoch: CompactionEpochRecord = {
    epochSeq: options.session.activeEpochSeq,
    status: 'completed',
    triggerReason: options.triggerReason,
    strategy: 'rolling_chunk',
    startMessageSeq: startSeq,
    endMessageSeq: compactedEndSeq,
    carriedTailFromSeq: firstRemainingSeq ?? null,
    summaryText: finalSummary,
    summaryTokens: estimateTextTokensHeuristic(finalSummary),
    summarySchemaVersion: SUMMARY_SCHEMA_VERSION,
    sourceProvider: targetProfile.provider,
    sourceModel: targetProfile.modelName,
    compactionPromptTokens: totalPromptTokens,
    compactionCachedTokens: totalCachedTokens,
    compactionOutputTokens: totalOutputTokens,
    compactionCostMicroUsd: totalCostMicroUsd,
    attemptCount: passesExecuted,
    idempotencyKey: `rolling:${options.session.scope.conversationId}:e${options.session.activeEpochSeq}:r${options.session.revision}`,
    createdAt: startedAt,
    completedAt,
  };

  const memorySnapshot = options.exportMemorySnapshot
    ? buildMemorySnapshot(options.session, epoch, finalSummary, completedAt)
    : undefined;

  const committed = await options.store.commitCompactionEpoch({
    scope: options.session.scope,
    expectedRevision: options.session.revision,
    epoch,
    nextActiveSummary: finalSummary,
    nextActiveWindowStartSeq: nextWindowStartSeq,
    nextProfile: {
      profileId: targetProfile.id,
      modelProvider: targetProfile.provider,
      modelName: targetProfile.modelName,
      dialect: targetProfile.dialect,
    },
    ...(memorySnapshot ? { memorySnapshot } : {}),
    totalsDelta: {
      providerCalls: totalProviderCalls,
      inputTokens: totalPromptTokens,
      cachedInputTokens: totalCachedTokens,
      outputTokens: totalOutputTokens,
      costMicroUsd: totalCostMicroUsd,
    },
    now: completedAt,
  });

  await options.store.recordRequestTelemetry?.(options.session.scope, {
    id: `req-roll-${randomUUID().slice(0, 10)}`,
    conversationId: options.session.scope.conversationId,
    profileId: targetProfile.id,
    provider: targetProfile.provider,
    modelName: targetProfile.modelName,
    epochSeq: epoch.epochSeq,
    turnNumber: Math.max(1, options.session.totals.providerCalls + 1),
    stepIndex: 0,
    operation: 'context_compaction:rolling_chunk',
    timestamp: completedAt,
    windowLimitTokens: targetProfile.contextWindowTokens,
    triggerThresholdTokens: threshold.triggerThresholdTokens,
    inputTokens: totalPromptTokens,
    cachedInputTokens: totalCachedTokens,
    outputTokens: totalOutputTokens,
    reasoningTokens: 0,
    cacheHitRatio: computeCacheHitRatio(totalPromptTokens, totalCachedTokens),
    costMicroUsd: totalCostMicroUsd,
    latencyMs: Math.max(20, completedAt - startedAt),
    tokenBreakdown: {
      system_prompt: systemTokens,
      tool_definitions: 0,
      epoch_summary: epoch.summaryTokens,
      injected_context: 0,
      user_messages: Math.max(0, totalPromptTokens - systemTokens - epoch.summaryTokens),
      tool_calls_and_results: 0,
      model_thinking: 0,
      model_reply: totalOutputTokens,
      unattributed: 0,
    },
    latencyBreakdownMs: dissectCallTiming({
      providerLatencyMs: Math.max(20, completedAt - startedAt),
      toolExecMs: 0,
      overheadMs: 8,
      outputTokens: totalOutputTokens,
      reasoningTokens: 0,
      hasToolCalls: false,
    }),
    toolNamesCalled: [],
    isCompactionCall: true,
    compactionStrategy: 'rolling_chunk',
    messageCountInRequest: options.activeMessages.length,
  });

  await options.store.recordContextEvent?.(options.session.scope, {
    id: `ev-roll-${randomUUID().slice(0, 10)}`,
    conversationId: options.session.scope.conversationId,
    epochSeq: epoch.epochSeq,
    kind: 'failover_switch',
    strategy: 'rolling_chunk',
    beforeTokens: totalPromptTokens,
    afterTokens: epoch.summaryTokens,
    deltaTokens: epoch.summaryTokens - totalPromptTokens,
    cacheHitRatio: computeCacheHitRatio(totalPromptTokens, totalCachedTokens),
    detail: `Failover 滚动压缩（${passesExecuted} 轮合并 → ${targetProfile.id}）`,
    timestamp: completedAt,
  });

  return {
    session: committed.session,
    epoch: committed.epoch,
    ...(memorySnapshot ? { memorySnapshot } : {}),
    rollingPassesExecuted: passesExecuted,
    degraded: false,
  };
}

/**
 * Strategy 4: Transactional fallback degradation (`fallback_tail_slice`).
 * Keeps the newest role-valid atomic turn groups fitting within 45% of usable window
 * and records an explicit archive notice so the user never receives `context_exceeded`.
 */
async function commitDegradedTailSlice(
  options: CompactionExecutionOptions,
  attemptCount: number,
  reason: string,
  nowFn: () => number
): Promise<CompactionExecutionResult> {
  const completedAt = nowFn();
  const threshold = computeWindowBudgetThreshold(options.profile, options.session.emaSampleCount);

  const baseNoticeHeader = [
    `[系统降级提示：上下文摘要服务暂时不可用（${reason}），较早历史已安全归档在数据库中。]`,
    '如需核查较早讨论的细节，请调用 search_conversation_history 工具检索完整原始对话。',
  ].join('\n');

  // Account for ALL fixed overheads (Zone 0 tools + Zone 1 system + Zone 2 notice + incoming turn)
  // so that even under a 100% permanent compaction outage, the next turn NEVER hits context_exceeded!
  const fixedOverheadTokens =
    estimateToolDefinitionsTokens(options.tools)
    + estimateTextTokensHeuristic(options.session.systemPrompt)
    + estimateTextTokensHeuristic(baseNoticeHeader)
    + (options.incomingTurnTokens ?? 0)
    + 96;

  const remainingUsableBudget = Math.max(
    0,
    Math.floor((threshold.triggerThresholdTokens - fixedOverheadTokens) * 0.6)
  );

  const canonicalActive: CanonicalMessage[] = options.activeMessages.map(m => ({
    role: m.role,
    content: m.content,
    ...(m.toolCalls ? { toolCalls: m.toolCalls.map(tc => ({ ...tc })) } : {}),
    ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    ...(m.toolName ? { toolName: m.toolName } : {}),
    meta: { seq: m.seq, turnGroupId: m.turnGroupId },
  }));

  let keptMessages: CanonicalMessage[] = [];
  let keptGroups = 0;
  let droppedGroups = canonicalActive.length;

  if (remainingUsableBudget >= 80 && canonicalActive.length > 0) {
    const sliced = sliceAtomicTailToBudget(
      canonicalActive,
      remainingUsableBudget,
      estimateMessageTokens,
      options.profile.dialect
    );
    const keptTokens = sliced.keptMessages.reduce((s, m) => s + estimateMessageTokens(m), 0);
    // Only retain tail messages if they strictly fit inside remainingUsableBudget (never risk overflow!).
    if (keptTokens <= remainingUsableBudget) {
      keptMessages = sliced.keptMessages;
      keptGroups = sliced.keptGroups;
      droppedGroups = sliced.droppedGroups;
    } else {
      keptGroups = 0;
      droppedGroups = sliced.keptGroups + sliced.droppedGroups;
    }
  }

  // Validate that the kept tail is 100% role-order compliant with the target dialect.
  if (keptMessages.length > 0) {
    assertValidProviderMessageOrder(
      [{ role: 'system', content: options.session.systemPrompt }, ...keptMessages],
      options.profile.dialect
    );
  }

  const startSeq =
    options.activeMessages[0]?.seq ?? options.session.activeWindowStartSeq;
  const lastActiveSeq =
    options.activeMessages[options.activeMessages.length - 1]?.seq
    ?? Math.max(startSeq, options.session.activeWindowStartSeq);
  const firstKeptSeq = keptMessages.find(m => m.meta?.seq !== undefined)?.meta?.seq;
  const nextWindowStartSeq = firstKeptSeq ?? lastActiveSeq + 1;

  // Only carry prior summary text if enough headroom remains after fixed overhead + kept tail.
  const keptTailTokens = keptMessages.reduce((s, m) => s + estimateMessageTokens(m), 0);
  const priorSummaryBudgetChars =
    threshold.triggerThresholdTokens - fixedOverheadTokens - keptTailTokens > 300 ? 400 : 0;

  const degradedNotice = [
    `[系统降级提示：上下文摘要服务暂时不可用（${reason}），已自动保留最近 ${keptGroups} 组完整对话，较早 ${droppedGroups} 组历史已安全归档在数据库中。]`,
    '如需核查较早讨论的细节，请调用 search_conversation_history 工具检索完整原始对话。',
    ...(options.session.activeSummary && priorSummaryBudgetChars > 0
      ? ['', '先前已保存的旧轮次摘要：', options.session.activeSummary.slice(0, priorSummaryBudgetChars)]
      : []),
  ].join('\n');

  const epoch: CompactionEpochRecord = {
    epochSeq: options.session.activeEpochSeq,
    status: 'degraded_truncated',
    triggerReason: options.triggerReason,
    strategy: 'fallback_tail_slice',
    startMessageSeq: startSeq,
    endMessageSeq: Math.max(startSeq, nextWindowStartSeq - 1),
    carriedTailFromSeq: firstKeptSeq ?? null,
    summaryText: degradedNotice,
    summaryTokens: estimateTextTokensHeuristic(degradedNotice),
    summarySchemaVersion: SUMMARY_SCHEMA_VERSION,
    sourceProvider: options.profile.provider,
    sourceModel: options.profile.modelName,
    compactionPromptTokens: null,
    compactionCachedTokens: null,
    compactionOutputTokens: null,
    compactionCostMicroUsd: 0,
    attemptCount,
    idempotencyKey: `degraded:${options.session.scope.conversationId}:e${options.session.activeEpochSeq}:r${options.session.revision}`,
    createdAt: completedAt,
    completedAt,
    errorMessage: reason,
  };

  const committed = await options.store.commitCompactionEpoch({
    scope: options.session.scope,
    expectedRevision: options.session.revision,
    epoch,
    nextActiveSummary: degradedNotice,
    nextActiveWindowStartSeq: nextWindowStartSeq,
    now: completedAt,
  });

  const beforeEst = options.activeMessages.reduce((s, m) => s + m.estimatedTokens, 0);
  await options.store.recordContextEvent?.(options.session.scope, {
    id: `ev-deg-${randomUUID().slice(0, 10)}`,
    conversationId: options.session.scope.conversationId,
    epochSeq: epoch.epochSeq,
    kind: 'degraded_fallback',
    strategy: 'fallback_tail_slice',
    beforeTokens: beforeEst,
    afterTokens: keptTailTokens + epoch.summaryTokens,
    deltaTokens: keptTailTokens + epoch.summaryTokens - beforeEst,
    detail: `压缩降级切片（保留 ${keptGroups} 组、归档 ${droppedGroups} 组至 DB）`,
    timestamp: completedAt,
  });

  return {
    session: committed.session,
    epoch: committed.epoch,
    rollingPassesExecuted: 0,
    degraded: true,
  };
}

function buildMemorySnapshot(
  session: CompressionSessionRecord,
  epoch: CompactionEpochRecord,
  summaryText: string,
  createdAt: number
): AgentMemorySnapshot {
  return {
    id: `mem-${randomUUID().slice(0, 12)}`,
    conversationId: session.scope.conversationId,
    epochSeq: epoch.epochSeq,
    triggerReason: epoch.triggerReason,
    summaryText,
    structured: parseStructuredMemoryFromSummary(summaryText),
    createdAt,
  };
}

function clipOversizedMessageForRolling(
  msg: CanonicalMessage,
  maxTokens: number
): CanonicalMessage {
  const est = estimateMessageTokens(msg);
  if (est <= maxTokens || msg.content.length < 200) return msg;
  const keepChars = Math.max(120, Math.floor((msg.content.length * maxTokens) / est));
  const half = Math.floor(keepChars / 2);
  return {
    ...msg,
    content: `${msg.content.slice(0, half)}\n…[单条消息超长已安全裁剪，完整原文保存在数据库，可调用 search_conversation_history 查询]…\n${msg.content.slice(-half)}`,
  };
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof ContextCompressionError && error.code === 'ABORTED') return true;
  return error instanceof Error && error.name === 'AbortError';
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ContextCompressionError('ABORTED', 'Sleep aborted.', { status: 499 }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ContextCompressionError('ABORTED', 'Sleep aborted.', { status: 499 }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
