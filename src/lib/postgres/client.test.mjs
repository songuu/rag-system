import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && isRelativeImport(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const {
  PostgresQueryError,
  buildPostgresPoolConfig,
  checkPostgresReadiness,
  createPostgresQueryClient,
  queryPostgres,
  withPostgresTransaction,
  withPostgresClientContext,
} = await import('./client.ts');

const BASE_CONFIG = {
  databaseUrl: 'postgresql://rag:secret@db.internal:5432/rag',
  defaultTenantId: 'tenant-a',
  defaultCorpusId: 'corpus-a',
  sslMode: 'disable',
  maxConnections: 7,
  idleTimeoutMs: 30000,
  connectionTimeoutMs: 5000,
  persistenceBackend: 'postgres',
  vectorBackend: 'milvus',
};

test('pool config applies bounded connection settings and explicit SSL policy', () => {
  const disabled = buildPostgresPoolConfig(BASE_CONFIG);
  assert.equal(disabled.connectionString, BASE_CONFIG.databaseUrl);
  assert.equal(disabled.max, 7);
  assert.equal(disabled.ssl, false);

  const required = buildPostgresPoolConfig({ ...BASE_CONFIG, sslMode: 'require' });
  assert.deepEqual(required.ssl, { rejectUnauthorized: false });

  const verified = buildPostgresPoolConfig({ ...BASE_CONFIG, sslMode: 'verify-full' });
  assert.deepEqual(verified.ssl, { rejectUnauthorized: true });
});

test('query client delegates parameterized SQL without rewriting values', async () => {
  const calls = [];
  const listeners = [];
  const pool = {
    on(event, listener) { listeners.push({ event, listener }); },
    async query(text, values) {
      calls.push({ text, values });
      return { rows: [{ value: 1 }], rowCount: 1 };
    },
    async end() {},
  };
  const client = createPostgresQueryClient(BASE_CONFIG, () => pool);

  const result = await client.query('select $1::int as value', [1]);
  assert.deepEqual(result, { rows: [{ value: 1 }], rowCount: 1 });
  assert.deepEqual(calls, [{ text: 'select $1::int as value', values: [1] }]);
  assert.equal(listeners[0]?.event, 'error');
});

test('query client exposes transactions on one checked-out connection', async () => {
  const calls = [];
  let released = false;
  const connection = {
    async query(text, values = []) {
      calls.push({ text, values });
      return { rows: [{ ok: true }], rowCount: 1 };
    },
    release() { released = true; },
  };
  const pool = {
    async query() { throw new Error('transaction must not use pool.query'); },
    async connect() { return connection; },
    async end() {},
  };
  const client = createPostgresQueryClient(BASE_CONFIG, () => pool);

  const result = await client.withTransaction('enqueue graph job', async transaction => {
    await transaction.query('select pg_advisory_xact_lock($1)', [7]);
    return 'locked';
  });

  assert.equal(result, 'locked');
  assert.deepEqual(calls.map(call => call.text), [
    'begin',
    'select pg_advisory_xact_lock($1)',
    'commit',
  ]);
  assert.equal(released, true);
});

test('query errors add operation context without exposing SQL parameters', async () => {
  const secret = 'do-not-leak';
  const client = {
    async query() {
      const error = new Error(`connection rejected for ${secret}`);
      error.code = 'ECONNREFUSED';
      error.constraint = 'api_tokens_token_hash_key';
      throw error;
    },
  };

  await assert.rejects(
    () => queryPostgres(client, 'select * from api_tokens where token_hash = $1', [secret], 'authenticate API token'),
    (error) => {
      assert.ok(error instanceof PostgresQueryError);
      assert.equal(error.operation, 'authenticate API token');
      assert.equal(error.code, 'ECONNREFUSED');
      assert.equal(error.constraint, 'api_tokens_token_hash_key');
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes('api_tokens'), false);
      return true;
    }
  );
});

test('transaction commits successful work and always releases the connection', async () => {
  const calls = [];
  let released = false;
  const connection = {
    async query(text, values = []) {
      calls.push({ text, values });
      return { rows: [{ ok: true }], rowCount: 1 };
    },
    release() { released = true; },
  };
  const pool = { async connect() { return connection; } };

  const result = await withPostgresTransaction(pool, 'save trace', async client => {
    await client.query('insert into traces(id) values ($1)', ['trace-a']);
    return 'saved';
  });

  assert.equal(result, 'saved');
  assert.deepEqual(calls.map(call => call.text), [
    'begin',
    'insert into traces(id) values ($1)',
    'commit',
  ]);
  assert.equal(released, true);
});

test('transaction rolls back failed work, wraps context, and releases the connection', async () => {
  const calls = [];
  let released = false;
  const connection = {
    async query(text) {
      calls.push(text);
      return { rows: [], rowCount: 0 };
    },
    release() { released = true; },
  };
  const pool = { async connect() { return connection; } };

  await assert.rejects(
    () => withPostgresTransaction(pool, 'save trace', async () => {
      throw Object.assign(new Error('secret database detail'), { code: '23505' });
    }),
    error => {
      assert.ok(error instanceof PostgresQueryError);
      assert.equal(error.operation, 'save trace');
      assert.equal(error.code, '23505');
      assert.equal(error.message.includes('secret database detail'), false);
      return true;
    }
  );
  assert.deepEqual(calls, ['begin', 'rollback']);
  assert.equal(released, true);
});

test('explicit client context joins captured clients and nested transactions on one connection', async () => {
  const calls = [];
  let connects = 0;
  const connection = { async query(sql) { calls.push(sql); return { rows: [], rowCount: 0 }; }, release() {} };
  const client = createPostgresQueryClient(BASE_CONFIG, () => ({
    async connect() { connects++; return connection; }, async query() { throw new Error('unexpected pool query'); }, async end() {},
  }));
  await client.withTransaction('project mutation', tx => withPostgresClientContext(client, tx, async () => {
    await client.query('source');
    await client.withTransaction('enqueue', async nested => { await nested.query('job'); });
    await client.query('pointer');
  }));
  assert.equal(connects, 1);
  assert.deepEqual(calls, ['begin', 'source', 'job', 'pointer', 'commit']);
});

test('explicit context rolls back the outer mutation even when a nested failure is caught', async () => {
  const calls = [];
  const connection = { async query(sql) { calls.push(sql); return { rows: [], rowCount: 0 }; }, release() {} };
  const client = createPostgresQueryClient(BASE_CONFIG, () => ({
    async connect() { return connection; }, async query() { throw new Error('unexpected pool query'); }, async end() {},
  }));
  await assert.rejects(client.withTransaction('project mutation', tx => withPostgresClientContext(client, tx, async () => {
    await client.query('source');
    try { await client.withTransaction('enqueue', async () => { throw new Error('queue full'); }); } catch {}
  })));
  assert.deepEqual(calls, ['begin', 'source', 'rollback']);
});

test('context isolates unrelated work and stops routing inherited callbacks after it closes', async () => {
  const calls = [];
  const client = createPostgresQueryClient(BASE_CONFIG, () => ({
    async query(sql) { calls.push(`pool:${sql}`); return { rows: [], rowCount: 0 }; }, async end() {},
  }));
  const tx = { async query(sql) { calls.push(`tx:${sql}`); return { rows: [], rowCount: 0 }; } };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let background;
  await withPostgresClientContext(client, tx, async () => {
    await client.query('inside');
    background = gate.then(() => client.query('later'));
    await new Promise(resolve => setImmediate(resolve));
  });
  await client.query('outside');
  release(); await background;
  assert.deepEqual(calls, ['tx:inside', 'pool:outside', 'pool:later']);
});

test('readiness requires the current migration ledger entry and every runtime table', async () => {
  const calls = [];
  const client = {
    async query(text, values) {
      calls.push({ text, values });
      return { rows: [{ connected: true, schema_ready: true }], rowCount: 1 };
    },
  };

  assert.deepEqual(await checkPostgresReadiness(BASE_CONFIG, client), {
    connected: true,
    schemaReady: true,
  });
  assert.equal(calls[0].values[0], '0048');
  assert.match(calls[0].values[1], /^[0-9a-f]{64}$/);
  assert.equal(calls[0].values[1], createHash('sha256').update(readFileSync(new URL('../../../db/postgres/migrations/0048_corpus_snapshot_manifest_cache.sql', import.meta.url))).digest('hex'));
  assert.deepEqual(calls[0].values.slice(2), ['tenant-a', 'corpus-a']);
  for (const relation of [
    'rag_read_corpus_candidate_filter_documents',
    'rag_schema_migrations',
    'tenants',
    'corpora',
    'document_assets',
    'object_blobs',
    'index_jobs',
    'traces',
    'observations',
    'trace_scores',
    'maic_courses',
    'maic_classroom_sessions',
    'prompt_optimizer_model_profiles',
    'prompt_optimizer_workspaces',
    'prompt_optimizer_versions',
    'graph_active_snapshots',
    'graph_build_jobs',
    'graph_snapshot_lifecycle',
    'graph_publication_outbox',
    'mirofish_projects',
    'elasticsearch_lexical_chunks',
    'elasticsearch_lexical_outbox',
    'document_publication_collection_reservations',
    'document_publication_heads', 'document_publication_attempts', 'document_publication_observations',
    'document_publication_assets', 'document_publication_asset_chunks', 'elasticsearch_publication_operations',
    'document_publication_provider_seals',
    'document_publication_prior_assets', 'document_publication_receipts',
    'rag_auth_principals', 'rag_workspace_members', 'rag_knowledge_members',
    'rag_auth_login_transactions', 'rag_auth_sessions', 'rag_auth_api_credentials', 'rag_auth_audit_events',
    'knowledge_base_config_heads', 'knowledge_base_config_revisions', 'knowledge_base_config_audit_events',
    'ingestion_uploads', 'ingestion_upload_chunks', 'ingestion_jobs', 'corpus_build_requests', 'corpus_build_members',
    'corpus_shard_attempts', 'corpus_shard_intents',
    'corpus_provider_operations', 'corpus_provider_steps', 'corpus_provider_observations',
    'corpus_trusted_seal_attempts', 'corpus_provider_trusted_seals', 'corpus_trusted_seal_events',
    'corpus_publication_heads','corpus_publication_operations','corpus_publication_roots',
    'corpus_publication_root_members','corpus_publication_root_shards','corpus_publication_reader_pins',
    'corpus_candidate_reader_pins',
  ]) {
    assert.match(calls[0].text, new RegExp(`public\\.${relation}`));
  }
  for (const fn of ['rag_read_corpus_candidate_view','rag_acquire_corpus_candidate_reader_pin','rag_read_corpus_candidate_reader_pin','rag_finish_corpus_candidate_reader_pin','rag_read_corpus_candidate_chunks','rag_assert_corpus_candidate_snapshot','rag_corpus_candidate_view','rag_corpus_candidate_reader_pin_receipt','rag_keep_corpus_candidate_reader_pin','rag_corpus_provider_dispatch','rag_read_corpus_provider_dispatch','rag_read_corpus_prepared_feed','rag_assert_corpus_feed_headers','rag_keep_publication_catalog_identity','rag_read_publication_catalog_page','rag_lock_ingestion_authorization', 'rag_knowledge_config_has_publications', 'rag_lock_knowledge_config', 'rag_publication_control', 'rag_stage_publication_asset',
    'rag_read_staged_publication_asset', 'rag_elasticsearch_publication_operation', 'rag_read_publication_view', 'rag_read_publication_source', 'rag_record_publication_seal', 'rag_publish_document_generation']) {
    assert.match(calls[0].text, new RegExp(`public\\.${fn}`));
  }
  assert.match(calls[0].text, /checksum\s*=\s*\$2/i);
  assert.match(calls[0].text, /tenant\.id\s*=\s*\$3\s+and\s+corpus\.id\s*=\s*\$4/i);
});

function isRelativeImport(specifier) {
  return specifier.startsWith('./') || specifier.startsWith('../');
}
