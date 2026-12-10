import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { createKnowledgeConfigHandler } = await import('./config-http.ts');
const { createLegacyKnowledgeConfig } = await import('./legacy-config.ts');
const { knowledgeConfigDigest, knowledgeIndexFingerprint } = await import('./config-schema.ts');
const { KnowledgeConfigError } = await import('./config-store.ts');
const { resolvePrincipalKnowledgeContext } = await import('../security/knowledge-access.ts');
const { assertCapability } = await import('../security/request-context.ts');
const { deriveRagCsrfToken, hashRagSecret } = await import('../security/session.ts');
const base = 'http://127.0.0.1:3000';
const token = 'rgs_' + 'a'.repeat(43);
const env = { RAG_UNIFIED_PUBLICATION_MODE: 'active', RAG_DEFAULT_TENANT_ID: 'tenant-a', RAG_DEFAULT_CORPUS_ID: 'corpus-a',
  OPENAI_API_KEY: 'PRIVATE_KEY', OPENAI_BASE_URL: 'https://private.example' };
function fixture(role = 'admin', policy = {}, prepareInitialization) {
  let current = { version: '0', active: null, draft: null };
  const calls = { reads: 0, writes: 0, activated: 0, saved: null };
  const store = {
    async getState() { calls.reads++; return current; },
    async saveDraft(_scope, input) {
      calls.writes++; calls.saved = input;
      if (input.expectedVersion !== current.version) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT');
      const revision = { revision: String(Number(current.version) + 1), config: input.config, actorId: input.actorId, source: input.source,
        configDigest: knowledgeConfigDigest(input.config), indexFingerprint: knowledgeIndexFingerprint(input.config), createdAt: '2026-11-10T00:00:00.000Z' };
      current = { ...current, version: revision.revision, draft: revision }; return current;
    },
    async activate(_scope, input) {
      calls.activated++;
      if (input.expectedVersion !== current.version) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT');
      current = { ...current, version: String(Number(current.version) + 1), active: current.draft }; return current;
    },
    async listRevisions() { return current.draft ? [current.draft] : []; },
  };
  const authStore = {
    async findSession(hash) { return hash === hashRagSecret('session', token) ? {
      principal: { id: 'principal-a', disabled: false, systemAdministrator: false }, expiresAt: '2030-01-01T00:00:00.000Z',
    } : null; }, async findApiCredential() { return null; },
    async getKnowledgeAccess(_id, tenantId, corpusId) { return tenantId === 'tenant-a' && corpusId === 'corpus-a'
      ? { tenantId, corpusId, workspaceRole: role, knowledgeRole: role } : null; },
  };
  const authenticate = async (request, options) => {
    const security = await resolvePrincipalKnowledgeContext(request, authStore, {
      ...options, env, publicUrl: base, requestId: 'config-http-test', now: new Date('2026-11-10T00:00:00.000Z'),
    });
    assertCapability(security, options.capability); return security;
  };
  return { handle: createKnowledgeConfigHandler({ authenticate, store: () => store, env: { ...env, ...policy }, prepareInitialization }), calls, store,
    current: () => current };
}
function request(method = 'GET', body, headers = {}) {
  return new Request(base + '/api/knowledge-bases/corpus-a/config', { method,
    headers: { cookie: 'rag-session=' + token, origin: base, 'x-rag-csrf-token': deriveRagCsrfToken(token),
      'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

test('filter-only draft reports unchanged physical index while parser changes still require rebuild',async()=>{
  const f=fixture(),config=pinned();
  await f.handle('draft','corpus-a',request('PUT',{expectedVersion:'0',configuration:config}));
  await f.handle('activate','corpus-a',request('POST',{expectedVersion:'1',draftRevision:'1'}));
  const filtered=structuredClone(config);filtered.metadata.filter=[{field:'filename',operator:'eq',value:'a.pdf'}];
  const changed=await f.handle('draft','corpus-a',request('PUT',{expectedVersion:'2',configuration:filtered}));
  assert.equal(changed.status,200);assert.equal((await changed.json()).indexChange,'unchanged');
  filtered.ingestion.chunking.sizeChars=600;
  const rebuilt=await f.handle('draft','corpus-a',request('PUT',{expectedVersion:'3',configuration:filtered}));
  assert.equal((await rebuilt.json()).indexChange,'rebuild-required');
});
function pinned() {
  const config = createLegacyKnowledgeConfig(env);
  config.embedding.model = 'rag-publication-' + 'a'.repeat(64) + ':latest';
  config.embedding.revision = 'sha256:' + 'b'.repeat(64);
  return config;
}

test('initialization saves an observed manual draft and preserves existing draft parameters without activating',async()=>{
  let observations=0;
  const f=fixture('admin',{},async(config,scope,signal)=>{
    observations++;assert.equal(scope.corpusId,'corpus-a');signal.throwIfAborted();
    return {...config,embedding:pinned().embedding};
  });
  const first=await f.handle('initialize','corpus-a',request('POST',{expectedVersion:'0'}));
  assert.equal(first.status,200);assert.equal(observations,1);assert.equal(f.calls.activated,0);
  const body=await first.json();assert.equal(body.active,null);assert.equal(body.version,'1');assert.equal(body.draft.source,'manual');
  assert.equal(body.draft.configuration.embedding.model,pinned().embedding.model);
  const edited=structuredClone(f.current().draft.config);edited.answer.contextTokenBudget=512;
  await f.handle('draft','corpus-a',request('PUT',{expectedVersion:'1',configuration:edited}));
  const next=await f.handle('initialize','corpus-a',request('POST',{expectedVersion:'2'}));
  assert.equal(next.status,200);assert.equal((await next.json()).draft.configuration.answer.contextTokenBudget,512);
  assert.equal(f.current().active,null);
});
test('initialization enforces authorization, CSRF, method and closed payload before any observation',async()=>{
  let observations=0;const prepare=async()=>{observations++;return pinned();};
  for(const role of ['member','viewer']){
    const f=fixture(role,{},prepare);assert.equal((await f.handle('initialize','corpus-a',request('POST',{expectedVersion:'0'}))).status,403);
    assert.equal(f.calls.reads+f.calls.writes,0);
  }
  const f=fixture('admin',{},prepare);
  assert.equal((await f.handle('initialize','corpus-a',request('POST',{expectedVersion:'0'},{'x-rag-csrf-token':''}))).status,403);
  assert.equal((await f.handle('initialize','corpus-a',request('GET'))).status,405);
  assert.equal((await f.handle('initialize','corpus-a',request('POST',{expectedVersion:'0',model:'forged',revision:'sha256:'+'a'.repeat(64)}))).status,422);
  assert.equal(observations,0);assert.equal(f.calls.writes,0);
});
test('stale or already active initialization cannot observe or overwrite the current state',async()=>{
  let observations=0;const f=fixture('admin',{},async()=>{observations++;return pinned();});
  assert.equal((await f.handle('initialize','corpus-a',request('POST',{expectedVersion:'9'}))).status,409);
  await f.handle('draft','corpus-a',request('PUT',{expectedVersion:'0',configuration:pinned()}));
  await f.handle('activate','corpus-a',request('POST',{expectedVersion:'1',draftRevision:'1'}));
  assert.equal((await f.handle('initialize','corpus-a',request('POST',{expectedVersion:'2'}))).status,409);
  assert.equal(observations,0);assert.equal(f.current().active.revision,'1');
});
test('initialization cancellation and missing prepared models never save a draft or expose private failures',async()=>{
  const controller=new AbortController();
  const f=fixture('admin',{},async()=>{controller.abort();return pinned();});
  const response=await f.handle('initialize','corpus-a',new Request(request('POST',{expectedVersion:'0'}),{signal:controller.signal}));
  assert.equal(response.status,503);assert.equal(f.calls.writes,0);
  const missing=fixture('admin',{},async()=>{throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED');});
  const blocked=await missing.handle('initialize','corpus-a',request('POST',{expectedVersion:'0'}));
  assert.equal(blocked.status,409);assert.equal((await blocked.json()).error.code,'KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED');
  assert.equal(missing.calls.writes,0);
});

test('anonymous, member and viewer writes fail before body or configuration IO', async () => {
  for (const role of ['member', 'viewer', 'admin']) {
    const f = fixture(role), req = request('PUT', { expectedVersion: '0', configuration: pinned() }, role === 'admin' ? { cookie: '' } : {});
    Object.defineProperty(req, 'body', { get() { throw new Error('BODY_MUST_NOT_BE_READ'); } });
    const response = await f.handle('draft', 'corpus-a', req);
    assert.equal(response.status, role === 'admin' ? 401 : 403);
    assert.deepEqual(f.calls, { reads: 0, writes: 0, activated: 0, saved: null });
  }
});

test('knowledge admin can save and activate without becoming a global runtime administrator', async () => {
  const f = fixture();
  const response = await f.handle('draft', 'corpus-a', request('PUT', { expectedVersion: '0', configuration: pinned() }));
  assert.equal(response.status, 200);
  assert.equal(f.calls.saved.actorId, 'principal-a');
  assert.equal(f.calls.saved.source, 'manual');
  const active = await f.handle('activate', 'corpus-a', request('POST', { expectedVersion: '1', draftRevision: '1' }));
  assert.equal(active.status, 200);
  assert.equal(f.current().active.revision, '1');
  assert.match(active.headers.get('cache-control'), /no-store/);
});

test('cookie writes require Origin and CSRF, and cross-scope access stays indistinguishable', async () => {
  const f = fixture();
  const csrf = await f.handle('draft', 'corpus-a', request('PUT', { expectedVersion: '0', configuration: pinned() }, { 'x-rag-csrf-token': '' }));
  assert.equal(csrf.status, 403);
  for (const corpus of ['unavailable-a', 'unavailable-b']) {
    const response = await f.handle('active', corpus, request());
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, 'RAG_CORPUS_FORBIDDEN');
  }
  assert.equal(f.calls.reads + f.calls.writes, 0);
});

test('explicit legacy import saves only a projected draft and never activates it', async () => {
  const f = fixture();
  const response = await f.handle('import', 'corpus-a', request('POST', { expectedVersion: '0' }));
  assert.equal(response.status, 200);
  assert.equal(f.calls.saved.source, 'legacy-import');
  assert.equal(f.current().active, null);
  assert.equal(f.calls.activated, 0);
  assert.doesNotMatch(await response.text(), /PRIVATE_KEY|private\.example|OPENAI_API_KEY/);
});

test('reader sees active projection but cannot read drafts or history', async () => {
  const f = fixture('viewer');
  const active = await f.handle('active', 'corpus-a', request());
  assert.equal(active.status, 200);
  const body = await active.json();
  assert.equal(body.source, 'legacy');
  assert.equal(Object.hasOwn(body, 'draft'), false);
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE_KEY|private\.example/);
  assert.equal((await f.handle('draft', 'corpus-a', request())).status, 403);
  assert.equal((await f.handle('revisions', 'corpus-a', request())).status, 403);
});

test('secret fields, forged rebuild assertions and stale expected versions cannot write', async () => {
  const f = fixture(); const config = pinned();
  const invalid = await f.handle('draft', 'corpus-a', request('PUT', { expectedVersion: '0', configuration: { ...config, apiKey: 'PRIVATE_KEY' } }));
  assert.equal(invalid.status, 422);
  assert.doesNotMatch(await invalid.text(), /PRIVATE_KEY/);
  const forged = await f.handle('activate', 'corpus-a', request('POST', { expectedVersion: '0', draftRevision: '1', rebuilt: true }));
  assert.equal(forged.status, 422);
  assert.equal(f.calls.writes + f.calls.activated, 0);
  assert.equal((await f.handle('draft', 'corpus-a', request('PUT', { expectedVersion: '9', configuration: config }))).status, 409);
});

test('database errors are safe unavailable responses rather than legacy success', async () => {
  const f = fixture(); f.store.getState = async () => { throw new Error('PRIVATE_DATABASE_PASSWORD'); };
  const response = await f.handle('active', 'corpus-a', request());
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /PRIVATE_DATABASE_PASSWORD/);
});

test('activation cannot bypass instance LLM or embedding source allowlists', async () => {
  for (const policy of [{ RAG_ALLOWED_LLM_MODELS: 'approved-other' }, { RAG_ALLOWED_EMBEDDING_MODELS: 'approved-other' }]) {
    const f = fixture('admin', policy);
    assert.equal((await f.handle('draft', 'corpus-a', request('PUT', { expectedVersion: '0', configuration: pinned() }))).status, 200);
    const response = await f.handle('activate', 'corpus-a', request('POST', { expectedVersion: '1', draftRevision: '1' }));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'MODEL_NOT_ALLOWED');
    assert.equal(f.calls.activated, 0);
  }
});
