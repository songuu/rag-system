import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { createRagAuthFetch } = await import('./auth-client.ts');
const origin = 'https://rag.example';
const csrf = 'a'.repeat(43);

test('auth transport leaves reads, explicit Bearer and other origins untouched', async () => {
  const calls = [];
  const fetch = createRagAuthFetch({ origin, fetch: async (url, init) => { calls.push([url, init]); return Response.json({ ok: true }); } });
  await fetch('/rag-api/health');
  await fetch('https://other.example/api/query', { method: 'POST' });
  await fetch('/rag-api/ask', { method: 'POST', headers: { authorization: 'Bearer key' } });
  assert.equal(calls.length, 3);
  for (const [, init] of calls) assert.equal(new Headers(init?.headers).has('x-rag-csrf-token'), false);
});

test('legacy mode is probed once and request bodies remain unchanged', async () => {
  let probes = 0;
  const body = new FormData(); body.set('file', 'test');
  const fetch = createRagAuthFetch({ origin, fetch: async (url, init) => {
    if (String(url).endsWith('/auth/session')) { probes += 1; return Response.json({ enabled: false, authenticated: false }); }
    assert.equal(init.body, body);
    assert.equal(new Headers(init.headers).has('content-type'), false);
    return Response.json({ ok: true });
  } });
  await fetch('/rag-api/documents/publications', { method: 'POST', body });
  await fetch('/rag-api/documents/publications', { method: 'POST', body });
  assert.equal(probes, 1);
});

test('cookie writes get fresh CSRF values without retaining a previous user session', async () => {
  const sent = [];
  let probes = 0;
  const fetch = createRagAuthFetch({ origin, fetch: async (url, init) => {
    if (String(url).endsWith('/auth/session')) { probes += 1; return Response.json({ enabled: true, authenticated: true, csrfToken: probes === 1 ? csrf : 'b'.repeat(43) }); }
    sent.push(new Headers(init.headers).get('x-rag-csrf-token'));
    assert.equal(init.body, '{"question":"hello"}');
    return Response.json({ ok: true });
  } });
  for (let i = 0; i < 2; i += 1) await fetch('/rag-api/ask', { method: 'POST', body: '{"question":"hello"}' });
  assert.deepEqual(sent, [csrf, 'b'.repeat(43)]);
});

test('unknown or unauthenticated session status never sends the mutation', async () => {
  for (const response of [Response.json({ enabled: true, authenticated: false }), Response.json({}, { status: 503 }), Response.json({ enabled: true, authenticated: true })]) {
    let mutations = 0;
    const fetch = createRagAuthFetch({ origin, fetch: async url => { if (String(url).endsWith('/auth/session')) return response; mutations += 1; return Response.json({ ok: true }); } });
    await assert.rejects(fetch('/rag-api/ask', { method: 'POST' }));
    assert.equal(mutations, 0);
  }
});

test('an already cancelled write does not probe or mutate', async () => {
  let calls = 0;
  const fetch = createRagAuthFetch({ origin, fetch: async () => { calls += 1; return Response.json({}); } });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(fetch('/rag-api/ask', { method: 'POST', signal: controller.signal }), error => error.name === 'AbortError');
  assert.equal(calls, 0);
});
