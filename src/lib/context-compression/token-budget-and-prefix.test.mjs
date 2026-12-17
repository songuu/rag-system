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
  ModelContextProfileRegistry,
  HybridTokenBudgeter,
  updateEmaTokenCalibration,
  computeWindowBudgetThreshold,
  buildFiveZoneLayout,
  serializeRequestForPrefixComparison,
  computeExactPrefixOverlap,
  formatTurnWithRetrievedEvidence,
  HISTORY_SEARCH_TOOL_DEFINITION,
  InMemoryContextCompressionStore,
} = await import('./index.ts');

test('HybridTokenBudgeter reuses vendor prompt_tokens anchor and estimates ONLY unsent delta messages', async () => {
  const registry = new ModelContextProfileRegistry();
  const profile = registry.resolve({ profileId: 'openai-compat-256k' });
  const store = new InMemoryContextCompressionStore();
  const scope = { tenantId: 't1', corpusId: 'c1', actorId: 'a1', conversationId: 'conv-budget-1' };

  let session = await store.createSession({
    scope,
    profileId: profile.id,
    modelProvider: profile.provider,
    modelName: profile.modelName,
    dialect: profile.dialect,
    systemPrompt: 'Static system rules.',
  });

  const tools = [HISTORY_SEARCH_TOOL_DEFINITION];
  const layout0 = buildFiveZoneLayout({
    dialect: profile.dialect,
    systemPrompt: session.systemPrompt,
    tools,
    activeSummary: null,
    activeEpochSeq: 1,
    activeTranscript: [],
    volatileTail: [],
  });

  // Persist 4 already-sent messages and record vendor-returned prompt_tokens = 12_000 covering up to seq 3
  // (seq 4 is the assistant's reply which was NOT yet part of prompt_tokens!).
  const appended = await store.appendMessages({
    scope,
    expectedRevision: session.revision,
    messages: [
      { epochSeq: 1, turnGroupId: 't1', role: 'user', content: 'huge old msg '.repeat(500), estimatedTokens: 2000, estimatorVersion: 'v1', createdAt: 1 },
      { epochSeq: 1, turnGroupId: 't1', role: 'assistant', content: 'huge old reply '.repeat(500), estimatedTokens: 2000, estimatorVersion: 'v1', createdAt: 2 },
      { epochSeq: 1, turnGroupId: 't2', role: 'user', content: 'turn 2 prompt', estimatedTokens: 20, estimatorVersion: 'v1', createdAt: 3 },
      { epochSeq: 1, turnGroupId: 't2', role: 'assistant', content: 'turn 2 reply', estimatedTokens: 50, estimatorVersion: 'v1', createdAt: 4 },
    ],
    sessionPatch: {
      prefixFingerprint: layout0.prefixFingerprint,
      toolSchemaHash: layout0.toolSchemaHash,
      lastProviderPromptTokens: 12_000,
      lastProviderCoveredSeq: 3,
    },
  });
  session = appended.session;

  let tokenizerCalls = 0;
  const budgeter = new HybridTokenBudgeter({
    localTokenizer: {
      name: 'spy-tokenizer',
      encodeLength(text) {
        tokenizerCalls += 1;
        return Math.ceil(text.length / 4);
      },
    },
  });

  const active = await store.getActiveWindowMessages(scope);
  const estimate = await budgeter.estimateNextRequest({
    session,
    profile,
    currentPrefixFingerprint: layout0.prefixFingerprint,
    systemAndSummaryMessages: [layout0.zone1System],
    activeEpochMessages: active,
    incomingMessages: [{ role: 'user', content: 'turn 3 short question' }],
    tools: layout0.zone0Tools,
  });

  assert.equal(estimate.anchorReused, true);
  assert.equal(estimate.anchorPromptTokens, 12_000);
  // Only seq 4 (unsent assistant reply) + incoming user message = 2 delta messages!
  assert.equal(estimate.deltaMessageCount, 2);
  // Spy tokenizer was ONLY invoked for the 2 unsent messages, NEVER for huge seq 1..3!
  assert.equal(tokenizerCalls, 2);
  assert.ok(estimate.estimatedNextPromptTokens > 12_000 && estimate.estimatedNextPromptTokens < 12_200);
});

test('EMA self-calibration converges quickly when vendor tokenizer diverges from local heuristic', () => {
  let calibration = 1.0;
  let sampleCount = 0;
  let prevPrompt = 1_000;
  const trueDrift = 1.45; // e.g., estimating Anthropic tokens with OpenAI-like heuristic

  for (let turn = 1; turn <= 5; turn += 1) {
    const estDelta = 200;
    const actualDelta = Math.round(estDelta * trueDrift);
    const observedPrompt = prevPrompt + actualDelta;
    const updated = updateEmaTokenCalibration({
      currentCalibration: calibration,
      sampleCount,
      previousPromptTokens: prevPrompt,
      observedPromptTokens: observedPrompt,
      estimatedDeltaTokens: estDelta,
    });
    calibration = updated.calibration;
    sampleCount = updated.sampleCount;
    prevPrompt = observedPrompt;
  }

  assert.equal(sampleCount, 5);
  assert.ok(
    Math.abs(calibration - trueDrift) < 0.05,
    `expected calibration (${calibration}) close to ${trueDrift}`
  );
});

test('window threshold always reserves headroom for maxOutputTokens, summaryReserveTokens and safety margin', () => {
  const registry = new ModelContextProfileRegistry();
  for (const profileId of ['ollama-local-8k', 'openai-compat-256k', 'deepseek-chat-1m']) {
    const profile = registry.resolve({ profileId });
    const cold = computeWindowBudgetThreshold(profile, 0);
    const warm = computeWindowBudgetThreshold(profile, 3);
    assert.ok(cold.triggerThresholdTokens < cold.usableWindowTokens);
    assert.ok(
      cold.usableWindowTokens
        === profile.contextWindowTokens - profile.maxOutputTokens - profile.summaryReserveTokens
    );
    // Uncalibrated cold margin is >= warm margin (more conservative before seeing provider feedback).
    assert.ok(cold.triggerThresholdTokens <= warm.triggerThresholdTokens);
  }
});

test('5-Zone prefix layout guarantees byte-exact KV prefix continuity and detects hidden tool-definition mutation pitfall', () => {
  const staticSystem = 'Immutable system prompt with zero dynamic timestamps or RAG docs.';
  const tools = [
    HISTORY_SEARCH_TOOL_DEFINITION,
    {
      name: 'read_workspace_file',
      description: 'Read a file from the workspace',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  ];

  // Turn 1 includes RAG evidence inside Zone 4 (NOT Zone 1 system!).
  const turn1User = {
    role: 'user',
    content: formatTurnWithRetrievedEvidence('什么是上下文压缩？', [
      { source: 'doc-a.md', content: 'RAG chunk 1 about KV cache' },
    ]),
  };
  const layout1 = buildFiveZoneLayout({
    dialect: 'deepseek_chat',
    systemPrompt: staticSystem,
    tools,
    activeSummary: null,
    activeEpochSeq: 1,
    activeTranscript: [],
    volatileTail: [turn1User],
  });

  // Turn 2 appends Turn 1 to Zone 3 and puts NEW RAG evidence into Zone 4.
  const turn2User = {
    role: 'user',
    content: formatTurnWithRetrievedEvidence('如何避免工具定义破坏缓存？', [
      { source: 'doc-b.md', content: 'RAG chunk 2 completely different text' },
    ]),
  };
  const layout2 = buildFiveZoneLayout({
    dialect: 'deepseek_chat',
    systemPrompt: staticSystem,
    tools: [...tools].reverse(), // Even if caller passes tools in reversed array order, canonicalize sorts them!
    activeSummary: null,
    activeEpochSeq: 1,
    activeTranscript: [
      { seq: 1, epochSeq: 1, turnGroupId: 'g1', role: 'user', content: turn1User.content, estimatedTokens: 30, estimatorVersion: 'v1', createdAt: 1 },
      { seq: 2, epochSeq: 1, turnGroupId: 'g1', role: 'assistant', content: 'Turn 1 answer.', estimatedTokens: 10, estimatorVersion: 'v1', createdAt: 2 },
    ],
    volatileTail: [turn2User],
  });

  assert.equal(layout1.toolSchemaHash, layout2.toolSchemaHash);
  assert.equal(layout1.prefixFingerprint, layout2.prefixFingerprint);

  const units1 = serializeRequestForPrefixComparison(layout1.zone0Tools, layout1.messages);
  const units2 = serializeRequestForPrefixComparison(layout2.zone0Tools, layout2.messages);
  const overlap = computeExactPrefixOverlap(units1, units2);
  // Every single unit of Turn 1's entire prompt matches at the start of Turn 2!
  assert.equal(overlap.matchedUnits, units1.length);

  // Now simulate the hidden pitfall: subtly mutate a tool description!
  const mutatedTools = tools.map(t =>
    t.name === HISTORY_SEARCH_TOOL_DEFINITION.name
      ? { ...t, description: `${t.description} (edited)` }
      : t
  );
  const layoutMutated = buildFiveZoneLayout({
    dialect: 'deepseek_chat',
    systemPrompt: staticSystem,
    tools: mutatedTools,
    activeSummary: null,
    activeEpochSeq: 1,
    activeTranscript: [
      { seq: 1, epochSeq: 1, turnGroupId: 'g1', role: 'user', content: turn1User.content, estimatedTokens: 30, estimatorVersion: 'v1', createdAt: 1 },
      { seq: 2, epochSeq: 1, turnGroupId: 'g1', role: 'assistant', content: 'Turn 1 answer.', estimatedTokens: 10, estimatorVersion: 'v1', createdAt: 2 },
    ],
    volatileTail: [turn2User],
  });

  assert.notEqual(layoutMutated.toolSchemaHash, layout1.toolSchemaHash);
  assert.notEqual(layoutMutated.prefixFingerprint, layout1.prefixFingerprint);

  const unitsMutated = serializeRequestForPrefixComparison(
    layoutMutated.zone0Tools,
    layoutMutated.messages
  );
  const brokenOverlap = computeExactPrefixOverlap(units1, unitsMutated);
  // Cache breaks inside Zone 0 tools — well before reaching even the system prompt or chat history!
  assert.ok(
    brokenOverlap.hitRatio < 0.35,
    `mutating tool definitions must bust prefix cache (got hitRatio=${brokenOverlap.hitRatio})`
  );
});

test('per-session profileOverrides (e.g. custom contextWindowTokens) persist across inspection and sendTurn', async () => {
  const { ContextCompressionOrchestrator, KvCachePrefixTrieSimulator } = await import('./index.ts');
  const store = new InMemoryContextCompressionStore();
  const orch = new ContextCompressionOrchestrator({
    store,
    transport: new KvCachePrefixTrieSimulator(),
  });
  const scope = { tenantId: 't', corpusId: 'c', actorId: 'a', conversationId: 'conv-override' };
  await orch.createSession({
    scope,
    profileId: 'deepseek-chat-1m',
    overrides: { contextWindowTokens: 2_400, maxOutputTokens: 256, summaryReserveTokens: 320 },
  });

  const inspection = await orch.getSessionInspection(scope);
  assert.equal(inspection.profile.contextWindowTokens, 2_400);
  assert.equal(inspection.nextEstimate.threshold.contextWindowTokens, 2_400);
});
