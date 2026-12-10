import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import pg from 'pg';
import { grantApplicationRole, grantDirectReadonlyRole, loadMigrations } from '../../../scripts/migrate-postgres.mjs';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { PostgresKnowledgeConfigStore } = await import('./postgres-config-store.ts');
const { createDefaultKnowledgeBaseConfig } = await import('./config-schema.ts');
const { preparePublicationAsset } = await import('../documents/publication-asset-store.ts');
const { PublicationRequestQueue } = await import('../documents/publication-request-queue.ts');

export function isolatedKnowledgeDatabase(value) {
  const url = new URL(value);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
  assert.ok(!url.search && !url.hash);
  const name = decodeURIComponent(url.pathname.slice(1));
  assert.match(name, /^rag_knowledge_test_[a-z0-9_]+$/);
  return name;
}
test('knowledge integration refuses remote, ordinary and overridden database targets', () => {
  for (const url of ['postgresql://a:b@db.internal/rag_knowledge_test_x', 'postgresql://a:b@localhost/production',
    'postgresql://a:b@localhost/rag_knowledge_test_x?host=remote', 'postgresql://a:b@localhost/rag_knowledge_test_x#override']) {
    assert.throws(() => isolatedKnowledgeDatabase(url));
  }
});
const url = process.env.RAG_KNOWLEDGE_TEST_DATABASE_URL;
const enabled = Boolean(url && process.env.RAG_KNOWLEDGE_TEST_ALLOW_MUTATIONS === '1');

test('isolated PostgreSQL configuration CAS, immutable privileges and ingestion fence', {
  skip: enabled ? false : 'Requires an explicit isolated knowledge test database and mutation flag.', timeout: 60_000,
}, async t => {
  const database = isolatedKnowledgeDatabase(url);
  const suffix = randomUUID().replaceAll('-', '');
  const role = 'knowledge_app_' + suffix.slice(0, 16), readerRole = 'knowledge_ro_' + suffix.slice(0, 16);
  const applicationName = 'knowledge-integration-' + suffix;
  const owner = new pg.Client({ connectionString: url, ssl: false, connectionTimeoutMillis: 3000, statement_timeout: 10_000 });
  const pool = new pg.Pool({ connectionString: url, ssl: false, max: 4, connectionTimeoutMillis: 3000,
    statement_timeout: 12_000, application_name: applicationName });
  const tenants = ['knowledge-t-' + suffix, 'knowledge-foreign-t-' + suffix];
  const corpora = ['knowledge-a-' + suffix, 'knowledge-b-' + suffix, 'knowledge-c-' + suffix, 'knowledge-foreign-c-' + suffix];
  let verified = false, createdRole = false, createdReader = false;
  let releaseFence;
  const pending = [];
  t.after(async () => {
    releaseFence?.();
    await Promise.allSettled(pending);
    await pool.end();
    try {
      if (verified) {
        assert.equal((await owner.query('select current_database() as name')).rows[0].name, database);
        await owner.query('delete from public.publication_requests where tenant_id=any($1::text[])', [tenants]);
        await owner.query('delete from public.tenants where id=any($1::text[])', [tenants]);
        assert.equal((await owner.query('select count(*)::int as n from public.knowledge_base_config_heads where tenant_id=any($1::text[])', [tenants])).rows[0].n, 0);
        for (const [name, created] of [[role, createdRole], [readerRole, createdReader]]) if (created) {
          assert.match(name, /^knowledge_(?:app|ro)_[a-f0-9]{16}$/);
          await owner.query(`drop owned by "${name}"`);
          await owner.query(`drop role "${name}"`);
        }
      }
    } finally { await owner.end(); }
  });
  const client = {
    async query(sql, values) {
      const connection = await pool.connect();
      try { await connection.query('begin'); await connection.query(`set local role "${role}"`);
        const value = await connection.query(sql, values); await connection.query('commit'); return value;
      } catch (error) { await connection.query('rollback'); throw error; } finally { connection.release(); }
    },
    async withTransaction(_operation, work) {
      const connection = await pool.connect();
      try { await connection.query('begin'); await connection.query(`set local role "${role}"`);
        const value = await work({ query: (sql, values) => connection.query(sql, values) });
        await connection.query('commit'); return value;
      } catch (error) { await connection.query('rollback'); throw error; } finally { connection.release(); }
    },
  };
  try {
    await owner.connect();
    assert.equal((await owner.query('select current_database() as name')).rows[0].name, database); verified = true;
    const expectedMigration = (await loadMigrations()).find(migration => migration.version === '0028');
    assert.ok(expectedMigration, 'The knowledge configuration migration must exist.');
    const appliedMigration = (await owner.query("select version,checksum from public.rag_schema_migrations where version='0028'")).rows[0];
    assert.equal(appliedMigration?.version, '0028');
    assert.equal(appliedMigration?.checksum, expectedMigration.checksum, 'The isolated database must contain this exact knowledge schema.');
    await owner.query(`create role "${role}" nosuperuser nocreatedb nocreaterole noinherit`); createdRole = true;
    await owner.query(`create role "${readerRole}" nosuperuser nocreatedb nocreaterole noinherit`); createdReader = true;
    await grantApplicationRole(owner, role); await grantDirectReadonlyRole(owner, readerRole);
    for (const tenant of tenants) await owner.query('insert into public.tenants(id,name) values($1,$2)', [tenant, 'Knowledge integration']);
    for (const [index, corpus] of corpora.entries()) await owner.query("insert into public.corpora(id,tenant_id,name,source_kind) values($1,$2,$3,'test')",
      [corpus, tenants[index === 3 ? 1 : 0], 'Knowledge integration']);
    const scope = { tenantId: tenants[0], corpusId: corpora[0] };
    const store = new PostgresKnowledgeConfigStore(client), config = executable(), actorId = 'integration-owner';
    const draft = { expectedVersion: '0', config, actorId, source: 'manual' };
    const competing = await Promise.allSettled([store.saveDraft(scope, draft), store.saveDraft(scope, draft)]);
    assert.equal(competing.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(competing.filter(r => r.status === 'rejected' && r.reason.code === 'KNOWLEDGE_CONFIG_CONFLICT').length, 1);
    assert.equal((await store.getState(scope)).version, '1');
    const active = await store.activate(scope, { expectedVersion: '1', draftRevision: '1', actorId });
    assert.equal(active.active.revision, '1');
    const retrievalOnly = structuredClone(config); retrievalOnly.answer.contextTokenBudget = 3000;
    retrievalOnly.metadata.filter=[{field:'filename',operator:'eq',value:'policies.pdf'}];
    const next = await store.saveDraft(scope, { expectedVersion: '2', config: retrievalOnly, actorId, source: 'manual' });
    assert.equal(next.active.revision, '1');
    const switched = await store.activate(scope, { expectedVersion: '3', draftRevision: '3', actorId });
    assert.equal(switched.active.revision, '3');
    assert.deepEqual(switched.active.config.metadata.filter,retrievalOnly.metadata.filter);
    assert.equal((await store.listRevisions(scope,{limit:10})).find(row=>row.revision==='1').indexFingerprint,active.active.indexFingerprint);
    const changedIndex = structuredClone(config); changedIndex.ingestion.chunking.sizeChars = 600;
    const beforeRejected = await store.saveDraft(scope, { expectedVersion: '4', config: changedIndex, actorId, source: 'manual' });
    await assert.rejects(store.activate(scope, { expectedVersion: '5', draftRevision: '5', actorId }), { code: 'KNOWLEDGE_CONFIG_REINDEX_REQUIRED' });
    assert.deepEqual(await store.getState(scope), beforeRejected);
    await assert.rejects(client.query('update public.knowledge_base_config_heads set active_revision=5,version=version+1 where tenant_id=$1 and corpus_id=$2',[scope.tenantId,scope.corpusId]),error=>error.code==='55000');
    await assert.rejects(client.query('update public.knowledge_base_config_revisions set actor_id=$3 where tenant_id=$1 and corpus_id=$2', [scope.tenantId, scope.corpusId, 'forged']), e => e.code === '42501');
    await assert.rejects(owner.query('update public.knowledge_base_config_revisions set actor_id=$3 where tenant_id=$1 and corpus_id=$2', [scope.tenantId, scope.corpusId, 'forged']), e => e.code === '55000');
    await assert.rejects(client.query('update public.knowledge_base_config_heads set tenant_id=$3 where tenant_id=$1 and corpus_id=$2', [scope.tenantId, scope.corpusId, tenants[1]]), e => e.code === '42501');
    await assert.rejects(client.query('insert into public.knowledge_base_config_heads(tenant_id,corpus_id) values($1,$2)', [tenants[0], corpora[3]]), e => e.code === '23503');
    await assert.rejects(client.query('update public.knowledge_base_config_audit_events set actor_id=$1', ['forged']), e => e.code === '42501');
    await assert.rejects(client.query('insert into public.knowledge_base_config_audit_events(id,tenant_id,corpus_id,action,actor_id,revision,actor_database_role) values($1,$2,$3,$4,$5,$6,$7)',
      [randomUUID(), scope.tenantId, scope.corpusId, 'activated', actorId, '3', 'forged']), e => e.code === '42501');
    await owner.query(`grant update (config_json) on public.knowledge_base_config_revisions to "${role}"`);
    await grantApplicationRole(owner, role);
    assert.equal((await owner.query("select has_column_privilege($1,'public.knowledge_base_config_revisions','config_json','UPDATE') as allowed", [role])).rows[0].allowed, false);
    assert.equal((await owner.query("select has_table_privilege($1,'public.knowledge_base_config_revisions','SELECT') as allowed", [readerRole])).rows[0].allowed, false);
    const audit = await owner.query('select count(*)::int as n,bool_and(actor_database_role=session_user) as trusted from public.knowledge_base_config_audit_events where tenant_id=$1 and corpus_id=$2', [scope.tenantId, scope.corpusId]);
    assert.deepEqual(audit.rows[0], { n: 5, trusted: true });

    // A real enqueue commits under the same advisory lock before first
    // activation can inspect the queue. pg_blocking_pids proves the ordering.
    const scopeB = { tenantId: tenants[0], corpusId: corpora[1] };
    await store.saveDraft(scopeB, draft);
    let entered;
    const enteredPromise = new Promise(resolve => { entered = resolve; });
    const releasePromise = new Promise(resolve => { releaseFence = resolve; });
    const asset = preparePublicationAsset({ ...scopeB, documentId: 'fenced-document', sourceBytes: Buffer.from('raw'), sourceIdentityBytes: Buffer.from('parsed'),
      originalName: 'fixture.txt', contentType: 'text/plain', sourceKind: 'text', embedding: { model: 'm', revision: '1', dimension: 2, indexSchema: 'milvus-publication/v1' },
      splitter: { name: 'text', revision: '1', chunkSize: 10, chunkOverlap: 0 }, chunks: [{ chunkIndex: 0, content: 'hello', trustLevel: 'trusted', embedding: [0.1, 0.2] }] });
    const fence = store.withActiveRevision(scopeB, null, async tx => { entered(); await releasePromise; await new PublicationRequestQueue(tx).enqueue(randomUUID(), asset); });
    pending.push(fence); await enteredPromise;
    const activation = store.activate(scopeB, { expectedVersion: '1', draftRevision: '1', actorId });
    // Observe rejection immediately so it cannot become an unhandled rejection.
    const rejectedActivation = assert.rejects(activation, { code: 'KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED' }); pending.push(rejectedActivation);
    let blocked = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      const check = await owner.query('select exists(select 1 from pg_stat_activity where application_name=$1 and cardinality(pg_blocking_pids(pid))>0) as blocked', [applicationName]);
      if (check.rows[0].blocked) { blocked = true; break; }
      await setTimeout(20);
    }
    assert.equal(blocked, true, 'activation must wait for the publication transaction');
    releaseFence(); await fence; await rejectedActivation;
    assert.equal((await store.getState(scopeB)).active, null);
    // Calling the store must not be the only protection: the application role
    // can address head columns directly, so the database must reject this too.
    await assert.rejects(client.query(`update public.knowledge_base_config_heads
      set active_revision=draft_revision,version=version+1 where tenant_id=$1 and corpus_id=$2`,
    [scopeB.tenantId, scopeB.corpusId]), error => error.code === '55000');
    await assert.rejects(client.query(`insert into public.knowledge_base_config_heads(tenant_id,corpus_id,version)
      values($1,$2,7)`, [tenants[1], corpora[3]]), error => error.code === '42501');
    await assert.rejects(owner.query(`insert into public.knowledge_base_config_heads(tenant_id,corpus_id,version)
      values($1,$2,7)`, [tenants[1], corpora[3]]), error => error.code === '55000');
    const advisoryOwner = await pool.connect();
    try {
      await advisoryOwner.query('begin');
      await advisoryOwner.query('select public.rag_lock_knowledge_config($1,$2,false)',
        [scopeB.tenantId, scopeB.corpusId]);
      // The direct writer can hold the row first. A nonblocking rejection must
      // avoid a row/advisory inversion; a blocking trigger would time out here.
      await assert.rejects(client.query(`update public.knowledge_base_config_heads
        set active_revision=draft_revision,version=version+1 where tenant_id=$1 and corpus_id=$2`,
      [scopeB.tenantId, scopeB.corpusId]), error => error.code === 'P0001');
    } finally { await advisoryOwner.query('rollback'); advisoryOwner.release(); }
    const scopeC = { tenantId: tenants[0], corpusId: corpora[2] };
    await store.saveDraft(scopeC, draft); await store.activate(scopeC, { expectedVersion: '1', draftRevision: '1', actorId });
    await assert.rejects(store.withActiveRevision(scopeC, null, async () => assert.fail('old preparation must not enqueue after activation')), { code: 'KNOWLEDGE_CONFIG_CHANGED' });
    await assert.rejects(client.withTransaction('unsupported isolation', async tx => {
      await tx.query('set transaction isolation level repeatable read');
      const repeatable = new PostgresKnowledgeConfigStore({ query: tx.query,
        withTransaction: async (_operation, work) => work(tx) });
      return repeatable.withActiveRevision(scopeC, '1', async () => 'must not dispatch under a stale snapshot');
    }), error => error.code === 'KNOWLEDGE_CONFIG_UNAVAILABLE');
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'UNAVAILABLE';
    throw new Error(`Isolated knowledge configuration integration failed (${code}).`);
  }
});

function executable() {
  const config = createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision = 'sha256:' + 'a'.repeat(64);
  config.embedding.model = 'rag-publication-' + 'b'.repeat(64) + ':latest';
  config.embedding.revision = 'sha256:' + 'c'.repeat(64);
  return config;
}
