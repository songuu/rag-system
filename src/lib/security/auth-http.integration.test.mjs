import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import test from 'node:test';
import pg from 'pg';
import { startTestOidcProvider } from './fixtures/oidc-test-provider.mjs';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(`${specifier}.ts`, context);
    throw error;
  }
} });

const { createRagAuthHandler, publicAuthError } = await import('./auth-http.ts');
const { applyRagAccessChange } = await import('./access-operator.ts');
const { resolvePrincipalKnowledgeContext } = await import('./knowledge-access.ts');
const { assertCapability } = await import('./request-context.ts');
const { hashRagSecret } = await import('./session.ts');
const { PostgresRagAuthStore } = await import('./postgres-auth-store.ts');
const { getPostgresClient, closePostgresPool } = await import('../postgres/client.ts');

function isolatedDatabase(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Authentication HTTP integration requires a valid isolated PostgreSQL URL.'); }
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol), 'An explicit PostgreSQL URL is required.');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'Only loopback PostgreSQL targets are allowed.');
  assert.ok(!url.search && !url.hash, 'Connection overrides are forbidden.');
  const database = decodeURIComponent(url.pathname.slice(1));
  assert.ok(/^rag_auth_test_[a-z0-9_]+$/.test(database), 'A dedicated rag_auth_test_ database is required.');
  return database;
}

test('HTTP authentication integration rejects ordinary, remote and overridden database targets before connection', () => {
  for (const value of [
    'postgresql://test:test@127.0.0.1/production',
    'postgresql://test:test@database.internal/rag_auth_test_example',
    'postgresql://test:test@127.0.0.1/rag_auth_test_example?host=database.internal',
    'postgresql://test:test@127.0.0.1/rag_auth_test_example#override',
  ]) assert.throws(() => isolatedDatabase(value));
});

const appUrl = process.env.RAG_AUTH_TEST_DATABASE_URL?.trim();
const ownerUrl = process.env.RAG_AUTH_OPERATOR_TEST_DATABASE_URL?.trim();
const enabled = Boolean(appUrl && ownerUrl && process.env.RAG_AUTH_TEST_ALLOW_MUTATIONS === '1');
const integrationOptions = {
  skip: enabled ? false : 'Set explicit application/operator URLs and RAG_AUTH_TEST_ALLOW_MUTATIONS=1 for an isolated loopback auth database.',
  timeout: 60_000,
};

function safeFailure(stage, error) {
  if (error instanceof assert.AssertionError) return error;
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'UNAVAILABLE';
  return new Error(`Authentication HTTP integration failed during ${stage} (${code}).`);
}

async function harness(t) {
  const database = isolatedDatabase(appUrl);
  assert.equal(isolatedDatabase(ownerUrl), database, 'Both roles must target the same isolated database.');
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `auth-http-a-${suffix}`;
  const corpusId = `auth-http-corpus-a-${suffix}`;
  const foreignTenantId = `auth-http-b-${suffix}`;
  const foreignCorpusId = `auth-http-corpus-b-${suffix}`;
  const subject = `http-user-${suffix}`;
  const ownerPool = new pg.Pool({ connectionString: ownerUrl, max: 3, ssl: false, connectionTimeoutMillis: 3000, statement_timeout: 10_000, query_timeout: 12_000 });
  const config = {
    databaseUrl: appUrl, defaultTenantId: tenantId, defaultCorpusId: corpusId,
    persistenceBackend: 'postgres', vectorBackend: 'milvus', sslMode: 'disable',
    maxConnections: 5, idleTimeoutMs: 1000, connectionTimeoutMs: 3000,
  };
  const app = getPostgresClient(config);
  assert.ok(app, 'The explicit application role must produce a PostgreSQL client.');
  const owner = {
    query: (sql, values) => ownerPool.query(sql, values),
    async withTransaction(_operation, work) {
      const connection = await ownerPool.connect();
      try {
        await connection.query('begin');
        const result = await work({ query: (sql, values) => connection.query(sql, values) });
        await connection.query('commit');
        return result;
      } catch (error) { await connection.query('rollback'); throw error; }
      finally { connection.release(); }
    },
  };
  const principalIds = [];
  const loginHashes = [];
  let verified = false;
  let server;
  let idp;
  let appRole;
  let ownerRole;
  t.after(async () => {
    try {
      if (server?.listening) {
        const closed = once(server, 'close');
        server.close(); server.closeAllConnections();
        await closed;
      }
      if (idp) await idp.close();
      if (verified) {
        const actual = (await owner.query('select current_database() as name')).rows[0].name;
        assert.equal(actual, database, 'Recheck the actual isolated database before cleanup.');
        assert.ok([tenantId, foreignTenantId].every(value => /^auth-http-[ab]-[a-f0-9]{32}$/.test(value)), 'Cleanup targets must belong to this fixture.');
        if (loginHashes.length) await owner.query('delete from public.rag_auth_login_transactions where token_hash=any($1::text[])', [loginHashes]);
        if (principalIds.length) {
          await owner.query('delete from public.rag_auth_audit_events where principal_id=any($1::text[])', [principalIds]);
          await owner.query('delete from public.rag_auth_principals where id=any($1::text[])', [principalIds]);
        }
        await owner.query('delete from public.tenants where id=any($1::text[])', [[tenantId, foreignTenantId]]);
        const remaining = (await owner.query(`select current_database() as name,
          (select count(*) from public.tenants where id=any($1::text[]))
          + (select count(*) from public.rag_auth_principals where id=any($2::text[]))
          + (select count(*) from public.rag_auth_login_transactions where token_hash=any($3::text[])) as count`,
        [[tenantId, foreignTenantId], principalIds, loginHashes])).rows[0];
        assert.equal(remaining.name, database);
        assert.equal(Number(remaining.count), 0, 'This fixture must leave no owned scope, identity or login transaction behind.');
      }
    } catch (error) { throw safeFailure('fixture cleanup', error); }
    finally { await closePostgresPool(); await ownerPool.end(); }
  });

  // These SELECTs precede every fixture mutation and any operator provisioning.
  for (const [client, kind] of [[app, 'application'], [owner, 'operator']]) {
    const row = (await client.query(`select current_database() as name, current_user as role,
      exists(select 1 from public.rag_schema_migrations where version='0027') as auth_migration_applied,
      to_regclass('public.rag_auth_principals') as auth_relation`)).rows[0];
    assert.equal(row.name, database, 'The connected database must equal the verified isolated target.');
    assert.equal(row.auth_migration_applied, true, 'Apply the authentication migration to the isolated database first.');
    assert.ok(row.auth_relation, 'Authentication schema must exist before fixture writes.');
    if (kind === 'application') appRole = row.role; else ownerRole = row.role;
  }
  assert.notEqual(appRole, ownerRole, 'Application and operator must use different database identities.');
  verified = true;

  const io = { query: 0, ingest: 0 };
  const serverErrors = [];
  let handler;
  let publicUrl;
  const env = { NODE_ENV: 'test', RAG_ACCESS_MODE: 'oidc', RAG_DEFAULT_TENANT_ID: tenantId, RAG_DEFAULT_CORPUS_ID: corpusId, RAG_SESSION_TTL_SECONDS: '600' };
  const store = new PostgresRagAuthStore(config, app);
  server = createServer(async (incoming, outgoing) => {
    try {
      const url = new URL(incoming.url, publicUrl);
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const request = new Request(url, {
        method: incoming.method, headers,
        ...(!['GET', 'HEAD'].includes(incoming.method) ? { body: Buffer.concat(chunks) } : {}),
      });
      let response;
      if (url.pathname.startsWith('/rag-system/api/auth/')) {
        const operation = url.pathname.slice('/rag-system/api/auth/'.length);
        const credentialMatch = /^credentials\/([a-f0-9-]+)$/i.exec(operation);
        response = credentialMatch
          ? await handler('credential', request, credentialMatch[1])
          : await handler(operation, request);
      } else if (['/rag-system/api/query', '/rag-system/api/ingest'].includes(url.pathname)) {
        try {
          const context = await resolvePrincipalKnowledgeContext(request, store, { env, publicUrl, requestId: randomUUID() });
          const capability = url.pathname.endsWith('/ingest') ? 'ingest' : 'query';
          assertCapability(context, capability);
          io[capability] += 1;
          response = Response.json({ actorId: context.actorId, tenantId: context.tenantId, corpusId: context.corpusId, role: context.role }, { headers: { 'cache-control': 'private, no-store' } });
        } catch (error) { response = publicAuthError(error, randomUUID()); }
      } else response = new Response('Local authentication integration fixture', { status: 200 });
      outgoing.statusCode = response.status;
      for (const [name, value] of response.headers) if (name !== 'set-cookie') outgoing.setHeader(name, value);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) outgoing.setHeader('set-cookie', cookies);
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      serverErrors.push(typeof error?.code === 'string' ? error.code : 'HTTP_ADAPTER_FAILURE');
      outgoing.statusCode = 503;
      outgoing.end('Local HTTP adapter is unavailable.');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  publicUrl = `http://127.0.0.1:${server.address().port}/rag-system/`;
  idp = await startTestOidcProvider(undefined, { publicUrl, claims: { sub: subject } });
  handler = createRagAuthHandler({ store, provider: idp.provider, publicUrl, callbackUrl: idp.settings.callbackUrl, env });

  const access = async (action, overrides = {}) => applyRagAccessChange(owner, {
    action, issuer: idp.issuer, subject, reason: 'isolated HTTP authentication acceptance',
    ...(['grant', 'revoke'].includes(action) ? { tenantId, corpusId } : {}),
    ...(action === 'grant' ? { workspaceRole: 'member', knowledgeRole: 'member' } : {}),
    ...overrides,
  });
  principalIds.push((await access('grant')).principalId);
  principalIds.push((await access('grant', { subject: subject + '-foreign', tenantId: foreignTenantId, corpusId: foreignCorpusId })).principalId);

  const rawSecrets = [idp.clientSecret, appUrl, ownerUrl, ...[appUrl, ownerUrl].flatMap(value => {
    const password = new URL(value).password;
    return [password, decodeURIComponent(password)];
  })].filter(Boolean);
  const browser = () => {
    const cookies = new Map();
    return {
      cookies,
      async request(pathOrUrl, options = {}) {
        const url = new URL(pathOrUrl, publicUrl);
        const headers = new Headers(options.headers);
        const sameApplication = url.origin === new URL(publicUrl).origin;
        if (sameApplication && cookies.size) headers.set('cookie', [...cookies].map(([name, value]) => name + '=' + value).join('; '));
        if (!sameApplication) assert.equal(headers.has('cookie'), false, 'Application cookies must never be forwarded to the IdP.');
        const response = await fetch(url, { ...options, headers, redirect: 'manual' });
        if (sameApplication) {
          for (const value of response.headers.getSetCookie()) {
            const pair = value.split(';', 1)[0];
            const delimiter = pair.indexOf('=');
            const name = pair.slice(0, delimiter);
            const token = pair.slice(delimiter + 1);
            if (/max-age=0(?:;|$)/i.test(value)) cookies.delete(name);
            else {
              cookies.set(name, token);
              rawSecrets.push(token);
              if (name === 'rag-login') loginHashes.push(hashRagSecret('login', token));
            }
          }
        }
        return response;
      },
    };
  };
  const path = operation => new URL(`api/auth/${operation}`, publicUrl).href;
  const protectedPath = operation => new URL(`api/${operation}`, publicUrl).href;
  const api = (token, operation = 'query', options = {}) => fetch(protectedPath(operation), {
    ...options, redirect: 'manual', headers: { authorization: 'Bearer ' + token, ...options.headers },
  });
  async function login(client) {
    const started = await client.request(path('login'));
    assert.equal(started.status, 302, 'The app must redirect to its configured IdP.');
    assertCookiePolicy(started.headers.getSetCookie(), 'rag-login');
    const authorized = await client.request(started.headers.get('location'));
    assert.equal(authorized.status, 302, 'The real IdP must issue a code redirect.');
    const callback = authorized.headers.get('location');
    const completed = await client.request(callback);
    assert.equal(completed.status, 302, 'The real callback must verify and create a session.');
    assert.ok(completed.headers.get('location') === publicUrl, 'Post-login redirect must be fixed configuration.');
    assertCookiePolicy(completed.headers.getSetCookie(), 'rag-session');
    const status = await client.request(path('session'));
    assert.equal(status.status, 200);
    const body = await status.json();
    assert.equal(body.authenticated, true);
    assert.ok(typeof body.csrfToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(body.csrfToken), 'A separate session-bound CSRF value is required.');
    assert.ok(!JSON.stringify(body).includes(client.cookies.get('rag-session')), 'Session JSON must not reveal its opaque cookie credential.');
    return { callback, csrf: body.csrfToken, status, body };
  }
  async function mint(client, csrf) {
    const response = await client.request(path('credentials'), {
      method: 'POST', headers: { origin: new URL(publicUrl).origin, 'x-rag-csrf-token': csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId, corpusId, role: 'viewer', expiresInSeconds: 600 }),
    });
    assert.equal(response.status, 201, 'A verified session may issue an attenuated API credential.');
    const body = await response.json();
    assert.ok(typeof body.token === 'string' && /^rga_[A-Za-z0-9_-]{43}$/.test(body.token), 'API tokens must be opaque server credentials.');
    rawSecrets.push(body.token);
    assert.equal('tokenHash' in body.credential || 'token_hash' in body.credential, false);
    return body;
  }
  return { app, owner, store, tenantId, corpusId, foreignTenantId, foreignCorpusId, subject, publicUrl, idp,
    appRole, ownerRole, principalId: principalIds[0], browser, path, protectedPath, api, login, mint, access, io, rawSecrets, serverErrors };
}

function assertCookiePolicy(cookies, name) {
  const value = cookies.find(cookie => cookie.startsWith(name + '=') && !/max-age=0(?:;|$)/i.test(cookie));
  assert.ok(value, 'The expected authentication cookie must be set.');
  assert.ok(/;\s*HttpOnly(?:;|$)/i.test(value), 'Authentication cookies must be HttpOnly.');
  assert.ok(/;\s*SameSite=Lax(?:;|$)/i.test(value), 'Code-flow cookies require the explicit Lax policy.');
  assert.equal(/;\s*Secure(?:;|$)/i.test(value), false, 'Only this explicit loopback HTTP fixture omits Secure.');
  assert.ok(/;\s*Path=\/(?:;|$)/i.test(value), 'Authentication cookie scope must be fixed.');
}

test('real HTTP OIDC login, server session, CSRF and attenuated API keys authorize before business IO', integrationOptions, async t => {
  let stage = 'isolated setup';
  try {
    const h = await harness(t);
    const client = h.browser();
    stage = 'wrong-state response';
    const begin = await client.request(h.path('login'));
    assert.equal(begin.status, 302);
    const authorize = await client.request(begin.headers.get('location'));
    assert.equal(authorize.status, 302);
    const wrongState = new URL(authorize.headers.get('location'));
    wrongState.searchParams.set('state', 'w'.repeat(43));
    assert.equal((await client.request(wrongState)).status, 401);
    assert.equal(h.idp.counts.token, 0, 'Wrong state must be rejected before provider token IO.');

    stage = 'complete OIDC redirects';
    const signedIn = await h.login(client);
    const exchanges = h.idp.counts.token;
    assert.equal((await client.request(signedIn.callback)).status, 401);
    assert.equal(h.idp.counts.token, exchanges, 'Replayed callback must not reach token exchange.');
    assert.ok(signedIn.status.headers.get('cache-control')?.includes('no-store'));
    assert.ok(signedIn.status.headers.get('vary')?.includes('Cookie'));
    assert.equal(signedIn.body.principal.id, h.principalId);
    const rawSession = client.cookies.get('rag-session');
    const sessionRows = (await h.owner.query('select token_hash from public.rag_auth_sessions where principal_id=$1', [h.principalId])).rows;
    assert.equal(sessionRows.length, 1);
    assert.ok(sessionRows[0].token_hash === hashRagSecret('session', rawSession), 'The database must contain only the domain-separated session hash.');
    assert.ok(sessionRows[0].token_hash !== rawSession, 'Raw session secrets must never be persisted.');

    stage = 'cookie CSRF admission';
    assert.equal((await client.request(h.protectedPath('query'))).status, 200);
    assert.equal(h.io.query, 1);
    for (const headers of [{}, { origin: new URL(h.publicUrl).origin }, { origin: 'https://attacker.invalid', 'x-rag-csrf-token': signedIn.csrf }]) {
      assert.equal((await client.request(h.protectedPath('ingest'), { method: 'POST', headers })).status, 403);
      assert.equal(h.io.ingest, 0, 'Rejected browser writes must not enter business IO.');
    }
    assert.equal((await client.request(h.protectedPath('ingest'), { method: 'POST', headers: { origin: new URL(h.publicUrl).origin, 'x-rag-csrf-token': signedIn.csrf } })).status, 200);
    assert.equal(h.io.ingest, 1);

    stage = 'API credential attenuation';
    const credential = await h.mint(client, signedIn.csrf);
    const listed = await client.request(h.path('credentials'));
    assert.equal(listed.status, 200);
    const listing = await listed.json();
    assert.ok(listing.credentials.some(value => value.id === credential.credential.id));
    assert.ok(listing.credentials.every(value => !('token' in value) && !('tokenHash' in value) && !('token_hash' in value)));
    assert.equal(JSON.stringify(listing).includes(credential.token), false, 'API secrets are returned only at issuance.');
    const query = await h.api(credential.token);
    assert.equal(query.status, 200);
    assert.equal((await query.json()).role, 'viewer');
    const queryCount = h.io.query;
    assert.equal((await h.api(credential.token, 'ingest', { method: 'POST' })).status, 403);
    assert.equal(h.io.ingest, 1, 'A viewer key must not enter ingest IO.');
    for (const headers of [
      { 'x-rag-workspace-id': h.foreignTenantId, 'x-rag-corpus-id': h.foreignCorpusId },
      { 'x-rag-corpus-id': h.foreignCorpusId },
    ]) {
      assert.equal((await h.api(credential.token, 'query', { headers })).status, 404);
      assert.equal((await client.request(h.protectedPath('query'), { headers })).status, 404, 'Browser scope selection also requires a current server-side ACL.');
    }
    assert.equal(h.io.query, queryCount, 'Cross-scope keys must be denied before business IO.');
    assert.equal((await client.request(h.protectedPath('query'), { headers: { authorization: 'Bearer invalid' } })).status, 401, 'Invalid Bearer must never fall back to the browser cookie.');
    const revoked = await client.request(h.path('credentials/' + credential.credential.id), { method: 'DELETE', headers: { origin: new URL(h.publicUrl).origin, 'x-rag-csrf-token': signedIn.csrf } });
    assert.equal(revoked.status, 200);
    assert.equal((await h.api(credential.token)).status, 401);

    stage = 'restricted operator and audit';
    await assert.rejects(applyRagAccessChange(h.app, { action: 'grant', issuer: h.idp.issuer, subject: h.subject,
      tenantId: h.tenantId, corpusId: h.corpusId, workspaceRole: 'owner', knowledgeRole: 'owner', systemAdministrator: true,
      reason: 'isolated forbidden application escalation' }), error => error?.code === '42501');
    const privileged = (await h.owner.query('select system_administrator from public.rag_auth_principals where id=$1', [h.principalId])).rows[0];
    assert.equal(privileged.system_administrator, false);
    const audit = (await h.owner.query('select action, actor_database_role, details from public.rag_auth_audit_events where principal_id=$1', [h.principalId])).rows;
    assert.ok(audit.some(row => row.action === 'operator-grant' && row.actor_database_role === h.ownerRole));
    for (const action of ['session-created', 'api-credential-created', 'api-credential-revoked']) {
      assert.ok(audit.some(row => row.action === action && row.actor_database_role === h.appRole), 'Application auth changes must be audited under their real DB actor.');
    }
    assert.ok(h.rawSecrets.every(secret => !JSON.stringify(audit).includes(secret)), 'Audit records must not contain authentication secrets.');
    assert.equal(h.serverErrors.length, 0);
  } catch (error) { throw safeFailure(stage, error); }
});

test('real HTTP permission revocation, account suspension and logout cannot revive old sessions or API keys', integrationOptions, async t => {
  let stage = 'isolated setup';
  try {
    const h = await harness(t);
    const client = h.browser();
    const signedIn = await h.login(client);
    const credential = await h.mint(client, signedIn.csrf);
    stage = 'knowledge access revocation';
    await h.access('revoke');
    const queryCount = h.io.query;
    assert.equal((await client.request(h.protectedPath('query'))).status, 404);
    assert.equal((await h.api(credential.token)).status, 401);
    assert.equal(h.io.query, queryCount);
    await h.access('grant');
    assert.equal((await client.request(h.protectedPath('query'))).status, 200);
    assert.equal((await h.api(credential.token)).status, 401, 'Re-grant must not resurrect credentials removed by the revoked ACL.');

    stage = 'account suspension';
    const activeKey = await h.mint(client, signedIn.csrf);
    const copiedSessionCookie = 'rag-session=' + client.cookies.get('rag-session');
    await h.access('disable');
    assert.equal((await client.request(h.protectedPath('query'))).status, 401);
    assert.equal((await h.api(activeKey.token)).status, 401);
    await h.access('enable');
    assert.equal((await fetch(h.protectedPath('query'), { headers: { cookie: copiedSessionCookie } })).status, 401, 'Re-enabling must not revive a copied pre-suspension session.');
    assert.equal((await h.api(activeKey.token)).status, 401, 'Re-enabling must not revive pre-suspension API credentials.');

    stage = 'fresh login and immediate logout';
    const fresh = await h.login(client);
    const freshCookie = 'rag-session=' + client.cookies.get('rag-session');
    assert.equal((await client.request(h.path('logout'))).status, 405, 'Logout must reject GET.');
    assert.equal((await client.request(h.protectedPath('query'))).status, 200);
    assert.equal((await client.request(h.path('logout'), { method: 'POST' })).status, 403, 'Logout requires the session CSRF check.');
    const logout = await client.request(h.path('logout'), { method: 'POST', headers: { origin: new URL(h.publicUrl).origin, 'x-rag-csrf-token': fresh.csrf } });
    assert.equal(logout.status, 200);
    assert.equal(client.cookies.has('rag-session'), false);
    assert.equal((await fetch(h.protectedPath('query'), { headers: { cookie: freshCookie } })).status, 401);
    const status = await client.request(h.path('session'));
    assert.equal(status.status, 200);
    assert.equal((await status.json()).authenticated, false);
    assert.equal(h.serverErrors.length, 0);
  } catch (error) { throw safeFailure(stage, error); }
});
