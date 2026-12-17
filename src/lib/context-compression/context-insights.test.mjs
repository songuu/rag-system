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
  dissectRequestTokens,
  dissectCallTiming,
  buildSessionContextDissection,
  buildCrossSessionInsights,
  ContextCompressionOrchestrator,
  InMemoryContextCompressionStore,
  KvCachePrefixTrieSimulator,
  ModelContextProfileRegistry,
  HISTORY_SEARCH_TOOL_DEFINITION,
  formatEpochSummaryBlock,
  formatTurnWithRetrievedEvidence,
  computeWindowBudgetThreshold,
} = await import('./index.ts');

test('dissectRequestTokens accurately separates all 9 context categories and anchors unattributed delta to provider inputTokens', () => {
  const mergedSystem = `Static system rules.\n\n${formatEpochSummaryBlock('Old epoch decisions & constraints.', 2)}`;
  const userWithRag = formatTurnWithRetrievedEvidence('请基于资料回答问题', [
    { source: 'spec.md', content: 'Evidence paragraph about KV cache prefix matching.' },
  ]);

  const counts = dissectRequestTokens({
    tools: [HISTORY_SEARCH_TOOL_DEFINITION],
    messages: [
      { role: 'system', content: mergedSystem },
      { role: 'user', content: userWithRag },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'search_conversation_history', argumentsJson: '{"query":"spec"}' }],
      },
      { role: 'tool', toolCallId: 'tc-1', toolName: 'search_conversation_history', content: '{"hits":[{"seq":1}]}' },
    ],
    providerInputTokens: 600,
    providerOutputTokens: 120,
    providerReasoningTokens: 30,
    assistantReplyText: 'Final grounded answer.',
  });

  assert.ok(counts.tool_definitions > 0);
  assert.ok(counts.system_prompt > 0);
  assert.ok(counts.epoch_summary > 0);
  assert.ok(counts.injected_context > 0);
  assert.ok(counts.user_messages > 0);
  assert.ok(counts.tool_calls_and_results > 0);
  assert.equal(counts.model_thinking, 30);
  assert.equal(counts.model_reply, 90);

  // Total across all 9 buckets MUST equal authoritative providerInputTokens + providerOutputTokens!
  const total = Object.values(counts).reduce((s, v) => s + v, 0);
  assert.equal(total, 720);
});

test('dissectCallTiming separates model wait, thinking, reply, tool args, tool exec and overhead', () => {
  const timing = dissectCallTiming({
    providerLatencyMs: 200,
    toolExecMs: 45,
    overheadMs: 12,
    outputTokens: 100,
    reasoningTokens: 25,
    hasToolCalls: true,
  });
  assert.ok(timing.model_wait > 0);
  assert.ok(timing.model_thinking > 0);
  assert.ok(timing.tool_args > 0);
  assert.equal(timing.tool_exec, 45);
  assert.equal(timing.other_overhead, 12);
});

test('buildSessionContextDissection and buildCrossSessionInsights aggregate real multi-turn orchestrator telemetry', async () => {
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

  const scope = { tenantId: 'local-dev', corpusId: 'context-management-lab', actorId: 'a', conversationId: 'dissect-1' };
  await orch.createSession({
    scope,
    profileId: 'deepseek-chat-1m',
    overrides: { contextWindowTokens: 2_600, maxOutputTokens: 250, summaryReserveTokens: 350 },
  });

  await orch.sendTurn({
    scope,
    question: '请记住锚点 INSIGHT-KEY-888。' + '详细技术分析内容。'.repeat(18),
    retrievedSnippets: [{ source: 'kv.md', content: 'Prefix cache hits require frozen Zone 0 tools.' }],
  });
  clock += 10_000;
  await orch.sendTurn({
    scope,
    question: '第二轮继续深入讨论。' + '扩展上下文讨论内容。'.repeat(18),
  });
  clock += 10_000;
  await orch.compactNow({ scope, strategy: 'in_prefix_append', exportMemorySnapshot: true });
  clock += 10_000;
  await orch.sendTurn({
    scope,
    question: '请帮我查一下之前历史原话里 INSIGHT-KEY-888 是什么？',
  });

  const session = await store.getSession(scope);
  const profile = profiles.resolve({
    profileId: session.profileId,
    overrides: session.profileOverrides,
  });
  const [activeMessages, requests, events, epochs] = await Promise.all([
    store.getActiveWindowMessages(scope),
    store.listRequestTelemetry(scope),
    store.listContextEvents(scope),
    store.listEpochs(scope),
  ]);

  const threshold = computeWindowBudgetThreshold(profile, session.emaSampleCount);
  const dissection = buildSessionContextDissection({
    session,
    profile,
    tools: [HISTORY_SEARCH_TOOL_DEFINITION],
    activeMessages,
    requests,
    events,
    epochs,
    triggerThresholdTokens: threshold.triggerThresholdTokens,
  });

  assert.ok(dissection.stepTimeline.length >= 4);
  assert.ok(dissection.stepTimeline.some(p => p.isCompaction));
  assert.ok(dissection.zoneInventory.some(z => z.zone === 'zone0_tool'));
  assert.ok(dissection.zoneInventory.some(z => z.zone === 'zone1_system'));
  assert.ok(dissection.zoneInventory.some(z => z.zone === 'zone2_summary'));
  assert.ok(dissection.zoneInventory.some(z => z.zone === 'zone3_active'));
  assert.ok(dissection.events.some(e => e.kind === 'compaction'));
  assert.ok(dissection.events.some(e => e.kind === 'history_recall'));
  assert.ok(dissection.events.some(e => e.kind === 'context_injection'));

  // Regression guard: DeepSeek merges Zone 1 (which mentions `<conversation_memory>` in prose)
  // and Zone 2 (`<conversation_memory authority="non-citable" epoch="N">`).
  // Window occupancy slices MUST match Zone 0 / Zone 1 / Zone 2 / Tool Call inventory exactly.
  const sliceMap = new Map(dissection.currentWindowSlices.map(s => [s.key, s.value]));
  const zone0Tokens = dissection.zoneInventory
    .filter(z => z.zone === 'zone0_tool')
    .reduce((sum, z) => sum + z.tokens, 0);
  const zone1Tokens = dissection.zoneInventory
    .filter(z => z.zone === 'zone1_system')
    .reduce((sum, z) => sum + z.tokens, 0);
  const zone2Tokens = dissection.zoneInventory
    .filter(z => z.zone === 'zone2_summary')
    .reduce((sum, z) => sum + z.tokens, 0);
  const toolCallTokens = dissection.zoneInventory
    .filter(z => z.category === 'tool_calls_and_results')
    .reduce((sum, z) => sum + z.tokens, 0);
  assert.equal(sliceMap.get('tool_definitions'), zone0Tokens);
  assert.equal(sliceMap.get('system_prompt'), zone1Tokens);
  assert.equal(sliceMap.get('epoch_summary'), zone2Tokens);
  assert.equal(sliceMap.get('tool_calls_and_results'), toolCallTokens);

  const insights = buildCrossSessionInsights({
    sessions: [session],
    requests,
    events,
    epochs,
    range: '30d',
    now: clock,
  });

  assert.equal(insights.kpis.totalSessions, 1);
  assert.equal(insights.kpis.compactedSessions, 1);
  assert.ok(insights.kpis.totalTokens > 0);
  assert.ok(insights.kpis.cacheHitRatio > 0);
  assert.ok(insights.kpis.totalToolCalls >= 1);
  assert.equal(insights.activityHeatmap.length, 56);
  assert.equal(insights.rangeUsageSeries.length, 30);
  assert.ok(insights.distributions.profiles.length >= 1);
  assert.ok(insights.distributions.strategies.length >= 1);
  assert.ok(insights.distributions.tools.length >= 1);
  assert.ok(insights.distributions.events.length >= 1);
});
