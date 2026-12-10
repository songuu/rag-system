import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const mocks = {
  '@/lib/postgres/client': `export function getPostgresClient(){return globalThis.__psDb ?? {};}`,
  '@/lib/documents/publication-view': `export async function readPublicationView(){return globalThis.__psView ?? {digest:'sha256:${'a'.repeat(64)}',documents:[]};} export async function assertPublicationViewCurrent(){if(globalThis.__psEpochChanged)throw new Error('changed');}`,
  '@/lib/security/request-context': `export class RagSecurityError extends Error { constructor(code,message,status){super(message);this.code=code;this.status=status;} } export async function resolveRagSecurityContext(req,opts){if(globalThis.__psAuthError)throw globalThis.__psAuthError;return {tenantId:'tenant-1',corpusId:opts.requestedCorpusId,actorId:'actor-1',role:'member',accessMode:'oidc',enforceIsolation:true};}`,
  '@/lib/source-retrieval/progressive-runtime': `export async function runProgressiveSourceRetrieval(){if(globalThis.__psRuntimeError)throw globalThis.__psRuntimeError;return globalThis.__psRuntimeResult ?? {profile:'progressive-source/v1',embeddingExecuted:false,discoveryEpoch:'sha256:${'a'.repeat(64)}',stopReason:'sufficient',navigation:{cards:[],truncated:false,totalDocuments:1},evidence:[{id:'source-span:1',tenantId:'tenant-1',corpusId:'corpus-1',documentId:'doc-1',documentVersion:'sha256:${'b'.repeat(64)}',source:'policy.md',content:'报销上限为 500 元。',sourceTextHash:'sha256:${'c'.repeat(64)}',parserRevision:'builtin/v1',startOffset:0,endOffset:11,trustLevel:'trusted',laneId:'progressive-source',metadata:{}}],diagnostics:{readDocuments:1,readSpans:1,tokenEstimate:20,navigationTruncated:false}};}`,
  '@/lib/knowledge/config-resolver': `export async function resolveKnowledgeConfig(){return globalThis.__psConfig ?? {source:'active',config:{answer:{model:'test-llm',contextTokenBudget:2048,maxOutputTokens:512}}};}`,
  '@/lib/model-config': `export function createLLM(){return {async invoke(){return {content:'报销上限为 500 元[1]。',response_metadata:{done_reason:'stop'}};}};}`,
};

const srcRoot = path.resolve('src');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (mocks[specifier]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]) };
    if (specifier === 'next/server') return nextResolve('next/server.js', context);
    if (specifier.startsWith('@/')) return nextResolve(pathToFileURL(path.join(srcRoot, specifier.slice(2) + '.ts')).href, context);
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const candidate = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { POST } = await import('./route.ts');

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function resetGlobals() {
  globalThis.__psDb = {};
  globalThis.__psAuthError = null;
  globalThis.__psEpochChanged = false;
  globalThis.__psRuntimeError = null;
  globalThis.__psRuntimeResult = null;
  globalThis.__psConfig = null;
}

const ENABLED_ENV = {
  RAG_ACCESS_MODE: 'oidc',
  RAG_UNIFIED_PUBLICATION_MODE: 'active',
  RAG_PROGRESSIVE_SOURCE_PROFILE: 'progressive-source/v1',
};

test('AC-5: fails closed with 503 SOURCE_PROFILE_UNAVAILABLE when canary profile is absent', async () => {
  resetGlobals();
  await withEnv({ RAG_PROGRESSIVE_SOURCE_PROFILE: undefined }, async () => {
    const req = new Request('http://local/api/knowledge-bases/corpus-1/progressive-source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: '报销政策是什么？' }),
    });
    const res = await POST(req, { params: Promise.resolve({ corpusId: 'corpus-1' }) });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'SOURCE_PROFILE_UNAVAILABLE');
  });
});

test('AC-1: valid canary returns source-range evidence with embeddingExecuted=false and models.embedding=null', async () => {
  resetGlobals();
  await withEnv(ENABLED_ENV, async () => {
    const req = new Request('http://local/api/knowledge-bases/corpus-1/progressive-source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: '报销上限是多少？' }),
    });
    const res = await POST(req, { params: Promise.resolve({ corpusId: 'corpus-1' }) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-rag-route'), 'progressive-source');
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.embeddingExecuted, false);
    assert.equal(body.models.embedding, null);
    assert.equal(body.modelUsage.embedding, false);
    assert.equal(body.sourceReferences.length, 1);
    assert.equal(body.sourceReferences[0].startOffset, 0);
  });
});

test('AC-2: publication view change before delivery rejects with 409 SOURCE_EPOCH_CHANGED', async () => {
  resetGlobals();
  globalThis.__psEpochChanged = true;
  await withEnv(ENABLED_ENV, async () => {
    const req = new Request('http://local/api/knowledge-bases/corpus-1/progressive-source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: '报销上限是多少？' }),
    });
    const res = await POST(req, { params: Promise.resolve({ corpusId: 'corpus-1' }) });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'SOURCE_EPOCH_CHANGED');
  });
});

test('AC-4: rejects invalid corpusId and unsupported request fields fail-closed with 400', async () => {
  resetGlobals();
  await withEnv(ENABLED_ENV, async () => {
    const badCorpusReq = new Request('http://local/api/knowledge-bases/bad/progressive-source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'hello' }),
    });
    const badCorpusRes = await POST(badCorpusReq, { params: Promise.resolve({ corpusId: '../etc/passwd' }) });
    assert.equal(badCorpusRes.status, 400);

    const extraFieldReq = new Request('http://local/api/knowledge-bases/corpus-1/progressive-source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'hello', tenantId: 'forged-tenant' }),
    });
    const extraFieldRes = await POST(extraFieldReq, { params: Promise.resolve({ corpusId: 'corpus-1' }) });
    assert.equal(extraFieldRes.status, 400);
    assert.equal(extraFieldRes.headers.get('cache-control'), 'no-store');
    const body = await extraFieldRes.json();
    assert.equal(body.code, 'SOURCE_REQUEST_INVALID');
  });
});

test('AC-1 security: unauthenticated requests fail closed with 401 and cache-control: no-store BEFORE reading request body', async () => {
  resetGlobals();
  const { RagSecurityError } = await import('@/lib/security/request-context');
  globalThis.__psAuthError = new RagSecurityError('RAG_AUTH_REQUIRED', 'Authentication required.', 401);
  let bodyReads = 0;
  const fakeReq = {
    url: 'http://local/api/knowledge-bases/corpus-1/progressive-source',
    headers: new Headers({ 'content-type': 'application/json' }),
    signal: new AbortController().signal,
    async text() {
      bodyReads += 1;
      return JSON.stringify({ question: 'should never be read' });
    },
    async json() {
      bodyReads += 1;
      return { question: 'should never be read' };
    },
    async arrayBuffer() {
      bodyReads += 1;
      return new ArrayBuffer(0);
    },
  };
  await withEnv(ENABLED_ENV, async () => {
    const res = await POST(fakeReq, { params: Promise.resolve({ corpusId: 'corpus-1' }) });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(bodyReads, 0);
  });
});
