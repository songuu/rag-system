import {
  PostgresQueryError,
  queryPostgres,
  withPostgresTransaction,
  type PostgresQueryClient,
} from '../postgres/client';
type PostgresTransactionPool = Parameters<typeof withPostgresTransaction>[0];
export type PostgresConnectorClient = PostgresQueryClient | (PostgresQueryClient & PostgresTransactionPool);

async function runConnectorTransaction<T>(
  client: PostgresConnectorClient,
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
    throw new ConnectorSyncError('CONNECTOR_SYNC_STORE_UNAVAILABLE', 503, 'PostgreSQL transaction client is unavailable.');
  } catch (error) {
    if (error instanceof PostgresQueryError && error.cause instanceof ConnectorSyncError) {
      throw error.cause;
    }
    throw error;
  }
}
import {
  buildCheckpointPayload,
  CONNECTOR_SYNC_CHECKPOINT_SCHEMA,
  ConnectorSyncError,
  type ConnectorAclMappingStatus,
  type ConnectorSourceAclMapping,
  type ConnectorSyncCheckpoint,
  type ConnectorSyncProvider,
  type ConnectorSyncStorePort,
} from './connector-sync-coordinator';

interface AclRow {
  tenant_id: string;
  corpus_id: string;
  provider: ConnectorSyncProvider;
  namespace_key: string;
  mapping_revision: string | number;
  mapping_status: ConnectorAclMappingStatus;
  allowed_role_map_json: string;
  mapping_digest: string;
  verified_by_actor_id: string | null;
  verified_at: Date | string | null;
}

interface CheckpointRow {
  tenant_id: string;
  corpus_id: string;
  provider: ConnectorSyncProvider;
  namespace_key: string;
  checkpoint_revision: string | number;
  cursor_token: string | null;
  observation_digest: string;
  acl_mapping_revision: string | number;
  acl_mapping_digest: string;
  last_request_id: string;
  synced_document_count: number;
  no_longer_visible_count: number;
  checkpoint_digest: string;
  updated_at: Date | string;
}

function toIso(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapCheckpointRow(row: CheckpointRow): ConnectorSyncCheckpoint {
  return Object.freeze({
    schemaVersion: CONNECTOR_SYNC_CHECKPOINT_SCHEMA,
    tenantId: row.tenant_id,
    corpusId: row.corpus_id,
    provider: row.provider,
    namespaceKey: row.namespace_key,
    checkpointRevision: Number(row.checkpoint_revision),
    cursorToken: row.cursor_token,
    observationDigest: row.observation_digest,
    aclMappingRevision: Number(row.acl_mapping_revision),
    aclMappingDigest: row.acl_mapping_digest,
    lastRequestId: row.last_request_id,
    syncedDocumentCount: Number(row.synced_document_count),
    noLongerVisibleCount: Number(row.no_longer_visible_count),
    checkpointDigest: row.checkpoint_digest,
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
  });
}

export class PostgresConnectorSyncStore implements ConnectorSyncStorePort {
  private readonly client: PostgresConnectorClient;
  constructor(client: PostgresConnectorClient) {
    this.client = client;
  }

  async getAclMapping(scope: {
    tenantId: string;
    corpusId: string;
    provider: ConnectorSyncProvider;
    namespaceKey: string;
  }): Promise<ConnectorSourceAclMapping | null> {
    const result = await queryPostgres<AclRow>(
      this.client,
      `select tenant_id, corpus_id, provider, namespace_key, mapping_revision, mapping_status,
              allowed_role_map_json, mapping_digest, verified_by_actor_id, verified_at
       from public.connector_source_acl_mappings
       where tenant_id = $1 and corpus_id = $2 and provider = $3 and namespace_key = $4`,
      [scope.tenantId, scope.corpusId, scope.provider, scope.namespaceKey],
      'read connector source ACL mapping',
    );
    const row = result.rows[0];
    if (!row) return null;
    const allowedRoleMap = JSON.parse(row.allowed_role_map_json) as Record<string, readonly string[]>;
    return Object.freeze({
      tenantId: row.tenant_id,
      corpusId: row.corpus_id,
      provider: row.provider,
      namespaceKey: row.namespace_key,
      mappingRevision: Number(row.mapping_revision),
      status: row.mapping_status,
      allowedRoleMap: Object.freeze(allowedRoleMap),
      mappingDigest: row.mapping_digest,
      verifiedByActorId: row.verified_by_actor_id,
      verifiedAt: toIso(row.verified_at),
    });
  }

  async getCheckpoint(scope: {
    tenantId: string;
    corpusId: string;
    provider: ConnectorSyncProvider;
    namespaceKey: string;
  }): Promise<ConnectorSyncCheckpoint | null> {
    const result = await queryPostgres<CheckpointRow>(
      this.client,
      `select tenant_id, corpus_id, provider, namespace_key, checkpoint_revision, cursor_token,
              observation_digest, acl_mapping_revision, acl_mapping_digest, last_request_id,
              synced_document_count, no_longer_visible_count, checkpoint_digest, updated_at
       from public.connector_sync_checkpoints
       where tenant_id = $1 and corpus_id = $2 and provider = $3 and namespace_key = $4`,
      [scope.tenantId, scope.corpusId, scope.provider, scope.namespaceKey],
      'read connector sync checkpoint',
    );
    const row = result.rows[0];
    return row ? mapCheckpointRow(row) : null;
  }

  async advanceCheckpointCas(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly provider: ConnectorSyncProvider;
    readonly namespaceKey: string;
    readonly expectedRevision: number;
    readonly requestId: string;
    readonly cursorToken: string | null;
    readonly observationDigest: string;
    readonly aclMappingRevision: number;
    readonly aclMappingDigest: string;
    readonly syncedDocumentCount: number;
    readonly noLongerVisibleCount: number;
  }): Promise<ConnectorSyncCheckpoint> {
    const nextRevision = input.expectedRevision + 1;
    const { checkpointJson, checkpointDigest } = buildCheckpointPayload({
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      provider: input.provider,
      namespaceKey: input.namespaceKey,
      checkpointRevision: nextRevision,
      cursorToken: input.cursorToken,
      observationDigest: input.observationDigest,
      aclMappingRevision: input.aclMappingRevision,
      aclMappingDigest: input.aclMappingDigest,
      lastRequestId: input.requestId,
      syncedDocumentCount: input.syncedDocumentCount,
      noLongerVisibleCount: input.noLongerVisibleCount,
    });

    return runConnectorTransaction(this.client, 'advance connector sync checkpoint', async tx => {
      let row: CheckpointRow | undefined;
      if (input.expectedRevision === 0) {
        const inserted = await queryPostgres<CheckpointRow>(
          tx,
          `insert into public.connector_sync_checkpoints (
             tenant_id, corpus_id, provider, namespace_key, checkpoint_revision,
             cursor_token, observation_digest, acl_mapping_revision, acl_mapping_digest,
             last_request_id, synced_document_count, no_longer_visible_count,
             checkpoint_json, checkpoint_digest
           )
           values ($1,$2,$3,$4,1,$5,$6,$7,$8,$9::uuid,$10,$11,$12,$13)
           on conflict (tenant_id, corpus_id, provider, namespace_key) do nothing
           returning tenant_id, corpus_id, provider, namespace_key, checkpoint_revision, cursor_token,
                     observation_digest, acl_mapping_revision, acl_mapping_digest, last_request_id,
                     synced_document_count, no_longer_visible_count, checkpoint_digest, updated_at`,
          [
            input.tenantId, input.corpusId, input.provider, input.namespaceKey,
            input.cursorToken, input.observationDigest, input.aclMappingRevision, input.aclMappingDigest,
            input.requestId, input.syncedDocumentCount, input.noLongerVisibleCount,
            checkpointJson, checkpointDigest,
          ],
          'insert initial connector sync checkpoint',
        );
        row = inserted.rows[0];
      } else {
        const updated = await queryPostgres<CheckpointRow>(
          tx,
          `update public.connector_sync_checkpoints
           set checkpoint_revision = $5,
               cursor_token = $6,
               observation_digest = $7,
               acl_mapping_revision = $8,
               acl_mapping_digest = $9,
               last_request_id = $10::uuid,
               synced_document_count = $11,
               no_longer_visible_count = $12,
               checkpoint_json = $13,
               checkpoint_digest = $14,
               updated_at = clock_timestamp()
           where tenant_id = $1 and corpus_id = $2 and provider = $3 and namespace_key = $4
             and checkpoint_revision = $15
           returning tenant_id, corpus_id, provider, namespace_key, checkpoint_revision, cursor_token,
                     observation_digest, acl_mapping_revision, acl_mapping_digest, last_request_id,
                     synced_document_count, no_longer_visible_count, checkpoint_digest, updated_at`,
          [
            input.tenantId, input.corpusId, input.provider, input.namespaceKey,
            nextRevision, input.cursorToken, input.observationDigest,
            input.aclMappingRevision, input.aclMappingDigest, input.requestId,
            input.syncedDocumentCount, input.noLongerVisibleCount,
            checkpointJson, checkpointDigest, input.expectedRevision,
          ],
          'advance connector sync checkpoint via CAS',
        );
        row = updated.rows[0];
      }

      if (!row) {
        throw new ConnectorSyncError('CONNECTOR_SYNC_CHECKPOINT_CONFLICT', 409, 'Connector checkpoint CAS conflict.');
      }

      await queryPostgres(
        tx,
        `insert into public.connector_sync_checkpoint_history (
           tenant_id, corpus_id, provider, namespace_key, checkpoint_revision,
           predecessor_revision, request_id, observation_digest,
           acl_mapping_revision, acl_mapping_digest, checkpoint_digest
         )
         values ($1,$2,$3,$4,$5,$6,$7::uuid,$8,$9,$10,$11)`,
        [
          input.tenantId, input.corpusId, input.provider, input.namespaceKey,
          nextRevision, input.expectedRevision === 0 ? null : input.expectedRevision,
          input.requestId, input.observationDigest,
          input.aclMappingRevision, input.aclMappingDigest, checkpointDigest,
        ],
        'append connector sync checkpoint history',
      );

      return mapCheckpointRow(row);
    });
  }
}
