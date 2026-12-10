import {CORPUS_BUILD_FUNCTIONS,CORPUS_BUILD_PRIVATE_HELPERS,CORPUS_BUILD_OPERATOR_CAPABILITY_SQL} from '../src/lib/documents/corpus-build-capability-sql.mjs';
import {CORPUS_TRUSTED_SEAL_FUNCTIONS,CORPUS_TRUSTED_SEAL_ALL_PRIVATE_HELPERS,CORPUS_TRUSTED_SEAL_CAPABILITY_SQL} from '../src/lib/documents/corpus-trusted-seal-capability-sql.mjs';
import {CORPUS_ROOT_PUBLISHER_FUNCTIONS,CORPUS_SHARED_READER_FUNCTIONS,CORPUS_ROOT_ALL_PRIVATE_HELPERS,CORPUS_ROOT_CAPABILITY_SQL} from '../src/lib/documents/corpus-root-capability-sql.mjs';
import {CORPUS_CANDIDATE_READER_FUNCTIONS,CORPUS_CANDIDATE_ALL_PRIVATE_HELPERS,CORPUS_CANDIDATE_CAPABILITY_SQL} from '../src/lib/documents/corpus-candidate-capability-sql.mjs';
import {CORPUS_CANDIDATE_PRIVATE_HELPERS,CORPUS_CANDIDATE_PRIVATE_TABLES} from '../src/lib/documents/corpus-candidate-protocol-sql.mjs';
import {CORPUS_CANDIDATE_FILTER_FUNCTIONS} from '../src/lib/documents/corpus-prefilter-protocol-sql.mjs';
import {CORPUS_FILTERED_READER_FUNCTIONS,CORPUS_FILTERED_READER_ALL_PRIVATE_HELPERS,CORPUS_FILTERED_READER_CAPABILITY_SQL} from '../src/lib/documents/corpus-filtered-reader-capability-sql.mjs';
import {CORPUS_QUERY_RESOURCE_FUNCTIONS} from '../src/lib/documents/corpus-query-protocol-sql.mjs';
import {CORPUS_BACKUP_FUNCTIONS,CORPUS_BACKUP_PRIVATE_HELPERS,CORPUS_BACKUP_PRIVATE_TABLES} from '../src/lib/documents/corpus-backup-protocol-sql.mjs';
import {CORPUS_BACKUP_ALL_PRIVATE_HELPERS,CORPUS_BACKUP_CAPABILITY_SQL} from '../src/lib/documents/corpus-backup-capability-sql.mjs';
import {CORPUS_QUERY_READER_FUNCTIONS,CORPUS_QUERY_READER_ALL_PRIVATE_HELPERS,CORPUS_QUERY_READER_CAPABILITY_SQL} from '../src/lib/documents/corpus-query-reader-capability-sql.mjs';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const POSTGRES_ROOT = path.resolve(SCRIPT_DIR, '..', 'db', 'postgres');

export const DEFAULT_MIGRATIONS_DIRECTORY = path.join(POSTGRES_ROOT, 'migrations');
export const DEFAULT_BOOTSTRAP_PATH = path.join(POSTGRES_ROOT, 'bootstrap.sql');

const MIGRATION_FILENAME = /^(\d{4})_([a-z0-9][a-z0-9_-]*)\.sql$/i;
const SAFE_SCOPE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_ROLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const LOCK_SQL = "select pg_advisory_lock(hashtext('rag-system'), hashtext('schema-migrations'))";
const UNLOCK_SQL = "select pg_advisory_unlock(hashtext('rag-system'), hashtext('schema-migrations'))";
const DIRECT_READONLY_TABLES = Object.freeze([
  'public.rag_schema_migrations',
  'public.tenants',
  'public.corpora',
  'public.document_assets',
  'public.object_blobs',
  'public.index_jobs',
  'public.traces',
  'public.observations',
  'public.trace_scores',
  'public.maic_courses',
  'public.maic_classroom_sessions',
  'public.prompt_optimizer_model_profiles',
  'public.prompt_optimizer_workspaces',
  'public.prompt_optimizer_versions',
  'public.graph_active_snapshots',
  'public.graph_build_jobs',
  'public.graph_snapshot_lifecycle',
  'public.graph_publication_outbox',
  'public.elasticsearch_lexical_chunks',
  'public.elasticsearch_lexical_outbox',
]);
const DIRECT_READONLY_TABLE_LIST = DIRECT_READONLY_TABLES.join(', ');
const AUTH_TABLE_COLUMNS = Object.freeze({
  rag_auth_principals: 'id, issuer, subject, display_name, disabled, system_administrator, created_at',
  rag_workspace_members: 'principal_id, tenant_id, role',
  rag_knowledge_members: 'principal_id, tenant_id, corpus_id, role',
  rag_auth_login_transactions: 'token_hash, state, nonce, pkce_verifier, created_at, expires_at',
  rag_auth_sessions: 'token_hash, principal_id, created_at, expires_at, revoked_at',
  rag_auth_api_credentials: 'id, token_hash, principal_id, tenant_id, corpus_id, role, created_at, expires_at, revoked_at',
  rag_auth_audit_events: 'id, action, principal_id, tenant_id, corpus_id, credential_id, created_at, actor_database_role, details',
});

function revokeAuthPrivileges(quotedRole) {
  return [
    `revoke all privileges on table ${Object.keys(AUTH_TABLE_COLUMNS).map(name => `public.${name}`).join(', ')} from ${quotedRole}`,
    // Table revocation alone does not remove historical column-level grants.
    ...Object.entries(AUTH_TABLE_COLUMNS).map(([name, columns]) =>
      `revoke all privileges (${columns}) on table public.${name} from ${quotedRole}`),
  ];
}

const KNOWLEDGE_CONFIG_COLUMNS = Object.freeze({
  knowledge_base_config_heads: 'tenant_id, corpus_id, version, draft_revision, active_revision, updated_at',
  knowledge_base_config_revisions: 'tenant_id, corpus_id, revision, config_json, config_digest, index_fingerprint, actor_id, source, created_at',
  knowledge_base_config_audit_events: 'id, tenant_id, corpus_id, action, actor_id, revision, created_at, actor_database_role',
});
function revokeKnowledgeConfigPrivileges(quotedRole) {
  return [
    `revoke all privileges on table ${Object.keys(KNOWLEDGE_CONFIG_COLUMNS).map(name => `public.${name}`).join(', ')} from ${quotedRole}`,
    ...Object.entries(KNOWLEDGE_CONFIG_COLUMNS).map(([name, columns]) =>
      `revoke all privileges (${columns}) on table public.${name} from ${quotedRole}`),
    `revoke all privileges on function public.rag_knowledge_config_has_publications(text,text) from ${quotedRole}`,
    `revoke all privileges on function public.rag_lock_knowledge_config(text,text,boolean) from ${quotedRole}`,
  ];
}

const INGESTION_COLUMNS = Object.freeze({
  ingestion_uploads: 'upload_id, tenant_id, corpus_id, byte_size, chunk_count, raw_sha256, created_at',
  ingestion_upload_chunks: 'upload_id, chunk_index, data',
  ingestion_jobs: 'id, tenant_id, corpus_id, request_id, document_id, upload_id, filename, content_type, expected_chunk_hash, input_digest, actor_id, access_mode, submitted_role, api_credential_id, knowledge_json, status, attempts, max_attempts, next_attempt_at, lease_token, lease_generation, lease_expires_at, error_code, created_at, updated_at',
  ingestion_manual_retries: 'tenant_id, corpus_id, parent_request_id, retry_request_id, root_request_id, depth, intent_digest, created_at',
});
function revokeIngestionPrivileges(quotedRole) {
  return [
    `revoke all privileges on table ${Object.keys(INGESTION_COLUMNS).map(name => `public.${name}`).join(', ')} from ${quotedRole}`,
    ...Object.entries(INGESTION_COLUMNS).map(([name, columns]) =>
      `revoke all privileges (${columns}) on table public.${name} from ${quotedRole}`),
    `revoke all privileges on function public.rag_lock_ingestion_authorization(text,text,text,text) from ${quotedRole}`,
    `revoke all privileges on function public.rag_ingestion_retry_blocked(text,text,uuid) from ${quotedRole}`,
    `revoke all privileges on function public.rag_guard_ingestion_manual_retry() from ${quotedRole}`,
  ];
}

const RETRIEVAL_RECORD_COLUMNS = 'execution_id,correlation_request_id,entrypoint,actor_id,tenant_id,corpus_id,config_source,config_revision,config_digest,index_fingerprint,started_at,ended_at,elapsed_ms,terminal,code,result_count,embedding_executed,stage_names,stage_states,stage_elapsed_ms,stage_input_counts,stage_output_counts,eval_run_id';
function revokeRetrievalRecordPrivileges(quotedRole) {
  return [
    `revoke all privileges on table public.retrieval_records from ${quotedRole}`,
    `revoke all privileges (${RETRIEVAL_RECORD_COLUMNS},recorded_at,expires_at) on table public.retrieval_records from ${quotedRole}`,
    `revoke all privileges on function public.rag_keep_retrieval_record() from ${quotedRole}`,
  ];
}

const COMMERCIAL_EXTENSION_TABLES = Object.freeze([
  'connector_source_acl_mappings',
  'connector_sync_checkpoints',
  'connector_sync_checkpoint_history',
  'workspace_usage_quotas',
  'workspace_budget_reservations',
  'workspace_usage_ledger',
  'source_corpus_epochs',
  'source_catalog',
  'source_versions',
  'source_parsed_artifacts',
  'source_change_events',
  'source_route_dependencies',
  'source_explorations',
  'source_lifecycle_receipts',
]);
function revokeCommercialExtensionsPrivileges(quotedRole) {
  return [
    `revoke all privileges on table ${COMMERCIAL_EXTENSION_TABLES.map(name => `public.${name}`).join(', ')} from ${quotedRole}`,
  ];
}

export class MigrationRunnerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MigrationRunnerError';
  }
}

export async function loadMigrations(directory = DEFAULT_MIGRATIONS_DIRECTORY) {
  const entries = await readdir(directory, { withFileTypes: true });
  const descriptors = entries
    .filter((entry) => entry.isFile())
    .map((entry) => ({ filename: entry.name, match: MIGRATION_FILENAME.exec(entry.name) }))
    .filter((entry) => entry.match)
    .map(({ filename, match }) => ({
      filename,
      version: match[1],
      name: match[2],
    }))
    .sort((left, right) => left.version.localeCompare(right.version)
      || left.filename.localeCompare(right.filename));

  const seenVersions = new Set();
  for (const descriptor of descriptors) {
    if (seenVersions.has(descriptor.version)) {
      throw new MigrationRunnerError(
        `Duplicate migration version ${descriptor.version} was found.`
      );
    }
    seenVersions.add(descriptor.version);
  }

  if (descriptors.length === 0) {
    throw new MigrationRunnerError('No PostgreSQL migrations were found.');
  }

  return await Promise.all(descriptors.map(async (descriptor) => {
    const sql = await readFile(path.join(directory, descriptor.filename), 'utf8');
    return {
      ...descriptor,
      sql,
      checksum: createHash('sha256').update(normalizeSqlForChecksum(sql)).digest('hex'),
    };
  }));
}

export async function applyMigrations(client, migrations) {
  const ledger = await safeQuery(
    client,
    `select version, name, checksum
     from public.rag_schema_migrations
     order by version asc`,
    [],
    'PostgreSQL migration ledger could not be read.'
  );
  const appliedByVersion = new Map();

  for (const [index, row] of ledger.rows.entries()) {
    const version = typeof row.version === 'string' ? row.version : '';
    const local = migrations[index];
    if (!local || local.version !== version) {
      throw new MigrationRunnerError(
        `Database migration ${safeVersion(version)} is not an ordered prefix of this checkout.`
      );
    }
    if (row.name !== local.name) {
      throw new MigrationRunnerError(`Migration ${local.version} name mismatch.`);
    }
    if (row.checksum !== local.checksum) {
      throw new MigrationRunnerError(`Migration ${local.version} checksum mismatch.`);
    }
    appliedByVersion.set(version, row);
  }

  const summary = { applied: [], skipped: [] };
  for (const migration of migrations) {
    if (appliedByVersion.has(migration.version)) {
      summary.skipped.push(migration.version);
      continue;
    }

    await withTransaction(
      client,
      `PostgreSQL migration ${migration.version} failed.`,
      async () => {
        await safeQuery(
          client,
          migration.sql,
          [],
          `PostgreSQL migration ${migration.version} failed.`
        );
        await safeQuery(
          client,
          `insert into public.rag_schema_migrations (version, name, checksum)
           values ($1, $2, $3)`,
          [migration.version, migration.name, migration.checksum],
          `PostgreSQL migration ${migration.version} ledger write failed.`
        );
      }
    );
    summary.applied.push(migration.version);
  }

  return summary;
}

export async function withMigrationLock(client, work) {
  await safeQuery(
    client,
    LOCK_SQL,
    [],
    'PostgreSQL migration advisory lock could not be acquired.'
  );

  let result;
  let failure;
  try {
    result = await work();
  } catch (error) {
    failure = error;
  }

  try {
    await safeQuery(
      client,
      UNLOCK_SQL,
      [],
      'PostgreSQL migration advisory lock could not be released.'
    );
  } catch (error) {
    if (!failure) failure = error;
  }

  if (failure) throw failure;
  return result;
}

export async function ensureMigrationLedger(client, bootstrapSql) {
  await withTransaction(
    client,
    'PostgreSQL migration ledger bootstrap failed.',
    async () => {
      await safeQuery(
        client,
        bootstrapSql,
        [],
        'PostgreSQL migration ledger bootstrap failed.'
      );
    }
  );
}

export async function seedDefaultScope(client, scope) {
  assertScope(scope);
  await withTransaction(
    client,
    'PostgreSQL default scope seed failed.',
    async () => {
      await safeQuery(
        client,
        `insert into public.tenants (id, name, metadata)
         values ($1, $2, '{}'::jsonb)
         on conflict (id) do nothing`,
        [scope.tenantId, 'RAG default tenant'],
        'PostgreSQL default tenant seed failed.'
      );
      await safeQuery(
        client,
        `insert into public.corpora (id, tenant_id, name, source_kind, metadata)
         select $1, $2, $3, $4, '{}'::jsonb
         from public.tenants
         where id = $2
         on conflict (id) do nothing`,
        [scope.corpusId, scope.tenantId, 'RAG default corpus', 'application'],
        'PostgreSQL default corpus seed failed.'
      );
      const verification = await safeQuery(
        client,
        `select
           t.id as tenant_id,
           c.id as corpus_id,
           c.tenant_id as corpus_tenant_id
         from public.tenants t
         left join public.corpora c on c.id = $2
         where t.id = $1`,
        [scope.tenantId, scope.corpusId],
        'PostgreSQL default scope seed verification failed.'
      );
      const row = verification.rows[0];
      if (
        row?.tenant_id !== scope.tenantId
        || row?.corpus_id !== scope.corpusId
        || row?.corpus_tenant_id !== scope.tenantId
      ) {
        throw new MigrationRunnerError(
          'PostgreSQL default scope conflicts with an existing tenant or corpus.'
        );
      }
    }
  );
}

export function resolveSeedScope(env = process.env) {
  const tenantId = readEnv(env, 'RAG_DEFAULT_TENANT_ID')
    || readEnv(env, 'POSTGRES_DEFAULT_TENANT_ID');
  const corpusId = readEnv(env, 'RAG_DEFAULT_CORPUS_ID')
    || readEnv(env, 'POSTGRES_DEFAULT_CORPUS_ID');

  if (!tenantId && !corpusId) return null;
  if (!tenantId || !corpusId) {
    throw new MigrationRunnerError(
      'RAG_DEFAULT_TENANT_ID and RAG_DEFAULT_CORPUS_ID must be configured together.'
    );
  }
  const scope = { tenantId, corpusId };
  assertScope(scope);
  return scope;
}

export async function runMigrationSession(client, options = {}) {
  const migrations = options.migrations ?? await loadMigrations(
    options.migrationsDirectory ?? DEFAULT_MIGRATIONS_DIRECTORY
  );
  const bootstrapSql = options.bootstrapSql ?? await readFile(
    options.bootstrapPath ?? DEFAULT_BOOTSTRAP_PATH,
    'utf8'
  );
  const seedScope = options.seedScope ?? null;
  const appRole = options.appRole ?? null;
  const directReadonlyRole = options.directReadonlyRole ?? null;

  return await withMigrationLock(client, async () => {
    await ensureMigrationLedger(client, bootstrapSql);
    const summary = await applyMigrations(client, migrations);
    if (seedScope) await seedDefaultScope(client, seedScope);
    if (appRole) await grantApplicationRole(client, appRole);
    if (directReadonlyRole) await grantDirectReadonlyRole(client, directReadonlyRole);
    return {
      ...summary,
      seeded: Boolean(seedScope),
      appRoleGranted: Boolean(appRole),
    };
  });
}

export function formatCliError(error) {
  if (error instanceof MigrationRunnerError) return error.message;
  return 'PostgreSQL migration failed.';
}

export function assertDatabaseUrlHasNoSslParameters(databaseUrl) {
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    return;
  }
  const conflictingParameter = [
    'sslmode',
    'sslcert',
    'sslkey',
    'sslrootcert',
  ].find((name) => parsed.searchParams.has(name));
  if (conflictingParameter) {
    throw new MigrationRunnerError(
      `PostgreSQL database URL must not contain ${conflictingParameter}; configure TLS with POSTGRES_SSL_MODE and NODE_EXTRA_CA_CERTS.`
    );
  }
}

export function resolveDatabaseUrl(env = process.env) {
  const databaseUrl = readEnv(env, 'DATABASE_URL');
  const postgresUrl = readEnv(env, 'POSTGRES_URL');
  if (databaseUrl && postgresUrl && databaseUrl !== postgresUrl) {
    throw new MigrationRunnerError(
      'DATABASE_URL and POSTGRES_URL must not point to different databases.'
    );
  }
  return postgresUrl || databaseUrl;
}

export function resolveMigrationDatabaseUrl(env = process.env) {
  return readEnv(env, 'POSTGRES_MIGRATION_URL') || resolveDatabaseUrl(env);
}

export function resolveApplicationRole(env = process.env) {
  const role = readEnv(env, 'POSTGRES_APP_ROLE');
  if (!role) return null;
  if (!SAFE_ROLE_IDENTIFIER.test(role)) {
    throw new MigrationRunnerError(
      'POSTGRES_APP_ROLE must be a valid PostgreSQL identifier.'
    );
  }
  return role;
}

export function resolveDirectReadonlyRole(env = process.env) {
  const role = readEnv(env, 'POSTGRES_DIRECT_READONLY_ROLE');
  if (!role) return null;
  if (!SAFE_ROLE_IDENTIFIER.test(role)) {
    throw new MigrationRunnerError(
      'POSTGRES_DIRECT_READONLY_ROLE must be a valid PostgreSQL identifier.'
    );
  }
  return role;
}

export async function grantApplicationRole(client, role) {
  if (!SAFE_ROLE_IDENTIFIER.test(role || '')) {
    throw new MigrationRunnerError(
      'POSTGRES_APP_ROLE must be a valid PostgreSQL identifier.'
    );
  }
  const quotedRole = `"${role}"`;
  await withTransaction(
    client,
    'PostgreSQL application role grants failed.',
    async () => {
      for (const statement of [
        ...revokeAuthPrivileges(quotedRole),
        ...revokeKnowledgeConfigPrivileges(quotedRole),
        ...revokeIngestionPrivileges(quotedRole),
        ...revokeRetrievalRecordPrivileges(quotedRole),
        `grant select (${RETRIEVAL_RECORD_COLUMNS},recorded_at,expires_at) on table public.retrieval_records to ${quotedRole}`,
        `grant insert (${RETRIEVAL_RECORD_COLUMNS}) on table public.retrieval_records to ${quotedRole}`,
        `grant delete on table public.retrieval_records to ${quotedRole}`,
        `grant select, insert, delete on table public.ingestion_uploads, public.ingestion_upload_chunks to ${quotedRole}`,
        `grant update (byte_size, chunk_count, raw_sha256) on table public.ingestion_uploads to ${quotedRole}`,
        `grant select, insert on table public.ingestion_jobs to ${quotedRole}`,
        `grant select, insert on table public.ingestion_manual_retries to ${quotedRole}`,
        `grant execute on function public.rag_ingestion_retry_blocked(text,text,uuid) to ${quotedRole}`,
        `grant update (status, attempts, next_attempt_at, lease_token, lease_generation, lease_expires_at, error_code, updated_at) on table public.ingestion_jobs to ${quotedRole}`,
        `grant execute on function public.rag_lock_ingestion_authorization(text,text,text,text) to ${quotedRole}`,
        `grant select on table public.knowledge_base_config_heads to ${quotedRole}`,
        `grant insert (tenant_id, corpus_id) on table public.knowledge_base_config_heads to ${quotedRole}`,
        `grant update (version, draft_revision, active_revision, updated_at) on table public.knowledge_base_config_heads to ${quotedRole}`,
        `grant select, insert on table public.knowledge_base_config_revisions to ${quotedRole}`,
        `grant select on table public.knowledge_base_config_audit_events to ${quotedRole}`,
        `grant insert (id, tenant_id, corpus_id, action, actor_id, revision) on table public.knowledge_base_config_audit_events to ${quotedRole}`,
        `grant execute on function public.rag_knowledge_config_has_publications(text,text) to ${quotedRole}`,
        `grant execute on function public.rag_lock_knowledge_config(text,text,boolean) to ${quotedRole}`,
        `revoke insert, update, delete, truncate, references, trigger on table
           public.rag_schema_migrations, public.tenants, public.corpora,
           public.prompt_optimizer_versions
         from ${quotedRole}`,
        `alter default privileges in schema public
         revoke select, insert, update, delete, truncate, references, trigger
         on tables from ${quotedRole}`,
        `alter default privileges in schema public
         revoke usage, select, update on sequences from ${quotedRole}`,
        `grant usage on schema public to ${quotedRole}`,
        `grant select on table public.rag_schema_migrations to ${quotedRole}`,
        `grant select on table public.tenants, public.corpora to ${quotedRole}`,
        `grant select on table public.rag_auth_principals to ${quotedRole}`,
        `grant insert (id, issuer, subject, display_name) on table public.rag_auth_principals to ${quotedRole}`,
        `grant update (display_name) on table public.rag_auth_principals to ${quotedRole}`,
        `grant select on table public.rag_workspace_members, public.rag_knowledge_members to ${quotedRole}`,
        `grant select, insert, delete on table public.rag_auth_login_transactions to ${quotedRole}`,
        `grant select on table public.rag_auth_sessions, public.rag_auth_api_credentials to ${quotedRole}`,
        `grant insert (token_hash, principal_id, created_at, expires_at) on table public.rag_auth_sessions to ${quotedRole}`,
        `grant insert (id, token_hash, principal_id, tenant_id, corpus_id, role, created_at, expires_at)
         on table public.rag_auth_api_credentials to ${quotedRole}`,
        `grant update (revoked_at) on table public.rag_auth_sessions, public.rag_auth_api_credentials to ${quotedRole}`,
        `grant select on table public.rag_auth_audit_events to ${quotedRole}`,
        `grant insert (id, action, principal_id, tenant_id, corpus_id, credential_id, created_at)
         on table public.rag_auth_audit_events to ${quotedRole}`,
        `revoke all privileges on table
           public.document_publication_heads, public.document_publication_attempts,
           public.document_publication_observations, public.document_publication_collection_reservations
         from ${quotedRole}`,
        `revoke all privileges on function public.rag_publication_control(text,text,text,text,jsonb) from ${quotedRole}`,
        `revoke all privileges on table public.document_publication_assets,
           public.document_publication_asset_chunks from ${quotedRole}`,
        `revoke all privileges on function public.rag_stage_publication_asset(text,text,text,bigint,bigint,uuid,text,text,text,bytea,bytea,jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_staged_publication_asset(text,text,text,bigint,bigint,uuid,text) from ${quotedRole}`,
        `revoke all privileges on table public.elasticsearch_publication_operations from ${quotedRole}`,
        `revoke all privileges on function public.rag_elasticsearch_publication_operation(text,text,text,text,jsonb) from ${quotedRole}`,
        `revoke all privileges on table public.document_publication_provider_seals from ${quotedRole}`,
        `revoke all privileges on table public.document_publication_prior_assets,
           public.document_publication_receipts from ${quotedRole}`,
        `revoke all privileges on function public.rag_publication_control_before_lifecycle_epoch(text,text,text,text,jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_publish_document_generation_before_lifecycle_epoch(text,text,text,bigint,bigint,uuid,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_enqueue_publication_request_before_lifecycle_epoch(uuid,text,text,text,text,bytea,bytea,jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_request_publication_withdrawal_before_runtime(uuid,text,text,text,bigint,text,text,text[]) from ${quotedRole}`,
        `revoke all privileges on table public.corpus_build_requests, public.corpus_build_members from ${quotedRole}`,
        `revoke all privileges on function public.rag_corpus_build_frame(text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_corpus_build_hash(text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_corpus_build_shard(text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_assert_corpus_build_scope(uuid,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_corpus_build_configuration(text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_corpus_build_snapshot(text,text,jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_corpus_build_receipt(public.corpus_build_requests) from ${quotedRole}`,
        `revoke all privileges on function public.rag_keep_corpus_build_header() from ${quotedRole}`,
        `revoke all privileges on function public.rag_keep_corpus_build_member() from ${quotedRole}`,
        `revoke all privileges on function public.rag_request_corpus_build(uuid,text,text,jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_corpus_build(uuid,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_corpus_build_members(uuid,text,text,text,integer) from ${quotedRole}`,
        `revoke all privileges on function public.rag_assert_corpus_build_current(public.corpus_build_requests) from ${quotedRole}`,
        `revoke all privileges on function public.rag_claim_corpus_build(uuid,text,text,bigint,integer) from ${quotedRole}`,
        `revoke all privileges on function public.rag_renew_corpus_build(uuid,text,text,uuid,bigint,integer) from ${quotedRole}`,
        `revoke all privileges on function public.rag_abandon_corpus_build(uuid,text,text,uuid,bigint) from ${quotedRole}`,
        `revoke all privileges on table public.corpus_shard_attempts, public.corpus_shard_intents from ${quotedRole}`,
        `revoke all privileges on function public.rag_prepare_corpus_shard_intents(uuid,text,text,uuid,bigint) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_corpus_shard_intents(uuid,text,text,bigint) from ${quotedRole}`,
        `revoke all privileges on function public.rag_corpus_shard_input_digest(uuid,text,text,integer) from ${quotedRole}`,
        `revoke all privileges on function public.rag_corpus_shard_intent_receipt(public.corpus_shard_attempts) from ${quotedRole}`,
        `revoke all privileges on function public.rag_keep_corpus_shard_attempt() from ${quotedRole}`,
        `revoke all privileges on function public.rag_keep_corpus_shard_intent() from ${quotedRole}`,
        `revoke all privileges on function public.rag_keep_publication_catalog_identity() from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean) from ${quotedRole}`,
        `grant execute on function public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean) to ${quotedRole}`,
        // T07: revoke historical grants before exposing the bounded HTTP/read protocols.
        `revoke all privileges on table public.document_publication_withdrawals, public.publication_cleanup_requests, public.publication_request_admissions, public.publication_reenable_requests, public.publication_resource_backends, public.publication_resources, public.publication_resource_roots, public.publication_resource_root_members, public.publication_resource_pins, public.publication_resource_pin_members, public.publication_resource_gc_proofs, public.publication_resource_pin_reconciliations, public.publication_lifecycle_http_requests from ${quotedRole}`,
        `revoke all privileges on function public.rag_keep_publication_withdrawal_immutable() from ${quotedRole}`,
        `revoke all privileges on function public.rag_publication_withdrawal_receipt(public.document_publication_withdrawals) from ${quotedRole}`,
        `revoke all privileges on function public.rag_request_publication_withdrawal(uuid,text,text,text,bigint,text,text,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_publication_withdrawal(uuid,text,text,text,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_assert_publication_lifecycle_scope(text,text,text,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_assert_publication_submitter(jsonb,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_assert_publication_knowledge(jsonb,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_publication_control(text,text,text,text,jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_publish_document_generation(text,text,text,bigint,bigint,uuid,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_enqueue_publication_request(uuid,text,text,text,text,bytea,bytea,jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_reenable_receipt(public.publication_reenable_requests) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_publication_reenable_source(text,text,text,bigint,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_publication_reenable_preparation(text,text,text,bigint,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_request_publication_reenable(uuid,text,text,text,bigint,text,text,text,uuid,bigint,text,jsonb,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_publication_reenable_request(uuid,text,text,text,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_publication_lifecycle_state(text,text,text,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_claim_publication_request(uuid) from ${quotedRole}`,
        `revoke all privileges on function public.rag_begin_publication_claim(uuid,text,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_publish_publication_claim(uuid,bigint,bigint,uuid,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_guard_publication_backend_identity() from ${quotedRole}`,
        `revoke all privileges on function public.rag_guard_publication_resource_identity() from ${quotedRole}`,
        `revoke all privileges on function public.rag_keep_publication_reference_evidence() from ${quotedRole}`,
        `revoke all privileges on function public.rag_guard_publication_root_identity() from ${quotedRole}`,
        `revoke all privileges on function public.rag_guard_publication_root_member() from ${quotedRole}`,
        `revoke all privileges on function public.rag_reference_resource(text,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_register_publication_resource_root(uuid,text,text,text,text,bigint,text,jsonb,boolean) from ${quotedRole}`,
        `revoke all privileges on function public.rag_track_publication_resource_root() from ${quotedRole}`,
        `revoke all privileges on function public.rag_guard_publication_resource_pin() from ${quotedRole}`,
        `revoke all privileges on function public.rag_guard_publication_pin_member() from ${quotedRole}`,
        `revoke all privileges on function public.rag_publication_resource_pin_receipt(public.publication_resource_pins) from ${quotedRole}`,
        `revoke all privileges on function public.rag_insert_publication_resource_pin(uuid,text,text,text,uuid[],jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_acquire_publication_reader_pin(uuid,text,text,jsonb,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_acquire_publication_coordinator_pin(uuid,text,jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_acquire_publication_backup_pin(uuid,jsonb) from ${quotedRole}`,
        `revoke all privileges on function public.rag_finish_publication_resource_pin(uuid,text,text,text,boolean) from ${quotedRole}`,
        `revoke all privileges on function public.rag_finish_publication_reader_pin(uuid,text,text,boolean) from ${quotedRole}`,
        `revoke all privileges on function public.rag_finish_publication_backup_pin(uuid,boolean) from ${quotedRole}`,
        `revoke all privileges on function public.rag_publication_writer_fingerprint(uuid) from ${quotedRole}`,
        `revoke all privileges on function public.rag_guard_publication_writer_fence() from ${quotedRole}`,
        `revoke all privileges on function public.rag_attest_publication_reference_backend(text,uuid,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_attest_publication_writer_drained(text,uuid,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_retire_publication_resource_root(uuid,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_set_publication_root_retention(uuid,timestamptz,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_release_publication_resource_root(uuid,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_reconcile_publication_resource_pin(uuid,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_inspect_publication_cleanup_references(uuid,text,text,text,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_reserve_publication_resource_gc(uuid,text,text,text,text[],uuid) from ${quotedRole}`,
        `revoke all privileges on function public.rag_publication_lifecycle_http_request_id(uuid,text,text,text) from ${quotedRole}`,
        `revoke all privileges on function public.rag_bind_publication_lifecycle_http_request(uuid,text,text,text,text[]) from ${quotedRole}`,
        `revoke all privileges on function public.rag_read_publication_lifecycle_http_request_id(text,text,text,uuid,text[]) from ${quotedRole}`,
        `grant execute on function public.rag_request_publication_withdrawal(uuid,text,text,text,bigint,text,text,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_read_publication_withdrawal(uuid,text,text,text,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_read_publication_lifecycle_state(text,text,text,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_read_publication_reenable_preparation(text,text,text,bigint,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_request_publication_reenable(uuid,text,text,text,bigint,text,text,text,uuid,bigint,text,jsonb,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_read_publication_reenable_request(uuid,text,text,text,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_acquire_publication_reader_pin(uuid,text,text,jsonb,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_finish_publication_reader_pin(uuid,text,text,boolean) to ${quotedRole}`,
        `grant execute on function public.rag_inspect_publication_cleanup_references(uuid,text,text,text,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_bind_publication_lifecycle_http_request(uuid,text,text,text,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_read_publication_lifecycle_http_request_id(text,text,text,uuid,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_read_publication_view(text,text,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_read_document_graph_view(text,text,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_read_document_graph_snapshot(text,text,text,text[]) to ${quotedRole}`,
        `grant execute on function public.rag_read_publication_source(text,text,text,bigint,bigint,uuid,text,text[],text) to ${quotedRole}`,
        `grant execute on function public.rag_read_publication_chunk(text,text,text,bigint,bigint,uuid,text,text[],text,integer) to ${quotedRole}`,
        `grant execute on function public.rag_enqueue_publication_request(uuid,text,text,text,text,bytea,bytea,jsonb),
           public.rag_read_publication_request_state(uuid,text,text,text),
           public.rag_read_publication_request_result(uuid,text,text,text) to ${quotedRole}`,
        `revoke all privileges on table public.publication_requests, public.publication_operation_intents,
           public.publication_grant_events, public.document_graph_dispatches, public.document_graph_publication_seals from ${quotedRole}`,
        `revoke all privileges on function
           public.rag_record_publication_seal(text,text,text,bigint,bigint,uuid,text,text,text,text,text,text,text,text),
           public.rag_publish_document_generation(text,text,text,bigint,bigint,uuid,text,text),
           public.rag_claim_publication_request(uuid),
           public.rag_record_document_graph_seal(text,text,text,bigint,bigint,uuid,text,text,text,text),
           public.rag_record_document_graph_seal(text,text,text,bigint,bigint,uuid,text,text,text,text,text),
           public.rag_reserve_document_graph(text,text,text,bigint,bigint,uuid,text,text,text) from ${quotedRole}`,
        `grant select, insert, update, delete on table
           public.document_assets, public.object_blobs, public.index_jobs,
           public.traces, public.observations, public.trace_scores,
           public.maic_courses, public.maic_classroom_sessions,
           public.mirofish_projects,
           public.prompt_optimizer_model_profiles, public.prompt_optimizer_workspaces
         to ${quotedRole}`,
        `grant select, insert, update on table
           public.graph_active_snapshots, public.graph_build_jobs,
           public.graph_snapshot_lifecycle,
           public.graph_publication_outbox,
           public.elasticsearch_lexical_outbox
         to ${quotedRole}`,
        `grant select, insert, update, delete on table
           public.elasticsearch_lexical_chunks
         to ${quotedRole}`,
        `grant select, insert on table public.prompt_optimizer_versions to ${quotedRole}`,
        `grant usage, select on all sequences in schema public to ${quotedRole}`,
        `revoke all privileges on table ${[...CORPUS_CANDIDATE_PRIVATE_TABLES,...CORPUS_BACKUP_PRIVATE_TABLES].map(name=>'public.'+name).join(',')} from ${quotedRole}`,
        `revoke all privileges on function ${[...CORPUS_CANDIDATE_READER_FUNCTIONS,...CORPUS_CANDIDATE_PRIVATE_HELPERS,...CORPUS_CANDIDATE_FILTER_FUNCTIONS,...CORPUS_QUERY_RESOURCE_FUNCTIONS,...CORPUS_BACKUP_FUNCTIONS,...CORPUS_BACKUP_PRIVATE_HELPERS].map(signature=>'public.'+signature).join(',')} from ${quotedRole}`,
      ]) {
        await safeQuery(
          client,
          statement,
          [],
          'PostgreSQL application role grants failed.'
        );
      }
    }
  );
}

/** Explicit operator provisioning; application and normal publisher grants stay separate. */
export async function grantCorpusBuildOperatorRole(client, role) {
  if (!SAFE_ROLE_IDENTIFIER.test(role || '')) {
    throw new MigrationRunnerError('Corpus build operator role must be a valid PostgreSQL identifier.');
  }
  const quotedRole = `"${role}"`;
  return withTransaction(client, 'Private corpus build role grants failed.', async () => {
    const failureMessage = 'Private corpus build role grants failed.';
    await safeQuery(client, `grant usage on schema public to ${quotedRole}`, [], failureMessage);
    await safeQuery(
      client,
      `grant select on table public.knowledge_base_config_heads,public.knowledge_base_config_revisions to ${quotedRole}`,
      [],
      failureMessage
    );
    for (const signature of CORPUS_BUILD_FUNCTIONS) {
      await safeQuery(client, `grant execute on function public.${signature} to ${quotedRole}`, [], failureMessage);
    }
    const result = await safeQuery(
      client,
      CORPUS_BUILD_OPERATOR_CAPABILITY_SQL,
      [role, CORPUS_BUILD_FUNCTIONS.map(signature => 'public.' + signature),
        CORPUS_BUILD_PRIVATE_HELPERS.map(signature => 'public.' + signature)],
      'Private corpus build role admission failed.'
    );
    if (result.rows.length !== 1 || result.rows[0]?.ready !== true) {
      throw new MigrationRunnerError('Private corpus build role capability is not isolated.');
    }
  });
}

/** Seal evidence uses an independent role, never the application or builder. */
export async function grantCorpusTrustedSealCoordinatorRole(client, role) {
  if (!SAFE_ROLE_IDENTIFIER.test(role || '')) throw new MigrationRunnerError('Corpus seal coordinator role must be a valid PostgreSQL identifier.');
  const quotedRole=`"${role}"`;
  return withTransaction(client,'Private corpus seal role grants failed.',async()=>{
    await safeQuery(client,`grant usage on schema public to ${quotedRole}`,[],'Private corpus seal role grants failed.');
    for(const signature of CORPUS_TRUSTED_SEAL_FUNCTIONS)await safeQuery(client,`grant execute on function public.${signature} to ${quotedRole}`,[],'Private corpus seal role grants failed.');
    const result=await safeQuery(client,CORPUS_TRUSTED_SEAL_CAPABILITY_SQL,
      [role,CORPUS_TRUSTED_SEAL_FUNCTIONS.map(s=>'public.'+s),CORPUS_TRUSTED_SEAL_ALL_PRIVATE_HELPERS.map(s=>'public.'+s)],
      'Private corpus seal role admission failed.');
    if(result.rows.length!==1||result.rows[0]?.ready!==true)throw new MigrationRunnerError('Private corpus seal coordinator capability is not isolated.');
  });
}

async function grantPrivateCorpusRootRole(client,role,functions,label,capabilitySql=CORPUS_ROOT_CAPABILITY_SQL,helpers=CORPUS_ROOT_ALL_PRIVATE_HELPERS){
  if(!SAFE_ROLE_IDENTIFIER.test(role||''))throw new MigrationRunnerError('Corpus '+label+' role must be a valid PostgreSQL identifier.');
  const quotedRole=`"${role}"`,failure='Private corpus '+label+' role grants failed.';
  return withTransaction(client,failure,async()=>{
    await safeQuery(client,`grant usage on schema public to ${quotedRole}`,[],failure);
    for(const signature of functions)await safeQuery(client,`grant execute on function public.${signature} to ${quotedRole}`,[],failure);
    const result=await safeQuery(client,capabilitySql,
      [role,functions.map(s=>'public.'+s),helpers.map(s=>'public.'+s)],'Private corpus '+label+' role admission failed.');
    if(result.rows.length!==1||result.rows[0]?.ready!==true)throw new MigrationRunnerError('Private corpus '+label+' capability is not isolated.');
  });
}
export function grantCorpusRootPublisherRole(client,role){return grantPrivateCorpusRootRole(client,role,CORPUS_ROOT_PUBLISHER_FUNCTIONS,'root publisher');}
export function grantCorpusSharedReaderRole(client,role){return grantPrivateCorpusRootRole(client,role,CORPUS_SHARED_READER_FUNCTIONS,'shared reader');}
export function grantCorpusCandidateReaderRole(client,role){return grantPrivateCorpusRootRole(client,role,CORPUS_CANDIDATE_READER_FUNCTIONS,'candidate reader',CORPUS_CANDIDATE_CAPABILITY_SQL,CORPUS_CANDIDATE_ALL_PRIVATE_HELPERS);}
export function grantCorpusFilteredReaderRole(client,role){return grantPrivateCorpusRootRole(client,role,CORPUS_FILTERED_READER_FUNCTIONS,'filtered reader',CORPUS_FILTERED_READER_CAPABILITY_SQL,CORPUS_FILTERED_READER_ALL_PRIVATE_HELPERS);}
export function grantCorpusQueryReaderRole(client,role){return grantPrivateCorpusRootRole(client,role,CORPUS_QUERY_READER_FUNCTIONS,'query reader',CORPUS_QUERY_READER_CAPABILITY_SQL,CORPUS_QUERY_READER_ALL_PRIVATE_HELPERS);}
export function grantCorpusBackupRole(client,role){return grantPrivateCorpusRootRole(client,role,CORPUS_BACKUP_FUNCTIONS,'backup',CORPUS_BACKUP_CAPABILITY_SQL,CORPUS_BACKUP_ALL_PRIVATE_HELPERS);}

/** Explicit opt-in least-privilege provisioning for 0055 connector sync/ACL, 0056 T13 quotas/ledger, and 0057 G2 source-only authority. */
export async function grantConnectorSyncRole(client, role) {
  if (!SAFE_ROLE_IDENTIFIER.test(role || '')) throw new MigrationRunnerError('Connector sync role must be a valid PostgreSQL identifier.');
  const quotedRole = `"${role}"`;
  await withTransaction(client, 'Connector sync role grants failed.', async () => {
    for (const statement of [
      `grant usage on schema public to ${quotedRole}`,
      `revoke all privileges on table public.connector_source_acl_mappings, public.connector_sync_checkpoints, public.connector_sync_checkpoint_history from ${quotedRole}`,
      `grant select, insert, update on table public.connector_source_acl_mappings, public.connector_sync_checkpoints to ${quotedRole}`,
      `grant select, insert on table public.connector_sync_checkpoint_history to ${quotedRole}`,
    ]) await safeQuery(client, statement, [], 'Connector sync role grants failed.');
  });
}

export async function grantUsageQuotaRole(client, role) {
  if (!SAFE_ROLE_IDENTIFIER.test(role || '')) throw new MigrationRunnerError('Usage quota role must be a valid PostgreSQL identifier.');
  const quotedRole = `"${role}"`;
  await withTransaction(client, 'Usage quota role grants failed.', async () => {
    for (const statement of [
      `grant usage on schema public to ${quotedRole}`,
      `revoke all privileges on table public.workspace_usage_quotas, public.workspace_budget_reservations, public.workspace_usage_ledger from ${quotedRole}`,
      `grant select, insert, update on table public.workspace_usage_quotas, public.workspace_budget_reservations to ${quotedRole}`,
      `grant select, insert on table public.workspace_usage_ledger to ${quotedRole}`,
    ]) await safeQuery(client, statement, [], 'Usage quota role grants failed.');
  });
}

export async function grantSourceAuthorityRole(client, role) {
  if (!SAFE_ROLE_IDENTIFIER.test(role || '')) throw new MigrationRunnerError('Source authority role must be a valid PostgreSQL identifier.');
  const quotedRole = `"${role}"`;
  await withTransaction(client, 'Source authority role grants failed.', async () => {
    for (const statement of [
      `grant usage on schema public to ${quotedRole}`,
      `revoke all privileges on table public.source_corpus_epochs, public.source_catalog, public.source_versions, public.source_parsed_artifacts, public.source_change_events, public.source_route_dependencies, public.source_explorations, public.source_lifecycle_receipts from ${quotedRole}`,
      `grant select, insert, update on table public.source_corpus_epochs, public.source_catalog, public.source_parsed_artifacts, public.source_route_dependencies, public.source_explorations to ${quotedRole}`,
      `grant select, insert on table public.source_versions, public.source_change_events, public.source_lifecycle_receipts to ${quotedRole}`,
    ]) await safeQuery(client, statement, [], 'Source authority role grants failed.');
  });
}

export async function grantDirectReadonlyRole(client, role) {
  if (!SAFE_ROLE_IDENTIFIER.test(role || '')) {
    throw new MigrationRunnerError(
      'POSTGRES_DIRECT_READONLY_ROLE must be a valid PostgreSQL identifier.'
    );
  }
  const quotedRole = `"${role}"`;
  await withTransaction(
    client,
    'PostgreSQL direct read-only role grants failed.',
    async () => {
      for (const statement of [
        ...revokeAuthPrivileges(quotedRole),
        ...revokeKnowledgeConfigPrivileges(quotedRole),
        ...revokeIngestionPrivileges(quotedRole),
        ...revokeRetrievalRecordPrivileges(quotedRole),
        ...revokeCommercialExtensionsPrivileges(quotedRole),
        `revoke create on schema public from ${quotedRole}`,
        `revoke insert, update, delete, truncate, references, trigger on table
           ${DIRECT_READONLY_TABLE_LIST}
         from ${quotedRole}`,
        `revoke usage, select, update on all sequences in schema public from ${quotedRole}`,
        `grant usage on schema public to ${quotedRole}`,
        `grant select on table ${DIRECT_READONLY_TABLE_LIST} to ${quotedRole}`,
        `revoke select on table public.prompt_optimizer_model_profiles from ${quotedRole}`,
        `grant select (
           tenant_id, corpus_id, profile_id, name, provider, model, base_url,
           settings, is_default, archived_at, version, created_at, updated_at
         ) on table public.prompt_optimizer_model_profiles to ${quotedRole}`,
      ]) {
        await safeQuery(
          client,
          statement,
          [],
          'PostgreSQL direct read-only role grants failed.'
        );
      }
    }
  );
}

async function withTransaction(client, failureMessage, work) {
  await safeQuery(client, 'begin', [], failureMessage);
  try {
    const result = await work();
    await safeQuery(client, 'commit', [], failureMessage);
    return result;
  } catch (error) {
    try {
      await safeQuery(client, 'rollback', [], failureMessage);
    } catch {
      // Preserve the original failure; a broken connection will be discarded by the caller.
    }
    throw error instanceof MigrationRunnerError
      ? error
      : new MigrationRunnerError(failureMessage);
  }
}

async function safeQuery(client, text, values, failureMessage) {
  try {
    return await client.query(text, values);
  } catch {
    // Driver messages can contain connection details or SQL values, so never expose the cause.
    throw new MigrationRunnerError(failureMessage);
  }
}

function assertScope(scope) {
  if (
    !SAFE_SCOPE_IDENTIFIER.test(scope?.tenantId || '')
    || !SAFE_SCOPE_IDENTIFIER.test(scope?.corpusId || '')
  ) {
    throw new MigrationRunnerError(
      'RAG_DEFAULT_TENANT_ID and RAG_DEFAULT_CORPUS_ID must each be a valid scope identifier.'
    );
  }
}

function readEnv(env, name) {
  return typeof env[name] === 'string' ? env[name].trim() : '';
}

function safeVersion(version) {
  return /^\d{4}$/.test(version) ? version : 'unknown';
}

function normalizeSqlForChecksum(sql) {
  return sql.replace(/\r\n?/g, '\n');
}

function resolveSsl(env) {
  const mode = readEnv(env, 'POSTGRES_SSL_MODE').toLowerCase();
  if (!mode || mode === 'disable') return false;
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full') return { rejectUnauthorized: true };
  throw new MigrationRunnerError(
    'POSTGRES_SSL_MODE must be disable, require, or verify-full.'
  );
}

async function main() {
  const databaseUrl = resolveMigrationDatabaseUrl(process.env);
  if (!databaseUrl) {
    throw new MigrationRunnerError('PostgreSQL migration requires DATABASE_URL or POSTGRES_URL.');
  }
  assertDatabaseUrlHasNoSslParameters(databaseUrl);
  const seedScope = resolveSeedScope(process.env);
  const appRole = resolveApplicationRole(process.env);
  const directReadonlyRole = resolveDirectReadonlyRole(process.env);
  const pgModule = await import('pg');
  const Client = pgModule.Client ?? pgModule.default?.Client;
  if (!Client) throw new MigrationRunnerError('PostgreSQL driver is unavailable.');

  const client = new Client({
    connectionString: databaseUrl,
    application_name: 'rag-system-migrations',
    ssl: resolveSsl(process.env),
  });
  try {
    await client.connect();
    const summary = await runMigrationSession(client, {
      seedScope,
      appRole,
      directReadonlyRole,
    });
    console.log(
      `[migrate:postgres] applied=${summary.applied.length} skipped=${summary.skipped.length} seeded=${summary.seeded}`
    );
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  main().catch((error) => {
    console.error(`[migrate:postgres] ${formatCliError(error)}`);
    process.exitCode = 1;
  });
}
