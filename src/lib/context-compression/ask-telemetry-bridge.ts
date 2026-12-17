import type { LocalDevRecordDetails, ObservedAskInvocation, ObservedAskRecord } from '@/lib/rag/core/provider-usage-observer';
import type {
  CompactionEpochRecord,
  CompressionSessionRecord,
  ContextEventRecord,
  LatencyCategoryMs,
  ModelContextProfile,
  RequestTelemetryRecord,
  TokenCategoryCounts,
} from './types';
import { ModelContextProfileRegistry } from './model-profiles';
import { computeCacheAwareCostMicroUsd } from './usage-normalizer';
import { computeWindowBudgetThreshold } from './token-budget';
import {
  LATENCY_CATEGORY_META,
  TOKEN_CATEGORY_META,
  dissectCallTiming,
  emptyCategoryDetailsMap,
  emptyLatencyMs,
  emptyTokenCounts,
  formatCompactDuration,
  formatCompactTokens,
  type BreakdownSlice,
  type CategoryDetailItem,
  type CategoryDetailsMap,
  type RequestTimelinePoint,
  type SessionContextDissection,
  type SessionZoneMessageItem,
} from './context-insights';

export interface AskObservedSessionMeta {
  sessionId: string;
  rawSessionId: string;
  source: 'ask_live';
  route: string;
  model: string;
  requestCount: number;
  prefixDriftCount: number;
  publicationViewDigest?: string;
}

export interface AskObservedDataset {
  sessions: CompressionSessionRecord[];
  requests: RequestTelemetryRecord[];
  events: ContextEventRecord[];
  epochs: CompactionEpochRecord[];
  sessionMetaById: Map<string, AskObservedSessionMeta>;
}

/** Normalizes live `/api/ask` session IDs so they never collide with lab session IDs and satisfy validateConversationId. */
export function normalizeObservedAskSessionId(rawSessionId: string): string {
  const cleaned = (rawSessionId.trim() || 'default').replace(/[^A-Za-z0-9._:-]/g, '-');
  const prefixed = cleaned.startsWith('ask-live-') ? cleaned : `ask-live-${cleaned}`;
  return prefixed.slice(0, 120);
}

/** Maps a runtime `/api/ask` model name onto the closest pricing & window profile. */
export function resolveProfileForAskModel(
  modelName: string,
  registry: ModelContextProfileRegistry,
  contextTokenBudget?: number
): ModelContextProfile {
  const lower = modelName.toLowerCase();
  let baseId = 'ollama-local-32k';
  if (lower.includes('deepseek')) {
    baseId = 'deepseek-chat-1m';
  } else if (lower.includes('claude')) {
    baseId = 'anthropic-compat-200k';
  } else if (lower.includes('codex') || lower.includes('o3') || lower.includes('o4') || lower.includes('gpt-5')) {
    baseId = 'openai-responses-codex';
  } else if (lower.includes('gpt-4') || lower.includes('gpt-')) {
    baseId = 'openai-compat-256k';
  }

  const base = registry.resolve({ profileId: baseId });
  return {
    ...base,
    id: `ask:${modelName}`,
    modelName,
    ...(contextTokenBudget && contextTokenBudget > 0 && base.provider === 'ollama'
      ? { contextWindowTokens: Math.max(base.contextWindowTokens, contextTokenBudget * 2) }
      : {}),
  };
}

/**
 * Converts Phase 1 zero-PII `/api/ask` observations into the unified Context Insights dataset
 * so live production `/api/ask` traffic renders directly inside `📊 上下文洞察` and `🔬 单会话完整拆解`.
 */
export function convertObservedAskRecordsToDataset(
  records: readonly ObservedAskRecord[],
  registry: ModelContextProfileRegistry
): AskObservedDataset {
  const bySession = new Map<string, ObservedAskRecord[]>();
  for (const rec of records) {
    const sid = normalizeObservedAskSessionId(rec.sessionId);
    const list = bySession.get(sid);
    if (list) list.push(rec);
    else bySession.set(sid, [rec]);
  }

  const sessions: CompressionSessionRecord[] = [];
  const requests: RequestTelemetryRecord[] = [];
  const events: ContextEventRecord[] = [];
  const epochs: CompactionEpochRecord[] = [];
  const sessionMetaById = new Map<string, AskObservedSessionMeta>();

  for (const [sessionId, sessionRecords] of bySession.entries()) {
    const ordered = [...sessionRecords].sort((a, b) => a.timestamp - b.timestamp);
    const first = ordered[0];
    const latest = ordered[ordered.length - 1];
    const profile = resolveProfileForAskModel(latest.model, registry, latest.contextTokenBudget);
    const threshold = computeWindowBudgetThreshold(profile, 0);

    let cumulativeInputTokens = 0;
    let cumulativeCachedInputTokens = 0;
    let cumulativeOutputTokens = 0;
    let cumulativeCostMicroUsd = 0;
    let providerCalls = 0;
    let prefixDriftCount = 0;
    let lastInputTokens: number | null = null;
    let lastOutputTokens: number | null = null;
    let lastCachedTokens: number | null = null;

    ordered.forEach((rec, turnIdx) => {
      const turnNumber = turnIdx + 1;
      const recProfile = resolveProfileForAskModel(rec.model, registry, rec.contextTokenBudget);
      const recThreshold = computeWindowBudgetThreshold(recProfile, 0);

      // Compute non-generation Ask stage overhead (auth, route, warmup, retrieval, rerank, citation, validation).
      const nonGenOverheadMs = Math.round(
        (rec.phasesMs.auth ?? 0)
        + (rec.phasesMs.route ?? 0)
        + (rec.phasesMs.warmup ?? 0)
        + (rec.phasesMs.retrieval ?? 0)
        + (rec.phasesMs.rerank ?? 0)
        + (rec.phasesMs.citation ?? 0)
        + (rec.phasesMs.validation ?? 0)
      );

      if (rec.invocations.length > 0) {
        rec.invocations.forEach((inv, stepIdx) => {
          const breakdown: TokenCategoryCounts = { ...inv.tokenBreakdown };
          const estimatedInput =
            breakdown.system_prompt
            + breakdown.tool_definitions
            + breakdown.epoch_summary
            + breakdown.injected_context
            + breakdown.user_messages
            + breakdown.tool_calls_and_results
            + breakdown.unattributed;
          const estimatedOutput = breakdown.model_thinking + breakdown.model_reply;

          const inputTokens = inv.inputTokens ?? estimatedInput;
          const outputTokens = inv.outputTokens ?? estimatedOutput;
          const cachedInputTokens = inv.cachedInputTokens ?? 0;
          const reasoningTokens = inv.reasoningTokens ?? 0;
          const cacheHitRatio = inputTokens > 0 ? cachedInputTokens / inputTokens : 0;

          const costMicroUsd = computeCacheAwareCostMicroUsd(
            {
              inputTokens,
              outputTokens,
              cachedInputTokens,
              cacheCreationTokens: inv.cacheCreationTokens ?? 0,
            },
            recProfile.kvCache
          );

          const latencyBreakdownMs = dissectCallTiming({
            providerLatencyMs: inv.durationMs,
            toolExecMs: 0,
            overheadMs: stepIdx === 0 ? nonGenOverheadMs : 0,
            outputTokens,
            reasoningTokens,
            hasToolCalls: inv.toolNames.length > 0,
          });

          cumulativeInputTokens += inputTokens;
          cumulativeCachedInputTokens += cachedInputTokens;
          cumulativeOutputTokens += outputTokens;
          cumulativeCostMicroUsd += costMicroUsd;
          providerCalls += 1;
          lastInputTokens = inputTokens;
          lastOutputTokens = outputTokens;
          lastCachedTokens = cachedInputTokens;

          requests.push({
            id: `${rec.id}:step-${inv.index}`,
            conversationId: sessionId,
            profileId: recProfile.id,
            provider: recProfile.provider,
            modelName: rec.model,
            epochSeq: 1,
            turnNumber,
            stepIndex: stepIdx,
            operation: `ask:${inv.purpose}`,
            timestamp: inv.timestamp,
            windowLimitTokens: recProfile.contextWindowTokens,
            triggerThresholdTokens: recThreshold.triggerThresholdTokens,
            inputTokens,
            cachedInputTokens,
            outputTokens,
            reasoningTokens,
            cacheHitRatio,
            costMicroUsd,
            latencyMs: inv.durationMs + (stepIdx === 0 ? nonGenOverheadMs : 0),
            tokenBreakdown: breakdown,
            latencyBreakdownMs,
            toolNamesCalled: [...inv.toolNames],
            isCompactionCall: false,
            messageCountInRequest: inv.zoneItems.length,
          });
        });
      }

      // Emit structured Ask observation event (zero PII).
      const cachePct =
        rec.tokens.cacheHitRatio !== undefined
          ? ` · KV ${(rec.tokens.cacheHitRatio * 100).toFixed(1)}%`
          : '';
      const digestTag = rec.publicationViewDigest
        ? ` · view:${rec.publicationViewDigest.slice(0, 8)}`
        : '';
      const totalReqTokens = (rec.tokens.inputTokens ?? 0) + (rec.tokens.outputTokens ?? 0);
      events.push({
        id: `${rec.id}:evt-obs`,
        conversationId: sessionId,
        timestamp: rec.timestamp,
        epochSeq: 1,
        kind: 'ask_observation',
        beforeTokens: rec.tokens.inputTokens ?? 0,
        afterTokens: totalReqTokens,
        deltaTokens: totalReqTokens,
        cacheHitRatio: rec.tokens.cacheHitRatio,
        detail: `/api/ask (${rec.route}) HTTP ${rec.status} · 模型 ${rec.model} · 调用 ${rec.calls.generation} 次 · 总耗时 ${rec.totalDurationMs}ms${cachePct}${digestTag}`,
      });

      if (rec.evidenceChunkCount > 0) {
        const injectedTokens = rec.invocations.reduce(
          (sum, inv) => sum + inv.tokenBreakdown.injected_context,
          0
        );
        events.push({
          id: `${rec.id}:evt-rag`,
          conversationId: sessionId,
          timestamp: rec.timestamp,
          epochSeq: 1,
          kind: 'context_injection',
          beforeTokens: Math.max(0, (rec.tokens.inputTokens ?? 0) - injectedTokens),
          afterTokens: rec.tokens.inputTokens ?? injectedTokens,
          deltaTokens: injectedTokens,
          detail: `RAG 检索证据注入 (${rec.evidenceChunkCount} chunks · ${rec.route})，占输入上下文约 ${injectedTokens} tok`,
        });
      }

      if (rec.prefixDriftDetected) {
        prefixDriftCount += 1;
        events.push({
          id: `${rec.id}:evt-drift`,
          conversationId: sessionId,
          timestamp: rec.timestamp,
          epochSeq: 1,
          kind: 'prefix_drift',
          beforeTokens: rec.tokens.inputTokens ?? 0,
          afterTokens: rec.tokens.inputTokens ?? 0,
          deltaTokens: 0,
          detail: `Zone 1 系统提示词哈希漂移 (${rec.previousSystemPromptHash ?? 'none'} → ${rec.currentSystemPromptHash ?? 'none'})，会导致 KV-Cache 前缀从第 0 token 失效`,
        });
      }
    });

    sessionMetaById.set(sessionId, {
      sessionId,
      rawSessionId: latest.sessionId,
      source: 'ask_live',
      route: latest.route,
      model: latest.model,
      requestCount: ordered.length,
      prefixDriftCount,
      publicationViewDigest: latest.publicationViewDigest,
    });

    sessions.push({
      scope: {
        tenantId: latest.tenantId,
        corpusId: latest.corpusId,
        actorId: 'ask-observer',
        conversationId: sessionId,
      },
      activeEpochSeq: 1,
      revision: ordered.length,
      profileId: profile.id,
      ...(latest.contextTokenBudget
        ? { profileOverrides: { contextWindowTokens: threshold.contextWindowTokens } }
        : {}),
      modelProvider: profile.provider,
      modelName: latest.model,
      dialect: profile.dialect,
      systemPrompt: '[阶段 1 观测模式：已脱敏，不留存原始系统提示词正文]',
      activeSummary: null,
      activeWindowStartSeq: 1,
      prefixFingerprint: latest.currentSystemPromptHash ?? null,
      toolSchemaHash: latest.invocations.find(i => i.toolSchemaHash)?.toolSchemaHash ?? null,
      lastProviderPromptTokens: lastInputTokens,
      lastProviderCompletionTokens: lastOutputTokens,
      lastProviderCachedTokens: lastCachedTokens,
      lastProviderCoveredSeq: ordered.length,
      lastProviderResponseId: null,
      providerCompactionSeen: latest.invocations.some(i => i.providerCompactionDetected),
      emaTokenCalibration: 1,
      emaSampleCount: 0,
      lastProviderCallAt: latest.timestamp,
      estimatedCacheExpiresAt:
        profile.kvCache.ttlSeconds !== null
          ? latest.timestamp + profile.kvCache.ttlSeconds * 1000
          : null,
      idleCompactionState: 'idle',
      idleLeaseOwner: null,
      idleLeaseExpiresAt: null,
      totals: {
        providerCalls,
        inputTokens: cumulativeInputTokens,
        cachedInputTokens: cumulativeCachedInputTokens,
        outputTokens: cumulativeOutputTokens,
        costMicroUsd: cumulativeCostMicroUsd,
        compactionsCompleted: 0,
        compactionsDegraded: 0,
        prefixDriftCount,
        historyRecalls: 0,
      },
      createdAt: first.timestamp,
      updatedAt: latest.timestamp,
    });
  }

  return { sessions, requests, events, epochs, sessionMetaById };
}

function buildInvocationCategoryDetails(input: {
  record: ObservedAskRecord;
  invocation: ObservedAskInvocation;
  requestLabel: string;
  localDevDetails?: LocalDevRecordDetails;
}): CategoryDetailsMap {
  const { record, invocation, requestLabel, localDevDetails } = input;
  const map = emptyCategoryDetailsMap();
  const totalTokens = Math.max(
    1,
    Object.values(invocation.tokenBreakdown).reduce((s, v) => s + v, 0)
  );
  const cachedPrefixHit = (invocation.cachedInputTokens ?? 0) > 0;
  const invLocalDetail = localDevDetails?.invocations[invocation.index];

  if (invLocalDetail && invLocalDetail.blocks.length > 0) {
    invLocalDetail.blocks.forEach((blk, idx) => {
      const isPrefixZone = blk.zone === 'zone0_tool' || blk.zone === 'zone1_system' || blk.zone === 'zone2_summary';
      const item: CategoryDetailItem = {
        id: `${record.id}:inv-${invocation.index}:blk-${idx}`,
        category: blk.category,
        zone: blk.zone,
        title: blk.title,
        ...(blk.subtitle ? { subtitle: blk.subtitle } : {}),
        role: blk.role,
        tokens: blk.tokens,
        sharePct: Number(((blk.tokens / totalTokens) * 100).toFixed(1)),
        cached: isPrefixZone && cachedPrefixHit,
        content: blk.content,
        ...(blk.category === 'system_prompt' && record.prefixDriftDetected && localDevDetails?.previousSystemPromptText
          ? { diffPreviousContent: localDevDetails.previousSystemPromptText }
          : {}),
        badges: [
          ...(blk.badges ?? []),
          requestLabel,
          ...(blk.category === 'system_prompt' && record.prefixDriftDetected ? ['⚠ 前缀漂移'] : []),
        ],
        requestLabel,
        timestamp: invocation.timestamp,
      };
      map[blk.category].push(item);
    });
    return map;
  }

  // Fallback (non-local-dev or records captured before local detail capture): build redacted structural cards.
  invocation.zoneItems.forEach((item, idx) => {
    const isPrefixZone = item.zone === 'zone0_tool' || item.zone === 'zone1_system' || item.zone === 'zone2_summary';
    map[item.category].push({
      id: `${record.id}:inv-${invocation.index}:zone-${idx}`,
      category: item.category,
      zone: item.zone,
      title: item.label,
      role: item.role,
      tokens: item.tokens,
      sharePct: Number(((item.tokens / totalTokens) * 100).toFixed(1)),
      cached: isPrefixZone && cachedPrefixHit,
      content:
        item.zone === 'zone1_system'
          ? `系统提示词哈希 sha256:${item.hash ?? 'n/a'}（当前记录产生于启用本地详情前或非 local-dev 模式；重新在主页发一轮提问后可查看完整系统提示词与漂移对比）。`
          : `结构化观测记录（${item.tokens} tok）。在本地开发模式发起新的 /api/ask 提问后，可在此直接展开完整内容。`,
      badges: [requestLabel, ...(item.hash ? [`sha256:${item.hash}`] : [])],
      requestLabel,
      timestamp: invocation.timestamp,
    });
  });

  if (invocation.tokenBreakdown.model_reply > 0 && map.model_reply.length === 0) {
    map.model_reply.push({
      id: `${record.id}:inv-${invocation.index}:reply`,
      category: 'model_reply',
      zone: 'zone4_output',
      title: `${requestLabel} · 模型生成回复 (${invocation.purpose})`,
      role: 'assistant',
      tokens: invocation.tokenBreakdown.model_reply,
      sharePct: Number(((invocation.tokenBreakdown.model_reply / totalTokens) * 100).toFixed(1)),
      content: `模型 ${invocation.model ?? record.model} 本次生成约 ${invocation.tokenBreakdown.model_reply} tok（耗时 ${invocation.durationMs}ms）。重新在主页发起新提问后可展开完整回复文本。`,
      badges: [requestLabel, invocation.model ?? record.model],
      requestLabel,
      timestamp: invocation.timestamp,
    });
  }
  if (invocation.tokenBreakdown.model_thinking > 0 && map.model_thinking.length === 0) {
    map.model_thinking.push({
      id: `${record.id}:inv-${invocation.index}:think`,
      category: 'model_thinking',
      zone: 'zone4_output',
      title: `${requestLabel} · 模型思考 (${invocation.tokenBreakdown.model_thinking} tok)`,
      role: 'assistant (reasoning)',
      tokens: invocation.tokenBreakdown.model_thinking,
      sharePct: Number(((invocation.tokenBreakdown.model_thinking / totalTokens) * 100).toFixed(1)),
      content: `模型上报 reasoning_tokens = ${invocation.tokenBreakdown.model_thinking} tok。`,
      badges: [requestLabel],
      requestLabel,
      timestamp: invocation.timestamp,
    });
  }
  if (invocation.tokenBreakdown.unattributed > 0 && map.unattributed.length === 0) {
    map.unattributed.push({
      id: `${record.id}:inv-${invocation.index}:unattr`,
      category: 'unattributed',
      zone: 'meta',
      title: `${requestLabel} · 未归属残差 (${invocation.tokenBreakdown.unattributed} tok)`,
      role: 'protocol / tokenizer framing',
      tokens: invocation.tokenBreakdown.unattributed,
      sharePct: Number(((invocation.tokenBreakdown.unattributed / totalTokens) * 100).toFixed(1)),
      content: `厂商输入 ${invocation.inputTokens ?? 0} tok 与各分类估算之和的对齐残差：${invocation.tokenBreakdown.unattributed} tok（消息角色分隔符 / 特殊控制 token / 比例对齐取整余数）。`,
      badges: [requestLabel, 'anchor_delta'],
      requestLabel,
      timestamp: invocation.timestamp,
    });
  }

  return map;
}

function mergeCategoryDetails(target: CategoryDetailsMap, source: CategoryDetailsMap): void {
  for (const key of Object.keys(target) as Array<keyof CategoryDetailsMap>) {
    target[key].push(...source[key]);
  }
}

/**
 * Builds a full `SessionContextDissection` for a live `/api/ask` observed session
 * using its real zero-PII invocation zone breakdown, request timeline, and events.
 * Optionally attaches local-dev-only full text drill-down blocks when `getRecordDetails` is supplied.
 */
export function buildObservedAskSessionDissection(
  targetSessionId: string,
  records: readonly ObservedAskRecord[],
  registry: ModelContextProfileRegistry,
  options?: {
    getRecordDetails?: (recordId: string) => LocalDevRecordDetails | undefined;
  }
): SessionContextDissection | null {
  const matching = records
    .filter(rec => normalizeObservedAskSessionId(rec.sessionId) === targetSessionId)
    .sort((a, b) => a.timestamp - b.timestamp);
  if (matching.length === 0) return null;

  const dataset = convertObservedAskRecordsToDataset(matching, registry);
  const session = dataset.sessions[0];
  const latest = matching[matching.length - 1];
  const profile = resolveProfileForAskModel(latest.model, registry, latest.contextTokenBudget);
  const threshold = computeWindowBudgetThreshold(profile, 0);

  // Map request IDs (`${rec.id}:step-${inv.index}`) back to (record, invocation) for per-step drill-down.
  const invLookup = new Map<string, { record: ObservedAskRecord; invocation: ObservedAskInvocation }>();
  for (const rec of matching) {
    for (const inv of rec.invocations) {
      invLookup.set(`${rec.id}:step-${inv.index}`, { record: rec, invocation: inv });
    }
  }

  // Use the latest generation invocation (preferring primary `answer`) to dissect the live window.
  const latestPrimaryInv =
    [...latest.invocations].reverse().find(i => i.purpose === 'answer' || i.purpose === 'scoped_agent_step')
    ?? latest.invocations[latest.invocations.length - 1];

  const currentCounts: TokenCategoryCounts = latestPrimaryInv
    ? { ...latestPrimaryInv.tokenBreakdown }
    : emptyTokenCounts();
  const currentWindowTokens = Object.values(currentCounts).reduce((s, v) => s + v, 0);
  const currentOccupancyPct = Number(
    Math.min(100, (currentWindowTokens / Math.max(1, profile.contextWindowTokens)) * 100).toFixed(1)
  );

  const latestLocalDetails = options?.getRecordDetails?.(latest.id);
  const currentWindowDetails = latestPrimaryInv
    ? buildInvocationCategoryDetails({
        record: latest,
        invocation: latestPrimaryInv,
        requestLabel: `Q${matching.length}.${latestPrimaryInv.index}`,
        localDevDetails: latestLocalDetails,
      })
    : emptyCategoryDetailsMap();

  const cachedPrefixHit = (latestPrimaryInv?.cachedInputTokens ?? 0) > 0;
  const zoneInventory: SessionZoneMessageItem[] = (latestPrimaryInv?.zoneItems ?? []).map((item, idx) => {
    const matchedDetail = currentWindowDetails[item.category]?.[0];
    return {
      zone: item.zone,
      category: item.category,
      label: item.label,
      role: item.role,
      seq: idx + 1,
      tokens: item.tokens,
      sharePct: currentWindowTokens > 0 ? Number(((item.tokens / currentWindowTokens) * 100).toFixed(1)) : 0,
      preview: matchedDetail && latestLocalDetails
        ? matchedDetail.content.slice(0, 180)
        : item.zone === 'zone1_system'
          ? `阶段 1 观测模式：正文已脱敏 · sha256:${item.hash ?? 'n/a'}${latest.prefixDriftDetected ? ' · 检测到前缀漂移' : ' · 前缀稳定'}`
          : item.zone === 'zone0_tool'
            ? `工具 Schema 哈希 sha256:${item.hash ?? 'n/a'} · 仅记录结构与 Token 计数`
            : `阶段 1 观测模式：仅采集结构与 Token 计数（点击可查看详情）`,
      cached: cachedPrefixHit && (item.zone === 'zone0_tool' || item.zone === 'zone1_system' || item.zone === 'zone2_summary'),
    };
  });

  const aggTokens = emptyTokenCounts();
  const aggLatency = emptyLatencyMs();
  const sessionCategoryDetails = emptyCategoryDetailsMap();
  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let totalCost = 0;
  let thinkingBlocks = 0;
  let replyBlocks = 0;
  let toolExecCalls = 0;

  const stepTimeline: RequestTimelinePoint[] = dataset.requests.map((req, idx) => {
    for (const key of Object.keys(aggTokens) as Array<keyof TokenCategoryCounts>) {
      aggTokens[key] += req.tokenBreakdown[key];
    }
    for (const key of Object.keys(aggLatency) as Array<keyof LatencyCategoryMs>) {
      aggLatency[key] += req.latencyBreakdownMs[key];
    }
    totalInput += req.inputTokens;
    totalCached += req.cachedInputTokens;
    totalOutput += req.outputTokens;
    totalCost += req.costMicroUsd;
    if (req.latencyBreakdownMs.model_thinking > 0) thinkingBlocks += 1;
    if (req.latencyBreakdownMs.model_reply > 0) replyBlocks += 1;
    toolExecCalls += req.toolNamesCalled.length;

    const label = `Q${req.turnNumber}.${req.stepIndex + 1}`;
    const found = invLookup.get(req.id);
    const pointDetails = found
      ? buildInvocationCategoryDetails({
          record: found.record,
          invocation: found.invocation,
          requestLabel: label,
          localDevDetails: options?.getRecordDetails?.(found.record.id),
        })
      : emptyCategoryDetailsMap();
    mergeCategoryDetails(sessionCategoryDetails, pointDetails);

    const opShort = req.operation.replace(/^ask:/, '');
    return {
      id: req.id,
      index: idx + 1,
      label,
      turnNumber: req.turnNumber,
      stepIndex: req.stepIndex,
      epochSeq: 1,
      timestamp: req.timestamp,
      totalTokens: req.inputTokens + req.outputTokens,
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
      isCompaction: false,
      compactionStrategy: opShort,
      tokenBreakdown: req.tokenBreakdown,
      toolNamesCalled: req.toolNamesCalled,
      categoryDetails: pointDetails,
    };
  });

  // Aggregate by Turn (each `/api/ask` HTTP request = 1 Turn).
  const byTurn = new Map<number, RequestTimelinePoint>();
  for (const pt of stepTimeline) {
    const existing = byTurn.get(pt.turnNumber);
    if (!existing) {
      const clonedDetails = emptyCategoryDetailsMap();
      if (pt.categoryDetails) mergeCategoryDetails(clonedDetails, pt.categoryDetails);
      byTurn.set(pt.turnNumber, {
        ...pt,
        label: `Q${pt.turnNumber}`,
        tokenBreakdown: { ...pt.tokenBreakdown },
        toolNamesCalled: [...pt.toolNamesCalled],
        categoryDetails: clonedDetails,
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
      for (const key of Object.keys(existing.tokenBreakdown) as Array<keyof TokenCategoryCounts>) {
        existing.tokenBreakdown[key] += pt.tokenBreakdown[key];
      }
      existing.toolNamesCalled.push(...pt.toolNamesCalled);
      if (existing.categoryDetails && pt.categoryDetails) {
        mergeCategoryDetails(existing.categoryDetails, pt.categoryDetails);
      }
    }
  }

  const totalTokensConsumed = Object.values(aggTokens).reduce((s, v) => s + v, 0);
  const totalActiveDurationMs = Object.values(aggLatency).reduce((s, v) => s + v, 0);
  const genDurationSec = Math.max(
    0.05,
    (aggLatency.model_reply + aggLatency.model_thinking + aggLatency.tool_args) / 1000
  );
  const outputTokensPerSec = totalOutput > 0 ? Math.round(totalOutput / genDurationSec) : 0;

  const makeTokenSlices = (counts: TokenCategoryCounts): BreakdownSlice<keyof TokenCategoryCounts>[] => {
    const total = Object.values(counts).reduce((s, v) => s + v, 0);
    return TOKEN_CATEGORY_META.map(meta => ({
      key: meta.key,
      label: meta.label,
      color: meta.color,
      value: counts[meta.key],
      percentage: total > 0 ? Number(((counts[meta.key] / total) * 100).toFixed(1)) : 0,
      metaText: `≈${formatCompactTokens(counts[meta.key])}`,
    }));
  };

  const latencyTotal = Object.values(aggLatency).reduce((s, v) => s + v, 0);
  const latencyMetaMap: Record<keyof LatencyCategoryMs, string> = {
    model_wait: `${formatCompactDuration(aggLatency.model_wait)} · ${dataset.requests.length} 次`,
    model_thinking: `${formatCompactDuration(aggLatency.model_thinking)} · ${thinkingBlocks} 个内容块`,
    model_reply: `${formatCompactDuration(aggLatency.model_reply)} · ${replyBlocks} 个内容块`,
    tool_args: `${formatCompactDuration(aggLatency.tool_args)} · ${toolExecCalls} 个内容块`,
    tool_exec: `${formatCompactDuration(aggLatency.tool_exec)} · ${toolExecCalls} 次`,
    other_overhead: formatCompactDuration(aggLatency.other_overhead),
  };

  return {
    sessionId: session.scope.conversationId,
    profile,
    activeEpochSeq: 1,
    windowLimitTokens: profile.contextWindowTokens,
    triggerThresholdTokens: threshold.triggerThresholdTokens,
    summaryReserveTokens: profile.summaryReserveTokens,
    currentWindowTokens,
    currentOccupancyPct,
    cumulativeCacheHitRatio: totalInput > 0 ? totalCached / totalInput : 0,
    totalTokensConsumed: totalTokensConsumed > 0 ? totalTokensConsumed : currentWindowTokens,
    totalCostMicroUsd: totalCost,
    totalActiveDurationMs,
    outputTokensPerSec,
    currentWindowSlices: makeTokenSlices(currentCounts),
    currentWindowDetails,
    sessionCategoryDetails,
    tokenRingSlices: makeTokenSlices(totalTokensConsumed > 0 ? aggTokens : currentCounts),
    latencyRingSlices: LATENCY_CATEGORY_META.map(meta => ({
      key: meta.key,
      label: meta.label,
      color: meta.color,
      value: aggLatency[meta.key],
      percentage: latencyTotal > 0 ? Number(((aggLatency[meta.key] / latencyTotal) * 100).toFixed(1)) : 0,
      metaText: latencyMetaMap[meta.key],
    })),
    zoneInventory,
    stepTimeline,
    turnTimeline: Array.from(byTurn.values()),
    events: dataset.events,
    epochs: [],
  };
}
