import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve('src');
const mocks = {
  '@/lib/documents/retrieval-record-execution-context': `export function admitCurrentAskRetrievalRecord() { return null; }`,
  '@/lib/postgres/client': `export function getPostgresClient() { return {}; }`,
  '@/lib/documents/publication-view': `export async function assertPublicationViewCurrent() {}`,
  '@/lib/documents/publication-search-runtime': `
    export async function searchPublishedDocumentsForAnswer(input) {
      globalThis.__pubAgenticFixture.searches.push(input.query);
      const digest = globalThis.__pubAgenticFixture.followUpDigest && globalThis.__pubAgenticFixture.searches.length > 1
        ? globalThis.__pubAgenticFixture.followUpDigest
        : 'issued-digest';
      const evidence = globalThis.__pubAgenticFixture.searches.length === 1
        ? globalThis.__pubAgenticFixture.initialEvidence
        : globalThis.__pubAgenticFixture.followUpEvidence;
      return {
        view: { digest: 'issued-digest', documents: [{ embedding: { model: 'pinned-embed' } }] },
        result: { evidence, diagnostics: { viewDigest: digest, status: 'published-view', mode: 'unified' } },
      };
    }`,
  '@/lib/model-config': `
    function makeChunk(content, response_metadata = {}) {
      return {
        content,
        additional_kwargs: {},
        response_metadata,
        concat(other) {
          return makeChunk(
            String(this.content) + String(other.content),
            { ...this.response_metadata, ...other.response_metadata }
          );
        },
      };
    }
    export function createLLM() {
      return {
        async invoke() {
          return { content: 'fallback answer [1]', response_metadata: { done_reason: 'stop' } };
        },
        async *stream() {
          yield makeChunk('第一部分');
          yield makeChunk('第二部分。[1]', { done_reason: 'stop' });
        },
      };
    }`,
  '@/lib/rag/citations/publication-runtime': `export async function issuePublishedAnswerCitations() { return { status: 'available', items: [] }; }`,
  '@/lib/rag/agents/scoped-retrieval-agent': `
    export async function invokeScopedRetrievalAgent(input) {
      globalThis.__pubAgenticFixture.agentCalls.push(input);
      const extra = await input.retrieval.search({ query: 'follow-up query', signal: input.signal });
      const mergedEvidence = [...input.contextPack.includedEvidence, ...extra];
      return {
        answer: '综合初始与补搜资料得出的结论。[1][2]',
        messages: [],
        toolCallCount: 2,
        contextPack: { ...input.contextPack, includedEvidence: mergedEvidence, includedEvidenceIds: mergedEvidence.map(e => e.id) },
        searchCallCount: 1,
        searchStopReason: 'completed',
        servedEvidenceIds: mergedEvidence.map(e => e.id),
        workflowSteps: [],
        totalDuration: 12,
        runtime: 'langchain-create-agent-v1',
        decisionMode: 'structured',
        answerDisposition: 'answer',
        diagnostics: { version: 'scoped-agent-diagnostics-v1', modelResponseCount: 2, usage: { measurement: 'unavailable', measuredModelResponses: 0 }, citations: { validation: 'reference-only', status: 'valid', citationCount: 2, invalidCitationCount: 0, citedEvidenceIds: mergedEvidence.map(e => e.id) } },
      };
    }`,
  './runtime': `export async function invokeGenerationWithDeadline(input) { return input.invoke(input.signal || new AbortController().signal); }`,
};

registerHooks({
  resolve(specifier, context, next) {
    if (mocks[specifier]) {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]) };
    }
    if (specifier === './postgres-config-store' && context.parentURL?.includes('/knowledge/')) {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`export class PostgresKnowledgeConfigStore { async getState() { return { version: '0', draft: null, active: null }; } }`) };
    }
    if (specifier === 'next/server') return next('next/server.js', context);
    if (specifier.startsWith('@/')) {
      return next(pathToFileURL(path.join(root, specifier.slice(2) + '.ts')).href, context);
    }
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const candidate = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
    }
    return next(specifier, context);
  },
});

const { createLiveChatCompletionStream } = await import('../../../lib/openai-compatible/chat-stream.ts');
const {
  isLiveTokenStreamingEnabled,
  isOpenAiCompatLiveStreamingEnabled,
  isPublicationBoundedAgentEnabled,
} = await import('../../../lib/rag/core/streaming-policy.ts');
const { captureAskProviderUsage, withAskAnswerStreamingEnabled } = await import('../../../lib/rag/core/provider-usage-observer.ts');
const { executePublishedAsk } = await import('./publication-runtime.ts');

const baseEvidence = {
  id: 'chunk-1', tenantId: 'tenant', corpusId: 'corpus', documentId: 'doc-1', documentVersion: 'v1',
  trustLevel: 'external', content: '初始发布资料。', source: 'a.txt', laneId: 'document-search',
  retrievalScore: 0.9, startOffset: 0, metadata: { chunkIndex: 0 },
};
const extraEvidence = {
  ...baseEvidence, id: 'chunk-2', documentId: 'doc-2', content: '补搜发现的关联资料。', source: 'b.txt',
};
const prepared = {
  requestId: 'req-pub', body: {},
  securityContext: { tenantId: 'tenant', corpusId: 'corpus', actorId: 'actor', role: 'owner', enforceIsolation: true, accessMode: 'single-tenant-token' },
  input: { question: '请综合说明发布流程与关联机制。', executionMode: 'sync', topK: 5, llmModel: 'test-model', embeddingModel: 'pinned-embed' },
};

test('streaming and publication bounded agent policies default to fail-closed and honor explicit server opt-in', () => {
  assert.equal(isLiveTokenStreamingEnabled({}), false);
  assert.equal(isLiveTokenStreamingEnabled({ RAG_LIVE_TOKEN_STREAMING: 'true' }), true);
  assert.equal(isOpenAiCompatLiveStreamingEnabled({}), false);
  assert.equal(isOpenAiCompatLiveStreamingEnabled({ RAG_OPENAI_COMPAT_LIVE_STREAMING: 'true' }), true);
  assert.equal(isPublicationBoundedAgentEnabled({}), false);
  assert.equal(isPublicationBoundedAgentEnabled({ RAG_AGENTIC_RETRIEVAL_MODE: 'snapshot' }), false);
  assert.equal(isPublicationBoundedAgentEnabled({ RAG_AGENTIC_RETRIEVAL_MODE: 'bounded' }), true);
});

test('executePublishedAsk runs bounded scoped agent when RAG_AGENTIC_RETRIEVAL_MODE=bounded and fences viewDigest drift', async t => {
  const prev = process.env.RAG_AGENTIC_RETRIEVAL_MODE;
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'bounded';
  t.after(() => {
    if (prev === undefined) delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
    else process.env.RAG_AGENTIC_RETRIEVAL_MODE = prev;
    delete globalThis.__pubAgenticFixture;
  });

  globalThis.__pubAgenticFixture = {
    searches: [], agentCalls: [], initialEvidence: [baseEvidence], followUpEvidence: [extraEvidence],
  };
  const response = await executePublishedAsk(new Request('http://local/api/ask'), prepared);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.agent.retrievalMode, 'bounded');
  assert.equal(body.agent.searchCallCount, 1);
  assert.deepEqual(body.evidence.map(e => e.id), ['chunk-1', 'chunk-2']);
  assert.deepEqual(globalThis.__pubAgenticFixture.searches, [prepared.input.question, 'follow-up query']);

  // View digest changing between initial and follow-up search must fail closed with 409.
  globalThis.__pubAgenticFixture = {
    searches: [], agentCalls: [], initialEvidence: [baseEvidence], followUpEvidence: [extraEvidence],
    followUpDigest: 'stale-drifted-digest',
  };
  await assert.rejects(
    executePublishedAsk(new Request('http://local/api/ask'), prepared),
    error => error.status === 409 && error.code === 'PUBLICATION_VIEW_CHANGED'
  );
});

test('executePublishedAsk emits real-time incremental answer_delta chunks when live token streaming is enabled', async t => {
  const prevAgent = process.env.RAG_AGENTIC_RETRIEVAL_MODE;
  delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
  t.after(() => {
    if (prevAgent !== undefined) process.env.RAG_AGENTIC_RETRIEVAL_MODE = prevAgent;
    delete globalThis.__pubAgenticFixture;
  });

  globalThis.__pubAgenticFixture = {
    searches: [], agentCalls: [], initialEvidence: [baseEvidence], followUpEvidence: [],
  };
  const deltas = [];
  const response = await captureAskProviderUsage(
    () => withAskAnswerStreamingEnabled(() => executePublishedAsk(new Request('http://local/api/ask'), prepared)),
    { onAnswerDelta: chunk => deltas.push(chunk) }
  );
  assert.equal(response.status, 200);
  assert.deepEqual(deltas, ['第一部分', '第二部分。[1]']);
  const body = await response.json();
  assert.equal(body.answer, '第一部分第二部分。[1]');
});

test('createLiveChatCompletionStream bridges incremental answer_delta frames into OpenAI SSE chunks and checks finish auth', async () => {
  const encoder = new TextEncoder();
  const sseBody = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('event: status\ndata: {"stage":"generation","state":"started"}\n\n'));
      controller.enqueue(encoder.encode('event: answer_delta\ndata: {"requestId":"req1","sequence":1,"text":"第一段"}\n\n'));
      controller.enqueue(encoder.encode('event: answer_delta\ndata: {"requestId":"req1","sequence":2,"text":"第二段。[1]"}\n\n'));
      controller.enqueue(encoder.encode('event: result\ndata: {"status":200,"body":{"success":true,"answer":"第一段第二段。[1]"}}\n\n'));
      controller.close();
    },
  });

  let authChecks = 0;
  const stream = createLiveChatCompletionStream('req1', sseBody, {
    created: 1700000000,
    onBeforeFinish: async () => {
      authChecks++;
      return true;
    },
  });

  const wire = await new Response(stream).text();
  assert.equal(authChecks, 1);
  const frames = wire.trim().split('\n\n');
  assert.equal(frames.at(-1), 'data: [DONE]');
  const events = frames.slice(0, -1).map(frame => JSON.parse(frame.slice(6)));
  assert.equal(events[0].choices[0].delta.role, 'assistant');
  assert.equal(events.map(e => e.choices[0].delta.content ?? '').join(''), '第一段第二段。[1]');
  assert.equal(events.at(-1).choices[0].finish_reason, 'stop');
});

test('createLiveChatCompletionStream aborts without DONE if final credential check fails or upstream errors', async () => {
  const encoder = new TextEncoder();
  const revokedBody = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('event: answer_delta\ndata: {"requestId":"req2","sequence":1,"text":"partial"}\n\n'));
      controller.enqueue(encoder.encode('event: result\ndata: {"status":200,"body":{"success":true,"answer":"partial"}}\n\n'));
      controller.close();
    },
  });

  const stream = createLiveChatCompletionStream('req2', revokedBody, {
    onBeforeFinish: async () => false,
  });
  await assert.rejects(new Response(stream).text(), /revoked/i);

  const failedBody = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('event: error\ndata: {"status":503,"body":{"success":false}}\n\n'));
      controller.close();
    },
  });
  const failedStream = createLiveChatCompletionStream('req3', failedBody);
  await assert.rejects(new Response(failedStream).text(), /failed/i);
});
