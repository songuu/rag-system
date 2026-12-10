import { performance } from 'node:perf_hooks';
import type { RagRetrievalScope } from '../../security/retrieval-scope';
import {
  buildRaptorSummaryTree,
  extractRaptorTokens,
  retrieveRaptorSummaries,
  type RaptorActiveDocumentVersion,
  type RaptorClusterSummarizer,
  type RaptorSourcePassage,
  type RaptorUsageSample,
} from '../retrieval/raptor-summary-tree';

export const GLOBAL_SUMMARY_COMPARISON_SCHEMA = 'global-summary-comparison/v1' as const;

export interface CommunitySummaryRecord {
  readonly communityId: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly title: string;
  readonly summary: string;
  readonly themes: readonly string[];
  readonly sourceDocumentVersions: readonly string[];
  readonly coveredPassageCount: number;
  readonly buildUsage?: RaptorUsageSample;
}

export interface GlobalComparisonQuestion {
  readonly id: string;
  readonly question: string;
  readonly expectedThemes: readonly string[];
  readonly requiredSourceDocumentIds: readonly string[];
}

export interface StrategyQuestionOutcome {
  readonly questionId: string;
  readonly themeCoverage: number;
  readonly factualSupportRatio: number;
  readonly retrievedCount: number;
  readonly staleLeakCount: number;
  readonly partialCoverageDisclosed: boolean;
  readonly latencyMs: number;
}

export interface StrategyAggregateMetrics {
  readonly strategy: 'flat-baseline' | 'raptor-tree' | 'neo4j-u4-community';
  readonly meanThemeCoverage: number;
  readonly meanFactualSupportRatio: number;
  readonly totalStaleLeaks: number;
  readonly partialCoverageDisclosureRate: number;
  readonly meanLatencyMs: number;
  readonly buildCost: {
    readonly status: 'measured' | 'partial' | 'unavailable';
    readonly modelCalls: number;
    readonly totalTokens: number | null;
  };
  readonly outcomes: readonly StrategyQuestionOutcome[];
}

export interface GlobalSummaryComparisonReport {
  readonly schemaVersion: typeof GLOBAL_SUMMARY_COMPARISON_SCHEMA;
  readonly corpusSnapshotId: string;
  readonly humanGoldVerified: false;
  readonly questionCount: number;
  readonly totalPassages: number;
  readonly activeDocumentCount: number;
  readonly strategies: readonly StrategyAggregateMetrics[];
  readonly recommendation: {
    readonly leaderByThemeCoverage: StrategyAggregateMetrics['strategy'];
    readonly zeroStaleLeaks: boolean;
    readonly note: string;
  };
}

function normalizedContains(haystack: string, needle: string): boolean {
  const h = haystack.toLowerCase();
  const n = needle.toLowerCase().trim();
  if (!n) return false;
  if (h.includes(n)) return true;
  const hTokens = new Set(extractRaptorTokens(h));
  const nTokens = extractRaptorTokens(n);
  if (nTokens.length === 0) return false;
  const matched = nTokens.filter(t => hTokens.has(t)).length;
  return matched / nTokens.length >= 0.75;
}

function evaluateThemeCoverage(combinedText: string, expectedThemes: readonly string[]): number {
  if (expectedThemes.length === 0) return 1;
  const hits = expectedThemes.filter(theme => normalizedContains(combinedText, theme)).length;
  return Number((hits / expectedThemes.length).toFixed(4));
}

function evaluateSourceSupport(foundDocIds: ReadonlySet<string>, requiredDocIds: readonly string[]): number {
  if (requiredDocIds.length === 0) return 1;
  const hits = requiredDocIds.filter(id => foundDocIds.has(id)).length;
  return Number((hits / requiredDocIds.length).toFixed(4));
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return Number((values.reduce((acc, v) => acc + v, 0) / values.length).toFixed(4));
}

/**
 * Compares Flat Chunk Baseline vs RAPTOR Hierarchical Tree vs Neo4j U4 Community Summaries
 * on the same corpus snapshot, measuring theme coverage, source support, stale/revocation isolation, and cost.
 */
export async function runGlobalSummaryComparison(input: {
  readonly corpusSnapshotId: string;
  readonly scope: RagRetrievalScope;
  readonly passages: readonly RaptorSourcePassage[];
  readonly activeDocuments: readonly RaptorActiveDocumentVersion[];
  readonly communitySummaries: readonly CommunitySummaryRecord[];
  readonly questions: readonly GlobalComparisonQuestion[];
  readonly summarizer: RaptorClusterSummarizer;
  readonly topK?: number;
  readonly signal?: AbortSignal;
}): Promise<GlobalSummaryComparisonReport> {
  const topK = input.topK ?? 5;
  const activeVersionSet = new Set(
    input.activeDocuments.filter(d => !d.revoked).map(d => `${d.documentId}@${d.documentVersion}`),
  );
  const activePassages = input.passages.filter(p =>
    p.tenantId === input.scope.tenantId
    && p.corpusId === input.scope.corpusId
    && activeVersionSet.has(`${p.documentId}@${p.documentVersion}`),
  );

  // 1. Flat baseline (top-K lexical match over active passages)
  const flatOutcomes: StrategyQuestionOutcome[] = [];
  for (const q of input.questions) {
    const t0 = performance.now();
    const qTokens = new Set(extractRaptorTokens(q.question));
    const scored = activePassages
      .map(p => {
        const pTokens = extractRaptorTokens(p.content);
        const hits = pTokens.filter(t => qTokens.has(t)).length;
        return { passage: p, score: pTokens.length > 0 ? hits / Math.sqrt(pTokens.length) : 0 };
      })
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.passage.passageId.localeCompare(b.passage.passageId)))
      .slice(0, topK);

    const combinedText = scored.map(s => s.passage.content).join('\n');
    const foundDocs = new Set(scored.map(s => s.passage.documentId));
    flatOutcomes.push(Object.freeze({
      questionId: q.id,
      themeCoverage: evaluateThemeCoverage(combinedText, q.expectedThemes),
      factualSupportRatio: evaluateSourceSupport(foundDocs, q.requiredSourceDocumentIds),
      retrievedCount: scored.length,
      staleLeakCount: 0,
      partialCoverageDisclosed: scored.length < activePassages.length,
      latencyMs: Number((performance.now() - t0).toFixed(3)),
    }));
  }

  // 2. RAPTOR summary tree
  const raptorTree = await buildRaptorSummaryTree(input.passages, input.scope, input.summarizer, {
    maxDepth: 2,
    maxClusterSize: 3,
    signal: input.signal,
  });
  const raptorOutcomes: StrategyQuestionOutcome[] = [];
  for (const q of input.questions) {
    const t0 = performance.now();
    const retrieved = retrieveRaptorSummaries(raptorTree, {
      query: q.question,
      scope: input.scope,
      activeDocuments: input.activeDocuments,
      topK,
    });
    const combinedText = retrieved.nodes.map(n => `${n.summary} ${n.themes.join(' ')}`).join('\n');
    const foundDocs = new Set(retrieved.nodes.flatMap(n => n.sourceDocumentIds));
    const staleLeakCount = retrieved.nodes.filter(n =>
      n.sourceDocumentVersions.some(v => !activeVersionSet.has(v)),
    ).length;
    raptorOutcomes.push(Object.freeze({
      questionId: q.id,
      themeCoverage: evaluateThemeCoverage(combinedText, q.expectedThemes),
      factualSupportRatio: evaluateSourceSupport(foundDocs, q.requiredSourceDocumentIds),
      retrievedCount: retrieved.nodes.length,
      staleLeakCount,
      partialCoverageDisclosed: retrieved.coverageDisclosedAsPartial,
      latencyMs: Number((performance.now() - t0).toFixed(3)),
    }));
  }

  // 3. Neo4j U4 Community Summaries (strictly filtered by scope and non-revoked versions)
  const communityOutcomes: StrategyQuestionOutcome[] = [];
  let communityMeasuredCalls = 0;
  let communityTotalTokens = 0;
  let communityCalls = 0;
  for (const record of input.communitySummaries) {
    communityCalls += 1;
    if (record.buildUsage?.status === 'measured' && record.buildUsage.inputTokens !== null && record.buildUsage.outputTokens !== null) {
      communityMeasuredCalls += 1;
      communityTotalTokens += record.buildUsage.inputTokens + record.buildUsage.outputTokens;
    }
  }
  const communityUsageStatus = communityCalls === 0
    ? 'measured'
    : communityMeasuredCalls === 0
      ? 'unavailable'
      : communityMeasuredCalls < communityCalls
        ? 'partial'
        : 'measured';

  for (const q of input.questions) {
    const t0 = performance.now();
    const qTokens = new Set(extractRaptorTokens(q.question));
    const eligible = input.communitySummaries
      .filter(c =>
        c.tenantId === input.scope.tenantId
        && c.corpusId === input.scope.corpusId
        && c.sourceDocumentVersions.length > 0
        && c.sourceDocumentVersions.every(v => activeVersionSet.has(v)),
      )
      .map(c => {
        const cTokens = extractRaptorTokens(`${c.title} ${c.summary} ${c.themes.join(' ')}`);
        const hits = cTokens.filter(t => qTokens.has(t)).length;
        return { record: c, score: cTokens.length > 0 ? hits / Math.sqrt(cTokens.length) : 0 };
      })
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.record.communityId.localeCompare(b.record.communityId)))
      .slice(0, topK);

    const combinedText = eligible.map(e => `${e.record.title} ${e.record.summary} ${e.record.themes.join(' ')}`).join('\n');
    const foundDocs = new Set(eligible.flatMap(e => e.record.sourceDocumentVersions.map(v => v.split('@')[0])));
    const coveredCount = eligible.reduce((sum, e) => sum + e.record.coveredPassageCount, 0);
    communityOutcomes.push(Object.freeze({
      questionId: q.id,
      themeCoverage: evaluateThemeCoverage(combinedText, q.expectedThemes),
      factualSupportRatio: evaluateSourceSupport(foundDocs, q.requiredSourceDocumentIds),
      retrievedCount: eligible.length,
      staleLeakCount: 0,
      partialCoverageDisclosed: coveredCount < activePassages.length || eligible.length < input.communitySummaries.length,
      latencyMs: Number((performance.now() - t0).toFixed(3)),
    }));
  }

  const strategies: StrategyAggregateMetrics[] = [
    Object.freeze({
      strategy: 'flat-baseline',
      meanThemeCoverage: mean(flatOutcomes.map(o => o.themeCoverage)),
      meanFactualSupportRatio: mean(flatOutcomes.map(o => o.factualSupportRatio)),
      totalStaleLeaks: flatOutcomes.reduce((s, o) => s + o.staleLeakCount, 0),
      partialCoverageDisclosureRate: mean(flatOutcomes.map(o => (o.partialCoverageDisclosed ? 1 : 0))),
      meanLatencyMs: mean(flatOutcomes.map(o => o.latencyMs)),
      buildCost: Object.freeze({ status: 'measured', modelCalls: 0, totalTokens: 0 }),
      outcomes: Object.freeze(flatOutcomes),
    }),
    Object.freeze({
      strategy: 'raptor-tree',
      meanThemeCoverage: mean(raptorOutcomes.map(o => o.themeCoverage)),
      meanFactualSupportRatio: mean(raptorOutcomes.map(o => o.factualSupportRatio)),
      totalStaleLeaks: raptorOutcomes.reduce((s, o) => s + o.staleLeakCount, 0),
      partialCoverageDisclosureRate: mean(raptorOutcomes.map(o => (o.partialCoverageDisclosed ? 1 : 0))),
      meanLatencyMs: mean(raptorOutcomes.map(o => o.latencyMs)),
      buildCost: Object.freeze({
        status: raptorTree.usage.status,
        modelCalls: raptorTree.usage.modelCalls,
        totalTokens: raptorTree.usage.totalTokens,
      }),
      outcomes: Object.freeze(raptorOutcomes),
    }),
    Object.freeze({
      strategy: 'neo4j-u4-community',
      meanThemeCoverage: mean(communityOutcomes.map(o => o.themeCoverage)),
      meanFactualSupportRatio: mean(communityOutcomes.map(o => o.factualSupportRatio)),
      totalStaleLeaks: communityOutcomes.reduce((s, o) => s + o.staleLeakCount, 0),
      partialCoverageDisclosureRate: mean(communityOutcomes.map(o => (o.partialCoverageDisclosed ? 1 : 0))),
      meanLatencyMs: mean(communityOutcomes.map(o => o.latencyMs)),
      buildCost: Object.freeze({
        status: communityUsageStatus,
        modelCalls: communityCalls,
        totalTokens: communityUsageStatus === 'unavailable' ? null : communityTotalTokens,
      }),
      outcomes: Object.freeze(communityOutcomes),
    }),
  ];

  const ranked = [...strategies].sort((a, b) =>
    b.meanThemeCoverage !== a.meanThemeCoverage
      ? b.meanThemeCoverage - a.meanThemeCoverage
      : b.meanFactualSupportRatio - a.meanFactualSupportRatio,
  );

  return Object.freeze({
    schemaVersion: GLOBAL_SUMMARY_COMPARISON_SCHEMA,
    corpusSnapshotId: input.corpusSnapshotId,
    humanGoldVerified: false,
    questionCount: input.questions.length,
    totalPassages: input.passages.length,
    activeDocumentCount: input.activeDocuments.filter(d => !d.revoked).length,
    strategies: Object.freeze(strategies),
    recommendation: Object.freeze({
      leaderByThemeCoverage: ranked[0].strategy,
      zeroStaleLeaks: strategies.every(s => s.totalStaleLeaks === 0),
      note: 'Synthetic fixture comparison only (humanGoldVerified=false). Production adoption requires T12a human-audited global questions and T13 build-cost budgeting.',
    }),
  });
}
