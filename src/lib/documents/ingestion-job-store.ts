import type { RagAccessMode, RagTenantRole } from '../security/request-context';
import type { ResolvedKnowledgeConfig } from '../knowledge/config-resolver';
import type { PostgresQueryClient } from '../postgres/client';
import type { DocumentMetadata } from './document-metadata';

export const INGESTION_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
export const INGESTION_SOURCE_CHUNK_BYTES = 256 * 1024;
export const INGESTION_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
export interface IngestionScope { tenantId: string; corpusId: string }
export interface IngestionSubmitter {
  actorId: string; accessMode: RagAccessMode; role: RagTenantRole; apiCredentialId?: string;
}
export type IngestionState = 'queued' | 'running' | 'prepared' | 'failed' | 'cancelled';
export interface IngestionJob extends IngestionScope, IngestionSubmitter {
  id: string; requestId: string; documentId: string; filename: string; contentType: string;
  expectedChunkHash: string | null; knowledge: ResolvedKnowledgeConfig; documentMetadata?:DocumentMetadata;
  sourceSha256: string; sourceBytes: number; sourceChunks: number;
  state: IngestionState; attempts: number; maxAttempts: number; errorCode: string | null;
  createdAt: string; updatedAt: string;
}
export interface IngestionLease extends IngestionScope {
  jobId: string; token: string; generation: string;
}
export interface AcceptIngestionInput extends IngestionSubmitter {
  scope: IngestionScope; requestId: string; filename: string; contentType: string;
  expectedKnowledgeRevision?: string;
  expectedChunkHash?: string; knowledge: ResolvedKnowledgeConfig; documentMetadata?:DocumentMetadata;
  source: AsyncIterable<Uint8Array>; signal?: AbortSignal;
}
export interface IngestionJobStore {
  accept(input: AcceptIngestionInput): Promise<{ job: IngestionJob; replayed: boolean }>;
  get(scope: IngestionScope, requestId: string): Promise<IngestionJob | null>;
  claim(input: { leaseSeconds: number }): Promise<{ job: IngestionJob; lease: IngestionLease } | null>;
  heartbeat(lease: IngestionLease, leaseSeconds: number): Promise<boolean>;
  readSource(lease: IngestionLease): AsyncIterable<Uint8Array>;
  retry(lease: IngestionLease, input: { errorCode: string; retryable: boolean; delaySeconds: number }): Promise<boolean>;
  cancel(scope: IngestionScope, requestId: string): Promise<IngestionJob | null>;
  handoff(lease: IngestionLease, work: (transaction: PostgresQueryClient, job: IngestionJob) => Promise<void>): Promise<IngestionJob>;
}

export type IngestionErrorCode = 'INGESTION_INVALID' | 'INGESTION_TOO_LARGE' | 'INGESTION_CONFLICT'
  | 'INGESTION_LEASE_LOST' | 'INGESTION_NOT_CANCELLABLE' | 'INGESTION_UNAVAILABLE' | 'INGESTION_UNKNOWN';
const ERRORS: Record<IngestionErrorCode, readonly [number, string]> = {
  INGESTION_INVALID: [400, 'The ingestion request is invalid.'],
  INGESTION_TOO_LARGE: [413, 'The source file exceeds the 50 MiB limit.'],
  INGESTION_CONFLICT: [409, 'The request identity is already bound to different input.'],
  INGESTION_LEASE_LOST: [409, 'The ingestion lease is no longer current.'],
  INGESTION_NOT_CANCELLABLE: [409, 'The request has already been handed to publication.'],
  INGESTION_UNAVAILABLE: [503, 'Document ingestion is temporarily unavailable.'],
  INGESTION_UNKNOWN: [503, 'The ingestion outcome is unknown. Inspect the original request before retrying.'],
};
export class IngestionError extends Error {
  readonly code: IngestionErrorCode;
  readonly status: number;
  readonly requestId?: string;
  constructor(code: IngestionErrorCode, options: { cause?: unknown; requestId?: string } = {}) {
    super(ERRORS[code][1], { cause: options.cause });
    this.name = 'IngestionError'; this.code = code; this.status = ERRORS[code][0]; this.requestId = options.requestId;
  }
}
