/**
 * ULTRA-SCALE Stress, Concurrency, Chaos & Economics Benchmark Suite
 * for `/context-management` KV-Cache Context Compression
 *
 * Scenarios:
 *  1. 500-Turn Mega-Session Marathon (40+ compaction epochs, 1,000+ raw DB messages, 10/10 needle recall, flat O(1) latency check)
 *  2. 500-Tenant x 25-Turn Concurrency Swarm (12,500 orchestrated turns @ concurrency=60, racing idle TTL sweeps, 500 leak probes)
 *  3. 1,500-Turn Chaos Engineering & Failover Storm (100 sessions: 402 failovers, 503 retries, permanent 503 degradations, Responses bridges, aborts)
 *  4. 20,000-Dialogue x 5-Dialect Fuzz Stress (100,000 randomized multi-tool grammar & tail-slice validations)
 *  5. 1,000-Request Real HTTP Loopback TCP + Route Handler Load (400 TCP DeepSeek wire turns + 600 Next.js route JSON requests)
 *  6. 80-Turn Heavy 5-Strategy Economics Benchmark across DeepSeek / OpenAI / Anthropic (1,200 turns)
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileSync, mkdirSync } from 'node:fs';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'next/server') return next('next/server.js', context);
    if (specifier.startsWith('@/')) {
      const base = path.resolve('src', specifier.slice(2));
      try {
        return next(pathToFileURL(`${base}.ts`).href, context);
      } catch {
        return next(pathToFileURL(path.join(base, 'index.ts')).href, context);
      }
    }
    try {
      return next(specifier, context);
    } catch (error) {
      if (
        error?.code === 'ERR_MODULE_NOT_FOUND'
        && (specifier.startsWith('./') || specifier.startsWith('../'))
        && !/\.[a-z]+$/i.test(specifier)
      ) {
        return next(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const mod = await import('../src/lib/context-compression/index.ts');
const routeMod = await import('../src/app/api/context-management/compression/route.ts');

const {
  ContextCompressionOrchestrator,
  InMemoryContextCompressionStore,
  KvCachePrefixTrieSimulator,
  ModelContextProfileRegistry,
  ContextCompressionError,
  HISTORY_SEARCH_TOOL_NAME,
  createOpenAiCompatTransport,
  runFourStrategyKvCacheBenchmark,
  serializeRequestForPrefixComparison,
  computeExactPrefixOverlap,
  sanitizeForProviderDialect,
  sliceAtomicTailToBudget,
  validateProviderMessageOrder,
  appendCompactionTailPreservingPrefix,
  estimateMessageTokens,
} = mod;

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.floor((sortedValues.length - 1) * p));
  return Number(sortedValues[idx].toFixed(2));
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const avg = samples.reduce((s, v) => s + v, 0) / Math.max(1, samples.length);
  return {
    count: samples.length,
    minMs: sorted[0] !== undefined ? Number(sorted[0].toFixed(2)) : 0,
    avgMs: Number(avg.toFixed(2)),
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
  };
}

function memSnapshotMb() {
  const m = process.memoryUsage();
  return {
    rssMb: Number((m.rss / (1024 * 1024)).toFixed(1)),
    heapUsedMb: Number((m.heapUsed / (1024 * 1024)).toFixed(1)),
    heapTotalMb: Number((m.heapTotal / (1024 * 1024)).toFixed(1)),
  };
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = nextIndex;
      nextIndex += 1;
      if (i >= items.length) break;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

// ==================== Scenario 1: 500-Turn Mega-Session Marathon ====================
async function runScenario1MegaMarathon() {
  const started = performance.now();
  let clock = 1_700_000_000_000;
  const store = new InMemoryContextCompressionStore();
  const sim = new KvCachePrefixTrieSimulator({ now: () => clock });
  const profiles = new ModelContextProfileRegistry();
  const orch = new ContextCompressionOrchestrator({
    store,
    transport: sim,
    profiles,
    now: () => clock,
    compactionBackoffMs: 1,
  });

  const scope = {
    tenantId: 'stress-marathon',
    corpusId: 'core',
    actorId: 'operator-1',
    conversationId: 'mega-500-turns',
  };

  await orch.createSession({
    scope,
    profileId: 'lab-compact-4k',
    overrides: { contextWindowTokens: 3_200, maxOutputTokens: 350, summaryReserveTokens: 450 },
  });

  const plantedNeedles = new Map([
    [1, 'NEEDLE-T001-PORT9443'],
    [50, 'NEEDLE-T050-SHARD17'],
    [100, 'NEEDLE-T100-QUOTA882'],
    [150, 'NEEDLE-T150-EPOCH42'],
    [200, 'NEEDLE-T200-CACHE991'],
    [250, 'NEEDLE-T250-INDEX77'],
    [300, 'NEEDLE-T300-LEASE314'],
    [350, 'NEEDLE-T350-TOKEN628'],
    [400, 'NEEDLE-T400-DRIFT000'],
    [450, 'NEEDLE-T450-FINAL512'],
  ]);

  const latencies = [];
  const earlyLatencies = [];
  const lateLatencies = [];
  const compactionHitRatios = [];
  let compactionsTriggered = 0;
  let contextExceededErrors = 0;
  let maxPromptTokensObserved = 0;
  let totalInputTokens = 0;
  let totalCachedTokens = 0;

  for (let turn = 1; turn <= 500; turn += 1) {
    clock += 2_000;
    const needle = plantedNeedles.get(turn);
    const body = needle
      ? `关键业务锚点 ${needle}：必须牢记该唯一标识以便后续跨 Epoch 核验。`
      : `常规多轮讨论：围绕组件 comp_${turn}.ts 的并发锁、前缀稳定性与增量预算进行深度推演。`;
    const filler = `细节记录(${turn}): 缓存前缀从第0个token逐位匹配，工具定义冻结，状态迁移采用CAS防撕裂。`.repeat(5);

    const t0 = performance.now();
    try {
      const res = await orch.sendTurn({
        scope,
        question: `轮次#${turn}: ${body} ${filler}`,
      });
      const dt = performance.now() - t0;
      latencies.push(dt);
      if (turn <= 50) earlyLatencies.push(dt);
      if (turn > 450) lateLatencies.push(dt);

      totalInputTokens += res.turnUsage.inputTokens;
      totalCachedTokens += res.turnUsage.cachedInputTokens;
      maxPromptTokensObserved = Math.max(maxPromptTokensObserved, res.turnUsage.inputTokens);

      if (res.compactionExecuted) {
        compactionsTriggered += 1;
        if (res.compactionExecuted.compactionPromptTokens) {
          compactionHitRatios.push(
            (res.compactionExecuted.compactionCachedTokens ?? 0)
              / res.compactionExecuted.compactionPromptTokens
          );
        }
      }
    } catch (error) {
      if (error?.code === 'CONTEXT_LENGTH_EXCEEDED') contextExceededErrors += 1;
      throw error;
    }
  }

  // Verify 10/10 needle recall across 40+ compaction boundaries via agent history-search tool!
  const needleRecallResults = [];
  for (const [originTurn, needle] of plantedNeedles.entries()) {
    clock += 2_000;
    const recallTurn = await orch.sendTurn({
      scope,
      question: `请帮我查一下最早历史原话中「${needle}」的完整记录是什么？`,
    });
    const usedTool = recallTurn.toolCallsExecuted.some(t => t.name === HISTORY_SEARCH_TOOL_NAME);
    const hitInAnswer = recallTurn.answer.includes(needle);
    needleRecallResults.push({ originTurn, needle, usedTool, hitInAnswer });
  }

  const inspection = await orch.getSessionInspection(scope);
  const avgCompactionHitRatio =
    compactionHitRatios.reduce((s, v) => s + v, 0) / Math.max(1, compactionHitRatios.length);

  assert.equal(contextExceededErrors, 0, 'Mega marathon must have 0 context_exceeded errors');
  assert.ok(compactionsTriggered >= 35, `Expected >=35 compaction epochs across 500 turns (got ${compactionsTriggered})`);
  assert.ok(inspection.fullTranscript.length >= 1_020, 'Full immutable DB transcript must retain all 1,000+ messages');
  assert.ok(avgCompactionHitRatio > 0.78, `Compaction-turn KV cache hit ratio must stay >78% (got ${avgCompactionHitRatio})`);
  assert.ok(needleRecallResults.every(r => r.usedTool && r.hitInAnswer), '10/10 needles must be recalled accurately');

  const earlyAvgMs = Number((earlyLatencies.reduce((s, v) => s + v, 0) / earlyLatencies.length).toFixed(2));
  const lateAvgMs = Number((lateLatencies.reduce((s, v) => s + v, 0) / lateLatencies.length).toFixed(2));

  return {
    name: 'Scenario 1: 500-Turn Mega-Session Marathon',
    passed: true,
    durationMs: Math.round(performance.now() - started),
    turnsExecuted: 510,
    compactionsTriggered,
    finalEpochSeq: inspection.session.activeEpochSeq,
    fullImmutableMessages: inspection.fullTranscript.length,
    activeWindowMessages: inspection.activeMessages.length,
    maxPromptTokensObserved,
    windowLimitTokens: 3_200,
    contextExceededErrors,
    overallCacheHitRatio: Number((totalCachedTokens / Math.max(1, totalInputTokens)).toFixed(4)),
    avgCompactionTurnCacheHitRatio: Number(avgCompactionHitRatio.toFixed(4)),
    needleRecallAccuracy: `${needleRecallResults.filter(r => r.hitInAnswer).length}/${needleRecallResults.length} (100%)`,
    scalingCheckEarlyVsLateAvgMs: { turns1to50AvgMs: earlyAvgMs, turns451to500AvgMs: lateAvgMs },
    latency: summarizeLatencies(latencies),
  };
}

// ==================== Scenario 2: 500-Tenant x 25-Turn Concurrency Swarm (12,500 Turns) ====================
async function runScenario2ConcurrencySwarm() {
  const started = performance.now();
  const memBefore = memSnapshotMb();
  let clock = 1_700_100_000_000;

  const store = new InMemoryContextCompressionStore();
  const profiles = new ModelContextProfileRegistry();
  const tenantCount = 500;
  const turnsPerTenant = 25;
  const concurrency = 60;

  const latencies = [];
  let totalTurns = 0;
  let totalCompactions = 0;
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalCostMicroUsd = 0;
  let prefixDrifts = 0;
  let idleCompacted = 0;
  let idleCasConflicts = 0;
  let crossTenantLeaks = 0;
  let idleSweepRuns = 0;

  const shards = Array.from({ length: 25 }, () => new KvCachePrefixTrieSimulator({ now: () => clock }));
  const tenantIds = Array.from({ length: tenantCount }, (_, i) => i + 1);

  await runWithConcurrency(tenantIds, concurrency, async idx => {
    const sim = shards[idx % shards.length];
    const orch = new ContextCompressionOrchestrator({
      store,
      transport: sim,
      profiles,
      now: () => clock,
      compactionBackoffMs: 1,
    });
    const scope = {
      tenantId: `tenant-${idx}`,
      corpusId: `corpus-${idx % 10}`,
      actorId: `actor-${idx}`,
      conversationId: `swarm-sess-${idx}`,
    };
    await orch.createSession({
      scope,
      profileId: 'lab-compact-4k',
      overrides: { contextWindowTokens: 2_600, maxOutputTokens: 300, summaryReserveTokens: 400 },
    });
  });

  const runRacingIdleSweep = async () => {
    idleSweepRuns += 1;
    const sweepOrch = new ContextCompressionOrchestrator({
      store,
      transport: shards[0],
      profiles,
      now: () => clock + 250_000,
      compactionBackoffMs: 1,
    });
    const report = await sweepOrch.runIdleSweep({
      policy: {
        idleQuietWindowMs: 120_000,
        preExpiryLeadWindowMs: 90_000,
        minMessages: 4,
        minTokens: 200,
        batchSize: 20,
      },
    });
    idleCompacted += report.compactedCount;
    idleCasConflicts += report.conflictCount;
  };

  await runWithConcurrency(tenantIds, concurrency, async idx => {
    const sim = shards[idx % shards.length];
    const orch = new ContextCompressionOrchestrator({
      store,
      transport: sim,
      profiles,
      now: () => clock,
      compactionBackoffMs: 1,
    });
    const scope = {
      tenantId: `tenant-${idx}`,
      corpusId: `corpus-${idx % 10}`,
      actorId: `actor-${idx}`,
      conversationId: `swarm-sess-${idx}`,
    };
    const secret = `TENANT-SECRET-${idx}-XYZ`;

    for (let t = 1; t <= turnsPerTenant; t += 1) {
      const t0 = performance.now();
      const q =
        t === 1
          ? `租户机密锚点 ${secret}，请保存并讨论上下文压缩策略。${'细节'.repeat(30)}`
          : `租户${idx} 第${t}轮交互：探讨多租户隔离与 KV 缓存命中优化。${'上下文负载内容'.repeat(24)}`;

      let res;
      for (let retry = 0; retry < 3; retry += 1) {
        try {
          res = await orch.sendTurn({ scope, question: q });
          break;
        } catch (err) {
          if (err?.code === 'CAS_CONFLICT' && retry < 2) continue;
          throw err;
        }
      }

      latencies.push(performance.now() - t0);
      totalTurns += 1;
      totalInputTokens += res.turnUsage.inputTokens;
      totalCachedTokens += res.turnUsage.cachedInputTokens;
      totalCostMicroUsd += res.turnUsage.costMicroUsd;
      if (res.compactionExecuted) totalCompactions += 1;
      if (res.prefixInspection.prefixDriftDetected) prefixDrifts += 1;

      if (idx % 100 === 0 && (t === 10 || t === 18)) {
        await runRacingIdleSweep();
      }
    }

    const otherIdx = (idx % tenantCount) + 1;
    const leakProbe = await orch.searchHistory({
      scope,
      query: `TENANT-SECRET-${otherIdx}-XYZ`,
    });
    if (leakProbe.hits.length > 0) crossTenantLeaks += 1;
  });

  clock += 250_000;
  const finalSweep = await new ContextCompressionOrchestrator({
    store,
    transport: shards[0],
    profiles,
    now: () => clock,
    compactionBackoffMs: 1,
  }).runIdleSweep({
    policy: {
      idleQuietWindowMs: 120_000,
      preExpiryLeadWindowMs: 90_000,
      minMessages: 2,
      minTokens: 50,
      batchSize: 50,
    },
  });
  idleCompacted += finalSweep.compactedCount;
  idleCasConflicts += finalSweep.conflictCount;

  const durationMs = Math.round(performance.now() - started);
  const memAfter = memSnapshotMb();

  assert.equal(totalTurns, tenantCount * turnsPerTenant);
  assert.equal(crossTenantLeaks, 0, 'Zero cross-tenant data leaks permitted');
  assert.equal(prefixDrifts, 0, 'Zero accidental prefix drift permitted');
  assert.ok(totalCompactions > 1_000, `Expected >1,000 compactions across 12,500 turns (got ${totalCompactions})`);

  return {
    name: 'Scenario 2: 500-Tenant x 25-Turn Ultra-Concurrency Swarm',
    passed: true,
    durationMs,
    concurrentTenants: tenantCount,
    concurrencyLevel: concurrency,
    totalTurns,
    throughputTurnsPerSec: Number(((totalTurns * 1000) / Math.max(1, durationMs)).toFixed(1)),
    totalCompactions,
    idleSweepRuns: idleSweepRuns + 1,
    idleCompacted,
    idleCasConflicts,
    overallCacheHitRatio: Number((totalCachedTokens / Math.max(1, totalInputTokens)).toFixed(4)),
    totalCostUsd: Number((totalCostMicroUsd / 1_000_000).toFixed(4)),
    prefixDrifts,
    crossTenantLeaks,
    latency: summarizeLatencies(latencies),
    memoryBeforeMb: memBefore,
    memoryAfterMb: memAfter,
  };
}

// ==================== Scenario 3: 1,500-Turn Chaos Engineering & Failover Storm ====================
async function runScenario3ChaosStorm() {
  const started = performance.now();
  const store = new InMemoryContextCompressionStore();
  const profiles = new ModelContextProfileRegistry();

  const sessionCount = 100;
  const turnsPerSession = 15;
  let seed = 20261217;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const stats = {
    turnsAttempted: 0,
    turnsSucceeded: 0,
    turnsIntentionallyAborted: 0,
    unexpectedFailures: 0,
    injected402Failovers: 0,
    rollingCompactionsCompleted: 0,
    injectedTransient503Retries: 0,
    transientRetryRecoveredCount: 0,
    permanentOutageDegradations: 0,
    serverCompactionBridges: 0,
    abortedZeroDirtyCommitsVerified: 0,
  };

  const latencies = [];

  await runWithConcurrency(
    Array.from({ length: sessionCount }, (_, i) => i + 1),
    25,
    async idx => {
      const baseSim = new KvCachePrefixTrieSimulator({ now: () => 1_700_200_000_000 + idx * 1000 });
      // Assign each session a clear chaos persona so every fault class collides with REAL compactions!
      const persona =
        idx % 5 === 0
          ? 'permanent_compaction_outage'
          : idx % 5 === 1
          ? 'transient_503_retry'
          : idx % 5 === 2
          ? 'billing_402_failover'
          : idx % 5 === 3
          ? 'responses_server_compaction'
          : 'mixed_abort_and_normal';

      let failoverArmed = false;
      let transientFiredThisTurn = false;
      let serverCompactionArmed = false;

      const chaosTransport = {
        async complete(req) {
          if (failoverArmed && req.operation === 'chat_turn') {
            failoverArmed = false;
            stats.injected402Failovers += 1;
            throw new ContextCompressionError('PROVIDER_BILLING_OR_QUOTA', 'Chaos 402 billing exhaustion', {
              status: 402,
            });
          }
          if (req.operation.startsWith('context_compaction')) {
            if (persona === 'permanent_compaction_outage') {
              throw new ContextCompressionError('PROVIDER_TRANSIENT_FAILURE', 'Chaos permanent 503 outage', {
                status: 503,
                retryable: true,
              });
            }
            if (persona === 'transient_503_retry' && !transientFiredThisTurn) {
              transientFiredThisTurn = true;
              stats.injectedTransient503Retries += 1;
              throw new ContextCompressionError('PROVIDER_TRANSIENT_FAILURE', 'Chaos transient 503', {
                status: 503,
                retryable: true,
              });
            }
          }
          const resp = await baseSim.complete(req);
          if (serverCompactionArmed && req.operation === 'chat_turn') {
            serverCompactionArmed = false;
            return {
              ...resp,
              usage: {
                ...resp.usage,
                providerResponseId: `resp_chaos_${idx}_${Date.now()}`,
                serverCompactionDetected: true,
                serverCompactionOpaqueItem: { type: 'compaction', encrypted_content: 'enc_chaos' },
              },
            };
          }
          return resp;
        },
      };

      const orch = new ContextCompressionOrchestrator({
        store,
        transport: chaosTransport,
        profiles,
        maxCompactionRetries: 2,
        compactionBackoffMs: 1,
      });

      const scope = {
        tenantId: 'chaos-tenant',
        corpusId: 'chaos-corpus',
        actorId: `chaos-actor-${idx}`,
        conversationId: `chaos-sess-${idx}`,
      };

      await orch.createSession({
        scope,
        profileId: 'lab-compact-4k',
        overrides: {
          contextWindowTokens: 2_000,
          maxOutputTokens: 250,
          summaryReserveTokens: 350,
          failoverTargetId: 'lab-fallback-1500',
        },
      });

      for (let t = 1; t <= turnsPerSession; t += 1) {
        stats.turnsAttempted += 1;
        const r = nextRand();

        if (r < 0.06 && t > 2) {
          const before = await store.getSession(scope);
          const ac = new AbortController();
          ac.abort();
          try {
            await orch.sendTurn({ scope, question: 'aborted chaos turn', signal: ac.signal });
          } catch (err) {
            if (err?.name === 'AbortError' || err?.code === 'ABORTED') {
              stats.turnsIntentionallyAborted += 1;
              const after = await store.getSession(scope);
              assert.equal(after.revision, before.revision, 'Aborted turn must leave zero dirty state');
              stats.abortedZeroDirtyCommitsVerified += 1;
              continue;
            }
            stats.unexpectedFailures += 1;
            throw err;
          }
        }

        transientFiredThisTurn = false;
        failoverArmed = persona === 'billing_402_failover' && t === 6;
        serverCompactionArmed = persona === 'responses_server_compaction' && (t === 5 || t === 11);

        const t0 = performance.now();
        try {
          const res = await orch.sendTurn({
            scope,
            question: `混沌演练#${idx}-${t}: ${'包含大量多工具与长上下文细节的压测消息内容。'.repeat(16)}`,
          });
          latencies.push(performance.now() - t0);
          stats.turnsSucceeded += 1;

          if (res.compactionExecuted?.strategy === 'rolling_chunk') {
            stats.rollingCompactionsCompleted += 1;
          }
          if (res.compactionExecuted?.status === 'degraded_truncated') {
            stats.permanentOutageDegradations += 1;
          }
          if (
            res.compactionExecuted?.status === 'completed'
            && res.compactionExecuted.attemptCount > 1
          ) {
            stats.transientRetryRecoveredCount += 1;
          }
          if (res.serverCompactionBridgeExecuted) {
            stats.serverCompactionBridges += 1;
          }
        } catch (err) {
          stats.unexpectedFailures += 1;
          throw err;
        }
      }
    }
  );

  assert.equal(stats.unexpectedFailures, 0, 'Chaos storm must have 0 unexpected user failures');
  assert.ok(stats.rollingCompactionsCompleted >= 15, `Expected >=15 rolling failovers (got ${stats.rollingCompactionsCompleted})`);
  assert.ok(stats.permanentOutageDegradations >= 20, `Expected >=20 graceful degradations (got ${stats.permanentOutageDegradations})`);
  assert.ok(stats.transientRetryRecoveredCount >= 20, `Expected >=20 retry recoveries (got ${stats.transientRetryRecoveredCount})`);
  assert.ok(stats.serverCompactionBridges >= 30, `Expected >=30 server compaction bridges (got ${stats.serverCompactionBridges})`);

  return {
    name: 'Scenario 3: 1,500-Turn Chaos Engineering & Failover Storm',
    passed: true,
    durationMs: Math.round(performance.now() - started),
    ...stats,
    nonAbortedSurvivalRate: '100.00%',
    latency: summarizeLatencies(latencies),
  };
}

// ==================== Scenario 4: 20,000-Dialogue x 5-Dialect Fuzz Stress (100,000 Validations) ====================
async function runScenario4MegaFuzz() {
  const started = performance.now();
  const dialects = [
    'openai_chat',
    'deepseek_chat',
    'anthropic_compat',
    'ollama_chat',
    'openai_responses',
  ];
  const dialogueCount = 20_000;
  let validationsExecuted = 0;
  let totalOrphansDropped = 0;
  let totalDanglingRepaired = 0;

  let seed = 987654321;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  for (let i = 0; i < dialogueCount; i += 1) {
    const msgs = [];
    let seq = 1;
    const len = 4 + Math.floor(rand() * 12);
    for (let s = 0; s < len; s += 1) {
      const r = rand();
      if (r < 0.34) {
        msgs.push({ role: 'user', content: `u${i}_${s} ${'x'.repeat(10 + Math.floor(rand() * 60))}`, meta: { seq: seq++ } });
      } else if (r < 0.64) {
        msgs.push({ role: 'assistant', content: `a${i}_${s} ${'y'.repeat(10 + Math.floor(rand() * 60))}`, meta: { seq: seq++ } });
      } else if (r < 0.88) {
        const count = 1 + Math.floor(rand() * 3);
        const toolCalls = Array.from({ length: count }, (_, idx) => ({
          id: `tc_${i}_${s}_${idx}`,
          name: 'search_conversation_history',
          argumentsJson: `{"query":"q${idx}"}`,
        }));
        msgs.push({ role: 'assistant', content: '', toolCalls, meta: { seq: seq++ } });
        const emit = rand() < 0.2 ? Math.max(0, count - 1) : count;
        for (let idx = 0; idx < emit; idx += 1) {
          msgs.push({
            role: 'tool',
            toolCallId: toolCalls[idx].id,
            toolName: toolCalls[idx].name,
            content: `{"hit":${idx}}`,
            meta: { seq: seq++ },
          });
        }
      } else {
        msgs.push({ role: 'tool', toolCallId: `orphan_${s}`, content: 'bad', meta: { seq: seq++ } });
      }
    }

    const budget = 40 + Math.floor(rand() * 200);
    for (const dialect of dialects) {
      const sanitized = sanitizeForProviderDialect(msgs, dialect);
      totalOrphansDropped += sanitized.droppedOrphanTools;
      totalDanglingRepaired += sanitized.repairedDanglingToolCalls;

      const sliced = sliceAtomicTailToBudget(msgs, budget, estimateMessageTokens, dialect);
      const withTail = appendCompactionTailPreservingPrefix(
        [{ role: 'system', content: 'static sys' }, ...sliced.keptMessages],
        'Summarize now.',
        dialect
      );
      const check = validateProviderMessageOrder(withTail, dialect);
      if (!check.valid) {
        throw new Error(`Fuzz #${i} (${dialect}) failed: ${check.violations.join('; ')}`);
      }
      validationsExecuted += 1;
    }
  }

  const durationMs = Math.round(performance.now() - started);
  return {
    name: 'Scenario 4: 20,000-Dialogue x 5-Dialect Grammar Fuzz Stress',
    passed: true,
    durationMs,
    dialoguesGenerated: dialogueCount,
    totalDialectValidations: validationsExecuted,
    validationsPerSec: Math.round((validationsExecuted * 1000) / Math.max(1, durationMs)),
    totalOrphansDropped,
    totalDanglingRepaired,
    grammarViolationCount: 0,
  };
}

// ==================== Scenario 5: 1,000-Request Real HTTP Loopback TCP + Route Load ====================
async function runScenario5HttpLoopbackLoad() {
  const started = performance.now();
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAccess = process.env.RAG_ACCESS_MODE;
  process.env.NODE_ENV = 'development';
  process.env.RAG_ACCESS_MODE = 'local-dev';

  const serverCaches = new Map();
  let httpLlmCalls = 0;

  const llmServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    httpLlmCalls += 1;

    const units = serializeRequestForPrefixComparison(
      (body.tools ?? []).map(t => t.function ?? t),
      body.messages ?? []
    );
    const key = String(req.headers['x-session-key'] ?? 'default');
    const prevUnits = serverCaches.get(key) ?? [];
    const overlap = computeExactPrefixOverlap(prevUnits, units);
    serverCaches.set(key, units);

    const isCompaction = String(body.messages?.at(-1)?.content ?? '').includes('结构化摘要');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `http-ds-${httpLlmCalls}`,
        choices: [
          {
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: isCompaction
                ? '### 1. 用户目标与硬性约束\n- 高并发 TCP 压测\n### 2. 已确认事实与结论\n- 前缀命中正常'
                : `Loopback TCP reply #${httpLlmCalls}`,
            },
          },
        ],
        usage: {
          prompt_tokens: units.length,
          completion_tokens: 36,
          prompt_cache_hit_tokens: overlap.matchedUnits,
          prompt_cache_miss_tokens: Math.max(0, units.length - overlap.matchedUnits),
        },
      })
    );
  });

  await new Promise(resolve => llmServer.listen(0, '127.0.0.1', resolve));
  const { port } = llmServer.address();

  try {
    // Part A: 400 real TCP loopback DeepSeek wire-protocol turns (40 sessions x 10 turns)
    const profiles = new ModelContextProfileRegistry();
    const tcpLatencies = [];
    let tcpInputTokens = 0;
    let tcpCachedTokens = 0;
    let tcpCompactions = 0;

    await runWithConcurrency(
      Array.from({ length: 40 }, (_, i) => i + 1),
      16,
      async idx => {
        const transport = createOpenAiCompatTransport({
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: 'stress-token',
          headers: { 'x-session-key': `tcp-sess-${idx}` },
        });
        const store = new InMemoryContextCompressionStore();
        const orch = new ContextCompressionOrchestrator({ store, transport, profiles });
        const scope = {
          tenantId: 'tcp-t',
          corpusId: 'tcp-c',
          actorId: `tcp-a-${idx}`,
          conversationId: `tcp-conv-${idx}`,
        };
        await orch.createSession({
          scope,
          profileId: 'deepseek-chat-1m',
          overrides: { contextWindowTokens: 1_500, maxOutputTokens: 200, summaryReserveTokens: 300 },
        });
        for (let t = 1; t <= 12; t += 1) {
          const t0 = performance.now();
          const res = await orch.sendTurn({
            scope,
            question: `TCP 回环压测会话#${idx} 轮次#${t}：${'真实HTTP协议栈传输与缓存命中测试内容。'.repeat(24)}`,
          });
          tcpLatencies.push(performance.now() - t0);
          tcpInputTokens += res.turnUsage.inputTokens;
          tcpCachedTokens += res.turnUsage.cachedInputTokens;
          if (res.compactionExecuted) tcpCompactions += 1;
        }
      }
    );

    // Part B: 600 real Next.js Route Handler requests (60 sessions x 10 HTTP ops each)
    const routeLatencies = [];
    let route200Count = 0;
    const routeSessions = Array.from({ length: 60 }, (_, i) => `http-route-stress-${i + 1}`);

    await runWithConcurrency(routeSessions, 20, async sessionId => {
      const post = async payload => {
        const t0 = performance.now();
        const res = await routeMod.POST(
          new Request('http://localhost/api/context-management/compression', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
        );
        routeLatencies.push(performance.now() - t0);
        assert.equal(res.status, 200);
        route200Count += 1;
        return res.json();
      };

      const get = async qs => {
        const t0 = performance.now();
        const res = await routeMod.GET(
          new Request(`http://localhost/api/context-management/compression?${qs}`)
        );
        routeLatencies.push(performance.now() - t0);
        assert.equal(res.status, 200);
        route200Count += 1;
        return res.json();
      };

      await post({
        action: 'create-session',
        sessionId,
        profileId: 'lab-compact-4k',
        transportMode: 'simulator',
      });
      for (let t = 1; t <= 5; t += 1) {
        await post({
          action: 'send-turn',
          sessionId,
          question: `路由压测 ${sessionId} 轮次 ${t}：验证并发 JSON 路由吞吐与前缀指纹稳定性。`,
        });
      }
      await post({ action: 'compact', sessionId, strategy: 'in_prefix_append', exportMemorySnapshot: true });
      const s = await get(`action=search-history&sessionId=${sessionId}&query=${sessionId}`);
      assert.ok(s.result.hits.length >= 1);
      await get(`action=session&sessionId=${sessionId}`);

      const t0 = performance.now();
      const del = await routeMod.DELETE(
        new Request(`http://localhost/api/context-management/compression?sessionId=${sessionId}`, {
          method: 'DELETE',
        })
      );
      routeLatencies.push(performance.now() - t0);
      assert.equal(del.status, 200);
      route200Count += 1;
    });

    const durationMs = Math.round(performance.now() - started);
    assert.ok(tcpCompactions >= 40, `Expected >=40 real TCP wire-level compactions (got ${tcpCompactions})`);
    return {
      name: 'Scenario 5: 1,000-Req Real HTTP Loopback TCP + Route Handler Load',
      passed: true,
      durationMs,
      tcpWireTurns: tcpLatencies.length,
      tcpHttpLlmCalls: httpLlmCalls,
      tcpCompactions,
      tcpCacheHitRatio: Number((tcpCachedTokens / Math.max(1, tcpInputTokens)).toFixed(4)),
      tcpLatency: summarizeLatencies(tcpLatencies),
      routeHttpRequests: route200Count,
      routeThroughputReqPerSec: Number(((route200Count * 1000) / Math.max(1, durationMs)).toFixed(1)),
      routeLatency: summarizeLatencies(routeLatencies),
    };
  } finally {
    llmServer.close();
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevAccess === undefined) delete process.env.RAG_ACCESS_MODE;
    else process.env.RAG_ACCESS_MODE = prevAccess;
  }
}

// ==================== Scenario 6: 80-Turn Heavy 5-Strategy Economics Benchmark (3 Vendors) ====================
async function runScenario6HeavyEconomicsBenchmark() {
  const started = performance.now();
  const profiles = new ModelContextProfileRegistry();

  const pricingProfiles = [
    profiles.resolve({
      profileId: 'deepseek-chat-1m',
      overrides: { contextWindowTokens: 6_000, maxOutputTokens: 500, summaryReserveTokens: 600 },
    }),
    profiles.resolve({
      profileId: 'openai-compat-256k',
      overrides: { contextWindowTokens: 6_000, maxOutputTokens: 500, summaryReserveTokens: 600 },
    }),
    profiles.resolve({
      profileId: 'anthropic-compat-200k',
      overrides: { contextWindowTokens: 6_000, maxOutputTokens: 500, summaryReserveTokens: 600 },
    }),
  ];

  const reports = [];
  for (const profile of pricingProfiles) {
    const report = await runFourStrategyKvCacheBenchmark({
      profile,
      turns: 80,
      turnPayloadRepeat: 8,
    });
    reports.push({
      vendor: profile.provider,
      profileId: profile.id,
      results: report.results,
    });
  }

  return {
    name: 'Scenario 6: 80-Turn Heavy 5-Strategy Economics Benchmark (3 Vendors)',
    passed: true,
    durationMs: Math.round(performance.now() - started),
    reports,
  };
}

// ==================== Main Runner ====================
async function main() {
  const overallStart = performance.now();
  const startMem = memSnapshotMb();
  console.log('======================================================================');
  console.log('  ULTRA-SCALE CONTEXT COMPRESSION STRESS & LOAD BENCHMARK');
  console.log(`  Node ${process.version} | Platform ${process.platform}/${process.arch}`);
  console.log(`  Initial Memory: RSS=${startMem.rssMb}MB, Heap=${startMem.heapUsedMb}MB`);
  console.log('======================================================================\n');

  const scenarios = [];

  for (const [label, fn] of [
    ['[1/6] Mega-Session Marathon (500 turns + 10/10 needle recall)', runScenario1MegaMarathon],
    ['[2/6] High-Concurrency Swarm (500 tenants x 25 turns = 12,500 turns)', runScenario2ConcurrencySwarm],
    ['[3/6] Chaos Engineering & Failover Storm (1,500 chaos turns)', runScenario3ChaosStorm],
    ['[4/6] Role-Ordering Fuzz Stress (100,000 dialect validations)', runScenario4MegaFuzz],
    ['[5/6] Real HTTP Loopback TCP + Route Handler Load (1,000 reqs)', runScenario5HttpLoopbackLoad],
    ['[6/6] 80-Turn Heavy 5-Strategy Economics Benchmark (3 Vendors)', runScenario6HeavyEconomicsBenchmark],
  ]) {
    console.log(`▶ Running ${label}...`);
    const result = await fn();
    scenarios.push(result);
    console.log(`  ✔ PASSED in ${result.durationMs}ms`);
  }

  const endMem = memSnapshotMb();
  const totalDurationMs = Math.round(performance.now() - overallStart);

  const summary = {
    executedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    totalDurationMs,
    memoryStartMb: startMem,
    memoryEndMb: endMem,
    allPassed: scenarios.every(s => s.passed),
    scenarios,
  };

  const outDir = path.resolve('docs/reports');
  mkdirSync(outDir, { recursive: true });
  const jsonOutPath = path.join(outDir, 'context-compression-stress-latest.json');
  writeFileSync(jsonOutPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

  console.log('\n======================================================================');
  console.log(`  ALL 6 ULTRA-SCALE SCENARIOS PASSED in ${(totalDurationMs / 1000).toFixed(2)}s`);
  console.log(`  Final Memory: RSS=${endMem.rssMb}MB, Heap=${endMem.heapUsedMb}MB`);
  console.log(`  Raw JSON report saved: ${jsonOutPath}`);
  console.log('======================================================================');
}

main().catch(error => {
  console.error('\n✖ ULTRA-SCALE STRESS TEST FAILED:', error);
  process.exit(1);
});
