import type {
  CanonicalMessage,
  CanonicalToolDefinition,
  CompactionEpochRecord,
  CompressionSessionRecord,
  ContextEventRecord,
  LatencyBreakdownCategory,
  LatencyCategoryMs,
  ModelContextProfile,
  RequestTelemetryRecord,
  StoredTranscriptMessage,
  TokenBreakdownCategory,
  TokenCategoryCounts,
} from './types';
import {
  estimateMessageTokens,
  estimateTextTokensHeuristic,
  estimateToolDefinitionsTokens,
} from './token-budget';
import { buildFiveZoneLayout } from './prefix-layout';

export interface CategoryMeta<K extends string> {
  key: K;
  label: string;
  color: string;
}

export const TOKEN_CATEGORY_META: readonly CategoryMeta<TokenBreakdownCategory>[] = [
  { key: 'system_prompt', label: '系统提示词', color: '#6366f1' },
  { key: 'tool_definitions', label: '工具定义', color: '#f59e0b' },
  { key: 'epoch_summary', label: '压缩摘要', color: '#fb923c' },
  { key: 'injected_context', label: '注入内容', color: '#a855f7' },
  { key: 'user_messages', label: '用户消息', color: '#22c55e' },
  { key: 'tool_calls_and_results', label: '工具调用', color: '#06b6d4' },
  { key: 'model_thinking', label: '模型思考', color: '#8b5cf6' },
  { key: 'model_reply', label: '模型回复', color: '#ec4899' },
  { key: 'unattributed', label: '未归属', color: '#64748b' },
];

export const LATENCY_CATEGORY_META: readonly CategoryMeta<LatencyBreakdownCategory>[] = [
  { key: 'model_wait', label: '模型等待', color: '#3b82f6' },
  { key: 'model_thinking', label: '模型思考', color: '#8b5cf6' },
  { key: 'model_reply', label: '模型回复', color: '#ec4899' },
  { key: 'tool_args', label: '工具参数', color: '#f59e0b' },
  { key: 'tool_exec', label: '工具执行', color: '#10b981' },
  { key: 'other_overhead', label: '其他开销', color: '#64748b' },
];

export function emptyTokenCounts(): TokenCategoryCounts {
  return {
    system_prompt: 0,
    tool_definitions: 0,
    epoch_summary: 0,
    injected_context: 0,
    user_messages: 0,
    tool_calls_and_results: 0,
    model_thinking: 0,
    model_reply: 0,
    unattributed: 0,
  };
}

export function emptyLatencyMs(): LatencyCategoryMs {
  return {
    model_wait: 0,
    model_thinking: 0,
    model_reply: 0,
    tool_args: 0,
    tool_exec: 0,
    other_overhead: 0,
  };
}

/**
 * Dissects a single LLM request + response into all 9 granular context categories,
 * anchored to authoritative provider `inputTokens` + `outputTokens` so any
 * framing/tokenizer gap surfaces transparently in `unattributed`.
 */
export function dissectRequestTokens(input: {
  tools: readonly CanonicalToolDefinition[];
  messages: readonly CanonicalMessage[];
  providerInputTokens?: number;
  providerOutputTokens?: number;
  providerReasoningTokens?: number;
  assistantReplyText?: string;
  assistantToolCalls?: CanonicalMessage['toolCalls'];
}): TokenCategoryCounts {
  const raw = emptyTokenCounts();

  // Zone 0: Tool definitions
  raw.tool_definitions = estimateToolDefinitionsTokens(input.tools);

  // Classify every message in the request into granular slices.
  for (const msg of input.messages) {
    if (msg.role === 'system') {
      // DeepSeek/Anthropic merge Zone 1 system + Zone 2 <conversation_memory authority="non-citable" epoch="N">
      // into one leading system block. Anchor on `epoch="N"` so prose mentions of
      // `<conversation_memory authority="non-citable">` inside static system instructions are never swallowed.
      const memoryMatch = msg.content.match(
        /<conversation_memory\s+authority="non-citable"\s+epoch="\d+">[\s\S]*?<\/conversation_memory>/
      );
      if (memoryMatch) {
        const memText = memoryMatch[0];
        const sysOnly = msg.content.replace(memText, '').trim();
        raw.epoch_summary += estimateTextTokensHeuristic(memText) + 4;
        if (sysOnly) raw.system_prompt += estimateTextTokensHeuristic(sysOnly) + 4;
      } else if (msg.meta?.isEpochSummary) {
        raw.epoch_summary += estimateMessageTokens(msg);
      } else {
        raw.system_prompt += estimateMessageTokens(msg);
      }
      continue;
    }

    if (msg.role === 'user') {
      // Separate `<retrieved_evidence>` injected RAG context from pure user prompt text.
      const injectedMatch = msg.content.match(
        /<retrieved_evidence(?:\s+authority="[^"]*")?[^>]*>[\s\S]*?<\/retrieved_evidence>/
      );
      if (injectedMatch) {
        const injectedText = injectedMatch[0];
        const pureUser = msg.content.replace(injectedText, '').trim();
        raw.injected_context += estimateTextTokensHeuristic(injectedText) + 4;
        if (pureUser) raw.user_messages += estimateTextTokensHeuristic(pureUser) + 4;
      } else {
        raw.user_messages += estimateMessageTokens(msg);
      }
      continue;
    }

    if (msg.role === 'tool') {
      raw.tool_calls_and_results += estimateMessageTokens(msg);
      continue;
    }

    if (msg.role === 'assistant') {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const callOverhead = msg.toolCalls.reduce(
          (sum, tc) =>
            sum + 6 + estimateTextTokensHeuristic(tc.name) + estimateTextTokensHeuristic(tc.argumentsJson),
          0
        );
        if (msg.content.trim()) {
          raw.tool_calls_and_results += callOverhead;
          raw.model_reply += estimateTextTokensHeuristic(msg.content) + 4;
        } else {
          raw.tool_calls_and_results += callOverhead + 4;
        }
      } else {
        raw.model_reply += estimateMessageTokens(msg);
      }
    }
  }

  // Anchor input slices proportionally to provider's authoritative `inputTokens` when available.
  const inputKeys: TokenBreakdownCategory[] = [
    'system_prompt',
    'tool_definitions',
    'epoch_summary',
    'injected_context',
    'user_messages',
    'tool_calls_and_results',
    'model_reply',
  ];
  const estimatedInputSum = inputKeys.reduce((s, k) => s + raw[k], 0);

  if (
    input.providerInputTokens !== undefined
    && input.providerInputTokens > 0
    && estimatedInputSum > 0
  ) {
    if (estimatedInputSum > input.providerInputTokens) {
      // Scale down proportionally so slices never exceed authoritative provider prompt tokens.
      const ratio = input.providerInputTokens / estimatedInputSum;
      let assigned = 0;
      for (const k of inputKeys) {
        raw[k] = Math.floor(raw[k] * ratio);
        assigned += raw[k];
      }
      raw.unattributed += Math.max(0, input.providerInputTokens - assigned);
    } else {
      // Preserve exact attributed counts and record remaining protocol/framing gap in `unattributed`.
      raw.unattributed += input.providerInputTokens - estimatedInputSum;
    }
  }

  // Output attribution (current response): reasoning vs tool-call args vs final reply prose.
  const outputTotal =
    input.providerOutputTokens
    ?? (input.assistantReplyText ? estimateTextTokensHeuristic(input.assistantReplyText) : 0);
  const reasoning = Math.min(outputTotal, Math.max(0, input.providerReasoningTokens ?? 0));
  raw.model_thinking += reasoning;

  const remainingOutput = Math.max(0, outputTotal - reasoning);
  if (input.assistantToolCalls && input.assistantToolCalls.length > 0) {
    raw.tool_calls_and_results += remainingOutput;
  } else {
    raw.model_reply += remainingOutput;
  }

  return raw;
}

/**
 * Splits wall-clock latency of a turn/step into the 6 dsh-context timing categories.
 */
export function dissectCallTiming(input: {
  providerLatencyMs: number;
  toolExecMs: number;
  overheadMs: number;
  outputTokens: number;
  reasoningTokens: number;
  hasToolCalls: boolean;
}): LatencyCategoryMs {
  const providerMs = Math.max(1, Math.round(input.providerLatencyMs));
  // Split provider latency into wait/TTFT vs generation streaming phases.
  const waitShare = input.hasToolCalls ? 0.55 : 0.6;
  const waitMs = Math.max(1, Math.round(providerMs * waitShare));
  const genMs = Math.max(0, providerMs - waitMs);

  let thinkingMs = 0;
  let replyMs = 0;
  let toolArgsMs = 0;

  if (input.outputTokens > 0 && input.reasoningTokens > 0) {
    const thinkRatio = Math.min(0.85, input.reasoningTokens / input.outputTokens);
    thinkingMs = Math.round(genMs * thinkRatio);
  }
  const restGenMs = Math.max(0, genMs - thinkingMs);
  if (input.hasToolCalls) {
    toolArgsMs = restGenMs;
  } else {
    replyMs = restGenMs;
  }

  return {
    model_wait: waitMs,
    model_thinking: thinkingMs,
    model_reply: replyMs,
    tool_args: toolArgsMs,
    tool_exec: Math.max(0, Math.round(input.toolExecMs)),
    other_overhead: Math.max(0, Math.round(input.overheadMs)),
  };
}

export interface BreakdownSlice<K extends string> {
  key: K;
  label: string;
  color: string;
  value: number;
  percentage: number;
  metaText?: string;
}

export interface CategoryDetailItem {
  id: string;
  category: TokenBreakdownCategory;
  zone: 'zone0_tool' | 'zone1_system' | 'zone2_summary' | 'zone3_active' | 'zone4_output' | 'meta';
  title: string;
  subtitle?: string;
  role: string;
  tokens: number;
  sharePct: number;
  cached?: boolean;
  content: string;
  diffPreviousContent?: string;
  badges?: string[];
  requestLabel?: string;
  timestamp?: number;
}

export type CategoryDetailsMap = Record<TokenBreakdownCategory, CategoryDetailItem[]>;

export function emptyCategoryDetailsMap(): CategoryDetailsMap {
  return {
    system_prompt: [],
    tool_definitions: [],
    epoch_summary: [],
    injected_context: [],
    user_messages: [],
    tool_calls_and_results: [],
    model_thinking: [],
    model_reply: [],
    unattributed: [],
  };
}

export interface SessionZoneMessageItem {
  zone: 'zone0_tool' | 'zone1_system' | 'zone2_summary' | 'zone3_active';
  category: TokenBreakdownCategory;
  label: string;
  role: string;
  seq?: number;
  tokens: number;
  sharePct: number;
  preview: string;
  cached: boolean;
}

export interface RequestTimelinePoint {
  id: string;
  index: number;
  label: string;
  turnNumber: number;
  stepIndex: number;
  epochSeq: number;
  timestamp: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheHitRatio: number;
  windowLimitTokens: number;
  occupancyPct: number;
  costMicroUsd: number;
  latencyMs: number;
  isCompaction: boolean;
  compactionStrategy?: string;
  tokenBreakdown: TokenCategoryCounts;
  toolNamesCalled: string[];
  categoryDetails?: CategoryDetailsMap;
}

export interface SessionContextDissection {
  sessionId: string;
  profile: ModelContextProfile;
  activeEpochSeq: number;
  windowLimitTokens: number;
  triggerThresholdTokens: number;
  summaryReserveTokens: number;
  currentWindowTokens: number;
  currentOccupancyPct: number;
  cumulativeCacheHitRatio: number;
  totalTokensConsumed: number;
  totalCostMicroUsd: number;
  totalActiveDurationMs: number;
  outputTokensPerSec: number;
  /** Real-time current window multi-color bar slices (anchored to model window). */
  currentWindowSlices: BreakdownSlice<TokenBreakdownCategory>[];
  /** Drill-down detail items for every one of the 9 categories in the current active window. */
  currentWindowDetails: CategoryDetailsMap;
  /** Drill-down detail items aggregated across all requests/epochs in this session. */
  sessionCategoryDetails: CategoryDetailsMap;
  /** Cumulative token ring across all requests in this session. */
  tokenRingSlices: BreakdownSlice<TokenBreakdownCategory>[];
  /** Cumulative timing ring across all requests in this session. */
  latencyRingSlices: BreakdownSlice<LatencyBreakdownCategory>[];
  /** Zone-by-zone message & tool schema inventory currently visible to the model. */
  zoneInventory: SessionZoneMessageItem[];
  /** Request-by-request stacked bar timeline (step granularity). */
  stepTimeline: RequestTimelinePoint[];
  /** Turn-aggregated stacked bar timeline. */
  turnTimeline: RequestTimelinePoint[];
  /** Context lifecycle events (compactions, recalls, failovers, degradations). */
  events: ContextEventRecord[];
  epochs: CompactionEpochRecord[];
}

export function buildSessionContextDissection(input: {
  session: CompressionSessionRecord;
  profile: ModelContextProfile;
  tools: readonly CanonicalToolDefinition[];
  activeMessages: readonly StoredTranscriptMessage[];
  requests: readonly RequestTelemetryRecord[];
  events: readonly ContextEventRecord[];
  epochs: readonly CompactionEpochRecord[];
  triggerThresholdTokens: number;
}): SessionContextDissection {
  const { session, profile, tools, activeMessages, requests, events, epochs, triggerThresholdTokens } = input;

  // 1. Dissect the CURRENT live model-visible working window (Zone 0 + 1 + 2 + 3).
  const layout = buildFiveZoneLayout({
    dialect: profile.dialect,
    systemPrompt: session.systemPrompt,
    tools,
    activeSummary: session.activeSummary,
    activeEpochSeq: session.activeEpochSeq,
    activeTranscript: activeMessages,
    volatileTail: [],
  });

  const currentCounts = dissectRequestTokens({
    tools: layout.zone0Tools,
    messages: layout.messages,
  });
  const currentWindowTokens = sumValues(currentCounts);
  const currentOccupancyPct = Number(
    Math.min(100, (currentWindowTokens / Math.max(1, profile.contextWindowTokens)) * 100).toFixed(1)
  );

  // Build detailed zone-by-zone message & schema inventory + 9-category drill-down items.
  const zoneInventory: SessionZoneMessageItem[] = [];
  const currentWindowDetails = emptyCategoryDetailsMap();
  const prefixCached = session.lastProviderCachedTokens !== null && session.lastProviderCachedTokens > 0;

  for (const tool of layout.zone0Tools) {
    const tokens = estimateToolDefinitionsTokens([tool]);
    const sharePct = pct(tokens, currentWindowTokens);
    zoneInventory.push({
      zone: 'zone0_tool',
      category: 'tool_definitions',
      label: `Tool: ${tool.name}`,
      role: 'tool_schema',
      tokens,
      sharePct,
      preview: tool.description,
      cached: prefixCached,
    });
    currentWindowDetails.tool_definitions.push({
      id: `win-tool-${tool.name}`,
      category: 'tool_definitions',
      zone: 'zone0_tool',
      title: `Zone 0 · Tool: ${tool.name}`,
      subtitle: tool.description,
      role: 'tool_schema',
      tokens,
      sharePct,
      cached: prefixCached,
      content: JSON.stringify(tool, null, 2),
      badges: [`sha256:${layout.toolSchemaHash.slice(0, 12)}`, '冻结前缀'],
    });
  }

  const zone1Tokens = estimateMessageTokens(layout.zone1System);
  zoneInventory.push({
    zone: 'zone1_system',
    category: 'system_prompt',
    label: 'Zone 1 · 静态系统提示词',
    role: 'system',
    tokens: zone1Tokens,
    sharePct: pct(zone1Tokens, currentWindowTokens),
    preview: layout.zone1System.content.slice(0, 180),
    cached: prefixCached,
  });
  currentWindowDetails.system_prompt.push({
    id: 'win-zone1-system',
    category: 'system_prompt',
    zone: 'zone1_system',
    title: 'Zone 1 · 静态系统提示词',
    subtitle: `${layout.zone1System.content.length} 字符 · 整周期字节冻结`,
    role: 'system',
    tokens: zone1Tokens,
    sharePct: pct(zone1Tokens, currentWindowTokens),
    cached: prefixCached,
    content: layout.zone1System.content,
    badges: [`prefix:${layout.prefixFingerprint.slice(0, 12)}`],
  });

  if (layout.zone2Summary) {
    const tokens = estimateMessageTokens(layout.zone2Summary);
    zoneInventory.push({
      zone: 'zone2_summary',
      category: 'epoch_summary',
      label: `Zone 2 · Epoch #${session.activeEpochSeq} 摘要记忆`,
      role: 'system (non-citable)',
      tokens,
      sharePct: pct(tokens, currentWindowTokens),
      preview: (session.activeSummary ?? '').slice(0, 220),
      cached: prefixCached,
    });
    currentWindowDetails.epoch_summary.push({
      id: `win-zone2-epoch-${session.activeEpochSeq}`,
      category: 'epoch_summary',
      zone: 'zone2_summary',
      title: `Zone 2 · Epoch #${session.activeEpochSeq} 压缩摘要记忆`,
      subtitle: '非可引用对话记忆（保留完整历史于数据库，可按需召回）',
      role: 'system (non-citable)',
      tokens,
      sharePct: pct(tokens, currentWindowTokens),
      cached: prefixCached,
      content: layout.zone2Summary.content,
      badges: [`Epoch #${session.activeEpochSeq}`, 'authority="non-citable"'],
    });
  }

  for (const msg of activeMessages) {
    const isCached = msg.seq <= session.lastProviderCoveredSeq;
    const cat: TokenBreakdownCategory =
      msg.role === 'tool' || (msg.toolCalls && msg.toolCalls.length > 0)
        ? 'tool_calls_and_results'
        : msg.role === 'user'
        ? msg.content.includes('<retrieved_evidence')
          ? 'injected_context'
          : 'user_messages'
        : 'model_reply';
    zoneInventory.push({
      zone: 'zone3_active',
      category: cat,
      label: `#${msg.seq} · ${msg.role}${msg.toolName ? `:${msg.toolName}` : ''}`,
      role: msg.role,
      seq: msg.seq,
      tokens: msg.estimatedTokens,
      sharePct: pct(msg.estimatedTokens, currentWindowTokens),
      preview: msg.content.slice(0, 180),
      cached: isCached,
    });

    if (msg.role === 'user') {
      const injMatch = msg.content.match(
        /<retrieved_evidence(?:\s+authority="[^"]*")?[^>]*>[\s\S]*?<\/retrieved_evidence>/
      );
      if (injMatch) {
        const injText = injMatch[0];
        const pureUser = msg.content.replace(injText, '').trim();
        const injTokens = estimateTextTokensHeuristic(injText) + 4;
        currentWindowDetails.injected_context.push({
          id: `win-inj-${msg.seq}`,
          category: 'injected_context',
          zone: 'zone3_active',
          title: `消息 #${msg.seq} · 注入检索证据 (<retrieved_evidence>)`,
          role: 'rag_evidence',
          tokens: injTokens,
          sharePct: pct(injTokens, currentWindowTokens),
          cached: isCached,
          content: injText,
          badges: [`seq #${msg.seq}`, 'Zone 4 注入'],
          timestamp: msg.createdAt,
        });
        if (pureUser) {
          const userTokens = estimateTextTokensHeuristic(pureUser) + 4;
          currentWindowDetails.user_messages.push({
            id: `win-user-${msg.seq}`,
            category: 'user_messages',
            zone: 'zone3_active',
            title: `消息 #${msg.seq} · 用户提问`,
            role: 'user',
            tokens: userTokens,
            sharePct: pct(userTokens, currentWindowTokens),
            cached: isCached,
            content: pureUser,
            badges: [`seq #${msg.seq}`],
            timestamp: msg.createdAt,
          });
        }
      } else {
        currentWindowDetails.user_messages.push({
          id: `win-user-${msg.seq}`,
          category: 'user_messages',
          zone: 'zone3_active',
          title: `消息 #${msg.seq} · 用户消息`,
          role: 'user',
          tokens: msg.estimatedTokens,
          sharePct: pct(msg.estimatedTokens, currentWindowTokens),
          cached: isCached,
          content: msg.content,
          badges: [`seq #${msg.seq}`],
          timestamp: msg.createdAt,
        });
      }
    } else if (msg.role === 'tool') {
      currentWindowDetails.tool_calls_and_results.push({
        id: `win-tool-res-${msg.seq}`,
        category: 'tool_calls_and_results',
        zone: 'zone3_active',
        title: `消息 #${msg.seq} · 工具返回 (${msg.toolName ?? 'tool'})`,
        role: 'tool',
        tokens: msg.estimatedTokens,
        sharePct: pct(msg.estimatedTokens, currentWindowTokens),
        cached: isCached,
        content: msg.content,
        badges: [msg.toolName ?? 'tool', `seq #${msg.seq}`],
        timestamp: msg.createdAt,
      });
    } else if (msg.role === 'assistant') {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const formattedCalls = msg.toolCalls
          .map(tc => `${tc.name}(${tc.argumentsJson})`)
          .join('\n\n');
        currentWindowDetails.tool_calls_and_results.push({
          id: `win-tool-call-${msg.seq}`,
          category: 'tool_calls_and_results',
          zone: 'zone3_active',
          title: `消息 #${msg.seq} · 模型发起工具调用 (${msg.toolCalls.map(tc => tc.name).join(', ')})`,
          role: 'assistant (tool_call)',
          tokens: msg.estimatedTokens,
          sharePct: pct(msg.estimatedTokens, currentWindowTokens),
          cached: isCached,
          content: formattedCalls,
          badges: [`seq #${msg.seq}`],
          timestamp: msg.createdAt,
        });
      }
      if (msg.content.trim()) {
        const replyTokens = msg.toolCalls?.length ? estimateTextTokensHeuristic(msg.content) + 4 : msg.estimatedTokens;
        currentWindowDetails.model_reply.push({
          id: `win-reply-${msg.seq}`,
          category: 'model_reply',
          zone: 'zone3_active',
          title: `消息 #${msg.seq} · 助手回复`,
          role: 'assistant',
          tokens: replyTokens,
          sharePct: pct(replyTokens, currentWindowTokens),
          cached: isCached,
          content: msg.content,
          badges: [`seq #${msg.seq}`],
          timestamp: msg.createdAt,
        });
      }
    }
  }

  // 2. Aggregate cumulative token & timing breakdown across all requests in this session.
  const aggTokens = emptyTokenCounts();
  const aggLatency = emptyLatencyMs();
  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let totalCost = 0;
  const totalCalls = requests.length;
  let thinkingBlocks = 0;
  let replyBlocks = 0;
  let toolExecCalls = 0;

  const stepTimeline: RequestTimelinePoint[] = requests.map((req, idx) => {
    addCounts(aggTokens, req.tokenBreakdown);
    addLatency(aggLatency, req.latencyBreakdownMs);
    totalInput += req.inputTokens;
    totalCached += req.cachedInputTokens;
    totalOutput += req.outputTokens;
    totalCost += req.costMicroUsd;
    if (req.latencyBreakdownMs.model_thinking > 0) thinkingBlocks += 1;
    if (req.latencyBreakdownMs.model_reply > 0) replyBlocks += 1;
    toolExecCalls += req.toolNamesCalled.length;

    const total = req.inputTokens + req.outputTokens;
    return {
      id: req.id,
      index: idx + 1,
      label: req.isCompactionCall ? `✂ E${req.epochSeq}` : `T${req.turnNumber}.${req.stepIndex + 1}`,
      turnNumber: req.turnNumber,
      stepIndex: req.stepIndex,
      epochSeq: req.epochSeq,
      timestamp: req.timestamp,
      totalTokens: total,
      inputTokens: req.inputTokens,
      outputTokens: req.outputTokens,
      cachedInputTokens: req.cachedInputTokens,
      cacheHitRatio: req.cacheHitRatio,
      windowLimitTokens: req.windowLimitTokens,
      occupancyPct: Number(
        Math.min(100, (req.inputTokens / Math.max(1, req.windowLimitTokens)) * 100).toFixed(1)
      ),
      costMicroUsd: req.costMicroUsd,
      latencyMs: req.latencyMs,
      isCompaction: req.isCompactionCall,
      compactionStrategy: req.compactionStrategy,
      tokenBreakdown: req.tokenBreakdown,
      toolNamesCalled: req.toolNamesCalled,
    };
  });

  // Aggregate by turnNumber for Turn-granularity timeline toggle.
  const byTurn = new Map<string, RequestTimelinePoint>();
  for (const pt of stepTimeline) {
    const key = pt.isCompaction ? `c:${pt.id}` : `t:${pt.turnNumber}`;
    const existing = byTurn.get(key);
    if (!existing) {
      byTurn.set(key, {
        ...pt,
        label: pt.isCompaction ? `✂ E${pt.epochSeq}` : `T${pt.turnNumber}`,
        tokenBreakdown: { ...pt.tokenBreakdown },
        toolNamesCalled: [...pt.toolNamesCalled],
      });
    } else {
      existing.totalTokens += pt.totalTokens;
      existing.inputTokens += pt.inputTokens;
      existing.outputTokens += pt.outputTokens;
      existing.cachedInputTokens += pt.cachedInputTokens;
      existing.cacheHitRatio =
        existing.inputTokens > 0 ? existing.cachedInputTokens / existing.inputTokens : 0;
      existing.costMicroUsd += pt.costMicroUsd;
      existing.latencyMs += pt.latencyMs;
      existing.occupancyPct = Math.max(existing.occupancyPct, pt.occupancyPct);
      addCounts(existing.tokenBreakdown, pt.tokenBreakdown);
      existing.toolNamesCalled.push(...pt.toolNamesCalled);
    }
  }

  const totalTokensConsumed = sumValues(aggTokens);
  const totalActiveDurationMs = sumValues(aggLatency);
  const genDurationSec = Math.max(
    0.05,
    (aggLatency.model_reply + aggLatency.model_thinking + aggLatency.tool_args) / 1000
  );
  const outputTokensPerSec = totalOutput > 0 ? Math.round(totalOutput / genDurationSec) : 0;

  // Build session-wide drill-down items (combining active window blocks + historical epoch summaries + reasoning/unattributed stats).
  const sessionCategoryDetails: CategoryDetailsMap = {
    system_prompt: [...currentWindowDetails.system_prompt],
    tool_definitions: [...currentWindowDetails.tool_definitions],
    epoch_summary: [...currentWindowDetails.epoch_summary],
    injected_context: [...currentWindowDetails.injected_context],
    user_messages: [...currentWindowDetails.user_messages],
    tool_calls_and_results: [...currentWindowDetails.tool_calls_and_results],
    model_thinking: [...currentWindowDetails.model_thinking],
    model_reply: [...currentWindowDetails.model_reply],
    unattributed: [...currentWindowDetails.unattributed],
  };

  for (const ep of epochs) {
    if (ep.summaryText && !sessionCategoryDetails.epoch_summary.some(item => item.id === `win-zone2-epoch-${ep.epochSeq}`)) {
      sessionCategoryDetails.epoch_summary.push({
        id: `hist-epoch-${ep.epochSeq}`,
        category: 'epoch_summary',
        zone: 'zone2_summary',
        title: `历史压缩摘要 · Epoch #${ep.epochSeq} (${ep.strategy})`,
        subtitle: `覆盖消息 #${ep.startMessageSeq}–#${ep.endMessageSeq} · 压缩前 ${ep.compactionPromptTokens ?? '—'} → 摘要 ${ep.summaryTokens} tok`,
        role: 'system (non-citable)',
        tokens: ep.summaryTokens,
        sharePct: pct(ep.summaryTokens, Math.max(1, totalTokensConsumed)),
        content: ep.summaryText,
        badges: [ep.strategy, ep.triggerReason],
        timestamp: ep.completedAt ?? ep.createdAt,
      });
    }
  }

  for (const pt of stepTimeline) {
    if (pt.tokenBreakdown.model_thinking > 0) {
      sessionCategoryDetails.model_thinking.push({
        id: `req-think-${pt.id}`,
        category: 'model_thinking',
        zone: 'zone4_output',
        title: `${pt.label} · 模型思考 Token`,
        subtitle: `占本次输出 ${pt.outputTokens > 0 ? ((pt.tokenBreakdown.model_thinking / pt.outputTokens) * 100).toFixed(1) : 0}%`,
        role: 'assistant (reasoning)',
        tokens: pt.tokenBreakdown.model_thinking,
        sharePct: pct(pt.tokenBreakdown.model_thinking, Math.max(1, totalTokensConsumed)),
        content: `请求 ${pt.label} 上报 reasoning_tokens = ${pt.tokenBreakdown.model_thinking} tok（总输出 ${pt.outputTokens} tok，耗时 ${pt.latencyMs}ms）。`,
        requestLabel: pt.label,
        timestamp: pt.timestamp,
      });
    }
    if (pt.tokenBreakdown.unattributed > 0) {
      sessionCategoryDetails.unattributed.push({
        id: `req-unattr-${pt.id}`,
        category: 'unattributed',
        zone: 'meta',
        title: `${pt.label} · 未归属残差 (${pt.tokenBreakdown.unattributed} tok)`,
        subtitle: `厂商输入 ${pt.inputTokens} tok 锚定后的协议 Framing / Tokenizer 差值`,
        role: 'protocol / tokenizer framing',
        tokens: pt.tokenBreakdown.unattributed,
        sharePct: pct(pt.tokenBreakdown.unattributed, Math.max(1, totalTokensConsumed)),
        content: `请求 ${pt.label}：厂商权威 prompt_tokens = ${pt.inputTokens} tok，按分类切分并对齐后的剩余残差为 ${pt.tokenBreakdown.unattributed} tok（来源：消息角色分隔符、控制 token 及比例取整余数）。`,
        requestLabel: pt.label,
        timestamp: pt.timestamp,
      });
    }
  }

  return {
    sessionId: session.scope.conversationId,
    profile,
    activeEpochSeq: session.activeEpochSeq,
    windowLimitTokens: profile.contextWindowTokens,
    triggerThresholdTokens,
    summaryReserveTokens: profile.summaryReserveTokens,
    currentWindowTokens,
    currentOccupancyPct,
    cumulativeCacheHitRatio: totalInput > 0 ? totalCached / totalInput : 0,
    totalTokensConsumed: totalTokensConsumed > 0 ? totalTokensConsumed : currentWindowTokens,
    totalCostMicroUsd: totalCost,
    totalActiveDurationMs,
    outputTokensPerSec,
    currentWindowSlices: buildTokenSlices(currentCounts),
    currentWindowDetails,
    sessionCategoryDetails,
    tokenRingSlices: buildTokenSlices(totalTokensConsumed > 0 ? aggTokens : currentCounts),
    latencyRingSlices: buildLatencySlices(aggLatency, {
      totalCalls,
      thinkingBlocks,
      replyBlocks,
      toolExecCalls,
    }),
    zoneInventory,
    stepTimeline,
    turnTimeline: [...byTurn.values()].map((item, i) => ({ ...item, index: i + 1 })),
    events: [...events].sort((a, b) => b.timestamp - a.timestamp),
    epochs: [...epochs],
  };
}

// ==================== Cross-Session "上下文洞察" Overview Dashboard ====================

export type InsightsRangePreset = 'today' | '7d' | '30d' | 'all';

export interface DailyUsagePoint {
  dateKey: string; // YYYY-MM-DD
  label: string; // MM-DD
  tokens: number;
  costMicroUsd: number;
  sessions: number;
  requests: number;
}

export interface ActivityHeatmapCell {
  dateKey: string;
  monthLabel: string;
  sessions: number;
  tokens: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface DistributionBarItem {
  name: string;
  count: number;
  tokens?: number;
  detail: string;
  sharePct: number;
  color: string;
}

export interface CrossSessionInsightsReport {
  range: InsightsRangePreset;
  dateStart: string;
  dateEnd: string;
  selectedDateFilter: string | null;
  kpis: {
    totalSessions: number;
    compactedSessions: number;
    totalTokens: number;
    totalTurns: number;
    estimatedCostMicroUsd: number;
    pricedSessions: number;
    cacheHitRatio: number;
    cachedSessions: number;
    totalToolCalls: number;
    toolExecDurationMs: number;
    activeDurationMs: number;
    modelCalls: number;
    outputTokensPerSec: number;
  };
  rangeUsageSeries: DailyUsagePoint[];
  activityHeatmap: ActivityHeatmapCell[];
  tokenRingSlices: BreakdownSlice<TokenBreakdownCategory>[];
  latencyRingSlices: BreakdownSlice<LatencyBreakdownCategory>[];
  distributions: {
    profiles: DistributionBarItem[];
    strategies: DistributionBarItem[];
    tools: DistributionBarItem[];
    events: DistributionBarItem[];
  };
}

export function buildCrossSessionInsights(input: {
  sessions: readonly CompressionSessionRecord[];
  requests: readonly RequestTelemetryRecord[];
  events: readonly ContextEventRecord[];
  epochs: readonly CompactionEpochRecord[];
  range?: InsightsRangePreset;
  selectedDate?: string | null;
  now?: number;
}): CrossSessionInsightsReport {
  const now = input.now ?? Date.now();
  const range: InsightsRangePreset = input.range ?? '30d';
  const days = range === 'today' ? 1 : range === '7d' ? 7 : range === '30d' ? 30 : 30;
  const endDay = startOfUtcDay(now);
  const startDay = range === 'all' ? endDay - 29 * 86_400_000 : endDay - (days - 1) * 86_400_000;

  const selectedDateFilter = input.selectedDate?.trim() || null;

  const inRange = (ts: number): boolean => {
    if (selectedDateFilter) {
      return toDateKey(ts) === selectedDateFilter;
    }
    if (range === 'all') return true;
    return ts >= startDay && ts < endDay + 86_400_000;
  };

  const filteredRequests = input.requests.filter(r => inRange(r.timestamp));
  const filteredEvents = input.events.filter(e => inRange(e.timestamp));
  const filteredEpochs = input.epochs.filter(e => inRange(e.completedAt ?? e.createdAt));

  const activeSessionIds = new Set<string>(filteredRequests.map(r => r.conversationId));
  for (const s of input.sessions) {
    if (inRange(s.updatedAt)) activeSessionIds.add(s.scope.conversationId);
  }

  const aggTokens = emptyTokenCounts();
  const aggLatency = emptyLatencyMs();
  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let totalCost = 0;
  let thinkingBlocks = 0;
  let replyBlocks = 0;
  let toolExecCalls = 0;

  const pricedSessionSet = new Set<string>();
  const cachedSessionSet = new Set<string>();
  const turnKeySet = new Set<string>();

  const profileBuckets = new Map<string, { sessions: Set<string>; tokens: number; calls: number }>();
  const toolBuckets = new Map<string, { calls: number; tokens: number }>();

  for (const req of filteredRequests) {
    addCounts(aggTokens, req.tokenBreakdown);
    addLatency(aggLatency, req.latencyBreakdownMs);
    totalInput += req.inputTokens;
    totalCached += req.cachedInputTokens;
    totalOutput += req.outputTokens;
    totalCost += req.costMicroUsd;
    if (req.costMicroUsd > 0) pricedSessionSet.add(req.conversationId);
    if (req.cachedInputTokens > 0) cachedSessionSet.add(req.conversationId);
    if (!req.isCompactionCall) turnKeySet.add(`${req.conversationId}:${req.turnNumber}`);
    if (req.latencyBreakdownMs.model_thinking > 0) thinkingBlocks += 1;
    if (req.latencyBreakdownMs.model_reply > 0) replyBlocks += 1;

    const pEntry = profileBuckets.get(req.profileId) ?? {
      sessions: new Set<string>(),
      tokens: 0,
      calls: 0,
    };
    pEntry.sessions.add(req.conversationId);
    pEntry.tokens += req.inputTokens + req.outputTokens;
    pEntry.calls += 1;
    profileBuckets.set(req.profileId, pEntry);

    for (const toolName of req.toolNamesCalled) {
      toolExecCalls += 1;
      const tEntry = toolBuckets.get(toolName) ?? { calls: 0, tokens: 0 };
      tEntry.calls += 1;
      tEntry.tokens += req.tokenBreakdown.tool_calls_and_results;
      toolBuckets.set(toolName, tEntry);
    }
  }

  // Daily series over the active window
  const dailyMap = new Map<string, { tokens: number; costMicroUsd: number; sessions: Set<string>; requests: number }>();
  const windowDays = range === 'today' ? 1 : range === '7d' ? 7 : 30;
  for (let i = windowDays - 1; i >= 0; i -= 1) {
    const key = toDateKey(endDay - i * 86_400_000);
    dailyMap.set(key, { tokens: 0, costMicroUsd: 0, sessions: new Set(), requests: 0 });
  }
  for (const req of input.requests) {
    const key = toDateKey(req.timestamp);
    const bucket = dailyMap.get(key);
    if (bucket) {
      bucket.tokens += req.inputTokens + req.outputTokens;
      bucket.costMicroUsd += req.costMicroUsd;
      bucket.sessions.add(req.conversationId);
      bucket.requests += 1;
    }
  }

  const rangeUsageSeries: DailyUsagePoint[] = [...dailyMap.entries()].map(([dateKey, d]) => ({
    dateKey,
    label: dateKey.slice(5),
    tokens: d.tokens,
    costMicroUsd: d.costMicroUsd,
    sessions: d.sessions.size,
    requests: d.requests,
  }));

  // 7x8 = 56-day Activity Heatmap (matches the dsh-context calendar matrix)
  const heatmapDays = 56;
  const heatRaw: Array<{ dateKey: string; monthLabel: string; sessions: number; tokens: number }> = [];
  const allByDay = new Map<string, { sessions: Set<string>; tokens: number }>();
  for (const req of input.requests) {
    const key = toDateKey(req.timestamp);
    const entry = allByDay.get(key) ?? { sessions: new Set(), tokens: 0 };
    entry.sessions.add(req.conversationId);
    entry.tokens += req.inputTokens + req.outputTokens;
    allByDay.set(key, entry);
  }
  for (const s of input.sessions) {
    const key = toDateKey(s.updatedAt);
    const entry = allByDay.get(key) ?? { sessions: new Set(), tokens: 0 };
    entry.sessions.add(s.scope.conversationId);
    allByDay.set(key, entry);
  }

  let maxHeatTokens = 1;
  for (let i = heatmapDays - 1; i >= 0; i -= 1) {
    const ts = endDay - i * 86_400_000;
    const key = toDateKey(ts);
    const d = allByDay.get(key);
    const tokens = d?.tokens ?? 0;
    if (tokens > maxHeatTokens) maxHeatTokens = tokens;
    heatRaw.push({
      dateKey: key,
      monthLabel: `${new Date(ts).getUTCMonth() + 1}月`,
      sessions: d?.sessions.size ?? 0,
      tokens,
    });
  }

  const activityHeatmap: ActivityHeatmapCell[] = heatRaw.map(cell => {
    const ratio = cell.tokens / maxHeatTokens;
    const level: 0 | 1 | 2 | 3 | 4 =
      cell.tokens === 0 && cell.sessions === 0
        ? 0
        : ratio > 0.72
        ? 4
        : ratio > 0.42
        ? 3
        : ratio > 0.16
        ? 2
        : 1;
    return { ...cell, level };
  });

  // Bottom 4 distribution cards
  const palette = ['#3b82f6', '#22c55e', '#f59e0b', '#ec4899', '#a855f7', '#06b6d4'];

  const totalProfileTokens = [...profileBuckets.values()].reduce((s, v) => s + v.tokens, 0) || 1;
  const profilesDist: DistributionBarItem[] = [...profileBuckets.entries()]
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .slice(0, 5)
    .map(([name, v], idx) => ({
      name,
      count: v.sessions.size,
      tokens: v.tokens,
      detail: `×${v.sessions.size} · ${formatCompactTokens(v.tokens)}`,
      sharePct: pct(v.tokens, totalProfileTokens),
      color: palette[idx % palette.length],
    }));

  const strategyMap = new Map<string, { count: number; avgHitSum: number; hitN: number }>();
  for (const ep of filteredEpochs) {
    const e = strategyMap.get(ep.strategy) ?? { count: 0, avgHitSum: 0, hitN: 0 };
    e.count += 1;
    if (ep.compactionPromptTokens && ep.compactionCachedTokens !== null) {
      e.avgHitSum += ep.compactionCachedTokens / ep.compactionPromptTokens;
      e.hitN += 1;
    }
    strategyMap.set(ep.strategy, e);
  }
  const totalStratCount = [...strategyMap.values()].reduce((s, v) => s + v.count, 0) || 1;
  const strategiesDist: DistributionBarItem[] = [...strategyMap.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .map(([name, v], idx) => ({
      name,
      count: v.count,
      detail:
        v.hitN > 0
          ? `×${v.count} · 命中 ${Math.round((v.avgHitSum / v.hitN) * 100)}%`
          : `×${v.count}`,
      sharePct: pct(v.count, totalStratCount),
      color: palette[(idx + 2) % palette.length],
    }));

  const totalToolCount = [...toolBuckets.values()].reduce((s, v) => s + v.calls, 0) || 1;
  const toolsDist: DistributionBarItem[] = [...toolBuckets.entries()]
    .sort((a, b) => b[1].calls - a[1].calls)
    .slice(0, 6)
    .map(([name, v], idx) => ({
      name,
      count: v.calls,
      tokens: v.tokens,
      detail: `×${v.calls}`,
      sharePct: pct(v.calls, totalToolCount),
      color: palette[(idx + 1) % palette.length],
    }));

  const eventMap = new Map<string, number>();
  for (const ev of filteredEvents) {
    eventMap.set(ev.kind, (eventMap.get(ev.kind) ?? 0) + 1);
  }
  const totalEvCount = [...eventMap.values()].reduce((s, v) => s + v, 0) || 1;
  const eventsDist: DistributionBarItem[] = [...eventMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, count], idx) => ({
      name: formatEventKindLabel(name),
      count,
      detail: `×${count}`,
      sharePct: pct(count, totalEvCount),
      color: palette[(idx + 3) % palette.length],
    }));

  const totalTokens = sumValues(aggTokens);
  const activeDurationMs = sumValues(aggLatency);
  const genSec = Math.max(
    0.05,
    (aggLatency.model_reply + aggLatency.model_thinking + aggLatency.tool_args) / 1000
  );
  const outputTokensPerSec = totalOutput > 0 ? Math.round(totalOutput / genSec) : 0;

  const compactedSessions = input.sessions.filter(
    s =>
      activeSessionIds.has(s.scope.conversationId)
      && (s.totals.compactionsCompleted > 0 || s.totals.compactionsDegraded > 0)
  ).length;

  return {
    range,
    dateStart: toDateKey(startDay),
    dateEnd: toDateKey(endDay),
    selectedDateFilter,
    kpis: {
      totalSessions: activeSessionIds.size,
      compactedSessions,
      totalTokens,
      totalTurns: turnKeySet.size,
      estimatedCostMicroUsd: totalCost,
      pricedSessions: pricedSessionSet.size,
      cacheHitRatio: totalInput > 0 ? totalCached / totalInput : 0,
      cachedSessions: cachedSessionSet.size,
      totalToolCalls: toolExecCalls,
      toolExecDurationMs: aggLatency.tool_exec,
      activeDurationMs,
      modelCalls: filteredRequests.length,
      outputTokensPerSec,
    },
    rangeUsageSeries,
    activityHeatmap,
    tokenRingSlices: buildTokenSlices(aggTokens),
    latencyRingSlices: buildLatencySlices(aggLatency, {
      totalCalls: filteredRequests.length,
      thinkingBlocks,
      replyBlocks,
      toolExecCalls,
    }),
    distributions: {
      profiles: profilesDist,
      strategies: strategiesDist,
      tools: toolsDist,
      events: eventsDist,
    },
  };
}

function buildTokenSlices(counts: TokenCategoryCounts): BreakdownSlice<TokenBreakdownCategory>[] {
  const total = sumValues(counts);
  return TOKEN_CATEGORY_META.map(meta => ({
    key: meta.key,
    label: meta.label,
    color: meta.color,
    value: counts[meta.key],
    percentage: pct(counts[meta.key], total),
    metaText: `≈${formatCompactTokens(counts[meta.key])}`,
  }));
}

function buildLatencySlices(
  ms: LatencyCategoryMs,
  counts: { totalCalls: number; thinkingBlocks: number; replyBlocks: number; toolExecCalls: number }
): BreakdownSlice<LatencyBreakdownCategory>[] {
  const total = sumValues(ms);
  const metaMap: Record<LatencyBreakdownCategory, string> = {
    model_wait: `${formatCompactDuration(ms.model_wait)} · ${counts.totalCalls} 次`,
    model_thinking: `${formatCompactDuration(ms.model_thinking)} · ${counts.thinkingBlocks} 个内容块`,
    model_reply: `${formatCompactDuration(ms.model_reply)} · ${counts.replyBlocks} 个内容块`,
    tool_args: `${formatCompactDuration(ms.tool_args)} · ${counts.toolExecCalls} 个内容块`,
    tool_exec: `${formatCompactDuration(ms.tool_exec)} · ${counts.toolExecCalls} 次`,
    other_overhead: formatCompactDuration(ms.other_overhead),
  };

  return LATENCY_CATEGORY_META.map(meta => ({
    key: meta.key,
    label: meta.label,
    color: meta.color,
    value: ms[meta.key],
    percentage: pct(ms[meta.key], total),
    metaText: metaMap[meta.key],
  }));
}

export function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatCompactDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m${rem}s`;
}

function formatEventKindLabel(kind: string): string {
  switch (kind) {
    case 'compaction':
      return '前缀追加压缩';
    case 'failover_switch':
      return 'Failover 滚动压缩';
    case 'server_compaction_bridge':
      return 'Responses 黑盒桥接';
    case 'idle_ttl_compaction':
      return '空闲 TTL 预压缩';
    case 'degraded_fallback':
      return '降级尾部切片';
    case 'history_recall':
      return '数据库历史召回';
    case 'context_injection':
      return '检索证据注入';
    case 'prefix_drift':
      return 'Zone 1 前缀漂移告警';
    case 'ask_observation':
      return '/api/ask 实时观测';
    default:
      return kind;
  }
}

function addCounts(target: TokenCategoryCounts, delta: TokenCategoryCounts): void {
  for (const key of Object.keys(target) as TokenBreakdownCategory[]) {
    target[key] += delta[key] ?? 0;
  }
}

function addLatency(target: LatencyCategoryMs, delta: LatencyCategoryMs): void {
  for (const key of Object.keys(target) as LatencyBreakdownCategory[]) {
    target[key] += delta[key] ?? 0;
  }
}

function sumValues(record: Record<string, number>): number {
  let s = 0;
  for (const v of Object.values(record)) s += v;
  return s;
}

function pct(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Number(((part / total) * 100).toFixed(1));
}

function startOfUtcDay(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function toDateKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
