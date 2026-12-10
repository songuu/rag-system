import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });

const {
  authenticateRagPrincipal, createRagSecret, deriveRagCsrfToken,
  hashRagSecret, readRagCookie, ragSessionCookieName, serializeRagCookie,
} = await import('./session.ts');

const principal = { id: 'principal-a', issuer: 'https://idp.example', subject: 'subject-a', disabled: false, systemAdministrator: false };
const publicUrl = 'https://rag.example/rag-system';
const requestId = 'request-a';

test('opaque auth secrets are random and their hashes are separated by purpose', () => {
  const first = createRagSecret('session');
  const second = createRagSecret('session');
  assert.notEqual(first, second);
  assert.match(hashRagSecret('session', first), /^[a-f0-9]{64}$/);
  assert.notEqual(hashRagSecret('session', first), hashRagSecret('api', first));
  assert.notEqual(deriveRagCsrfToken(first), first);
});

test('auth cookie parsing rejects duplicates and malformed opaque values', () => {
  const token = createRagSecret('session');
  const name = ragSessionCookieName(true);
  assert.equal(readRagCookie(new Request(publicUrl, { headers: { cookie: `${name}=${token}` } }), name), token);
  assert.equal(readRagCookie(new Request(publicUrl, { headers: { cookie: `${name}=${token}; ${name}=other` } }), name), undefined);
  assert.equal(readRagCookie(new Request(publicUrl, { headers: { cookie: `${name}=%0d%0a` } }), name), undefined);
  const cookie = serializeRagCookie(name, token, { secure: true, maxAge: 300 });
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Secure/);
  assert.match(name, /^__Host-/);
});

test('session reads return a server principal and a derived CSRF value', async () => {
  const token = createRagSecret('session');
  const result = await authenticateRagPrincipal(new Request(publicUrl, {
    headers: { cookie: `${ragSessionCookieName(true)}=${token}`, 'x-rag-actor-id': 'attacker' },
  }), {
    async findSession(hash, now) {
      assert.equal(hash, hashRagSecret('session', token));
      assert.equal(now, '2026-11-09T00:00:00.000Z');
      return { principal, expiresAt: '2026-11-09T01:00:00.000Z' };
    },
  }, { publicUrl, requestId, now: new Date('2026-11-09T00:00:00.000Z') });
  assert.equal(result.kind, 'session');
  assert.equal(result.principal.id, principal.id);
  assert.equal(result.csrfToken, deriveRagCsrfToken(token));
  assert.equal(JSON.stringify(result).includes(token), false);
});

test('all cookie-authenticated writes require the configured Origin and session CSRF token', async () => {
  const token = createRagSecret('session');
  const store = { async findSession() { return { principal, expiresAt: '2099-11-09T01:00:00.000Z' }; } };
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const headers of [{}, { origin: 'https://evil.example' }, { origin: 'https://rag.example', 'x-rag-csrf-token': 'wrong' }]) {
      await assert.rejects(authenticateRagPrincipal(new Request(publicUrl, {
        method, headers: { cookie: `${ragSessionCookieName(true)}=${token}`, ...headers },
      }), store, { publicUrl, requestId }), error => error.status === 403 && error.code === 'RAG_CSRF_FORBIDDEN');
    }
    const result = await authenticateRagPrincipal(new Request(publicUrl, {
      method, headers: { cookie: `${ragSessionCookieName(true)}=${token}`, origin: 'https://rag.example', 'x-rag-csrf-token': deriveRagCsrfToken(token) },
    }), store, { publicUrl, requestId });
    assert.equal(result.principal.id, principal.id);
  }
});

test('missing or revoked sessions fail and an invalid Bearer never falls back to Cookie', async () => {
  const token = createRagSecret('session');
  let sessionReads = 0;
  const store = {
    async findSession() { sessionReads += 1; return null; },
    async findApiCredential() { return null; },
  };
  await assert.rejects(authenticateRagPrincipal(new Request(publicUrl), store, { publicUrl, requestId }), error => error.status === 401);
  await assert.rejects(authenticateRagPrincipal(new Request(publicUrl, { headers: { cookie: `${ragSessionCookieName(true)}=${token}` } }), store, { publicUrl, requestId }), error => error.status === 401);
  await assert.rejects(authenticateRagPrincipal(new Request(publicUrl, { method: 'POST', headers: {
    authorization: 'Bearer shared-viewer-token', cookie: `${ragSessionCookieName(true)}=${token}`,
  } }), store, { publicUrl, requestId }), error => error.status === 401);
  assert.equal(sessionReads, 1);
});

test('API credentials authenticate independently of Cookie and browser CSRF', async () => {
  const token = createRagSecret('api');
  let sessionReads = 0;
  const credential = { id: 'key-a', principalId: principal.id, tenantId: 'tenant-a', corpusId: 'corpus-a', role: 'viewer', createdAt: '2026-11-09T00:00:00.000Z', expiresAt: '2026-11-10T00:00:00.000Z', revokedAt: null };
  const result = await authenticateRagPrincipal(new Request(publicUrl, { method: 'POST', headers: { authorization: `Bearer ${token}` } }), {
    async findApiCredential(hash) { assert.equal(hash, hashRagSecret('api', token)); return { principal, credential }; },
    async findSession() { sessionReads += 1; return null; },
  }, { publicUrl, requestId, now: new Date('2026-11-09T00:00:00.000Z') });
  assert.equal(result.kind, 'api');
  assert.deepEqual(result.credential, credential);
  assert.equal(sessionReads, 0);
});

test('expected principal binds Cookie reads and writes to the original browser account', async () => {
  const token = createRagSecret('session');
  const store = { async findSession() { return { principal, expiresAt: '2099-01-01T00:00:00.000Z' }; } };
  for (const method of ['GET', 'POST']) {
    const headers = { cookie: `${ragSessionCookieName(true)}=${token}`, origin: 'https://rag.example', 'x-rag-csrf-token': deriveRagCsrfToken(token) };
    const ok = await authenticateRagPrincipal(new Request(publicUrl, { method, headers: { ...headers, 'x-rag-expected-principal-id': principal.id } }), store, { publicUrl, requestId });
    assert.equal(ok.principal.id, principal.id);
    for (const expected of ['principal-b', 'bad id', '']) {
      await assert.rejects(authenticateRagPrincipal(new Request(publicUrl, { method, headers: { ...headers, 'x-rag-expected-principal-id': expected } }), store,
        { publicUrl, requestId }), error => error.code === 'RAG_PRINCIPAL_CHANGED' && error.status === 409);
    }
  }
});

test('expected principal binds API credentials without granting another identity', async () => {
  const token = createRagSecret('api');
  const store = { async findApiCredential() { return { principal, credential: { expiresAt: '2099-01-01T00:00:00.000Z', revokedAt: null } }; } };
  await assert.rejects(authenticateRagPrincipal(new Request(publicUrl, { headers: { authorization: `Bearer ${token}`, 'x-rag-expected-principal-id': 'principal-b' } }), store,
    { publicUrl, requestId }), error => error.code === 'RAG_PRINCIPAL_CHANGED' && error.status === 409);
  const result = await authenticateRagPrincipal(new Request(publicUrl, { headers: { authorization: `Bearer ${token}`, 'x-rag-expected-principal-id': principal.id } }), store,
    { publicUrl, requestId });
  assert.equal(result.principal.id, principal.id);
});
