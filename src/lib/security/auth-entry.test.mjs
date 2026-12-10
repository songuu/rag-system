import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after } from 'node:test';

let runtimeLoads = 0;
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
      throw error;
    }
  },
  load(url, context, next) { if (url.endsWith('/security/auth-runtime.ts')) runtimeLoads += 1; return next(url, context); },
});
const { dispatchRagAuthRequest } = await import('./auth-entry.ts');
const names = ['RAG_ACCESS_MODE', 'RAG_AUTH_MODE', 'RAG_OIDC_ISSUER', 'RAG_OIDC_CLIENT_ID', 'RAG_OIDC_CLIENT_SECRET'];
const saved = new Map(names.map(name => [name, process.env[name]]));
after(() => { for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });

test('legacy auth status does not load the OIDC or persistence runtime', async () => {
  for (const mode of ['local-dev', 'single-tenant-token']) {
    process.env.RAG_ACCESS_MODE = mode;
    const response = await dispatchRagAuthRequest('session', new Request('https://rag.example/api/auth/session'));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { enabled: false, authenticated: false });
    const write = await dispatchRagAuthRequest('credentials', new Request('https://rag.example/api/auth/credentials', { method: 'POST', body: '{invalid-json' }));
    assert.equal(write.status, 404);
    assert.match(write.headers.get('cache-control'), /no-store/);
  }
  assert.equal(runtimeLoads, 0);
});

test('an unconfigured OIDC mode fails closed instead of accepting the legacy shared token', async () => {
  process.env.RAG_ACCESS_MODE = 'oidc';
  delete process.env.RAG_OIDC_ISSUER;
  delete process.env.RAG_OIDC_CLIENT_ID;
  delete process.env.RAG_OIDC_CLIENT_SECRET;
  const response = await dispatchRagAuthRequest('session', new Request('https://rag.example/api/auth/session', { headers: { authorization: 'Bearer legacy-shared-token' } }));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'RAG_AUTH_UNAVAILABLE');
  assert.equal(runtimeLoads, 1);
});
