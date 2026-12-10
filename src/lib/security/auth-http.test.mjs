import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });

const { createRagAuthHandler } = await import('./auth-http.ts');
const { hashRagSecret, ragSessionCookieName } = await import('./session.ts');
const base = 'https://rag.example/rag-system';
const now = () => new Date('2026-11-09T00:00:00.000Z');

function fixture({ disabled = false, providerFailure = false, principalRace = false, role = 'member' } = {}) {
  const principal = { id: 'principal-a', issuer: 'https://idp.example', subject: 'subject-a', displayName: 'User A', disabled, systemAdministrator: false };
  const logins = new Map();
  const sessions = new Map();
  const credentials = new Map();
  const calls = { complete: 0, sessionCreated: 0, revoked: 0, credentialCreated: 0, callbackUrl: null };
  const store = {
    async createLoginTransaction(value) { logins.set(value.tokenHash, value); },
    async consumeLoginTransaction(hash, state, at) {
      const value = logins.get(hash);
      if (!value || value.state !== state || value.expiresAt <= at) return null;
      logins.delete(hash); return value;
    },
    async upsertPrincipal(identity) { assert.equal(identity.subject, principal.subject); return principal; },
    async createSession(value) {
      if (principalRace) throw Object.assign(new Error('private concurrent principal state'), { code: 'RAG_AUTH_PRINCIPAL_INACTIVE' });
      calls.sessionCreated += 1; sessions.set(value.tokenHash, value);
    },
    async findSession(hash, at) { const value = sessions.get(hash); return value && value.expiresAt > at ? { principal, expiresAt: value.expiresAt } : null; },
    async revokeSession(hash) { calls.revoked += 1; sessions.delete(hash); },
    async createApiCredential(value) { calls.credentialCreated += 1; credentials.set(value.id, value); },
    async findApiCredential(hash) { const value = [...credentials.values()].find(value => value.tokenHash === hash && !value.revokedAt); return value ? { principal, credential: value } : null; },
    async listApiCredentials() { return [...credentials.values()]; },
    async revokeApiCredential(id, principalId, at) { const value = credentials.get(id); if (!value || value.principalId !== principalId) return false; value.revokedAt = at; return true; },
    async getKnowledgeAccess(id, tenant, corpus) { return id === principal.id && tenant === 'tenant-a' && corpus === 'corpus-a' ? { tenantId: tenant, corpusId: corpus, workspaceRole: role, knowledgeRole: role } : null; },
    async listKnowledgeAccess() { return [{ tenantId: 'tenant-a', corpusId: 'corpus-a', workspaceRole: role, knowledgeRole: role }]; },
  };
  const provider = {
    async begin(transaction) { const url = new URL('https://idp.example/authorize'); url.searchParams.set('state', transaction.state); return url.href; },
    async complete(url, transaction) { calls.complete += 1; calls.callbackUrl = url; assert.equal(new URL(url).searchParams.get('state'), transaction.state); if (providerFailure) throw new Error('PRIVATE_PROVIDER_SECRET'); return principal; },
  };
  const handle = createRagAuthHandler({ store, provider, publicUrl: base, callbackUrl: base + '/api/auth/callback', env: { RAG_DEFAULT_TENANT_ID: 'tenant-a', RAG_DEFAULT_CORPUS_ID: 'corpus-a' }, now });
  return { handle, calls, logins, sessions, credentials, principal };
}

async function signIn(f) {
  const login = await f.handle('login', new Request(base + '/api/auth/login'));
  assert.equal(login.status, 302);
  const state = new URL(login.headers.get('location')).searchParams.get('state');
  const loginCookie = login.headers.get('set-cookie').split(';')[0];
  const callbackUrl = `${base}/api/auth/callback?code=test-code&state=${state}`;
  const response = await f.handle('callback', new Request(callbackUrl, { headers: { cookie: loginCookie } }));
  return { response, callbackUrl, loginCookie };
}

function sessionCookie(response) {
  const cookie = response.headers.getSetCookie().find(value => value.startsWith(ragSessionCookieName(true) + '='));
  assert.ok(cookie);
  return cookie.split(';')[0];
}

async function signedIn(f) {
  const { response } = await signIn(f);
  assert.equal(response.status, 302);
  const cookie = sessionCookie(response);
  const status = await f.handle('session', new Request(base + '/api/auth/session', { headers: { cookie } }));
  return { cookie, status: await status.json() };
}

test('OIDC callback creates an opaque server session and consumes its login transaction once', async () => {
  const f = fixture();
  const { response, callbackUrl, loginCookie } = await signIn(f);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), base);
  assert.equal(f.calls.sessionCreated, 1);
  assert.equal(f.logins.size, 0);
  const cookie = sessionCookie(response);
  const token = cookie.slice(cookie.indexOf('=') + 1);
  assert.equal(f.sessions.has(hashRagSecret('session', token)), true);
  assert.equal(JSON.stringify([...f.sessions.values()]).includes(token), false);
  const replay = await f.handle('callback', new Request(callbackUrl, { headers: { cookie: loginCookie } }));
  assert.equal(replay.status, 401);
  assert.equal(f.calls.complete, 1);
  assert.match(replay.headers.get('cache-control'), /no-store/);
});

test('wrong state or absent browser transaction cannot reach token exchange', async () => {
  const f = fixture();
  const start = await f.handle('login', new Request(base + '/api/auth/login'));
  const cookie = start.headers.get('set-cookie').split(';')[0];
  const wrong = await f.handle('callback', new Request(`${base}/api/auth/callback?code=test&state=wrong`, { headers: { cookie } }));
  assert.equal(wrong.status, 401);
  const missing = await f.handle('callback', new Request(`${base}/api/auth/callback?code=test&state=wrong`));
  assert.equal(missing.status, 401);
  assert.equal(f.calls.complete, 0);
  assert.equal(f.calls.sessionCreated, 0);
});

test('reverse-proxied callbacks use only the configured public redirect URI for token exchange', async () => {
  const f = fixture();
  const login = await f.handle('login', new Request(base + '/api/auth/login'));
  const state = new URL(login.headers.get('location')).searchParams.get('state');
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const query = '?code=proxied-code&state=' + state;
  const response = await f.handle('callback', new Request('http://127.0.0.1:3000/rag-system/api/auth/callback' + query, {
    headers: { cookie, host: 'untrusted.example', 'x-forwarded-host': 'untrusted.example', 'x-forwarded-proto': 'http' },
  }));
  assert.equal(response.status, 302);
  assert.equal(f.calls.callbackUrl, base + '/api/auth/callback' + query);
  assert.equal(response.headers.get('location'), base);
  assert.equal(f.calls.sessionCreated, 1);
});

test('callback canonicalization rejects wrong paths and fragments before consuming state', async () => {
  const f = fixture();
  const login = await f.handle('login', new Request(base + '/api/auth/login'));
  const state = new URL(login.headers.get('location')).searchParams.get('state');
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const query = '?code=guarded-code&state=' + state;
  for (const url of [
    'http://127.0.0.1:3000/rag-system/wrong' + query,
    'http://127.0.0.1:3000/rag-system/api/auth/callback' + query + '#fragment',
  ]) {
    assert.equal((await f.handle('callback', new Request(url, { headers: { cookie } }))).status, 401);
  }
  assert.equal(f.calls.complete, 0);
  assert.equal(f.logins.size, 1);
});

test('disabled principals and provider errors create no authenticated session or leaked error details', async () => {
  for (const settings of [{ disabled: true }, { providerFailure: true }]) {
    const f = fixture(settings);
    const { response } = await signIn(f);
    assert.ok(response.status >= 400);
    assert.equal(f.calls.sessionCreated, 0);
    assert.equal((await response.text()).includes('PRIVATE_PROVIDER_SECRET'), false);
  }
});

test('a principal disabled during session issuance returns a safe 401 and no session cookie', async () => {
  const f = fixture({ principalRace: true });
  const { response } = await signIn(f);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, 'RAG_AUTH_INVALID');
  assert.equal(f.calls.sessionCreated, 0);
  assert.equal(response.headers.getSetCookie().some(value => value.startsWith(ragSessionCookieName(true) + '=')), false);
});

test('session status exposes only principal and memberships, with Cookie cache partitioning', async () => {
  const f = fixture();
  const { cookie, status } = await signedIn(f);
  assert.equal(status.authenticated, true);
  assert.equal(status.principal.id, f.principal.id);
  assert.ok(status.csrfToken);
  assert.equal(JSON.stringify(status).includes(cookie.split('=')[1]), false);
  const response = await f.handle('session', new Request(base + '/api/auth/session', { headers: { cookie } }));
  assert.match(response.headers.get('vary'), /Cookie/);
  assert.match(response.headers.get('cache-control'), /no-store/);
});

test('logout requires a protected POST and immediately invalidates the server session', async () => {
  const f = fixture();
  const { cookie, status } = await signedIn(f);
  assert.equal((await f.handle('logout', new Request(base + '/api/auth/logout', { headers: { cookie } }))).status, 405);
  assert.equal((await f.handle('logout', new Request(base + '/api/auth/logout', { method: 'POST', headers: { cookie } }))).status, 403);
  assert.equal(f.calls.revoked, 0);
  const response = await f.handle('logout', new Request(base + '/api/auth/logout', { method: 'POST', headers: { cookie, origin: 'https://rag.example', 'x-rag-csrf-token': status.csrfToken } }));
  assert.equal(response.status, 200);
  assert.equal(f.calls.revoked, 1);
  const after = await f.handle('session', new Request(base + '/api/auth/session', { headers: { cookie } }));
  assert.equal((await after.json()).authenticated, false);
});

test('API credential minting is scoped, role-bounded and exposes the raw key only on creation', async () => {
  const f = fixture();
  const { cookie, status } = await signedIn(f);
  const headers = { cookie, origin: 'https://rag.example', 'x-rag-csrf-token': status.csrfToken, 'content-type': 'application/json' };
  const payload = { tenantId: 'tenant-a', corpusId: 'corpus-a', role: 'viewer', expiresInSeconds: 3600 };
  const created = await f.handle('credentials', new Request(base + '/api/auth/credentials', { method: 'POST', headers, body: JSON.stringify(payload) }));
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.match(body.token, /^rga_/);
  assert.equal(f.credentials.get(body.credential.id).tokenHash, hashRagSecret('api', body.token));
  const listed = await f.handle('credentials', new Request(base + '/api/auth/credentials', { headers: { cookie } }));
  const listBody = await listed.text();
  assert.equal(listBody.includes(body.token), false);
  assert.equal(listBody.includes('tokenHash'), false);
  const elevated = await f.handle('credentials', new Request(base + '/api/auth/credentials', { method: 'POST', headers, body: JSON.stringify({ ...payload, role: 'owner' }) }));
  assert.equal(elevated.status, 403);
  const foreign = await f.handle('credentials', new Request(base + '/api/auth/credentials', { method: 'POST', headers, body: JSON.stringify({ ...payload, tenantId: 'tenant-b' }) }));
  assert.equal(foreign.status, 404);
  assert.equal(f.calls.credentialCreated, 1);
  const recursiveActive = await f.handle('credentials', new Request(base + '/api/auth/credentials', { method: 'POST', headers: { authorization: `Bearer ${body.token}` }, body: JSON.stringify(payload) }));
  assert.equal(recursiveActive.status, 403);
  const revoked = await f.handle('credential', new Request(base + '/api/auth/credentials/' + body.credential.id, { method: 'DELETE', headers }), body.credential.id);
  assert.equal(revoked.status, 200);
  assert.ok(f.credentials.get(body.credential.id).revokedAt);
  const recursive = await f.handle('credentials', new Request(base + '/api/auth/credentials', { method: 'POST', headers: { authorization: `Bearer ${body.token}` }, body: JSON.stringify(payload) }));
  assert.equal(recursive.status, 401);
});

test('unauthenticated credential requests are rejected before JSON body parsing', async () => {
  const f = fixture();
  const response = await f.handle('credentials', new Request(base + '/api/auth/credentials', { method: 'POST', body: '{invalid json' }));
  assert.equal(response.status, 401);
  assert.equal(f.calls.credentialCreated, 0);
});
