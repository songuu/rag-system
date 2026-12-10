import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {CORPUS_ROOT_PUBLISHER_FUNCTIONS,CORPUS_SHARED_READER_FUNCTIONS,CORPUS_ROOT_PRIVATE_HELPERS,CORPUS_ROOT_PRIVATE_TABLES} from '../documents/corpus-root-protocol-sql.mjs';
import {CORPUS_CANDIDATE_READER_FUNCTIONS,CORPUS_CANDIDATE_PRIVATE_HELPERS,CORPUS_CANDIDATE_PRIVATE_TABLES} from '../documents/corpus-candidate-protocol-sql.mjs';
import {CORPUS_CANDIDATE_FILTER_FUNCTIONS} from '../documents/corpus-prefilter-protocol-sql.mjs';
import {CORPUS_QUERY_RESOURCE_FUNCTIONS} from '../documents/corpus-query-protocol-sql.mjs';
import {CORPUS_BACKUP_FUNCTIONS,CORPUS_BACKUP_PRIVATE_HELPERS,CORPUS_BACKUP_PRIVATE_TABLES} from '../documents/corpus-backup-protocol-sql.mjs';
import {
  Pool,
  type PoolClient,
  type PoolConfig,
  type QueryResultRow,
} from 'pg';
import {
  getPostgresRuntimeConfig,
  isPostgresConfigured,
  type PostgresRuntimeConfig,
} from './env';

export interface PostgresQueryResult<T> {
  rows: T[];
  rowCount: number | null;
}

export interface PostgresQueryClient {
  query<T>(text: string, values?: unknown[]): Promise<PostgresQueryResult<T>>;
  withTransaction?<T>(
    operation: string,
    work: (client: PostgresQueryClient) => Promise<T>
  ): Promise<T>;
}

interface PostgresPoolLike {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  end(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
}

interface PostgresTransactionPoolLike extends PostgresPoolLike {
  connect(): Promise<PoolClient>;
}

type PostgresPoolFactory = (config: PoolConfig) => PostgresPoolLike;

interface CachedPool {
  signature: string;
  pool: PostgresPoolLike;
  client: PostgresQueryClient;
}

interface ExplicitTransactionContext {
  root: PostgresQueryClient;
  transaction: PostgresQueryClient;
  active: boolean;
  failure?: unknown;
}
const explicitTransactions = new AsyncLocalStorage<ExplicitTransactionContext>();

/** Opt in only when multiple captured stores must commit as one mutation. */
export async function withPostgresClientContext<T>(root: PostgresQueryClient,
  transaction: PostgresQueryClient, work: () => Promise<T>): Promise<T> {
  const context: ExplicitTransactionContext = { root, transaction, active: true };
  return explicitTransactions.run(context, async () => {
    try {
      const result = await work();
      if (context.failure !== undefined) throw context.failure;
      return result;
    } finally {
      // Detached callbacks must never reuse a released transaction connection.
      context.active = false;
    }
  });
}

let cachedPool: CachedPool | null = null;
let expectedSchemaChecksumPromise: Promise<string> | null = null;
const EXPECTED_SCHEMA_VERSION = '0048';
const EXPECTED_SCHEMA_FILENAME = '0048_corpus_snapshot_manifest_cache.sql';

export class PostgresQueryError extends Error {
  readonly operation: string;
  readonly code?: string;
  readonly constraint?: string;

  constructor(operation: string, cause: unknown) {
    super(`PostgreSQL operation failed: ${operation}`, { cause });
    this.name = 'PostgresQueryError';
    this.operation = operation;
    this.code = readErrorCode(cause);
    this.constraint = readErrorConstraint(cause);
  }
}

export function buildPostgresPoolConfig(config: PostgresRuntimeConfig): PoolConfig {
  return {
    connectionString: config.databaseUrl,
    max: config.maxConnections,
    idleTimeoutMillis: config.idleTimeoutMs,
    connectionTimeoutMillis: config.connectionTimeoutMs,
    application_name: 'rag-system',
    ssl: resolveSsl(config),
  };
}

export function createPostgresQueryClient(
  config: PostgresRuntimeConfig,
  poolFactory: PostgresPoolFactory = (poolConfig) => new Pool(poolConfig)
): PostgresQueryClient {
  const pool = poolFactory(buildPostgresPoolConfig(config));
  attachIdlePoolErrorHandler(pool);
  return wrapPool(pool);
}

export function getPostgresClient(
  config: PostgresRuntimeConfig = getPostgresRuntimeConfig()
): PostgresQueryClient | null {
  if (!isPostgresConfigured(config)) return null;

  const signature = poolSignature(config);
  if (!cachedPool || cachedPool.signature !== signature) {
    const previous = cachedPool;
    const pool = new Pool(buildPostgresPoolConfig(config));
    attachIdlePoolErrorHandler(pool);
    cachedPool = {
      signature,
      pool,
      client: wrapPool(pool),
    };
    if (previous) {
      previous.pool.end().catch((error) => {
        console.warn('[postgres] failed to close replaced connection pool:', safeErrorCode(error));
      });
    }
  }

  return cachedPool.client;
}

function attachIdlePoolErrorHandler(pool: PostgresPoolLike): void {
  pool.on?.('error', (error) => {
    // An idle pooled connection can fail outside a request. Keep the event handled
    // and expose only a safe code; readiness will surface database availability.
    console.error('[postgres] idle connection failed:', safeErrorCode(error));
  });
}

export async function closePostgresPool(): Promise<void> {
  const current = cachedPool;
  cachedPool = null;
  if (current) await current.pool.end();
}

export async function queryPostgres<T>(
  client: PostgresQueryClient,
  text: string,
  values: unknown[] = [],
  operation: string
): Promise<PostgresQueryResult<T>> {
  try {
    return await client.query<T>(text, values);
  } catch (error) {
    if (error instanceof PostgresQueryError) throw error;
    throw new PostgresQueryError(operation, error);
  }
}

export async function withPostgresTransaction<T>(
  pool: PostgresTransactionPoolLike,
  operation: string,
  work: (client: PostgresQueryClient) => Promise<T>
): Promise<T> {
  const connection = await pool.connect();
  try {
    await connection.query('begin');
    const result = await work(wrapPool(connection));
    await connection.query('commit');
    return result;
  } catch (error) {
    try {
      await connection.query('rollback');
    } catch {
      // Preserve the original operation failure; pool eviction handles a broken connection.
    }
    throw error instanceof PostgresQueryError
      ? error
      : new PostgresQueryError(operation, error);
  } finally {
    connection.release();
  }
}

export async function checkPostgresReadiness(
  config: PostgresRuntimeConfig = getPostgresRuntimeConfig(),
  client: PostgresQueryClient | null = getPostgresClient(config)
): Promise<{ connected: boolean; schemaReady: boolean }> {
  if (!client) return { connected: false, schemaReady: false };
  const expectedChecksum = await getExpectedSchemaChecksum();
  const result = await queryPostgres<{
    connected: boolean;
    schema_ready: boolean;
  }>(
    client,
    `select
       true as connected,
       to_regclass('public.rag_schema_migrations') is not null
         and to_regclass('public.tenants') is not null
         and to_regclass('public.corpora') is not null
         and to_regclass('public.rag_auth_principals') is not null
         and to_regclass('public.rag_workspace_members') is not null
         and to_regclass('public.rag_knowledge_members') is not null
         and to_regclass('public.rag_auth_login_transactions') is not null
         and to_regclass('public.rag_auth_sessions') is not null
         and to_regclass('public.rag_auth_api_credentials') is not null
         and to_regclass('public.rag_auth_audit_events') is not null
         and to_regclass('public.knowledge_base_config_heads') is not null
         and to_regclass('public.knowledge_base_config_revisions') is not null
         and to_regclass('public.knowledge_base_config_audit_events') is not null
         and to_regclass('public.document_assets') is not null
         and to_regclass('public.object_blobs') is not null
         and to_regclass('public.index_jobs') is not null
         and to_regclass('public.traces') is not null
         and to_regclass('public.observations') is not null
         and to_regclass('public.trace_scores') is not null
         and to_regclass('public.maic_courses') is not null
         and to_regclass('public.maic_classroom_sessions') is not null
         and to_regclass('public.prompt_optimizer_model_profiles') is not null
         and to_regclass('public.prompt_optimizer_workspaces') is not null
         and to_regclass('public.prompt_optimizer_versions') is not null
         and to_regclass('public.graph_active_snapshots') is not null
         and to_regclass('public.graph_build_jobs') is not null
         and to_regclass('public.graph_snapshot_lifecycle') is not null
         and to_regclass('public.graph_publication_outbox') is not null
         and to_regclass('public.mirofish_projects') is not null
         and to_regclass('public.elasticsearch_lexical_chunks') is not null
         and to_regclass('public.elasticsearch_lexical_outbox') is not null
         and to_regclass('public.document_publication_collection_reservations') is not null
         and to_regclass('public.document_publication_heads') is not null
         and to_regclass('public.document_publication_attempts') is not null
         and to_regclass('public.document_publication_observations') is not null
         and to_regclass('public.document_publication_assets') is not null
         and to_regclass('public.document_publication_asset_chunks') is not null
         and to_regclass('public.elasticsearch_publication_operations') is not null
         and to_regclass('public.document_publication_provider_seals') is not null
         and to_regclass('public.document_publication_prior_assets') is not null
         and to_regclass('public.document_publication_receipts') is not null
         and to_regprocedure('public.rag_publication_control(text,text,text,text,jsonb)') is not null
         and to_regprocedure('public.rag_knowledge_config_has_publications(text,text)') is not null
         and to_regprocedure('public.rag_lock_knowledge_config(text,text,boolean)') is not null
         and to_regclass('public.ingestion_uploads') is not null
         and to_regclass('public.ingestion_upload_chunks') is not null
         and to_regclass('public.ingestion_jobs') is not null
         and to_regprocedure('public.rag_lock_ingestion_authorization(text,text,text,text)') is not null
         and to_regprocedure('public.rag_stage_publication_asset(text,text,text,bigint,bigint,uuid,text,text,text,bytea,bytea,jsonb)') is not null
         and to_regprocedure('public.rag_read_staged_publication_asset(text,text,text,bigint,bigint,uuid,text)') is not null
         and to_regprocedure('public.rag_elasticsearch_publication_operation(text,text,text,text,jsonb)') is not null
         and to_regclass('public.corpus_build_requests') is not null
         and to_regclass('public.corpus_build_members') is not null
         and to_regprocedure('public.rag_corpus_build_frame(text[])') is not null
         and to_regprocedure('public.rag_corpus_build_hash(text[])') is not null
         and to_regprocedure('public.rag_corpus_build_shard(text)') is not null
         and to_regprocedure('public.rag_assert_corpus_build_scope(uuid,text,text)') is not null
         and to_regprocedure('public.rag_corpus_build_configuration(text,text)') is not null
         and to_regprocedure('public.rag_corpus_build_snapshot(text,text,jsonb)') is not null
         and to_regprocedure('public.rag_corpus_build_receipt(public.corpus_build_requests)') is not null
         and to_regprocedure('public.rag_keep_corpus_build_header()') is not null
         and to_regprocedure('public.rag_keep_corpus_build_member()') is not null
         and to_regprocedure('public.rag_request_corpus_build(uuid,text,text,jsonb)') is not null
         and to_regprocedure('public.rag_read_corpus_build(uuid,text,text)') is not null
         and to_regprocedure('public.rag_read_corpus_build_members(uuid,text,text,text,integer)') is not null
         and to_regprocedure('public.rag_assert_corpus_build_current(public.corpus_build_requests)') is not null
         and to_regprocedure('public.rag_claim_corpus_build(uuid,text,text,bigint,integer)') is not null
         and to_regprocedure('public.rag_renew_corpus_build(uuid,text,text,uuid,bigint,integer)') is not null
         and to_regprocedure('public.rag_abandon_corpus_build(uuid,text,text,uuid,bigint)') is not null
         and to_regclass('public.corpus_shard_attempts') is not null
         and to_regclass('public.corpus_shard_intents') is not null
         and to_regprocedure('public.rag_prepare_corpus_shard_intents(uuid,text,text,uuid,bigint)') is not null
         and to_regprocedure('public.rag_read_corpus_shard_intents(uuid,text,text,bigint)') is not null
         and to_regprocedure('public.rag_corpus_shard_input_digest(uuid,text,text,integer)') is not null
         and to_regprocedure('public.rag_corpus_shard_intent_receipt(public.corpus_shard_attempts)') is not null
         and to_regprocedure('public.rag_keep_corpus_shard_attempt()') is not null
         and to_regprocedure('public.rag_keep_corpus_shard_intent()') is not null
         and to_regprocedure('public.rag_read_corpus_prepared_feed(uuid,text,text,uuid,bigint,integer,integer,jsonb)') is not null
         and to_regprocedure('public.rag_assert_corpus_feed_headers(public.corpus_build_requests)') is not null
         and to_regclass('public.corpus_provider_operations') is not null
         and to_regclass('public.corpus_provider_steps') is not null
         and to_regclass('public.corpus_provider_observations') is not null
         and to_regprocedure('public.rag_corpus_provider_dispatch(uuid,text,text,uuid,bigint,integer,text,uuid,text,jsonb)') is not null
         and to_regprocedure('public.rag_read_corpus_provider_dispatch(uuid,text,text,bigint,integer,text,integer,integer)') is not null
         and to_regprocedure('public.rag_corpus_dispatch_operation_receipt(public.corpus_provider_operations)') is not null
         and to_regprocedure('public.rag_corpus_dispatch_step_receipt(public.corpus_provider_steps)') is not null
         and to_regprocedure('public.rag_corpus_dispatch_source_batch(uuid,integer,integer,jsonb,jsonb)') is not null
         and to_regprocedure('public.rag_corpus_dispatch_owner_held(uuid)') is not null
         and to_regprocedure('public.rag_keep_corpus_provider_operation()') is not null
         and to_regprocedure('public.rag_keep_corpus_provider_step()') is not null
         and to_regprocedure('public.rag_keep_corpus_provider_observation()') is not null
         and to_regprocedure('public.rag_corpus_dispatch_pin(public.corpus_provider_operations,text)') is not null
         and to_regprocedure('public.rag_publication_writer_fingerprint_before_corpus_dispatch(uuid)') is not null
         and to_regclass('public.corpus_trusted_seal_attempts') is not null
         and to_regclass('public.corpus_provider_trusted_seals') is not null
         and to_regclass('public.corpus_trusted_seal_events') is not null
         and to_regprocedure('public.rag_corpus_trusted_seal(uuid,text,text,uuid,bigint,integer,uuid,text,jsonb)') is not null
         and to_regprocedure('public.rag_read_corpus_trusted_seal(uuid,text,text,bigint,integer)') is not null
         and to_regprocedure('public.rag_corpus_trusted_actor(uuid,text)') is not null
         and to_regprocedure('public.rag_corpus_trusted_seal_receipt(public.corpus_trusted_seal_attempts)') is not null
         and to_regprocedure('public.rag_corpus_trusted_provider_receipt(public.corpus_provider_trusted_seals)') is not null
         and to_regprocedure('public.rag_assert_corpus_trusted_seal_owner(public.corpus_trusted_seal_attempts,uuid)') is not null
         and to_regprocedure('public.rag_assert_corpus_trusted_seal_current(public.corpus_trusted_seal_attempts,uuid,boolean)') is not null
         and to_regprocedure('public.rag_keep_corpus_trusted_seal_attempt()') is not null
         and to_regprocedure('public.rag_keep_corpus_trusted_provider_seal()') is not null
         and to_regprocedure('public.rag_keep_corpus_trusted_seal_event()') is not null
         ${CORPUS_ROOT_PRIVATE_TABLES.map(n=>"and to_regclass('public."+n+"') is not null").join('\n         ')}
         ${[...CORPUS_ROOT_PUBLISHER_FUNCTIONS,...CORPUS_SHARED_READER_FUNCTIONS,...CORPUS_ROOT_PRIVATE_HELPERS].map(s=>"and to_regprocedure('public."+s+"') is not null").join('\n         ')}
         ${CORPUS_CANDIDATE_PRIVATE_TABLES.map(n=>"and to_regclass('public."+n+"') is not null").join('\n         ')}
         ${CORPUS_BACKUP_PRIVATE_TABLES.map(n=>"and to_regclass('public."+n+"') is not null").join('\n         ')}
         ${[...CORPUS_BACKUP_FUNCTIONS,...CORPUS_BACKUP_PRIVATE_HELPERS].map(s=>"and to_regprocedure('public."+s+"') is not null").join('\n         ')}
         ${[...CORPUS_CANDIDATE_READER_FUNCTIONS,...CORPUS_CANDIDATE_PRIVATE_HELPERS,...CORPUS_CANDIDATE_FILTER_FUNCTIONS,...CORPUS_QUERY_RESOURCE_FUNCTIONS].map(s=>"and to_regprocedure('public."+s+"') is not null").join('\n         ')}
         and to_regprocedure('public.rag_keep_publication_catalog_identity()') is not null
         and to_regprocedure('public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean)') is not null
         and to_regprocedure('public.rag_read_publication_view(text,text,text[])') is not null
         and to_regprocedure('public.rag_read_publication_source(text,text,text,bigint,bigint,uuid,text,text[],text)') is not null
         and to_regprocedure('public.rag_record_publication_seal(text,text,text,bigint,bigint,uuid,text,text,text,text,text,text,text,text)') is not null
         and to_regprocedure('public.rag_publish_document_generation(text,text,text,bigint,bigint,uuid,text,text)') is not null
         and to_regclass('public.document_publication_withdrawals') is not null
         and to_regclass('public.publication_cleanup_requests') is not null
         and to_regclass('public.publication_request_admissions') is not null
         and to_regclass('public.publication_reenable_requests') is not null
         and to_regclass('public.publication_resource_backends') is not null
         and to_regclass('public.publication_resources') is not null
         and to_regclass('public.publication_resource_roots') is not null
         and to_regclass('public.publication_resource_root_members') is not null
         and to_regclass('public.publication_resource_pins') is not null
         and to_regclass('public.publication_resource_pin_members') is not null
         and to_regclass('public.publication_resource_gc_proofs') is not null
         and to_regclass('public.publication_resource_pin_reconciliations') is not null
         and to_regclass('public.publication_lifecycle_http_requests') is not null
         and to_regprocedure('public.rag_request_publication_withdrawal(uuid,text,text,text,bigint,text,text,text[])') is not null
         and to_regprocedure('public.rag_read_publication_withdrawal(uuid,text,text,text,text[])') is not null
         and to_regprocedure('public.rag_read_publication_lifecycle_state(text,text,text,text[])') is not null
         and to_regprocedure('public.rag_read_publication_reenable_preparation(text,text,text,bigint,text[])') is not null
         and to_regprocedure('public.rag_request_publication_reenable(uuid,text,text,text,bigint,text,text,text,uuid,bigint,text,jsonb,text[])') is not null
         and to_regprocedure('public.rag_read_publication_reenable_request(uuid,text,text,text,text[])') is not null
         and to_regprocedure('public.rag_acquire_publication_reader_pin(uuid,text,text,jsonb,text[])') is not null
         and to_regprocedure('public.rag_finish_publication_reader_pin(uuid,text,text,boolean)') is not null
         and to_regprocedure('public.rag_inspect_publication_cleanup_references(uuid,text,text,text,text[])') is not null
         and to_regprocedure('public.rag_bind_publication_lifecycle_http_request(uuid,text,text,text,text[])') is not null
         and to_regprocedure('public.rag_read_publication_lifecycle_http_request_id(text,text,text,uuid,text[])') is not null
         and to_regprocedure('public.rag_begin_publication_claim(uuid,text,text[])') is not null
         and to_regprocedure('public.rag_publish_publication_claim(uuid,bigint,bigint,uuid,text,text)') is not null
         and exists (
           select 1
           from public.rag_schema_migrations
           where version = $1 and checksum = $2
         )
         and exists (
           select 1
           from public.tenants tenant
           join public.corpora corpus
             on corpus.tenant_id = tenant.id
           where tenant.id = $3 and corpus.id = $4
         ) as schema_ready`,
    [
      EXPECTED_SCHEMA_VERSION,
      expectedChecksum,
      config.defaultTenantId,
      config.defaultCorpusId,
    ],
    'check database readiness'
  );
  const row = result.rows[0];
  return {
    connected: row?.connected === true,
    schemaReady: row?.schema_ready === true,
  };
}

async function getExpectedSchemaChecksum(): Promise<string> {
  expectedSchemaChecksumPromise ??= readFile(
    path.join(
      process.env.RAG_RELEASE_DIR?.trim() || process.cwd(),
      'db',
      'postgres',
      'migrations',
      EXPECTED_SCHEMA_FILENAME
    )
  ).then((sql) => createHash('sha256')
    .update(sql.toString('utf8').replace(/\r\n?/g, '\n'))
    .digest('hex'));
  try {
    return await expectedSchemaChecksumPromise;
  } catch (error) {
    expectedSchemaChecksumPromise = null;
    throw new PostgresQueryError('load expected schema checksum', error);
  }
}

function wrapPool(pool: PostgresPoolLike): PostgresQueryClient {
  const client: PostgresQueryClient = {
    async query<T>(text: string, values: unknown[] = []): Promise<PostgresQueryResult<T>> {
      const context = explicitTransactions.getStore();
      if (context?.active && context.root === client) return context.transaction.query<T>(text, values);
      const result = await pool.query(text, values);
      return {
        rows: result.rows as T[],
        rowCount: result.rowCount,
      };
    },
  };
  if (isPostgresTransactionPoolLike(pool)) {
    client.withTransaction = async (operation, work) => {
      const context = explicitTransactions.getStore();
      if (context?.active && context.root === client) {
        try { return await work(context.transaction); }
        catch (error) { context.failure = error; throw error; }
      }
      return withPostgresTransaction(pool, operation, work);
    };
  }
  return client;
}

function isPostgresTransactionPoolLike(
  pool: PostgresPoolLike
): pool is PostgresTransactionPoolLike {
  return typeof (pool as Partial<PostgresTransactionPoolLike>).connect === 'function';
}

function resolveSsl(config: PostgresRuntimeConfig): PoolConfig['ssl'] {
  switch (config.sslMode) {
    case 'require':
      return { rejectUnauthorized: false };
    case 'verify-full':
      return { rejectUnauthorized: true };
    case 'disable':
      return false;
  }
}

function poolSignature(config: PostgresRuntimeConfig): string {
  const urlDigest = createHash('sha256').update(config.databaseUrl).digest('hex');
  return [
    urlDigest,
    config.sslMode,
    config.maxConnections,
    config.idleTimeoutMs,
    config.connectionTimeoutMs,
  ].join('|');
}

function readErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function readErrorConstraint(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('constraint' in error)) return undefined;
  const constraint = (error as { constraint?: unknown }).constraint;
  return typeof constraint === 'string' && /^[A-Za-z0-9_]{1,128}$/.test(constraint) ? constraint : undefined;
}

function safeErrorCode(error: unknown): string {
  return readErrorCode(error) || 'unknown';
}
