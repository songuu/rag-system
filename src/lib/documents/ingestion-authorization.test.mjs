import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { assertIngestionAuthorized } = await import('./ingestion-authorization.ts');
const actorId = '11111111-1111-4111-8111-111111111111';
const credentialId = '22222222-2222-4222-8222-222222222222';
const job = { requestId: '33333333-3333-4333-8333-333333333333', actorId,
  tenantId: 'tenant-a', corpusId: 'corpus-a', accessMode: 'oidc', role: 'member' };
const oidc = { RAG_ACCESS_MODE: 'oidc', NODE_ENV: 'production' };
const denied = error => error.code === 'RAG_CAPABILITY_FORBIDDEN' && error.status === 403;
function client(rows = [{ workspace_role: 'owner', knowledge_role: 'member', credential_role: 'owner' }]) {
  const calls = [];
  return { calls, async query(sql, values) { calls.push({ sql, values }); return { rows, rowCount: rows.length }; } };
}

test('background authorization reads current memberships without persisting or reading authentication secrets', async () => {
  const db = client();
  await assertIngestionAuthorized(job, db, { env: oidc });
  assert.equal(db.calls.length, 1);
  const { sql, values } = db.calls[0];
  assert.deepEqual(values, [actorId, 'tenant-a', 'corpus-a']);
  assert.match(sql, /rag_auth_principals/);
  assert.match(sql, /rag_workspace_members/);
  assert.match(sql, /rag_knowledge_members/);
  assert.match(sql, /not p\.disabled/);
  assert.doesNotMatch(sql, /token_hash|rag_auth_sessions|\*/);
});

test('revoked membership and disabled or deleted principals deny instead of trusting the submitted role', async () => {
  for (const reason of ['membership-revoked', 'principal-disabled', 'principal-deleted']) {
    const db = client([]);
    await assert.rejects(assertIngestionAuthorized({ ...job, role: 'owner' }, db, { env: oidc }), denied, reason);
    assert.match(db.calls[0].sql, /not p\.disabled/);
  }
});

test('workspace, knowledge and originally submitted roles independently cap ingestion', async () => {
  for (const [submitted, workspace, knowledge] of [
    ['viewer', 'owner', 'owner'], ['owner', 'viewer', 'owner'], ['owner', 'owner', 'viewer'],
  ]) {
    await assert.rejects(assertIngestionAuthorized({ ...job, role: submitted },
      client([{ workspace_role: workspace, knowledge_role: knowledge, credential_role: 'owner' }]), { env: oidc }), denied);
  }
});

test('a bound API credential is checked by ID, principal, scope and current database time', async () => {
  const db = client([{ workspace_role: 'owner', knowledge_role: 'owner', credential_role: 'member' }]);
  await assertIngestionAuthorized({ ...job, apiCredentialId: credentialId }, db, { env: oidc });
  assert.deepEqual(db.calls[0].values, [actorId, 'tenant-a', 'corpus-a', credentialId]);
  assert.match(db.calls[0].sql, /c\.id = \$4/);
  assert.match(db.calls[0].sql, /c\.principal_id = p\.id/);
  assert.match(db.calls[0].sql, /c\.tenant_id = k\.tenant_id/);
  assert.match(db.calls[0].sql, /c\.corpus_id = k\.corpus_id/);
  assert.match(db.calls[0].sql, /c\.revoked_at is null/);
  assert.match(db.calls[0].sql, /c\.expires_at > clock_timestamp\(\)/);
  assert.doesNotMatch(db.calls[0].sql, /token_hash|rag_auth_sessions/);
});

test('revoked, expired, mismatched and downgraded API credentials cannot continue accepted work', async () => {
  for (const reason of ['revoked', 'expired', 'principal-mismatch', 'scope-mismatch', 'deleted']) {
    await assert.rejects(assertIngestionAuthorized({ ...job, apiCredentialId: credentialId }, client([]), { env: oidc }), denied, reason);
  }
  await assert.rejects(assertIngestionAuthorized({ ...job, apiCredentialId: credentialId },
    client([{ workspace_role: 'owner', knowledge_role: 'owner', credential_role: 'viewer' }]), { env: oidc }), denied);
});

test('handoff uses the narrow shared-lock authority without granting membership mutation to the app', async () => {
  const db = client();
  await assertIngestionAuthorized({ ...job, apiCredentialId: credentialId }, db, { env: oidc, lock: true });
  assert.match(db.calls[0].sql, /^select workspace_role,knowledge_role,credential_role from public\.rag_lock_ingestion_authorization\(\$1,\$2,\$3,\$4\)$/);
  assert.deepEqual(db.calls[0].values, [actorId, 'tenant-a', 'corpus-a', credentialId]);
  assert.doesNotMatch(db.calls[0].sql, /for share|update public\.rag_.*members/i);
  const withoutCredential = client();
  await assertIngestionAuthorized(job, withoutCredential, { env: oidc, lock: true });
  assert.equal(withoutCredential.calls[0].values[3], null);
});

test('unreadable authorization and malformed authority rows fail closed with safe unavailable errors', async () => {
  const failure = new Error('PRIVATE_DATABASE_PASSWORD');
  await assert.rejects(assertIngestionAuthorized(job, { query: async () => { throw failure; } }, { env: oidc }),
    error => error.code === 'INGESTION_UNAVAILABLE' && error.status === 503 && !error.message.includes('PRIVATE_DATABASE_PASSWORD'));
  await assert.rejects(assertIngestionAuthorized(job, client([{}, {}]), { env: oidc }), error => error.code === 'INGESTION_UNAVAILABLE');
  await assert.rejects(assertIngestionAuthorized(job, client([{ workspace_role: 'malformed', knowledge_role: 'owner', credential_role: 'owner' }]), { env: oidc }), denied);
});

test('non-production local work retains fixed identity and scope and never consults authentication storage', async () => {
  const db = { query: async () => assert.fail('Compatibility authorization must not read the authentication database.') };
  const local = { ...job, actorId: 'local-dev', accessMode: 'local-dev' };
  const env = { NODE_ENV: 'development', RAG_DEFAULT_TENANT_ID: 'tenant-a', RAG_DEFAULT_CORPUS_ID: 'corpus-a' };
  await assertIngestionAuthorized(local, db, { env });
  await assert.rejects(assertIngestionAuthorized({ ...local, actorId: 'other' }, db, { env }), denied);
  await assert.rejects(assertIngestionAuthorized({ ...local, tenantId: 'other' }, db, { env }), denied);
  await assert.rejects(assertIngestionAuthorized(local, db, { env: { ...env, NODE_ENV: 'production' } }),
    error => error.code === 'RAG_LOCAL_DEV_FORBIDDEN');
});

test('single-tenant work is capped by the current server role and cannot cross an access-mode change', async () => {
  const db = { query: async () => assert.fail('Compatibility work must not read authentication storage.') };
  const compatible = { ...job, actorId: 'single-tenant-operator', accessMode: 'single-tenant-token' };
  const env = { NODE_ENV: 'production', RAG_ACCESS_MODE: 'single-tenant-token', RAG_SINGLE_TENANT_TOKEN: 'PRIVATE_TEST_ONLY',
    RAG_SINGLE_TENANT_ROLE: 'member', RAG_DEFAULT_TENANT_ID: 'tenant-a', RAG_DEFAULT_CORPUS_ID: 'corpus-a' };
  await assertIngestionAuthorized(compatible, db, { env });
  await assert.rejects(assertIngestionAuthorized(compatible, db, { env: { ...env, RAG_SINGLE_TENANT_ROLE: 'viewer' } }), denied);
  await assert.rejects(assertIngestionAuthorized(compatible, db, { env: { ...env, RAG_SINGLE_TENANT_ACTOR_ID: 'other' } }), denied);
  await assert.rejects(assertIngestionAuthorized(compatible, db, { env: oidc }), denied);
  await assert.rejects(assertIngestionAuthorized(job, db, { env }), denied);
  await assert.rejects(assertIngestionAuthorized({ ...compatible, apiCredentialId: credentialId }, db, { env }), denied);
});

test('successful authorization returns the actual least role for a newly accepted audit snapshot',async()=>{
 for(const [submitted,workspace,knowledge,credential,expected] of [
  ['owner','owner','admin','member','member'],['owner','admin','owner','owner','admin'],['member','owner','owner','owner','member'],
 ]){
  const db=client([{workspace_role:workspace,knowledge_role:knowledge,credential_role:credential}]);
  assert.equal(await assertIngestionAuthorized({...job,role:submitted,apiCredentialId:credentialId},db,{env:oidc,lock:true}),expected);
 }
 const db={query:async()=>assert.fail('No auth database for fixed-scope modes.')};
 assert.equal(await assertIngestionAuthorized({...job,actorId:'local-dev',accessMode:'local-dev'},db,{env:{NODE_ENV:'development',
  RAG_DEFAULT_TENANT_ID:'tenant-a',RAG_DEFAULT_CORPUS_ID:'corpus-a'}}),'member');
 assert.equal(await assertIngestionAuthorized({...job,role:'owner',actorId:'single-tenant-operator',accessMode:'single-tenant-token'},db,
  {env:{NODE_ENV:'production',RAG_ACCESS_MODE:'single-tenant-token',RAG_SINGLE_TENANT_TOKEN:'PRIVATE_TEST_ONLY',
   RAG_SINGLE_TENANT_ROLE:'admin',RAG_DEFAULT_TENANT_ID:'tenant-a',RAG_DEFAULT_CORPUS_ID:'corpus-a'}}),'admin');
});
