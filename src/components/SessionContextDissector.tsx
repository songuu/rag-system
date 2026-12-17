'use client';

import { ragAuthFetch as fetch } from '@/lib/security/auth-client';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface BreakdownSliceUI {
  key: string;
  label: string;
  color: string;
  value: number;
  percentage: number;
  metaText?: string;
}

interface ZoneInventoryItem {
  zone: 'zone0_tool' | 'zone1_system' | 'zone2_summary' | 'zone3_active';
  category: string;
  label: string;
  role: string;
  seq?: number;
  tokens: number;
  sharePct: number;
  preview: string;
  cached: boolean;
}

interface CategoryDetailItemUI {
  id: string;
  category: string;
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

interface TimelinePoint {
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
  tokenBreakdown: Record<string, number>;
  toolNamesCalled: string[];
  categoryDetails?: Record<string, CategoryDetailItemUI[]>;
}

interface ContextEventUI {
  id: string;
  epochSeq: number;
  kind: string;
  strategy?: string;
  beforeTokens: number;
  afterTokens: number;
  deltaTokens: number;
  cacheHitRatio?: number;
  detail: string;
  timestamp: number;
}

interface SessionDissectionData {
  sessionId: string;
  profile: {
    id: string;
    provider: string;
    modelName: string;
    dialect: string;
    contextWindowTokens: number;
    maxOutputTokens: number;
    summaryReserveTokens: number;
  };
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
  currentWindowSlices: BreakdownSliceUI[];
  currentWindowDetails?: Record<string, CategoryDetailItemUI[]>;
  sessionCategoryDetails?: Record<string, CategoryDetailItemUI[]>;
  tokenRingSlices: BreakdownSliceUI[];
  latencyRingSlices: BreakdownSliceUI[];
  zoneInventory: ZoneInventoryItem[];
  stepTimeline: TimelinePoint[];
  turnTimeline: TimelinePoint[];
  events: ContextEventUI[];
}

export interface SessionListItem {
  scope: { conversationId: string };
  profileId: string;
  modelName: string;
  activeEpochSeq: number;
  source?: 'ask_live' | 'compression_lab';
  askMeta?: {
    route: string;
    requestCount: number;
    prefixDriftCount: number;
    publicationViewDigest?: string;
  };
  totals: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    compactionsCompleted: number;
    prefixDriftCount?: number;
  };
}

const API_BASE = '/rag-api/context-management/compression';

export async function readCompressionApiJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {
    // Non-JSON responses (e.g. gateway 403/502 HTML) fall back to HTTP status messaging.
  }
  return {};
}

export function extractCompressionApiError(data: Record<string, unknown>, status: number): string {
  const rawError = data.error;
  if (typeof rawError === 'string' && rawError.trim()) return rawError;
  if (rawError && typeof rawError === 'object') {
    const code = (rawError as { code?: unknown }).code;
    const message = (rawError as { message?: unknown }).message;
    if (code === 'RAG_CAPABILITY_FORBIDDEN' || status === 403) {
      return '当前为只读观测权限（viewer），写入/模拟操作仅限管理员或本地开发环境。';
    }
    if (code === 'RAG_AUTH_REQUIRED' || code === 'RAG_AUTH_INVALID' || status === 401) {
      return '需要登录后才能访问上下文观测数据。';
    }
    if (typeof message === 'string' && message.trim()) return message;
  }
  if (status === 403) {
    return '当前为生产只读观测模式，写入/模拟操作仅限管理员或本地开发环境。';
  }
  if (status === 401) {
    return '需要登录后才能访问上下文观测数据。';
  }
  return `HTTP ${status}`;
}

const TOKEN_COLORS: Record<string, { label: string; color: string }> = {
  system_prompt: { label: '系统提示词', color: '#6366f1' },
  tool_definitions: { label: '工具定义', color: '#f59e0b' },
  epoch_summary: { label: '压缩摘要', color: '#fb923c' },
  injected_context: { label: '注入内容', color: '#a855f7' },
  user_messages: { label: '用户消息', color: '#22c55e' },
  tool_calls_and_results: { label: '工具调用', color: '#06b6d4' },
  model_thinking: { label: '模型思考', color: '#8b5cf6' },
  model_reply: { label: '模型回复', color: '#ec4899' },
  unattributed: { label: '未归属', color: '#64748b' },
};

const CATEGORY_EMPTY_HINTS: Record<string, string> = {
  system_prompt: '当前作用域下没有系统提示词记录。',
  tool_definitions: '当前请求未向模型注入工具 Schema（Zone 0）。开启 Agentic / 历史搜索工具后，此处会展示完整的冻结 JSON Schema 与 SHA-256 哈希。',
  epoch_summary: '当前会话尚处于初始周期（Epoch #1），尚未触发上下文压缩，Zone 2 摘要记忆为空。触发压缩后此处会展示 <conversation_memory> 结构化摘要。',
  injected_context: '当前请求未注入 RAG 检索文档片段（例如本地直出闲聊或无命中检索）。命中知识库检索后，此处会逐条拆解每个证据片段及各自 Token 占比。',
  user_messages: '当前作用域下暂无用户提问消息。',
  tool_calls_and_results: '当前请求未产生工具调用（tool_calls）或工具返回消息（role="tool"）。',
  model_thinking: '当前模型未上报 reasoning_tokens（推理思考 Token）。使用 DeepSeek-R1、o3 / o4 等推理模型时，此处会展示思考消耗及推理内容。',
  model_reply: '当前作用域下暂无模型回复内容记录。',
  unattributed: '本地脚本感知估算与厂商权威 prompt_tokens 完全一致，无额外协议 Framing / Tokenizer 残差。',
};

function computeLineDiff(prevText: string, currText: string): Array<{ type: 'same' | 'removed' | 'added'; text: string }> {
  const prevLines = prevText.split(/\r?\n/);
  const currLines = currText.split(/\r?\n/);
  const prevSet = new Set(prevLines);
  const currSet = new Set(currLines);
  const rows: Array<{ type: 'same' | 'removed' | 'added'; text: string }> = [];
  for (const line of prevLines) {
    if (!currSet.has(line) && line.trim()) {
      rows.push({ type: 'removed', text: line });
    }
  }
  for (const line of currLines) {
    if (!prevSet.has(line) && line.trim()) {
      rows.push({ type: 'added', text: line });
    }
  }
  return rows;
}

const STACK_ORDER = [
  'tool_definitions',
  'system_prompt',
  'epoch_summary',
  'injected_context',
  'user_messages',
  'tool_calls_and_results',
  'model_thinking',
  'model_reply',
  'unattributed',
] as const;

export function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatDurationCompact(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${s}s`;
}

export function formatCost(microUsd: number, currency: 'CNY' | 'USD'): string {
  const usd = microUsd / 1_000_000;
  if (currency === 'CNY') {
    const cny = usd * 7.2;
    return `¥${cny < 0.01 ? cny.toFixed(4) : cny.toFixed(3)}`;
  }
  return `$${usd < 0.01 ? usd.toFixed(5) : usd.toFixed(4)}`;
}

export function TelemetryDonutChart({
  slices,
  centerValue,
  centerSubtitle,
  activeKey,
  onHover,
}: {
  slices: BreakdownSliceUI[];
  centerValue: string;
  centerSubtitle: string;
  activeKey: string | null;
  onHover: (key: string | null) => void;
}) {
  const size = 148;
  const stroke = 17;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const total = slices.reduce((s, item) => s + item.value, 0);

  let cumulative = 0;
  const segments =
    total > 0
      ? slices
          .filter(s => s.value > 0)
          .map(s => {
            const frac = s.value / total;
            const dash = Math.max(2, frac * circumference - 1.5);
            const offset = -cumulative * circumference;
            cumulative += frac;
            return { ...s, dash, offset };
          })
      : [];

  return (
    <div className="relative flex-shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="#23242b"
          strokeWidth={stroke}
        />
        {segments.map(seg => {
          const dimmed = activeKey !== null && activeKey !== seg.key;
          return (
            <circle
              key={seg.key}
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              stroke={seg.color}
              strokeWidth={activeKey === seg.key ? stroke + 3 : stroke}
              strokeDasharray={`${seg.dash} ${circumference}`}
              strokeDashoffset={seg.offset}
              strokeLinecap="butt"
              style={{
                opacity: dimmed ? 0.3 : 1,
                transition: 'opacity 150ms ease, stroke-width 150ms ease',
                cursor: 'pointer',
              }}
              onMouseEnter={() => onHover(seg.key)}
              onMouseLeave={() => onHover(null)}
            />
          );
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none text-center px-3">
        <span className="text-lg font-bold tracking-tight text-zinc-100 tabular-nums">
          {centerValue}
        </span>
        <span className="text-[11px] text-zinc-400 leading-tight mt-0.5">{centerSubtitle}</span>
      </div>
    </div>
  );
}

export function SessionContextDissector({
  sessionId,
  sessions,
  currency,
  onSelectSession,
  onOpenLab,
  onBackToInsights,
}: {
  sessionId: string | null;
  sessions: SessionListItem[];
  currency: 'CNY' | 'USD';
  onSelectSession: (id: string) => void;
  onOpenLab: (id: string) => void;
  onBackToInsights?: () => void;
}) {
  const [data, setData] = useState<SessionDissectionData | null>(null);
  const [sessionSource, setSessionSource] = useState<'ask_live' | 'compression_lab'>('compression_lab');
  const [readOnlyMode, setReadOnlyMode] = useState(false);
  const [askMeta, setAskMeta] = useState<{
    route: string;
    requestCount: number;
    prefixDriftCount: number;
    publicationViewDigest?: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notFoundSession, setNotFoundSession] = useState<string | null>(null);
  const [granularity, setGranularity] = useState<'step' | 'turn'>('step');
  const [pinnedPointId, setPinnedPointId] = useState<string | null>(null);
  const [hoverTokenKey, setHoverTokenKey] = useState<string | null>(null);
  const [hoverLatencyKey, setHoverLatencyKey] = useState<string | null>(null);
  const [zoneFilter, setZoneFilter] = useState<'all' | 'zone0_tool' | 'zone1_system' | 'zone2_summary' | 'zone3_active'>('all');
  const [drillCategory, setDrillCategory] = useState<string | null>(null);
  const [drillScope, setDrillScope] = useState<'window' | 'pinned' | 'session'>('window');
  const [drillSearch, setDrillSearch] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const drillPanelRef = useRef<HTMLDivElement>(null);

  const openCategoryDrilldown = useCallback(
    (category: string, scope: 'window' | 'pinned' | 'session', shouldScroll = false) => {
      setDrillCategory(prev => (prev === category && drillScope === scope && !shouldScroll ? null : category));
      setDrillScope(scope);
      setDrillSearch('');
      if (shouldScroll) {
        setTimeout(() => {
          drillPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 40);
      }
    },
    [drillScope]
  );

  useEffect(() => {
    if (!drillCategory) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrillCategory(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drillCategory]);

  const activeSessionId = sessionId ?? sessions[0]?.scope.conversationId ?? null;

  const fetchDissection = useCallback((sid: string) => {
    setLoading(true);
    setError(null);
    setNotFoundSession(null);
    return fetch(`${API_BASE}?action=session-dissection&sessionId=${encodeURIComponent(sid)}`)
      .then(async res => {
        const json = await readCompressionApiJson(res);
        if (typeof json.readOnlyMode === 'boolean') setReadOnlyMode(json.readOnlyMode);
        if (res.status === 404 || json.code === 'SESSION_NOT_FOUND') {
          setData(null);
          setNotFoundSession(sid);
          return;
        }
        if (!res.ok || !json.success) {
          throw new Error(extractCompressionApiError(json, res.status));
        }
        setData(json.dissection as SessionDissectionData);
        setSessionSource(json.source === 'ask_live' ? 'ask_live' : 'compression_lab');
        setAskMeta((json.askMeta as typeof askMeta) ?? null);
        setPinnedPointId(null);
        setDrillCategory(null);
      })
      .catch(err => {
        setError(err instanceof Error ? err.message : '加载单会话上下文拆解失败');
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!activeSessionId) return;
    const handle = window.setTimeout(() => {
      void fetchDissection(activeSessionId);
    }, 0);
    return () => window.clearTimeout(handle);
  }, [activeSessionId, fetchDissection]);

  if (!activeSessionId) {
    return (
      <div className="max-w-[1440px] mx-auto p-6">
        <div className="rounded-xl bg-[#16171b] border border-zinc-800 p-12 text-center">
          <div className="text-3xl mb-2">🔬</div>
          <h3 className="text-base font-semibold text-zinc-100 mb-1">暂无可拆解的会话</h3>
          <p className="text-xs text-zinc-400">
            请先在「上下文洞察」点击一键生成演示数据，或在「压缩交互台」创建并运行会话。
          </p>
        </div>
      </div>
    );
  }

  const timeline = data ? (granularity === 'step' ? data.stepTimeline : data.turnTimeline) : [];
  const maxBarTokens = Math.max(
    1,
    data?.windowLimitTokens ?? 1,
    ...timeline.map(t => t.totalTokens)
  );
  const pinnedPoint = timeline.find(t => t.id === pinnedPointId) ?? timeline[timeline.length - 1] ?? null;

  const triggerPct = data
    ? Math.min(100, (data.triggerThresholdTokens / Math.max(1, data.windowLimitTokens)) * 100)
    : 80;
  const reservePct = data
    ? Math.min(40, (data.summaryReserveTokens / Math.max(1, data.windowLimitTokens)) * 100)
    : 12;

  const filteredZoneItems = (data?.zoneInventory ?? []).filter(
    item => zoneFilter === 'all' || item.zone === zoneFilter
  );

  const rawDrillItems: CategoryDetailItemUI[] = (() => {
    if (!data || !drillCategory) return [];
    if (drillScope === 'pinned' && pinnedPoint?.categoryDetails) {
      return pinnedPoint.categoryDetails[drillCategory] ?? [];
    }
    if (drillScope === 'session') {
      return data.sessionCategoryDetails?.[drillCategory] ?? data.currentWindowDetails?.[drillCategory] ?? [];
    }
    return data.currentWindowDetails?.[drillCategory] ?? [];
  })();

  const drillItems = drillSearch.trim()
    ? rawDrillItems.filter(item => {
        const q = drillSearch.trim().toLowerCase();
        return (
          item.title.toLowerCase().includes(q)
          || (item.subtitle ?? '').toLowerCase().includes(q)
          || item.content.toLowerCase().includes(q)
        );
      })
    : rawDrillItems;

  const activeDrillTokens = (() => {
    if (!data || !drillCategory) return 0;
    if (drillScope === 'pinned' && pinnedPoint) return pinnedPoint.tokenBreakdown[drillCategory] ?? 0;
    if (drillScope === 'session') {
      return data.tokenRingSlices.find(s => s.key === drillCategory)?.value ?? 0;
    }
    return data.currentWindowSlices.find(s => s.key === drillCategory)?.value ?? 0;
  })();

  const activeDrillPct = (() => {
    if (!data || !drillCategory) return 0;
    if (drillScope === 'pinned' && pinnedPoint) {
      return pinnedPoint.totalTokens > 0
        ? Number((((pinnedPoint.tokenBreakdown[drillCategory] ?? 0) / pinnedPoint.totalTokens) * 100).toFixed(1))
        : 0;
    }
    if (drillScope === 'session') {
      return data.tokenRingSlices.find(s => s.key === drillCategory)?.percentage ?? 0;
    }
    return data.currentWindowSlices.find(s => s.key === drillCategory)?.percentage ?? 0;
  })();

  const handleCopyContent = (itemId: string, text: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedId(itemId);
      setTimeout(() => {
        setCopiedId(curr => (curr === itemId ? null : curr));
      }, 1500);
    }).catch(() => {});
  };

  return (
    <div className="max-w-[1440px] mx-auto px-5 py-4 space-y-4 text-zinc-100">
      {/* Session Selector Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-[#16171b] border border-zinc-800/90 rounded-xl px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs text-zinc-400 font-medium">拆解会话</span>
          <select
            value={activeSessionId}
            onChange={e => onSelectSession(e.target.value)}
            className="px-3 py-1.5 rounded-lg bg-[#0e0f12] border border-zinc-700 text-xs font-mono text-zinc-100"
          >
            {!sessions.some(s => s.scope.conversationId === activeSessionId) && (
              <option value={activeSessionId}>
                {activeSessionId.startsWith('ask-live-') ? '[LIVE /api/ask] ' : ''}
                {activeSessionId}
              </option>
            )}
            {sessions.map(s => (
              <option key={s.scope.conversationId} value={s.scope.conversationId}>
                {s.source === 'ask_live' ? '[LIVE /api/ask] ' : ''}
                {s.scope.conversationId} ({s.profileId} · Epoch #{s.activeEpochSeq})
              </option>
            ))}
          </select>
          {data && (
            <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
              {sessionSource === 'ask_live' && (
                <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-semibold">
                  LIVE /api/ask · {askMeta?.route ?? 'ask'}
                </span>
              )}
              <span className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-200">
                {data.profile.modelName} ({data.profile.dialect})
              </span>
              <span className="px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                Epoch #{data.activeEpochSeq}
              </span>
              <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                缓存命中 {(data.cumulativeCacheHitRatio * 100).toFixed(2)}%
              </span>
              <span className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-300">
                费用 {formatCost(data.totalCostMicroUsd, currency)}
              </span>
              {sessionSource === 'ask_live' && (askMeta?.prefixDriftCount ?? 0) > 0 && (
                <span className="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40">
                  ⚠ 前缀漂移 ×{askMeta?.prefixDriftCount}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => fetchDissection(activeSessionId)}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200"
          >
            {loading ? '刷新中...' : '↻ 刷新拆解'}
          </button>
          {sessionSource === 'ask_live' || readOnlyMode ? (
            <span className="px-3 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300">
              {readOnlyMode
                ? '🔒 生产只读观测 · 仅采集结构与 Token 计数（原文已脱敏）'
                : '👁 阶段 1 只读观测 · 不改写 /api/ask 生成'}
            </span>
          ) : (
            <button
              onClick={() => onOpenLab(activeSessionId)}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
            >
              进入交互台继续对话 →
            </button>
          )}
        </div>
      </div>

      {notFoundSession && (
        <div className="rounded-xl bg-[#16171b] border border-amber-500/30 p-6 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-zinc-100">
                当前对话 <span className="font-mono text-amber-300">{notFoundSession}</span> 暂无模型上下文观测记录
              </h3>
              <p className="text-xs text-zinc-400 mt-1">
                日常问候（如“你好”）走本地直出路由不会调用模型；在主页发送一条知识库提问触发 <code className="font-mono text-zinc-200">/api/ask</code> 检索与生成后，即可在此实时拆解该对话的 9 类 Token 占比、KV 缓存命中与前缀漂移。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Link
                href="/"
                className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white"
              >
                ← 返回主页发起提问
              </Link>
              {onBackToInsights && (
                <button
                  onClick={onBackToInsights}
                  className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200"
                >
                  📊 查看全部上下文洞察
                </button>
              )}
            </div>
          </div>
          {sessions.length > 0 && (
            <div className="pt-2 border-t border-zinc-800/80 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              <span>或直接切换查看已有会话：</span>
              {sessions.slice(0, 4).map(s => (
                <button
                  key={s.scope.conversationId}
                  onClick={() => onSelectSession(s.scope.conversationId)}
                  className="px-2.5 py-1 rounded-md bg-[#0e0f12] border border-zinc-700 hover:border-blue-500/60 font-mono text-[11px] text-zinc-200"
                >
                  {s.source === 'ask_live' ? 'LIVE ' : ''}
                  {s.scope.conversationId}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="rounded-xl bg-rose-950/50 border border-rose-700/60 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {data && (
        <>
          {/* 1. Provider-Anchored Model Window Composition Bar (dsh-context signature!) */}
          <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                  <span>当前模型可见上下文窗口完整拆解（5-Zone 前缀构成）</span>
                  <span className="text-[11px] font-normal text-cyan-400/90">
                    点击下方任意分类可下钻查看详情
                  </span>
                </h3>
                <p className="text-xs text-zinc-400 mt-0.5">
                  精确锚定模型窗口上限 {data.windowLimitTokens.toLocaleString()} tok · 当前占用{' '}
                  <span className="text-zinc-100 font-mono font-semibold">
                    {data.currentWindowTokens.toLocaleString()} tok ({data.currentOccupancyPct}%)
                  </span>
                  {' · '}触发压缩阈值 <span className="text-amber-400 font-mono">{data.triggerThresholdTokens.toLocaleString()}</span>
                  {' · '}摘要预留区 <span className="text-rose-400 font-mono">{data.summaryReserveTokens.toLocaleString()}</span>
                </p>
              </div>
              <div className="text-xs font-mono text-zinc-400">
                空闲安全余量：
                <span className="text-emerald-400 font-semibold ml-1">
                  {Math.max(0, data.triggerThresholdTokens - data.currentWindowTokens).toLocaleString()} tok
                </span>
              </div>
            </div>

            {/* Multi-color stacked occupancy bar with trigger & reserve markers */}
            <div className="relative h-8 rounded-lg bg-[#0d0e11] border border-zinc-800 overflow-hidden flex">
              {data.currentWindowSlices
                .filter(s => s.value > 0)
                .map(slice => {
                  const widthPct = (slice.value / Math.max(1, data.windowLimitTokens)) * 100;
                  return (
                    <div
                      key={slice.key}
                      title={`${slice.label}: ${slice.value} tok (${slice.percentage}%) — 点击下钻查看详情`}
                      style={{
                        width: `${Math.max(0.8, widthPct)}%`,
                        backgroundColor: slice.color,
                        opacity:
                          (drillCategory && drillCategory !== slice.key)
                          || (hoverTokenKey && hoverTokenKey !== slice.key)
                            ? 0.35
                            : 0.95,
                      }}
                      onClick={() => openCategoryDrilldown(slice.key, 'window')}
                      onMouseEnter={() => setHoverTokenKey(slice.key)}
                      onMouseLeave={() => setHoverTokenKey(null)}
                      className="h-full border-r border-black/30 transition-opacity cursor-pointer"
                    />
                  );
                })}

              {/* Summary Reserve hatched zone on far right */}
              <div
                style={{
                  width: `${reservePct}%`,
                  backgroundImage:
                    'repeating-linear-gradient(45deg, rgba(244,63,94,0.18), rgba(244,63,94,0.18) 6px, transparent 6px, transparent 12px)',
                }}
                title={`摘要生成预留区 (${data.summaryReserveTokens} tok)`}
                className="absolute right-0 top-0 bottom-0 border-l border-rose-500/50 pointer-events-none"
              />

              {/* Trigger Threshold vertical dashed marker */}
              <div
                style={{ left: `${triggerPct}%` }}
                title={`自动触发压缩阈值 (${data.triggerThresholdTokens} tok)`}
                className="absolute top-0 bottom-0 w-0.5 bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.8)] pointer-events-none"
              />
            </div>

            {/* Interactive 9-category drill-down cards */}
            <div className="grid grid-cols-3 md:grid-cols-5 lg:grid-cols-9 gap-2">
              {data.currentWindowSlices.map(s => {
                const isSelected = drillCategory === s.key;
                const detailCount = data.currentWindowDetails?.[s.key]?.length ?? 0;
                return (
                  <button
                    key={s.key}
                    type="button"
                    aria-expanded={isSelected}
                    onClick={() => openCategoryDrilldown(s.key, 'window')}
                    onMouseEnter={() => setHoverTokenKey(s.key)}
                    onMouseLeave={() => setHoverTokenKey(null)}
                    style={isSelected ? { borderColor: s.color, boxShadow: `0 0 0 1px ${s.color}` } : undefined}
                    className={`group text-left rounded-lg px-2.5 py-1.5 border transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-zinc-800/95'
                        : hoverTokenKey === s.key
                          ? 'bg-zinc-800/80 border-zinc-600'
                          : 'bg-[#0e0f12] border-zinc-800/80 hover:border-zinc-600'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1 text-[11px] text-zinc-300">
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="w-2 h-2 rounded-sm flex-shrink-0"
                          style={{ backgroundColor: s.color }}
                        />
                        <span className="truncate">{s.label}</span>
                      </span>
                      <span
                        className={`text-[9px] font-mono shrink-0 transition-opacity ${
                          isSelected
                            ? 'text-cyan-300 opacity-100'
                            : 'text-zinc-500 opacity-0 group-hover:opacity-100'
                        }`}
                      >
                        {isSelected ? '▲' : detailCount > 0 ? `${detailCount}项` : '详情'}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-baseline justify-between font-mono text-[11px] tabular-nums">
                      <span className="text-zinc-100 font-semibold">{formatTokensCompact(s.value)}</span>
                      <span className="text-zinc-500">{s.percentage}%</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Expandable 9-Category Drill-Down Detail Inspector */}
            {drillCategory && (
              <div
                ref={drillPanelRef}
                className="mt-3 rounded-xl bg-[#0e0f12] border border-zinc-700/90 overflow-hidden shadow-lg"
              >
                <div className="px-4 py-3 bg-[#13141a] border-b border-zinc-800 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span
                      className="w-2.5 h-2.5 rounded-sm flex-shrink-0"
                      style={{ backgroundColor: TOKEN_COLORS[drillCategory]?.color ?? '#64748b' }}
                    />
                    <h4 className="text-sm font-semibold text-zinc-100">
                      {TOKEN_COLORS[drillCategory]?.label ?? drillCategory} · 下钻详情
                    </h4>
                    <span className="px-2 py-0.5 rounded bg-zinc-800 font-mono text-xs text-zinc-100 font-semibold tabular-nums">
                      {activeDrillTokens.toLocaleString()} tok ({activeDrillPct}%)
                    </span>
                    <span className="text-[11px] font-mono text-zinc-400">
                      共 {drillItems.length} 个上下文块
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center bg-[#0b0c0f] border border-zinc-800 rounded-lg p-0.5 text-[11px]">
                      {(
                        [
                          ['window', '当前窗口'],
                          ...(pinnedPoint?.categoryDetails ? [['pinned', `锁定 ${pinnedPoint.label}`] as const] : []),
                          ['session', '全会话累计'],
                        ] as const
                      ).map(([scopeKey, label]) => (
                        <button
                          key={scopeKey}
                          type="button"
                          onClick={() => setDrillScope(scopeKey)}
                          className={`px-2.5 py-1 rounded-md transition-colors ${
                            drillScope === scopeKey
                              ? 'bg-zinc-100 text-zinc-950 font-semibold'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    {rawDrillItems.length > 1 && (
                      <input
                        type="text"
                        value={drillSearch}
                        onChange={e => setDrillSearch(e.target.value)}
                        placeholder="关键词筛选..."
                        className="px-2.5 py-1 rounded-lg bg-[#0b0c0f] border border-zinc-700 text-xs text-zinc-200 placeholder:text-zinc-500 w-36 focus:outline-none focus:border-cyan-500"
                      />
                    )}

                    <button
                      type="button"
                      onClick={() => setDrillCategory(null)}
                      className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-300"
                    >
                      ✕ 收起
                    </button>
                  </div>
                </div>

                <div className="p-4 max-h-[440px] overflow-y-auto space-y-3">
                  {drillItems.length === 0 ? (
                    <div className="rounded-lg bg-[#14151a] border border-zinc-800/80 p-5 text-xs text-zinc-400 space-y-1.5">
                      <div className="font-semibold text-zinc-200">
                        {drillSearch.trim()
                          ? `未找到包含「${drillSearch.trim()}」的明细`
                          : `当前「${TOKEN_COLORS[drillCategory]?.label ?? drillCategory}」为 0 tok`}
                      </div>
                      <p className="leading-relaxed">
                        {drillSearch.trim()
                          ? '请清空关键词筛选框查看全部内容块。'
                          : CATEGORY_EMPTY_HINTS[drillCategory] ?? '当前作用域下暂无该分类上下文内容。'}
                      </p>
                    </div>
                  ) : (
                    drillItems.map(item => {
                      const driftDiff = item.diffPreviousContent
                        ? computeLineDiff(item.diffPreviousContent, item.content)
                        : [];
                      return (
                        <div
                          key={item.id}
                          className="rounded-lg bg-[#14151a] border border-zinc-800/90 overflow-hidden"
                        >
                          <div className="px-3.5 py-2.5 bg-[#181920] border-b border-zinc-800/80 flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="font-semibold text-zinc-100 font-mono">{item.title}</span>
                                <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-[10px] font-mono text-zinc-400">
                                  {item.role}
                                </span>
                                {item.cached !== undefined && (
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                                      item.cached
                                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                        : 'bg-zinc-800 text-zinc-400'
                                    }`}
                                  >
                                    {item.cached ? '⚡ 前缀命中' : '🆕 未命中/待缓存'}
                                  </span>
                                )}
                                {(item.badges ?? []).map((b, bi) => (
                                  <span
                                    key={bi}
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                                      b.includes('漂移')
                                        ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                        : 'bg-zinc-800/90 text-zinc-300'
                                    }`}
                                  >
                                    {b}
                                  </span>
                                ))}
                              </div>
                              {item.subtitle && (
                                <p className="text-[11px] text-zinc-400 mt-0.5">{item.subtitle}</p>
                              )}
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              <span className="font-mono text-xs text-zinc-100 font-semibold tabular-nums">
                                {item.tokens.toLocaleString()} tok{' '}
                                <span className="text-zinc-500 font-normal">({item.sharePct}%)</span>
                              </span>
                              <button
                                type="button"
                                onClick={() => handleCopyContent(item.id, item.content)}
                                className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-300"
                              >
                                {copiedId === item.id ? '✓ 已复制' : '复制'}
                              </button>
                            </div>
                          </div>

                          {driftDiff.length > 0 && (
                            <div className="px-3.5 py-2.5 bg-rose-950/25 border-b border-rose-800/40 space-y-1">
                              <div className="text-[11px] font-semibold text-rose-300">
                                ⚠ Zone 1 系统提示词前缀漂移对比（上一轮 → 本轮变化行，导致 KV 缓存失效）
                              </div>
                              <div className="font-mono text-[11px] space-y-0.5 max-h-36 overflow-y-auto">
                                {driftDiff.map((row, ri) => (
                                  <div
                                    key={ri}
                                    className={`px-2 py-0.5 rounded whitespace-pre-wrap break-all ${
                                      row.type === 'removed'
                                        ? 'bg-rose-500/15 text-rose-200'
                                        : 'bg-emerald-500/15 text-emerald-200'
                                    }`}
                                  >
                                    {row.type === 'removed' ? '- ' : '+ '}
                                    {row.text}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          <pre className="p-3.5 text-xs text-zinc-200 font-mono whitespace-pre-wrap break-words leading-relaxed max-h-64 overflow-y-auto bg-[#0c0d10]">
                            {item.content}
                          </pre>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 2. Request Evolution Timeline (dsh-context stacked bar history + ✂ compaction markers!) */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="lg:col-span-2 rounded-xl bg-[#16171b] border border-zinc-800/90 p-4 flex flex-col">
              <div className="flex items-center justify-between mb-3">
                <div>
                  <h3 className="text-sm font-semibold text-zinc-100">
                    上下文请求演进时间线（点击柱体可锁定单步解剖）
                  </h3>
                  <p className="text-xs text-zinc-400">
                    ✂ 标注压缩触发点，直观观察压缩后上下文断崖回落与后续逐轮只追加增长
                  </p>
                </div>
                <div className="flex items-center bg-[#0d0e11] rounded-lg p-0.5 border border-zinc-800 text-xs">
                  <button
                    onClick={() => setGranularity('step')}
                    className={`px-2.5 py-1 rounded-md ${
                      granularity === 'step' ? 'bg-zinc-700 text-white' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    按步骤 Step ({data.stepTimeline.length})
                  </button>
                  <button
                    onClick={() => setGranularity('turn')}
                    className={`px-2.5 py-1 rounded-md ${
                      granularity === 'turn' ? 'bg-zinc-700 text-white' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    按轮次 Turn ({data.turnTimeline.length})
                  </button>
                </div>
              </div>

              {timeline.length === 0 ? (
                <div className="flex-1 flex items-center justify-center py-12 text-xs text-zinc-500">
                  该会话尚未产生模型请求记录
                </div>
              ) : (
                <div className="flex-1 flex items-end gap-2 pt-7 pb-2 px-2 overflow-x-auto min-h-[210px] border-t border-zinc-800/60">
                  {timeline.map(pt => {
                    const heightPct = Math.max(8, (pt.totalTokens / maxBarTokens) * 100);
                    const isPinned = pinnedPoint?.id === pt.id;
                    return (
                      <div
                        key={pt.id}
                        onClick={() => setPinnedPointId(pt.id)}
                        className="flex flex-col items-center gap-1 min-w-[44px] flex-1 max-w-[68px] cursor-pointer group"
                      >
                        <div className="text-[10px] font-mono text-zinc-400 tabular-nums h-4 flex items-center">
                          {pt.isCompaction ? (
                            <span className="px-1 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">
                              ✂
                            </span>
                          ) : (
                            <span>{Math.round(pt.cacheHitRatio * 100)}%</span>
                          )}
                        </div>
                        <div className="w-full h-36 flex items-end justify-center">
                          <div
                            style={{ height: `${heightPct}%` }}
                            className={`w-7 rounded-t-md overflow-hidden flex flex-col-reverse transition-all ${
                              isPinned
                                ? 'ring-2 ring-cyan-400 ring-offset-1 ring-offset-[#16171b]'
                                : 'opacity-85 group-hover:opacity-100'
                            }`}
                          >
                            {STACK_ORDER.map(cat => {
                              const val = pt.tokenBreakdown[cat] ?? 0;
                              if (val <= 0) return null;
                              const segH = (val / Math.max(1, pt.totalTokens)) * 100;
                              return (
                                <div
                                  key={cat}
                                  style={{
                                    height: `${segH}%`,
                                    backgroundColor: TOKEN_COLORS[cat].color,
                                  }}
                                  title={`${pt.label} · ${TOKEN_COLORS[cat].label}: ${val} tok`}
                                />
                              );
                            })}
                          </div>
                        </div>
                        <span
                          className={`text-[10px] font-mono ${
                            isPinned ? 'text-cyan-300 font-semibold' : 'text-zinc-500'
                          }`}
                        >
                          {pt.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Pinned Request Anatomy Inspector */}
            <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 p-4 flex flex-col">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-semibold text-zinc-100">
                  单次请求解剖 {pinnedPoint ? `(${pinnedPoint.label})` : ''}
                </h3>
                {pinnedPoint?.isCompaction && (
                  <span className="text-[11px] px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 font-mono">
                    ✂ {pinnedPoint.compactionStrategy}
                  </span>
                )}
              </div>

              {pinnedPoint ? (
                <div className="space-y-2.5 text-xs">
                  <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
                    <div className="bg-[#0e0f12] border border-zinc-800 rounded-lg p-2">
                      <div className="text-zinc-500">输入 / 命中</div>
                      <div className="text-zinc-100 font-semibold mt-0.5">
                        {pinnedPoint.inputTokens} /{' '}
                        <span className="text-emerald-400">{pinnedPoint.cachedInputTokens}</span>
                      </div>
                    </div>
                    <div className="bg-[#0e0f12] border border-zinc-800 rounded-lg p-2">
                      <div className="text-zinc-500">缓存命中率 / 耗时</div>
                      <div className="text-zinc-100 font-semibold mt-0.5">
                        {(pinnedPoint.cacheHitRatio * 100).toFixed(1)}% · {pinnedPoint.latencyMs}ms
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5 pt-1">
                    {STACK_ORDER.map(cat => {
                      const val = pinnedPoint.tokenBreakdown[cat] ?? 0;
                      const share =
                        pinnedPoint.totalTokens > 0
                          ? ((val / pinnedPoint.totalTokens) * 100).toFixed(1)
                          : '0.0';
                      return (
                        <button
                          key={cat}
                          type="button"
                          onClick={() => openCategoryDrilldown(cat, pinnedPoint.categoryDetails ? 'pinned' : 'window', true)}
                          className="w-full text-left space-y-0.5 rounded-md px-1.5 py-1 -mx-1.5 hover:bg-zinc-800/70 transition-colors cursor-pointer"
                          title={`点击下钻查看 ${pinnedPoint.label} 的「${TOKEN_COLORS[cat].label}」详情`}
                        >
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="flex items-center gap-1.5 text-zinc-300">
                              <span
                                className="w-2 h-2 rounded-sm"
                                style={{ backgroundColor: TOKEN_COLORS[cat].color }}
                              />
                              {TOKEN_COLORS[cat].label}
                            </span>
                            <span className="font-mono tabular-nums text-zinc-200">
                              {val} <span className="text-zinc-500">({share}%)</span>
                            </span>
                          </div>
                          <div className="h-1 bg-zinc-800 rounded-full overflow-hidden">
                            <div
                              style={{
                                width: `${Math.min(100, Number(share))}%`,
                                backgroundColor: TOKEN_COLORS[cat].color,
                              }}
                              className="h-full"
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="text-xs text-zinc-500 py-8 text-center">无选中请求</div>
              )}
            </div>
          </div>

          {/* 3. Session Token Ring + Timing Ring */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 p-4">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-zinc-100">会话累计 Token 统计</h3>
                <span className="text-xs font-mono text-zinc-400">
                  共 {data.stepTimeline.length} 次模型调用
                </span>
              </div>
              <div className="flex flex-col sm:flex-row items-center gap-5">
                <TelemetryDonutChart
                  slices={data.tokenRingSlices}
                  centerValue={formatTokensCompact(data.totalTokensConsumed)}
                  centerSubtitle="Token 用量"
                  activeKey={hoverTokenKey}
                  onHover={setHoverTokenKey}
                />
                <div className="flex-1 grid grid-cols-2 gap-x-5 gap-y-2 w-full">
                  {data.tokenRingSlices.map(s => (
                    <button
                      key={s.key}
                      type="button"
                      onClick={() => openCategoryDrilldown(s.key, 'session', true)}
                      onMouseEnter={() => setHoverTokenKey(s.key)}
                      onMouseLeave={() => setHoverTokenKey(null)}
                      title={`点击下钻查看全会话「${s.label}」明细`}
                      className={`flex items-start justify-between text-xs text-left cursor-pointer rounded px-1.5 py-0.5 transition-colors ${
                        hoverTokenKey === s.key ? 'bg-zinc-800/80' : 'hover:bg-zinc-800/50'
                      }`}
                    >
                      <div>
                        <div className="flex items-center gap-1.5 text-zinc-200">
                          <span
                            className="w-2 h-2 rounded-sm flex-shrink-0"
                            style={{ backgroundColor: s.color }}
                          />
                          <span>{s.label}</span>
                        </div>
                        <div className="text-[11px] font-mono text-zinc-500 pl-3.5">
                          {s.metaText}
                        </div>
                      </div>
                      <span className="font-mono font-semibold text-zinc-200 tabular-nums">
                        {s.percentage < 0.1 && s.value > 0 ? '<0.1%' : `${s.percentage}%`}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 p-4">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-zinc-100">会话耗时统计</h3>
                <span className="text-xs font-mono text-zinc-400">
                  输出速度 <strong className="text-zinc-100">{data.outputTokensPerSec} tok/s</strong>
                </span>
              </div>
              <div className="flex flex-col sm:flex-row items-center gap-5">
                <TelemetryDonutChart
                  slices={data.latencyRingSlices}
                  centerValue={formatDurationCompact(data.totalActiveDurationMs)}
                  centerSubtitle="活跃时长"
                  activeKey={hoverLatencyKey}
                  onHover={setHoverLatencyKey}
                />
                <div className="flex-1 grid grid-cols-2 gap-x-5 gap-y-2.5 w-full">
                  {data.latencyRingSlices.map(s => (
                    <div
                      key={s.key}
                      onMouseEnter={() => setHoverLatencyKey(s.key)}
                      onMouseLeave={() => setHoverLatencyKey(null)}
                      className={`flex items-start justify-between text-xs cursor-pointer rounded px-1.5 py-0.5 ${
                        hoverLatencyKey === s.key ? 'bg-zinc-800/80' : ''
                      }`}
                    >
                      <div>
                        <div className="flex items-center gap-1.5 text-zinc-200">
                          <span
                            className="w-2 h-2 rounded-sm flex-shrink-0"
                            style={{ backgroundColor: s.color }}
                          />
                          <span>{s.label}</span>
                        </div>
                        <div className="text-[11px] font-mono text-zinc-500 pl-3.5">
                          {s.metaText}
                        </div>
                      </div>
                      <span className="font-mono font-semibold text-zinc-200 tabular-nums">
                        {s.percentage}%
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* 4. Zone-by-Zone Context Inventory + Context Events Log */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="lg:col-span-2 rounded-xl bg-[#16171b] border border-zinc-800/90 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <h3 className="text-sm font-semibold text-zinc-100">
                  模型可见上下文逐块清单（Zone 0 – Zone 3）
                </h3>
                <div className="flex items-center gap-1 text-[11px]">
                  {(
                    [
                      ['all', '全部'],
                      ['zone0_tool', 'Zone 0 工具'],
                      ['zone1_system', 'Zone 1 System'],
                      ['zone2_summary', 'Zone 2 摘要'],
                      ['zone3_active', 'Zone 3 对话'],
                    ] as const
                  ).map(([z, label]) => (
                    <button
                      key={z}
                      onClick={() => setZoneFilter(z)}
                      className={`px-2 py-1 rounded ${
                        zoneFilter === z
                          ? 'bg-zinc-700 text-white'
                          : 'bg-[#0e0f12] text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5 max-h-80 overflow-y-auto pr-1">
                {filteredZoneItems.map((item, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => openCategoryDrilldown(item.category, 'window', true)}
                    title={`点击下钻查看「${TOKEN_COLORS[item.category]?.label ?? item.category}」完整原文`}
                    className="w-full text-left rounded-lg bg-[#0e0f12] border border-zinc-800/90 hover:border-zinc-600 px-3 py-2 flex items-start justify-between gap-3 transition-colors cursor-pointer"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span
                          className="w-2 h-2 rounded-sm flex-shrink-0"
                          style={{
                            backgroundColor: TOKEN_COLORS[item.category]?.color ?? '#64748b',
                          }}
                        />
                        <span className="font-mono font-medium text-zinc-100">{item.label}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 font-mono">
                          {TOKEN_COLORS[item.category]?.label ?? item.category}
                        </span>
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded font-mono ${
                            item.cached
                              ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                              : 'bg-zinc-800 text-zinc-400'
                          }`}
                        >
                          {item.cached ? '⚡ 前缀命中' : '🆕 待缓存'}
                        </span>
                      </div>
                      <p className="text-[11px] text-zinc-400 mt-1 line-clamp-2">{item.preview}</p>
                    </div>
                    <div className="text-right font-mono text-xs flex-shrink-0 tabular-nums">
                      <div className="text-zinc-100 font-semibold">{item.tokens} tok</div>
                      <div className="text-[11px] text-zinc-500">{item.sharePct}%</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 p-4">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-zinc-100">
                  上下文事件日志 ({data.events.length})
                </h3>
              </div>
              {data.events.length === 0 ? (
                <div className="text-xs text-zinc-500 py-8 text-center">
                  尚无压缩、历史召回或 Failover 事件
                </div>
              ) : (
                <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
                  {data.events.map(ev => {
                    const isReduction = ev.deltaTokens < 0;
                    return (
                      <div
                        key={ev.id}
                        className="rounded-lg bg-[#0e0f12] border border-zinc-800/90 p-2.5 text-xs space-y-1"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-zinc-800 text-amber-300">
                            {ev.kind}
                          </span>
                          <span
                            className={`font-mono text-[11px] font-semibold tabular-nums ${
                              isReduction ? 'text-emerald-400' : 'text-cyan-400'
                            }`}
                          >
                            {ev.deltaTokens >= 0 ? `+${ev.deltaTokens}` : ev.deltaTokens} tok
                          </span>
                        </div>
                        <p className="text-[11px] text-zinc-300 leading-relaxed">{ev.detail}</p>
                        <div className="flex items-center justify-between text-[10px] font-mono text-zinc-500">
                          <span>Epoch #{ev.epochSeq}</span>
                          {ev.cacheHitRatio !== undefined && (
                            <span className="text-emerald-400">
                              KV {(ev.cacheHitRatio * 100).toFixed(1)}%
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
