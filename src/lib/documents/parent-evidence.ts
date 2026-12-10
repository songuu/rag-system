import { createHash } from 'node:crypto';
import type { RagEvidence } from '../rag/core/types';

/** Ranking already selected the children. Retain its first representative of
 * each complete parent contract so repeated parents do not consume context. */
export function deduplicateParentEvidence<T extends RagEvidence>(ranked: readonly T[]): T[] {
  const seen = new Set<string>();
  return ranked.filter(evidence => {
    const key = parentEvidenceKey(evidence);
    if (key === undefined) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parentEvidenceKey(evidence: RagEvidence): string | undefined {
  const metadata = evidence.metadata;
  if (!metadata || metadata.chunkProfile !== 'parent-child'
    || typeof metadata.parentId !== 'string' || !/^parent-[a-f0-9]{64}$/.test(metadata.parentId)
    || !offset(metadata.startOffset) || !offset(metadata.endOffset)
    || metadata.endOffset <= metadata.startOffset
    || typeof evidence.content !== 'string' || !evidence.content.trim()
    || [evidence.tenantId, evidence.corpusId, evidence.documentId, evidence.documentVersion]
      .some(value => typeof value !== 'string' || !value.trim())) return undefined;
  // A contradictory public range is an incomplete contract, even when its
  // metadata happens to match another hit. Keep it for downstream validation.
  if (evidence.startOffset !== undefined && evidence.startOffset !== metadata.startOffset
    || evidence.endOffset !== undefined && evidence.endOffset !== metadata.endOffset) return undefined;
  const generation = metadata.publicationGeneration;
  if (generation !== undefined && (typeof generation !== 'string' || !/^[1-9][0-9]*$/.test(generation))) return undefined;
  return JSON.stringify([evidence.tenantId, evidence.corpusId, evidence.documentId, evidence.documentVersion,
    generation ?? null, evidence.trustLevel, metadata.parentId, metadata.startOffset, metadata.endOffset,
    createHash('sha256').update(evidence.content, 'utf8').digest('hex')]);
}

function offset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
