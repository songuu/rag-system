import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { loadKnowledgeWorkspaceDirectory: load, selectKnowledgeWorkspace: select, createKnowledgeWorkspaceFetch: create } = await import('./knowledge-workspace-client.ts');
const origin = 'https://rag.example';
const choice = { tenantId: 'tenant-a', corpusId: 'corpus-a' };
const session = (id = 'principal-a') => ({ enabled: true, authenticated: true, principal: { id, displayName: 'User' },
  knowledgeBases: [{ ...choice, role: 'admin' }, { tenantId: 'tenant-b', corpusId: 'corpus-a', role: 'viewer' }], csrfToken: 'a'.repeat(43) });
const metadata = (enabled = true) => enabled ? { success: true, enabled: true, scope: choice,
  knowledgeConfig: { source: 'legacy', revision: null, configDigest: 'sha256:' + 'a'.repeat(64), indexFingerprint: 'sha256:' + 'b'.repeat(64) },
  fields: [], defaultFilterCount: 0 } : { success: true, enabled: false };
function fixture() {
  const state = { session: session(), metadata: metadata(), calls: [], invalidated: 0, resourceCalls: 0,
    async resource() { return Response.json({ success: true }); }, async sessionRead() { return Response.json(state.session); } };
  state.fetcher = async (input, init = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? String(input), origin);
    const method = init.method ?? request?.method ?? 'GET';
    state.calls.push({ input, init, url, method });
    if (url.pathname === '/rag-api/auth/session') return state.sessionRead();
    if (url.pathname === '/rag-api/documents/metadata-schema') return Response.json(state.metadata);
    state.resourceCalls++;
    return state.resource(input, init);
  };
  state.open = async (extra = {}) => {
    const directory = await load({ origin, fetcher: state.fetcher });
    const selected = directory.mode === 'legacy' ? directory.selection : select(directory, choice);
    return { directory, selected, fetcher: create(selected, { origin, fetcher: state.fetcher,
      onInvalidated: () => state.invalidated++, ...extra }) };
  };
  return state;
}
const changed = error => error?.code === 'KNOWLEDGE_WORKSPACE_CONTEXT_CHANGED';

test('issued directory and selection are frozen snapshots and two tenants sharing a corpus stay distinct', async () => {
  const f = fixture(), source = f.session;
  const { directory, selected } = await f.open();
  source.principal.id = 'principal-b'; source.knowledgeBases[0].tenantId = 'changed';
  assert.equal(directory.principalId, 'principal-a'); assert.equal(selected.tenantId, 'tenant-a');
  assert.equal(Object.isFrozen(directory), true); assert.equal(Object.isFrozen(directory.choices), true);
  assert.equal(Object.isFrozen(directory.choices[0]), true); assert.equal(Object.isFrozen(selected), true);
  const second = select(directory, { tenantId: 'tenant-b', corpusId: 'corpus-a' });
  assert.notEqual(second.key, selected.key); assert.equal(second.role, 'viewer');
  assert.throws(() => select({ ...directory }, choice));
  assert.throws(() => select(directory, { tenantId: 'tenant-a', corpusId: 'missing' }));
  assert.throws(() => create({ ...selected }, { origin, fetcher: f.fetcher }));
  assert.throws(() => create(selected, { origin: 'https://other.example', fetcher: f.fetcher }));
});

test('resource request injects original scope and fresh principal-bound CSRF with no duplicate send', async () => {
  const f = fixture(), { fetcher } = await f.open(); f.session.csrfToken = 'b'.repeat(43);
  await fetcher('/rag-api/document-search', { method: 'POST', body: '{"query":"hello"}', headers: { 'content-type': 'application/json' } });
  const sent = f.calls.find(c => c.url.pathname === '/rag-api/document-search');
  assert.equal(new Headers(sent.init.headers).get('x-rag-workspace-id'), 'tenant-a');
  assert.equal(new Headers(sent.init.headers).get('x-rag-corpus-id'), 'corpus-a');
  assert.equal(new Headers(sent.init.headers).get('x-rag-expected-principal-id'), 'principal-a');
  assert.equal(new Headers(sent.init.headers).get('x-rag-csrf-token'), 'b'.repeat(43));
  assert.equal(sent.init.credentials, 'same-origin'); assert.equal(sent.init.redirect, 'error');
  assert.equal(f.resourceCalls, 1); assert.equal(f.calls.filter(c => c.url.pathname.endsWith('/auth/session')).length, 3);
});

test('scope conflicts and unsafe endpoints are rejected before any network IO', async () => {
  const f = fixture(), { fetcher } = await f.open(), before = f.calls.length;
  for (const [url, init] of [
    ['https://evil.example/rag-api/documents', {}], ['/api/documents', {}], ['/rag-api/../documents', {}],
    ['/rag-api/knowledge-bases/corpus-b/config', {}], ['/rag-api/knowledge-bases/corpus-a%2Fother/config', {}],
    ['/rag-api/%6bnowledge-bases/corpus-b/config', {}], ['/rag-api/knowledge-bases/corpus-a%252Fother/config', {}],
    ['/rag-api/documents?corpusId=corpus-b', {}], ['/rag-api/documents?corpusId=corpus-a&corpusId=corpus-a', {}],
    ['/rag-api/documents?tenantId=tenant-b', {}], ['/rag-api/documents?workspaceId=tenant-b', {}],
    ['/rag-api/documents', { headers: { 'x-rag-workspace-id': 'tenant-b' } }],
    ['/rag-api/documents', { headers: { 'x-rag-corpus-id': 'corpus-b' } }],
    ['/rag-api/documents', { headers: { 'x-rag-expected-principal-id': 'principal-b' } }],
    ['/rag-api/documents', { headers: { authorization: 'Bearer other' } }],
    ['/rag-api/documents', { credentials: 'omit' }], ['/rag-api/documents', { redirect: 'follow' }],
    ['/rag-api/documents', { mode: 'no-cors' }],
  ]) await assert.rejects(fetcher(url, init));
  assert.equal(f.calls.length, before);
});

test('Request bodies remain unread until the single original resource send', async () => {
  const f = fixture(), { fetcher } = await f.open();
  const request = new Request(origin + '/rag-api/documents/publications', { method: 'POST', body: 'immutable bytes' });
  Object.defineProperty(request, 'arrayBuffer', { value() { assert.fail('Do not materialize the original upload body.'); } });
  Object.defineProperty(request, 'text', { value() { assert.fail('Do not read the original upload body in JavaScript.'); } });
  f.resource = async (input, init) => {
    assert.notEqual(input, request); assert.equal(input.url, request.url); assert.equal(input.method, 'POST');
    assert.equal(input.bodyUsed, false); assert.equal(init.method, undefined);
    assert.equal(await input.text(), 'immutable bytes'); await assert.rejects(input.text());
    return Response.json({ success: true });
  };
  await fetcher(request); assert.equal(f.resourceCalls, 1);
});

test('account replacement before sending rejects and invalidates without sending old form', async () => {
  const f = fixture(), { fetcher } = await f.open(); f.session = session('principal-b');
  await assert.rejects(fetcher('/rag-api/documents', { method: 'DELETE' }), changed);
  assert.equal(f.resourceCalls, 0); assert.equal(f.invalidated, 1);
});

test('revoked selected membership before sending rejects even when principal is unchanged', async () => {
  const f = fixture(), { fetcher } = await f.open(); f.session.knowledgeBases.shift();
  await assert.rejects(fetcher('/rag-api/documents'), changed); assert.equal(f.resourceCalls, 0);
});

test('account change after a committed write cancels acknowledgement and never replays the write', async () => {
  const f = fixture(), { fetcher } = await f.open(); let cancelled = false;
  f.resource = async () => { f.session = session('principal-b'); return new Response(new ReadableStream({ cancel() { cancelled = true; } })); };
  await assert.rejects(fetcher('/rag-api/documents/publications', { method: 'POST', body: 'bytes' }), changed);
  assert.equal(cancelled, true); assert.equal(f.resourceCalls, 1); assert.equal(f.invalidated, 1);
  await assert.rejects(fetcher('/rag-api/documents'), changed); assert.equal(f.resourceCalls, 1);
});

test('post-write directory failure and revoked access remain unknown context with response cancellation', async () => {
  for (const revoke of [false, true]) {
    const f = fixture(), { fetcher } = await f.open(); let cancelled = false;
    f.resource = async () => {
      if (revoke) f.session.knowledgeBases = [];
      else f.sessionRead = async () => { throw new Error('network contains private detail'); };
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    };
    await assert.rejects(fetcher('/rag-api/documents', { method: 'PATCH' }), error => changed(error) && !error.message.includes('private detail'));
    assert.equal(cancelled, true); assert.equal(f.resourceCalls, 1); assert.equal(f.invalidated, 1);
  }
});

test('server expected-principal rejection invalidates before exposing resource body', async () => {
  const f = fixture(), { fetcher } = await f.open();
  f.resource = async () => Response.json({ error: { code: 'RAG_PRINCIPAL_CHANGED' } }, { status: 409 });
  await assert.rejects(fetcher('/rag-api/documents'), changed); assert.equal(f.invalidated, 1);
});

test('already aborted calls do no IO and a non-cooperative late response is cancelled', async () => {
  const f = fixture(), controller = new AbortController(), { fetcher } = await f.open({ signal: controller.signal });
  const before = f.calls.length; controller.abort(); await assert.rejects(fetcher('/rag-api/documents')); assert.equal(f.calls.length, before);
  const g = fixture(), life = new AbortController(), opened = await g.open({ signal: life.signal }); let finish, cancelled = false;
  g.resource = () => new Promise(resolve => { finish = resolve; });
  const pending = opened.fetcher('/rag-api/documents');
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  life.abort(); await assert.rejects(pending);
  finish(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(cancelled, true); assert.equal(g.resourceCalls, 1);
});

test('legacy discovery uses authorized metadata scope and stays distinguishable from user identity', async () => {
  const f = fixture(); f.session = { enabled: false, authenticated: false };
  const { directory, selected, fetcher } = await f.open();
  assert.equal(directory.mode, 'legacy'); assert.equal(selected.mode, 'legacy');
  assert.equal(selected.principalId, null); assert.equal(selected.role, null); assert.equal(selected.corpusId, 'corpus-a');
  await fetcher('/rag-api/documents'); assert.equal(f.resourceCalls, 1);
  f.session = session(); await assert.rejects(fetcher('/rag-api/documents'), changed); assert.equal(f.resourceCalls, 1);
  const g = fixture(); g.session = { enabled: false, authenticated: false }; g.metadata = metadata(false);
  const empty = await g.open(); assert.equal(empty.selected.corpusId, null); assert.equal(empty.selected.tenantId, null);
});

test('anonymous and malformed or oversized directories never issue a usable scope', async () => {
  const f = fixture(); f.session = { enabled: true, authenticated: false };
  const anonymous = await load({ origin, fetcher: f.fetcher }); assert.equal(anonymous.mode, 'anonymous'); assert.throws(() => select(anonymous, choice));
  for (const value of [
    { ...session(), principal: { id: 'bad id' } },
    { ...session(), knowledgeBases: [{ ...choice, role: 'sudo' }] },
    { ...session(), knowledgeBases: [session().knowledgeBases[0], session().knowledgeBases[0]] },
    { ...session(), knowledgeBases: Array.from({ length: 1001 }, (_, n) => ({ tenantId: 'tenant-' + n, corpusId: 'c', role: 'viewer' })) },
  ]) { f.session = value; await assert.rejects(load({ origin, fetcher: f.fetcher })); }
  f.sessionRead = async () => new Response('x'.repeat(131073)); await assert.rejects(load({ origin, fetcher: f.fetcher }));
});

test('actual authentication closes the session-probe to resource-request account race', async () => {
  const { authenticateRagPrincipal, createRagSecret, ragSessionCookieName } = await import('./session.ts');
  const f = fixture(), { fetcher } = await f.open(), newToken = createRagSecret('session');
  let mutationOrRead = 0, guardCode;
  f.resource = async (_input, init) => {
    const headers = new Headers(init.headers); headers.set('cookie', ragSessionCookieName(true) + '=' + newToken);
    try {
      await authenticateRagPrincipal(new Request(origin + '/rag-api/documents', { headers }), {
        async findSession() { return { principal: { id: 'principal-b', disabled: false }, expiresAt: '2099-01-01T00:00:00.000Z' }; },
      }, { publicUrl: origin, requestId: 'actual-account-race' });
      mutationOrRead++; return Response.json({ private: 'new account data' });
    } catch (error) { guardCode = error.code; return Response.json(error.toResponseBody(), { status: error.status }); }
  };
  // The later probe observes A again. The server response must independently
  // preserve the fact that B was authenticated at the resource request.
  await assert.rejects(fetcher('/rag-api/documents'), changed);
  assert.equal(guardCode, 'RAG_PRINCIPAL_CHANGED'); assert.equal(mutationOrRead, 0); assert.equal(f.resourceCalls, 1);
});

test('account-context mismatch on the actual session HTTP endpoint never clears the new account Cookie', async () => {
  const { createRagAuthHandler } = await import('./auth-http.ts');
  const { createRagSecret, ragSessionCookieName } = await import('./session.ts');
  const token = createRagSecret('session'), cookie = ragSessionCookieName(true) + '=' + token;
  const handle = createRagAuthHandler({ store: {
    async findSession() { return { principal: { id: 'principal-b', disabled: false }, expiresAt: '2099-01-01T00:00:00.000Z' }; },
    async listKnowledgeAccess() { return [{ ...choice, workspaceRole: 'admin', knowledgeRole: 'admin' }]; },
  }, provider: {}, env: {}, publicUrl: origin, callbackUrl: origin + '/rag-api/auth/callback' });
  const mismatch = await handle('session', new Request(origin + '/rag-api/auth/session', { headers: { cookie, 'x-rag-expected-principal-id': 'principal-a' } }));
  assert.equal(mismatch.status, 409); assert.equal(mismatch.headers.has('set-cookie'), false);
  assert.equal((await mismatch.json()).error.code, 'RAG_PRINCIPAL_CHANGED');
  const fresh = await handle('session', new Request(origin + '/rag-api/auth/session', { headers: { cookie } }));
  assert.equal(fresh.status, 200); assert.equal((await fresh.json()).principal.id, 'principal-b');
});

test('only canonical raw upload and strict retry POST have the 125-second total budget', async t => {
  let clock = 0; t.mock.method(performance, 'now', () => clock);
  for (const [url, method, elapsed, expected] of [
    ['/rag-api/documents/publications', 'POST', 31_000, true],
    ['/rag-api/documents/publications', 'POST', 124_000, true],
    ['/rag-api/documents/publications', 'POST', 126_000, false],
    ['/rag-api/documents/publications?action=retry', 'POST', 124_000, true],
    ['/rag-api/documents/publications?action=retry', 'POST', 126_000, false],
    ['/rag-api/documents/publications?action=retry&action=retry', 'POST', 31_000, false],
    ['/rag-api/documents/publications?action=retry&other=true', 'POST', 31_000, false],
    ['/rag-api/documents/publications?action=retry', 'GET', 31_000, false],
    ['/rag-api/documents/publications?action=cancel', 'POST', 31_000, false],
    ['/rag-api/documents/publications', 'GET', 31_000, false],
    ['/rag-api/documents/publications/', 'POST', 31_000, false],
    ['/rag-api/document-search', 'POST', 31_000, false],
  ]) {
    clock = 0; const f = fixture(), { fetcher } = await f.open();
    f.resource = async () => { clock += elapsed; return Response.json({ success: true }); };
    if (expected) assert.equal((await fetcher(url, { method })).status, 200);
    else await assert.rejects(fetcher(url, { method }), changed);
    assert.equal(f.resourceCalls, 1);
  }
});

test('raw upload still caps each session observation at 30 seconds and respects caller cancellation', async t => {
  let clock = 0; t.mock.method(performance, 'now', () => clock);
  const f = fixture(), { fetcher } = await f.open();
  f.sessionRead = async () => { clock += 31_000; return Response.json(f.session); };
  await assert.rejects(fetcher('/rag-api/documents/publications', { method: 'POST' }), changed);
  assert.equal(f.resourceCalls, 0);
  clock = 0; const g = fixture(), controller = new AbortController(), active = await g.open();
  const before = g.calls.length; controller.abort();
  await assert.rejects(active.fetcher('/rag-api/documents/publications', { method: 'POST', signal: controller.signal }));
  assert.equal(g.calls.length, before);
});

test('URL and RequestInit mutations during the session probe cannot change the validated request', async () => {
  // Every fetch is this local recorder. Neither hostname below is contacted.
  const appOrigin = 'https://app.test';
  for (const requestInput of [false, true]) {
    let releaseProbe, probeStarted, reads = 0;
    const started = new Promise(resolve => { probeStarted = resolve; });
    const held = new Promise(resolve => { releaseProbe = resolve; });
    const sent = [];
    const recorder = async (input, init = {}) => {
      const actual = input instanceof Request ? input : null;
      const url = new URL(actual?.url ?? String(input), appOrigin);
      if (url.pathname === '/rag-api/auth/session') {
        if (++reads === 2) { probeStarted(); await held; }
        return Response.json(session());
      }
      sent.push({ url: url.href, method: init.method ?? actual?.method ?? 'GET',
        body: init.body ?? (actual ? await actual.text() : undefined), headers: new Headers(init.headers ?? actual?.headers) });
      return Response.json({ success: true });
    };
    const directory = await load({ origin: appOrigin, fetcher: recorder });
    const scoped = create(select(directory, choice), { origin: appOrigin, fetcher: recorder });
    const target = requestInput
      ? new Request(appOrigin + '/rag-api/documents/publications', { method: 'POST', body: 'original bytes', headers: { 'x-upload-description': 'original' } })
      : new URL(appOrigin + '/rag-api/documents/publications');
    const init = { method: 'POST', ...(requestInput ? {} : { body: 'original bytes' }), headers: new Headers({ 'x-upload-description': 'original' }) };
    const pending = scoped(target, init); await started;
    if (target instanceof URL) { target.hostname = 'other.invalid'; target.pathname = '/rag-api/documents'; }
    else target.headers.set('x-upload-description', 'changed request');
    init.method = 'DELETE'; init.body = 'changed bytes'; init.headers.set('x-upload-description', 'changed init');
    releaseProbe(); await pending;
    assert.equal(sent.length, 1); assert.equal(sent[0].url, appOrigin + '/rag-api/documents/publications');
    assert.equal(sent[0].method, 'POST'); assert.equal(sent[0].body, 'original bytes');
    assert.equal(sent[0].headers.get('x-upload-description'), 'original');
    assert.equal(sent[0].headers.get('x-rag-expected-principal-id'), 'principal-a');
  }
});

test('native body capture copies a mutable byte source before awaiting session verification', async () => {
  const f = fixture(), { fetcher } = await f.open(), bytes = new TextEncoder().encode('original bytes');
  let release, started; const entered = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  f.sessionRead = async () => { started(); await held; return Response.json(f.session); };
  let observed;
  f.resource = async input => { observed = await input.text(); return Response.json({ success: true }); };
  const pending = fetcher('/rag-api/documents/publications', { method: 'POST', body: bytes });
  await entered; bytes.fill(120); release(); await pending;
  assert.equal(observed, 'original bytes'); assert.equal(f.resourceCalls, 1);
});

test('snapshot preserves a Request stream as one native consumer without buffering it in JavaScript', async () => {
  const f = fixture(), { fetcher } = await f.open(); let produced = 0;
  const stream = new ReadableStream({ start(controller) {
    produced++; controller.enqueue(new TextEncoder().encode('stream bytes')); controller.close();
  } });
  const original = new Request(origin + '/rag-api/documents/publications', { method: 'POST', body: stream, duplex: 'half' });
  Object.defineProperty(original, 'arrayBuffer', { value() { assert.fail('No preflight body materialization.'); } });
  f.resource = async input => {
    assert.notEqual(input, original); assert.equal(input.bodyUsed, false);
    assert.equal(await input.text(), 'stream bytes'); await assert.rejects(input.text());
    return Response.json({ success: true });
  };
  await fetcher(original); assert.equal(produced, 1); assert.equal(f.resourceCalls, 1);
});

for (const scenario of ['malformed session', 'session transport', 'malformed legacy metadata', 'legacy metadata transport']) {
  test(`directory boundary redacts ${scenario} errors`, async () => {
    const privateDetail = 'PRIVATE_SESSION_BODY_DETAIL'; let calls = 0;
    const recorder = async input => {
      calls++; const url = new URL(String(input), 'https://app.test');
      if (url.pathname.endsWith('/auth/session') && scenario.includes('legacy')) return Response.json({ enabled: false, authenticated: false });
      if (scenario.includes('malformed')) return new Response(privateDetail, { status: 200 });
      throw new Error(privateDetail);
    };
    await assert.rejects(load({ origin: 'https://app.test', fetcher: recorder }), error => {
      assert.equal(error.message, '无法读取当前账号和知识库授权，请稍后重试。');
      assert.equal(error.message.includes(privateDetail), false); assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(calls, scenario.includes('legacy') ? 2 : 1);
  });
}

test('directory cancellation and timeout preserve their kind without exposing private abort reasons', async () => {
  for (const timeout of [false, true]) {
    const reason = timeout ? new DOMException('PRIVATE_TIMEOUT_DETAIL', 'TimeoutError') : new Error('PRIVATE_ABORT_DETAIL');
    const signal = AbortSignal.abort(reason); let calls = 0;
    await assert.rejects(load({ origin: 'https://app.test', signal, fetcher: async () => { calls++; throw new Error('Must not call transport.'); } }), error => {
      assert.equal(error.name, timeout ? 'TimeoutError' : 'AbortError');
      assert.equal(error.message, timeout ? '知识库授权目录读取已超时，请稍后重试。' : '知识库授权目录读取已取消。');
      assert.equal(error.message.includes('PRIVATE_'), false); assert.equal(error.cause, undefined); return true;
    });
    assert.equal(calls, 0);
  }
});

test('directory transport timeout keeps timeout semantics with a safe message', async () => {
  await assert.rejects(load({ origin: 'https://app.test', fetcher: async () => { throw new DOMException('PRIVATE_NETWORK_TIMEOUT', 'TimeoutError'); } }), error => {
    assert.equal(error.name, 'TimeoutError'); assert.equal(error.message, '知识库授权目录读取已超时，请稍后重试。');
    assert.equal(error.cause, undefined); return true;
  });
});
