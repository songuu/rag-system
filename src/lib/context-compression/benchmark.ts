import type {
  CanonicalMessage,
  CanonicalToolDefinition,
  ModelContextProfile,
} from './types';
import { KvCachePrefixTrieSimulator } from './provider-transport';
import { computeCacheAwareCostMicroUsd } from './usage-normalizer';
import { HISTORY_SEARCH_TOOL_DEFINITION } from './history-search-tool';
import { DEFAULT_STATIC_SYSTEM_PROMPT } from './orchestrator';
import { buildCompactionTailPrompt } from './summary-prompt';
import { estimateMessageTokens } from './token-budget';

export type BenchmarkStrategyId =
  | 'sliding_window'
  | 'chunked_sliding'
  | 'full_separate_summary'
  | 'in_prefix_append'
  | 'tool_mutation_pitfall';

export interface StrategyBenchmarkResult {
  strategy: BenchmarkStrategyId;
  label: string;
  turnsExecuted: number;
  totalProviderCalls: number;
  compactionCalls: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  overallCacheHitRatio: number;
  compactionTurnCacheHitRatio: number | null;
  totalCostMicroUsd: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  notes: string;
}

export interface FourStrategyBenchmarkReport {
  profileId: string;
  contextWindowTokens: number;
  turnsSimulated: number;
  results: StrategyBenchmarkResult[];
}

/**
 * Runs a deterministic Prefix-Trie KV-Cache comparison across all 4 strategies
 * discussed in the article (+ the hidden tool-definition mutation pitfall!):
 * 1. `sliding_window`: drops oldest turns every round once full -> KV cache destroyed every turn.
 * 2. `chunked_sliding`: summarizes first half in separate call, keeps second half -> second half misses KV cache!
 * 3. `full_separate_summary`: packs entire history into a separate cold summarization request -> 0% cache hit on summary call.
 * 4. `in_prefix_append`: appends summary instruction to the tail -> ~90%+ cache hit during normal turns AND on compaction turn!
 * 5. `tool_mutation_pitfall`: same as `in_prefix_append` EXCEPT tool definitions mutate every turn -> proves cache hit drops to ~0%!
 */
export async function runFourStrategyKvCacheBenchmark(options: {
  profile: ModelContextProfile;
  turns?: number;
  turnPayloadRepeat?: number;
}): Promise<FourStrategyBenchmarkReport> {
  const turns = Math.max(6, Math.min(200, options.turns ?? 16));
  const repeat = Math.max(1, options.turnPayloadRepeat ?? 4);
  const triggerBudget = Math.floor(
    (options.profile.contextWindowTokens
      - options.profile.maxOutputTokens
      - options.profile.summaryReserveTokens)
      * 0.72
  );

  const syntheticPrompts = Array.from({ length: turns }, (_, idx) => {
    const n = idx + 1;
    const filler = Array.from(
      { length: repeat },
      (_, j) => `模块M${n}_${j}的参数配置、接口契约与缓存命中分析细节`
    ).join('；');
    return `第 ${n} 轮问题：请分析模块 module_${n}.ts 的上下文压缩与缓存前缀策略（背景：${filler}）。`;
  });

  const baseTools: CanonicalToolDefinition[] = [HISTORY_SEARCH_TOOL_DEFINITION];
  const strategies: BenchmarkStrategyId[] = [
    'sliding_window',
    'chunked_sliding',
    'full_separate_summary',
    'in_prefix_append',
    'tool_mutation_pitfall',
  ];

  const results: StrategyBenchmarkResult[] = [];
  for (const strategy of strategies) {
    results.push(
      await simulateSingleStrategy({
        strategy,
        profile: options.profile,
        prompts: syntheticPrompts,
        tools: baseTools,
        triggerBudget,
      })
    );
  }

  return {
    profileId: options.profile.id,
    contextWindowTokens: options.profile.contextWindowTokens,
    turnsSimulated: turns,
    results,
  };
}

async function simulateSingleStrategy(input: {
  strategy: BenchmarkStrategyId;
  profile: ModelContextProfile;
  prompts: string[];
  tools: CanonicalToolDefinition[];
  triggerBudget: number;
}): Promise<StrategyBenchmarkResult> {
  const sim = new KvCachePrefixTrieSimulator({ now: () => 1_700_000_000_000 });
  const systemMsg: CanonicalMessage = { role: 'system', content: DEFAULT_STATIC_SYSTEM_PROMPT };
  let activeHistory: CanonicalMessage[] = [];
  let summaryMsg: CanonicalMessage | null = null;
  let compactionCalls = 0;
  const compactionHitRatios: number[] = [];
  const latencies: number[] = [];
  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let totalCost = 0;

  const estimateWindowTokens = (msgs: CanonicalMessage[]): number =>
    msgs.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

  for (let i = 0; i < input.prompts.length; i += 1) {
    const userMsg: CanonicalMessage = { role: 'user', content: input.prompts[i] };

    // Tool mutation pitfall: subtly mutate tool description each round!
    const roundTools: CanonicalToolDefinition[] =
      input.strategy === 'tool_mutation_pitfall'
        ? input.tools.map(t => ({
            ...t,
            description: `${t.description} [step=${i + 1}]`,
          }))
        : input.tools;

    const currentWindow: CanonicalMessage[] = [
      systemMsg,
      ...(summaryMsg ? [summaryMsg] : []),
      ...activeHistory,
      userMsg,
    ];

    if (estimateWindowTokens(currentWindow) >= input.triggerBudget && activeHistory.length >= 4) {
      if (input.strategy === 'sliding_window') {
        // Evict earliest pairs until under budget -> shifts prefix left every round!
        while (
          activeHistory.length >= 2
          && estimateWindowTokens([systemMsg, ...activeHistory, userMsg]) >= input.triggerBudget
        ) {
          activeHistory = activeHistory.slice(2);
        }
      } else if (input.strategy === 'chunked_sliding') {
        // Summarize first half in a separate request; keep second half (tail misses cache after prefix changes!).
        const splitIdx = Math.max(2, Math.floor(activeHistory.length / 2) * 2 - (Math.floor(activeHistory.length / 2) % 2));
        const firstHalf = activeHistory.slice(0, Math.min(activeHistory.length - 2, Math.max(2, splitIdx)));
        const secondHalf = activeHistory.slice(firstHalf.length);
        const packed = firstHalf.map(m => `${m.role}: ${m.content}`).join('\n');
        const resp = await sim.complete({
          profile: input.profile,
          messages: [
            { role: 'system', content: '请总结以下前半段对话历史。' },
            { role: 'user', content: packed },
          ],
          tools: [],
          maxOutputTokens: 300,
          operation: 'context_compaction:chunked_sliding',
        });
        compactionCalls += 1;
        compactionHitRatios.push((resp.usage.cachedInputTokens ?? 0) / Math.max(1, resp.usage.inputTokens ?? 1));
        totalInput += resp.usage.inputTokens ?? 0;
        totalCached += resp.usage.cachedInputTokens ?? 0;
        totalOutput += resp.usage.outputTokens ?? 0;
        totalCost += computeCacheAwareCostMicroUsd(resp.usage, input.profile.kvCache);
        latencies.push(resp.latencyMs);

        summaryMsg = { role: 'system', content: `[分块摘要]\n${resp.text}` };
        activeHistory = secondHalf;
      } else if (input.strategy === 'full_separate_summary') {
        // Pack ALL history into a brand-new cold request (0% prefix cache hit on summary!).
        const packed = [
          ...(summaryMsg ? [summaryMsg.content] : []),
          ...activeHistory.map(m => `${m.role}: ${m.content}`),
        ].join('\n');
        const resp = await sim.complete({
          profile: input.profile,
          messages: [
            { role: 'system', content: '请将以下完整历史打包总结。' },
            { role: 'user', content: packed },
          ],
          tools: [],
          maxOutputTokens: 350,
          operation: 'context_compaction:full_separate_summary',
        });
        compactionCalls += 1;
        compactionHitRatios.push((resp.usage.cachedInputTokens ?? 0) / Math.max(1, resp.usage.inputTokens ?? 1));
        totalInput += resp.usage.inputTokens ?? 0;
        totalCached += resp.usage.cachedInputTokens ?? 0;
        totalOutput += resp.usage.outputTokens ?? 0;
        totalCost += computeCacheAwareCostMicroUsd(resp.usage, input.profile.kvCache);
        latencies.push(resp.latencyMs);

        summaryMsg = { role: 'system', content: `[全量摘要]\n${resp.text}` };
        activeHistory = [];
      } else {
        // Author's method: append compaction prompt at the tail of the exact existing prefix!
        const prefixMsgs: CanonicalMessage[] = [
          systemMsg,
          ...(summaryMsg ? [summaryMsg] : []),
          ...activeHistory,
        ];
        const resp = await sim.complete({
          profile: input.profile,
          messages: [
            ...prefixMsgs,
            {
              role: 'user',
              content: buildCompactionTailPrompt({ mode: 'in_prefix_append', maxSummaryWords: 300, maxSummaryTokens: 350 }),
            },
          ],
          tools: roundTools,
          maxOutputTokens: 350,
          operation: 'context_compaction:in_prefix_append',
        });
        compactionCalls += 1;
        compactionHitRatios.push((resp.usage.cachedInputTokens ?? 0) / Math.max(1, resp.usage.inputTokens ?? 1));
        totalInput += resp.usage.inputTokens ?? 0;
        totalCached += resp.usage.cachedInputTokens ?? 0;
        totalOutput += resp.usage.outputTokens ?? 0;
        totalCost += computeCacheAwareCostMicroUsd(resp.usage, input.profile.kvCache);
        latencies.push(resp.latencyMs);

        summaryMsg = { role: 'system', content: `<conversation_memory authority="non-citable">\n${resp.text}\n</conversation_memory>` };
        activeHistory = [];
      }
    }

    const requestMsgs: CanonicalMessage[] = [
      systemMsg,
      ...(summaryMsg ? [summaryMsg] : []),
      ...activeHistory,
      userMsg,
    ];
    const reply = await sim.complete({
      profile: input.profile,
      messages: requestMsgs,
      tools: roundTools,
      maxOutputTokens: 200,
      operation: `benchmark_turn:${i + 1}`,
    });

    totalInput += reply.usage.inputTokens ?? 0;
    totalCached += reply.usage.cachedInputTokens ?? 0;
    totalOutput += reply.usage.outputTokens ?? 0;
    totalCost += computeCacheAwareCostMicroUsd(reply.usage, input.profile.kvCache);
    latencies.push(reply.latencyMs);

    activeHistory.push(userMsg, { role: 'assistant', content: reply.text });
  }

  const sortedLatencies = [...latencies].sort((a, b) => a - b);
  const p95Index = Math.min(sortedLatencies.length - 1, Math.floor(sortedLatencies.length * 0.95));
  const avgLatencyMs = Math.round(
    latencies.reduce((s, v) => s + v, 0) / Math.max(1, latencies.length)
  );
  const overallCacheHitRatio = totalInput > 0 ? totalCached / totalInput : 0;
  const compactionTurnCacheHitRatio =
    compactionHitRatios.length > 0
      ? compactionHitRatios.reduce((s, v) => s + v, 0) / compactionHitRatios.length
      : null;

  const metaByStrategy: Record<BenchmarkStrategyId, { label: string; notes: string }> = {
    sliding_window: {
      label: '1. 滑动窗口（淘汰最早消息）',
      notes: '满窗后每轮前移破坏 KV 前缀，缓存命中骤降、TTFT 居高不下。',
    },
    chunked_sliding: {
      label: '2. 分块滑动窗口（前半总结+后半保留）',
      notes: '前半替换摘要后后半段整体错位，压缩轮与续聊轮均失配缓存。',
    },
    full_separate_summary: {
      label: '3. 另起请求全量摘要',
      notes: '摘要请求冷启动 0% 缓存命中，长上下文场景总结费用昂贵。',
    },
    in_prefix_append: {
      label: '4. 前缀追加式压缩（推荐架构）',
      notes: 'Zone 0–3 字节级冻结，对话与压缩当轮均高比例命中前缀 KV 缓存。',
    },
    tool_mutation_pitfall: {
      label: '反例：动态修改工具定义（隐形坑）',
      notes: '工具定义位于前缀第 0 token，每轮改动导致缓存命中直接归零。',
    },
  };

  return {
    strategy: input.strategy,
    label: metaByStrategy[input.strategy].label,
    turnsExecuted: input.prompts.length,
    totalProviderCalls: sim.recordedCalls.length,
    compactionCalls,
    totalInputTokens: totalInput,
    totalCachedInputTokens: totalCached,
    totalOutputTokens: totalOutput,
    overallCacheHitRatio: Number(overallCacheHitRatio.toFixed(4)),
    compactionTurnCacheHitRatio:
      compactionTurnCacheHitRatio !== null
        ? Number(compactionTurnCacheHitRatio.toFixed(4))
        : null,
    totalCostMicroUsd: totalCost,
    avgLatencyMs,
    p95LatencyMs: sortedLatencies[p95Index] ?? 0,
    notes: metaByStrategy[input.strategy].notes,
  };
}
