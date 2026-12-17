'use client';

import { ragAuthFetch as fetch } from '@/lib/security/auth-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { extractCompressionApiError, readCompressionApiJson } from './SessionContextDissector';

interface ModelProfileSummary {
  id: string;
  provider: string;
  modelName: string;
  dialect: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  summaryReserveTokens: number;
  supportsServerCompaction: boolean;
  failoverTargetId?: string;
  kvCache: {
    supportsPrefixCache: boolean;
    ttlSeconds: number | null;
    inputPriceMicroUsdPer1M: number;
    cachedInputPriceMicroUsdPer1M: number;
    outputPriceMicroUsdPer1M: number;
  };
}

interface StoredMessage {
  seq: number;
  epochSeq: number;
  turnGroupId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolName?: string;
  toolCallId?: string;
  estimatedTokens: number;
  createdAt: number;
  usage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
  };
}

interface EpochRecord {
  epochSeq: number;
  status: string;
  triggerReason: string;
  strategy: string;
  startMessageSeq: number;
  endMessageSeq: number;
  carriedTailFromSeq: number | null;
  summaryText: string | null;
  summaryTokens: number;
  sourceProvider: string;
  sourceModel: string;
  compactionPromptTokens: number | null;
  compactionCachedTokens: number | null;
  compactionOutputTokens: number | null;
  compactionCostMicroUsd: number;
  attemptCount: number;
  completedAt: number | null;
  errorMessage?: string;
}

interface MemorySnapshot {
  id: string;
  epochSeq: number;
  triggerReason: string;
  summaryText: string;
  structured: {
    goalsAndConstraints: string[];
    decisionsAndFacts: string[];
    identifiersAndRefs: string[];
    correctionsAndProhibitions: string[];
    openTasks: string[];
  };
  createdAt: number;
}

interface SessionSummary {
  scope: { conversationId: string };
  activeEpochSeq: number;
  revision: number;
  profileId: string;
  modelProvider: string;
  modelName: string;
  dialect: string;
  activeSummary: string | null;
  activeWindowStartSeq: number;
  prefixFingerprint: string | null;
  toolSchemaHash: string | null;
  lastProviderPromptTokens: number | null;
  lastProviderCachedTokens: number | null;
  lastProviderCoveredSeq: number;
  emaTokenCalibration: number;
  emaSampleCount: number;
  idleCompactionState: string;
  estimatedCacheExpiresAt: number | null;
  transportMode?: 'simulator' | 'live';
  totals: {
    providerCalls: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    costMicroUsd: number;
    compactionsCompleted: number;
    compactionsDegraded: number;
    prefixDriftCount: number;
    historyRecalls: number;
  };
  updatedAt: number;
}

interface SessionInspection {
  session: SessionSummary;
  profile: ModelProfileSummary;
  activeMessages: StoredMessage[];
  fullTranscript: StoredMessage[];
  epochs: EpochRecord[];
  memorySnapshots: MemorySnapshot[];
  nextEstimate: {
    anchorPromptTokens: number;
    anchorReused: boolean;
    rawDeltaTokens: number;
    calibrationFactor: number;
    estimatedNextPromptTokens: number;
    estimatorTier: string;
    shouldCompact: boolean;
    utilizationRatio: number;
    threshold: {
      contextWindowTokens: number;
      triggerThresholdTokens: number;
      usableWindowTokens: number;
      summaryReserveTokens: number;
    };
  };
  transportMode?: 'simulator' | 'live';
}

interface BenchmarkRow {
  strategy: string;
  label: string;
  turnsExecuted: number;
  totalProviderCalls: number;
  compactionCalls: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  overallCacheHitRatio: number;
  compactionTurnCacheHitRatio: number | null;
  totalCostMicroUsd: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  notes: string;
}

interface TraceStep {
  step: string;
  status: string;
  durationMs: number;
  details: Record<string, unknown>;
}

const API_BASE = '/rag-api/context-management/compression';

export function ContextCompressionWorkspace({
  initialSessionId = null,
  onOpenDissector,
}: {
  initialSessionId?: string | null;
  onOpenDissector?: (sessionId: string) => void;
} = {}) {
  const [profiles, setProfiles] = useState<ModelProfileSummary[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState('lab-compact-4k');
  const [transportMode, setTransportMode] = useState<'simulator' | 'live'>('simulator');
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(initialSessionId);
  const [inspection, setInspection] = useState<SessionInspection | null>(null);

  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [readOnlyMode, setReadOnlyMode] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // View toggles
  const [transcriptView, setTranscriptView] = useState<'active' | 'full'>('active');
  const [rightTab, setRightTab] = useState<'trace' | 'epochs' | 'memory' | 'benchmark'>('trace');
  const [lastTraceSteps, setLastTraceSteps] = useState<TraceStep[]>([]);

  // Fault/scenario toggles for simulator practice
  const [simFailover, setSimFailover] = useState(false);
  const [simServerCompaction, setSimServerCompaction] = useState(false);
  const [simCompactionOutage, setSimCompactionOutage] = useState(false);

  // History search
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyHits, setHistoryHits] = useState<
    Array<{ seq: number; epochSeq: number; role: string; snippet: string; score: number }>
  >([]);

  // Benchmark
  const [benchmarkRows, setBenchmarkRows] = useState<BenchmarkRow[]>([]);
  const [benchmarkLoading, setBenchmarkLoading] = useState(false);

  const endRef = useRef<HTMLDivElement>(null);

  const loadProfilesAndSessions = useCallback(() => {
    return Promise.all([
      fetch(`${API_BASE}?action=profiles`).then(async res => (res.ok ? readCompressionApiJson(res) : null)),
      fetch(`${API_BASE}?action=sessions`).then(async res => (res.ok ? readCompressionApiJson(res) : null)),
    ])
      .then(([pData, sData]) => {
        if (typeof pData?.readOnlyMode === 'boolean') setReadOnlyMode(pData.readOnlyMode);
        if (pData?.success) setProfiles((pData.profiles as ModelProfileSummary[]) || []);
        if (sData?.success) setSessions((sData.sessions as SessionSummary[]) || []);
      })
      .catch(err => {
        setErrorBanner(err instanceof Error ? err.message : '加载压缩实验室状态失败');
      });
  }, []);

  const loadSession = useCallback(async (sessionId: string) => {
    try {
      const res = await fetch(`${API_BASE}?action=session&sessionId=${encodeURIComponent(sessionId)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.success) {
        setInspection(data);
        setCurrentSessionId(sessionId);
        if (data.transportMode) setTransportMode(data.transportMode);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '加载会话详情失败');
    }
  }, []);

  useEffect(() => {
    loadProfilesAndSessions();
  }, [loadProfilesAndSessions]);

  useEffect(() => {
    if (!initialSessionId) return;
    const handle = setTimeout(() => {
      void loadSession(initialSessionId);
    }, 0);
    return () => clearTimeout(handle);
  }, [initialSessionId, loadSession]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [inspection?.activeMessages.length, inspection?.fullTranscript.length]);

  const handleCreateSession = async (overrideProfileId?: string, overrideMode?: 'simulator' | 'live') => {
    setErrorBanner(null);
    setStatusMessage(null);
    try {
      const res = await fetch(API_BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create-session',
          profileId: overrideProfileId ?? selectedProfileId,
          transportMode: overrideMode ?? transportMode,
        }),
      });
      const data = await readCompressionApiJson(res);
      if (!res.ok || !data.success) throw new Error(extractCompressionApiError(data, res.status));
      const id = (data.session as SessionSummary).scope.conversationId;
      setCurrentSessionId(id);
      setInspection({
        ...(data.inspection as SessionInspection),
        transportMode: (data.transportMode as 'simulator' | 'live') ?? 'simulator',
      });
      setLastTraceSteps([]);
      setHistoryHits([]);
      await loadProfilesAndSessions();
      const createdProfile = data.profile as { id?: string } | undefined;
      setStatusMessage(`已创建会话 ${id}（${createdProfile?.id ?? selectedProfileId} / ${String(data.transportMode ?? 'simulator')}）`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '创建会话失败');
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    try {
      await fetch(`${API_BASE}?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
      if (currentSessionId === sessionId) {
        setCurrentSessionId(null);
        setInspection(null);
      }
      await loadProfilesAndSessions();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '删除失败');
    }
  };

  const sendSingleTurn = async (q: string) => {
    if (!currentSessionId) return;
    const res = await fetch(API_BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'send-turn',
        sessionId: currentSessionId,
        question: q,
        transportMode,
        simulateBillingFailover: simFailover,
        simulateServerCompaction: simServerCompaction,
        simulateCompactionFailure: simCompactionOutage,
      }),
    });
    const data = await readCompressionApiJson(res);
    if (!res.ok || !data.success) throw new Error(extractCompressionApiError(data, res.status));
    setInspection({
      ...(data.inspection as SessionInspection),
      transportMode: (data.transportMode as 'simulator' | 'live') ?? 'simulator',
    });
    const turnData = data.turn as {
      traceSteps?: TraceStep[];
      turnUsage?: { cacheHitRatio?: number; cachedInputTokens?: number; inputTokens?: number };
      compactionExecuted?: { strategy?: string };
      serverCompactionBridgeExecuted?: boolean;
    } | undefined;
    setLastTraceSteps(turnData?.traceSteps || []);
    setSimFailover(false);
    setSimServerCompaction(false);
    setSimCompactionOutage(false);

    const hitPct = Math.round((turnData?.turnUsage?.cacheHitRatio ?? 0) * 100);
    const compactNote = turnData?.compactionExecuted
      ? ` · 触发 ${turnData.compactionExecuted.strategy}`
      : turnData?.serverCompactionBridgeExecuted
      ? ' · 触发 Responses 服务端压缩明文桥接'
      : '';
    setStatusMessage(
      `本轮 KV 缓存命中 ${hitPct}%（${turnData?.turnUsage?.cachedInputTokens ?? 0}/${turnData?.turnUsage?.inputTokens ?? 0} tok）${compactNote}`
    );
  };

  const handleSendTurn = async (e?: React.FormEvent, customQuestion?: string) => {
    if (e) e.preventDefault();
    const q = (customQuestion ?? question).trim();
    if (!q || !currentSessionId || busy) return;

    setBusy(true);
    setErrorBanner(null);
    setStatusMessage(null);
    if (!customQuestion) setQuestion('');

    try {
      await sendSingleTurn(q);
      await loadProfilesAndSessions();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '发送失败');
    } finally {
      setBusy(false);
    }
  };

  const handleManualCompact = async (
    strategy: 'in_prefix_append' | 'rolling_chunk' | 'server_compaction_bridge' | 'fallback_tail_slice'
  ) => {
    if (!currentSessionId || busy) return;
    setBusy(true);
    setErrorBanner(null);
    try {
      const res = await fetch(API_BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'compact',
          sessionId: currentSessionId,
          strategy,
          transportMode,
          exportMemorySnapshot: true,
          simulateCompactionFailure: strategy === 'in_prefix_append' && simCompactionOutage,
        }),
      });
      const data = await readCompressionApiJson(res);
      if (!res.ok || !data.success) throw new Error(extractCompressionApiError(data, res.status));
      setInspection(data.inspection as SessionInspection);
      setRightTab('epochs');
      await loadProfilesAndSessions();
      const compactionData = data.compaction as {
        compacted?: boolean;
        reason?: string;
        epoch?: {
          strategy?: string;
          status?: string;
          summaryTokens?: number;
          compactionCachedTokens?: number;
          compactionPromptTokens?: number;
        };
      } | undefined;
      if (compactionData?.compacted && compactionData.epoch) {
        const ep = compactionData.epoch;
        setStatusMessage(
          `压缩完成：策略=${ep.strategy}，状态=${ep.status}，摘要 ${ep.summaryTokens} tok（缓存命中 ${ep.compactionCachedTokens ?? 0}/${ep.compactionPromptTokens ?? 0}）`
        );
      } else {
        setStatusMessage(compactionData?.reason || '当前活跃窗口无消息需要压缩');
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '压缩失败');
    } finally {
      setBusy(false);
    }
  };

  const handleIdleSweep = async () => {
    setBusy(true);
    setErrorBanner(null);
    try {
      // Advance virtual clock by 250s so a 300s TTL cache enters the pre-expiry hot window (50s left!).
      const res = await fetch(API_BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'idle-sweep',
          simulateAdvanceSeconds: 250,
          idleQuietWindowMs: 120_000,
          preExpiryLeadWindowMs: 90_000,
          minMessages: 2,
          minTokens: 20,
          alwaysExportAgentMemory: true,
        }),
      });
      const data = await readCompressionApiJson(res);
      if (!res.ok || !data.success) throw new Error(extractCompressionApiError(data, res.status));
      if (currentSessionId) await loadSession(currentSessionId);
      await loadProfilesAndSessions();
      setRightTab('memory');
      const sweepReport = data.report as {
        claimedCount?: number;
        compactedCount?: number;
        skippedCount?: number;
        conflictCount?: number;
      } | undefined;
      setStatusMessage(
        `空闲 TTL 扫描完成：认领 ${sweepReport?.claimedCount ?? 0} 个会话，热缓存压缩 ${sweepReport?.compactedCount ?? 0} 个，跳过 ${sweepReport?.skippedCount ?? 0} 个，CAS 冲突放弃 ${sweepReport?.conflictCount ?? 0} 个`
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '空闲扫描失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSearchHistory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentSessionId || !historyQuery.trim()) return;
    try {
      const res = await fetch(
        `${API_BASE}?action=search-history&sessionId=${encodeURIComponent(currentSessionId)}&query=${encodeURIComponent(historyQuery.trim())}&limit=8`
      );
      const data = await res.json();
      if (data.success) {
        setHistoryHits(data.result?.hits || []);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '历史搜索失败');
    }
  };

  const handleRunBenchmark = async () => {
    setBenchmarkLoading(true);
    setErrorBanner(null);
    setRightTab('benchmark');
    try {
      const res = await fetch(API_BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'benchmark',
          profileId: selectedProfileId,
          turns: 14,
        }),
      });
      const data = await readCompressionApiJson(res);
      if (!res.ok || !data.success) throw new Error(extractCompressionApiError(data, res.status));
      const report = data.report as { results?: BenchmarkRow[]; turnsSimulated?: number } | undefined;
      setBenchmarkRows(report?.results || []);
      setStatusMessage(`已完成 5 组策略 Prefix-Trie KV 缓存基准对比（${report?.turnsSimulated ?? 0} 轮）`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '基准测试失败');
    } finally {
      setBenchmarkLoading(false);
    }
  };

  const handleSeedLongConversation = async () => {
    if (!currentSessionId || busy) return;
    const sampleTurns = [
      '请记住重要约束：后续方案必须使用 PostgreSQL，禁止引入本地 JSON 落盘。关键文件是 src/lib/context-compression/compactor.ts，目标编号 PRJ-2026-088。',
      '请详细分析滑动窗口为什么会在第 0 个 token 错位时导致整条前缀 KV 缓存完全失效，并说明工具定义变动带来的隐形命中归零问题。',
      '请进一步拆解在 1M 模型欠费切换到 256k 兜底模型时，滚动压缩 [a,b,c,d] -> [ab,c,d] -> [abc,d] 如何结合原子 Turn 分组保护 tool_calls 与 tool_result 顺序。',
      '如果压缩过程遇到 503 重试失败，系统应如何执行降级截断并在事务中保留完整原始历史？顺便讨论空闲 KV 缓存快过期前做热压缩的价值。',
    ];
    setBusy(true);
    setErrorBanner(null);
    setStatusMessage('正在依次注入 4 轮测试对话...');
    try {
      for (const q of sampleTurns) {
        await sendSingleTurn(q);
      }
      await loadProfilesAndSessions();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '注入测试对话失败');
    } finally {
      setBusy(false);
    }
  };

  const displayedMessages =
    transcriptView === 'active'
      ? inspection?.activeMessages ?? []
      : inspection?.fullTranscript ?? [];

  const totalCacheRatio =
    inspection && inspection.session.totals.inputTokens > 0
      ? Math.round(
          (inspection.session.totals.cachedInputTokens / inspection.session.totals.inputTokens) * 100
        )
      : 0;

  const budgetPct = inspection
    ? Math.min(
        100,
        Math.round(
          (inspection.nextEstimate.estimatedNextPromptTokens
            / Math.max(1, inspection.nextEstimate.threshold.triggerThresholdTokens))
            * 100
        )
      )
    : 0;

  return (
    <div className="max-w-[1440px] mx-auto p-4 flex gap-4 h-[calc(100vh-64px)]">
      {/* Left Sidebar: Sessions & Lab Configuration */}
      <div className="w-72 flex-shrink-0 flex flex-col gap-3">
        <div className="bg-slate-800/60 rounded-2xl border border-slate-700/60 p-3 space-y-2.5">
          {readOnlyMode && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-amber-200">
              当前为生产只读观测模式（viewer 权限）：压缩实验室写入与模型压测操作需管理员或本地开发环境；请切换顶部「上下文洞察 / 单会话完整拆解」查看真实 <code className="font-mono">/api/ask</code> 上下文遥测。
            </div>
          )}
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-sm text-cyan-300">压缩会话配置</h2>
            <span className="text-[11px] px-2 py-0.5 rounded bg-slate-900 text-slate-300 border border-slate-700">
              {transportMode === 'simulator' ? 'Prefix-Trie 模拟' : '真实 LLM'}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              onClick={() => setTransportMode('simulator')}
              className={`py-1.5 rounded-lg text-xs font-medium transition-colors ${
                transportMode === 'simulator'
                  ? 'bg-cyan-600 text-white'
                  : 'bg-slate-900/70 text-slate-400 hover:text-white'
              }`}
            >
              Prefix-Trie 模拟器
            </button>
            <button
              onClick={() => setTransportMode('live')}
              className={`py-1.5 rounded-lg text-xs font-medium transition-colors ${
                transportMode === 'live'
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-900/70 text-slate-400 hover:text-white'
              }`}
            >
              真实模型调用
            </button>
          </div>

          <div>
            <label className="text-[11px] text-slate-400 block mb-1">模型上下文 Profile</label>
            <select
              value={selectedProfileId}
              onChange={e => setSelectedProfileId(e.target.value)}
              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-100"
            >
              {profiles.map(p => (
                <option key={p.id} value={p.id}>
                  {p.id} ({p.contextWindowTokens.toLocaleString()} tok · {p.dialect})
                </option>
              ))}
            </select>
          </div>

          <button
            onClick={() => handleCreateSession()}
            className="w-full py-2 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 rounded-xl text-xs font-semibold transition-all"
          >
            + 新建压缩实践会话
          </button>

          <button
            onClick={handleRunBenchmark}
            disabled={benchmarkLoading}
            className="w-full py-1.5 bg-indigo-600/80 hover:bg-indigo-500 rounded-xl text-xs font-medium transition-all disabled:opacity-50"
          >
            {benchmarkLoading ? '⏳ 正在跑 5 策略基准...' : '📊 运行四策略 + 工具坑 A/B 基准'}
          </button>
        </div>

        {/* Session List */}
        <div className="flex-1 bg-slate-800/50 rounded-2xl border border-slate-700/50 overflow-hidden flex flex-col">
          <div className="px-3 py-2 border-b border-slate-700/50 flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-300">会话列表 ({sessions.length})</span>
            <button
              onClick={handleIdleSweep}
              disabled={busy}
              className="text-[11px] px-2 py-0.5 rounded bg-amber-600/80 hover:bg-amber-500 text-white"
              title="模拟时间推进 250s 并触发空闲 KV 缓存过期前热压缩 + Agent Memory 导出"
            >
              ⏰ 空闲 TTL 扫描
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-2 space-y-2">
            {sessions.length === 0 ? (
              <div className="text-center py-8 text-slate-500 text-xs">
                暂无会话，点击上方新建
              </div>
            ) : (
              sessions.map(s => (
                <div
                  key={s.scope.conversationId}
                  onClick={() => loadSession(s.scope.conversationId)}
                  className={`p-2.5 rounded-xl cursor-pointer transition-all border ${
                    currentSessionId === s.scope.conversationId
                      ? 'bg-cyan-900/35 border-cyan-600/60'
                      : 'bg-slate-900/40 border-transparent hover:bg-slate-700/40'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-mono text-cyan-300 truncate">
                      {s.scope.conversationId}
                    </span>
                    <button
                      onClick={e => {
                        e.stopPropagation();
                        handleDeleteSession(s.scope.conversationId);
                      }}
                      className="text-red-400 hover:text-red-300 text-xs px-1"
                    >
                      ✕
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-[11px] text-slate-400">
                    <span>Epoch #{s.activeEpochSeq}</span>
                    <span>· {s.profileId}</span>
                    <span>· 压 {s.totals.compactionsCompleted}次</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Center Column: Chat, 5-Zone Inspector, Token Gauge & History Search */}
      <div className="flex-1 flex flex-col bg-slate-800/35 rounded-2xl border border-slate-700/50 overflow-hidden min-w-0">
        {(statusMessage || errorBanner) && (
          <div
            className={`px-4 py-2 text-xs flex items-center justify-between border-b ${
              errorBanner
                ? 'bg-red-950/70 border-red-700/50 text-red-200'
                : 'bg-emerald-950/50 border-emerald-700/40 text-emerald-200'
            }`}
          >
            <span>{errorBanner || statusMessage}</span>
            <button
              onClick={() => {
                setErrorBanner(null);
                setStatusMessage(null);
              }}
              className="opacity-70 hover:opacity-100"
            >
              ✕
            </button>
          </div>
        )}

        {currentSessionId && inspection ? (
          <>
            {/* Telemetry & Budget Header */}
            <div className="p-3 border-b border-slate-700/50 bg-slate-900/50 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-mono text-cyan-300 font-semibold">
                    Epoch #{inspection.session.activeEpochSeq}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-300">
                    {inspection.profile.modelName} ({inspection.profile.dialect})
                  </span>
                  <span className="px-2 py-0.5 rounded bg-emerald-950/60 border border-emerald-700/40 text-emerald-300">
                    累计 KV 命中 {totalCacheRatio}%
                  </span>
                  <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                    费用 ${(inspection.session.totals.costMicroUsd / 1_000_000).toFixed(6)}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                    EMA 校准 ×{inspection.session.emaTokenCalibration.toFixed(2)}
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  {onOpenDissector && currentSessionId && (
                    <button
                      onClick={() => onOpenDissector(currentSessionId)}
                      className="px-2.5 py-1 rounded-lg text-[11px] bg-indigo-600 hover:bg-indigo-500 text-white"
                      title="在单会话拆解视图查看当前会话的 9 维 Token、耗时环与请求演进"
                    >
                      🔬 拆解上下文
                    </button>
                  )}
                  <button
                    onClick={handleSeedLongConversation}
                    disabled={busy}
                    className="px-2.5 py-1 rounded-lg text-[11px] bg-slate-700 hover:bg-slate-600 text-slate-100 disabled:opacity-50"
                  >
                    ⚡ 注入 4 轮测试对话
                  </button>
                  <button
                    onClick={() => handleManualCompact('in_prefix_append')}
                    disabled={busy}
                    className="px-2.5 py-1 rounded-lg text-[11px] bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50"
                  >
                    🗜️ 前缀追加压缩
                  </button>
                  <button
                    onClick={() => handleManualCompact('rolling_chunk')}
                    disabled={busy}
                    className="px-2.5 py-1 rounded-lg text-[11px] bg-purple-600 hover:bg-purple-500 text-white disabled:opacity-50"
                    title="模拟大窗口向小兜底窗口切换时的分块滚动压缩"
                  >
                    🔁 滚动压缩
                  </button>
                  <button
                    onClick={() => handleManualCompact('fallback_tail_slice')}
                    disabled={busy}
                    className="px-2.5 py-1 rounded-lg text-[11px] bg-rose-700 hover:bg-rose-600 text-white disabled:opacity-50"
                  >
                    🛟 降级切片
                  </button>
                </div>
              </div>

              {/* Token Budget Progress Bar */}
              <div className="space-y-1">
                <div className="flex justify-between text-[11px] text-slate-400">
                  <span>
                    下轮预估 Prompt: <strong className="text-slate-100">{inspection.nextEstimate.estimatedNextPromptTokens}</strong>
                    {' '}/ 触发阈值 <strong className="text-amber-300">{inspection.nextEstimate.threshold.triggerThresholdTokens}</strong>
                    {' '}(窗口 {inspection.profile.contextWindowTokens.toLocaleString()}，摘要预留 {inspection.profile.summaryReserveTokens})
                  </span>
                  <span>
                    锚点复用: {inspection.nextEstimate.anchorReused ? `✅ ${inspection.nextEstimate.anchorPromptTokens} tok` : '冷启动'}
                    {' · '}Delta: +{inspection.nextEstimate.rawDeltaTokens}
                  </span>
                </div>
                <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all ${
                      budgetPct >= 90 ? 'bg-red-500' : budgetPct >= 70 ? 'bg-amber-500' : 'bg-cyan-500'
                    }`}
                    style={{ width: `${budgetPct}%` }}
                  />
                </div>
              </div>

              {/* 5-Zone & Active vs Full View Switcher */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex items-center gap-1.5 text-[11px]">
                  <button
                    onClick={() => setTranscriptView('active')}
                    className={`px-2.5 py-1 rounded-lg font-medium ${
                      transcriptView === 'active'
                        ? 'bg-cyan-600 text-white'
                        : 'bg-slate-800 text-slate-400 hover:text-white'
                    }`}
                  >
                    API 活跃窗口 Zone 3 ({inspection.activeMessages.length} 条)
                  </button>
                  <button
                    onClick={() => setTranscriptView('full')}
                    className={`px-2.5 py-1 rounded-lg font-medium ${
                      transcriptView === 'full'
                        ? 'bg-indigo-600 text-white'
                        : 'bg-slate-800 text-slate-400 hover:text-white'
                    }`}
                  >
                    数据库全量不可变历史 ({inspection.fullTranscript.length} 条)
                  </button>
                  <span className="text-slate-500 font-mono ml-1" title={inspection.session.prefixFingerprint ?? ''}>
                    Prefix SHA: {inspection.session.prefixFingerprint?.slice(0, 10) ?? 'init'}
                    {inspection.session.totals.prefixDriftCount > 0 && (
                      <span className="text-red-400 ml-1">
                        (漂移 {inspection.session.totals.prefixDriftCount})
                      </span>
                    )}
                  </span>
                </div>

                {/* History Recall Bar */}
                <form onSubmit={handleSearchHistory} className="flex items-center gap-1">
                  <input
                    type="text"
                    value={historyQuery}
                    onChange={e => setHistoryQuery(e.target.value)}
                    placeholder="检索全量原始历史 (DB)..."
                    className="px-2.5 py-1 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-100 w-44"
                  />
                  <button
                    type="submit"
                    className="px-2.5 py-1 bg-slate-700 hover:bg-slate-600 rounded-lg text-xs"
                  >
                    🔍
                  </button>
                </form>
              </div>
            </div>

            {/* History Search Hits Drawer */}
            {historyHits.length > 0 && (
              <div className="px-4 py-2 bg-indigo-950/50 border-b border-indigo-700/40 space-y-1.5">
                <div className="flex items-center justify-between text-xs text-indigo-300">
                  <span>🔍 数据库全量历史命中 ({historyHits.length} 条)</span>
                  <button onClick={() => setHistoryHits([])} className="text-xs opacity-70 hover:opacity-100">
                    关闭
                  </button>
                </div>
                <div className="max-h-32 overflow-y-auto space-y-1">
                  {historyHits.map(hit => (
                    <div key={hit.seq} className="text-xs bg-slate-900/70 rounded px-2.5 py-1.5 border border-indigo-800/40">
                      <span className="font-mono text-indigo-300 mr-2">
                        #{hit.seq} [Epoch {hit.epochSeq} · {hit.role}]
                      </span>
                      <span className="text-slate-200">{hit.snippet}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Messages Area */}
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {/* Zone 2 Pinned Summary Card */}
              {inspection.session.activeSummary && (
                <div className="p-3.5 rounded-xl bg-amber-950/35 border border-amber-700/50">
                  <div className="flex items-center justify-between text-xs text-amber-300 mb-1.5">
                    <span className="font-semibold">
                      📌 Zone 2 活跃 Epoch 摘要（Epoch #{inspection.session.activeEpochSeq} · non-citable）
                    </span>
                    <span className="font-mono text-[11px] text-amber-400/80">
                      活跃窗口起始 seq ≥ #{inspection.session.activeWindowStartSeq}
                    </span>
                  </div>
                  <pre className="whitespace-pre-wrap text-xs text-amber-100/90 font-sans leading-relaxed">
                    {inspection.session.activeSummary}
                  </pre>
                </div>
              )}

              {displayedMessages.length === 0 ? (
                <div className="text-center py-10 text-slate-500 text-xs">
                  {transcriptView === 'active' && inspection.fullTranscript.length > 0
                    ? '当前活跃工作窗口已清空并由 Zone 2 摘要接管；切换到「数据库全量不可变历史」可查看全部原始对话。'
                    : '输入问题或点击「注入 4 轮测试对话」开始实践上下文压缩。'}
                </div>
              ) : (
                displayedMessages.map(msg => {
                  const isUser = msg.role === 'user';
                  const isTool = msg.role === 'tool';
                  const archived = msg.seq < inspection.session.activeWindowStartSeq;
                  return (
                    <div
                      key={msg.seq}
                      className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
                    >
                      <div
                        className={`max-w-[85%] rounded-2xl px-4 py-2.5 border ${
                          isTool
                            ? 'bg-indigo-950/50 border-indigo-700/50 text-indigo-100'
                            : isUser
                            ? 'bg-blue-600/90 border-blue-500/40 text-white'
                            : 'bg-slate-800/80 border-slate-700 text-slate-100'
                        } ${archived ? 'opacity-65' : ''}`}
                      >
                        <div className="flex items-center gap-2 text-[11px] opacity-75 mb-1 font-mono">
                          <span>#{msg.seq}</span>
                          <span>Epoch {msg.epochSeq}</span>
                          <span>{isTool ? `tool:${msg.toolName}` : msg.role}</span>
                          <span>· ~{msg.estimatedTokens} tok</span>
                          {archived && (
                            <span className="px-1.5 py-0.2 rounded bg-slate-900 text-amber-300">
                              已压缩归档(DB留存)
                            </span>
                          )}
                          {msg.usage?.cachedInputTokens !== undefined && (
                            <span className="text-emerald-300">
                              KV {msg.usage.cachedInputTokens}/{msg.usage.inputTokens}
                            </span>
                          )}
                        </div>
                        <p className="whitespace-pre-wrap text-xs leading-relaxed">{msg.content}</p>
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={endRef} />
            </div>

            {/* Simulator Fault Injection Checkboxes + Composer */}
            <form onSubmit={handleSendTurn} className="p-3 border-t border-slate-700/50 bg-slate-900/60 space-y-2">
              {transportMode === 'simulator' && (
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-300">
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={simFailover}
                      onChange={e => setSimFailover(e.target.checked)}
                    />
                    <span>下轮注入 402 欠费 (触发 Failover 滚动压缩)</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={simServerCompaction}
                      onChange={e => setSimServerCompaction(e.target.checked)}
                    />
                    <span>注入 Responses 服务端黑盒压缩桥接</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={simCompactionOutage}
                      onChange={e => setSimCompactionOutage(e.target.checked)}
                    />
                    <span>注入压缩 503 故障 (演练重试→降级切片)</span>
                  </label>
                </div>
              )}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={question}
                  onChange={e => setQuestion(e.target.value)}
                  disabled={busy}
                  placeholder="输入对话（压完后可问「帮我查一下之前 PRJ-2026-088 的原话」触发历史搜索工具）..."
                  className="flex-1 px-3.5 py-2.5 bg-slate-950/70 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                />
                <button
                  type="submit"
                  disabled={busy || !question.trim()}
                  className="px-5 py-2.5 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 rounded-xl text-xs font-semibold disabled:opacity-50"
                >
                  {busy ? '处理中...' : '发送'}
                </button>
              </div>
            </form>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
            <div className="text-4xl mb-3">🗜️</div>
            <h3 className="text-lg font-semibold text-slate-200 mb-2">
              KV 缓存友好的上下文压缩实践台
            </h3>
            <p className="text-xs text-slate-400 max-w-md mb-5 leading-relaxed">
              完整实践 5-Zone 不可变前缀、尾部追加式压缩、Responses 服务端压缩桥接、1M→256k Failover 滚动压缩、角色顺序保护、空闲 TTL 预压缩与数据库历史搜索工具。
            </p>
            <div className="flex flex-wrap justify-center gap-2">
              <button
                onClick={() => handleCreateSession('lab-compact-4k', 'simulator')}
                className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 rounded-xl text-xs font-semibold"
              >
                + 启动 4K Prefix-Trie 实践会话
              </button>
              <button
                onClick={() => handleCreateSession('openai-responses-codex', 'simulator')}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 rounded-xl text-xs font-semibold"
              >
                + 启动 Responses 协议会话
              </button>
              <button
                onClick={handleRunBenchmark}
                className="px-4 py-2 bg-slate-700 hover:bg-slate-600 rounded-xl text-xs font-semibold"
              >
                📊 直接看四策略 A/B 基准
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Right Column: Trace / Epochs / Agent Memory / Benchmark */}
      <div className="w-96 flex-shrink-0 bg-slate-800/50 rounded-2xl border border-slate-700/50 overflow-hidden flex flex-col">
        <div className="p-2 border-b border-slate-700/50 grid grid-cols-4 gap-1 text-[11px]">
          {(
            [
              ['trace', '轨迹'],
              ['epochs', `Epochs (${inspection?.epochs.length ?? 0})`],
              ['memory', `Memory (${inspection?.memorySnapshots.length ?? 0})`],
              ['benchmark', 'A/B 基准'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setRightTab(id)}
              className={`py-1.5 rounded-lg font-medium transition-colors ${
                rightTab === id
                  ? 'bg-cyan-600 text-white'
                  : 'text-slate-400 hover:text-white hover:bg-slate-700/40'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-2.5 text-xs">
          {rightTab === 'trace' && (
            <>
              {lastTraceSteps.length === 0 ? (
                <div className="text-center py-8 text-slate-500">发送一轮对话后显示预检预算、压缩与 KV 缓存命中详情</div>
              ) : (
                lastTraceSteps.map((step, i) => (
                  <div
                    key={i}
                    className={`p-2.5 rounded-xl border ${
                      step.status === 'degraded'
                        ? 'bg-amber-950/40 border-amber-700/50'
                        : 'bg-slate-900/60 border-slate-700/60'
                    }`}
                  >
                    <div className="flex justify-between font-medium text-cyan-300 mb-1.5">
                      <span>{step.step}</span>
                      <span className="text-slate-400">{step.durationMs}ms</span>
                    </div>
                    <div className="space-y-1 font-mono text-[11px]">
                      {Object.entries(step.details).map(([k, v]) => (
                        <div key={k} className="flex justify-between gap-2">
                          <span className="text-slate-500">{k}</span>
                          <span className="text-slate-200 text-right break-all">
                            {typeof v === 'object' ? JSON.stringify(v) : String(v)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </>
          )}

          {rightTab === 'epochs' && (
            <>
              {!inspection || inspection.epochs.length === 0 ? (
                <div className="text-center py-8 text-slate-500">尚未发生 Epoch 压缩</div>
              ) : (
                [...inspection.epochs].reverse().map(ep => {
                  const hit =
                    ep.compactionPromptTokens && ep.compactionCachedTokens !== null
                      ? Math.round((ep.compactionCachedTokens / ep.compactionPromptTokens) * 100)
                      : null;
                  return (
                    <div
                      key={ep.epochSeq}
                      className={`p-3 rounded-xl border space-y-1.5 ${
                        ep.status === 'degraded_truncated'
                          ? 'bg-rose-950/35 border-rose-700/50'
                          : 'bg-slate-900/60 border-slate-700/60'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-amber-300">
                          Epoch #{ep.epochSeq} · {ep.strategy}
                        </span>
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                          {ep.status}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 space-y-0.5 font-mono">
                        <div>触发: {ep.triggerReason} · 模型: {ep.sourceModel}</div>
                        <div>范围: seq #{ep.startMessageSeq}..#{ep.endMessageSeq} · 尝试 {ep.attemptCount}次</div>
                        {hit !== null && (
                          <div className="text-emerald-300">
                            压缩轮 KV 命中: {hit}% ({ep.compactionCachedTokens}/{ep.compactionPromptTokens} tok)
                          </div>
                        )}
                      </div>
                      {ep.summaryText && (
                        <pre className="whitespace-pre-wrap text-[11px] text-slate-300 bg-black/30 p-2 rounded-lg max-h-40 overflow-y-auto font-sans">
                          {ep.summaryText}
                        </pre>
                      )}
                    </div>
                  );
                })
              )}
            </>
          )}

          {rightTab === 'memory' && (
            <>
              {!inspection || inspection.memorySnapshots.length === 0 ? (
                <div className="text-center py-8 text-slate-500">
                  暂无 Agent Memory 快照；点击左侧「空闲 TTL 扫描」或手动压缩即可沉淀结构化长期记忆。
                </div>
              ) : (
                [...inspection.memorySnapshots].reverse().map(mem => (
                  <div
                    key={mem.id}
                    className="p-3 rounded-xl bg-emerald-950/25 border border-emerald-700/40 space-y-1.5"
                  >
                    <div className="flex justify-between text-emerald-300 font-semibold">
                      <span>🧠 {mem.id}</span>
                      <span className="text-[11px] font-mono">Epoch #{mem.epochSeq}</span>
                    </div>
                    <div className="text-[11px] text-slate-400">来源: {mem.triggerReason}</div>
                    {mem.structured.goalsAndConstraints.length > 0 && (
                      <div>
                        <div className="text-[11px] text-cyan-300">目标与约束</div>
                        <ul className="list-disc pl-4 text-[11px] text-slate-200">
                          {mem.structured.goalsAndConstraints.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {mem.structured.identifiersAndRefs.length > 0 && (
                      <div>
                        <div className="text-[11px] text-amber-300">关键标识符</div>
                        <ul className="list-disc pl-4 text-[11px] text-slate-200">
                          {mem.structured.identifiersAndRefs.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {mem.structured.openTasks.length > 0 && (
                      <div>
                        <div className="text-[11px] text-indigo-300">未完成任务</div>
                        <ul className="list-disc pl-4 text-[11px] text-slate-200">
                          {mem.structured.openTasks.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                ))
              )}
            </>
          )}

          {rightTab === 'benchmark' && (
            <>
              {benchmarkRows.length === 0 ? (
                <div className="text-center py-8 text-slate-500">
                  点击左侧「运行四策略 + 工具坑 A/B 基准」查看真实 Prefix-Trie 命中率与成本对比
                </div>
              ) : (
                benchmarkRows.map(row => {
                  const pct = Math.round(row.overallCacheHitRatio * 100);
                  const compPct =
                    row.compactionTurnCacheHitRatio !== null
                      ? Math.round(row.compactionTurnCacheHitRatio * 100)
                      : null;
                  const isRecommended = row.strategy === 'in_prefix_append';
                  return (
                    <div
                      key={row.strategy}
                      className={`p-3 rounded-xl border space-y-1.5 ${
                        isRecommended
                          ? 'bg-emerald-950/35 border-emerald-500/60'
                          : 'bg-slate-900/60 border-slate-700/60'
                      }`}
                    >
                      <div className="font-semibold text-slate-100">{row.label}</div>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-2 bg-slate-800 rounded-full overflow-hidden">
                          <div
                            className={`h-full ${
                              pct >= 65 ? 'bg-emerald-500' : pct >= 25 ? 'bg-amber-500' : 'bg-rose-500'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <span className="font-mono text-xs font-semibold text-cyan-300 w-10 text-right">
                          {pct}%
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-1 text-[11px] font-mono text-slate-400">
                        <div>压缩轮命中: {compPct !== null ? `${compPct}%` : '-'}</div>
                        <div>总费用: ${(row.totalCostMicroUsd / 1_000_000).toFixed(5)}</div>
                        <div>平均延迟: {row.avgLatencyMs}ms</div>
                        <div>P95 延迟: {row.p95LatencyMs}ms</div>
                      </div>
                      <p className="text-[11px] text-slate-400 leading-relaxed">{row.notes}</p>
                    </div>
                  );
                })
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
