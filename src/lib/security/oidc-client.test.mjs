import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { startTestOidcProvider as identityProvider, TEST_OIDC_CLIENT_ID as clientId, TEST_OIDC_CLIENT_SECRET as clientSecret } from './fixtures/oidc-test-provider.mjs';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) {
        return nextResolve(specifier + '.ts', context);
      }
      throw error;
    }
  },
});

const { OidcClientError, readOidcSettings } = await import('./oidc-client.ts');

function flow() {
  return {
    state: randomBytes(32).toString('base64url'),
    nonce: randomBytes(32).toString('base64url'),
    pkceVerifier: randomBytes(32).toString('base64url'),
  };
}

function productionEnv(overrides = {}) {
  return {
    NODE_ENV: 'production',
    RAG_OIDC_ISSUER: 'https://id.example.test/realms/rag',
    RAG_OIDC_CLIENT_ID: clientId,
    RAG_OIDC_CLIENT_SECRET: clientSecret,
    RAG_AUTH_PUBLIC_URL: 'https://rag.example.test/rag-system/',
    ...overrides,
  };
}

test('OIDC configuration derives a fixed base-path callback without exposing credentials', () => {
  const settings = readOidcSettings(productionEnv());
  assert.equal(settings.publicUrl, 'https://rag.example.test/rag-system/');
  assert.equal(settings.callbackUrl, 'https://rag.example.test/rag-system/api/auth/callback');
  assert.equal(settings.allowHttpLoopback, false);
  assert.equal(settings.issuer, 'https://id.example.test/realms/rag');
  assert.equal(Object.isFrozen(settings), true);
});

for (const [name, override] of [
  ['missing issuer', { RAG_OIDC_ISSUER: '' }],
  ['missing client ID', { RAG_OIDC_CLIENT_ID: '' }],
  ['missing secret', { RAG_OIDC_CLIENT_SECRET: '' }],
  ['missing app URL', { RAG_AUTH_PUBLIC_URL: '' }],
  ['production HTTP', { RAG_OIDC_ISSUER: 'http://127.0.0.1:9999' }],
  ['production HTTP opt in', { RAG_OIDC_ALLOW_HTTP_LOOPBACK: 'true', RAG_OIDC_ISSUER: 'http://127.0.0.1:9999', RAG_AUTH_PUBLIC_URL: 'http://localhost:3000' }],
  ['issuer credentials', { RAG_OIDC_ISSUER: 'https://user:secret@id.example.test' }],
  ['issuer query', { RAG_OIDC_ISSUER: 'https://id.example.test?provider=wrong' }],
  ['discovery URL instead of issuer', { RAG_OIDC_ISSUER: 'https://id.example.test/.well-known/openid-configuration' }],
  ['app fragment', { RAG_AUTH_PUBLIC_URL: 'https://rag.example.test/#other' }],
  ['app query', { RAG_AUTH_PUBLIC_URL: 'https://rag.example.test/?returnTo=evil' }],
  ['app encoded slash', { RAG_AUTH_PUBLIC_URL: 'https://rag.example.test/rag%2fsystem' }],
  ['app dot path', { RAG_AUTH_PUBLIC_URL: 'https://rag.example.test/rag/../admin' }],
  ['lookalike loopback', { NODE_ENV: 'test', RAG_OIDC_ALLOW_HTTP_LOOPBACK: 'true', RAG_OIDC_ISSUER: 'http://localhost.evil.test', RAG_AUTH_PUBLIC_URL: 'http://localhost:3000' }],
  ['abbreviated loopback', { NODE_ENV: 'test', RAG_OIDC_ALLOW_HTTP_LOOPBACK: 'true', RAG_OIDC_ISSUER: 'http://127.1:9999', RAG_AUTH_PUBLIC_URL: 'http://localhost:3000' }],
]) {
  test(`OIDC rejects ${name}`, () => {
    assert.throws(() => readOidcSettings(productionEnv(override)), error => {
      assert.equal(error instanceof OidcClientError, true);
      assert.equal(error.code, 'OIDC_CONFIG_INVALID');
      assert.equal(error.message.includes(clientSecret), false);
      return true;
    });
  });
}

for (const method of ['client_secret_post', 'client_secret_basic']) {
  test(`real OIDC code exchange validates JWS and PKCE with ${method}`, async t => {
    const fixture = await identityProvider(t, { clientAuth: method });
    const values = flow();
    const callback = await fixture.authorize(fixture.provider, values);
    const identity = await fixture.provider.complete(callback, values);
    assert.deepEqual(identity, { issuer: fixture.issuer, subject: 'external-subject-001', displayName: 'Local Test User' });
    assert.equal(fixture.counts.discovery, 1);
    assert.equal(fixture.counts.token, 1);
    assert.equal(fixture.counts.jwks, 1, 'JWS signature verification must load issuer keys');
    await fixture.provider.begin(flow());
    assert.equal(fixture.counts.discovery, 1, 'successful discovery is instance-cached');
    assert.equal(JSON.stringify(identity).includes('token'), false);
    await assert.rejects(fixture.provider.complete(callback, values), error => error.code === 'OIDC_AUTHENTICATION_FAILED');
    assert.equal(fixture.counts.acceptedTokens, 1, 'authorization codes are single-use');
  });
}

test('wrong state and callback target are rejected before token or discovery IO', async t => {
  const fixture = await identityProvider(t);
  const values = flow();
  const callback = new URL(fixture.settings.callbackUrl);
  callback.searchParams.set('code', 'unused-code');
  callback.searchParams.set('state', 'wrong-state');
  await assert.rejects(fixture.provider.complete(callback.href, values), error => error.code === 'OIDC_FLOW_INVALID');
  callback.searchParams.set('state', values.state);
  callback.hostname = 'localhost.evil.test';
  await assert.rejects(fixture.provider.complete(callback.href, values), error => error.code === 'OIDC_FLOW_INVALID');
  assert.equal(fixture.counts.discovery, 0);
  assert.equal(fixture.counts.token, 0);
});

test('invalid transaction values never start discovery', async t => {
  const fixture = await identityProvider(t);
  for (const field of ['state', 'nonce', 'pkceVerifier']) {
    await assert.rejects(fixture.provider.begin({ ...flow(), [field]: '' }), error => error.code === 'OIDC_FLOW_INVALID');
  }
  assert.equal(fixture.counts.discovery, 0);
});

for (const [name, options] of [
  ['wrong nonce', { claims: { nonce: 'attacker-nonce' } }],
  ['wrong issuer', { claims: { iss: 'https://attacker.example.test' } }],
  ['wrong audience', { claims: { aud: 'another-client' } }],
  ['expired ID token', { claims: { exp: 1 } }],
  ['invalid signature', { invalidSignature: true }],
  ['missing ID token', { missingIdToken: true }],
  ['empty subject', { claims: { sub: '' } }],
]) {
  test(`real SDK rejects ${name}`, async t => {
    const fixture = await identityProvider(t, options);
    const values = flow();
    const callback = await fixture.authorize(fixture.provider, values);
    await assert.rejects(fixture.provider.complete(callback, values), error => {
      assert.equal(error.code, 'OIDC_AUTHENTICATION_FAILED');
      assert.equal(error.message.includes(clientSecret), false);
      assert.equal(error.message.includes('local-access-token'), false);
      return true;
    });
  });
}

test('real token endpoint rejects the wrong PKCE verifier', async t => {
  const fixture = await identityProvider(t);
  const values = flow();
  const callback = await fixture.authorize(fixture.provider, values);
  await assert.rejects(fixture.provider.complete(callback, { ...values, pkceVerifier: flow().pkceVerifier }), error => error.code === 'OIDC_AUTHENTICATION_FAILED');
  assert.equal(fixture.counts.acceptedTokens, 0);
});

test('discovery failure is retryable and is not cached forever', async t => {
  const fixture = await identityProvider(t, { failFirstDiscovery: true });
  await assert.rejects(fixture.provider.begin(flow()), error => error.code === 'OIDC_PROVIDER_UNAVAILABLE');
  await fixture.provider.begin(flow());
  assert.equal(fixture.counts.discovery, 2);
});

for (const property of ['authorizationEndpoint', 'tokenEndpoint', 'jwksEndpoint']) {
  test(`loopback HTTP allowance cannot escape through ${property}`, async t => {
    const fixture = await identityProvider(t, { [property]: 'http://localhost.evil.test/endpoint' });
    await assert.rejects(fixture.provider.begin(flow()), error => error.code === 'OIDC_PROVIDER_UNAVAILABLE');
    assert.equal(fixture.counts.token, 0);
  });
}

test('discovery issuer mismatch is rejected by the actual SDK', async t => {
  const fixture = await identityProvider(t, { discoveryIssuer: 'http://localhost:1' });
  await assert.rejects(fixture.provider.begin(flow()), error => error.code === 'OIDC_PROVIDER_UNAVAILABLE');
  assert.equal(fixture.counts.token, 0);
});

test('configured issuer preserves its exact OIDC identity despite URL normalization', async t => {
  const fixture = await identityProvider(t, { discoveryTrailingSlash: true });
  await assert.rejects(fixture.provider.begin(flow()), error => error.code === 'OIDC_PROVIDER_UNAVAILABLE');
  assert.equal(fixture.counts.token, 0);
});

test('unusable client authentication metadata fails before redirecting the browser', async t => {
  const fixture = await identityProvider(t, { clientAuth: 'private_key_jwt' });
  await assert.rejects(fixture.provider.begin(flow()), error => error.code === 'OIDC_PROVIDER_UNAVAILABLE');
});

test('callback issuer substitution is rejected before token exchange', async t => {
  const fixture = await identityProvider(t);
  const values = flow();
  const callback = new URL(await fixture.authorize(fixture.provider, values));
  callback.searchParams.set('iss', 'https://attacker.example.test');
  await assert.rejects(fixture.provider.complete(callback.href, values), error => error.code === 'OIDC_AUTHENTICATION_FAILED');
  assert.equal(fixture.counts.token, 0);
});
