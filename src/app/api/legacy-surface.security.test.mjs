import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { createLegacyRagRouteResponse } from '../../lib/security/legacy-route-policy.ts';
import { RagSecurityError, resolveRagSecurityContext } from '../../lib/security/request-context.ts';

const legacyRoutes = [
  'analysis', 'analysis/quick', 'analysis/compare', 'entity-extraction',
  'domain-vectors', 'intent-distillation', 'conversation-expansion', 'trace-trie',
  'maic/courses', 'maic/courses/[courseId]', 'maic/upload',
  'maic/prepare/[courseId]', 'maic/classroom/[courseId]',
  'maic/classroom/[courseId]/message', 'mirofish/ontology', 'mirofish/profile',
];
const traceRoutes = ['traces', 'traces/[traceId]', 'traces/[traceId]/feedback'];

function loadRoute(route, dependencies = {}) {
  const calls = [];
  const forbidden = name => (...args) => { calls.push({ name, args }); throw new Error('Business work before authorization: ' + name); };
  const exports = {};
  const routeModule = { exports };
  const dependency = new Proxy({}, { get: (_, name) => forbidden(String(name)) });
  const filename = path.resolve('src/app/api', route, 'route.ts');
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const require = name => {
    if (name === 'next/server') return { NextResponse: { json: (body, init) => Response.json(body, init) } };
    if (name === '@/lib/security/legacy-route-policy') return { createLegacyRagRouteResponse };
    if (name === '@/lib/security/request-context') return { RagSecurityError, resolveRagSecurityContext };
    if (name === '@/lib/model-config') return { createModelRequestTimeoutFetch: () => forbidden('model fetch') };
    if (name === 'path') return path;
    if (name === '@/lib/security/error-redaction') return { redactErrorForLog: error => error };
    return dependencies[name] ?? dependency;
  };
  vm.runInNewContext(compiled, { exports, module: routeModule, require, process, Buffer, Response, URL,
    console: { log() {}, warn() {}, error() {} } }, { filename });
  return { handlers: routeModule.exports, calls };
}

function withEnvironment(values, work) {
  const previous = new Map(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  return Promise.resolve().then(work).finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

for (const mode of [
  { NODE_ENV: 'production', RAG_ACCESS_MODE: 'local-dev' },
  { NODE_ENV: 'development', RAG_ACCESS_MODE: 'single-tenant-token' },
]) {
  for (const route of legacyRoutes) {
    test(`${route}: every handler rejects ${mode.NODE_ENV}/${mode.RAG_ACCESS_MODE} before request parsing or business work`, async () => {
      await withEnvironment(mode, async () => {
        const { handlers, calls } = loadRoute(route);
        const request = new Proxy({}, { get: (_, name) => { throw new Error('Request read before legacy guard: ' + String(name)); } });
        const context = { params: Promise.resolve({ courseId: 'private-course' }) };
        const methods = Object.entries(handlers).filter(([name]) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(name));
        assert(methods.length > 0);
        for (const [method, handler] of methods) {
          const response = await handler(request, context);
          assert.equal(response.status, 410, route + ' ' + method);
          assert.equal((await response.json()).code, 'LEGACY_RAG_ROUTE_DISABLED');
        }
        assert.deepEqual(calls, [], 'unauthorized work must not reach providers, stores, or file APIs');
      });
    });
  }
}

for (const route of traceRoutes) {
  for (const role of ['viewer', 'member']) {
    test(`${route}: ${role} cannot inspect or modify shared trace content`, async () => {
      await withEnvironment({ NODE_ENV: 'production', RAG_ACCESS_MODE: 'single-tenant-token',
        RAG_SINGLE_TENANT_TOKEN: 'test-only-trace-secret', RAG_SINGLE_TENANT_ROLE: role,
        RAG_DEFAULT_TENANT_ID: 'tenant-a', RAG_DEFAULT_CORPUS_ID: 'corpus-a' }, async () => {
        const { handlers, calls } = loadRoute(route);
        const request = { headers: new Headers({ authorization: 'Bearer test-only-trace-secret' }),
          nextUrl: new URL('https://example.test/api/' + route), json() { throw new Error('Body read before permission check'); } };
        const handler = handlers.GET ?? handlers.POST;
        const response = await handler(request, { params: Promise.resolve({ traceId: 'private-trace' }) });
        assert.equal(response.status, 403);
        assert.equal((await response.json()).error.code, 'RAG_CAPABILITY_FORBIDDEN');
        assert.deepEqual(calls, []);
      });
    });
  }
  test(`${route}: anonymous callers are rejected before shared trace access`, async () => {
    await withEnvironment({ NODE_ENV: 'production', RAG_ACCESS_MODE: 'single-tenant-token',
      RAG_SINGLE_TENANT_TOKEN: 'test-only-trace-secret', RAG_DEFAULT_TENANT_ID: 'tenant-a',
      RAG_DEFAULT_CORPUS_ID: 'corpus-a' }, async () => {
      const { handlers, calls } = loadRoute(route);
      const request = { headers: new Headers(), nextUrl: new URL('https://example.test/api/' + route) };
      const response = await (handlers.GET ?? handlers.POST)(request, { params: Promise.resolve({ traceId: 'private-trace' }) });
      assert.equal(response.status, 401);
      assert.deepEqual(calls, []);
    });
  });
  for (const role of ['owner', 'admin']) {
    test(`${route}: authenticated ${role} retains shared trace management`, async () => {
      await withEnvironment({ NODE_ENV: 'production', RAG_ACCESS_MODE: 'single-tenant-token',
        RAG_SINGLE_TENANT_TOKEN: 'test-only-trace-secret', RAG_SINGLE_TENANT_ROLE: role,
        RAG_DEFAULT_TENANT_ID: 'tenant-a', RAG_DEFAULT_CORPUS_ID: 'corpus-a' }, async () => {
        let persistenceCalls = 0;
        const store = {
          async listTracesFromPersistence() { persistenceCalls++; return { traces: [], stats: {} }; },
          async getTraceFromPersistence(id) { persistenceCalls++; assert.equal(id, 'private-trace'); return { id }; },
          async addTraceFeedbackToPersistence(id, score) { persistenceCalls++; assert.equal(id, 'private-trace'); assert.equal(score, 1); return 'score-id'; },
        };
        const { handlers, calls } = loadRoute(route, { '@/lib/persistence/trace-store': store });
        const request = { headers: new Headers({ authorization: 'Bearer test-only-trace-secret' }),
          nextUrl: new URL('https://example.test/api/' + route), async json() { return { score: 1 }; } };
        const response = await (handlers.GET ?? handlers.POST)(request, { params: Promise.resolve({ traceId: 'private-trace' }) });
        assert.equal(response.status, 200);
        assert.equal(persistenceCalls, 1);
        assert.deepEqual(calls, []);
      });
    });
  }
}

test('local-dev course listing remains available with the existing store contract', async () => {
  await withEnvironment({ NODE_ENV: 'development', RAG_ACCESS_MODE: 'local-dev' }, async () => {
    let reads = 0;
    const { handlers } = loadRoute('maic/courses', { '@/lib/maic/course-store': {
      getMaicStore() { return { async listCourses() { reads++; return []; } }; },
    } });
    const response = await handlers.GET();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, data: [] });
    assert.equal(reads, 1);
  });
});
