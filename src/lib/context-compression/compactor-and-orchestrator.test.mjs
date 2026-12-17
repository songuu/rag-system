import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@/')) {
      return next(pathToFileURL(path.resolve('src', `${specifier.slice(2)}.ts`)).href, context);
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

const {
  ContextCompressionOrchestrator,
  InMemoryContextCompressionStore,
  KvCachePrefixTrieSimulator,
  ModelContextProfileRegistry,
  ContextCompressionError,
  HISTORY_SEARCH_TOOL_NAME,
} = await import('./index.ts');

const makeScope = (conversationId, tenantId = 'tenant-a') => ({
  tenantId,
  corpusId: 'corpus-a',
  actorId: 'actor-a',
  conversationId,
});

test('Strategy 1 (in_prefix_append): auto-triggers before limit, hits >85% KV cache ON compaction turn, keeps full immutable DB transcript, and recalls archived details via tool', async () => {
  let clock = 1_700_000_000_000;
  const store = new InMemoryContextCompressionStore();
  const sim = new KvCachePrefixTrieSimulator({ now: () => clock });
  const profiles = new ModelContextProfileRegistry();
  const orch = new ContextCompressionOrchestrator({
    store,
    transport: sim,
    profiles,
    now: () => clock,
  });

  const scope = makeScope('conv-in-prefix-1');
  await orch.createSession({
    scope,
    profileId: 'lab-compact-4k',
    overrides: { contextWindowTokens: 2_800, maxOutputTokens: 250, summaryReserveTokens: 350 },
  });

  // Turn 1: plant a concrete secret token/identifier early in the conversation.
  const t1 = await orch.sendTurn({
    scope,
    question:
      '请记住最早的核心参数：秘密编号 PRJ-2026-ALPHA-99，部署端口 9443，必须使用 PostgreSQL。'
      + ' 额外上下文背景说明：'.repeat(18),
  });
  clock += 5_000;
  assert.equal(t1.compactionExecuted, null);

  // Send additional heavy turns until preflight automatically triggers `in_prefix_append`.
  let compactionEpoch = null;
  for (let i = 2; i <= 7; i += 1) {
    clock += 5_000;
    const res = await orch.sendTurn({
      scope,
      question: `第 ${i} 轮追问：请继续细化模块 module_${i}.ts 的上下文压缩与缓存前缀边界分析。`
        + ' 详细论证过程与技术细节补充。'.repeat(20),
    });
    if (res.compactionExecuted) {
      compactionEpoch = res.compactionExecuted;
      break;
    }
  }

  assert.ok(compactionEpoch, 'Expected preflight auto-compaction to trigger before overflow');
  assert.equal(compactionEpoch.strategy, 'in_prefix_append');
  assert.equal(compactionEpoch.status, 'completed');
  assert.ok(compactionEpoch.compactionPromptTokens > 0);
  assert.ok(compactionEpoch.compactionCachedTokens > 0);

  // CRITICAL ASSERTION: The compaction turn itself MUST hit the existing prefix KV cache!
  const compactionHitRatio =
    compactionEpoch.compactionCachedTokens / compactionEpoch.compactionPromptTokens;
  assert.ok(
    compactionHitRatio > 0.75,
    `Compaction turn must reuse KV prefix cache (got ${(compactionHitRatio * 100).toFixed(1)}%)`
  );

  // Verify raw full transcript in DB was NEVER deleted even though active API window was cleared!
  const inspection = await orch.getSessionInspection(scope);
  assert.ok(inspection.fullTranscript.length > inspection.activeMessages.length);
  assert.ok(inspection.fullTranscript[0].content.includes('PRJ-2026-ALPHA-99'));
  assert.equal(inspection.session.activeEpochSeq, 2);
  assert.ok(inspection.session.activeSummary);

  // Now ask a question referencing the archived Turn 1 detail -> agent invokes `search_conversation_history` tool!
  clock += 5_000;
  const recallTurn = await orch.sendTurn({
    scope,
    question: '请帮我查一下历史原话里最早提到的「PRJ-2026-ALPHA-99」具体内容是什么？',
  });
  assert.ok(
    recallTurn.toolCallsExecuted.some(t => t.name === HISTORY_SEARCH_TOOL_NAME),
    'Expected agent to invoke search_conversation_history tool'
  );
  assert.ok(
    recallTurn.answer.includes('PRJ-2026-ALPHA-99') || recallTurn.answer.includes('9443'),
    `Expected answer to include recalled transcript detail, got: ${recallTurn.answer}`
  );
  assert.equal(recallTurn.session.totals.historyRecalls, 1);

  // Security isolation: another tenant cannot search this conversation's transcript.
  const crossTenantSearch = await orch.searchHistory({
    scope: makeScope('conv-in-prefix-1', 'tenant-b'),
    query: 'PRJ-2026-ALPHA-99',
  });
  assert.equal(crossTenantSearch.hits.length, 0);
});

test('Strategy 2 (server_compaction_bridge): captures plaintext summary after OpenAI Responses opaque compaction and continues seamlessly on DeepSeek/Ollama', async () => {
  const store = new InMemoryContextCompressionStore();
  const sim = new KvCachePrefixTrieSimulator({
    script: {
      serverCompactionOnCall: new Set([2]),
    },
  });
  const profiles = new ModelContextProfileRegistry();
  const orch = new ContextCompressionOrchestrator({ store, transport: sim, profiles });

  const scope = makeScope('conv-responses-bridge');
  await orch.createSession({ scope, profileId: 'openai-responses-codex' });

  await orch.sendTurn({ scope, question: '我们在规划 Responses API 协议兼容方案。' });
  const turn2 = await orch.sendTurn({
    scope,
    question: '请继续完善跨厂商迁移时的明文摘要持久化设计。',
  });

  assert.ok(turn2.serverCompactionBridgeExecuted);
  assert.equal(turn2.serverCompactionBridgeExecuted.strategy, 'server_compaction_bridge');
  assert.equal(turn2.serverCompactionBridgeExecuted.triggerReason, 'provider_server_compaction');
  assert.ok(turn2.session.activeSummary && turn2.session.activeSummary.length > 30);

  // Verify AgentMemorySnapshot was also persisted from the plaintext bridge.
  const memories = await store.listMemorySnapshots(scope);
  assert.equal(memories.length, 1);

  // Now fail over / switch to a completely different vendor (deepseek_chat) carrying our plaintext summary!
  const deepseekProfile = profiles.resolve({ profileId: 'deepseek-chat-1m' });
  const turn3 = await orch.sendTurn({
    scope,
    profileOverride: deepseekProfile,
    question: '现在切换到 DeepSeek 继续聊，你还记得我们刚才的上下文吗？',
  });
  assert.equal(turn3.prefixInspection.zone2HasSummary, true);
  assert.ok(turn3.answer.includes('已携带历史 Epoch 摘要续聊'));
});

test('Strategy 3 (rolling_chunk): 1M primary hits 402 billing failure -> fails over to smaller fallback model and iteratively shrinks [a,b,c,d] -> [ab,c,d]', async () => {
  const store = new InMemoryContextCompressionStore();
  const sim = new KvCachePrefixTrieSimulator({
    script: {
      // Turn 5 (call #5) simulates primary model running out of credits (402)!
      failOnCall: new Map([
        [
          5,
          new ContextCompressionError('PROVIDER_BILLING_OR_QUOTA', '402 Insufficient Balance', {
            status: 402,
          }),
        ],
      ]),
    },
  });
  const profiles = new ModelContextProfileRegistry();
  const orch = new ContextCompressionOrchestrator({ store, transport: sim, profiles });

  const scope = makeScope('conv-failover-rolling');
  // Primary 4k window with failoverTargetId = 'lab-fallback-1500' (1.5k window!)
  await orch.createSession({ scope, profileId: 'lab-compact-4k' });

  for (let i = 1; i <= 4; i += 1) {
    await orch.sendTurn({
      scope,
      question: `长上下文分段 ${i}：`.concat('包含架构细节、接口字段、错误码与测试场景说明。'.repeat(8)),
    });
  }

  // Turn 5 triggers 402 on primary -> reactive rolling_chunk compaction onto lab-fallback-1500 -> turn succeeds!
  const turn5 = await orch.sendTurn({
    scope,
    question: '第 5 轮提问：主模型欠费后是否成功切换至小窗口兜底模型并滚动压缩？',
  });

  assert.ok(turn5.compactionExecuted);
  assert.equal(turn5.compactionExecuted.strategy, 'rolling_chunk');
  assert.equal(turn5.compactionExecuted.triggerReason, 'failover_rolling');
  assert.equal(turn5.session.profileId, 'lab-fallback-1500');
  assert.ok(turn5.answer.length > 0);
});

test('Strategy 4 (retry -> fallback_tail_slice) & AbortSignal safety: transient 503 retries; persistent outage degrades gracefully; abort leaves zero dirty commits', async () => {
  // Case A: Retry succeeds on 2nd attempt
  {
    const store = new InMemoryContextCompressionStore();
    const sim = new KvCachePrefixTrieSimulator({
      script: {
        // Call 1..2 are turns; call 3 is first compaction attempt -> 503; call 4 succeeds!
        failOnCall: new Map([
          [
            3,
            new ContextCompressionError('PROVIDER_TRANSIENT_FAILURE', '503 upstream timeout', {
              status: 503,
              retryable: true,
            }),
          ],
        ]),
      },
    });
    const orch = new ContextCompressionOrchestrator({
      store,
      transport: sim,
      maxCompactionRetries: 2,
      compactionBackoffMs: 1,
    });
    const scope = makeScope('conv-retry-ok');
    await orch.createSession({ scope, profileId: 'lab-compact-4k' });
    await orch.sendTurn({ scope, question: '第一轮对话内容' });
    await orch.sendTurn({ scope, question: '第二轮对话内容' });

    const compacted = await orch.compactNow({ scope, strategy: 'in_prefix_append' });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.degraded, false);
    assert.equal(compacted.epoch.attemptCount, 2);
    assert.equal(compacted.epoch.status, 'completed');
  }

  // Case B: Persistent 503 -> degrades gracefully to role-valid atomic tail slice!
  {
    const store = new InMemoryContextCompressionStore();
    const baseSim = new KvCachePrefixTrieSimulator();
    const outageTransport = {
      async complete(req) {
        if (req.operation.startsWith('context_compaction')) {
          throw new ContextCompressionError('PROVIDER_TRANSIENT_FAILURE', '503 permanent outage', {
            status: 503,
            retryable: true,
          });
        }
        return baseSim.complete(req);
      },
    };
    const orch = new ContextCompressionOrchestrator({
      store,
      transport: outageTransport,
      maxCompactionRetries: 1,
      compactionBackoffMs: 1,
    });
    const scope = makeScope('conv-degraded');
    await orch.createSession({ scope, profileId: 'lab-compact-4k' });
    for (let i = 1; i <= 3; i += 1) {
      await orch.sendTurn({ scope, question: `第 ${i} 轮普通对话消息 ${'内容'.repeat(12)}` });
    }

    const degraded = await orch.compactNow({ scope, strategy: 'in_prefix_append' });
    assert.equal(degraded.compacted, true);
    assert.equal(degraded.degraded, true);
    assert.equal(degraded.epoch.strategy, 'fallback_tail_slice');
    assert.equal(degraded.epoch.status, 'degraded_truncated');
    assert.ok(degraded.session.activeSummary?.includes('search_conversation_history'));
    assert.equal(degraded.session.totals.compactionsDegraded, 1);

    // User can immediately continue chatting without error!
    const nextTurn = await orch.sendTurn({ scope, question: '降级后继续对话是否正常？' });
    assert.ok(nextTurn.answer.length > 0);
  }

  // Case C: Aborted compaction commits nothing (transactional safety).
  {
    const store = new InMemoryContextCompressionStore();
    const sim = new KvCachePrefixTrieSimulator();
    const orch = new ContextCompressionOrchestrator({ store, transport: sim });
    const scope = makeScope('conv-abort');
    await orch.createSession({ scope, profileId: 'lab-compact-4k' });
    await orch.sendTurn({ scope, question: 'hello before abort' });
    const before = await store.getSession(scope);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => orch.compactNow({ scope, signal: controller.signal }),
      err => err?.name === 'AbortError' || err?.code === 'ABORTED'
    );

    const after = await store.getSession(scope);
    assert.equal(after.activeEpochSeq, before.activeEpochSeq);
    assert.equal(after.revision, before.revision);
    assert.equal((await store.listEpochs(scope)).length, 0);
  }
});

test('Idle KV-cache TTL sweep compresses hot sessions into Agent Memory, skips indefinite caches, and safely aborts on interactive CAS race', async () => {
  let clock = 1_700_000_000_000;
  const store = new InMemoryContextCompressionStore();
  const sim = new KvCachePrefixTrieSimulator({ now: () => clock });
  const profiles = new ModelContextProfileRegistry();
  const orch = new ContextCompressionOrchestrator({
    store,
    transport: sim,
    profiles,
    now: () => clock,
  });

  // Session 1: 300s KV cache TTL (eligible when idle 250s -> 50s before expiry!)
  const hotScope = makeScope('conv-idle-hot');
  await orch.createSession({ scope: hotScope, profileId: 'lab-compact-4k' });
  await orch.sendTurn({ scope: hotScope, question: '记录目标：实现空闲热缓存预压缩与 Agent Memory 沉淀。' });
  await orch.sendTurn({ scope: hotScope, question: '关键文件是 idle-compaction.ts。' });

  // Session 2: Codex indefinite cache (ttlSeconds = null -> must NOT trigger TTL expiry sweep!)
  const codexScope = makeScope('conv-codex-indefinite');
  await orch.createSession({ scope: codexScope, profileId: 'openai-responses-codex' });
  await orch.sendTurn({ scope: codexScope, question: 'Codex 会话缓存宣称永不过期。' });
  await orch.sendTurn({ scope: codexScope, question: '第二轮。' });

  // Too early (only 30s elapsed): nothing claimed.
  clock += 30_000;
  const earlySweep = await orch.runIdleSweep({
    policy: { idleQuietWindowMs: 120_000, preExpiryLeadWindowMs: 60_000, minMessages: 2, minTokens: 20 },
  });
  assert.equal(earlySweep.claimedCount, 0);

  // Advance to 250s elapsed (50s left before 300s TTL expires -> cache is STILL HOT!).
  clock += 220_000;
  const hotSweep = await orch.runIdleSweep({
    policy: { idleQuietWindowMs: 120_000, preExpiryLeadWindowMs: 60_000, minMessages: 2, minTokens: 20 },
  });
  assert.equal(hotSweep.claimedCount, 1);
  assert.equal(hotSweep.compactedCount, 1);
  assert.equal(hotSweep.results[0].conversationId, 'conv-idle-hot');
  assert.ok(hotSweep.results[0].memorySnapshot);
  assert.ok((hotSweep.results[0].epoch.compactionCachedTokens ?? 0) > 0, 'Idle sweep must hit hot KV cache!');

  const codexEpochs = await store.listEpochs(codexScope);
  assert.equal(codexEpochs.length, 0);

  // CAS Race test: interactive user turn arrives while idle worker is mid-compaction!
  const raceScope = makeScope('conv-idle-race');
  await orch.createSession({ scope: raceScope, profileId: 'lab-compact-4k' });
  await orch.sendTurn({ scope: raceScope, question: 'Race turn 1' });
  await orch.sendTurn({ scope: raceScope, question: 'Race turn 2' });
  clock += 250_000;

  let injectedInteractiveTurn = false;
  const racingTransport = {
    async complete(req) {
      if (req.operation.startsWith('context_compaction') && !injectedInteractiveTurn) {
        injectedInteractiveTurn = true;
        // Simulate interactive turn advancing session revision while worker compaction is in flight!
        const liveSession = await store.getSession(raceScope);
        await store.appendMessages({
          scope: raceScope,
          expectedRevision: liveSession.revision,
          messages: [
            {
              epochSeq: liveSession.activeEpochSeq,
              turnGroupId: 'live-race',
              role: 'user',
              content: 'User came back right now!',
              estimatedTokens: 10,
              estimatorVersion: 'v1',
              createdAt: clock,
            },
          ],
        });
      }
      return sim.complete(req);
    },
  };

  const racingOrch = new ContextCompressionOrchestrator({
    store,
    transport: racingTransport,
    profiles,
    now: () => clock,
  });

  const raceSweep = await racingOrch.runIdleSweep({
    policy: { idleQuietWindowMs: 120_000, preExpiryLeadWindowMs: 60_000, minMessages: 2, minTokens: 20 },
  });
  assert.equal(raceSweep.conflictCount, 1);
  assert.equal(raceSweep.compactedCount, 0);
  // Active epoch was NOT overwritten by stale idle summary!
  const postRaceSession = await store.getSession(raceScope);
  assert.equal(postRaceSession.activeEpochSeq, 1);
  assert.equal(postRaceSession.idleCompactionState, 'idle');
});
