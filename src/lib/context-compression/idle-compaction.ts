import {
  ContextCompressionError,
  type AgentMemorySnapshot,
  type CanonicalToolDefinition,
  type CompactionEpochRecord,
  type CompressionModelTransport,
  type ModelContextProfile,
} from './types';
import type { ContextCompressionStore } from './store';
import type { ModelContextProfileRegistry } from './model-profiles';
import { executeCompaction } from './compactor';
import { computeCacheAwareCostMicroUsd } from './usage-normalizer';

export interface IdleCompactionPolicy {
  /** Minimum user quiet time before eligible for idle compression. */
  idleQuietWindowMs: number;
  /** Trigger window before KV cache expires (while cache is STILL hot!). */
  preExpiryLeadWindowMs: number;
  /** Minimum active-epoch messages required to bother compacting. */
  minMessages: number;
  /** Minimum active-epoch tokens required to bother compacting. */
  minTokens: number;
  /** Expected probability that the user returns after cache expiry (for cost-benefit check). */
  expectedReturnProbability: number;
  /** If true, export summary to AgentMemorySnapshot even when cost-benefit is neutral. */
  alwaysExportAgentMemory: boolean;
  /** Lease duration for worker concurrency protection. */
  leaseDurationMs: number;
  /** Max sessions processed per sweep. */
  batchSize: number;
}

export const DEFAULT_IDLE_COMPACTION_POLICY: IdleCompactionPolicy = {
  idleQuietWindowMs: 120_000,
  preExpiryLeadWindowMs: 60_000,
  minMessages: 4,
  minTokens: 600,
  expectedReturnProbability: 0.4,
  alwaysExportAgentMemory: true,
  leaseDurationMs: 60_000,
  batchSize: 10,
};

export interface IdleSweepItemResult {
  conversationId: string;
  outcome: 'compacted' | 'skipped_indefinite_cache' | 'skipped_cost_guardrail' | 'aborted_cas_conflict' | 'failed';
  reason?: string;
  epoch?: CompactionEpochRecord;
  memorySnapshot?: AgentMemorySnapshot;
  estimatedHotCompactionCostMicroUsd?: number;
  estimatedColdPrefillCostMicroUsd?: number;
}

export interface IdleCompactionSweepReport {
  sweptAt: number;
  claimedCount: number;
  compactedCount: number;
  skippedCount: number;
  conflictCount: number;
  failedCount: number;
  results: IdleSweepItemResult[];
}

/**
 * Evaluates whether hot-cache idle compaction is economically justified before
 * KV cache expires:
 *   hotCompactionCost < coldPrefillCost * expectedReturnProbability
 * OR `alwaysExportAgentMemory` is enabled (user may never return, but summary becomes Agent Memory!).
 */
export function evaluateIdleCompactionEconomics(input: {
  activePromptTokens: number;
  estimatedSummaryOutputTokens: number;
  profile: ModelContextProfile;
  expectedReturnProbability: number;
  alwaysExportAgentMemory: boolean;
}): {
  shouldRun: boolean;
  reason: string;
  hotCompactionCostMicroUsd: number;
  coldPrefillCostMicroUsd: number;
} {
  if (input.profile.kvCache.ttlSeconds === null) {
    return {
      shouldRun: false,
      reason: 'Provider cache has no expiry TTL (indefinite cache); skipping TTL-expiry compaction.',
      hotCompactionCostMicroUsd: 0,
      coldPrefillCostMicroUsd: 0,
    };
  }

  const hotCompactionCostMicroUsd = computeCacheAwareCostMicroUsd(
    {
      inputTokens: input.activePromptTokens + 220,
      cachedInputTokens: input.activePromptTokens,
      outputTokens: input.estimatedSummaryOutputTokens,
    },
    input.profile.kvCache
  );

  const coldPrefillCostMicroUsd = computeCacheAwareCostMicroUsd(
    {
      inputTokens: input.activePromptTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
    },
    input.profile.kvCache
  );

  const expectedColdSavings = coldPrefillCostMicroUsd * input.expectedReturnProbability;

  if (hotCompactionCostMicroUsd <= expectedColdSavings || coldPrefillCostMicroUsd === 0) {
    return {
      shouldRun: true,
      reason: 'Hot-cache pre-expiry compaction saves expected cold prefill cost.',
      hotCompactionCostMicroUsd,
      coldPrefillCostMicroUsd,
    };
  }

  if (input.alwaysExportAgentMemory) {
    return {
      shouldRun: true,
      reason: 'Triggered to distill hot context into Agent Memory snapshot before cache expiry.',
      hotCompactionCostMicroUsd,
      coldPrefillCostMicroUsd,
    };
  }

  return {
    shouldRun: false,
    reason: `Hot compaction cost (${hotCompactionCostMicroUsd}) exceeds expected cold savings (${Math.round(expectedColdSavings)}).`,
    hotCompactionCostMicroUsd,
    coldPrefillCostMicroUsd,
  };
}

/**
 * Runs one bounded idle KV-cache TTL compaction sweep (can be called from a standalone
 * background worker or triggered on-demand from the `/context-management` lab UI).
 *
 * Concurrency guarantee:
 * - Claims sessions with a lease.
 * - Executes compaction with `priority: 'background'`.
 * - Commits with CAS `expectedRevision`: if an interactive user message arrived while
 *   compaction was in flight, the CAS rejects cleanly and the stale summary is discarded!
 */
export async function runIdleCacheTtlCompactionSweep(input: {
  store: ContextCompressionStore;
  transport: CompressionModelTransport;
  profiles: ModelContextProfileRegistry;
  tools: readonly CanonicalToolDefinition[];
  policy?: Partial<IdleCompactionPolicy>;
  leaseOwner?: string;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<IdleCompactionSweepReport> {
  const policy: IdleCompactionPolicy = {
    ...DEFAULT_IDLE_COMPACTION_POLICY,
    ...(input.policy ?? {}),
  };
  const nowFn = input.now ?? (() => Date.now());
  const sweptAt = nowFn();
  const leaseOwner = input.leaseOwner ?? `idle-worker-${process.pid}-${sweptAt}`;

  const candidates = await input.store.claimIdleCompactionCandidates({
    now: sweptAt,
    leaseOwner,
    leaseDurationMs: policy.leaseDurationMs,
    idleQuietWindowMs: policy.idleQuietWindowMs,
    preExpiryLeadWindowMs: policy.preExpiryLeadWindowMs,
    minMessages: policy.minMessages,
    minTokens: policy.minTokens,
    batchSize: policy.batchSize,
  });

  const results: IdleSweepItemResult[] = [];

  for (const candidate of candidates) {
    input.signal?.throwIfAborted();
    const profile = input.profiles.resolve({
      profileId: candidate.profileId,
      provider: candidate.modelProvider,
      modelName: candidate.modelName,
      overrides: candidate.profileOverrides,
    });

    if (profile.kvCache.ttlSeconds === null) {
      await input.store.releaseIdleLease({
        scope: candidate.scope,
        leaseOwner,
        nextState: 'skipped',
        now: nowFn(),
      });
      results.push({
        conversationId: candidate.scope.conversationId,
        outcome: 'skipped_indefinite_cache',
        reason: 'Model profile has indefinite KV cache (ttlSeconds = null).',
      });
      continue;
    }

    const activeMessages = await input.store.getActiveWindowMessages(candidate.scope);
    const activeTokens =
      candidate.lastProviderPromptTokens
      ?? activeMessages.reduce((sum, m) => sum + m.estimatedTokens, 0);

    const econ = evaluateIdleCompactionEconomics({
      activePromptTokens: activeTokens,
      estimatedSummaryOutputTokens: Math.min(400, Math.floor(profile.summaryReserveTokens * 0.5)),
      profile,
      expectedReturnProbability: policy.expectedReturnProbability,
      alwaysExportAgentMemory: policy.alwaysExportAgentMemory,
    });

    if (!econ.shouldRun) {
      await input.store.releaseIdleLease({
        scope: candidate.scope,
        leaseOwner,
        nextState: 'skipped',
        now: nowFn(),
      });
      results.push({
        conversationId: candidate.scope.conversationId,
        outcome: 'skipped_cost_guardrail',
        reason: econ.reason,
        estimatedHotCompactionCostMicroUsd: econ.hotCompactionCostMicroUsd,
        estimatedColdPrefillCostMicroUsd: econ.coldPrefillCostMicroUsd,
      });
      continue;
    }

    try {
      const compacted = await executeCompaction({
        store: input.store,
        transport: input.transport,
        session: candidate,
        profile,
        fallbackProfile: input.profiles.getFailoverTarget(profile),
        tools: input.tools,
        activeMessages,
        triggerReason: 'idle_cache_ttl',
        preferredStrategy: 'in_prefix_append',
        priority: 'background',
        exportMemorySnapshot: true,
        signal: input.signal,
        now: nowFn,
      });

      results.push({
        conversationId: candidate.scope.conversationId,
        outcome: 'compacted',
        epoch: compacted.epoch,
        memorySnapshot: compacted.memorySnapshot,
        estimatedHotCompactionCostMicroUsd: econ.hotCompactionCostMicroUsd,
        estimatedColdPrefillCostMicroUsd: econ.coldPrefillCostMicroUsd,
      });
    } catch (error) {
      if (error instanceof ContextCompressionError && error.code === 'CAS_CONFLICT') {
        // An interactive user message advanced the session revision while we were compacting.
        await input.store.releaseIdleLease({
          scope: candidate.scope,
          leaseOwner,
          nextState: 'idle',
          now: nowFn(),
        });
        results.push({
          conversationId: candidate.scope.conversationId,
          outcome: 'aborted_cas_conflict',
          reason: 'Interactive turn arrived during idle compaction; discarded stale summary cleanly.',
        });
      } else {
        await input.store.releaseIdleLease({
          scope: candidate.scope,
          leaseOwner,
          nextState: 'idle',
          now: nowFn(),
        });
        results.push({
          conversationId: candidate.scope.conversationId,
          outcome: 'failed',
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return {
    sweptAt,
    claimedCount: candidates.length,
    compactedCount: results.filter(r => r.outcome === 'compacted').length,
    skippedCount: results.filter(
      r => r.outcome === 'skipped_indefinite_cache' || r.outcome === 'skipped_cost_guardrail'
    ).length,
    conflictCount: results.filter(r => r.outcome === 'aborted_cas_conflict').length,
    failedCount: results.filter(r => r.outcome === 'failed').length,
    results,
  };
}
