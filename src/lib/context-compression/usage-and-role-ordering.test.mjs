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
  normalizeProviderUsage,
  computeCacheAwareCostMicroUsd,
  computeCacheHitRatio,
  BUILTIN_MODEL_CONTEXT_PROFILES,
  groupAtomicTurns,
  validateProviderMessageOrder,
  sanitizeForProviderDialect,
  sliceAtomicTailToBudget,
  appendCompactionTailPreservingPrefix,
  estimateMessageTokens,
} = await import('./index.ts');

test('normalizeProviderUsage extracts cached tokens across OpenAI Chat, Responses, DeepSeek, Anthropic, Ollama, LangChain and structured raw', () => {
  // 1. DeepSeek raw prompt_cache_hit_tokens
  const deepseek = normalizeProviderUsage({
    usage: {
      prompt_tokens: 100_000,
      completion_tokens: 400,
      prompt_cache_hit_tokens: 96_000,
      prompt_cache_miss_tokens: 4_000,
    },
  });
  assert.equal(deepseek.measurement, 'provider');
  assert.equal(deepseek.rawVendorFormat, 'deepseek');
  assert.equal(deepseek.inputTokens, 100_000);
  assert.equal(deepseek.cachedInputTokens, 96_000);
  assert.equal(deepseek.outputTokens, 400);

  // 2. OpenAI Chat Completions prompt_tokens_details
  const oaiChat = normalizeProviderUsage({
    usage: {
      prompt_tokens: 20_000,
      completion_tokens: 500,
      prompt_tokens_details: { cached_tokens: 18_000 },
      completion_tokens_details: { reasoning_tokens: 120 },
    },
  });
  assert.equal(oaiChat.rawVendorFormat, 'openai_chat');
  assert.equal(oaiChat.cachedInputTokens, 18_000);
  assert.equal(oaiChat.reasoningTokens, 120);

  // 3. OpenAI Responses API + server-side compaction item detection
  const oaiResponses = normalizeProviderUsage({
    id: 'resp_abc123',
    status: 'completed',
    output: [
      { type: 'compaction', encrypted_content: 'enc_blob_1' },
      { type: 'message', content: [{ type: 'output_text', text: 'ok' }] },
    ],
    usage: {
      input_tokens: 12_000,
      output_tokens: 200,
      input_tokens_details: { cached_tokens: 10_000 },
    },
  });
  assert.equal(oaiResponses.rawVendorFormat, 'openai_responses');
  assert.equal(oaiResponses.providerResponseId, 'resp_abc123');
  assert.equal(oaiResponses.serverCompactionDetected, true);
  assert.equal(oaiResponses.cachedInputTokens, 10_000);

  // 4. Anthropic sums input_tokens + cache_read + cache_creation
  const anthropic = normalizeProviderUsage({
    usage: {
      input_tokens: 500,
      cache_read_input_tokens: 8_000,
      cache_creation_input_tokens: 1_500,
      output_tokens: 300,
    },
  });
  assert.equal(anthropic.rawVendorFormat, 'anthropic');
  assert.equal(anthropic.inputTokens, 10_000);
  assert.equal(anthropic.cachedInputTokens, 8_000);
  assert.equal(anthropic.cacheCreationTokens, 1_500);

  // 5. LangChain withStructuredOutput({ includeRaw: true }) -> `{ raw, parsed }` unwrapping!
  const structuredRaw = normalizeProviderUsage({
    parsed: { action: 'answer' },
    raw: {
      usage_metadata: {
        input_tokens: 4_200,
        output_tokens: 150,
        input_token_details: { cache_read: 3_800 },
        output_token_details: { reasoning: 40 },
      },
    },
  });
  assert.equal(structuredRaw.measurement, 'provider');
  assert.equal(structuredRaw.inputTokens, 4_200);
  assert.equal(structuredRaw.cachedInputTokens, 3_800);
  assert.equal(structuredRaw.reasoningTokens, 40);

  // 6. Ollama prompt_eval_count / eval_count
  const ollama = normalizeProviderUsage({ prompt_eval_count: 1_234, eval_count: 89 });
  assert.equal(ollama.rawVendorFormat, 'ollama');
  assert.equal(ollama.inputTokens, 1_234);
  assert.equal(ollama.outputTokens, 89);
});

test('computeCacheAwareCostMicroUsd reflects massive DeepSeek KV-cache hit savings', () => {
  const deepseekProfile = BUILTIN_MODEL_CONTEXT_PROFILES.find(p => p.id === 'deepseek-chat-1m');
  assert.ok(deepseekProfile);

  const coldCost = computeCacheAwareCostMicroUsd(
    { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 1_000 },
    deepseekProfile.kvCache
  );
  const hotCost = computeCacheAwareCostMicroUsd(
    { inputTokens: 1_000_000, cachedInputTokens: 990_000, outputTokens: 1_000 },
    deepseekProfile.kvCache
  );

  // Cold 1M input is ~140_280 micro-USD vs hot 99% cache hit ~4_452 micro-USD (>30x cheaper!).
  assert.ok(coldCost > hotCost * 25, `expected coldCost (${coldCost}) >> hotCost (${hotCost})`);
  assert.equal(Number(computeCacheHitRatio(1_000_000, 990_000).toFixed(2)), 0.99);
});

test('role ordering never splits assistant(tool_calls) from matching tool results and validates all 5 dialects', () => {
  const dialects = [
    'openai_chat',
    'deepseek_chat',
    'anthropic_compat',
    'ollama_chat',
    'openai_responses',
  ];

  const toolConversation = [
    { role: 'system', content: 'Static system rules' },
    { role: 'user', content: 'Turn 1 question', meta: { seq: 1 } },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'tc-1', name: 'search_conversation_history', argumentsJson: '{"query":"foo"}' },
        { id: 'tc-2', name: 'search_conversation_history', argumentsJson: '{"query":"bar"}' },
      ],
      meta: { seq: 2 },
    },
    { role: 'tool', toolCallId: 'tc-1', toolName: 'search_conversation_history', content: '{"hits":[]}', meta: { seq: 3 } },
    { role: 'tool', toolCallId: 'tc-2', toolName: 'search_conversation_history', content: '{"hits":[]}', meta: { seq: 4 } },
    { role: 'assistant', content: 'Turn 1 answer', meta: { seq: 5 } },
    { role: 'user', content: 'Turn 2 question', meta: { seq: 6 } },
    { role: 'assistant', content: 'Turn 2 answer', meta: { seq: 7 } },
  ];

  // Atomic grouping binds seq 2, 3, 4 into one indivisible group!
  const groups = groupAtomicTurns(toolConversation.slice(1));
  const toolGroup = groups.find(g => g.containsToolChain);
  assert.ok(toolGroup);
  assert.deepEqual(toolGroup.messages.map(m => m.meta?.seq), [2, 3, 4]);

  for (const dialect of dialects) {
    assert.equal(validateProviderMessageOrder(toolConversation, dialect).valid, true, dialect);
  }

  // Corrupt sequence: orphaned tool + dangling tool_call
  const corrupt = [
    { role: 'tool', toolCallId: 'orphan', content: 'bad' },
    { role: 'user', content: 'hi' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'dangling-1', name: 'search_conversation_history', argumentsJson: '{}' }],
    },
    { role: 'user', content: 'next question after crash' },
  ];

  for (const dialect of dialects) {
    assert.equal(validateProviderMessageOrder(corrupt, dialect).valid, false, dialect);
    const repaired = sanitizeForProviderDialect(corrupt, dialect);
    assert.equal(repaired.droppedOrphanTools, 1);
    assert.equal(repaired.repairedDanglingToolCalls, 1);
    assert.equal(
      validateProviderMessageOrder(repaired.messages, dialect).valid,
      true,
      `repaired sequence must pass ${dialect}`
    );
  }
});

test('fuzz matrix: 200 randomized conversations always produce dialect-valid tail slices without splitting tool pairs', () => {
  const dialects = [
    'openai_chat',
    'deepseek_chat',
    'anthropic_compat',
    'ollama_chat',
    'openai_responses',
  ];

  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  for (let trial = 0; trial < 200; trial += 1) {
    const dialect = dialects[trial % dialects.length];
    const msgs = [];
    let seq = 1;
    const steps = 4 + Math.floor(rand() * 14);

    for (let s = 0; s < steps; s += 1) {
      const r = rand();
      if (r < 0.35) {
        msgs.push({ role: 'user', content: `u-${trial}-${s} ${'abc '.repeat(1 + Math.floor(rand() * 10))}`, meta: { seq: seq++ } });
      } else if (r < 0.65) {
        msgs.push({ role: 'assistant', content: `a-${trial}-${s} ${'xyz '.repeat(1 + Math.floor(rand() * 10))}`, meta: { seq: seq++ } });
      } else if (r < 0.9) {
        const count = 1 + Math.floor(rand() * 2);
        const toolCalls = Array.from({ length: count }, (_, idx) => ({
          id: `tc-${trial}-${s}-${idx}`,
          name: 'search_conversation_history',
          argumentsJson: JSON.stringify({ query: `k${idx}` }),
        }));
        msgs.push({ role: 'assistant', content: '', toolCalls, meta: { seq: seq++ } });
        // Occasionally drop the second tool result to simulate an aborted run.
        const resultsToEmit = rand() < 0.15 ? count - 1 : count;
        for (let idx = 0; idx < resultsToEmit; idx += 1) {
          msgs.push({
            role: 'tool',
            toolCallId: toolCalls[idx].id,
            toolName: toolCalls[idx].name,
            content: `{"hit":${idx}}`,
            meta: { seq: seq++ },
          });
        }
      } else {
        // Inject orphan tool message
        msgs.push({ role: 'tool', toolCallId: `orphan-${s}`, content: 'orphan', meta: { seq: seq++ } });
      }
    }

    const budget = 40 + Math.floor(rand() * 250);
    const sliced = sliceAtomicTailToBudget(msgs, budget, estimateMessageTokens, dialect);
    const fullWithSystem = [{ role: 'system', content: 'static sys' }, ...sliced.keptMessages];
    const validation = validateProviderMessageOrder(fullWithSystem, dialect);
    assert.equal(
      validation.valid,
      true,
      `trial ${trial} (${dialect}) failed validation: ${validation.violations.join('; ')}`
    );
  }
});

test('appendCompactionTailPreservingPrefix never mutates earlier prefix messages even for strict anthropic alternation', () => {
  const prefix = [
    { role: 'system', content: 'Immutable system prompt' },
    { role: 'user', content: 'User message 1' },
  ];

  const anthropicOut = appendCompactionTailPreservingPrefix(
    prefix,
    'Summarize now.',
    'anthropic_compat'
  );
  // Original prefix messages [0] and [1] are untouched byte-for-byte!
  assert.deepEqual(anthropicOut.slice(0, 2), prefix);
  assert.equal(anthropicOut[2].role, 'assistant');
  assert.equal(anthropicOut[3].role, 'user');
  assert.equal(validateProviderMessageOrder(anthropicOut, 'anthropic_compat').valid, true);

  const openaiOut = appendCompactionTailPreservingPrefix(
    prefix,
    'Summarize now.',
    'openai_chat'
  );
  assert.deepEqual(openaiOut.slice(0, 2), prefix);
  assert.equal(openaiOut.length, 3);
  assert.equal(validateProviderMessageOrder(openaiOut, 'openai_chat').valid, true);
});
