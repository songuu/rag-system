import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createOidcProvider, readOidcSettings } from '../oidc-client.ts';

export const TEST_OIDC_CLIENT_ID = 'rag-local-client';
export const TEST_OIDC_CLIENT_SECRET = 'local-only-client-secret-do-not-expose';
const clientId = TEST_OIDC_CLIENT_ID;
const clientSecret = TEST_OIDC_CLIENT_SECRET;
const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 });

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

export async function startTestOidcProvider(t, options = {}) {
  const codes = new Map();
  const fixtureErrors = [];
  const counts = { discovery: 0, authorize: 0, token: 0, jwks: 0, acceptedTokens: 0 };
  let issuer;
  let callbackUrl;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, issuer);
      if (url.pathname === '/.well-known/openid-configuration') {
        counts.discovery += 1;
        if (options.failFirstDiscovery && counts.discovery === 1) return json(response, 503, { error: 'temporarily_unavailable' });
        return json(response, 200, {
          issuer: options.discoveryTrailingSlash ? issuer + '/' : (options.discoveryIssuer ?? issuer),
          authorization_endpoint: options.authorizationEndpoint ?? issuer + '/authorize',
          token_endpoint: options.tokenEndpoint ?? issuer + '/token',
          jwks_uri: options.jwksEndpoint ?? issuer + '/jwks',
          response_types_supported: ['code'], subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          token_endpoint_auth_methods_supported: [options.clientAuth ?? 'client_secret_post'],
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (url.pathname === '/authorize') {
        counts.authorize += 1;
        assert.equal(url.searchParams.get('client_id'), clientId);
        assert.equal(url.searchParams.get('response_type'), 'code');
        assert.equal(url.searchParams.get('scope'), 'openid');
        assert.equal(url.searchParams.get('redirect_uri'), callbackUrl);
        assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
        assert.ok(url.searchParams.get('nonce'));
        const code = randomUUID();
        codes.set(code, {
          nonce: url.searchParams.get('nonce'),
          challenge: url.searchParams.get('code_challenge'),
          redirectUri: url.searchParams.get('redirect_uri'),
        });
        const callback = new URL(callbackUrl);
        callback.searchParams.set('code', code);
        callback.searchParams.set('state', url.searchParams.get('state'));
        callback.searchParams.set('iss', issuer);
        response.writeHead(302, { location: callback.href });
        return response.end();
      }
      if (url.pathname === '/token') {
        counts.token += 1;
        let text = '';
        for await (const chunk of request) text += chunk.toString();
        const body = new URLSearchParams(text);
        if (options.clientAuth === 'client_secret_basic') {
          assert.ok(request.headers.authorization?.startsWith('Basic '));
          const credentials = Buffer.from(request.headers.authorization.slice(6), 'base64').toString('utf8').split(':');
          assert.equal(credentials.length, 2);
          const decode = value => decodeURIComponent(value.replace(/\+/g, ' '));
          assert.equal(decode(credentials[0]), clientId);
          assert.equal(decode(credentials[1]), clientSecret);
        } else {
          assert.equal(body.get('client_id'), clientId);
          assert.equal(body.get('client_secret'), clientSecret);
        }
        assert.equal(body.get('grant_type'), 'authorization_code');
        const stored = codes.get(body.get('code'));
        if (!stored) return json(response, 400, { error: 'invalid_grant' });
        codes.delete(body.get('code'));
        const challenge = createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url');
        if (challenge !== stored.challenge || body.get('redirect_uri') !== stored.redirectUri) {
          return json(response, 400, { error: 'invalid_grant' });
        }
        counts.acceptedTokens += 1;
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: issuer, sub: 'external-subject-001', aud: clientId,
          iat: now, exp: now + 300, nonce: stored.nonce, name: 'Local Test User',
          ...options.claims,
        };
        const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'local-test-key', typ: 'JWT' })).toString('base64url');
        const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
        const data = header + '.' + payload;
        const signature = sign('RSA-SHA256', Buffer.from(data), options.invalidSignature ? wrongKey.privateKey : key.privateKey).toString('base64url');
        return json(response, 200, {
          access_token: 'local-access-token-not-an-app-session', token_type: 'Bearer', expires_in: 300,
          ...(options.missingIdToken ? {} : { id_token: data + '.' + signature }),
        });
      }
      if (url.pathname === '/jwks') {
        counts.jwks += 1;
        return json(response, 200, { keys: [{ ...key.publicKey.export({ format: 'jwk' }), kid: 'local-test-key', use: 'sig', alg: 'RS256' }] });
      }
      return json(response, 404, { error: 'not_found' });
    } catch (error) {
      fixtureErrors.push(error.message);
      json(response, 500, { error: 'fixture_assertion_failed', description: error.message });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let closePromise;
  const close = () => closePromise ??= (async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    assert.deepEqual(fixtureErrors, [], 'test IdP assertions must not masquerade as authentication failures');
  })();
  t?.after(close);
  issuer = 'http://127.0.0.1:' + server.address().port;
  let settings;
  try {
    settings = readOidcSettings({
      NODE_ENV: 'test', RAG_OIDC_ALLOW_HTTP_LOOPBACK: 'true',
      RAG_OIDC_ISSUER: issuer, RAG_OIDC_CLIENT_ID: clientId, RAG_OIDC_CLIENT_SECRET: clientSecret,
      RAG_AUTH_PUBLIC_URL: options.publicUrl ?? issuer + '/rag-system/',
    });
  } catch (error) {
    await close();
    throw error;
  }
  callbackUrl = settings.callbackUrl;
  return {
    issuer, clientId, clientSecret, settings, counts, close,
    provider: createOidcProvider(settings),
    async authorize(provider, values) {
      const authorizationUrl = await provider.begin(values);
      assert.equal(new URL(authorizationUrl).searchParams.has('client_secret'), false);
      const response = await fetch(authorizationUrl, { redirect: 'manual' });
      assert.equal(response.status, 302, await response.text());
      return response.headers.get('location');
    },
  };
}
