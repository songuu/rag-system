import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import test from 'node:test';
import pg from 'pg';
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { createKnowledgeConfigHandler } = await import('./config-http.ts');
const { resolveKnowledgeConfig } = await import('./config-resolver.ts');
const { createPublicationPreviewHandler } = await import('../documents/publication-preview-http.ts');
const { createLegacyKnowledgeConfig } = await import('./legacy-config.ts');
const { PostgresKnowledgeConfigStore } = await import('./postgres-config-store.ts');
const { PostgresRagAuthStore } = await import('../security/postgres-auth-store.ts');
const { resolvePrincipalKnowledgeContext } = await import('../security/knowledge-access.ts');
const { assertCapability } = await import('../security/request-context.ts');
const { createRagSecret, hashRagSecret, deriveRagCsrfToken } = await import('../security/session.ts');
const { getPostgresRuntimeConfig } = await import('../postgres/env.ts');
const { getPostgresClient, closePostgresPool } = await import('../postgres/client.ts');

function target(value) {
  const url = new URL(value);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
  assert.ok(!url.search && !url.hash);
  assert.match(url.pathname, /^\/rag_knowledge_test_[a-z0-9_]+$/);
  return url;
}
test('knowledge HTTP integration rejects ordinary, remote and overridden databases before connection', () => {
  for (const value of ['postgresql://a:b@db.internal/rag_knowledge_test_x', 'postgresql://a:b@localhost/production',
    'postgresql://a:b@localhost/rag_knowledge_test_x?host=remote', 'postgresql://a:b@localhost/rag_knowledge_test_x#override']) assert.throws(() => target(value));
});
const appUrl = process.env.RAG_KNOWLEDGE_HTTP_TEST_DATABASE_URL;
const ownerUrl = process.env.RAG_KNOWLEDGE_HTTP_OPERATOR_TEST_DATABASE_URL;
test('real HTTP sessions, knowledge ACL, draft CAS and activation share the PostgreSQL authority', {
  skip: !(appUrl && ownerUrl && process.env.RAG_KNOWLEDGE_TEST_ALLOW_MUTATIONS === '1') && 'Requires explicit isolated knowledge application/operator URLs and mutation flag.',
  timeout: 60_000,
}, async t => {
  const appTarget = target(appUrl), ownerTarget = target(ownerUrl);
  assert.equal(appTarget.pathname, ownerTarget.pathname); assert.equal(appTarget.port, ownerTarget.port);
  assert.equal(appTarget.hostname, ownerTarget.hostname);
  const database = ownerTarget.pathname.slice(1);
  const owner = new pg.Client({ connectionString: ownerUrl, ssl: false, connectionTimeoutMillis: 3000, statement_timeout: 10_000 });
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = 'knowledge-http-t-' + suffix, corpusId = 'knowledge-http-c-' + suffix;
  const principals = [randomUUID(), randomUUID()];
  const env = { POSTGRES_URL: appUrl, POSTGRES_SSL_MODE: 'disable', RAG_PERSISTENCE_BACKEND: 'postgres',
    RAG_DEFAULT_TENANT_ID: tenantId, RAG_DEFAULT_CORPUS_ID: corpusId, RAG_UNIFIED_PUBLICATION_MODE: 'active' };
  const config = getPostgresRuntimeConfig(env), app = getPostgresClient(config);
  assert.ok(app);
  const authStore = new PostgresRagAuthStore(config), store = new PostgresKnowledgeConfigStore(app);
  let verified = false, server;
  t.after(async () => {
    if (server?.listening) { const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed; }
    try {
      if (verified) {
        assert.equal((await owner.query('select current_database() as name')).rows[0].name, database);
        await owner.query('delete from public.tenants where id=$1', [tenantId]);
        await owner.query('delete from public.rag_auth_audit_events where principal_id=any($1::text[])', [principals]);
        await owner.query('delete from public.rag_auth_principals where id=any($1::text[])', [principals]);
        const remaining = await owner.query(`select (select count(*) from public.knowledge_base_config_heads where tenant_id=$1)
          +(select count(*) from public.rag_auth_principals where id=any($2::text[])) as n`, [tenantId, principals]);
        assert.equal(Number(remaining.rows[0].n), 0);
      }
    } finally { await closePostgresPool(); await owner.end(); }
  });
  try {
    await owner.connect();
    for (const client of [owner, app]) assert.equal((await client.query('select current_database() as name')).rows[0].name, database);
    verified = true;
    assert.notEqual((await app.query('select current_user as name')).rows[0].name, (await owner.query('select current_user as name')).rows[0].name);
    await owner.query('insert into public.tenants(id,name) values($1,$2)', [tenantId, 'Isolated configuration HTTP']);
    await owner.query("insert into public.corpora(id,tenant_id,name,source_kind) values($1,$2,$3,'test')", [corpusId, tenantId, 'Isolated configuration HTTP']);
    const tokens = [createRagSecret('session'), createRagSecret('session')];
    for (const [index, principal] of principals.entries()) {
      const role = index === 0 ? 'admin' : 'viewer';
      await owner.query('insert into public.rag_auth_principals(id,issuer,subject) values($1,$2,$3)', [principal, 'https://identity.fixture.example', 'config-' + principal]);
      await owner.query('insert into public.rag_workspace_members(principal_id,tenant_id,role) values($1,$2,$3)', [principal, tenantId, role]);
      await owner.query('insert into public.rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,$4)', [principal, tenantId, corpusId, role]);
      await authStore.createSession({ tokenHash: hashRagSecret('session', tokens[index]), principalId: principal,
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    let publicUrl;
    const handle = createKnowledgeConfigHandler({ env, store: () => store,
      authenticate: async (request, options) => {
        const context = await resolvePrincipalKnowledgeContext(request, authStore, { ...options, env, publicUrl,
          requestId: randomUUID() });
        assertCapability(context, options.capability); return context;
      } });
    const handlePreview = createPublicationPreviewHandler({
      resolveKnowledge: scope => resolveKnowledgeConfig(scope, { store, env }),
      authenticate: async (request, options) => {
        const context = await resolvePrincipalKnowledgeContext(request, authStore, { ...options, env, publicUrl, requestId: randomUUID() });
        assertCapability(context, options.capability); return context;
      },
    });
    server = createServer(async (incoming, outgoing) => {
      try {
        const path = new URL(incoming.url, publicUrl).pathname;
        const operation = path.endsWith('/draft') ? 'draft' : path.endsWith('/activate') ? 'activate' : 'active';
        const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
        const request = new Request(publicUrl + incoming.url, { method: incoming.method, headers: incoming.headers,
          ...(['GET', 'HEAD'].includes(incoming.method) ? {} : { body: Buffer.concat(chunks) }) });
        const response = path.endsWith('/preview') ? await handlePreview(request, corpusId) : await handle(operation, corpusId, request);
        outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch { outgoing.writeHead(500); outgoing.end('Isolated HTTP harness failed.'); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    publicUrl = 'http://127.0.0.1:' + server.address().port;
    const call = (index, path = '', method = 'GET', body, extra = {}) => fetch(publicUrl + '/config' + path, {
      method, headers: { ...(index === null ? {} : { cookie: 'rag-session=' + tokens[index],
        'x-rag-csrf-token': deriveRagCsrfToken(tokens[index]) }), origin: publicUrl, 'content-type': 'application/json', ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal((await call(null)).status, 401);
    assert.equal((await call(1, '/draft', 'PUT', {})).status, 403);
    const recipe = createLegacyKnowledgeConfig(env);
    recipe.embedding.model = 'rag-publication-' + 'c'.repeat(64) + ':latest';
    recipe.embedding.revision = 'sha256:' + 'd'.repeat(64);
    recipe.metadata.filter=[{field:'filename',operator:'eq',value:'policies.pdf'}];
    recipe.ingestion.preprocessing={normalizeWhitespace:true,removeUrls:true,removeEmails:true};
    recipe.ingestion.chunking.mode='parent-child';recipe.ingestion.chunking.parentChild={childSizeChars:100,childOverlapChars:10};
    const saved = await call(0, '/draft', 'PUT', { expectedVersion: '0', configuration: recipe });
    assert.equal(saved.status, 200); assert.equal((await saved.json()).draft.revision, '1');
    assert.equal((await call(0, '/activate', 'POST', { expectedVersion: '1', draftRevision: '1' }, { 'x-rag-csrf-token': '' })).status, 403);
    const activated = await call(0, '/activate', 'POST', { expectedVersion: '1', draftRevision: '1' });
    assert.equal(activated.status, 200);
    const previewInput={requestId:randomUUID(),filename:'preview.txt',contentType:'text/plain',
      contentBase64:Buffer.from(('资料 user@example.test https://example.test/private   evidence。\n').repeat(30)).toString('base64')};
    assert.equal((await call(null,'/preview','POST',previewInput)).status,401);
    assert.equal((await call(1,'/preview','POST',previewInput)).status,403);
    assert.equal((await call(0,'/preview','POST',previewInput,{'x-rag-csrf-token':''})).status,403);
    const previewResponse=await call(0,'/preview','POST',previewInput);assert.equal(previewResponse.status,200);
    assert.equal(previewResponse.headers.get('cache-control'),'no-store');
    const preview=await previewResponse.json();assert.equal(preview.knowledgeConfig.revision,'1');
    assert.equal(preview.ocrState,'not-applicable');assert.ok(preview.chunks.length>1);
    assert.ok(preview.chunks.every(c=>c.sourceMap&&c.parentId&&c.content.includes(c.childContent)));
    assert.doesNotMatch(JSON.stringify(preview),/user@example|https:\/\/example/);
    assert.equal((await (await call(0,'/preview','POST',previewInput)).json()).chunkHash,preview.chunkHash);
    const viewer = await call(1); assert.equal(viewer.status, 200);
    const visible = await viewer.json(); assert.equal(visible.source, 'active'); assert.equal(visible.revision, '1');
    assert.equal(Object.hasOwn(visible, 'draft'), false); assert.equal(Object.hasOwn(visible, 'actorId'), false);
    const alternatives = [4, 5].map(topK => { const next = structuredClone(recipe); next.retrieval.topK = topK;
      next.retrieval.policy.denseCandidateK = topK; next.retrieval.policy.lexicalCandidateK = topK; return next; });
    const competing = await Promise.all(alternatives.map(configuration => call(0, '/draft', 'PUT', { expectedVersion: '2', configuration })));
    assert.deepEqual(competing.map(value => value.status).sort(), [200, 409]);
    const changedIndex = structuredClone(recipe); changedIndex.embedding.dimension = 2;
    assert.equal((await call(0, '/draft', 'PUT', { expectedVersion: '3', configuration: changedIndex })).status, 200);
    const blocked = await call(0, '/activate', 'POST', { expectedVersion: '4', draftRevision: '4' });
    assert.equal(blocked.status, 409); assert.equal((await blocked.json()).error.code, 'KNOWLEDGE_CONFIG_REINDEX_REQUIRED');
    const retained = await store.getState({ tenantId, corpusId }); assert.equal(retained.version, '4'); assert.equal(retained.active.revision, '1');
    assert.equal((await call(1, '', 'GET', undefined, { 'x-rag-workspace-id': 'unavailable-workspace' })).status, 404);
    await owner.query('delete from public.rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3',[principals[0],tenantId,corpusId]);
    assert.equal((await call(0,'/preview','POST',previewInput)).status,404);
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'UNAVAILABLE';
    throw new Error('Isolated knowledge HTTP integration failed (' + code + ').');
  }
});
