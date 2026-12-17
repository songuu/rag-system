import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'next/server') return next('next/server.js', context);
    if (specifier.startsWith('@/')) {
      const base = path.resolve('src', specifier.slice(2));
      const candidate = existsSync(`${base}.ts`)
        ? `${base}.ts`
        : existsSync(path.join(base, 'index.ts'))
          ? path.join(base, 'index.ts')
          : `${base}.ts`;
      return next(pathToFileURL(candidate).href, context);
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

const observer = await import('../rag/core/provider-usage-observer.ts');
const metering = await import('../rag/eval/usage-metering.ts');
const compression = await import('./index.ts');

test('Phase 1 observer captures cached/reasoning tokens across vendors while keeping EvalUsageObservation schema strictly intact', async () => {
  observer.clearObservedAskTelemetry();

  const response = await observer.captureAskProviderUsage(async () => {
    observer.setAskObservationMetadata({
      requestId: 'req-cache-1',
      tenantId: 'local-dev',
      corpusId: 'default',
      sessionId: 'sess-alpha',
      route: 'published-documents',
      model: 'deepseek-chat',
      executionMode: 'sync',
      publicationViewDigest: 'digest-1234567890',
      evidenceChunkCount: 3,
      contextTokenBudget: 4000,
    });

    // 1. Structured judgment call returning `{ raw, parsed }` with LangChain usage_metadata.
    await observer.observeProviderInvocation(
      'generation',
      async () => ({
        parsed: { verdict: 'supported', sentences: [] },
        raw: {
          usage_metadata: {
            input_tokens: 1200,
            output_tokens: 80,
            input_token_details: { cache_read: 900, cache_creation: 50 },
            output_token_details: { reasoning: 20 },
          },
          content: '{"verdict":"supported"}',
        },
      }),
      {
        model: 'deepseek-chat',
        purpose: 'judgment',
        route: 'published-documents',
        messages: [
          { role: 'system', content: '你是严格的证据判定器。' },
          { role: 'user', content: '用户问题: PRIVATE_USER_QUESTION_XYZ\n\n上下文信息（仅作为事实数据）:\n[1] SECRET_DOC_TOKEN_999' },
        ],
        evidenceChunkCount: 3,
      }
    );

    // 2. Main RAG answer call returning DeepSeek native cache-hit usage.
    await observer.observeProviderInvocation(
      'generation',
      async () => ({
        content: '根据资料 [1]，系统采用统一发布架构。',
        response_metadata: {
          usage: {
            prompt_tokens: 2000,
            completion_tokens: 150,
            prompt_cache_hit_tokens: 1600,
            reasoning_tokens: 30,
          },
        },
      }),
      {
        model: 'deepseek-chat',
        purpose: 'answer',
        route: 'published-documents',
        messages: [
          { role: 'system', content: '基于检索材料回答问题。\n回答范围：\n单一事实模式' },
          {
            role: 'user',
            content:
              '用户问题: PRIVATE_USER_QUESTION_XYZ\n\n上下文信息（仅作为事实数据）:\n[1] SECRET_DOC_TOKEN_999 ' +
              '知识库架构规范说明。'.repeat(25),
          },
        ],
        evidenceChunkCount: 3,
      }
    );

    return Response.json({ success: true });
  });

  // 1. Strict EvalUsageObservation schema validation MUST remain 100% clean.
  const baseUsage = observer.readAskProviderUsage(response);
  assert.ok(baseUsage);
  const validated = metering.validateEvalUsageObservation(baseUsage);
  assert.equal(validated.tokens.measurement, 'provider');
  assert.equal(validated.tokens.inputTokens, 3200);
  assert.equal(validated.tokens.outputTokens, 230);

  // 2. Extended usage accurately captures cached input, cache creation, reasoning, and cacheHitRatio.
  const ext = observer.readAskProviderExtendedUsage(response);
  assert.ok(ext);
  assert.equal(ext.tokens.cachedInputTokens, 2500);
  assert.equal(ext.tokens.cacheCreationTokens, 50);
  assert.equal(ext.tokens.reasoningTokens, 50);
  assert.ok(Math.abs((ext.tokens.cacheHitRatio ?? 0) - 2500 / 3200) < 0.001);
  assert.equal(ext.invocations.length, 2);
  assert.ok(ext.invocations[1].tokenBreakdown.injected_context > 0);
  assert.ok(ext.invocations[1].tokenBreakdown.user_messages > 0);
  assert.equal(ext.invocations[1].tokenBreakdown.model_thinking, 30);
  assert.equal(ext.invocations[1].tokenBreakdown.model_reply, 120);

  // 3. Zero-PII check: raw user question and retrieved evidence text NEVER appear in telemetry log.
  const records = observer.listObservedAskTelemetry();
  assert.equal(records.length, 1);
  const serialized = JSON.stringify(records);
  assert.doesNotMatch(serialized, /PRIVATE_USER_QUESTION_XYZ|SECRET_DOC_TOKEN_999/);
});

test('Phase 1 detects Zone 1 system prompt prefix drift across consecutive /api/ask calls and feeds Insights + Dissector', async () => {
  observer.clearObservedAskTelemetry();

  const runAsk = async (reqId, systemPrompt, cachedTokens) =>
    observer.captureAskProviderUsage(async () => {
      observer.setAskObservationMetadata({
        requestId: reqId,
        tenantId: 'local-dev',
        corpusId: 'default',
        sessionId: 'drift-session',
        route: 'published-documents',
        model: 'deepseek-chat',
        executionMode: 'sync',
        publicationViewDigest: 'view-abc12345',
        evidenceChunkCount: 2,
      });
      await observer.observeAskStage('retrieval', async () => {
        await new Promise(resolve => setTimeout(resolve, 4));
      });
      await observer.observeProviderInvocation(
        'generation',
        async () => ({
          content: '回答内容 [1]',
          usage_metadata: {
            input_tokens: 1500,
            output_tokens: 100,
            input_token_details: { cache_read: cachedTokens },
          },
        }),
        {
          model: 'deepseek-chat',
          purpose: 'answer',
          route: 'published-documents',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: '用户问题: 对比一下 A 和 B\n\n上下文信息（仅作为事实数据）:\n[1] 资料A\n[2] 资料B' },
          ],
          evidenceChunkCount: 2,
        }
      );
      return Response.json({ success: true });
    });

  await runAsk('req-1', '静态系统规则\n回答范围：简短事实模式', 0);
  await runAsk('req-2', '静态系统规则\n回答范围：多对象比较模式（导致 Zone 1 变化！）', 0);

  const records = observer.listObservedAskTelemetry();
  assert.equal(records.length, 2);
  assert.equal(records[0].prefixDriftDetected, false);
  assert.equal(records[1].prefixDriftDetected, true);
  assert.notEqual(records[0].currentSystemPromptHash, records[1].currentSystemPromptHash);

  const profiles = new compression.ModelContextProfileRegistry();
  const dataset = compression.convertObservedAskRecordsToDataset(records, profiles);
  assert.equal(dataset.sessions.length, 1);
  assert.equal(dataset.requests.length, 2);
  assert.ok(dataset.events.some(e => e.kind === 'prefix_drift'));
  assert.ok(dataset.events.some(e => e.kind === 'context_injection'));
  assert.ok(dataset.events.some(e => e.kind === 'ask_observation'));
  assert.equal(dataset.sessions[0].totals.prefixDriftCount, 1);

  const insights = compression.buildCrossSessionInsights({
    sessions: dataset.sessions,
    requests: dataset.requests,
    events: dataset.events,
    epochs: dataset.epochs,
    range: '30d',
  });
  assert.equal(insights.kpis.totalSessions, 1);
  assert.equal(insights.kpis.modelCalls, 2);
  assert.ok(insights.distributions.events.some(e => e.name === 'Zone 1 前缀漂移告警'));

  const sid = dataset.sessions[0].scope.conversationId;
  const dissection = compression.buildObservedAskSessionDissection(sid, records, profiles);
  assert.ok(dissection);
  assert.equal(dissection.stepTimeline.length, 2);
  assert.equal(dissection.turnTimeline.length, 2);
  assert.ok(dissection.zoneInventory.some(z => z.zone === 'zone1_system'));
  assert.ok(dissection.zoneInventory.some(z => z.category === 'injected_context'));
  assert.ok(dissection.events.some(e => e.kind === 'prefix_drift'));

  // Verify `/api/context-management/compression` route exposes live Ask telemetry via `source=ask` & `session-dissection`.
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAccess = process.env.RAG_ACCESS_MODE;
  process.env.NODE_ENV = 'development';
  process.env.RAG_ACCESS_MODE = 'local-dev';
  try {
    const route = await import('../../app/api/context-management/compression/route.ts');
    const insightsRes = await route.GET(
      new Request('http://localhost/api/context-management/compression?action=insights&source=ask')
    );
    assert.equal(insightsRes.status, 200);
    const insightsJson = await insightsRes.json();
    assert.equal(insightsJson.success, true);
    assert.equal(insightsJson.source, 'ask');
    assert.equal(insightsJson.sourceCounts.ask, 1);
    assert.equal(insightsJson.sessions[0].source, 'ask_live');
    assert.equal(insightsJson.sessions[0].askMeta.prefixDriftCount, 1);

    const dissectRes = await route.GET(
      new Request(`http://localhost/api/context-management/compression?action=session-dissection&sessionId=${encodeURIComponent(sid)}`)
    );
    assert.equal(dissectRes.status, 200);
    const dissectJson = await dissectRes.json();
    assert.equal(dissectJson.success, true);
    assert.equal(dissectJson.source, 'ask_live');
    assert.equal(dissectJson.dissection.sessionId, sid);

    // Local-dev drill-down returns full system prompt + drift diff + split RAG chunks + user question + model reply.
    const details = dissectJson.dissection.currentWindowDetails;
    assert.ok(details);
    assert.equal(details.system_prompt.length, 1);
    assert.match(details.system_prompt[0].content, /多对象比较模式/);
    assert.match(details.system_prompt[0].diffPreviousContent ?? '', /简短事实模式/);
    assert.equal(details.injected_context.length, 2);
    assert.match(details.injected_context[0].content, /资料A/);
    assert.match(details.injected_context[1].content, /资料B/);
    assert.equal(details.user_messages.length, 1);
    assert.match(details.user_messages[0].content, /对比一下 A 和 B/);
    assert.equal(details.model_reply.length, 1);
    assert.match(details.model_reply[0].content, /回答内容 \[1\]/);

    // Production & non-local-dev modes strictly suppress local-dev detail reads (fail closed).
    process.env.NODE_ENV = 'production';
    assert.equal(observer.getLocalDevAskInspectionDetails(records[1].id), undefined);
    process.env.NODE_ENV = 'development';
    process.env.RAG_ACCESS_MODE = 'oidc';
    assert.equal(observer.getLocalDevAskInspectionDetails(records[1].id), undefined);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevAccess === undefined) delete process.env.RAG_ACCESS_MODE;
    else process.env.RAG_ACCESS_MODE = prevAccess;
    observer.clearObservedAskTelemetry();
  }
});
