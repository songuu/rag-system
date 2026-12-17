'use client';

import { ragAuthFetch as fetch } from '@/lib/security/auth-client';
import { useCallback, useEffect, useState } from 'react';
import {
  TelemetryDonutChart,
  extractCompressionApiError,
  formatCost,
  formatDurationCompact,
  formatTokensCompact,
  readCompressionApiJson,
  type BreakdownSliceUI,
  type SessionListItem,
} from './SessionContextDissector';

interface DailyUsagePoint {
  dateKey: string;
  label: string;
  tokens: number;
  costMicroUsd: number;
  sessions: number;
  requests: number;
}

interface HeatmapCell {
  dateKey: string;
  monthLabel: string;
  sessions: number;
  tokens: number;
  level: 0 | 1 | 2 | 3 | 4;
}

interface DistributionBar {
  name: string;
  count: number;
  tokens?: number;
  detail: string;
  sharePct: number;
  color: string;
}

interface InsightsReport {
  range: 'today' | '7d' | '30d' | 'all';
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
  activityHeatmap: HeatmapCell[];
  tokenRingSlices: BreakdownSliceUI[];
  latencyRingSlices: BreakdownSliceUI[];
  distributions: {
    profiles: DistributionBar[];
    strategies: DistributionBar[];
    tools: DistributionBar[];
    events: DistributionBar[];
  };
}

const API_BASE = '/rag-api/context-management/compression';

export function ContextInsightsDashboard({
  currency,
  onCurrencyChange,
  onInspectSession,
  onSessionsLoaded,
}: {
  currency: 'CNY' | 'USD';
  onCurrencyChange: (next: 'CNY' | 'USD') => void;
  onInspectSession: (sessionId: string) => void;
  onSessionsLoaded: (sessions: SessionListItem[]) => void;
}) {
  const [range, setRange] = useState<'today' | '7d' | '30d' | 'all'>('30d');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'ask' | 'lab'>('all');
  const [sourceCounts, setSourceCounts] = useState<{ all: number; ask: number; lab: number; askRequests: number }>({
    all: 0,
    ask: 0,
    lab: 0,
    askRequests: 0,
  });
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [heatmapMetric, setHeatmapMetric] = useState<'sessions' | 'tokens'>('tokens');
  const [report, setReport] = useState<InsightsReport | null>(null);
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [readOnlyMode, setReadOnlyMode] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [hoverTokenKey, setHoverTokenKey] = useState<string | null>(null);
  const [hoverLatencyKey, setHoverLatencyKey] = useState<string | null>(null);
  const [hoverBarIdx, setHoverBarIdx] = useState<number | null>(null);

  const loadInsights = useCallback(
    (
      nextRange: 'today' | '7d' | '30d' | 'all',
      nextDate: string | null,
      nextSource: 'all' | 'ask' | 'lab'
    ) => {
      const qs = new URLSearchParams({ action: 'insights', range: nextRange, source: nextSource });
      if (nextDate) qs.set('date', nextDate);
      return fetch(`${API_BASE}?${qs.toString()}`)
        .then(async res => {
          const data = await readCompressionApiJson(res);
          if (typeof data.readOnlyMode === 'boolean') setReadOnlyMode(data.readOnlyMode);
          if (!res.ok || !data.success) {
            throw new Error(extractCompressionApiError(data, res.status));
          }
          setReport(data.insights as InsightsReport);
          if (data.sourceCounts) {
            setSourceCounts(data.sourceCounts as { all: number; ask: number; lab: number; askRequests: number });
          }
          const list: SessionListItem[] = Array.isArray(data.sessions) ? (data.sessions as SessionListItem[]) : [];
          setSessions(list);
          onSessionsLoaded(list);
          setError(null);
        })
        .catch(err => {
          setError(err instanceof Error ? err.message : '加载上下文洞察失败');
        });
    },
    [onSessionsLoaded]
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadInsights(range, selectedDate, sourceFilter);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [range, selectedDate, sourceFilter, loadInsights]);

  const handleSeedDemo = async () => {
    setSeeding(true);
    setError(null);
    try {
      const res = await fetch(API_BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'seed-insights-demo' }),
      });
      const data = await readCompressionApiJson(res);
      if (!res.ok || !data.success) {
        throw new Error(extractCompressionApiError(data, res.status));
      }
      setSelectedDate(null);
      setRange('30d');
      setSourceFilter('all');
      await loadInsights('30d', null, 'all');
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成洞察数据失败');
    } finally {
      setSeeding(false);
    }
  };

  // Dual-axis Range Usage chart computations
  const series = report?.rangeUsageSeries ?? [];
  const maxTokens = Math.max(1000, ...series.map(d => d.tokens));
  const maxCost = Math.max(100, ...series.map(d => d.costMicroUsd));

  // Build 7-row x 8-column heatmap matrix (columns = weeks, rows = days of week)
  const heatmap = report?.activityHeatmap ?? [];
  const heatmapCols: HeatmapCell[][] = [];
  for (let c = 0; c < Math.ceil(heatmap.length / 7); c += 1) {
    heatmapCols.push(heatmap.slice(c * 7, c * 7 + 7));
  }

  const heatColor = (cell: HeatmapCell): string => {
    const active = heatmapMetric === 'sessions' ? cell.sessions > 0 : cell.tokens > 0;
    if (!active || cell.level === 0) return '#27272e';
    const colors = ['#27272e', '#1e3a5f', '#1d4ed8', '#2563eb', '#3b82f6'];
    return colors[cell.level];
  };

  return (
    <div className="max-w-[1440px] mx-auto px-5 py-4 space-y-4 text-zinc-100">
      {/* Top Toolbar (dsh-context style) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-lg font-bold tracking-tight text-zinc-100">上下文洞察</h2>
          {readOnlyMode ? (
            <span className="px-3 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300">
              🔒 生产只读观测 · 实时采集当前工作区 /api/ask 遥测
            </span>
          ) : (
            <button
              onClick={handleSeedDemo}
              disabled={seeding}
              className="px-3 py-1.5 rounded-lg bg-[#1c1d23] hover:bg-[#262730] border border-zinc-700/80 text-xs text-zinc-200 transition-colors disabled:opacity-50"
            >
              {seeding ? '⏳ 正在运行 4 组真实压测会话...' : '⚡ 生成多会话洞察样本'}
            </button>
          )}
          <button
            onClick={() => onCurrencyChange(currency === 'CNY' ? 'USD' : 'CNY')}
            className="px-3 py-1.5 rounded-lg bg-[#1c1d23] hover:bg-[#262730] border border-zinc-700/80 text-xs font-mono text-zinc-300"
          >
            计价币种：{currency === 'CNY' ? '¥ CNY' : '$ USD'}
          </button>
          <div className="flex items-center bg-[#16171b] border border-zinc-800 rounded-lg p-0.5 text-xs">
            {(
              [
                ['all', `全部 (${sourceCounts.all})`],
                ['ask', `真实 /api/ask (${sourceCounts.ask})`],
                ['lab', `压缩实验室 (${sourceCounts.lab})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setSourceFilter(key)}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  sourceFilter === key
                    ? key === 'ask'
                      ? 'bg-emerald-500/20 text-emerald-300 font-semibold border border-emerald-500/40'
                      : 'bg-zinc-100 text-zinc-950 font-semibold'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {selectedDate && (
            <button
              onClick={() => setSelectedDate(null)}
              className="px-2.5 py-1 rounded-lg bg-blue-600/20 border border-blue-500/40 text-xs font-mono text-blue-300"
            >
              筛选日期：{selectedDate} ✕
            </button>
          )}
        </div>

        {/* Date Range Switcher */}
        <div className="flex items-center gap-2">
          {report && (
            <span className="hidden md:inline-block px-3 py-1.5 rounded-lg bg-[#16171b] border border-zinc-800 text-xs font-mono text-zinc-400">
              {report.dateStart} → {report.dateEnd}
            </span>
          )}
          <div className="flex items-center bg-[#16171b] border border-zinc-800 rounded-lg p-0.5 text-xs">
            {(
              [
                ['today', '今天'],
                ['7d', '近 7 天'],
                ['30d', '近 30 天'],
                ['all', '全部'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => {
                  setSelectedDate(null);
                  setRange(key);
                }}
                className={`px-3 py-1 rounded-md transition-colors ${
                  range === key && !selectedDate
                    ? 'bg-zinc-100 text-zinc-950 font-semibold'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-xl bg-rose-950/50 border border-rose-700/60 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Empty prompt banner if no telemetry recorded yet */}
      {report && report.kpis.totalSessions === 0 && (
        <div className="rounded-xl bg-[#16171b] border border-dashed border-zinc-700 p-6 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-zinc-100">
              当前暂无上下文遥测记录
            </h3>
            <p className="text-xs text-zinc-400 mt-1">
              点击右侧按钮可立即运行 4 组真实多策略会话（DeepSeek 检索注入 + 自动压缩、402 Failover 滚动压缩、Responses 服务端压缩桥接、空闲 TTL 记忆沉淀），实时渲染完整上下文拆解与活跃热力图。
            </p>
          </div>
          <button
            onClick={handleSeedDemo}
            disabled={seeding}
            className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white disabled:opacity-50"
          >
            {seeding ? '⏳ 正在生成真实会话...' : '⚡ 一键运行多会话洞察样本'}
          </button>
        </div>
      )}

      {/* ROW 1: 2x3 KPI Cards + Range Usage Dual-Axis Chart + Activity Heatmap */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3.5">
        {/* Left: 2x3 KPI Matrix */}
        <div className="xl:col-span-4 grid grid-cols-2 gap-3">
          <KpiCard
            title="全部会话"
            value={String(report?.kpis.totalSessions ?? 0)}
            subtitle={`其中已压缩 ${report?.kpis.compactedSessions ?? 0} 个`}
          />
          <KpiCard
            title="Token 消耗"
            value={formatTokensCompact(report?.kpis.totalTokens ?? 0)}
            subtitle={`轮次 ${report?.kpis.totalTurns ?? 0}`}
          />
          <KpiCard
            title="预估费用"
            value={formatCost(report?.kpis.estimatedCostMicroUsd ?? 0, currency)}
            subtitle={`已计价 ${report?.kpis.pricedSessions ?? 0}/${report?.kpis.totalSessions ?? 0} 个会话`}
          />
          <KpiCard
            title="缓存命中"
            value={`${((report?.kpis.cacheHitRatio ?? 0) * 100).toFixed(2)}%`}
            subtitle={`含 ${report?.kpis.cachedSessions ?? 0} 个会话`}
            accent="text-emerald-400"
          />
          <KpiCard
            title="工具调用"
            value={String(report?.kpis.totalToolCalls ?? 0)}
            subtitle={`工具执行 ${formatDurationCompact(report?.kpis.toolExecDurationMs ?? 0)}`}
          />
          <KpiCard
            title="活跃时长"
            value={formatDurationCompact(report?.kpis.activeDurationMs ?? 0)}
            subtitle={`模型调用 ${report?.kpis.modelCalls ?? 0}`}
          />
        </div>

        {/* Middle: Dual-Axis Range Usage Bar Chart */}
        <div className="xl:col-span-5 rounded-xl bg-[#16171b] border border-zinc-800/90 p-4 flex flex-col justify-between overflow-hidden min-w-0">
          <div className="flex items-center justify-between gap-2 mb-2">
            <h3 className="text-sm font-semibold text-zinc-200 flex items-center gap-2 shrink-0">
              <span className="text-zinc-400">▤</span> 范围用量
            </h3>
            {hoverBarIdx !== null && series[hoverBarIdx] && (
              <span className="text-[11px] font-mono text-zinc-300 truncate">
                {series[hoverBarIdx].dateKey} · {formatTokensCompact(series[hoverBarIdx].tokens)} tok ·{' '}
                {formatCost(series[hoverBarIdx].costMicroUsd, currency)}
              </span>
            )}
          </div>

          <div className="relative h-48 flex items-end pt-2 pb-6 px-12 overflow-hidden">
            {/* Left Y-axis (Tokens) */}
            <div className="absolute left-0 top-2 bottom-6 w-11 flex flex-col justify-between text-[10px] font-mono text-zinc-500 tabular-nums">
              <span>{formatTokensCompact(maxTokens)}</span>
              <span>{formatTokensCompact(maxTokens * 0.75)}</span>
              <span>{formatTokensCompact(maxTokens * 0.5)}</span>
              <span>{formatTokensCompact(maxTokens * 0.25)}</span>
              <span>0</span>
            </div>

            {/* Right Y-axis (Cost) */}
            <div className="absolute right-0 top-2 bottom-6 w-11 flex flex-col justify-between text-[10px] font-mono text-zinc-500 text-right tabular-nums">
              <span>{formatCost(maxCost, currency)}</span>
              <span>{formatCost(maxCost * 0.75, currency)}</span>
              <span>{formatCost(maxCost * 0.5, currency)}</span>
              <span>{formatCost(maxCost * 0.25, currency)}</span>
              <span>0</span>
            </div>

            {/* Horizontal grid lines */}
            <div className="absolute inset-x-12 top-2 bottom-6 flex flex-col justify-between pointer-events-none">
              {[0, 1, 2, 3, 4].map(i => (
                <div key={i} className="w-full border-t border-zinc-800/80" />
              ))}
            </div>

            {/* Paired Token (blue) + Cost (green) bars */}
            <div className="relative z-10 flex-1 min-w-0 w-full h-full flex items-end gap-[2px] px-1">
              {series.map((d, idx) => {
                const tokH = d.tokens > 0 ? Math.max(4, (d.tokens / maxTokens) * 100) : 0;
                const costH = d.costMicroUsd > 0 ? Math.max(4, (d.costMicroUsd / maxCost) * 100) : 0;
                return (
                  <div
                    key={d.dateKey}
                    onMouseEnter={() => setHoverBarIdx(idx)}
                    onMouseLeave={() => setHoverBarIdx(null)}
                    onClick={() => setSelectedDate(selectedDate === d.dateKey ? null : d.dateKey)}
                    className="flex-1 min-w-0 h-full flex items-end justify-center gap-[1px] cursor-pointer group"
                    title={`${d.dateKey}: ${formatTokensCompact(d.tokens)} tok / ${formatCost(d.costMicroUsd, currency)}`}
                  >
                    <div
                      style={{ height: `${tokH}%` }}
                      className="w-[45%] max-w-[10px] min-w-[2px] rounded-t-sm bg-blue-500 group-hover:bg-blue-400 transition-all"
                    />
                    <div
                      style={{ height: `${costH}%` }}
                      className="w-[45%] max-w-[10px] min-w-[2px] rounded-t-sm bg-emerald-500 group-hover:bg-emerald-400 transition-all"
                    />
                  </div>
                );
              })}
            </div>

            {/* Bottom X-axis labels */}
            <div className="absolute inset-x-12 bottom-0 flex justify-between text-[10px] font-mono text-zinc-500">
              <span>{series[0]?.label ?? ''}</span>
              <span>{series[Math.floor(series.length / 2)]?.label ?? ''}</span>
              <span>{series[series.length - 1]?.label ?? ''}</span>
            </div>
          </div>

          <div className="flex items-center justify-center gap-4 text-[11px] text-zinc-400 mt-1">
            <span className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-sm bg-blue-500" /> Token
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500" /> 费用（按缓存命中价精算）
            </span>
          </div>
        </div>

        {/* Right: Activity Heatmap */}
        <div className="xl:col-span-3 rounded-xl bg-[#16171b] border border-zinc-800/90 p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between gap-2 mb-3">
            <h3 className="text-sm font-semibold text-zinc-200">活跃度</h3>
            <div className="flex items-center bg-[#0e0f12] border border-zinc-800 rounded-md p-0.5 text-[11px]">
              <button
                onClick={() => setHeatmapMetric('sessions')}
                className={`px-2 py-0.5 rounded ${
                  heatmapMetric === 'sessions'
                    ? 'bg-zinc-100 text-zinc-950 font-semibold'
                    : 'text-zinc-400'
                }`}
              >
                会话
              </button>
              <button
                onClick={() => setHeatmapMetric('tokens')}
                className={`px-2 py-0.5 rounded ${
                  heatmapMetric === 'tokens'
                    ? 'bg-zinc-100 text-zinc-950 font-semibold'
                    : 'text-zinc-400'
                }`}
              >
                Token 消耗
              </button>
            </div>
          </div>

          <div className="flex flex-col items-center justify-center flex-1">
            <div className="flex gap-1.5 mb-1.5 text-[10px] text-zinc-500 w-full justify-between px-2">
              <span>{heatmapCols[0]?.[0]?.monthLabel ?? ''}</span>
              <span>{heatmapCols[Math.floor(heatmapCols.length / 2)]?.[0]?.monthLabel ?? ''}</span>
              <span>{heatmapCols[heatmapCols.length - 1]?.[0]?.monthLabel ?? ''}</span>
            </div>
            <div className="flex gap-1.5">
              {heatmapCols.map((col, colIdx) => (
                <div key={colIdx} className="flex flex-col gap-1.5">
                  {col.map(cell => {
                    const isSelected = selectedDate === cell.dateKey;
                    return (
                      <button
                        key={cell.dateKey}
                        onClick={() =>
                          setSelectedDate(isSelected ? null : cell.dateKey)
                        }
                        title={`${cell.dateKey} · 会话 ${cell.sessions} · Token ${formatTokensCompact(cell.tokens)}`}
                        style={{ backgroundColor: heatColor(cell) }}
                        className={`w-5 h-5 rounded-[4px] transition-transform hover:scale-110 ${
                          isSelected ? 'ring-2 ring-white' : ''
                        }`}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-end gap-1.5 text-[10px] text-zinc-500 mt-3">
            <span>少</span>
            {['#27272e', '#1e3a5f', '#1d4ed8', '#2563eb', '#3b82f6'].map(c => (
              <span key={c} className="w-2.5 h-2.5 rounded-[2px]" style={{ backgroundColor: c }} />
            ))}
            <span>多</span>
          </div>
        </div>
      </div>

      {/* ROW 2: Token Statistics (9-category Donut) + Latency Statistics (6-category Donut) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
        {/* Token Breakdown Card */}
        <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 p-5">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
              <span className="text-zinc-400">⛁</span> Token 统计（完整上下文拆解）
            </h3>
            <span className="text-xs text-zinc-500 font-mono">
              厂商 prompt_tokens 锚定 + 未归属残差
            </span>
          </div>
          <div className="flex flex-col sm:flex-row items-center gap-6">
            <TelemetryDonutChart
              slices={report?.tokenRingSlices ?? []}
              centerValue={formatTokensCompact(report?.kpis.totalTokens ?? 0)}
              centerSubtitle="Token 用量"
              activeKey={hoverTokenKey}
              onHover={setHoverTokenKey}
            />
            <div className="flex-1 grid grid-cols-2 gap-x-6 gap-y-2.5 w-full">
              {(report?.tokenRingSlices ?? []).map(s => (
                <div
                  key={s.key}
                  onMouseEnter={() => setHoverTokenKey(s.key)}
                  onMouseLeave={() => setHoverTokenKey(null)}
                  className={`flex items-start justify-between text-xs rounded px-1.5 py-0.5 cursor-pointer transition-colors ${
                    hoverTokenKey === s.key ? 'bg-zinc-800/90' : ''
                  }`}
                >
                  <div>
                    <div className="flex items-center gap-2 text-zinc-200 font-medium">
                      <span
                        className="w-2 h-2 rounded-sm flex-shrink-0"
                        style={{ backgroundColor: s.color }}
                      />
                      <span>{s.label}</span>
                    </div>
                    <div className="text-[11px] font-mono text-zinc-500 pl-4 mt-0.5">
                      {s.metaText}
                    </div>
                  </div>
                  <span className="font-mono font-semibold text-zinc-100 tabular-nums">
                    {s.percentage < 0.1 && s.value > 0 ? '<0.1%' : `${s.percentage}%`}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Latency Breakdown Card */}
        <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 p-5">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
              <span className="text-zinc-400">◷</span> 耗时统计
            </h3>
            <span className="text-xs font-mono text-zinc-400">
              输出速度{' '}
              <strong className="text-zinc-100">{report?.kpis.outputTokensPerSec ?? 0} tok/s</strong>
            </span>
          </div>
          <div className="flex flex-col sm:flex-row items-center gap-6">
            <TelemetryDonutChart
              slices={report?.latencyRingSlices ?? []}
              centerValue={formatDurationCompact(report?.kpis.activeDurationMs ?? 0)}
              centerSubtitle="活跃时长"
              activeKey={hoverLatencyKey}
              onHover={setHoverLatencyKey}
            />
            <div className="flex-1 grid grid-cols-2 gap-x-6 gap-y-3 w-full">
              {(report?.latencyRingSlices ?? []).map(s => (
                <div
                  key={s.key}
                  onMouseEnter={() => setHoverLatencyKey(s.key)}
                  onMouseLeave={() => setHoverLatencyKey(null)}
                  className={`flex items-start justify-between text-xs rounded px-1.5 py-0.5 cursor-pointer transition-colors ${
                    hoverLatencyKey === s.key ? 'bg-zinc-800/90' : ''
                  }`}
                >
                  <div>
                    <div className="flex items-center gap-2 text-zinc-200 font-medium">
                      <span
                        className="w-2 h-2 rounded-sm flex-shrink-0"
                        style={{ backgroundColor: s.color }}
                      />
                      <span>{s.label}</span>
                    </div>
                    <div className="text-[11px] font-mono text-zinc-500 pl-4 mt-0.5">
                      {s.metaText}
                    </div>
                  </div>
                  <span className="font-mono font-semibold text-zinc-100 tabular-nums">
                    {s.percentage}%
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* ROW 3: 4 Bottom Distribution Panels (Exact dsh-context 4-column footer!) */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3.5">
        <DistributionCard
          icon="📁"
          title="模型 / Profile 分布"
          subtitle={`${report?.distributions.profiles.length ?? 0} 个模型`}
          items={report?.distributions.profiles ?? []}
        />
        <DistributionCard
          icon="🗜️"
          title="压缩策略分布"
          subtitle={`${report?.distributions.strategies.reduce((s, i) => s + i.count, 0) ?? 0} 次压缩`}
          items={report?.distributions.strategies ?? []}
        />
        <DistributionCard
          icon="🛠️"
          title="工具调用分布"
          subtitle={`${report?.kpis.totalToolCalls ?? 0} 次调用`}
          items={report?.distributions.tools ?? []}
        />
        <DistributionCard
          icon="⚡"
          title="上下文事件分布"
          subtitle={`${report?.distributions.events.reduce((s, i) => s + i.count, 0) ?? 0} 个事件`}
          items={report?.distributions.events ?? []}
        />
      </div>

      {/* ROW 4: Filterable Session Quick-Drilldown Strip */}
      {sessions.length > 0 && (
        <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 p-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-zinc-200">
              会话清单（点击任意会话进入「单会话完整上下文拆解」）
            </h3>
            <span className="text-xs text-zinc-500 font-mono">共 {sessions.length} 个会话</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-2.5">
            {sessions.map(s => {
              const hit =
                s.totals.inputTokens > 0
                  ? Math.round((s.totals.cachedInputTokens / s.totals.inputTokens) * 100)
                  : 0;
              return (
                <button
                  key={s.scope.conversationId}
                  onClick={() => onInspectSession(s.scope.conversationId)}
                  className="text-left rounded-lg bg-[#0e0f12] hover:bg-[#1c1d24] border border-zinc-800 hover:border-zinc-600 p-3 transition-all"
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-mono">
                    <span className="text-zinc-100 font-semibold truncate flex items-center gap-1.5">
                      {s.source === 'ask_live' && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] shrink-0">
                          LIVE /ask
                        </span>
                      )}
                      <span className="truncate">{s.scope.conversationId}</span>
                    </span>
                    <span className="text-emerald-400 shrink-0">{hit}% KV</span>
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-400 font-mono">
                    <span className="truncate">
                      {s.source === 'ask_live' && s.askMeta ? `${s.askMeta.route} · ${s.modelName}` : s.profileId}
                    </span>
                    <span className="shrink-0 ml-2">
                      {s.source === 'ask_live' && (s.askMeta?.prefixDriftCount ?? 0) > 0 ? (
                        <span className="text-rose-400 mr-1.5">⚠漂移×{s.askMeta?.prefixDriftCount}</span>
                      ) : null}
                      Epoch #{s.activeEpochSeq} · {formatTokensCompact(s.totals.inputTokens + s.totals.outputTokens)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function KpiCard({
  title,
  value,
  subtitle,
  accent,
}: {
  title: string;
  value: string;
  subtitle: string;
  accent?: string;
}) {
  return (
    <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 px-4 py-3.5 flex flex-col items-center justify-center text-center">
      <div className="text-xs text-zinc-400 font-medium">{title}</div>
      <div className={`text-2xl font-bold tracking-tight mt-1 tabular-nums ${accent ?? 'text-zinc-100'}`}>
        {value}
      </div>
      <div className="text-[11px] text-zinc-500 mt-1">{subtitle}</div>
    </div>
  );
}

function DistributionCard({
  icon,
  title,
  subtitle,
  items,
}: {
  icon: string;
  title: string;
  subtitle: string;
  items: DistributionBar[];
}) {
  return (
    <div className="rounded-xl bg-[#16171b] border border-zinc-800/90 p-4 flex flex-col">
      <div className="flex items-center justify-between mb-3">
        <h4 className="text-xs font-semibold text-zinc-200 flex items-center gap-1.5">
          <span>{icon}</span>
          <span>{title}</span>
        </h4>
        <span className="text-[11px] text-zinc-500 font-mono">{subtitle}</span>
      </div>
      {items.length === 0 ? (
        <div className="text-xs text-zinc-500 py-6 text-center">暂无分布数据</div>
      ) : (
        <div className="space-y-2.5">
          {items.map(item => (
            <div key={item.name} className="space-y-1">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-1.5 text-zinc-200 truncate">
                  <span
                    className="w-2 h-2 rounded-full flex-shrink-0"
                    style={{ backgroundColor: item.color }}
                  />
                  <span className="truncate font-mono text-[11px]">{item.name}</span>
                </span>
                <span className="text-[11px] font-mono text-zinc-400 flex-shrink-0 ml-2">
                  {item.detail}
                </span>
              </div>
              <div className="h-[3px] w-full bg-zinc-800 rounded-full overflow-hidden">
                <div
                  style={{
                    width: `${Math.max(4, item.sharePct)}%`,
                    backgroundColor: item.color,
                  }}
                  className="h-full rounded-full"
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
