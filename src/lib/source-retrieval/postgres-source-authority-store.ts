import { createHash, randomUUID } from 'node:crypto';
import {
  PostgresQueryError,
  queryPostgres,
  withPostgresTransaction,
  type PostgresQueryClient,
} from '../postgres/client';
import type { RagTrustLevel } from '../security/retrieval-scope';
import {
  SourceAuthorityError,
  type PersistedExplorationRecord,
  type SourceCatalogRecord,
  type SourceLifecycleReceipt,
  type SourceRouteDependency,
  type SourceVersionRecord,
} from './source-authority-store';

type PostgresTransactionPool = Parameters<typeof withPostgresTransaction>[0];
export type PostgresSourceAuthorityClient =
  | PostgresQueryClient
  | (PostgresQueryClient & PostgresTransactionPool);

export interface SourceParsedArtifactRecord {
  readonly tenantId: string;
  readonly corpusId: string;
  readonly sourceId: string;
  readonly revision: number;
  readonly parserRevision: string;
  readonly preprocessingDigest: string;
  readonly canonicalTextHash: string;
  readonly structureMetadata: Readonly<Record<string, unknown>>;
  readonly artifactState: 'missing' | 'building' | 'ready' | 'failed';
  readonly byteSize: number;
  readonly updatedAt: string;
}

const SOURCE_ID_RE = /^src:[A-Za-z0-9._:-]{1,120}$/;
const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;

function sha256Bytes(bytes: Uint8Array): string {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

function toIso(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

async function runSourceTransaction<T>(
  client: PostgresSourceAuthorityClient,
  operation: string,
  work: (tx: PostgresQueryClient) => Promise<T>,
): Promise<T> {
  try {
    if (typeof client.withTransaction === 'function') {
      return await client.withTransaction(operation, work);
    }
    if ('connect' in client && typeof client.connect === 'function') {
      return await withPostgresTransaction(client, operation, work);
    }
    throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 503, 'PostgreSQL transaction client is unavailable.');
  } catch (error) {
    if (error instanceof PostgresQueryError && error.cause instanceof SourceAuthorityError) {
      throw error.cause;
    }
    throw error;
  }
}

interface CatalogRow {
  tenant_id: string;
  corpus_id: string;
  source_id: string;
  authority_kind: 'published' | 'source-only';
  logical_name: string;
  content_type: string;
  trust_level: RagTrustLevel;
  lifecycle_state: SourceCatalogRecord['lifecycleState'];
  current_head_revision: string | number;
  valid_from: Date | string | null;
  valid_until: Date | string | null;
  deletion_policy: 'retain-until-g3' | 'legal-hold';
  updated_at: Date | string;
}

interface VersionRow {
  tenant_id: string;
  corpus_id: string;
  source_id: string;
  revision: string | number;
  version_id: string;
  request_id: string;
  raw_digest: string;
  byte_size: string | number;
  original_metadata_json: Record<string, unknown>;
  source_bytes: Uint8Array | Buffer;
  created_at: Date | string;
}

interface ReceiptRow {
  request_id: string;
  tenant_id: string;
  corpus_id: string;
  source_id: string;
  action: SourceLifecycleReceipt['action'];
  expected_revision: string | number;
  resulting_revision: string | number;
  resulting_epoch: string | number;
  actor_id: string;
  created_at: Date | string;
}

interface RouteRow {
  route_id: string;
  tenant_id: string;
  corpus_id: string;
  actor_id: string;
  source_id: string;
  source_revision: string | number;
  source_text_hash: string;
  range_start: number;
  range_end: number;
  discovery_epoch: string | number;
  expires_at: Date | string;
  stale: boolean;
}

interface ExplorationRow {
  tenant_id: string;
  corpus_id: string;
  actor_id: string;
  conversation_id: string;
  turn_revision: string | number;
  discovery_epoch: string | number;
  state_json: string;
  expires_at: Date | string;
  updated_at: Date | string;
}

interface ArtifactRow {
  tenant_id: string;
  corpus_id: string;
  source_id: string;
  revision: string | number;
  parser_revision: string;
  preprocessing_digest: string;
  canonical_text_hash: string;
  structure_metadata_json: Record<string, unknown>;
  artifact_state: SourceParsedArtifactRecord['artifactState'];
  byte_size: string | number;
  updated_at: Date | string;
}

function mapCatalog(row: CatalogRow): SourceCatalogRecord {
  return Object.freeze({
    tenantId: row.tenant_id,
    corpusId: row.corpus_id,
    sourceId: row.source_id,
    authorityKind: row.authority_kind,
    logicalName: row.logical_name,
    contentType: row.content_type,
    trustLevel: row.trust_level,
    lifecycleState: row.lifecycle_state,
    currentHeadRevision: Number(row.current_head_revision),
    validFrom: toIso(row.valid_from),
    validUntil: toIso(row.valid_until),
    deletionPolicy: row.deletion_policy,
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
  });
}

function mapVersion(row: VersionRow): SourceVersionRecord {
  return Object.freeze({
    tenantId: row.tenant_id,
    corpusId: row.corpus_id,
    sourceId: row.source_id,
    revision: Number(row.revision),
    versionId: row.version_id,
    requestId: row.request_id,
    rawDigest: row.raw_digest,
    byteSize: Number(row.byte_size),
    originalMetadata: Object.freeze({ ...(row.original_metadata_json ?? {}) }),
    sourceBytes: new Uint8Array(row.source_bytes),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
  });
}

function mapReceipt(row: ReceiptRow): SourceLifecycleReceipt {
  return Object.freeze({
    requestId: row.request_id,
    tenantId: row.tenant_id,
    corpusId: row.corpus_id,
    sourceId: row.source_id,
    action: row.action,
    expectedRevision: Number(row.expected_revision),
    resultingRevision: Number(row.resulting_revision),
    resultingEpoch: Number(row.resulting_epoch),
    actorId: row.actor_id,
    embeddingExecuted: false,
    physicalDeletionAuthorized: false,
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
  });
}

function mapRoute(row: RouteRow): SourceRouteDependency {
  return Object.freeze({
    routeId: row.route_id,
    tenantId: row.tenant_id,
    corpusId: row.corpus_id,
    actorId: row.actor_id,
    sourceId: row.source_id,
    sourceRevision: Number(row.source_revision),
    sourceTextHash: row.source_text_hash,
    rangeStart: Number(row.range_start),
    rangeEnd: Number(row.range_end),
    discoveryEpoch: Number(row.discovery_epoch),
    expiresAt: toIso(row.expires_at) ?? new Date(0).toISOString(),
    stale: Boolean(row.stale),
  });
}

function mapExploration(row: ExplorationRow): PersistedExplorationRecord {
  return Object.freeze({
    tenantId: row.tenant_id,
    corpusId: row.corpus_id,
    actorId: row.actor_id,
    conversationId: row.conversation_id,
    turnRevision: Number(row.turn_revision),
    discoveryEpoch: Number(row.discovery_epoch),
    stateJson: row.state_json,
    expiresAt: toIso(row.expires_at) ?? new Date(0).toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
  });
}

function mapArtifact(row: ArtifactRow): SourceParsedArtifactRecord {
  return Object.freeze({
    tenantId: row.tenant_id,
    corpusId: row.corpus_id,
    sourceId: row.source_id,
    revision: Number(row.revision),
    parserRevision: row.parser_revision,
    preprocessingDigest: row.preprocessing_digest,
    canonicalTextHash: row.canonical_text_hash,
    structureMetadata: Object.freeze({ ...(row.structure_metadata_json ?? {}) }),
    artifactState: row.artifact_state,
    byteSize: Number(row.byte_size),
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
  });
}

async function bumpCorpusEpoch(tx: PostgresQueryClient, tenantId: string, corpusId: string): Promise<number> {
  const res = await queryPostgres<{ discovery_epoch: string | number }>(
    tx,
    `insert into public.source_corpus_epochs (tenant_id, corpus_id, discovery_epoch)
     values ($1, $2, 2)
     on conflict (tenant_id, corpus_id)
     do update set
       discovery_epoch = public.source_corpus_epochs.discovery_epoch + 1,
       updated_at = clock_timestamp()
     returning discovery_epoch`,
    [tenantId, corpusId],
    'bump source corpus discovery epoch',
  );
  return Number(res.rows[0].discovery_epoch);
}

/**
 * Authoritative PostgreSQL adapter for migration 0057_source_only_authority.sql.
 * Enforces CAS revisions, corpus epoch monotonicity, sha256(source_bytes) integrity,
 * immediate revocation & route dependency invalidation, non-executable delete intents,
 * and actor-bound exploration turn CAS.
 */
export class PostgresSourceAuthorityStore {
  private readonly client: PostgresSourceAuthorityClient;
  constructor(client: PostgresSourceAuthorityClient) {
    this.client = client;
  }

  async getDiscoveryEpoch(tenantId: string, corpusId: string): Promise<number> {
    const res = await queryPostgres<{ discovery_epoch: string | number }>(
      this.client,
      'select discovery_epoch from public.source_corpus_epochs where tenant_id = $1 and corpus_id = $2',
      [tenantId, corpusId],
      'read source corpus discovery epoch',
    );
    return res.rows[0] ? Number(res.rows[0].discovery_epoch) : 1;
  }

  async registerSource(input: {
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
  }): Promise<{ readonly source: SourceCatalogRecord; readonly version: SourceVersionRecord; readonly receipt: SourceLifecycleReceipt }> {
    if (!SCOPE_RE.test(input.tenantId) || !SCOPE_RE.test(input.corpusId) || !UUID_RE.test(input.requestId) || !input.actorId.trim()) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Invalid scope, actor, or requestId.');
    }
    if (!input.bytes || input.bytes.byteLength < 1 || input.bytes.byteLength > MAX_SOURCE_BYTES) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Source bytes out of allowed bounds.');
    }
    const sourceId = input.sourceId ?? `src:${randomUUID()}`;
    if (!SOURCE_ID_RE.test(sourceId)) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Invalid sourceId format.');
    }
    const rawDigest = sha256Bytes(input.bytes);
    const buf = Buffer.from(input.bytes);

    return runSourceTransaction(this.client, 'register source-only document', async tx => {
      await queryPostgres(tx, 'select pg_advisory_xact_lock(hashtext($1))', [`source-authority:${input.tenantId}:${input.corpusId}`], 'lock source corpus authority');

      const existingReceipt = await queryPostgres<ReceiptRow>(
        tx,
        'select * from public.source_lifecycle_receipts where request_id = $1::uuid',
        [input.requestId],
        'check register receipt idempotency',
      );
      if (existingReceipt.rows[0]) {
        const receiptRow = existingReceipt.rows[0];
        const verRes = await queryPostgres<VersionRow>(
          tx,
          `select * from public.source_versions
           where tenant_id = $1 and corpus_id = $2 and source_id = $3 and request_id = $4::uuid`,
          [receiptRow.tenant_id, receiptRow.corpus_id, receiptRow.source_id, input.requestId],
          'read idempotent registered source version',
        );
        const catRes = await queryPostgres<CatalogRow>(
          tx,
          `select * from public.source_catalog
           where tenant_id = $1 and corpus_id = $2 and source_id = $3`,
          [receiptRow.tenant_id, receiptRow.corpus_id, receiptRow.source_id],
          'read idempotent registered source catalog',
        );
        if (!verRes.rows[0] || !catRes.rows[0] || verRes.rows[0].raw_digest !== rawDigest) {
          throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Idempotent register requestId reused with different bytes.');
        }
        return {
          source: mapCatalog(catRes.rows[0]),
          version: mapVersion(verRes.rows[0]),
          receipt: mapReceipt(receiptRow),
        };
      }

      const existingCatalog = await queryPostgres<{ source_id: string }>(
        tx,
        'select source_id from public.source_catalog where tenant_id = $1 and corpus_id = $2 and source_id = $3',
        [input.tenantId, input.corpusId, sourceId],
        'check existing source catalog entry',
      );
      if (existingCatalog.rows[0]) {
        throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Source already exists; use replaceSourceVersion.');
      }

      const epoch = await bumpCorpusEpoch(tx, input.tenantId, input.corpusId);
      const catInserted = await queryPostgres<CatalogRow>(
        tx,
        `insert into public.source_catalog (
           tenant_id, corpus_id, source_id, authority_kind, logical_name, content_type,
           trust_level, lifecycle_state, current_head_revision, valid_from, valid_until, deletion_policy
         )
         values ($1,$2,$3,'source-only',$4,$5,$6,'active',1,$7::timestamptz,$8::timestamptz,'retain-until-g3')
         returning *`,
        [
          input.tenantId, input.corpusId, sourceId, input.logicalName.trim(), input.contentType.trim(),
          input.trustLevel, input.validFrom ?? null, input.validUntil ?? null,
        ],
        'insert source catalog entry',
      );
      const verInserted = await queryPostgres<VersionRow>(
        tx,
        `insert into public.source_versions (
           tenant_id, corpus_id, source_id, revision, version_id, request_id,
           raw_digest, byte_size, original_metadata_json, source_bytes
         )
         values ($1,$2,$3,1,$4::uuid,$5::uuid,$6,$7,$8::jsonb,$9)
         returning *`,
        [
          input.tenantId, input.corpusId, sourceId, randomUUID(), input.requestId,
          rawDigest, buf.byteLength, JSON.stringify(input.metadata ?? {}), buf,
        ],
        'insert initial source version',
      );
      const receiptInserted = await queryPostgres<ReceiptRow>(
        tx,
        `insert into public.source_lifecycle_receipts (
           request_id, tenant_id, corpus_id, source_id, action, expected_revision,
           resulting_revision, resulting_epoch, actor_id, physical_deletion_authorized
         )
         values ($1::uuid,$2,$3,$4,'register',0,1,$5,$6,false)
         returning *`,
        [input.requestId, input.tenantId, input.corpusId, sourceId, epoch, input.actorId],
        'insert register lifecycle receipt',
      );
      await queryPostgres(
        tx,
        `insert into public.source_change_events (
           event_id, tenant_id, corpus_id, source_id, revision, discovery_epoch, event_kind, idempotency_key
         )
         values ($1::uuid,$2,$3,$4,1,$5,'registered',$6)`,
        [randomUUID(), input.tenantId, input.corpusId, sourceId, epoch, `register:${input.requestId}`],
        'append register source change event',
      );

      return {
        source: mapCatalog(catInserted.rows[0]),
        version: mapVersion(verInserted.rows[0]),
        receipt: mapReceipt(receiptInserted.rows[0]),
      };
    });
  }

  async replaceSourceVersion(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId: string;
    readonly expectedRevision: number;
    readonly requestId: string;
    readonly actorId: string;
    readonly bytes: Uint8Array;
    readonly metadata?: Record<string, unknown>;
  }): Promise<{ readonly source: SourceCatalogRecord; readonly version: SourceVersionRecord; readonly receipt: SourceLifecycleReceipt }> {
    if (!UUID_RE.test(input.requestId)) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Invalid requestId.');
    }
    if (!input.bytes || input.bytes.byteLength < 1 || input.bytes.byteLength > MAX_SOURCE_BYTES) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Source bytes out of allowed bounds.');
    }
    const rawDigest = sha256Bytes(input.bytes);
    const buf = Buffer.from(input.bytes);

    return runSourceTransaction(this.client, 'replace source-only version', async tx => {
      await queryPostgres(tx, 'select pg_advisory_xact_lock(hashtext($1))', [`source-authority:${input.tenantId}:${input.corpusId}`], 'lock source corpus authority');

      const existingReceipt = await queryPostgres<ReceiptRow>(
        tx,
        'select * from public.source_lifecycle_receipts where request_id = $1::uuid',
        [input.requestId],
        'check replace receipt idempotency',
      );
      if (existingReceipt.rows[0]) {
        const r = existingReceipt.rows[0];
        const verRes = await queryPostgres<VersionRow>(
          tx,
          'select * from public.source_versions where tenant_id = $1 and corpus_id = $2 and source_id = $3 and request_id = $4::uuid',
          [r.tenant_id, r.corpus_id, r.source_id, input.requestId],
          'read idempotent replaced version',
        );
        const catRes = await queryPostgres<CatalogRow>(
          tx,
          'select * from public.source_catalog where tenant_id = $1 and corpus_id = $2 and source_id = $3',
          [r.tenant_id, r.corpus_id, r.source_id],
          'read idempotent replaced catalog',
        );
        if (!verRes.rows[0] || !catRes.rows[0] || verRes.rows[0].raw_digest !== rawDigest) {
          throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Replace requestId reused with different bytes.');
        }
        return {
          source: mapCatalog(catRes.rows[0]),
          version: mapVersion(verRes.rows[0]),
          receipt: mapReceipt(r),
        };
      }

      const currentRes = await queryPostgres<CatalogRow>(
        tx,
        'select * from public.source_catalog where tenant_id = $1 and corpus_id = $2 and source_id = $3',
        [input.tenantId, input.corpusId, input.sourceId],
        'read source catalog for replace',
      );
      const current = currentRes.rows[0];
      if (!current) throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Source not found.');
      if (Number(current.current_head_revision) !== input.expectedRevision) {
        throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Expected source revision mismatch (CAS conflict).');
      }

      const nextRevision = input.expectedRevision + 1;
      const nextEpoch = await bumpCorpusEpoch(tx, input.tenantId, input.corpusId);
      const updatedCatalog = await queryPostgres<CatalogRow>(
        tx,
        `update public.source_catalog
         set lifecycle_state = 'active', current_head_revision = $4, updated_at = clock_timestamp()
         where tenant_id = $1 and corpus_id = $2 and source_id = $3 and current_head_revision = $5
         returning *`,
        [input.tenantId, input.corpusId, input.sourceId, nextRevision, input.expectedRevision],
        'update source catalog head revision via CAS',
      );
      if (!updatedCatalog.rows[0]) {
        throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Expected source revision mismatch (CAS conflict).');
      }

      const verInserted = await queryPostgres<VersionRow>(
        tx,
        `insert into public.source_versions (
           tenant_id, corpus_id, source_id, revision, version_id, request_id,
           raw_digest, byte_size, original_metadata_json, source_bytes
         )
         values ($1,$2,$3,$4,$5::uuid,$6::uuid,$7,$8,$9::jsonb,$10)
         returning *`,
        [
          input.tenantId, input.corpusId, input.sourceId, nextRevision, randomUUID(), input.requestId,
          rawDigest, buf.byteLength, JSON.stringify(input.metadata ?? {}), buf,
        ],
        'insert replaced source version',
      );
      await queryPostgres(
        tx,
        `update public.source_route_dependencies
         set stale = true
         where tenant_id = $1 and corpus_id = $2 and source_id = $3`,
        [input.tenantId, input.corpusId, input.sourceId],
        'invalidate stale route dependencies on replace',
      );
      const receiptInserted = await queryPostgres<ReceiptRow>(
        tx,
        `insert into public.source_lifecycle_receipts (
           request_id, tenant_id, corpus_id, source_id, action, expected_revision,
           resulting_revision, resulting_epoch, actor_id, physical_deletion_authorized
         )
         values ($1::uuid,$2,$3,$4,'replace',$5,$6,$7,$8,false)
         returning *`,
        [input.requestId, input.tenantId, input.corpusId, input.sourceId, input.expectedRevision, nextRevision, nextEpoch, input.actorId],
        'insert replace lifecycle receipt',
      );
      await queryPostgres(
        tx,
        `insert into public.source_change_events (
           event_id, tenant_id, corpus_id, source_id, revision, discovery_epoch, event_kind, idempotency_key
         )
         values ($1::uuid,$2,$3,$4,$5,$6,'replaced',$7)`,
        [randomUUID(), input.tenantId, input.corpusId, input.sourceId, nextRevision, nextEpoch, `replace:${input.requestId}`],
        'append replace source change event',
      );

      return {
        source: mapCatalog(updatedCatalog.rows[0]),
        version: mapVersion(verInserted.rows[0]),
        receipt: mapReceipt(receiptInserted.rows[0]),
      };
    });
  }

  async revokeSource(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId: string;
    readonly expectedRevision: number;
    readonly requestId: string;
    readonly actorId: string;
  }): Promise<{ readonly source: SourceCatalogRecord; readonly receipt: SourceLifecycleReceipt }> {
    if (!UUID_RE.test(input.requestId)) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Invalid requestId.');
    }

    return runSourceTransaction(this.client, 'revoke source-only document', async tx => {
      await queryPostgres(tx, 'select pg_advisory_xact_lock(hashtext($1))', [`source-authority:${input.tenantId}:${input.corpusId}`], 'lock source corpus authority');

      const existingReceipt = await queryPostgres<ReceiptRow>(
        tx,
        'select * from public.source_lifecycle_receipts where request_id = $1::uuid',
        [input.requestId],
        'check revoke receipt idempotency',
      );
      if (existingReceipt.rows[0]) {
        const r = existingReceipt.rows[0];
        const catRes = await queryPostgres<CatalogRow>(
          tx,
          'select * from public.source_catalog where tenant_id = $1 and corpus_id = $2 and source_id = $3',
          [r.tenant_id, r.corpus_id, r.source_id],
          'read idempotent revoked catalog',
        );
        return { source: mapCatalog(catRes.rows[0]), receipt: mapReceipt(r) };
      }

      const currentRes = await queryPostgres<CatalogRow>(
        tx,
        'select * from public.source_catalog where tenant_id = $1 and corpus_id = $2 and source_id = $3',
        [input.tenantId, input.corpusId, input.sourceId],
        'read source catalog for revoke',
      );
      const current = currentRes.rows[0];
      if (!current) throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Source not found.');
      if (Number(current.current_head_revision) !== input.expectedRevision) {
        throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Expected revision mismatch during revoke.');
      }

      const nextRevision = input.expectedRevision + 1;
      const nextEpoch = await bumpCorpusEpoch(tx, input.tenantId, input.corpusId);
      const revoked = await queryPostgres<CatalogRow>(
        tx,
        `update public.source_catalog
         set lifecycle_state = 'revoked', current_head_revision = $4, updated_at = clock_timestamp()
         where tenant_id = $1 and corpus_id = $2 and source_id = $3 and current_head_revision = $5
         returning *`,
        [input.tenantId, input.corpusId, input.sourceId, nextRevision, input.expectedRevision],
        'revoke source catalog via CAS',
      );
      if (!revoked.rows[0]) {
        throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Expected revision mismatch during revoke.');
      }
      await queryPostgres(
        tx,
        `update public.source_route_dependencies
         set stale = true
         where tenant_id = $1 and corpus_id = $2 and source_id = $3`,
        [input.tenantId, input.corpusId, input.sourceId],
        'invalidate route dependencies on revoke',
      );
      const receiptInserted = await queryPostgres<ReceiptRow>(
        tx,
        `insert into public.source_lifecycle_receipts (
           request_id, tenant_id, corpus_id, source_id, action, expected_revision,
           resulting_revision, resulting_epoch, actor_id, physical_deletion_authorized
         )
         values ($1::uuid,$2,$3,$4,'revoke',$5,$6,$7,$8,false)
         returning *`,
        [input.requestId, input.tenantId, input.corpusId, input.sourceId, input.expectedRevision, nextRevision, nextEpoch, input.actorId],
        'insert revoke lifecycle receipt',
      );
      await queryPostgres(
        tx,
        `insert into public.source_change_events (
           event_id, tenant_id, corpus_id, source_id, revision, discovery_epoch, event_kind, idempotency_key
         )
         values ($1::uuid,$2,$3,$4,$5,$6,'revoked',$7)`,
        [randomUUID(), input.tenantId, input.corpusId, input.sourceId, nextRevision, nextEpoch, `revoke:${input.requestId}`],
        'append revoke source change event',
      );
      return { source: mapCatalog(revoked.rows[0]), receipt: mapReceipt(receiptInserted.rows[0]) };
    });
  }

  async requestDeleteIntent(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId: string;
    readonly expectedRevision: number;
    readonly requestId: string;
    readonly actorId: string;
  }): Promise<SourceLifecycleReceipt> {
    if (!UUID_RE.test(input.requestId)) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Invalid requestId.');
    }

    return runSourceTransaction(this.client, 'record source delete intent', async tx => {
      const existing = await queryPostgres<ReceiptRow>(
        tx,
        'select * from public.source_lifecycle_receipts where request_id = $1::uuid',
        [input.requestId],
        'check delete intent idempotency',
      );
      if (existing.rows[0]) return mapReceipt(existing.rows[0]);

      const currentRes = await queryPostgres<CatalogRow>(
        tx,
        'select * from public.source_catalog where tenant_id = $1 and corpus_id = $2 and source_id = $3',
        [input.tenantId, input.corpusId, input.sourceId],
        'read source catalog for delete intent',
      );
      const current = currentRes.rows[0];
      if (!current) throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Source not found.');
      if (current.lifecycle_state !== 'revoked') {
        throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Source must be revoked before recording a delete intent.');
      }
      if (Number(current.current_head_revision) !== input.expectedRevision) {
        throw new SourceAuthorityError('SOURCE_AUTHORITY_CONFLICT', 409, 'Expected revision mismatch for delete intent.');
      }

      const epochRes = await queryPostgres<{ discovery_epoch: string | number }>(
        tx,
        'select discovery_epoch from public.source_corpus_epochs where tenant_id = $1 and corpus_id = $2',
        [input.tenantId, input.corpusId],
        'read epoch for delete intent',
      );
      const epoch = epochRes.rows[0] ? Number(epochRes.rows[0].discovery_epoch) : 1;

      const receiptInserted = await queryPostgres<ReceiptRow>(
        tx,
        `insert into public.source_lifecycle_receipts (
           request_id, tenant_id, corpus_id, source_id, action, expected_revision,
           resulting_revision, resulting_epoch, actor_id, physical_deletion_authorized
         )
         values ($1::uuid,$2,$3,$4,'delete_intent',$5,$6,$7,$8,false)
         returning *`,
        [input.requestId, input.tenantId, input.corpusId, input.sourceId, input.expectedRevision, input.expectedRevision, epoch, input.actorId],
        'insert non-executable delete intent receipt',
      );
      await queryPostgres(
        tx,
        `insert into public.source_change_events (
           event_id, tenant_id, corpus_id, source_id, revision, discovery_epoch, event_kind, idempotency_key
         )
         values ($1::uuid,$2,$3,$4,$5,$6,'delete_requested',$7)`,
        [randomUUID(), input.tenantId, input.corpusId, input.sourceId, input.expectedRevision, epoch, `delete_intent:${input.requestId}`],
        'append delete requested change event',
      );
      return mapReceipt(receiptInserted.rows[0]);
    });
  }

  async readActiveHeadVersion(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId: string;
    readonly allowedTrustLevels: readonly RagTrustLevel[];
  }): Promise<{ readonly source: SourceCatalogRecord; readonly version: SourceVersionRecord; readonly discoveryEpoch: number }> {
    const catRes = await queryPostgres<CatalogRow>(
      this.client,
      'select * from public.source_catalog where tenant_id = $1 and corpus_id = $2 and source_id = $3',
      [input.tenantId, input.corpusId, input.sourceId],
      'read active source catalog',
    );
    const cat = catRes.rows[0];
    if (!cat || !input.allowedTrustLevels.includes(cat.trust_level)) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Authorized source not found.');
    }
    if (cat.lifecycle_state !== 'active') {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_REVOKED', 409, 'Source is not active or has been revoked.');
    }
    const verRes = await queryPostgres<VersionRow>(
      this.client,
      `select * from public.source_versions
       where tenant_id = $1 and corpus_id = $2 and source_id = $3 and revision = $4`,
      [input.tenantId, input.corpusId, input.sourceId, Number(cat.current_head_revision)],
      'read active head source version',
    );
    if (!verRes.rows[0]) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_NOT_FOUND', 404, 'Active source head version missing.');
    }
    const discoveryEpoch = await this.getDiscoveryEpoch(input.tenantId, input.corpusId);
    return {
      source: mapCatalog(cat),
      version: mapVersion(verRes.rows[0]),
      discoveryEpoch,
    };
  }

  async listActiveSources(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly allowedTrustLevels: readonly RagTrustLevel[];
  }): Promise<readonly SourceCatalogRecord[]> {
    const res = await queryPostgres<CatalogRow>(
      this.client,
      `select * from public.source_catalog
       where tenant_id = $1 and corpus_id = $2 and lifecycle_state = 'active'
       order by source_id asc`,
      [input.tenantId, input.corpusId],
      'list active source catalog records',
    );
    return Object.freeze(
      res.rows
        .filter(row => input.allowedTrustLevels.includes(row.trust_level))
        .map(mapCatalog),
    );
  }

  async upsertParsedArtifact(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly sourceId: string;
    readonly revision: number;
    readonly parserRevision: string;
    readonly preprocessingDigest: string;
    readonly canonicalTextHash: string;
    readonly structureMetadata?: Record<string, unknown>;
    readonly artifactState: SourceParsedArtifactRecord['artifactState'];
    readonly byteSize: number;
  }): Promise<SourceParsedArtifactRecord> {
    const res = await queryPostgres<ArtifactRow>(
      this.client,
      `insert into public.source_parsed_artifacts (
         tenant_id, corpus_id, source_id, revision, parser_revision, preprocessing_digest,
         canonical_text_hash, structure_metadata_json, artifact_state, byte_size
       )
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)
       on conflict (tenant_id, corpus_id, source_id, revision, parser_revision, preprocessing_digest)
       do update set
         canonical_text_hash = excluded.canonical_text_hash,
         structure_metadata_json = excluded.structure_metadata_json,
         artifact_state = excluded.artifact_state,
         byte_size = excluded.byte_size,
         updated_at = clock_timestamp()
       returning *`,
      [
        input.tenantId, input.corpusId, input.sourceId, input.revision,
        input.parserRevision, input.preprocessingDigest, input.canonicalTextHash,
        JSON.stringify(input.structureMetadata ?? {}), input.artifactState, input.byteSize,
      ],
      'upsert source parsed artifact',
    );
    return mapArtifact(res.rows[0]);
  }

  async recordRouteDependency(dep: Omit<SourceRouteDependency, 'stale'> & {
    readonly byteCap?: number;
    readonly tokenCap?: number;
  }): Promise<SourceRouteDependency> {
    const res = await queryPostgres<RouteRow>(
      this.client,
      `insert into public.source_route_dependencies (
         route_id, tenant_id, corpus_id, actor_id, source_id, source_revision,
         source_text_hash, range_start, range_end, discovery_epoch, expires_at,
         byte_cap, token_cap, stale
       )
       values ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz,$12,$13,false)
       returning *`,
      [
        dep.routeId, dep.tenantId, dep.corpusId, dep.actorId, dep.sourceId,
        dep.sourceRevision, dep.sourceTextHash, dep.rangeStart, dep.rangeEnd,
        dep.discoveryEpoch, dep.expiresAt, dep.byteCap ?? 65536, dep.tokenCap ?? 12000,
      ],
      'insert source route dependency',
    );
    return mapRoute(res.rows[0]);
  }

  async isRouteDependencyValid(routeId: string, sourceId: string): Promise<boolean> {
    const res = await queryPostgres<{ valid: boolean }>(
      this.client,
      `select exists (
         select 1
         from public.source_route_dependencies d
         join public.source_catalog c
           on c.tenant_id = d.tenant_id and c.corpus_id = d.corpus_id and c.source_id = d.source_id
         left join public.source_corpus_epochs e
           on e.tenant_id = d.tenant_id and e.corpus_id = d.corpus_id
         where d.route_id = $1::uuid
           and d.source_id = $2
           and d.stale = false
           and d.expires_at > clock_timestamp()
           and c.lifecycle_state = 'active'
           and c.current_head_revision = d.source_revision
           and coalesce(e.discovery_epoch, 1) = d.discovery_epoch
       ) as valid`,
      [routeId, sourceId],
      'check source route dependency validity',
    );
    return Boolean(res.rows[0]?.valid);
  }

  async advanceExplorationTurnCas(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly actorId: string;
    readonly conversationId: string;
    readonly expectedTurnRevision: number;
    readonly stateJson: string;
    readonly ttlMs?: number;
  }): Promise<PersistedExplorationRecord> {
    if (Buffer.byteLength(input.stateJson, 'utf8') > 16384) {
      throw new SourceAuthorityError('SOURCE_AUTHORITY_INVALID', 400, 'Exploration state exceeds 16KiB cap.');
    }
    const ttlMs = Math.max(1000, input.ttlMs ?? 24 * 3600 * 1000);
    return runSourceTransaction(this.client, 'advance source exploration turn via CAS', async tx => {
      const epochRes = await queryPostgres<{ discovery_epoch: string | number }>(
        tx,
        'select discovery_epoch from public.source_corpus_epochs where tenant_id = $1 and corpus_id = $2',
        [input.tenantId, input.corpusId],
        'read corpus epoch for exploration turn',
      );
      const discoveryEpoch = epochRes.rows[0] ? Number(epochRes.rows[0].discovery_epoch) : 1;

      if (input.expectedTurnRevision === 0) {
        const inserted = await queryPostgres<ExplorationRow>(
          tx,
          `insert into public.source_explorations (
             tenant_id, corpus_id, actor_id, conversation_id, turn_revision,
             discovery_epoch, state_json, expires_at
           )
           values ($1,$2,$3,$4,1,$5,$6,clock_timestamp() + ($7 * interval '1 millisecond'))
           on conflict (tenant_id, corpus_id, actor_id, conversation_id) do nothing
           returning *`,
          [input.tenantId, input.corpusId, input.actorId, input.conversationId, discoveryEpoch, input.stateJson, ttlMs],
          'insert initial source exploration turn',
        );
        if (!inserted.rows[0]) {
          throw new SourceAuthorityError('SOURCE_EXPLORATION_CONFLICT', 409, 'Exploration turn revision CAS conflict.');
        }
        return mapExploration(inserted.rows[0]);
      }

      const nextRev = input.expectedTurnRevision + 1;
      const updated = await queryPostgres<ExplorationRow>(
        tx,
        `update public.source_explorations
         set turn_revision = $5,
             discovery_epoch = $6,
             state_json = $7,
             expires_at = clock_timestamp() + ($8 * interval '1 millisecond'),
             updated_at = clock_timestamp()
         where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
           and turn_revision = $9
         returning *`,
        [
          input.tenantId, input.corpusId, input.actorId, input.conversationId,
          nextRev, discoveryEpoch, input.stateJson, ttlMs, input.expectedTurnRevision,
        ],
        'update source exploration turn via CAS',
      );
      if (!updated.rows[0]) {
        throw new SourceAuthorityError('SOURCE_EXPLORATION_CONFLICT', 409, 'Exploration turn revision CAS conflict.');
      }
      return mapExploration(updated.rows[0]);
    });
  }
}
