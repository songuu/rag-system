import type { RagEvidence } from '../rag/core/types';

export type PublicationCandidateStageId = 'dense' | 'lexical' | 'fusion' | 'parent-dedup' | 'rerank' | 'context';
export type PublicationCandidateDecision = 'retained' | 'threshold' | 'top-k' | 'zero-weight' | 'parent-duplicate' | 'context-budget' | 'context-truncated';
export interface PublicationCandidateStageRow {
  documentId: string; documentVersion: string | null; generation: string | null; chunkId: string; score: number | null; decision: PublicationCandidateDecision;
}
export interface PublicationCandidateStage {
  stage: PublicationCandidateStageId;
  status: 'completed' | 'disabled' | 'empty';
  scoreKind: 'cosine' | 'bm25' | 'rrf' | 'weighted' | 'retrieval' | 'provider-relevance' | 'context-selection';
  totalCount: number; retainedCount: number; omittedCount: number;
  candidates: Array<PublicationCandidateStageRow & { position: number }>;
}
export const PUBLICATION_STAGE_DISPLAY_LIMIT = 50;

/** Diagnostic projection only: copy explicit scalars, never provider bodies or metadata. */
export function createPublicationCandidateStage(stage: PublicationCandidateStageId, status: PublicationCandidateStage['status'],
  scoreKind: PublicationCandidateStage['scoreKind'], rows: readonly PublicationCandidateStageRow[]): PublicationCandidateStage {
  return { stage, status, scoreKind, totalCount: rows.length,
    retainedCount: rows.reduce((count, row) => count + Number(row.decision === 'retained' || row.decision === 'context-truncated'), 0),
    omittedCount: Math.max(0, rows.length - PUBLICATION_STAGE_DISPLAY_LIMIT),
    candidates: rows.slice(0, PUBLICATION_STAGE_DISPLAY_LIMIT).map((row, index) => ({
      documentId: row.documentId, documentVersion: row.documentVersion, generation: row.generation, chunkId: row.chunkId,
      score: row.score, decision: row.decision, position: index + 1,
    })) };
}

/** Raw rankers have no version authority. Bind displayed rows to the same issued view as retrieval. */
export function bindPublicationCandidateStageVersions(stages: readonly PublicationCandidateStage[],
  documents: readonly { documentId: string; generation: string; contentVersion: string }[]): PublicationCandidateStage[] {
  const versions = new Map<string, string>();
  for (const document of documents) {
    const key = JSON.stringify([document.documentId, document.generation]);
    if (versions.has(key)) throw new Error('Duplicate publication diagnostic identity.');
    versions.set(key, document.contentVersion);
  }
  return stages.map(stage => ({ ...stage, candidates: stage.candidates.map(row => {
    const version = versions.get(JSON.stringify([row.documentId, row.generation]));
    if (!version || row.documentVersion !== null && row.documentVersion !== version) throw new Error('Publication diagnostic version differs from its issued view.');
    return { ...row, documentVersion: version };
  }) }));
}

type SelectionEvidence = Pick<RagEvidence, 'id' | 'documentId' | 'documentVersion' | 'retrievalScore' | 'metadata' | 'content'>;
function generation(item: SelectionEvidence): string | null {
  return typeof item.metadata?.publicationGeneration === 'string' ? item.metadata.publicationGeneration : null;
}
function identity(item: SelectionEvidence): string {
  return JSON.stringify([item.documentId, item.documentVersion, generation(item), item.id]);
}
export function createPublicationSelectionStage(stage: 'parent-dedup' | 'context', before: readonly SelectionEvidence[],
  after: readonly SelectionEvidence[]): PublicationCandidateStage {
  const retained = new Map(after.map(item => [identity(item), item]));
  return createPublicationCandidateStage(stage, before.length ? 'completed' : 'empty', stage === 'context' ? 'context-selection' : 'retrieval',
    before.map(item => ({ documentId: item.documentId, documentVersion: item.documentVersion, generation: generation(item), chunkId: item.id,
      score: stage === 'context' ? null : item.retrievalScore ?? null,
      decision: retained.has(identity(item)) ? stage === 'context' && retained.get(identity(item))!.content !== item.content ? 'context-truncated' : 'retained'
        : stage === 'context' ? 'context-budget' : 'parent-duplicate' })));
}
