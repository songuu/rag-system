import assert from 'node:assert/strict';
import http from 'node:http';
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
  createOpenAiCompatTransport,
  createOllamaChatTransport,
  createFailoverTransport,
  ModelContextProfileRegistry,
  ContextCompressionOrchestrator,
  InMemoryContextCompressionStore,
  PostgresContextCompressionStore,
  runFourStrategyKvCacheBenchmark,
  serializeRequestForPrefixComparison,
  computeExactPrefixOverlap,
} = await import('./index.ts');

test('loopback HTTP protocol tests: DeepSeek cache hit tokens, OpenAI Responses compaction, Ollama /api/chat, and 402 Failover', async t => {
  let lastSerializedUnits = [];
  let chatCalls = 0;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    if (req.url === '/deepseek/v1/chat/completions') {
      chatCalls += 1;
      const units = serializeRequestForPrefixComparison(
        (body.tools ?? []).map(t => t.function),
        body.messages ?? []
      );
      const overlap = computeExactPrefixOverlap(lastSerializedUnits, units);
      lastSerializedUnits = units;

      const promptTokens = units.length;
      const cached = overlap.matchedUnits;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `ds-${chatCalls}`,
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content:
                  body.messages.at(-1).content.includes('结构化摘要')
                    ? '### 1. 用户目标与硬性约束\n- 保持 KV 缓存命中\n### 2. 已确认事实与结论\n- DeepSeek 命中测试通过'
                    : `DeepSeek reply #${chatCalls}`,
              },
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 42,
            prompt_cache_hit_tokens: cached,
            prompt_cache_miss_tokens: promptTokens - cached,
          },
        })
      );
      return;
    }

    if (req.url === '/failover-primary/v1/chat/completions') {
      res.writeHead(402, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'insufficient balance' } }));
      return;
    }

    if (req.url === '/openai/v1/responses') {
      const isBridge = JSON.stringify(body.input).includes('结构化明文摘要');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: isBridge ? 'resp_bridge_2' : 'resp_srv_1',
          status: 'completed',
          output: isBridge
            ? [
                {
                  type: 'message',
                  content: [
                    {
                      type: 'output_text',
                      text: '### 1. 用户目标与硬性约束\n- Responses 服务端压缩明文自持摘要成功',
                    },
                  ],
                },
              ]
            : [
                { type: 'compaction', encrypted_content: 'enc_blackbox_xyz' },
                {
                  type: 'message',
                  content: [{ type: 'output_text', text: 'Responses API answer after server compaction' }],
                },
              ],
          usage: {
            input_tokens: 800,
            output_tokens: 60,
            input_tokens_details: { cached_tokens: 640 },
          },
        })
      );
      return;
    }

    if (req.url === '/ollama/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model,
          done: true,
          done_reason: 'stop',
          message: { role: 'assistant', content: 'Ollama local reply' },
          prompt_eval_count: 320,
          eval_count: 24,
        })
      );
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const profiles = new ModelContextProfileRegistry();

  // 1. DeepSeek real wire protocol + in-prefix append compaction hits KV cache over real HTTP!
  const dsTransport = createOpenAiCompatTransport({ baseUrl: `${base}/deepseek/v1`, apiKey: 'test-key' });
  const store = new InMemoryContextCompressionStore();
  const orch = new ContextCompressionOrchestrator({ store, transport: dsTransport, profiles });
  const dsScope = { tenantId: 't', corpusId: 'c', actorId: 'a', conversationId: 'loopback-ds' };
  await orch.createSession({ scope: dsScope, profileId: 'deepseek-chat-1m' });

  await orch.sendTurn({ scope: dsScope, question: '第一轮：检查 DeepSeek prompt_cache_hit_tokens 捕获。' + '详细技术说明。'.repeat(16) });
  await orch.sendTurn({ scope: dsScope, question: '第二轮：验证前缀缓存命中率。' + '更多业务上下文说明。'.repeat(16) });
  await orch.sendTurn({ scope: dsScope, question: '第三轮：持续追加不可变前缀。' + '前缀内容继续追加。'.repeat(16) });
  const t4 = await orch.sendTurn({ scope: dsScope, question: '第四轮：累积前缀后准备触发尾部追加压缩。' + '验证高比例缓存命中。'.repeat(16) });
  assert.ok(t4.turnUsage.cachedInputTokens > 0);
  assert.ok(t4.turnUsage.cacheHitRatio > 0.75);

  const comp = await orch.compactNow({ scope: dsScope, strategy: 'in_prefix_append' });
  assert.equal(comp.compacted, true);
  assert.ok(
    comp.epoch.compactionCachedTokens / comp.epoch.compactionPromptTokens > 0.7,
    `Wire-level DeepSeek compaction turn must hit prefix KV cache (got ${comp.epoch.compactionCachedTokens}/${comp.epoch.compactionPromptTokens})`
  );

  // 2. OpenAI Responses API server compaction detection -> plaintext bridge over real HTTP!
  const respTransport = createOpenAiCompatTransport({ baseUrl: `${base}/openai/v1`, apiKey: 'test-key' });
  const respOrch = new ContextCompressionOrchestrator({
    store: new InMemoryContextCompressionStore(),
    transport: respTransport,
    profiles,
  });
  const respScope = { tenantId: 't', corpusId: 'c', actorId: 'a', conversationId: 'loopback-resp' };
  await respOrch.createSession({ scope: respScope, profileId: 'openai-responses-codex' });
  const rTurn = await respOrch.sendTurn({ scope: respScope, question: '触发服务端压缩' });
  assert.ok(rTurn.serverCompactionBridgeExecuted);
  assert.ok(rTurn.session.activeSummary?.includes('明文自持摘要成功'));

  // 3. Ollama + 402 Failover transport over real HTTP!
  const ollamaTransport = createOllamaChatTransport({ baseUrl: `${base}/ollama` });
  const failingPrimary = createOpenAiCompatTransport({ baseUrl: `${base}/failover-primary/v1` });
  const failover = createFailoverTransport({
    primary: failingPrimary,
    fallback: ollamaTransport,
    fallbackProfile: profiles.resolve({ profileId: 'ollama-local-32k' }),
  });
  const foResp = await failover.complete({
    profile: profiles.resolve({ profileId: 'deepseek-chat-1m' }),
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxOutputTokens: 128,
    operation: 'failover_test',
  });
  assert.equal(foResp.text, 'Ollama local reply');
  assert.equal(foResp.servedByProfile?.id, 'ollama-local-32k');
  assert.equal(foResp.failoverFromProfileId, 'deepseek-chat-1m');
  assert.equal(foResp.usage.inputTokens, 320);
});

test('4-strategy + tool-mutation Prefix-Trie benchmark proves in_prefix_append dominates KV cache hit rate and cost', async () => {
  const profiles = new ModelContextProfileRegistry();
  const profile = profiles.resolve({ profileId: 'lab-compact-4k' });
  const report = await runFourStrategyKvCacheBenchmark({
    profile,
    turns: 16,
    turnPayloadRepeat: 5,
  });

  const byId = Object.fromEntries(report.results.map(r => [r.strategy, r]));
  assert.ok(byId.in_prefix_append.compactionCalls >= 1);
  assert.ok(
    byId.in_prefix_append.overallCacheHitRatio > 0.7,
    `in_prefix_append overall hit ratio should be >70% (got ${byId.in_prefix_append.overallCacheHitRatio})`
  );
  assert.ok(
    byId.in_prefix_append.compactionTurnCacheHitRatio > 0.75,
    `in_prefix_append compaction turn hit ratio should be >75% (got ${byId.in_prefix_append.compactionTurnCacheHitRatio})`
  );

  // Full separate summary & chunked sliding miss almost the entire history on their separate cold summary calls!
  assert.ok(byId.full_separate_summary.compactionTurnCacheHitRatio < 0.05);
  assert.ok(byId.chunked_sliding.compactionTurnCacheHitRatio < 0.05);

  // Sliding window has dramatically lower overall hit ratio and higher cost than in_prefix_append!
  assert.ok(
    byId.in_prefix_append.overallCacheHitRatio > byId.sliding_window.overallCacheHitRatio + 0.25,
    `expected in_prefix_append (${byId.in_prefix_append.overallCacheHitRatio}) >> sliding_window (${byId.sliding_window.overallCacheHitRatio})`
  );
  assert.ok(
    byId.in_prefix_append.totalCostMicroUsd < byId.sliding_window.totalCostMicroUsd,
    `expected in_prefix_append cost (${byId.in_prefix_append.totalCostMicroUsd}) < sliding_window (${byId.sliding_window.totalCostMicroUsd})`
  );

  // Tool mutation pitfall collapses KV cache hit rate to near zero!
  assert.ok(
    byId.tool_mutation_pitfall.overallCacheHitRatio < 0.2,
    `tool mutation pitfall must destroy KV cache (got ${byId.tool_mutation_pitfall.overallCacheHitRatio})`
  );
});

test('PostgresContextCompressionStore enforces advisory lock, CAS revision fencing, and strictly append-only messages SQL', async () => {
  const queries = [];
  let txCount = 0;
  let currentRevision = 1;

  const mockSessionRow = () => ({
    tenant_id: 'tenant-1',
    corpus_id: 'corpus-1',
    actor_id: 'actor-1',
    conversation_id: 'pg-conv-1',
    active_epoch_seq: 1,
    revision: currentRevision,
    profile_id: 'deepseek-chat-1m',
    model_provider: 'deepseek',
    model_name: 'deepseek-chat',
    dialect: 'deepseek_chat',
    system_prompt: 'sys',
    active_summary: null,
    active_window_start_seq: 1,
    ema_token_calibration: 1.0,
    ema_sample_count: 0,
    idle_compaction_state: 'idle',
    totals_json: {},
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  const mockDb = {
    async query(text, values = []) {
      queries.push({ text, values });
      if (/insert into public\.conversation_sessions/i.test(text)) {
        return { rows: [mockSessionRow()], rowCount: 1 };
      }
      if (/select \* from public\.conversation_sessions[\s\S]*for update/i.test(text)) {
        return { rows: [mockSessionRow()], rowCount: 1 };
      }
      if (/coalesce\(max\(message_seq\)/i.test(text)) {
        return { rows: [{ max_seq: 0 }], rowCount: 1 };
      }
      if (/update public\.conversation_sessions set/i.test(text)) {
        currentRevision += 1;
        return { rows: [mockSessionRow()], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async withTransaction(_op, work) {
      txCount += 1;
      return work(this);
    },
  };

  const pgStore = new PostgresContextCompressionStore(mockDb);
  const scope = { tenantId: 'tenant-1', corpusId: 'corpus-1', actorId: 'actor-1', conversationId: 'pg-conv-1' };

  await pgStore.createSession({
    scope,
    profileId: 'deepseek-chat-1m',
    modelProvider: 'deepseek',
    modelName: 'deepseek-chat',
    dialect: 'deepseek_chat',
    systemPrompt: 'sys',
  });

  await pgStore.appendMessages({
    scope,
    expectedRevision: 1,
    messages: [
      {
        epochSeq: 1,
        turnGroupId: 'tg-1',
        role: 'user',
        content: 'hello pg',
        estimatedTokens: 5,
        estimatorVersion: 'v1',
        createdAt: Date.now(),
      },
    ],
  });

  await pgStore.commitCompactionEpoch({
    scope,
    expectedRevision: 2,
    epoch: {
      epochSeq: 1,
      status: 'completed',
      triggerReason: 'manual',
      strategy: 'in_prefix_append',
      startMessageSeq: 1,
      endMessageSeq: 1,
      carriedTailFromSeq: null,
      summaryText: 'summary',
      summaryTokens: 10,
      summarySchemaVersion: 'context-summary/v1',
      sourceProvider: 'deepseek',
      sourceModel: 'deepseek-chat',
      compactionPromptTokens: 100,
      compactionCachedTokens: 90,
      compactionOutputTokens: 10,
      compactionCostMicroUsd: 5,
      attemptCount: 1,
      idempotencyKey: 'idem-1',
      createdAt: Date.now(),
      completedAt: Date.now(),
    },
    nextActiveSummary: 'summary',
    nextActiveWindowStartSeq: 2,
  });

  // Stale revision must fail with CAS_CONFLICT before any INSERT/UPDATE!
  await assert.rejects(
    () =>
      pgStore.appendMessages({
        scope,
        expectedRevision: 1,
        messages: [],
      }),
    err => err?.code === 'CAS_CONFLICT'
  );

  assert.equal(txCount, 3);
  const allSql = queries.map(q => q.text).join('\n');
  assert.match(allSql, /pg_advisory_xact_lock/i);
  assert.match(allSql, /for update/i);
  assert.match(allSql, /on conflict \(idempotency_key\) do nothing/i);
  assert.match(allSql, /and revision = \$5/i);
  // Strictly append-only transcript: NEVER issue UPDATE or DELETE against public.conversation_messages!
  assert.equal(
    queries.some(q => /(?:update|delete)[\s\S]*public\.conversation_messages/i.test(q.text)),
    false,
    'conversation_messages must be strictly append-only!'
  );
});
