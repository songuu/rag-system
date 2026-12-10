import type { KnowledgeBaseConfig } from './config-schema';

export interface KnowledgeConfigScope { tenantId: string; corpusId: string }
export interface KnowledgeConfigIdentity {
  revision: string;
  configDigest: string;
  indexFingerprint: string;
}
export interface KnowledgeConfigRevision extends KnowledgeConfigIdentity {
  config: KnowledgeBaseConfig;
  actorId: string;
  source: 'manual' | 'legacy-import';
  createdAt: string;
}
export interface KnowledgeConfigState {
  version: string;
  draft: KnowledgeConfigRevision | null;
  active: KnowledgeConfigRevision | null;
}
export interface KnowledgeConfigStore {
  getState(scope: KnowledgeConfigScope): Promise<KnowledgeConfigState>;
  saveDraft(scope: KnowledgeConfigScope, input: {
    expectedVersion: string; config: KnowledgeBaseConfig; actorId: string;
    source: 'manual' | 'legacy-import';
  }): Promise<KnowledgeConfigState>;
  activate(scope: KnowledgeConfigScope, input: {
    expectedVersion: string; draftRevision: string; actorId: string;
  }): Promise<KnowledgeConfigState>;
  listRevisions(scope: KnowledgeConfigScope, input: {
    limit: number; beforeRevision?: string;
  }): Promise<readonly KnowledgeConfigRevision[]>;
}

export type KnowledgeConfigErrorCode = 'KNOWLEDGE_CONFIG_INVALID' | 'KNOWLEDGE_CONFIG_UNSUPPORTED'
  | 'KNOWLEDGE_CONFIG_CONFLICT' | 'KNOWLEDGE_CONFIG_REINDEX_REQUIRED'
  | 'KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED' | 'KNOWLEDGE_CONFIG_UNAVAILABLE'
  | 'KNOWLEDGE_CONFIG_NOT_FOUND' | 'KNOWLEDGE_CONFIG_CHANGED' | 'KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED';

const ERRORS: Record<KnowledgeConfigErrorCode, { status: number; message: string }> = {
  KNOWLEDGE_CONFIG_INVALID: { status: 422, message: 'Knowledge base configuration is invalid.' },
  KNOWLEDGE_CONFIG_UNSUPPORTED: { status: 422, message: 'This configuration uses capabilities that are not available.' },
  KNOWLEDGE_CONFIG_CONFLICT: { status: 409, message: 'Knowledge base configuration has changed. Refresh before editing.' },
  KNOWLEDGE_CONFIG_REINDEX_REQUIRED: { status: 409, message: 'This configuration requires a verified index rebuild before activation.' },
  KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED: { status: 409, message: 'Existing or pending publications require verified preparation identities before first activation.' },
  KNOWLEDGE_CONFIG_UNAVAILABLE: { status: 503, message: 'Knowledge base configuration is temporarily unavailable.' },
  KNOWLEDGE_CONFIG_NOT_FOUND: { status: 404, message: 'The requested resource is unavailable.' },
  KNOWLEDGE_CONFIG_CHANGED: { status: 409, message: 'The active knowledge base configuration changed. Retry the request.' },
  KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED: { status: 409, message: 'A model administrator must prepare the immutable publication embedding alias before initialization.' },
};

export class KnowledgeConfigError extends Error {
  readonly code: KnowledgeConfigErrorCode;
  readonly status: number;
  constructor(code: KnowledgeConfigErrorCode, cause?: unknown) {
    super(ERRORS[code].message, cause === undefined ? undefined : { cause });
    this.name = 'KnowledgeConfigError'; this.code = code; this.status = ERRORS[code].status;
  }
}
