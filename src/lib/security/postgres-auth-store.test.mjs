import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(`${specifier}.ts`, context);
    throw error;
  }
} });

const { PostgresRagAuthStore } = await import('./postgres-auth-store.ts');
const config = {
  databaseUrl: 'postgresql://test:test@127.0.0.1/rag_auth_test_unit', defaultTenantId: 'tenant-a', defaultCorpusId: 'corpus-a',
  persistenceBackend: 'postgres', vectorBackend: 'milvus', sslMode: 'disable', maxConnections: 2, idleTimeoutMs: 1000, connectionTimeoutMs: 1000,
};
const principalId = 'e059d898-1b46-4911-8756-e6eb9a256462';
const credentialId = '080c0a86-b574-4021-a545-aad89ac41f55';
const now = '2026-11-09T00:00:00.000Z';
const expiresAt = '2026-11-09T01:00:00.000Z';
const tokenHash = 'a'.repeat(64);
const principalRow = { id: principalId, issuer: 'https://issuer.example', subject: 'subject-a', display_name: 'A', disabled: false, system_administrator: false };
const credentialRow = { credential_id: credentialId, principal_id: principalId, tenant_id: 'tenant-a', corpus_id: 'corpus-a', role: 'viewer', created_at: now, expires_at: expiresAt, revoked_at: null };
const credential = { id: credentialId, tokenHash, principalId, tenantId: 'tenant-a', corpusId: 'corpus-a', role: 'viewer', createdAt: now, expiresAt, revokedAt: null };

function clientFixture(respond = () => ({ rows: [], rowCount: 0 }), { principalActive = true } = {}) {
  const calls = [];
  const query = async (text, values = []) => {
    calls.push({ text, values });
    if (/select id from public\.rag_auth_principals[\s\S]*for share/i.test(text)) {
      return { rows: principalActive ? [{ id: principalId }] : [], rowCount: principalActive ? 1 : 0 };
    }
    return respond(text, values);
  };
  const tx = { query };
  const client = {
    query,
    async withTransaction(operation, work) {
      calls.push({ transaction: operation });
      try { const value = await work(tx); calls.push({ committed: true }); return value; }
      catch (error) { calls.push({ rolledBack: true }); throw error; }
    },
  };
  return { calls, client, store: new PostgresRagAuthStore(config, client) };
}

test('auth store rejects missing persistence and missing transaction support without writes', async () => {
  assert.throws(() => new PostgresRagAuthStore(config, null), /PostgreSQL/);
  const client = { async query() { assert.fail('must not write without a real transaction'); } };
  const store = new PostgresRagAuthStore(config, client);
  await assert.rejects(store.createSession({ tokenHash, principalId, createdAt: now, expiresAt }), /transaction/i);
});

test('login transactions are consumed atomically with state and expiration checks', async () => {
  const row = { token_hash: tokenHash, state: 's'.repeat(43), nonce: 'n'.repeat(43), pkce_verifier: 'p'.repeat(43), created_at: now, expires_at: expiresAt };
  const { store, calls } = clientFixture(() => ({ rows: [row], rowCount: 1 }));
  const result = await store.consumeLoginTransaction(tokenHash, row.state, now);
  assert.deepEqual(result, { tokenHash, state: row.state, nonce: row.nonce, pkceVerifier: row.pkce_verifier, createdAt: now, expiresAt });
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /delete from public\.rag_auth_login_transactions/i);
  assert.match(calls[0].text, /state\s*=\s*\$2/i);
  assert.match(calls[0].text, /expires_at\s*>\s*\$3/i);
  assert.match(calls[0].text, /returning/i);
  assert.deepEqual(calls[0].values, [tokenHash, row.state, now]);
  assert.equal(calls[0].text.includes(tokenHash), false);
});

test('principal upsert changes profile only and never grants membership or administrator flags', async () => {
  const { store, calls } = clientFixture(() => ({ rows: [principalRow], rowCount: 1 }));
  const result = await store.upsertPrincipal({ issuer: principalRow.issuer, subject: principalRow.subject, displayName: 'A' });
  assert.deepEqual(result, { id: principalId, issuer: principalRow.issuer, subject: principalRow.subject, displayName: 'A', disabled: false, systemAdministrator: false });
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /on conflict \(issuer, subject\) do update set display_name/i);
  assert.doesNotMatch(calls[0].text, /(?:insert into|update) public\.rag_(?:workspace|knowledge)_members/i);
  const insertColumns = calls[0].text.match(/insert into public\.rag_auth_principals\s*\(([^)]+)\)/i)[1];
  assert.doesNotMatch(insertColumns, /disabled|system_administrator/i);
});

test('session and credential lookup reject disabled, expired and revoked identities before returning metadata', async () => {
  const { store, calls } = clientFixture(() => ({ rows: [{ ...principalRow, ...credentialRow }], rowCount: 1 }));
  const session = await store.findSession(tokenHash, now);
  assert.equal(session.principal.id, principalId);
  const api = await store.findApiCredential(tokenHash, now);
  assert.equal(api.credential.id, credentialId);
  assert.equal('tokenHash' in api.credential, false);
  for (const call of calls) {
    assert.match(call.text, /revoked_at is null/i);
    assert.match(call.text, /expires_at\s*>\s*\$2/i);
    assert.match(call.text, /not p\.disabled/i);
    assert.deepEqual(call.values, [tokenHash, now]);
  }
});

test('session and credential writes commit audit events on the same transaction connection', async () => {
  const { store, calls, client } = clientFixture(text => ({ rows: /update public\.rag_auth_sessions/i.test(text) ? [{ principal_id: principalId }] : [], rowCount: 1 }));
  client.query = async () => { assert.fail('transaction work must use the pinned connection'); };
  await store.createSession({ tokenHash, principalId, createdAt: now, expiresAt });
  await store.revokeSession(tokenHash, now);
  await store.createApiCredential(credential);
  assert.equal(calls.filter(call => call.transaction).length, 3);
  assert.equal(calls.filter(call => call.committed).length, 3);
  assert.equal(calls.filter(call => /insert into public\.rag_auth_audit_events/i.test(call.text ?? '')).length, 3);
});

test('credential revocation is principal-bound and idempotent without duplicate audit', async () => {
  let row = { principal_id: principalId, tenant_id: 'tenant-a', corpus_id: 'corpus-a', id: credentialId };
  const { store, calls } = clientFixture(text => {
    if (/update public\.rag_auth_api_credentials/i.test(text)) { const rows = row ? [row] : []; row = null; return { rows, rowCount: rows.length }; }
    return { rows: [], rowCount: 1 };
  });
  assert.equal(await store.revokeApiCredential(credentialId, principalId, now), true);
  assert.equal(await store.revokeApiCredential(credentialId, principalId, now), false);
  const updates = calls.filter(call => /update public\.rag_auth_api_credentials/i.test(call.text ?? ''));
  assert.ok(updates.every(call => /id\s*=\s*\$1[\s\S]*principal_id\s*=\s*\$2[\s\S]*revoked_at is null/i.test(call.text)));
  assert.ok(updates.every(call => JSON.stringify(call.values) === JSON.stringify([credentialId, principalId, now])));
  assert.equal(calls.filter(call => /insert into public\.rag_auth_audit_events/i.test(call.text ?? '')).length, 1);
});

test('an audit failure rolls back the credential mutation and does not expose SQL values', async () => {
  const { store, calls } = clientFixture(text => {
    if (/rag_auth_audit_events/i.test(text)) throw Object.assign(new Error('driver secret=' + tokenHash), { code: '42501' });
    return { rows: [], rowCount: 1 };
  });
  await assert.rejects(store.createApiCredential(credential), error => {
    assert.equal(error.name, 'PostgresQueryError');
    assert.equal(error.code, '42501');
    assert.equal(error.message.includes(tokenHash), false);
    assert.match(error.operation, /audit/i);
    return true;
  });
  assert.equal(calls.some(call => call.rolledBack), true);
  assert.equal(calls.some(call => call.committed), false);
});

test('knowledge ACL uses current workspace membership, corpus scope and principal status on each lookup', async () => {
  const access = { tenant_id: 'tenant-a', corpus_id: 'corpus-a', workspace_role: 'member', knowledge_role: 'viewer' };
  const { store, calls } = clientFixture(() => ({ rows: [access], rowCount: 1 }));
  assert.deepEqual(await store.getKnowledgeAccess(principalId, 'tenant-a', 'corpus-a'), { tenantId: 'tenant-a', corpusId: 'corpus-a', workspaceRole: 'member', knowledgeRole: 'viewer' });
  await store.getKnowledgeAccess(principalId, 'tenant-a', 'corpus-b');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call.text, /join public\.rag_workspace_members/i);
    assert.match(call.text, /join public\.corpora/i);
    assert.match(call.text, /not p\.disabled/i);
  }
  assert.deepEqual(calls[1].values, [principalId, 'tenant-a', 'corpus-b']);
});

test('invalid identifiers, hashes, credential roles and lifetimes fail before SQL', async () => {
  const { store, calls } = clientFixture(() => { assert.fail('validation must precede SQL'); });
  await assert.rejects(store.findSession('raw-session-secret', now), /hash/i);
  await assert.rejects(store.getKnowledgeAccess(principalId, '../tenant', 'corpus-a'), /tenant/i);
  await assert.rejects(store.createApiCredential({ ...credential, role: 'operator' }), /role/i);
  await assert.rejects(store.createSession({ tokenHash, principalId, createdAt: now, expiresAt: '2026-11-11T00:00:00.000Z' }), /lifetime/i);
  await assert.rejects(store.createApiCredential({ ...credential, expiresAt: '2027-11-09T00:00:00.000Z' }), /lifetime/i);
  await assert.rejects(store.createLoginTransaction({ tokenHash, state: 's'.repeat(43), nonce: 'n'.repeat(43), pkceVerifier: 'p'.repeat(43), createdAt: now, expiresAt }), /lifetime/i);
  assert.deepEqual(calls, []);
});

for (const kind of ['session', 'API credential']) {
  const issue = store => kind === 'session'
    ? store.createSession({ tokenHash, principalId, createdAt: now, expiresAt })
    : store.createApiCredential(credential);

  test(`${kind} issuance locks and rechecks the active principal before any insert`, async () => {
    const { store, calls } = clientFixture();
    await issue(store);
    const queries = calls.filter(call => call.text);
    assert.match(queries[0].text, /select id from public\.rag_auth_principals[\s\S]*id\s*=\s*\$1[\s\S]*not disabled[\s\S]*for share/i);
    assert.deepEqual(queries[0].values, [principalId]);
    assert.match(queries[1].text, /insert into public\.rag_auth_(?:sessions|api_credentials)/i);
  });

  test(`${kind} issuance rejects a principal disabled after HTTP admission without insert or audit`, async () => {
    const { store, calls } = clientFixture(undefined, { principalActive: false });
    await assert.rejects(issue(store), error => error.code === 'RAG_AUTH_PRINCIPAL_INACTIVE');
    assert.equal(calls.some(call => /insert into/i.test(call.text ?? '')), false);
    assert.equal(calls.some(call => call.rolledBack), true);
  });
}
