import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });

const { resolvePrincipalKnowledgeContext } = await import('./knowledge-access.ts');
const { createRagSecret, hashRagSecret, ragSessionCookieName } = await import('./session.ts');
const { assertCapability } = await import('./request-context.ts');
const token = createRagSecret('session');
const env = { RAG_DEFAULT_TENANT_ID: 'tenant-a', RAG_DEFAULT_CORPUS_ID: 'corpus-a' };
const principal = { id: 'principal-a', issuer: 'https://idp.example', subject: 'subject-a', disabled: false, systemAdministrator: false };
const access = new Map([
  ['tenant-a/corpus-a', { tenantId: 'tenant-a', corpusId: 'corpus-a', workspaceRole: 'admin', knowledgeRole: 'viewer' }],
  ['tenant-a/corpus-b', { tenantId: 'tenant-a', corpusId: 'corpus-b', workspaceRole: 'admin', knowledgeRole: 'member' }],
]);
const request = (headers = {}) => new Request('https://rag.example/api/ask', { headers: { cookie: `${ragSessionCookieName(true)}=${token}`, ...headers } });
const makeStore = () => ({
  async findSession(hash) { return hash === hashRagSecret('session', token) ? { principal, expiresAt: '2099-01-01T00:00:00.000Z' } : null; },
  async getKnowledgeAccess(id, tenantId, corpusId) { assert.equal(id, principal.id); return access.get(`${tenantId}/${corpusId}`) ?? null; },
});
const options = { env, requestId: 'test-request', publicUrl: 'https://rag.example/' };

test('knowledge context uses server membership roles and ignores forged actor/role headers', async () => {
  const context = await resolvePrincipalKnowledgeContext(request({ 'x-rag-actor-id': 'other', 'x-rag-role': 'owner' }), makeStore(), options);
  assert.equal(context.actorId, principal.id);
  assert.equal(context.role, 'viewer');
  assert.equal(context.enforceIsolation, true);
  assert.equal(context.accessMode, 'oidc');
  assert.equal(context.apiCredentialId, undefined);
  assert.doesNotThrow(() => assertCapability(context, 'query'));
  assert.throws(() => assertCapability(context, 'ingest'), error => error.status === 403);
});

test('two-workspace two-knowledge-base matrix rejects unauthorized resources uniformly', async () => {
  for (const [tenant, corpus, expected] of [['tenant-a', 'corpus-a', true], ['tenant-a', 'corpus-b', true], ['tenant-b', 'corpus-c', false], ['tenant-b', 'missing', false]]) {
    const pending = resolvePrincipalKnowledgeContext(request({ 'x-rag-workspace-id': tenant, 'x-rag-corpus-id': corpus }), makeStore(), options);
    if (expected) assert.equal((await pending).corpusId, corpus);
    else await assert.rejects(pending, error => error.status === 404 && error.code === 'RAG_CORPUS_FORBIDDEN');
  }
});

test('scope selection conflicts fail before membership reads', async () => {
  let membershipReads = 0;
  const store = { ...makeStore(), async getKnowledgeAccess() { membershipReads += 1; } };
  await assert.rejects(resolvePrincipalKnowledgeContext(request({ 'x-rag-corpus-id': 'corpus-b' }), store, { ...options, requestedCorpusId: 'corpus-a' }), error => error.status === 400);
  assert.equal(membershipReads, 0);
});

test('membership revocation is rechecked on the next request', async () => {
  let grant = { tenantId: 'tenant-a', corpusId: 'corpus-a', workspaceRole: 'member', knowledgeRole: 'member' };
  const store = { ...makeStore(), async getKnowledgeAccess() { return grant; } };
  assert.equal((await resolvePrincipalKnowledgeContext(request(), store, options)).role, 'member');
  grant = null;
  await assert.rejects(resolvePrincipalKnowledgeContext(request(), store, options), error => error.status === 404);
});

test('runtime administration requires explicit server principal privilege as well as role', async () => {
  const store = { ...makeStore(), async getKnowledgeAccess() { return { tenantId: 'tenant-a', corpusId: 'corpus-a', workspaceRole: 'owner', knowledgeRole: 'owner' }; } };
  const normal = await resolvePrincipalKnowledgeContext(request(), store, options);
  assert.throws(() => assertCapability(normal, 'manage-runtime'), error => error.status === 403);
  const privileged = await resolvePrincipalKnowledgeContext(request(), { ...store, async findSession() { return { principal: { ...principal, systemAdministrator: true }, expiresAt: '2099-01-01T00:00:00.000Z' }; } }, options);
  assert.doesNotThrow(() => assertCapability(privileged, 'manage-runtime'));
});

test('API credential scope and role cap cannot expand membership', async () => {
  const apiToken = createRagSecret('api');
  const credential = { id: 'key-a', principalId: principal.id, tenantId: 'tenant-a', corpusId: 'corpus-b', role: 'viewer', expiresAt: '2099-01-01T00:00:00.000Z', createdAt: '2026-11-09T00:00:00.000Z', revokedAt: null };
  const store = { ...makeStore(), async findApiCredential() { return { principal, credential }; } };
  const makeRequest = headers => new Request('https://rag.example/api/ask', { method: 'POST', headers: { authorization: `Bearer ${apiToken}`, ...headers } });
  const context = await resolvePrincipalKnowledgeContext(makeRequest({}), store, options);
  assert.equal(context.corpusId, 'corpus-b');
  assert.equal(context.role, 'viewer');
  assert.equal(context.apiCredentialId, credential.id);
  await assert.rejects(resolvePrincipalKnowledgeContext(makeRequest({ 'x-rag-corpus-id': 'corpus-a' }), store, options), error => error.status === 404);
});
