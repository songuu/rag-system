import { parseDocument } from '../document-parser';
import { readPublicationSource, type PublicationView } from '../documents/publication-view';
import type { PostgresQueryClient } from '../postgres/client';
import type { RagRetrievalScope } from '../security/retrieval-scope';
import { createEvidenceId, ProgressiveSourceError, sha256, type SourceSpanEvidence } from './contracts';

export interface SourceRangeSelector {
  readonly query?: string;
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly maxCharacters: number;
}

export interface ReadSourceResult {
  readonly documentId: string;
  readonly documentVersion: string;
  readonly source: string;
  readonly sourceTextHash: string;
  readonly parserRevision: string;
  readonly spans: readonly SourceSpanEvidence[];
}

const parserRevision = 'builtin-document-parser/v1';

function checkedRange(start: number, end: number, length: number): void {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > length) {
    throw new ProgressiveSourceError('SOURCE_REQUEST_INVALID', 'Source range is invalid.', 400);
  }
}

function findRanges(content: string, query: string, maxCharacters: number): Array<{ start: number; end: number }> {
  const terms = sourceQueryTerms(query);
  const matches: Array<{ start: number; score: number }> = [];
  const lowered = content.toLocaleLowerCase();
  for (const term of terms) {
    let offset = 0;
    const needle = term.toLocaleLowerCase();
    while (offset < content.length && matches.length < 32) {
      const index = lowered.indexOf(needle, offset);
      if (index < 0) break;
      matches.push({ start: index, score: term.length });
      offset = index + Math.max(1, term.length);
    }
  }
  const unique = new Map<string, { start: number; end: number; score: number }>();
  for (const match of matches) {
    const start = Math.max(0, match.start - Math.floor(maxCharacters / 2));
    const end = Math.min(content.length, start + maxCharacters);
    const key = `${start}:${end}`;
    const previous = unique.get(key);
    if (!previous || previous.score < match.score) unique.set(key, { start, end, score: match.score });
  }
  return [...unique.values()].sort((a, b) => b.score - a.score || a.start - b.start).slice(0, 8)
    .map(({ start, end }) => ({ start, end }));
}

function sourceQueryTerms(query: string): string[] {
  const terms = new Set(query.trim().split(/\s+/u).filter(term => term.length > 1).slice(0, 12));
  const cjk = [...query].filter(char => /[\u3400-\u9fff]/u.test(char));
  for (let index = 0; index + 1 < cjk.length; index++) terms.add(cjk[index] + cjk[index + 1]);
  if (!terms.size) for (const char of cjk) terms.add(char);
  return [...terms].slice(0, 24);
}

function fallbackRange(content: string, maxCharacters: number): Array<{ start: number; end: number }> {
  return content.trim() ? [{ start: 0, end: Math.min(content.length, maxCharacters) }] : [];
}

export async function readPublishedSourceRanges(input: {
  view: PublicationView;
  scope: RagRetrievalScope;
  client: PostgresQueryClient;
  documentId: string;
  selector: SourceRangeSelector;
  signal?: AbortSignal;
}): Promise<ReadSourceResult> {
  input.signal?.throwIfAborted();
  const document = input.view.documents.find(item => item.documentId === input.documentId);
  if (!document) throw new ProgressiveSourceError('SOURCE_READ_UNAVAILABLE', 'Published source is unavailable.', 404);
  if (document.byteSize === null) {
    throw new ProgressiveSourceError('SOURCE_READ_UNAVAILABLE', 'Published source size is unavailable.', 422);
  }
  if (document.byteSize !== null && document.byteSize > 2 * 1024 * 1024) {
    throw new ProgressiveSourceError('SOURCE_BUDGET_EXCEEDED', 'The source exceeds the canary read budget.', 413);
  }
  const trustLevels = new Set(document.milvus.chunks.map(chunk => chunk.trustLevel));
  if (trustLevels.size !== 1 || !input.scope.allowedTrustLevels.includes([...trustLevels][0])) {
    throw new ProgressiveSourceError('SOURCE_READ_UNAVAILABLE', 'Published source trust is unavailable.', 403);
  }
  const trustLevel = [...trustLevels][0];
  const source = await readPublicationSource(input.view, document.documentId, input.scope, input.client);
  input.signal?.throwIfAborted();
  if (source.bytes.byteLength > 2 * 1024 * 1024) {
    throw new ProgressiveSourceError('SOURCE_BUDGET_EXCEEDED', 'The source exceeds the canary read budget.', 413);
  }
  const parsed = await parseDocument(source.bytes, source.originalName);
  const parsedDocument = parsed.document;
  if (!parsed.success || !parsedDocument || !parsedDocument.content) {
    throw new ProgressiveSourceError('SOURCE_READ_UNAVAILABLE', 'Published source could not be parsed.', 422);
  }
  const content = parsedDocument.content;
  const sourceTextHash = sha256(content);
  const start = input.selector.startOffset;
  const end = input.selector.endOffset;
  const ranges = start !== undefined || end !== undefined
    ? (() => { checkedRange(start ?? 0, end ?? content.length, content.length); return [{ start: start ?? 0, end: end ?? content.length }]; })()
    : input.selector.query ? findRanges(content, input.selector.query, input.selector.maxCharacters) : fallbackRange(content, input.selector.maxCharacters);
  const spans = ranges.map(range => {
    checkedRange(range.start, range.end, content.length);
    const span = content.slice(range.start, range.end);
    const evidence: SourceSpanEvidence = {
      id: createEvidenceId({ tenantId: input.scope.tenantId, corpusId: input.scope.corpusId, documentId: document.documentId,
        documentVersion: document.contentVersion, startOffset: range.start, endOffset: range.end, sourceTextHash }),
      tenantId: input.scope.tenantId, corpusId: input.scope.corpusId, documentId: document.documentId,
      documentVersion: document.contentVersion, source: document.originalName, content: span, sourceTextHash,
      parserRevision, startOffset: range.start, endOffset: range.end, trustLevel,
      laneId: 'progressive-source', metadata: Object.freeze({ contentType: document.contentType, sourceKind: document.sourceKind,
        byteSize: document.byteSize, sourceHash: document.rawDigest, parser: parsedDocument.metadata.parseMethod }),
    };
    return Object.freeze(evidence);
  });
  return Object.freeze({ documentId: document.documentId, documentVersion: document.contentVersion, source: document.originalName,
    sourceTextHash, parserRevision, spans: Object.freeze(spans) });
}
