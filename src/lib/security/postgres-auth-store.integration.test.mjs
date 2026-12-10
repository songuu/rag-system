import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import pg from 'pg';
import { grantApplicationRole, grantDirectReadonlyRole } from '../../../scripts/migrate-postgres.mjs';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(`${specifier}.ts`, context);
    throw error;
  }
} });

function assertIsolatedTarget(value) {
  const parsed = new URL(value);
  assert.ok(['postgres:', 'postgresql:'].includes(parsed.protocol), 'An explicit PostgreSQL URL is required.');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname), 'Authentication integration requires a loopback target.');
  assert.equal(parsed.search, '', 'Connection override parameters are forbidden.');
  const database = decodeURIComponent(parsed.pathname.slice(1));
  assert.match(database, /^rag_auth_test_[a-z0-9_]+$/, 'A dedicated rag_auth_test_ database is required.');
  return database;
}

test('auth integration rejects remote, ordinary and connection-override targets before connecting', () => {
  for (const value of [
    'postgresql://test:test@database.internal/rag_auth_test_sample',
    'postgresql://test:test@127.0.0.1/production',
    'postgresql://test:test@127.0.0.1/rag_auth_test_sample?host=database.internal',
  ]) assert.throws(() => assertIsolatedTarget(value));
});

const url = process.env.RAG_AUTH_TEST_DATABASE_URL?.trim();
const enabled = Boolean(url && process.env.RAG_AUTH_TEST_ALLOW_MUTATIONS === '1');

test('real PostgreSQL auth preserves one-shot login, revocation, scoped ACL, audit atomicity and restricted roles', {
  skip: enabled ? false : 'Set RAG_AUTH_TEST_DATABASE_URL and RAG_AUTH_TEST_ALLOW_MUTATIONS=1 for a dedicated loopback database.',
  timeout: 60_000,
}, async t => {
  const database = assertIsolatedTarget(url);
  const pool = new pg.Pool({ connectionString: url, max: 5, ssl: false, statement_timeout: 10_000, query_timeout: 12_000 });
  const suffix = randomUUID().replaceAll('-', '');
  const appRole = `rag_auth_app_${suffix}`;
  const readonlyRole = `rag_auth_read_${suffix}`;
  const principals = [];
  const loginHashes = [];
  const tenants = [`auth-tenant-a-${suffix}`, `auth-tenant-b-${suffix}`];
  const corpora = [`auth-corpus-a-${suffix}`, `auth-corpus-b-${suffix}`];
  const createdRoles = [];
  const createdTenants = [];
  let verifiedDatabase = false;
  let admin;
  try {
    admin = await pool.connect();
    const actual = await admin.query("select current_database() as name, to_regclass('public.rag_auth_principals') as relation");
    assert.equal(actual.rows[0].name, database, 'Actual database must match the isolated URL.');
    assert.ok(actual.rows[0].relation, 'Apply migration 0027 to the isolated database first.');
    verifiedDatabase = true;
    for (const role of [appRole, readonlyRole]) {
      assert.match(role, /^rag_auth_(?:app|read)_[a-f0-9]{32}$/);
      await admin.query(`create role "${role}" nologin nosuperuser nocreatedb nocreaterole noinherit`);
      createdRoles.push(role);
    }
    // Seed historical column grants to prove the grant runner removes drift.
    await admin.query(`grant update(system_administrator) on public.rag_auth_principals to "${appRole}"`);
    await admin.query(`grant insert(actor_database_role) on public.rag_auth_audit_events to "${appRole}"`);
    await admin.query(`grant select on public.rag_auth_login_transactions to "${readonlyRole}"`);
    await grantApplicationRole(admin, appRole);
    await grantDirectReadonlyRole(admin, readonlyRole);
    const roleClient = role => {
      const withConnection = async work => {
        const connection = await pool.connect();
        try {
          await connection.query('begin');
          await connection.query(`set local role "${role}"`);
          const result = await work({ query: (sql, values) => connection.query(sql, values) });
          await connection.query('commit');
          return result;
        } catch (error) { await connection.query('rollback'); throw error; }
        finally { connection.release(); }
      };
      return {
        query: (sql, values) => withConnection(client => client.query(sql, values)),
        withTransaction: (_operation, work) => withConnection(work),
      };
    };
    const app = roleClient(appRole);
    const readonly = roleClient(readonlyRole);
    const { PostgresRagAuthStore } = await import('./postgres-auth-store.ts');
    const config = { databaseUrl: url, defaultTenantId: tenants[0], defaultCorpusId: corpora[0], persistenceBackend: 'postgres',
      vectorBackend: 'milvus', sslMode: 'disable', maxConnections: 5, idleTimeoutMs: 1000, connectionTimeoutMs: 1000 };
    const store = new PostgresRagAuthStore(config, app);
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.parse(now) + 60_000).toISOString();
    const hash = label => createHash('sha256').update(`${suffix}:${label}`).digest('hex');
    const identity = label => ({ issuer: `https://auth-test.example/${suffix}`, subject: label, displayName: label });
    for (const label of ['user-a', 'user-b']) principals.push(await store.upsertPrincipal(identity(label)));
    assert.ok(principals.every(value => !value.disabled && !value.systemAdministrator));
    assert.equal(await store.getKnowledgeAccess(principals[0].id, tenants[0], corpora[0]), null);
    for (let index = 0; index < 2; index += 1) {
      await admin.query('insert into public.tenants(id,name) values($1,$2)', [tenants[index], 'Auth integration']);
      createdTenants.push(tenants[index]);
      await admin.query("insert into public.corpora(id,tenant_id,name,source_kind) values($1,$2,$3,'auth-test')", [corpora[index], tenants[index], 'Auth integration']);
      await admin.query("insert into public.rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'member')", [principals[index].id, tenants[index]]);
      await admin.query("insert into public.rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'viewer')", [principals[index].id, tenants[index], corpora[index]]);
    }
    assert.equal((await store.getKnowledgeAccess(principals[0].id, tenants[0], corpora[0])).knowledgeRole, 'viewer');
    assert.equal(await store.getKnowledgeAccess(principals[0].id, tenants[1], corpora[1]), null);
    assert.equal(await store.getKnowledgeAccess(principals[1].id, tenants[0], corpora[0]), null);
    assert.equal((await store.listKnowledgeAccess(principals[0].id)).length, 1);
    await assert.rejects(admin.query("insert into public.rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'viewer')",
      [principals[0].id, tenants[0], corpora[1]]), error => error.code === '23503');

    const transaction = { tokenHash: hash('login'), state: 's'.repeat(43), nonce: 'n'.repeat(43), pkceVerifier: 'p'.repeat(43), createdAt: now, expiresAt };
    loginHashes.push(transaction.tokenHash);
    await store.createLoginTransaction(transaction);
    assert.equal(await store.consumeLoginTransaction(transaction.tokenHash, 'w'.repeat(43), now), null);
    const consumed = await Promise.all(Array.from({ length: 4 }, () => store.consumeLoginTransaction(transaction.tokenHash, transaction.state, now)));
    assert.equal(consumed.filter(Boolean).length, 1, 'One database DELETE must win all concurrent callbacks.');
    const expiredTransaction = { ...transaction, tokenHash: hash('expired-login') };
    loginHashes.push(expiredTransaction.tokenHash);
    await store.createLoginTransaction(expiredTransaction);
    assert.equal(await store.consumeLoginTransaction(expiredTransaction.tokenHash, expiredTransaction.state, expiresAt), null);

    const session = { tokenHash: hash('session'), principalId: principals[0].id, createdAt: now, expiresAt };
    await store.createSession(session);
    assert.equal((await store.findSession(session.tokenHash, now)).principal.id, principals[0].id);
    assert.equal(await store.findSession(session.tokenHash, expiresAt), null);
    const credential = { id: randomUUID(), tokenHash: hash('credential'), principalId: principals[0].id, tenantId: tenants[0],
      corpusId: corpora[0], role: 'viewer', createdAt: now, expiresAt, revokedAt: null };
    await store.createApiCredential(credential);
    assert.equal((await store.findApiCredential(credential.tokenHash, now)).credential.id, credential.id);
    assert.equal(await store.findApiCredential(credential.tokenHash, expiresAt), null);
    assert.equal('tokenHash' in (await store.listApiCredentials(principals[0].id))[0], false);
    assert.equal(await store.revokeApiCredential(credential.id, principals[1].id, now), false);
    assert.equal(await store.revokeApiCredential(credential.id, principals[0].id, now), true);
    assert.equal(await store.revokeApiCredential(credential.id, principals[0].id, now), false);
    assert.equal(await store.findApiCredential(credential.tokenHash, now), null);
    const credentialAudit = await admin.query('select action from public.rag_auth_audit_events where credential_id=$1 order by action', [credential.id]);
    assert.deepEqual(credentialAudit.rows.map(row => row.action), ['api-credential-created', 'api-credential-revoked']);

    const activeCredential = { ...credential, id: randomUUID(), tokenHash: hash('active-credential') };
    await store.createApiCredential(activeCredential);
    await admin.query('update public.rag_auth_principals set disabled=true where id=$1', [principals[0].id]);
    assert.equal(await store.findSession(session.tokenHash, now), null);
    assert.equal(await store.findApiCredential(activeCredential.tokenHash, now), null);
    assert.equal(await store.getKnowledgeAccess(principals[0].id, tenants[0], corpora[0]), null);
    await admin.query('update public.rag_auth_principals set disabled=false where id=$1', [principals[0].id]);
    await admin.query('delete from public.rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3', [principals[0].id, tenants[0], corpora[0]]);
    assert.equal(await store.findApiCredential(activeCredential.tokenHash, now), null);
    await admin.query("insert into public.rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'viewer')", [principals[0].id, tenants[0], corpora[0]]);
    assert.equal(await store.findApiCredential(activeCredential.tokenHash, now), null, 'Re-grant must not resurrect deleted credentials.');

    for (const sql of [
      'update public.rag_auth_principals set system_administrator=true where id=$1',
      'update public.rag_auth_principals set disabled=true where id=$1',
      "update public.rag_workspace_members set role='owner' where principal_id=$1",
      "update public.rag_knowledge_members set role='owner' where principal_id=$1",
      'delete from public.rag_auth_audit_events where principal_id=$1',
      "update public.rag_auth_audit_events set action='forged' where principal_id=$1",
    ]) await assert.rejects(app.query(sql, [principals[0].id]), error => error.code === '42501');
    await assert.rejects(app.query('update public.rag_auth_sessions set expires_at=$2 where token_hash=$1', [session.tokenHash, expiresAt]), error => error.code === '42501');
    await assert.rejects(app.query("insert into public.rag_auth_audit_events(id,action,created_at,actor_database_role) values($1,'forged',$2,'fake-operator')", [randomUUID(), now]), error => error.code === '42501');
    for (const table of ['rag_auth_principals', 'rag_workspace_members', 'rag_knowledge_members', 'rag_auth_login_transactions', 'rag_auth_sessions', 'rag_auth_api_credentials', 'rag_auth_audit_events']) {
      await assert.rejects(readonly.query(`select * from public.${table}`), error => error.code === '42501');
    }
    await assert.rejects(admin.query("insert into public.rag_auth_audit_events(action,created_at,details) values('bad-details',$1,$2::jsonb)", [now, JSON.stringify({ value: 'x'.repeat(5000) })]), error => error.code === '23514');

    await admin.query(`revoke insert on public.rag_auth_audit_events from "${appRole}"`);
    await admin.query(`revoke insert(id,action,principal_id,tenant_id,corpus_id,credential_id,created_at) on public.rag_auth_audit_events from "${appRole}"`);
    const rollbackSession = { ...session, tokenHash: hash('audit-rollback') };
    await assert.rejects(store.createSession(rollbackSession), error => error.code === '42501');
    assert.equal((await admin.query('select count(*)::int as count from public.rag_auth_sessions where token_hash=$1', [rollbackSession.tokenHash])).rows[0].count, 0);
    await grantApplicationRole(admin, appRole);
    await store.revokeSession(session.tokenHash, now);
    await store.revokeSession(session.tokenHash, now);
    assert.equal(await store.findSession(session.tokenHash, now), null);
    const sessionAudit = await admin.query("select action, actor_database_role, details from public.rag_auth_audit_events where principal_id=$1 and action like 'session-%' order by action", [principals[0].id]);
    assert.deepEqual(sessionAudit.rows.map(row => row.action), ['session-created', 'session-revoked']);
    assert.ok(sessionAudit.rows.every(row => typeof row.actor_database_role === 'string' && row.actor_database_role.length > 0));
    assert.ok(sessionAudit.rows.every(row => Object.keys(row.details).length === 0));

    for (const kind of ['session', 'API credential']) {
      for (const order of ['disable-first', 'issue-first']) {
        await t.test(`${kind} ${order} cannot survive a concurrent disable and re-enable`, async () => {
          await assertConcurrentDisable({ admin, pool, appRole, config, principalId: principals[0].id,
            tenantId: tenants[0], corpusId: corpora[0], kind, order });
        });
      }
    }
  } finally {
    try {
    if (admin && verifiedDatabase) {
      for (const tokenHash of loginHashes) await admin.query('delete from public.rag_auth_login_transactions where token_hash=$1', [tokenHash]);
      for (const value of principals) {
        await admin.query('delete from public.rag_auth_audit_events where principal_id=$1', [value.id]);
        await admin.query('delete from public.rag_auth_principals where id=$1', [value.id]);
      }
      for (const tenant of createdTenants) await admin.query('delete from public.tenants where id=$1', [tenant]);
      for (const role of createdRoles.reverse()) {
        await admin.query(`drop owned by "${role}"`);
        await admin.query(`drop role "${role}"`);
      }
    }
    } finally {
      admin?.release();
      await pool.end();
    }
  }
});

async function assertConcurrentDisable({ admin, pool, appRole, config, principalId, tenantId, corpusId, kind, order }) {
  const appConnection = await pool.connect();
  const observer = await pool.connect();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.parse(now) + 60_000).toISOString();
  const tokenHash = createHash('sha256').update(randomUUID()).digest('hex');
  const credentialId = randomUUID();
  const ownerPid = (await admin.query('select pg_backend_pid() as pid')).rows[0].pid;
  const appPid = (await appConnection.query('select pg_backend_pid() as pid')).rows[0].pid;
  let allowInsert;
  let reachedInsert;
  const insertGate = new Promise(resolve => { allowInsert = resolve; });
  const insertReached = new Promise(resolve => { reachedInsert = resolve; });
  let ownerTransaction = false;
  let creation;
  let disabling;
  const appClient = {
    query: (sql, values) => appConnection.query(sql, values),
    async withTransaction(_operation, work) {
      await appConnection.query('begin');
      try {
        await appConnection.query(`set local role "${appRole}"`);
        const result = await work({ async query(sql, values) {
          if (order === 'issue-first' && /insert into public\.rag_auth_(?:sessions|api_credentials)\s/i.test(sql)) {
            reachedInsert();
            await insertGate;
          }
          return appConnection.query(sql, values);
        } });
        await appConnection.query('commit');
        return result;
      } catch (error) { await appConnection.query('rollback'); throw error; }
    },
  };
  const { PostgresRagAuthStore } = await import('./postgres-auth-store.ts');
  const store = new PostgresRagAuthStore(config, appClient);
  const issue = () => kind === 'session'
    ? store.createSession({ tokenHash, principalId, createdAt: now, expiresAt })
    : store.createApiCredential({ id: credentialId, tokenHash, principalId, tenantId, corpusId, role: 'viewer', createdAt: now, expiresAt, revokedAt: null });
  const disable = async () => {
    await admin.query('begin'); ownerTransaction = true;
    await admin.query('select id from public.rag_auth_principals where id=$1 for update', [principalId]);
    await admin.query('update public.rag_auth_principals set disabled=true where id=$1', [principalId]);
    await admin.query('update public.rag_auth_sessions set revoked_at=$2 where principal_id=$1 and revoked_at is null', [principalId, now]);
    await admin.query('update public.rag_auth_api_credentials set revoked_at=$2 where principal_id=$1 and revoked_at is null', [principalId, now]);
  };
  const startCreation = () => issue().then(() => ({ accepted: true }), error => ({ accepted: false, error }));
  try {
    await admin.query('update public.rag_auth_principals set disabled=false where id=$1', [principalId]);
    if (order === 'disable-first') {
      await disable();
      let settled = false;
      creation = startCreation().then(result => { settled = true; return result; });
      assert.equal(await waitForBlocking(observer, appPid, ownerPid, () => settled), true, 'issuance must wait for the principal disable lock');
      await admin.query('commit'); ownerTransaction = false;
      const result = await creation;
      assert.equal(result.accepted, false, 'issuance must recheck disabled after acquiring its lock');
      assert.equal(result.error.code, 'RAG_AUTH_PRINCIPAL_INACTIVE');
    } else {
      creation = startCreation();
      await waitForInsert(insertReached, creation);
      let settled = false;
      disabling = disable().then(() => { settled = true; });
      assert.equal(await waitForBlocking(observer, ownerPid, appPid, () => settled), true, 'disable must wait for in-flight credential issuance');
      allowInsert();
      assert.equal((await creation).accepted, true);
      await disabling;
      await admin.query('commit'); ownerTransaction = false;
    }
    await admin.query('update public.rag_auth_principals set disabled=false where id=$1', [principalId]);
    const result = kind === 'session' ? await store.findSession(tokenHash, now) : await store.findApiCredential(tokenHash, now);
    assert.equal(result, null, 're-enabling a principal must not resurrect the raced credential');
  } finally {
    allowInsert();
    if (ownerTransaction) { await admin.query('rollback'); ownerTransaction = false; }
    await creation;
    await disabling;
    if (ownerTransaction) await admin.query('rollback');
    await admin.query('update public.rag_auth_principals set disabled=false where id=$1', [principalId]);
    observer.release();
    appConnection.release();
  }
}

async function waitForBlocking(observer, waiterPid, holderPid, isSettled) {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const row = (await observer.query('select $1::int = any(pg_blocking_pids($2::int)) as blocked', [holderPid, waiterPid])).rows[0];
    if (row.blocked) return true;
    if (isSettled()) return false;
    await setTimeout(10);
  }
  return false;
}

async function waitForInsert(insertReached, creation) {
  let timer;
  try {
    await Promise.race([
      insertReached,
      creation.then(() => { throw new Error('Issuance ended before reaching its insert boundary.'); }),
      new Promise((_, reject) => { timer = globalThis.setTimeout(() => reject(new Error('Issuance never reached its insert boundary.')), 4_000); }),
    ]);
  } finally { globalThis.clearTimeout(timer); }
}
