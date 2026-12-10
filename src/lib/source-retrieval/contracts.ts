import { createHash } from 'node:crypto';

export const SOURCE_RETRIEVAL_VERSION = 'progressive-source/v1' as const;
export const SOURCE_RETRIEVAL_PROFILE = 'progressive-source/v1' as const;

export type SourceStopReason = 'sufficient' | 'no_gain' | 'budget' | 'source_changed' | 'unavailable';

export interface SourceNavigationDocument {
  documentId: string;
  documentVersion: string;
  tenantId: string;
  corpusId: string;
  source: string;
  contentType: string;
  byteSize: number | null;
  trustLevel: string;
  enabled: boolean;
  lifecycle: string;
  updatedAt?: string;
  validFrom?: string;
  validTo?: string;
  metadata?: Readonly<Record<string, unknown>>;
}

export interface NavigationCard {
  readonly documentId: string;
  readonly documentVersion: string;
  readonly source: string;
  readonly contentType: string;
  readonly trustLevel: string;
  readonly byteSize: number | null;
  readonly keywords: readonly string[];
  readonly validity: Readonly<{ from: string | null; to: string | null }>;
  readonly sourceDigest: string;
}

export interface SourceSpanEvidence {
  readonly id: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly documentId: string;
  readonly documentVersion: string;
  readonly source: string;
  readonly content: string;
  readonly sourceTextHash: string;
  readonly parserRevision: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly trustLevel: string;
  readonly laneId: 'progressive-source';
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface SourceNavigationBudget {
  readonly maxCards: number;
  readonly maxNavigationTokens: number;
  readonly maxDocuments: number;
  readonly maxSpans: number;
  readonly maxReadTokens: number;
  readonly maxSpanCharacters: number;
}

export const DEFAULT_SOURCE_NAVIGATION_BUDGET: Readonly<SourceNavigationBudget> = Object.freeze({
  maxCards: 12, maxNavigationTokens: 1200, maxDocuments: 4, maxSpans: 8, maxReadTokens: 12000, maxSpanCharacters: 8000,
});

export interface ProgressiveSourceRequest {
  question: string;
  history?: readonly { role: 'user' | 'assistant'; content: string }[];
  documentIds?: readonly string[];
  expectedDiscoveryEpoch?: string;
  budget?: Partial<SourceNavigationBudget>;
}

export interface ProgressiveSourceResult {
  readonly version: typeof SOURCE_RETRIEVAL_VERSION;
  readonly discoveryEpoch: string;
  readonly navigation: readonly NavigationCard[];
  readonly evidence: readonly SourceSpanEvidence[];
  readonly diagnostics: Readonly<{
    embeddingExecuted: false;
    documentsRead: number;
    spansRead: number;
    tokenEstimate: number;
    stopReason: SourceStopReason;
    coverage: 'source-range' | 'metadata-only' | 'unavailable';
    navigationTruncated: boolean;
    navigationDigest: string;
  }>;
}

export class ProgressiveSourceError extends Error {
  readonly code: 'SOURCE_PROFILE_UNAVAILABLE' | 'SOURCE_REQUEST_INVALID' | 'SOURCE_SCOPE_UNAVAILABLE'
    | 'SOURCE_EPOCH_CHANGED' | 'SOURCE_READ_UNAVAILABLE' | 'SOURCE_BUDGET_EXCEEDED';
  readonly status: number;
  constructor(code: ProgressiveSourceError['code'], message: string, status = 503) {
    super(message); this.name = 'ProgressiveSourceError'; this.code = code; this.status = status;
  }
}

export function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

export function estimateTokens(value: string): number { return Math.max(1, Math.ceil(value.length / 4)); }

export function assertDigest(value: string, field: string): void {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) throw new ProgressiveSourceError('SOURCE_REQUEST_INVALID', `${field} must be a sha256 digest.`, 400);
}

export function normalizeBudget(input?: Partial<SourceNavigationBudget>): SourceNavigationBudget {
  const merged = { ...DEFAULT_SOURCE_NAVIGATION_BUDGET, ...(input ?? {}) };
  const ranges: Array<[keyof SourceNavigationBudget, number, number]> = [
    ['maxCards', 1, 32], ['maxNavigationTokens', 128, 4000], ['maxDocuments', 1, 8],
    ['maxSpans', 1, 32], ['maxReadTokens', 256, 24000], ['maxSpanCharacters', 256, 20000],
  ];
  for (const [key, min, max] of ranges) {
    const value = merged[key];
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new ProgressiveSourceError('SOURCE_REQUEST_INVALID', `Invalid source budget ${key}.`, 400);
    }
  }
  return Object.freeze(merged);
}

export function validateRequest(input: ProgressiveSourceRequest): ProgressiveSourceRequest {
  if (!input || typeof input.question !== 'string' || !input.question.trim() || input.question.length > 2000) {
    throw new ProgressiveSourceError('SOURCE_REQUEST_INVALID', 'A bounded question is required.', 400);
  }
  if (input.history !== undefined && (!Array.isArray(input.history) || input.history.length > 8 || input.history.some(item =>
    !item || (item.role !== 'user' && item.role !== 'assistant') || typeof item.content !== 'string' || !item.content.trim() || item.content.length > 1000))) {
    throw new ProgressiveSourceError('SOURCE_REQUEST_INVALID', 'Conversation history is invalid.', 400);
  }
  if (input.documentIds !== undefined && (!Array.isArray(input.documentIds) || input.documentIds.length > 8 || input.documentIds.some(id =>
    typeof id !== 'string' || !id.trim() || id.length > 256))) {
    throw new ProgressiveSourceError('SOURCE_REQUEST_INVALID', 'Document selection is invalid.', 400);
  }
  if (input.expectedDiscoveryEpoch !== undefined) assertDigest(input.expectedDiscoveryEpoch, 'expectedDiscoveryEpoch');
  return Object.freeze({
    question: input.question.trim(),
    ...(input.history === undefined ? {} : { history: Object.freeze(input.history.map(item => Object.freeze({ ...item }))) }),
    ...(input.documentIds === undefined ? {} : { documentIds: Object.freeze([...new Set(input.documentIds)]) }),
    ...(input.expectedDiscoveryEpoch === undefined ? {} : { expectedDiscoveryEpoch: input.expectedDiscoveryEpoch }),
    ...(input.budget === undefined ? {} : { budget: normalizeBudget(input.budget) }),
  });
}

export function createEvidenceId(input: Pick<SourceSpanEvidence, 'tenantId' | 'corpusId' | 'documentId' | 'documentVersion' | 'startOffset' | 'endOffset' | 'sourceTextHash'>): string {
  return `source-span:${sha256(JSON.stringify([
    SOURCE_RETRIEVAL_VERSION, input.tenantId, input.corpusId, input.documentId, input.documentVersion,
    input.startOffset, input.endOffset, input.sourceTextHash,
  ])).slice(7)}`;
}
