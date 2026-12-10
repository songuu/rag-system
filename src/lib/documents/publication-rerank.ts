import type { RagEvidence } from '../rag/core/types';
import { observeProviderInvocation } from '../rag/core/provider-usage-observer';
import { buildReranker, type RerankerProvider, type RerankerProviderId } from '../rag/retrieval/rerank-providers';
import { createPublicationCandidateStage, type PublicationCandidateStage } from './publication-candidate-stages';
import { resolveVerifiedPublicationReranker, recordVerifiedRerankEmpty } from './publication-rerank-identity';

export const PUBLICATION_RERANK_LIMITS = Object.freeze({ candidates: 50, documentBytes: 32768,
  totalBytes: 262144, queryBytes: 8000, timeoutMs: 8000 });
export interface PublicationRerankDiagnostics {
  status: 'completed' | 'empty'; provider: string; model: string; candidateCount: number; returnedCount: number;
  scoreKind: 'provider-relevance';
  beforeEvidenceIds: string[]; afterEvidenceIds: string[];
  threshold?: { stage: 'rerank'; value: number; rejectedCount: number };
}
export class PublicationRerankUnavailableError extends Error {
  readonly code = 'PUBLICATION_RERANK_UNAVAILABLE';
  constructor() { super('Published document reranking is unavailable.'); this.name = 'PublicationRerankUnavailableError'; }
}

/** The administrator chooses an admitted identity; credentials and URLs stay server-owned. */
export function resolvePublicationReranker(config: { enabled: boolean; provider?: string; model?: string },
  env: Record<string, string | undefined>): RerankerProvider | undefined {
  const verified = resolveVerifiedPublicationReranker(config);
  if (!config.enabled) return undefined;
  if (!['siliconflow', 'cohere', 'voyage'].includes(config.provider ?? '')
    || config.provider !== env.RERANK_PROVIDER || !config.model || config.model !== env.RERANK_MODEL) {
    throw new PublicationRerankUnavailableError();
  }
  if (verified) return verified;
  try {
    return buildReranker(config.provider as RerankerProviderId, env);
  } catch { throw new PublicationRerankUnavailableError(); }
}

/** A complete permutation is required: partial or failed reranking never silently changes recall. */
export async function rerankPublicationEvidence(input: readonly RagEvidence[], query: string, topK: number,
  provider: RerankerProvider, options: { signal?: AbortSignal; timeoutMs?: number; minimumScore?: number } = {}): Promise<{
    evidence: RagEvidence[]; diagnostics: PublicationRerankDiagnostics; candidateStage: PublicationCandidateStage;
  }> {
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? PUBLICATION_RERANK_LIMITS.timeoutMs;
  const minimumScore = options.minimumScore;
  if (!Number.isSafeInteger(topK) || topK < 1 || topK > 50 || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < 1 || timeoutMs > PUBLICATION_RERANK_LIMITS.timeoutMs
    || typeof query !== 'string' || !query.trim() || Buffer.byteLength(query) > PUBLICATION_RERANK_LIMITS.queryBytes
    || input.length > PUBLICATION_RERANK_LIMITS.candidates
    || minimumScore !== undefined && (typeof minimumScore !== 'number' || !Number.isFinite(minimumScore))) throw new PublicationRerankUnavailableError();
  // Snapshot before the first await. Opaque positional IDs prevent cross-document chunk ID collisions.
  const evidence = input.map(item => ({ ...item }));
  let total = 0;
  const documents = evidence.map((item, index) => {
    if (typeof item.content !== 'string' || !item.content.trim()) throw new PublicationRerankUnavailableError();
    const bytes = Buffer.byteLength(item.content);
    total += bytes;
    if (bytes > PUBLICATION_RERANK_LIMITS.documentBytes || total > PUBLICATION_RERANK_LIMITS.totalBytes)
      throw new PublicationRerankUnavailableError();
    return { id: `candidate-${index}`, content: item.content };
  });
  const diagnostics = (status: PublicationRerankDiagnostics['status'], afterEvidenceIds: string[], rejectedCount = 0): PublicationRerankDiagnostics => ({
    status, provider: provider.name, model: provider.model, candidateCount: evidence.length, returnedCount: afterEvidenceIds.length, scoreKind: 'provider-relevance',
    beforeEvidenceIds: evidence.map(item => item.id), afterEvidenceIds,
    ...(minimumScore === undefined ? {} : { threshold: { stage: 'rerank', value: minimumScore, rejectedCount } }),
  });
  if (!documents.length) {
    recordVerifiedRerankEmpty(provider, query);
    return { evidence: [], diagnostics: diagnostics('empty', []),
      candidateStage: createPublicationCandidateStage('rerank', 'empty', 'provider-relevance', []) };
  }
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
  let onAbort: (() => void) | undefined;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(new PublicationRerankUnavailableError());
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    const rows = await Promise.race([cancelled, observeProviderInvocation('rerank', () =>
      provider.rerank(query, documents.map(item => ({ ...item })), documents.length, { signal }))]);
    if (signal.aborted || performance.now() >= deadline || !Array.isArray(rows) || rows.length !== documents.length)
      throw new PublicationRerankUnavailableError();
    const seen = new Set<number>();
    const ranked = rows.map(row => {
      const index = row?.originalIndex;
      if (!Number.isSafeInteger(index) || index < 0 || index >= documents.length || seen.has(index)
        || row.id !== documents[index].id || row.content !== documents[index].content
        || typeof row.relevanceScore !== 'number' || !Number.isFinite(row.relevanceScore)) throw new PublicationRerankUnavailableError();
      seen.add(index);
      return { index, score: row.relevanceScore };
    }).sort((a, b) => b.score - a.score || a.index - b.index);
    const admitted = minimumScore === undefined ? ranked : ranked.filter(row => row.score >= minimumScore);
    const selected = admitted.slice(0, topK).map(row => ({ ...evidence[row.index], rerankScore: row.score }));
    const selectedIndices = new Set(admitted.slice(0, topK).map(row => row.index));
    const candidateStage = createPublicationCandidateStage('rerank', 'completed', 'provider-relevance', ranked.map(row => {
      const item = evidence[row.index], generation = item.metadata?.publicationGeneration;
      return { documentId: item.documentId, documentVersion: item.documentVersion,
        generation: typeof generation === 'string' ? generation : null, chunkId: item.id, score: row.score,
        decision: minimumScore !== undefined && row.score < minimumScore ? 'threshold' : selectedIndices.has(row.index) ? 'retained' : 'top-k' };
    }));
    return { evidence: selected, diagnostics: diagnostics('completed', selected.map(item => item.id), ranked.length - admitted.length), candidateStage };
  } catch {
    options.signal?.throwIfAborted();
    throw new PublicationRerankUnavailableError();
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
