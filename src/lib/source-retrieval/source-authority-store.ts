import { createHash, randomUUID } from 'node:crypto';
import type { RagTrustLevel } from '../security/retrieval-scope';

export type SourceAuthorityKind = 'published' | 'source-only';
export type SourceLifecycleState = 'registered' | 'active' | 'updating' | 'unavailable' | 'revoked' | 'archived';

export interface SourceCatalogRecord {
  readonly tenantId: string;
  readonly corpusId: string;
  readonly sourceId: string;
  readonly authorityKind: SourceAuthorityKind;
  readonly logicalName: string;
  readonly contentType: string;
  readonly trustLevel: RagTrustLevel;
  readonly lifecycleState: SourceLifecycleState;
  readonly currentHeadRevision: number;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly deletionPolicy: 'retain-until-g3' | 'legal-hold';
  readonly updatedAt: string;
}

export interface SourceVersionRecord {
  readonly tenantId: string;
  readonly corpusId: string;
  readonly sourceId: string;
  readonly revision: number;
  readonly versionId: string;
  readonly requestId: string;
  readonly rawDigest: string;
  readonly byteSize: number;
  readonly originalMetadata: Readonly<Record<string, unknown>>;
  readonly sourceBytes: Uint8Array;
  readonly createdAt: string;
}

export interface SourceChangeEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly sourceId: string;
  readonly revision: number;
  readonly discoveryEpoch: number;
  readonly eventKind: 'registered' | 'replaced' | 'revoked' | 'reenabled' | 'delete_requested' | 'artifact_ready';
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export interface SourceLifecycleReceipt {
  readonly requestId: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly sourceId: string;
  readonly action: 'register' | 'replace' | 'revoke' | 'reenable' | 'delete_intent';
  readonly expectedRevision: number;
  readonly resultingRevision: number;
  readonly resultingEpoch: number;
  readonly actorId: string;
  readonly embeddingExecuted: false;
  readonly physicalDeletionAuthorized: false;
  readonly createdAt: string;
}

export interface SourceRouteDependency {
  readonly routeId: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly actorId: string;
  readonly sourceId: string;
  readonly sourceRevision: number;
  readonly sourceTextHash: string;
  readonly rangeStart: number;
  readonly rangeEnd: number;
  readonly discoveryEpoch: number;
  readonly expiresAt: string;
  readonly stale: boolean;
}

export interface PersistedExplorationRecord {
  readonly tenantId: string;
  readonly corpusId: string;
  readonly actorId: string;
  readonly conversationId: string;
  readonly turnRevision: number;
  readonly discoveryEpoch: number;
  readonly stateJson: string;
  readonly expiresAt: string;
  readonly updatedAt: string;
}

export class SourceAuthorityError extends Error {
  readonly code:
    | 'SOURCE_AUTHORITY_INVALID'
    | 'SOURCE_AUTHORITY_NOT_FOUND'
    | 'SOURCE_AUTHORITY_CONFLICT'
    | 'SOURCE_AUTHORITY_REVOKED'
    | 'SOURCE_EXPLORATION_CONFLICT';
  readonly status: number;
  constructor(code: SourceAuthorityError['code'], status: number, message: string) {
    super(message);
    this.name = 'SourceAuthorityError';
    this.code = code;
    this.status = status;
  }
}

const SOURCE_ID_RE = /^src:[A-Za-z0-9._:-]{1,120}$/;
const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;

function sha256Bytes(bytes: Uint8Array): string {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

function scopeKey(tenantId: string, corpusId: string): string {
  return `${tenantId}|${corpusId}`;
}

function sourceKey(tenantId: string, corpusId: string, sourceId: string): string {
  return `${tenantId}|${corpusId}|${sourceId}`;
}

/**
 * Authoritative G2 source-only store (zero embedding, CAS revision/epoch, immediate revocation fence,
 * route-dependency staleness invalidation, non-executable delete intents, and actor-bound exploration CAS).
 */
export class InMemorySourceAuthorityStore {
  private readonly epochs = new Map<string, number>();
  private readonly catalog = new Map<string, SourceCatalogRecord>();
  private readonly versions = new Map<string, SourceVersionRecord[]>();
  private readonly events: SourceChangeEvent[] = [];
  private readonly receipts = new Map<string, SourceLifecycleReceipt>();
  private readonly routes = new Map<string, SourceRouteDependency>();
  private readonly explorations = new Map<string, PersistedExplorationRecord>();
  private readonly clock: () => Date;

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  getDiscoveryEpoch(tenantId: string, corpusId: string): number {
    return this.epochs.get(scopeKey(tenantId, corpusId)) ?? 1;
  }

  private bumpEpoch(tenantId: string, corpusId: string): number {
    const key = scopeKey(tenantId, corpusId);
    const next = (this.epochs.get(key) ?? 1) + 1;
    this.epochs.set(key, next);
    return next;
  }

  registerSource(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId?: string;
    readonly requestId: string;
    readonly actorId: string;
    readonly logicalName: string;
    readonly contentType: string;
    readonly trustLevel: RagTrustLevel;
    readonly bytes: Uint8Array;
    readonly metadata?: Record<string, unknown>;
    readonly validFrom?: string | null;
    readonly validUntil?: string | null;
  }): { readonly source: SourceCatalogRecord; readonly version: SourceVersionRecord; readonly receipt: SourceLifecycleReceipt } {
    if (!SCOPE_RE.test(input.tenantId) || !SCOPE_RE.test(input.corpusId) || !UUID_RE.test(input.requestId) || !input.actorId.trim()) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Invalid scope, actor, or requestId.');
    }
    if (!input.bytes || input.bytes.byteLength < 1 || input.bytes.byteLength > MAX_SOURCE_BYTES) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Source bytes out of allowed bounds.');
    }
    const existingReceipt = this.receipts.get(input.requestId);
    if (existingReceipt) {
      const k = sourceKey(existingReceipt.tenantId, existingReceipt.corpusId, existingReceipt.sourceId);
      const source = this.catalog.get(k)!;
      const version = (this.versions.get(k) ?? []).find(v => v.requestId === input.requestId)!;
      if (version.rawDigest !== sha256Bytes(input.bytes)) {
        throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Idempotent register requestId reused with different bytes.');
      }
      return { source, version, receipt: existingReceipt };
    }

    const sourceId = input.sourceId ?? `src:${randomUUID()}`;
    if (!SOURCE_ID_RE.test(sourceId)) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Invalid sourceId format.');
    }
    const key = sourceKey(input.tenantId, input.corpusId, sourceId);
    if (this.catalog.has(key)) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Source already exists; use replaceSourceVersion.');
    }

    const nowIso = this.clock().toISOString();
    const epoch = this.bumpEpoch(input.tenantId, input.corpusId);
    const source: SourceCatalogRecord = Object.freeze({
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId,
      authorityKind: 'source-only',
      logicalName: input.logicalName.trim(),
      contentType: input.contentType.trim(),
      trustLevel: input.trustLevel,
      lifecycleState: 'active',
      currentHeadRevision: 1,
      validFrom: input.validFrom ?? null,
      validUntil: input.validUntil ?? null,
      deletionPolicy: 'retain-until-g3',
      updatedAt: nowIso,
    });
    const copy = new Uint8Array(input.bytes);
    const version: SourceVersionRecord = Object.freeze({
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId,
      revision: 1,
      versionId: randomUUID(),
      requestId: input.requestId,
      rawDigest: sha256Bytes(copy),
      byteSize: copy.byteLength,
      originalMetadata: Object.freeze({ ...(input.metadata ?? {}) }),
      sourceBytes: copy,
      createdAt: nowIso,
    });
    const receipt: SourceLifecycleReceipt = Object.freeze({
      requestId: input.requestId,
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId,
      action: 'register',
      expectedRevision: 0,
      resultingRevision: 1,
      resultingEpoch: epoch,
      actorId: input.actorId,
      embeddingExecuted: false,
      physicalDeletionAuthorized: false,
      createdAt: nowIso,
    });

    this.catalog.set(key, source);
    this.versions.set(key, [version]);
    this.receipts.set(input.requestId, receipt);
    this.events.push(Object.freeze({
      eventId: randomUUID(),
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId,
      revision: 1,
      discoveryEpoch: epoch,
      eventKind: 'registered',
      idempotencyKey: `register:${input.requestId}`,
      createdAt: nowIso,
    }));
    return { source, version, receipt };
  }

  replaceSourceVersion(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId: string;
    readonly expectedRevision: number;
    readonly requestId: string;
    readonly actorId: string;
    readonly bytes: Uint8Array;
    readonly metadata?: Record<string, unknown>;
  }): { readonly source: SourceCatalogRecord; readonly version: SourceVersionRecord; readonly receipt: SourceLifecycleReceipt } {
    if (!UUID_RE.test(input.requestId)) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Invalid requestId.');
    }
    const existingReceipt = this.receipts.get(input.requestId);
    if (existingReceipt) {
      const k = sourceKey(existingReceipt.tenantId, existingReceipt.corpusId, existingReceipt.sourceId);
      const version = (this.versions.get(k) ?? []).find(v => v.requestId === input.requestId)!;
      if (version.rawDigest !== sha256Bytes(input.bytes)) {
        throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Replace requestId reused with different bytes.');
      }
      return { source: this.catalog.get(k)!, version, receipt: existingReceipt };
    }

    const key = sourceKey(input.tenantId, input.corpusId, input.sourceId);
    const current = this.catalog.get(key);
    if (!current) throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Source not found.');
    if (current.currentHeadRevision !== input.expectedRevision) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Expected source revision mismatch (CAS conflict).');
    }

    const nowIso = this.clock().toISOString();
    const nextRevision = current.currentHeadRevision + 1;
    const nextEpoch = this.bumpEpoch(input.tenantId, input.corpusId);
    const updatedSource: SourceCatalogRecord = Object.freeze({
      ...current,
      lifecycleState: 'active',
      currentHeadRevision: nextRevision,
      updatedAt: nowIso,
    });
    const copy = new Uint8Array(input.bytes);
    const version: SourceVersionRecord = Object.freeze({
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId: input.sourceId,
      revision: nextRevision,
      versionId: randomUUID(),
      requestId: input.requestId,
      rawDigest: sha256Bytes(copy),
      byteSize: copy.byteLength,
      originalMetadata: Object.freeze({ ...(input.metadata ?? {}) }),
      sourceBytes: copy,
      createdAt: nowIso,
    });
    const receipt: SourceLifecycleReceipt = Object.freeze({
      requestId: input.requestId,
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId: input.sourceId,
      action: 'replace',
      expectedRevision: input.expectedRevision,
      resultingRevision: nextRevision,
      resultingEpoch: nextEpoch,
      actorId: input.actorId,
      embeddingExecuted: false,
      physicalDeletionAuthorized: false,
      createdAt: nowIso,
    });

    this.catalog.set(key, updatedSource);
    this.versions.get(key)!.push(version);
    this.receipts.set(input.requestId, receipt);
    this.markRouteDependenciesStale(input.tenantId, input.corpusId, input.sourceId);
    this.events.push(Object.freeze({
      eventId: randomUUID(),
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId: input.sourceId,
      revision: nextRevision,
      discoveryEpoch: nextEpoch,
      eventKind: 'replaced',
      idempotencyKey: `replace:${input.requestId}`,
      createdAt: nowIso,
    }));
    return { source: updatedSource, version, receipt };
  }

  revokeSource(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId: string;
    readonly expectedRevision: number;
    readonly requestId: string;
    readonly actorId: string;
  }): { readonly source: SourceCatalogRecord; readonly receipt: SourceLifecycleReceipt } {
    const existingReceipt = this.receipts.get(input.requestId);
    if (existingReceipt) {
      const k = sourceKey(existingReceipt.tenantId, existingReceipt.corpusId, existingReceipt.sourceId);
      return { source: this.catalog.get(k)!, receipt: existingReceipt };
    }
    const key = sourceKey(input.tenantId, input.corpusId, input.sourceId);
    const current = this.catalog.get(key);
    if (!current) throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Source not found.');
    if (current.currentHeadRevision !== input.expectedRevision) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Expected revision mismatch during revoke.');
    }

    const nowIso = this.clock().toISOString();
    const nextRevision = current.currentHeadRevision + 1;
    const nextEpoch = this.bumpEpoch(input.tenantId, input.corpusId);
    const revokedSource: SourceCatalogRecord = Object.freeze({
      ...current,
      lifecycleState: 'revoked',
      currentHeadRevision: nextRevision,
      updatedAt: nowIso,
    });
    const receipt: SourceLifecycleReceipt = Object.freeze({
      requestId: input.requestId,
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId: input.sourceId,
      action: 'revoke',
      expectedRevision: input.expectedRevision,
      resultingRevision: nextRevision,
      resultingEpoch: nextEpoch,
      actorId: input.actorId,
      embeddingExecuted: false,
      physicalDeletionAuthorized: false,
      createdAt: nowIso,
    });

    this.catalog.set(key, revokedSource);
    this.receipts.set(input.requestId, receipt);
    this.markRouteDependenciesStale(input.tenantId, input.corpusId, input.sourceId);
    this.events.push(Object.freeze({
      eventId: randomUUID(),
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId: input.sourceId,
      revision: nextRevision,
      discoveryEpoch: nextEpoch,
      eventKind: 'revoked',
      idempotencyKey: `revoke:${input.requestId}`,
      createdAt: nowIso,
    }));
    return { source: revokedSource, receipt };
  }

  requestDeleteIntent(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId: string;
    readonly expectedRevision: number;
    readonly requestId: string;
    readonly actorId: string;
  }): SourceLifecycleReceipt {
    const existing = this.receipts.get(input.requestId);
    if (existing) return existing;
    const key = sourceKey(input.tenantId, input.corpusId, input.sourceId);
    const current = this.catalog.get(key);
    if (!current) throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Source not found.');
    if (current.lifecycleState !== 'revoked') {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Source must be revoked before recording a delete intent.');
    }
    if (current.currentHeadRevision !== input.expectedRevision) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Expected revision mismatch for delete intent.');
    }
    const receipt: SourceLifecycleReceipt = Object.freeze({
      requestId: input.requestId,
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId: input.sourceId,
      action: 'delete_intent',
      expectedRevision: input.expectedRevision,
      resultingRevision: current.currentHeadRevision,
      resultingEpoch: this.getDiscoveryEpoch(input.tenantId, input.corpusId),
      actorId: input.actorId,
      embeddingExecuted: false,
      physicalDeletionAuthorized: false,
      createdAt: this.clock().toISOString(),
    });
    this.receipts.set(input.requestId, receipt);
    return receipt;
  }

  /**
   * Authoritative point-lookup read. Immediately refuses revoked or non-head versions without waiting for outbox workers.
   */
  readActiveHeadVersion(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId: string;
    readonly allowedTrustLevels: readonly RagTrustLevel[];
  }): { readonly source: SourceCatalogRecord; readonly version: SourceVersionRecord; readonly discoveryEpoch: number } {
    const key = sourceKey(input.tenantId, input.corpusId, input.sourceId);
    const source = this.catalog.get(key);
    if (!source || !input.allowedTrustLevels.includes(source.trustLevel)) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Authorized source not found.');
    }
    if (source.lifecycleState !== 'active') {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_REVOKED', 409, 'Source is not active or has been revoked.');
    }
    const versions = this.versions.get(key) ?? [];
    const headVersion = versions.find(v => v.revision === source.currentHeadRevision);
    if (!headVersion) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Active source head version missing.');
    }
    return {
      source,
      version: headVersion,
      discoveryEpoch: this.getDiscoveryEpoch(input.tenantId, input.corpusId),
    };
  }

  listActiveSources(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly allowedTrustLevels: readonly RagTrustLevel[];
  }): readonly SourceCatalogRecord[] {
    const out: SourceCatalogRecord[] = [];
    for (const source of this.catalog.values()) {
      if (
        source.tenantId === input.tenantId
        && source.corpusId === input.corpusId
        && source.lifecycleState === 'active'
        && input.allowedTrustLevels.includes(source.trustLevel)
      ) {
        out.push(source);
      }
    }
    return Object.freeze(out.sort((a, b) => a.sourceId.localeCompare(b.sourceId)));
  }

  recordRouteDependency(dep: Omit<SourceRouteDependency, 'stale'>): SourceRouteDependency {
    const stored: SourceRouteDependency = Object.freeze({ ...dep, stale: false });
    this.routes.set(`${dep.routeId}|${dep.sourceId}`, stored);
    return stored;
  }

  isRouteDependencyValid(routeId: string, sourceId: string): boolean {
    const dep = this.routes.get(`${routeId}|${sourceId}`);
    if (!dep || dep.stale) return false;
    if (Date.parse(dep.expiresAt) <= this.clock().getTime()) return false;
    const currentEpoch = this.getDiscoveryEpoch(dep.tenantId, dep.corpusId);
    if (dep.discoveryEpoch !== currentEpoch) return false;
    const source = this.catalog.get(sourceKey(dep.tenantId, dep.corpusId, dep.sourceId));
    if (!source || source.lifecycleState !== 'active' || source.currentHeadRevision !== dep.sourceRevision) return false;
    return true;
  }

  private markRouteDependenciesStale(tenantId: string, corpusId: string, sourceId: string): void {
    for (const [k, dep] of this.routes.entries()) {
      if (dep.tenantId === tenantId && dep.corpusId === corpusId && dep.sourceId === sourceId) {
        this.routes.set(k, Object.freeze({ ...dep, stale: true }));
      }
    }
  }

  advanceExplorationTurnCas(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly actorId: string;
    readonly conversationId: string;
    readonly expectedTurnRevision: number;
    readonly stateJson: string;
    readonly ttlMs?: number;
  }): PersistedExplorationRecord {
    const key = `${input.tenantId}|${input.corpusId}|${input.actorId}|${input.conversationId}`;
    const existing = this.explorations.get(key);
    const currentRev = existing?.turnRevision ?? 0;
    if (currentRev !== input.expectedTurnRevision) {
      throw new SourceAuthorityError('SOURCE_EXPLORATION_CONFLICT', 409, 'Exploration turn revision CAS conflict.');
    }
    if (Buffer.byteLength(input.stateJson, 'utf8') > 16384) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Exploration state exceeds 16KiB cap.');
    }
    const now = this.clock();
    const record: PersistedExplorationRecord = Object.freeze({
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      actorId: input.actorId,
      conversationId: input.conversationId,
      turnRevision: currentRev + 1,
      discoveryEpoch: this.getDiscoveryEpoch(input.tenantId, input.corpusId),
      stateJson: input.stateJson,
      expiresAt: new Date(now.getTime() + (input.ttlMs ?? 24 * 3600 * 1000)).toISOString(),
      updatedAt: now.toISOString(),
    });
    this.explorations.set(key, record);
    return record;
  }

  getEvents(): readonly SourceChangeEvent[] {
    return Object.freeze([...this.events]);
  }
}
