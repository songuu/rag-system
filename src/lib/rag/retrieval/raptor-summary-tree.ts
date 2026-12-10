import { createHash } from 'node:crypto';
import type { RagRetrievalScope, RagTrustLevel } from '../../security/retrieval-scope';

export const RAPTOR_SUMMARY_SCHEMA_VERSION = 'raptor-summary-tree/v1' as const;

const TRUST_RANK: Record<RagTrustLevel, number> = {
  quarantined: 0,
  external: 1,
  reviewed: 2,
  trusted: 3,
};

const HARD_LIMITS = Object.freeze({
  maxDepth: 3,
  maxPassages: 256,
  maxClusterSize: 12,
  minClusterSize: 2,
  maxSummaryNodes: 64,
  maxModelCalls: 32,
  maxSummaryChars: 2400,
  maxRetrievedNodes: 16,
});

export interface RaptorSourcePassage {
  readonly passageId: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly documentId: string;
  readonly documentVersion: string;
  readonly source: string;
  readonly content: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly trustLevel: RagTrustLevel;
  readonly embedding?: readonly number[];
}

export interface RaptorUsageSample {
  readonly status: 'measured' | 'partial' | 'unavailable';
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
}

export interface RaptorClusterSummarizer {
  summarize(input: {
    readonly depth: number;
    readonly clusterIndex: number;
    readonly items: readonly { readonly id: string; readonly source: string; readonly text: string }[];
    readonly maxSummaryChars: number;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly summary: string;
    readonly themes?: readonly string[];
    readonly usage?: RaptorUsageSample;
  }>;
}

export interface RaptorSummaryNode {
  readonly nodeId: string;
  readonly depth: number;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly childIds: readonly string[];
  readonly sourcePassageIds: readonly string[];
  readonly sourceDocumentIds: readonly string[];
  readonly sourceDocumentVersions: readonly string[];
  readonly trustLevel: RagTrustLevel;
  readonly summary: string;
  readonly themes: readonly string[];
  readonly contentHash: string;
  readonly coverageRatio: number;
  readonly truncated: boolean;
}

export interface RaptorUsageLedgerSummary {
  readonly status: 'measured' | 'partial' | 'unavailable';
  readonly modelCalls: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
}

export interface RaptorSummaryTree {
  readonly schemaVersion: typeof RAPTOR_SUMMARY_SCHEMA_VERSION;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly depthReached: number;
  readonly totalPassages: number;
  readonly coveredPassages: number;
  readonly coverageRatio: number;
  readonly truncated: boolean;
  readonly stopReason: 'complete' | 'max_depth' | 'max_nodes' | 'max_model_calls' | 'cancelled';
  readonly nodes: readonly RaptorSummaryNode[];
  readonly usage: RaptorUsageLedgerSummary;
}

export interface RaptorBuildOptions {
  readonly maxDepth?: number;
  readonly maxClusterSize?: number;
  readonly maxSummaryNodes?: number;
  readonly maxModelCalls?: number;
  readonly maxSummaryChars?: number;
  readonly signal?: AbortSignal;
}

export interface RaptorActiveDocumentVersion {
  readonly documentId: string;
  readonly documentVersion: string;
  readonly revoked?: boolean;
}

export interface RaptorRetrievalResult {
  readonly nodes: readonly (RaptorSummaryNode & { readonly score: number })[];
  readonly filteredOutCount: number;
  readonly staleFilteredCount: number;
  readonly scopeFilteredCount: number;
  readonly effectiveCoverageRatio: number;
  readonly coverageDisclosedAsPartial: boolean;
}

export class RaptorSummaryError extends Error {
  readonly code: 'RAPTOR_INVALID_INPUT' | 'RAPTOR_SCOPE_MISMATCH' | 'RAPTOR_CANCELLED' | 'RAPTOR_SUMMARIZER_FAILED';
  constructor(code: RaptorSummaryError['code'], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RaptorSummaryError';
    this.code = code;
  }
}

function sha256(value: string): string {
  return 'sha256:' + createHash('sha256').update(value, 'utf8').digest('hex');
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RaptorSummaryError('RAPTOR_INVALID_INPUT', `Option value must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function extractRaptorTokens(text: string): string[] {
  const normalized = text.toLowerCase();
  const tokens: string[] = [];
  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9_-]{1,31}|[\u4e00-\u9fff]{2,}/g)) {
    const token = match[0];
    if (/^[\u4e00-\u9fff]+$/.test(token) && token.length > 2) {
      for (let i = 0; i < token.length - 1; i += 1) {
        tokens.push(token.slice(i, i + 2));
      }
    } else {
      tokens.push(token);
    }
  }
  return tokens;
}

function lexicalSimilarity(aTokens: readonly string[], bTokens: readonly string[]): number {
  if (aTokens.length === 0 || bTokens.length === 0) return 0;
  const setA = new Set(aTokens);
  const setB = new Set(bTokens);
  let overlap = 0;
  for (const token of setA) {
    if (setB.has(token)) overlap += 1;
  }
  return overlap / Math.sqrt(setA.size * setB.size);
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function strictestTrust(levels: readonly RagTrustLevel[]): RagTrustLevel {
  let strictest: RagTrustLevel = 'trusted';
  for (const level of levels) {
    if (TRUST_RANK[level] < TRUST_RANK[strictest]) {
      strictest = level;
    }
  }
  return strictest;
}

function aggregateUsage(samples: readonly (RaptorUsageSample | undefined)[], modelCalls: number): RaptorUsageLedgerSummary {
  if (modelCalls === 0) {
    return Object.freeze({ status: 'measured', modelCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  }
  let measuredCount = 0;
  let inputSum = 0;
  let outputSum = 0;
  for (const sample of samples) {
    if (
      sample
      && sample.status === 'measured'
      && typeof sample.inputTokens === 'number'
      && Number.isFinite(sample.inputTokens)
      && sample.inputTokens >= 0
      && typeof sample.outputTokens === 'number'
      && Number.isFinite(sample.outputTokens)
      && sample.outputTokens >= 0
    ) {
      measuredCount += 1;
      inputSum += sample.inputTokens;
      outputSum += sample.outputTokens;
    }
  }
  if (measuredCount === 0) {
    return Object.freeze({ status: 'unavailable', modelCalls, inputTokens: null, outputTokens: null, totalTokens: null });
  }
  if (measuredCount < modelCalls) {
    return Object.freeze({
      status: 'partial',
      modelCalls,
      inputTokens: inputSum,
      outputTokens: outputSum,
      totalTokens: inputSum + outputSum,
    });
  }
  return Object.freeze({
    status: 'measured',
    modelCalls,
    inputTokens: inputSum,
    outputTokens: outputSum,
    totalTokens: inputSum + outputSum,
  });
}

interface WorkingItem {
  readonly id: string;
  readonly source: string;
  readonly text: string;
  readonly tokens: readonly string[];
  readonly embedding?: readonly number[];
  readonly sourcePassageIds: readonly string[];
  readonly sourceDocumentIds: readonly string[];
  readonly sourceDocumentVersions: readonly string[];
  readonly trustLevel: RagTrustLevel;
}

function clusterDeterministically(items: readonly WorkingItem[], maxClusterSize: number): WorkingItem[][] {
  if (items.length === 0) return [];
  if (items.length <= maxClusterSize) return [[...items]];

  const sorted = [...items].sort((a, b) => a.id.localeCompare(b.id));
  const used = new Set<number>();
  const clusters: WorkingItem[][] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    if (used.has(i)) continue;
    used.add(i);
    const seed = sorted[i];
    const scored: { index: number; score: number }[] = [];
    for (let j = i + 1; j < sorted.length; j += 1) {
      if (used.has(j)) continue;
      const candidate = sorted[j];
      const sim = seed.embedding && candidate.embedding
        ? cosineSimilarity(seed.embedding, candidate.embedding)
        : lexicalSimilarity(seed.tokens, candidate.tokens);
      scored.push({ index: j, score: sim });
    }
    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : sorted[a.index].id.localeCompare(sorted[b.index].id)));
    const group: WorkingItem[] = [seed];
    for (const entry of scored) {
      if (group.length >= maxClusterSize) break;
      used.add(entry.index);
      group.push(sorted[entry.index]);
    }
    clusters.push(group);
  }
  return clusters;
}

/**
 * Builds a bounded, scope-verified RAPTOR hierarchical summary tree.
 * Every summary node preserves exact source document versions and strictest child trust level.
 */
export async function buildRaptorSummaryTree(
  passages: readonly RaptorSourcePassage[],
  scope: RagRetrievalScope,
  summarizer: RaptorClusterSummarizer,
  options: RaptorBuildOptions = {},
): Promise<RaptorSummaryTree> {
  if (!scope || !scope.enforceIsolation || !scope.tenantId || !scope.corpusId) {
    throw new RaptorSummaryError('RAPTOR_SCOPE_MISMATCH', 'Isolated tenant/corpus scope is required.');
  }
  if (!Array.isArray(passages) || passages.length === 0) {
    throw new RaptorSummaryError('RAPTOR_INVALID_INPUT', 'At least one passage is required to build a summary tree.');
  }
  if (passages.length > HARD_LIMITS.maxPassages) {
    throw new RaptorSummaryError('RAPTOR_INVALID_INPUT', `Passage count exceeds hard limit (${HARD_LIMITS.maxPassages}).`);
  }

  const maxDepth = clampInt(options.maxDepth, 2, 1, HARD_LIMITS.maxDepth);
  const maxClusterSize = clampInt(options.maxClusterSize, 4, HARD_LIMITS.minClusterSize, HARD_LIMITS.maxClusterSize);
  const maxSummaryNodes = clampInt(options.maxSummaryNodes, 32, 1, HARD_LIMITS.maxSummaryNodes);
  const maxModelCalls = clampInt(options.maxModelCalls, 16, 1, HARD_LIMITS.maxModelCalls);
  const maxSummaryChars = clampInt(options.maxSummaryChars, 1200, 64, HARD_LIMITS.maxSummaryChars);

  const allowedTrust = new Set(scope.allowedTrustLevels);
  const seenPassageIds = new Set<string>();
  const leafItems: WorkingItem[] = [];

  for (const passage of passages) {
    if (passage.tenantId !== scope.tenantId || passage.corpusId !== scope.corpusId) {
      throw new RaptorSummaryError('RAPTOR_SCOPE_MISMATCH', 'Passage scope does not match requested tenant/corpus.');
    }
    if (!allowedTrust.has(passage.trustLevel)) {
      throw new RaptorSummaryError('RAPTOR_SCOPE_MISMATCH', 'Passage trust level is not allowed by scope.');
    }
    if (!passage.passageId || !passage.documentId || !passage.documentVersion || !passage.content.trim()) {
      throw new RaptorSummaryError('RAPTOR_INVALID_INPUT', 'Passage identity and non-empty content are required.');
    }
    if (seenPassageIds.has(passage.passageId)) {
      throw new RaptorSummaryError('RAPTOR_INVALID_INPUT', `Duplicate passageId detected: ${passage.passageId}.`);
    }
    seenPassageIds.add(passage.passageId);
    leafItems.push({
      id: passage.passageId,
      source: passage.source,
      text: passage.content,
      tokens: extractRaptorTokens(passage.content),
      embedding: passage.embedding,
      sourcePassageIds: [passage.passageId],
      sourceDocumentIds: [passage.documentId],
      sourceDocumentVersions: [`${passage.documentId}@${passage.documentVersion}`],
      trustLevel: passage.trustLevel,
    });
  }

  const allNodes: RaptorSummaryNode[] = [];
  const usageSamples: (RaptorUsageSample | undefined)[] = [];
  let modelCalls = 0;
  let currentLevel: WorkingItem[] = leafItems;
  let depthReached = 0;
  let stopReason: RaptorSummaryTree['stopReason'] = 'complete';
  const coveredPassageIds = new Set<string>();

  for (let depth = 1; depth <= maxDepth; depth += 1) {
    if (options.signal?.aborted) {
      stopReason = 'cancelled';
      break;
    }
    const clusters = clusterDeterministically(currentLevel, maxClusterSize);
    const nextLevel: WorkingItem[] = [];
    let halted = false;

    for (let clusterIndex = 0; clusterIndex < clusters.length; clusterIndex += 1) {
      if (options.signal?.aborted) {
        stopReason = 'cancelled';
        halted = true;
        break;
      }
      if (allNodes.length >= maxSummaryNodes) {
        stopReason = 'max_nodes';
        halted = true;
        break;
      }
      if (modelCalls >= maxModelCalls) {
        stopReason = 'max_model_calls';
        halted = true;
        break;
      }

      const cluster = clusters[clusterIndex];
      modelCalls += 1;
      let summaryOutput: Awaited<ReturnType<RaptorClusterSummarizer['summarize']>>;
      try {
        summaryOutput = await summarizer.summarize({
          depth,
          clusterIndex,
          items: cluster.map(item => ({ id: item.id, source: item.source, text: item.text })),
          maxSummaryChars,
          signal: options.signal,
        });
      } catch (cause) {
        if (options.signal?.aborted) {
          stopReason = 'cancelled';
          halted = true;
          break;
        }
        throw new RaptorSummaryError('RAPTOR_SUMMARIZER_FAILED', 'Cluster summarization failed.', { cause });
      }
      usageSamples.push(summaryOutput.usage);

      const rawSummary = (summaryOutput.summary || '').trim();
      if (!rawSummary) {
        throw new RaptorSummaryError('RAPTOR_SUMMARIZER_FAILED', 'Summarizer returned an empty summary.');
      }
      const truncated = rawSummary.length > maxSummaryChars;
      const summary = truncated ? rawSummary.slice(0, maxSummaryChars) : rawSummary;

      const sourcePassageIds = Array.from(new Set(cluster.flatMap(item => item.sourcePassageIds))).sort();
      const sourceDocumentIds = Array.from(new Set(cluster.flatMap(item => item.sourceDocumentIds))).sort();
      const sourceDocumentVersions = Array.from(new Set(cluster.flatMap(item => item.sourceDocumentVersions))).sort();
      const trustLevel = strictestTrust(cluster.map(item => item.trustLevel));
      const childIds = cluster.map(item => item.id).sort();
      const contentHash = sha256(summary);
      const nodeId = `raptor:d${depth}:${sha256(childIds.join('|') + ':' + contentHash).slice(7, 23)}`;
      const themes = Array.from(new Set((summaryOutput.themes ?? []).map(t => t.trim()).filter(Boolean))).slice(0, 12);

      for (const pid of sourcePassageIds) coveredPassageIds.add(pid);

      const node: RaptorSummaryNode = Object.freeze({
        nodeId,
        depth,
        tenantId: scope.tenantId,
        corpusId: scope.corpusId,
        childIds: Object.freeze(childIds),
        sourcePassageIds: Object.freeze(sourcePassageIds),
        sourceDocumentIds: Object.freeze(sourceDocumentIds),
        sourceDocumentVersions: Object.freeze(sourceDocumentVersions),
        trustLevel,
        summary,
        themes: Object.freeze(themes),
        contentHash,
        coverageRatio: sourcePassageIds.length / leafItems.length,
        truncated,
      });
      allNodes.push(node);
      depthReached = depth;
      nextLevel.push({
        id: nodeId,
        source: `raptor:d${depth}`,
        text: summary,
        tokens: extractRaptorTokens(summary),
        sourcePassageIds,
        sourceDocumentIds,
        sourceDocumentVersions,
        trustLevel,
      });
    }

    if (halted) break;
    currentLevel = nextLevel;
    if (currentLevel.length <= 1) {
      stopReason = 'complete';
      break;
    }
    if (depth === maxDepth) {
      stopReason = 'max_depth';
    }
  }

  const coverageRatio = coveredPassageIds.size / leafItems.length;
  const truncated = stopReason !== 'complete' || coveredPassageIds.size < leafItems.length || allNodes.some(n => n.truncated);

  return Object.freeze({
    schemaVersion: RAPTOR_SUMMARY_SCHEMA_VERSION,
    tenantId: scope.tenantId,
    corpusId: scope.corpusId,
    depthReached,
    totalPassages: leafItems.length,
    coveredPassages: coveredPassageIds.size,
    coverageRatio,
    truncated,
    stopReason,
    nodes: Object.freeze(allNodes),
    usage: aggregateUsage(usageSamples, modelCalls),
  });
}

/**
 * Retrieves scope-safe, non-revoked RAPTOR summary nodes for a global query.
 * Any summary node referencing a revoked or superseded document version is rejected (fail-closed).
 */
export function retrieveRaptorSummaries(
  tree: RaptorSummaryTree,
  input: {
    readonly query: string;
    readonly scope: RagRetrievalScope;
    readonly activeDocuments: readonly RaptorActiveDocumentVersion[];
    readonly topK?: number;
  },
): RaptorRetrievalResult {
  if (!input.scope || !input.scope.enforceIsolation) {
    throw new RaptorSummaryError('RAPTOR_SCOPE_MISMATCH', 'Isolated scope is required for RAPTOR retrieval.');
  }
  const topK = clampInt(input.topK, 5, 1, HARD_LIMITS.maxRetrievedNodes);
  const queryTokens = extractRaptorTokens(input.query);
  const allowedTrust = new Set(input.scope.allowedTrustLevels);

  const activeVersionSet = new Set<string>();
  for (const doc of input.activeDocuments) {
    if (!doc.revoked && doc.documentId && doc.documentVersion) {
      activeVersionSet.add(`${doc.documentId}@${doc.documentVersion}`);
    }
  }

  let scopeFilteredCount = 0;
  let staleFilteredCount = 0;
  const eligible: (RaptorSummaryNode & { readonly score: number })[] = [];

  for (const node of tree.nodes) {
    if (node.tenantId !== input.scope.tenantId || node.corpusId !== input.scope.corpusId || !allowedTrust.has(node.trustLevel)) {
      scopeFilteredCount += 1;
      continue;
    }
    const allVersionsActive = node.sourceDocumentVersions.length > 0
      && node.sourceDocumentVersions.every(versionKey => activeVersionSet.has(versionKey));
    if (!allVersionsActive) {
      staleFilteredCount += 1;
      continue;
    }
    const textTokens = extractRaptorTokens(node.summary + ' ' + node.themes.join(' '));
    const lexical = lexicalSimilarity(queryTokens, textTokens);
    const depthBoost = 1 + (node.depth - 1) * 0.1;
    const score = Number((lexical * depthBoost).toFixed(6));
    eligible.push(Object.freeze({ ...node, score }));
  }

  eligible.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.depth !== a.depth ? b.depth - a.depth : a.nodeId.localeCompare(b.nodeId)));
  const selected = eligible.slice(0, topK);
  const coveredPassages = new Set<string>();
  for (const node of selected) {
    for (const pid of node.sourcePassageIds) coveredPassages.add(pid);
  }
  const effectiveCoverageRatio = tree.totalPassages > 0 ? coveredPassages.size / tree.totalPassages : 0;

  return Object.freeze({
    nodes: Object.freeze(selected),
    filteredOutCount: scopeFilteredCount + staleFilteredCount,
    staleFilteredCount,
    scopeFilteredCount,
    effectiveCoverageRatio,
    coverageDisclosedAsPartial: effectiveCoverageRatio < 1 || tree.truncated || staleFilteredCount > 0,
  });
}
