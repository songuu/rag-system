import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Keep the HTTP entry, published executor, immutable configuration resolver,
// SSE transport and browser parser real. These ports replace external services;
// they do not certify a live database, model, reader lease or HTTP deployment.
const fixtureKey = '__t09cPublicationStreamFixture';
const sourceRoot = path.resolve('src');
const modulePorts = {
  '@/lib/postgres/client': 'export function getPostgresClient() { return {}; }',
  '@/lib/security/request-context': `
    export class RagSecurityError extends Error {
      constructor(input) { super(input.message); Object.assign(this, input); }
    }
    export async function resolveRagSecurityContext(request, options) {
      const fixture = globalThis.${fixtureKey};
      fixture.authCalls++;
      if (fixture.authError) throw new RagSecurityError(fixture.authError);
      return { ...fixture.security, requestId: options.requestIdFactory() };
    }`,
  '@/lib/rag/conversation-chat': 'export async function replyToConversation() { return null; }',
  '@/lib/rag/mixed-conversation-answer': 'export function splitMixedIdentityQuestion() { return null; }',
  '@/lib/ollama-readiness': 'export async function warmOllamaEmbeddingModel() { throw Error("Unexpected legacy warmup"); }',
  '@/lib/documents/publication-view': 'export async function assertPublicationViewCurrent() { throw Error("Unexpected document authority"); }',
  '@/lib/documents/publication-search-runtime': `
    export async function searchPublishedDocumentsForAnswer(input) {
      return globalThis.${fixtureKey}.retrieve(input);
    }`,
  '@/lib/model-config': `export function createLLM(name, options) {
    return globalThis.${fixtureKey}.createModel(name, options);
  }`,
  '@/lib/rag/citations/publication-runtime': 'export async function issuePublishedAnswerCitations() { throw Error("Unexpected document citations"); }',
};
const configStorePort = `export class PostgresKnowledgeConfigStore {
  async getState() {
    const fixture = globalThis.${fixtureKey}; fixture.configReads++; return fixture.configState;
  }
}`;
const generationPort = `export async function invokeGenerationWithDeadline(input) {
  // Preserve the real helper's pre-abort admission check; its timeout and
  // detached-capacity policy remain covered by the existing runtime tests.
  input.signal?.throwIfAborted();
  globalThis.${fixtureKey}.generationBudget = input.timeoutMs;
  return input.invoke(input.signal);
}`;
registerHooks({ resolve(specifier, context, next) {
  const port = modulePorts[specifier]
    ?? (specifier === './postgres-config-store' && context.parentURL?.includes('/knowledge/') ? configStorePort : undefined)
    ?? (specifier === './runtime' && context.parentURL?.includes('/app/api/ask/') ? generationPort : undefined);
  if (port) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(port) };
  if (specifier === 'next/server') return next('next/server.js', context);
  if (specifier.startsWith('@/')) return next(pathToFileURL(path.join(sourceRoot, specifier.slice(2) + '.ts')).href, context);
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
    const candidate = new URL(specifier + '.ts', context.parentURL);
    if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
  }
  return next(specifier, context);
} });

const env = {
  RAG_UNIFIED_PUBLICATION_MODE: 'active', MODEL_PROVIDER: 'custom', CUSTOM_LLM_MODEL: 'stream-fixture-1',
  EMBEDDING_PROVIDER: 'custom', CUSTOM_EMBEDDING_MODEL: 'fixture-embed',
  RAG_ALLOWED_LLM_MODELS: 'stream-fixture-1,stream-fixture-2', RAG_ALLOWED_EMBEDDING_MODELS: 'fixture-embed',
};
const previousEnv = new Map(Object.keys(env).map(key => [key, process.env[key]]));
Object.assign(process.env, env);
after(() => {
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  delete globalThis[fixtureKey];
});
const { POST } = await import('../../app/api/ask/route.ts');
const { readAskProgressResponse } = await import('../rag/ask-progress-client.ts');
const schema = await import('../knowledge/config-schema.ts');
const { RequestValidationError } = await import('../security/request-validation.ts');
const { RagSecurityError } = await import('@/lib/security/request-context');
const { emitAskAnswerDelta } = await import('../rag/core/provider-usage-observer.ts');

function boundedTest(name, operation) {
  return test(name, { timeout: 10_000 }, operation);
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function activeState(revision = '1') {
  const config = schema.createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision = 'sha256:' + 'a'.repeat(64);
  config.embedding = { provider: 'ollama', model: 'rag-publication-' + 'b'.repeat(64) + ':latest',
    revision: 'sha256:' + 'c'.repeat(64), dimension: 768, indexSchema: 'milvus-publication/v1' };
  config.answer.model = 'stream-fixture-' + revision;
  config.answer.contextTokenBudget = 512; config.answer.maxOutputTokens = 256;
  const parsed = schema.parseKnowledgeBaseConfig(config);
  const active = { revision, config: parsed, configDigest: schema.knowledgeConfigDigest(parsed),
    indexFingerprint: schema.knowledgeIndexFingerprint(parsed), actorId: 'actor', source: 'manual', createdAt: '2026-11-30T00:00:00.000Z' };
  return { version: revision, draft: active, active };
}
function installFixture(t) {
  const fixture = {
    authCalls: 0, configReads: 0, retrievalCalls: 0, modelConstructions: 0, modelCalls: 0, currentChecks: 0, citationCalls: 0,
    configState: activeState(), security: { tenantId: 'tenant', corpusId: 'corpus', actorId: 'actor', role: 'owner',
      enforceIsolation: true, accessMode: 'single-tenant-token' },
    retrievalEntered: deferred(), generationEntered: deferred(), executionFinished: deferred(),
    evidence: [{ id: 'chunk', tenantId: 'tenant', corpusId: 'corpus', documentId: 'doc', documentVersion: 'v1',
      trustLevel: 'external', content: '知识库通过统一版本发布。', source: 'publication.txt', laneId: 'document-search', retrievalScore: 0.9,
      startOffset: 0, metadata: { chunkIndex: 0 } }],
    async retrieve(input) {
      this.retrievalCalls++; this.retrievalInput = input; this.retrievalEntered.resolve();
      try {
        if (this.retrievalGate) await this.retrievalGate.promise;
        if (this.retrievalError) throw this.retrievalError;
        return { corpus: { viewDigest: 'issued-view', embedding: { model: 'pinned-embedding' },
          assertCurrent: async signal => {
            this.currentChecks++; signal.throwIfAborted();
            if (this.currentError) throw this.currentError;
          },
          issueCitations: async input => {
            this.citationCalls++; input.signal.throwIfAborted();
            if (this.citationGate) { this.citationEntered.resolve(); await this.citationGate.promise; }
            return { status: 'available', items: [] };
          } }, result: { evidence: this.evidence,
          diagnostics: { viewDigest: 'issued-view', embeddingExecuted: true } } };
      } finally { this.executionFinished.resolve(); }
    },
    createModel(name, options) {
      this.modelConstructions++; this.modelName = name; this.modelOptions = options;
      return { invoke: async (_messages, invokeOptions) => {
        invokeOptions.signal.throwIfAborted();
        this.modelCalls++; this.generationSignal = invokeOptions.signal; this.generationEntered.resolve();
        if (this.generationGate) await this.generationGate.promise;
        if (this.onGenerate) this.onGenerate();
        emitAskAnswerDelta('PRIVATE_UNVALIDATED_DRAFT');
        if (this.generationError) throw this.generationError;
        return { content: '知识库通过统一版本发布。[1]', response_metadata: { done_reason: this.stopReason ?? 'stop' },
          usage_metadata: { input_tokens: 20, output_tokens: 10 } };
      } };
    },
  };
  globalThis[fixtureKey] = fixture;
  t.after(() => {
    fixture.retrievalGate?.resolve(); fixture.generationGate?.resolve(); fixture.citationGate?.resolve();
    delete globalThis[fixtureKey];
  });
  return fixture;
}
function ask({ signal, revision, accept = 'text/event-stream', requestId = 'publication-stream' } = {}) {
  return POST(new Request('http://local/api/ask', { method: 'POST', signal,
    headers: { accept, 'content-type': 'application/json', 'x-request-id': requestId,
      ...(revision === undefined ? {} : { 'x-rag-knowledge-config-revision': revision }) },
    body: JSON.stringify({ question: '请说明知识库的发布流程。', llmModel: 'stream-fixture-1', embeddingModel: 'fixture-embed' }) }));
}
function frames(wire) {
  return wire.split(/\r?\n\r?\n/u).filter(Boolean).flatMap(frame => {
    const lines = frame.split(/\r?\n/u);
    const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
    const data = lines.find(line => line.startsWith('data:'))?.slice(5).trim();
    return event && data ? [{ event, data: JSON.parse(data) }] : [];
  });
}
async function terminal(response) {
  const wire = await response.text(); const parsed = frames(wire);
  const terminal = parsed.filter(frame => frame.event === 'result' || frame.event === 'error');
  assert.equal(terminal.length, 1, 'one authoritative terminal envelope');
  assert.equal(parsed.filter(frame => frame.event === 'answer_delta').length, 0, 'published answers remain private until validation');
  assert.doesNotMatch(wire, /PRIVATE_UNVALIDATED_DRAFT/u);
  const client = await readAskProgressResponse(new Response(wire, { headers: response.headers }));
  return { wire, parsed, terminal: terminal[0], client, body: await client.json() };
}

boundedTest('published route, executor and browser parser agree on the sole validated terminal result', async t => {
  const fixture = installFixture(t);
  const result = await terminal(await ask());
  assert.equal(result.terminal.event, 'result'); assert.equal(result.client.status, 200);
  assert.equal(result.body.success, true); assert.equal(result.body.knowledgeConfig.revision, '1');
  assert.equal(result.body.publicationViewDigest, 'issued-view'); assert.equal(result.body.answer, '知识库通过统一版本发布。[1]');
  assert.equal(fixture.currentChecks, 2); assert.equal(fixture.citationCalls, 1); assert.equal(fixture.modelCalls, 1);
  assert.equal(fixture.configReads, 1); assert.equal(fixture.modelOptions.maxTokens, 256);
  assert.equal(result.parsed[0].data.requestId, 'publication-stream');
  assert.equal(result.parsed[0].data.stage, 'accepted');
});

for (const failure of ['retrieval', 'generation', 'output-limit']) {
  boundedTest(`published ${failure} failure has one safe error terminal and no final answer`, async t => {
    const fixture = installFixture(t);
    if (failure === 'retrieval') fixture.retrievalError = Error('PRIVATE_BACKEND_BODY api_key=secret endpoint=/private');
    if (failure === 'generation') fixture.generationError = Error('PRIVATE_MODEL_PROMPT bearer=secret');
    if (failure === 'output-limit') fixture.stopReason = 'length';
    const result = await terminal(await ask());
    assert.equal(result.terminal.event, 'error'); assert.equal(result.body.success, false);
    assert.equal(result.client.status, failure === 'output-limit' ? 502 : 500);
    assert.equal(result.body.code, failure === 'output-limit' ? 'RAG_GENERATION_OUTPUT_LIMIT' : 'ASK_INTERNAL_ERROR');
    assert.equal(result.body.answer, undefined); assert.equal(fixture.citationCalls, 0);
    assert.doesNotMatch(result.wire, /PRIVATE_|api_key|bearer|endpoint|知识库通过统一版本发布/u);
    if (failure === 'retrieval') assert.equal(fixture.modelCalls, 0);
  });
}

for (const phase of ['generation', 'citation']) {
  for (const changed of ['view', 'permission']) {
    boundedTest(`published ${phase} ${changed} change fails the final fence before a success terminal`, async t => {
      const fixture = installFixture(t);
      const failure = changed === 'view'
        ? new RequestValidationError('PUBLICATION_VIEW_CHANGED', '知识库版本已更新，请重试。', 409)
        : new RagSecurityError({ code: 'RAG_CORPUS_FORBIDDEN', status: 403, message: '当前请求未获授权。', requestId: 'publication-stream' });
      let pending;
      if (phase === 'generation') {
        fixture.onGenerate = () => { fixture.currentError = failure; };
        pending = ask();
      } else {
        fixture.citationGate = deferred(); fixture.citationEntered = deferred();
        pending = ask(); await fixture.citationEntered.promise;
        fixture.currentError = failure; fixture.citationGate.resolve();
      }
      const result = await terminal(await pending);
      assert.equal(result.terminal.event, 'error'); assert.equal(result.client.status, changed === 'view' ? 409 : 403);
      assert.equal(result.body.answer, undefined);
      assert.equal(fixture.currentChecks, phase === 'generation' ? 1 : 2);
      assert.equal(fixture.citationCalls, phase === 'generation' ? 0 : 1);
      assert.doesNotMatch(result.wire, /知识库通过统一版本发布/u);
    });
  }
}

boundedTest('request abort during published retrieval rejects late success without opening the model', async t => {
  const fixture = installFixture(t); fixture.retrievalGate = deferred();
  const controller = new AbortController();
  const response = await ask({ signal: controller.signal });
  await fixture.retrievalEntered.promise;
  controller.abort(Error('PRIVATE_DISCONNECT_REASON')); fixture.retrievalGate.resolve();
  const result = await terminal(response);
  assert.equal(result.terminal.event, 'error'); assert.equal(result.client.status, 499);
  assert.equal(result.body.code, 'RAG_REQUEST_ABORTED');
  assert.equal(fixture.retrievalInput.signal.aborted, true);
  assert.equal(fixture.modelConstructions, 0); assert.equal(fixture.modelCalls, 0);
  assert.equal(fixture.citationCalls, 0); assert.doesNotMatch(result.wire, /PRIVATE_DISCONNECT_REASON/u);
});

boundedTest('reader.cancel disconnect aborts the published work and late retrieval cannot start generation', async t => {
  const fixture = installFixture(t); fixture.retrievalGate = deferred();
  const response = await ask(); const reader = response.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: status/u);
  await fixture.retrievalEntered.promise;
  await reader.cancel(); reader.releaseLock();
  assert.equal(fixture.retrievalInput.signal.aborted, true);
  fixture.retrievalGate.resolve(); await fixture.executionFinished.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.modelConstructions, 0); assert.equal(fixture.modelCalls, 0); assert.equal(fixture.citationCalls, 0);
});

boundedTest('browser rejects a cut published stream instead of promoting status to success', async t => {
  const fixture = installFixture(t); fixture.retrievalGate = deferred();
  const response = await ask(); const upstream = response.body.getReader();
  // An accepted frame precedes body validation and retrieval; wait for this
  // specific phase before cutting so cleanup observes work that really began.
  await fixture.retrievalEntered.promise;
  const first = await upstream.read();
  const cut = new Response(new ReadableStream({ start(controller) { controller.enqueue(first.value); controller.close(); } }),
    { headers: response.headers });
  await assert.rejects(readAskProgressResponse(cut), /中断/u);
  await upstream.cancel(); upstream.releaseLock();
  fixture.retrievalGate.resolve(); await fixture.executionFinished.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.retrievalInput.signal.aborted, true); assert.equal(fixture.modelCalls, 0);
});

boundedTest('generation cancellation suppresses a late provider answer and late citations', async t => {
  const fixture = installFixture(t); fixture.generationGate = deferred();
  const controller = new AbortController(); const response = await ask({ signal: controller.signal });
  await fixture.generationEntered.promise; controller.abort(); fixture.generationGate.resolve();
  const result = await terminal(response);
  assert.equal(result.client.status, 499); assert.equal(result.body.code, 'RAG_REQUEST_ABORTED');
  assert.equal(fixture.generationSignal.aborted, true); assert.equal(fixture.modelCalls, 1);
  assert.equal(fixture.citationCalls, 0); assert.equal(result.body.answer, undefined);
});

boundedTest('activation keeps an in-flight immutable policy while a new request checks the current revision', async t => {
  const fixture = installFixture(t); fixture.generationGate = deferred();
  const first = await ask({ revision: '1' }); await fixture.generationEntered.promise;
  fixture.configState = activeState('2'); fixture.generationGate.resolve();
  const completed = await terminal(first);
  assert.equal(completed.client.status, 200); assert.equal(completed.body.knowledgeConfig.revision, '1');
  assert.equal(completed.body.models.llm, 'stream-fixture-1'); assert.equal(fixture.configReads, 1);
  const stale = await terminal(await ask({ revision: '1' }));
  assert.equal(stale.client.status, 409); assert.equal(stale.body.code, 'KNOWLEDGE_CONFIG_CHANGED');
  assert.equal(fixture.modelCalls, 1); assert.equal(fixture.retrievalCalls, 1);
  // Omitted model selection accepts the newly active server-owned model.
  const second = await POST(new Request('http://local/api/ask', { method: 'POST',
    headers: { accept: 'text/event-stream', 'content-type': 'application/json', 'x-rag-knowledge-config-revision': '2' },
    body: JSON.stringify({ question: '请说明知识库的发布流程。', embeddingModel: 'fixture-embed' }) }));
  const next = await terminal(second);
  assert.equal(next.client.status, 200); assert.equal(next.body.knowledgeConfig.revision, '2');
  assert.equal(next.body.models.llm, 'stream-fixture-2'); assert.equal(fixture.modelCalls, 2);
});
