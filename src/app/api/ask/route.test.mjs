import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { AIMessageChunk } from '@langchain/core/messages';
import {
  DURABLE_FIRST_POST_DIAGNOSTIC_MARKER,
  formatDurableFirstPostDiagnostic,
  formatDurableBoundedFirstPostDiagnostic,
  parseDurableFirstPostDiagnosticMessage,
} from './durable-response-diagnostic.test-support.mjs';

const agenticStubUrl = 'data:text/javascript,' + encodeURIComponent(`
let fixture;
let querySignals = [];
export function setAgenticFixture(value) {
  fixture = structuredClone(value);
  querySignals = [];
}
export function getAgenticQuerySignals() { return [...querySignals]; }
export class AgenticRAGSystem {
  async query(_question, options) {
    if (!fixture) throw new Error('Agentic route fixture is not configured.');
    querySignals.push(options?.signal);
    if (fixture.waitForAbort) {
      await new Promise((_resolve, reject) => {
        const rejectWithAbort = () => reject(options?.signal?.reason);
        if (options?.signal?.aborted) rejectWithAbort();
        else options?.signal?.addEventListener('abort', rejectWithAbort, { once: true });
      });
    }
    return structuredClone(fixture);
  }
}
`);
const scopedAgentStubUrl = 'data:text/javascript,' + encodeURIComponent(`
export const SCOPED_RETRIEVAL_AGENT_RUNTIME = 'langchain-create-agent-v1';
export let SCOPED_RETRIEVAL_AGENT_PROMPT_VERSION = 'scoped-rag-answer-v2';
export const SCOPED_ITERATIVE_AGENT_PROMPT_VERSION = 'scoped-rag-iterative-answer-v1';
export const SCOPED_STRUCTURED_AGENT_PROMPT_VERSION = 'scoped-rag-structured-answer-v5';
export function setScopedAgentPromptVersion(value) {
  SCOPED_RETRIEVAL_AGENT_PROMPT_VERSION = value;
}
let fixture;
let signals = [];
export function setScopedAgentFixture(value) {
  fixture = structuredClone(value);
  signals = [];
}
export function getScopedAgentSignals() { return [...signals]; }
export async function invokeScopedRetrievalAgent(input) {
  if (!fixture) throw new Error('Scoped agent route fixture is not configured.');
  signals.push({
    signal: input.signal,
    traceId: input.traceId,
    threadId: input.threadId,
    decisionMode: input.retrieval?.decisionMode,
    includedEvidenceIds: [...input.contextPack.includedEvidenceIds],
    context: input.contextPack.context,
  });
  if (fixture.waitForAbort) {
    await new Promise((_resolve, reject) => {
      const rejectWithAbort = () => reject(input.signal?.reason);
      if (input.signal?.aborted) rejectWithAbort();
      else input.signal?.addEventListener('abort', rejectWithAbort, { once: true });
    });
  }
  if (fixture.error) {
    const error = new Error(fixture.error);
    if (fixture.code) error.code = fixture.code;
    throw error;
  }
  let finalPack = input.contextPack;
  if (fixture.followupQuery) {
    if (!input.retrieval) throw new Error('Follow-up port missing');
    const additional = await input.retrieval.search({ query: fixture.followupQuery, signal: input.signal });
    const { composeEvidenceContextV2 } = await import('@/lib/rag/core/context-composer');
    finalPack = composeEvidenceContextV2([...finalPack.includedEvidence, ...additional], {
      scope: input.scope, maxTokens: input.retrieval.maxContextTokens,
    });
  }
  const completedAt = Date.now();
  return {
    contextPack: finalPack,
    searchCallCount: fixture.followupQuery ? 1 : 0,
    searchStopReason: 'sufficient',
    answer: fixture.answer ?? 'scoped answer',
    ...(fixture.answerDisposition ? { answerDisposition: fixture.answerDisposition } : {}),
    messages: [],
    toolCallCount: fixture.toolCallCount ?? 1,
    servedEvidenceIds: [...finalPack.includedEvidenceIds],
    ...(fixture.diagnostics ? { diagnostics: fixture.diagnostics } : {}),
    workflowSteps: fixture.workflowSteps ?? [
      {
        id: 'agent-model-tool-request',
        step: 'agent_model_request_tool',
        type: 'llm',
        status: 'completed',
        startTime: completedAt - 3,
        endTime: completedAt - 2,
        duration: 1,
      },
      {
        id: 'agent-read-scoped-context',
        step: 'read_scoped_rag_context',
        type: 'tool',
        status: 'completed',
        startTime: completedAt - 2,
        endTime: completedAt - 1,
        duration: 1,
      },
      {
        id: 'agent-model-grounded-answer',
        step: 'agent_model_answer',
        type: 'llm',
        status: 'completed',
        startTime: completedAt - 1,
        endTime: completedAt,
        duration: 1,
      },
    ],
    totalDuration: fixture.totalDuration ?? 3,
    runtime: SCOPED_RETRIEVAL_AGENT_RUNTIME,
  };
}
`);
const milvusStubUrl = 'data:text/javascript,' + encodeURIComponent(`
const defaultHybridCapability = {
  nativeHybridSearch: true,
  bm25Function: true,
  schemaCompatible: true,
  provider: 'milvus-native-test',
  serverVersion: 'test',
};
let fixture = {
  orderedSchema: true,
  orderedRows: [],
  searchResults: [],
  hybridCapability: defaultHybridCapability,
  hybridHits: [],
};
let signals = {
  connect: 0,
  initialize: 0,
  query: 0,
  search: 0,
  stats: 0,
  hybridProbe: 0,
  hybridSearch: 0,
  hybridRequests: [],
};
const pendingProviderWork = {
  orderedQuery: [],
  hybridProbe: [],
  hybridSearch: [],
};
function waitForProviderRelease(kind, value) {
  const snapshot = structuredClone(value);
  return new Promise(resolve => {
    pendingProviderWork[kind].push(() => resolve(structuredClone(snapshot)));
  });
}
export function getMilvusPendingProviderWork() {
  return {
    orderedQuery: pendingProviderWork.orderedQuery.length,
    hybridProbe: pendingProviderWork.hybridProbe.length,
    hybridSearch: pendingProviderWork.hybridSearch.length,
  };
}
export function releaseMilvusProviderWork(kind) {
  const release = pendingProviderWork[kind]?.shift();
  if (!release) throw new Error('No pending Milvus provider work for ' + kind + '.');
  release();
}
export class MilvusHybridProviderUnavailableError extends Error {}
export class MilvusHybridEvidenceIntegrityError extends Error {}
export function createMilvusHybridRuntimeManifest(input) {
  return {
    version: 'milvus-hybrid-manifest/v1',
    collectionName: input.sourceCollectionName + '_hybrid_shadow',
    sourceCollectionName: input.sourceCollectionName,
    corpusVersion: 'server-test',
    embeddingModel: input.embeddingModel,
    embeddingDimension: input.embeddingDimension,
    rawTextField: 'content',
    denseVectorField: 'embedding',
    sparseVectorField: 'bm25_sparse',
    bm25OutputField: 'bm25_sparse',
    fusionVersion: 'rrf-v1',
  };
}
export function setMilvusFixture(value) {
  fixture = {
    orderedSchema: true,
    orderedRows: [],
    searchResults: [],
    hybridCapability: defaultHybridCapability,
    hybridHits: [],
    ...structuredClone(value),
  };
  signals = {
    connect: 0,
    initialize: 0,
    query: 0,
    search: 0,
    stats: 0,
    hybridProbe: 0,
    hybridSearch: 0,
    hybridRequests: [],
    searchRequests: [],
  };
}
export function getMilvusSignals() { return structuredClone(signals); }
const store = {
  async connect() { signals.connect += 1; },
  async initializeCollection() { signals.initialize += 1; },
  hasOrderedContextSchema() { return fixture.orderedSchema; },
  async queryOrderedCorpusRows(_scope, maxChunks) {
    signals.query += 1;
    signals.queryMaxChunks = maxChunks;
    if (fixture.hangOrderedQuery) return waitForProviderRelease('orderedQuery', fixture.orderedRows);
    if (fixture.orderedQueryError) throw new Error(fixture.orderedQueryError);
    return structuredClone(fixture.orderedRows);
  },
  async search(embedding, topK, options) {
    signals.search += 1;
    signals.searchRequests.push({ embedding, topK, options: structuredClone(options) });
    return structuredClone(fixture.searchResultsByCall?.[signals.search - 1] ?? fixture.searchResults);
  },
  async getCollectionStats() {
    signals.stats += 1;
    if (fixture.statisticsError) throw new Error(fixture.statisticsError);
    return { name: 'test', rowCount: fixture.searchResults.length, embeddingDimension: 3, indexType: 'test', metricType: 'COSINE', loaded: true };
  },
  createHybridSearchPort(manifest) {
    return {
      async probe(input) {
        signals.hybridProbe += 1;
        signals.hybridProbeCollection = input.collectionName;
        if (fixture.hangHybridProbe) return waitForProviderRelease('hybridProbe', fixture.hybridCapability);
        if (fixture.hybridProbeError) throw new Error(fixture.hybridProbeError);
        return structuredClone(fixture.hybridCapability);
      },
      async search(request) {
        signals.hybridSearch += 1;
        signals.hybridRequests.push({
          collectionName: request.collectionName,
          query: request.query,
          denseEmbedding: [...request.denseEmbedding],
          topK: request.topK,
          scope: structuredClone(request.scope),
          signalIsAbortSignal: request.signal instanceof AbortSignal,
          manifestCollectionName: manifest.collectionName,
        });
        if (fixture.hangHybridSearch) return waitForProviderRelease('hybridSearch', fixture.hybridHits);
        if (fixture.hybridSearchError === 'provider') {
          throw new MilvusHybridProviderUnavailableError('provider unavailable');
        }
        if (fixture.hybridSearchError === 'integrity') {
          throw new MilvusHybridEvidenceIntegrityError('conflicting hybrid provenance');
        }
        return structuredClone(fixture.hybridHits);
      },
    };
  },
};
export function getMilvusInstance() { return store; }
`);
const modelStubUrl = 'data:text/javascript,' + encodeURIComponent(`
import { AIMessageChunk } from ${JSON.stringify(import.meta.resolve('@langchain/core/messages'))};
let signals = { embed: 0, generate: 0, visualGenerate: 0, prompts: [], llmCreations: [], embeddedQueries: [] };
let createLLMError;
let modelAnswer = 'generated answer';
let modelStopReason = 'stop';
let modelStreamFixture;
export function resetModelSignals() {
  signals = { embed: 0, generate: 0, visualGenerate: 0, prompts: [], llmCreations: [], embeddedQueries: [] };
  createLLMError = undefined;
  modelAnswer = 'generated answer';
  modelStopReason = 'stop';
  modelStreamFixture = undefined;
  delete globalThis.askJudgmentFixture;
  globalThis.askModelTransportBindings = [];
}
export function setModelStopReason(value) { modelStopReason = value; }
export function setModelAnswer(value) { modelAnswer = value; }
export function setModelStreamFixture(value) { modelStreamFixture = value; }
export function getModelSignals() { return structuredClone(signals); }
export function setCreateLLMError(value) { createLLMError = value; }
export function createEmbedding() {
  return { async embedQuery(query) { signals.embed += 1; signals.embeddedQueries.push(query); return [0.1, 0.2, 0.3]; } };
}
export function createLLM(modelName, options) {
  if (createLLMError) throw new Error(createLLMError);
  const binding = { options };
  (globalThis.askModelTransportBindings ??= []).push(binding);
  signals.llmCreations.push({
    modelName,
    requestTimeoutMs: options?.requestTimeoutMs,
  });
  return { async stream(prompt, invokeOptions) {
    binding.streamSignal = invokeOptions?.signal;
    signals.stream = (signals.stream ?? 0) + 1;
    signals.generate += 1;
    signals.prompts.push(prompt.map(message => message.content).join('\\n\\n'));
    return modelStreamFixture ? modelStreamFixture(invokeOptions) : (async function* () {
      yield new AIMessageChunk({ content: modelAnswer });
      yield new AIMessageChunk({ content: '', response_metadata: { done_reason: modelStopReason },
        usage_metadata: { input_tokens: 9, output_tokens: 3, total_tokens: 12 } });
    })();
  }, withStructuredOutput(_schema, structuredOptions) {
    return { async invoke(prompt,invokeOptions) {
      if(structuredOptions?.name==='grounded_judgment'){
        binding.invokeSignal=invokeOptions?.signal;signals.generate++;
        signals.prompts.push(prompt.map(message=>message.content).join('\\n\\n'));
        return {parsed:globalThis.askJudgmentFixture??{verdict:'unknown',sentences:[]},raw:{response_metadata:{done_reason:modelStopReason}}};
      }
      const parsed = { coverage: 'complete', evidenceNumbers: [1] };
      return structuredOptions?.includeRaw ? { parsed, raw: { response_metadata: { done_reason: modelStopReason } } } : parsed; } };
  }, async invoke(prompt, invokeOptions) {
    binding.invokeSignal = invokeOptions?.signal;
    const isVisual = Array.isArray(prompt) && prompt.some(message =>
      Array.isArray(message?.content)
      && message.content.some(block => block?.type === 'image_url')
    );
    if (isVisual) {
      signals.visualGenerate += 1;
      return { content: 'VISUAL_PAGE_EVIDENCE' };
    }
    signals.generate += 1;
    signals.prompts.push(typeof prompt === 'string' ? prompt : prompt.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\\n\\n'));
    signals.messageRoles ??= [];
    signals.messageRoles.push(Array.isArray(prompt) ? prompt.map(message => message.role) : ['user']);
    return { content: modelAnswer, response_metadata: { done_reason: modelStopReason } };
  } };
}
`);
const rerankProviderStubUrl = 'data:text/javascript,' + encodeURIComponent(`
let configured = false;
let calls = 0;
let shouldFail = false;
let inputs = [];
export function setRerankFixture(value = {}) {
  configured = value.configured === true; calls = 0; shouldFail = value.fail === true; inputs = [];
}
export function getRerankCalls() { return calls; }
export function getRerankInputs() { return structuredClone(inputs); }
export function isRerankerConfigured() { return configured; }
export function buildReranker() {
  return { name: 'fixture', model: 'fixture-v1', async rerank(_query, docs, _topK, options) {
    calls++; options.signal.throwIfAborted();
    inputs.push(docs.map(doc => ({ id: doc.id, content: doc.pageContent })));
    if (shouldFail) throw new Error('fixture-rerank-failed');
    return docs.map((doc, index) => ({
      ...doc, originalIndex: index, relevanceScore: (index + 1) / docs.length,
    })).reverse();
  } };
}
`);
// Real OIDC/session/ACL verification is exercised by auth integration tests.
// This route fixture supplies an authorized server context to reach the gate.
const oidcRuntimeStubUrl = 'data:text/javascript,' + encodeURIComponent(`
import { RagSecurityError } from '@/lib/security/request-context';
let actorId = 'oidc-actor-a';
export function setOidcRouteActor(value) { actorId = value; }
export async function resolveOidcRagContext(request, options) {
  if (request.headers.get('authorization') !== 'Bearer oidc-route-token') {
    throw new RagSecurityError({ code: 'RAG_AUTH_INVALID', status: 401,
      message: 'Fixture authentication failed.', requestId: options.requestId });
  }
  return { actorId, tenantId: options.env.RAG_DEFAULT_TENANT_ID,
    corpusId: options.env.RAG_DEFAULT_CORPUS_ID, role: 'owner',
    accessMode: 'oidc', enforceIsolation: true, runtimeAdministrator: true,
    requestId: options.requestId };
}
`);
const moduleStubs = new Map([
  // Live PG/Milvus authorization is covered by document citation adapter tests.
  ['@/lib/rag/citations/document-runtime', 'data:text/javascript,' + encodeURIComponent(`
    export async function issueRuntimeDocumentCitations(input) { return input.graphCitations; }
  `)],
  ['@/lib/agentic-rag', agenticStubUrl],
  ['@/lib/rag/agents/scoped-retrieval-agent', scopedAgentStubUrl],
  ['@/lib/milvus-client', milvusStubUrl],
  ['@/lib/model-config', modelStubUrl],
  // Cold-start behavior is covered by lightweight-entry; these retrieval tests
  // must not load real provider weights before invoking their Milvus fixtures.
  ['@/lib/ollama-readiness', 'data:text/javascript,' + encodeURIComponent(`
    export async function warmOllamaEmbeddingModel(model) { globalThis.unifiedPublicationWarmCalls = (globalThis.unifiedPublicationWarmCalls ?? 0) + 1; return { model, phase: 'ready' }; }
  `)],
  ['@/lib/rag-instance', 'data:text/javascript,' + encodeURIComponent(`
    export async function getRagSystem() { throw new Error('memory fixture not configured'); }
  `)],
  ['@/lib/adaptive-entity-rag', 'data:text/javascript,' + encodeURIComponent(`
    export class AdaptiveEntityRAGExecutionError extends Error {}
    export function createAdaptiveEntityRAG() { throw new Error('adaptive fixture not configured'); }
  `)],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './auth-runtime'
      && context.parentURL?.endsWith('/security/request-context.ts')) {
      return { url: oidcRuntimeStubUrl, shortCircuit: true };
    }
    if (
      specifier === '../../model-config'
      && context.parentURL?.endsWith('/rag/multimodal/pdf-visual-lane.ts')
    ) {
      return { url: modelStubUrl, shortCircuit: true };
    }
    if (specifier === './rerank-providers'
      && context.parentURL?.endsWith('/rag/retrieval/rerank-lane-handler.ts')) {
      return { url: rerankProviderStubUrl, shortCircuit: true };
    }
    if (moduleStubs.has(specifier)) {
      return { url: moduleStubs.get(specifier), shortCircuit: true };
    }
    if (specifier === 'next/server') return nextResolve('next/server.js', context);
    if (specifier.startsWith('@/')) {
      const modulePath = path.resolve(process.cwd(), 'src', specifier.slice(2));
      const target = existsSync(`${modulePath}.ts`)
        ? `${modulePath}.ts`
        : path.join(modulePath, 'index.ts');
      return nextResolve(pathToFileURL(target).href, context);
    }
    try { return nextResolve(specifier, context); }
    catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && (specifier.startsWith('./') || specifier.startsWith('../'))) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const environmentKeys = [
  'RAG_ACCESS_MODE', 'RAG_SINGLE_TENANT_TOKEN', 'RAG_SINGLE_TENANT_ROLE',
  'RAG_SINGLE_TENANT_ACTOR_ID', 'RAG_DEFAULT_TENANT_ID',
  'RAG_DEFAULT_CORPUS_ID', 'LANGCHAIN_TRACING_V2', 'RAG_ORDERED_CONTEXT_MODE',
  'RAG_MIROFISH_GRAPH_MODE', 'RAG_MIROFISH_GRAPH_STORE_ROOT',
  'RAG_GRAPH_MODE', 'RAG_GRAPH_BACKEND',
  'RAG_MIROFISH_GRAPH_DOCUMENT_ID', 'RAG_MIROFISH_GRAPH_DOCUMENT_VERSION',
  'RAG_MIROFISH_GRAPH_TRUST_LEVEL', 'RAG_MIROFISH_GRAPH_MULTI_INSTANCE',
  'RAG_MIROFISH_GRAPH_REQUIRE_SHARED_CONTROL_PLANE',
  'MILVUS_HYBRID_MODE', 'MILVUS_HYBRID_ENABLED',
  'RAG_HYBRID_PROBE_TIMEOUT_MS', 'RAG_HYBRID_SEARCH_TIMEOUT_MS',
  'RAG_ORDERED_CONTEXT_READ_TIMEOUT_MS',
  'RAG_PDF_VISUAL_MODE', 'RAG_PDF_VISUAL_MODEL',
  'RAG_PDF_VISUAL_STORE_ROOT', 'RAG_PDF_VISUAL_MULTI_INSTANCE',
  'RAG_PDF_VISUAL_REQUIRE_SHARED_CONTROL_PLANE',
  'RAG_DURABLE_ASK_MODE', 'RAG_DURABLE_WORKFLOW_STORE_ROOT',
  'RAG_DURABLE_WORKFLOW_INTEGRITY_KEY',
  'RAG_DURABLE_WORKFLOW_MULTI_INSTANCE',
  'RAG_DURABLE_WORKFLOW_REQUIRE_SHARED_CONTROL_PLANE',
  'RAG_DURABLE_WORKFLOW_CONTROL_PLANE',
  'RAG_DURABLE_WORKFLOW_LEASE_MS',
  'RAG_DURABLE_WORKFLOW_MAX_THREADS',
  'RAG_DURABLE_WORKFLOW_RESULT_MAX_ARTIFACTS',
  'RAG_AGENTIC_RUNTIME', 'RAG_AGENTIC_RETRIEVAL_MODE', 'RAG_AGENTIC_DECISION_MODE',
  'RAG_VECTOR_BACKEND',
  'RAG_UNIFIED_PUBLICATION_MODE',
  'RAG_SEMANTIC_ROUTER',
  'NEO4J_URI', 'NEO4J_USERNAME', 'NEO4J_PASSWORD',
];
const originalEnvironment = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]));
Object.assign(process.env, {
  RAG_ACCESS_MODE: 'single-tenant-token',
  RAG_SINGLE_TENANT_TOKEN: 'ask-route-token',
  RAG_SINGLE_TENANT_ROLE: 'owner',
  RAG_SINGLE_TENANT_ACTOR_ID: 'actor-a',
  RAG_DEFAULT_TENANT_ID: 'tenant-a',
  RAG_DEFAULT_CORPUS_ID: 'corpus-a',
  LANGCHAIN_TRACING_V2: 'false',
  RAG_SEMANTIC_ROUTER: 'off',
});
delete process.env.RAG_AGENTIC_RUNTIME;
delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
delete process.env.RAG_AGENTIC_DECISION_MODE;

const { setRerankFixture, getRerankCalls, getRerankInputs } = await import(rerankProviderStubUrl);
const { setOidcRouteActor } = await import(oidcRuntimeStubUrl);
const { prepareAskRequest } = await import('./prepared-request.ts');
const { NextRequest } = await import('next/server');
const { setAgenticFixture, getAgenticQuerySignals } = await import('@/lib/agentic-rag');
const {
  setScopedAgentFixture,
  getScopedAgentSignals,
  setScopedAgentPromptVersion,
} = await import('@/lib/rag/agents/scoped-retrieval-agent');
const {
  GET,
  PATCH,
  POST,
} = await import('./route.ts');
const {
  invokeGenerationWithDeadline,
  isOptionalKnowledgeGraphFailure,
  sanitizeDurableAskReplayValue,
  executePreparedAsk,
} = await import('./runtime.ts');
const { Neo4jOperationError } = await import('@/lib/neo4j/driver');
const { PostgresQueryError } = await import('@/lib/postgres/client');
const {
  setMilvusFixture,
  getMilvusSignals,
  getMilvusPendingProviderWork,
  releaseMilvusProviderWork,
} = await import('@/lib/milvus-client');
const {
  resetModelSignals,
  getModelSignals,
  setCreateLLMError,
  setModelAnswer,
  setModelStopReason,
  setModelStreamFixture,
} = await import('@/lib/model-config');
const { captureAskProviderUsage, readAskProviderUsage } = await import('@/lib/rag/core/provider-usage-observer');
const {
  FileMiroFishGraphArtifactStore,
  createMiroFishGraphArtifact,
  createMiroFishGraphDocumentVersion,
} = await import('@/lib/mirofish/graph-artifact-store');
const { FilePdfAssetStore } = await import('@/lib/rag/multimodal/pdf-asset-store');
const {
  buildPdfAssetManifest,
  sha256Hex: sha256PdfAsset,
} = await import('@/lib/rag/multimodal/pdf-asset-manifest');
const {
  beginVectorIngest,
  resetVectorIngestStateForTests,
} = await import('@/lib/rag/vector-ingest-state');

after(() => {
  resetVectorIngestStateForTests();
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('durable first POST diagnostic retains only the closed response fields and fixture counts', () => {
  assert.deepEqual(JSON.parse(formatDurableFirstPostDiagnostic({
    status: 503,
    body: { code: 'DURABLE_WORKFLOW_PAUSED', durable: { status: 'paused', replay: false } },
    milvusSignals: { connect: 1, search: 2 },
    modelSignals: { embed: 3, generate: 4 },
    scopedAgentCalls: 5,
  }).slice(DURABLE_FIRST_POST_DIAGNOSTIC_MARKER.length)), {
    caseTag: 'durable-agentic-replay-first-post/v1',
    site: 'first-post-status',
    status: 503,
    bodyCode: 'DURABLE_WORKFLOW_PAUSED',
    durableStatus: 'paused',
    durableReplay: false,
    milvusConnect: 1,
    milvusSearch: 2,
    modelEmbed: 3,
    modelGenerate: 4,
    scopedAgentCalls: 5,
  });
});

test('durable first POST diagnostic retains the disabled vector backend gate code', () => {
  const record = JSON.parse(formatDurableFirstPostDiagnostic({
    status: 503, body: { code: 'VECTOR_BACKEND_DISABLED' },
  }).slice(DURABLE_FIRST_POST_DIAGNOSTIC_MARKER.length));
  assert.equal(record.bodyCode, 'VECTOR_BACKEND_DISABLED');
});

test('durable first POST diagnostic masks unrecognized strings without serializing private fields', () => {
  const sentinel = 'PRIVATE_SYNTHETIC_FIRST_POST_SENTINEL';
  const output = formatDurableFirstPostDiagnostic({
    status: sentinel,
    body: {
      code: 'DURABLE_ASK_PRIVATE_SYNTHETIC_FIRST_POST_SENTINEL',
      durable: { status: sentinel, replay: sentinel },
      error: sentinel, message: sentinel, path: sentinel, headers: sentinel,
      query: sentinel, rawBody: sentinel,
    },
    milvusSignals: { connect: sentinel, search: sentinel },
    modelSignals: { embed: sentinel, generate: sentinel },
    scopedAgentCalls: sentinel,
  });
  assert.equal(output.includes(sentinel), false);
  const record = JSON.parse(output.slice(DURABLE_FIRST_POST_DIAGNOSTIC_MARKER.length));
  assert.equal(Object.values(record).slice(2).every(value => value === 'unknown'), true);
});

test('durable first POST diagnostic does not invoke root or nested accessors', () => {
  let reads = 0;
  const accessor = { enumerable: true, get() { reads += 1; return 'PRIVATE_SYNTHETIC_ACCESSOR'; } };
  const root = Object.defineProperties({}, Object.fromEntries([
    'status', 'body', 'milvusSignals', 'modelSignals', 'scopedAgentCalls',
  ].map(key => [key, accessor])));
  const body = Object.defineProperties({}, Object.fromEntries([
    'code', 'durable', 'error', 'message', 'path', 'headers', 'query', 'rawBody',
  ].map(key => [key, accessor])));
  const nested = Object.defineProperties({}, Object.fromEntries([
    'status', 'replay', 'connect', 'search', 'embed', 'generate', 'toJSON',
  ].map(key => [key, accessor])));
  const outputs = [
    formatDurableFirstPostDiagnostic(root),
    formatDurableFirstPostDiagnostic({ body, milvusSignals: nested, modelSignals: nested }),
    formatDurableFirstPostDiagnostic({ body: { durable: nested } }),
  ];
  assert.equal(reads, 0);
  assert.equal(outputs.every(output => !output.includes('PRIVATE_SYNTHETIC_ACCESSOR')), true);
});

test('durable first POST diagnostic rejects root nested and revoked proxies without executing traps', () => {
  let traps = 0;
  const proxy = new Proxy({}, {
    get() { traps += 1; return 'PRIVATE_SYNTHETIC_PROXY'; },
    getOwnPropertyDescriptor() { traps += 1; return undefined; },
    getPrototypeOf() { traps += 1; return null; },
    ownKeys() { traps += 1; return []; },
    has() { traps += 1; return false; },
  });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const outputs = [
    formatDurableFirstPostDiagnostic(proxy),
    formatDurableFirstPostDiagnostic(revoked.proxy),
    formatDurableFirstPostDiagnostic({ body: proxy, milvusSignals: proxy, modelSignals: proxy }),
    formatDurableFirstPostDiagnostic({ body: { durable: proxy }, scopedAgentCalls: proxy }),
    formatDurableFirstPostDiagnostic({ body: { code: proxy, durable: { status: proxy, replay: proxy } } }),
  ];
  assert.equal(traps, 0);
  assert.equal(outputs.every(output => !output.includes('PRIVATE_SYNTHETIC_PROXY')), true);
});

test('durable first POST diagnostic ignores inherited fields and does not coerce invalid numbers', () => {
  let conversions = 0;
  const coercible = {
    valueOf() { conversions += 1; return 503; },
    toString() { conversions += 1; return 'PRIVATE_SYNTHETIC_COERCION'; },
  };
  const inherited = Object.create({ status: 503, body: { code: 'DURABLE_WORKFLOW_PAUSED' } });
  for (const input of [undefined, null, inherited, {
    status: coercible,
    body: Object.create({ code: 'DURABLE_WORKFLOW_PAUSED', durable: { status: 'paused' } }),
    milvusSignals: { connect: coercible, search: Number.POSITIVE_INFINITY },
    modelSignals: { embed: -1, generate: 1.5 },
    scopedAgentCalls: Number.MAX_SAFE_INTEGER + 1,
  }]) {
    const record = JSON.parse(formatDurableFirstPostDiagnostic(input).slice(DURABLE_FIRST_POST_DIAGNOSTIC_MARKER.length));
    assert.equal(Object.values(record).slice(2).every(value => value === 'unknown'), true);
  }
  assert.equal(conversions, 0);
});

test('durable first POST diagnostic permits only finite durable statuses and boolean replay', () => {
  for (const status of ['pending', 'running', 'paused', 'completed', 'cancelled', 'failed']) {
    for (const replay of [false, true]) {
      const record = JSON.parse(formatDurableFirstPostDiagnostic({ body: { durable: { status, replay } } }).slice(DURABLE_FIRST_POST_DIAGNOSTIC_MARKER.length));
      assert.equal(record.durableStatus, status);
      assert.equal(record.durableReplay, replay);
    }
  }
});

test('durable first POST diagnostic parser accepts only the canonical formatter record', () => {
  const message = formatDurableFirstPostDiagnostic({
    status: 503, body: { code: 'DURABLE_WORKFLOW_PAUSED' },
    milvusSignals: { connect: 1, search: 1 },
    modelSignals: { embed: 1, generate: 0 }, scopedAgentCalls: 0,
  });
  assert.deepEqual(parseDurableFirstPostDiagnosticMessage(message), {
    caseTag: 'durable-agentic-replay-first-post/v1', site: 'first-post-status',
    status: 503, bodyCode: 'DURABLE_WORKFLOW_PAUSED', durableStatus: 'unknown',
    durableReplay: 'unknown', milvusConnect: 1, milvusSearch: 1,
    modelEmbed: 1, modelGenerate: 0, scopedAgentCalls: 0,
  });
});

test('durable first POST diagnostic parser rejects unknown keys values duplicate keys and malformed messages', () => {
  const message = formatDurableFirstPostDiagnostic({});
  const sentinel = 'PRIVATE_SYNTHETIC_PARSER_SENTINEL';
  for (const candidate of [
    '', 'not-json', DURABLE_FIRST_POST_DIAGNOSTIC_MARKER + 'null',
    message.slice(1), message + ' ', 'prefix ' + message,
    message.replace('durable-agentic-replay-first-post/v1', sentinel),
    message.replace('first-post-status', sentinel),
    message.replace('"status":"unknown"', '"status":600'),
    message.replace('"bodyCode":"unknown"', '"bodyCode":"' + sentinel + '"'),
    message.replace('"durableStatus":"unknown"', '"durableStatus":"' + sentinel + '"'),
    message.replace('"durableReplay":"unknown"', '"durableReplay":1'),
    message.replace('"milvusConnect":"unknown"', '"milvusConnect":-1'),
    message.replace('"modelEmbed":"unknown"', '"modelEmbed":1.5'),
    message.replace('"scopedAgentCalls":"unknown"', '"scopedAgentCalls":9007199254740992'),
    message.slice(0, -1) + ',"message":"' + sentinel + '"}',
    message.slice(0, -1) + ',"status":"unknown"}',
    message.slice(0, -1) + ',"__proto__":{"message":"' + sentinel + '"}}',
    DURABLE_FIRST_POST_DIAGNOSTIC_MARKER + ' '.repeat(4096),
  ]) {
    assert.equal(parseDurableFirstPostDiagnosticMessage(candidate) === null, true);
  }
});

test('durable first POST diagnostic parser rejects nonstrings without invoking coercion or proxy traps', () => {
  let hooks = 0;
  const boxed = new String('PRIVATE_SYNTHETIC_BOXED_MESSAGE');
  boxed.toString = () => { hooks += 1; return ''; };
  const proxy = new Proxy({}, {
    get() { hooks += 1; return ''; },
    getOwnPropertyDescriptor() { hooks += 1; return undefined; },
    getPrototypeOf() { hooks += 1; return null; },
    ownKeys() { hooks += 1; return []; },
  });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const value of [undefined, null, 503, false, boxed, proxy, revoked.proxy]) {
    assert.equal(parseDurableFirstPostDiagnosticMessage(value) === null, true);
  }
  assert.equal(hooks, 0);
});

test('POST normal and Agentic answers bind generation-owned transport signals and output budgets', async t => {
  t.after(() => { setScopedAgentFixture(undefined); resetModelSignals(); });
  for (const useAgenticRAG of [false, true]) {
    resetVectorIngestStateForTests();
    setMilvusFixture({ searchResults: [denseResult()] });
    setScopedAgentFixture({ answer: 'grounded answer' });
    resetModelSignals();
    const response = await POST(milvusAskRequest('请总结文档中的主要结论', { useAgenticRAG }));
    assert.equal(response.status, 200);
    const bindings = globalThis.askModelTransportBindings;
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].options.maxTokens, 1024);
    assert.ok(bindings[0].options.requestSignal instanceof AbortSignal);
    const invokeSignal = useAgenticRAG ? getScopedAgentSignals()[0].signal : bindings[0].invokeSignal;
    assert.equal(bindings[0].options.requestSignal, invokeSignal);
  }
});

test('POST local-dev dense retrieval skips collection statistics and reports the total as unknown', async t => {
  const previousMode = process.env.RAG_ACCESS_MODE;
  const previousNodeEnv = process.env.NODE_ENV;
  t.after(() => {
    if (previousMode === undefined) delete process.env.RAG_ACCESS_MODE;
    else process.env.RAG_ACCESS_MODE = previousMode;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    setMilvusFixture({});
    resetModelSignals();
  });
  process.env.RAG_ACCESS_MODE = 'local-dev';
  process.env.NODE_ENV = 'test';
  resetVectorIngestStateForTests();
  setMilvusFixture({ searchResults: [denseResult()], statisticsError: 'statistics must not block an answer' });
  resetModelSignals();
  const response = await POST(milvusAskRequest('请总结文档中的主要结论'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(getMilvusSignals().stats, 0);
  assert.equal(getMilvusSignals().search, 1);
  assert.equal(body.evidence.length, 1);
  assert.equal(body.retrievalDetails.totalDocuments, null);
  assert.equal(body.retrievalDetails.totalDocumentsStatus, 'not-collected');
  assert.equal(Object.hasOwn(body.retrievalDetails, 'milvusStats'), false);
});

test('POST isolated dense retrieval preserves its existing scoped result count without statistics', async t => {
  t.after(() => { setMilvusFixture({}); resetModelSignals(); });
  resetVectorIngestStateForTests();
  setMilvusFixture({ searchResults: [denseResult()], statisticsError: 'global statistics are forbidden' });
  resetModelSignals();
  const response = await POST(milvusAskRequest('请总结文档中的主要结论'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(getMilvusSignals().stats, 0);
  assert.equal(body.retrievalDetails.totalDocuments, 1);
  assert.equal(body.retrievalDetails.totalDocumentsStatus, undefined);
});

test('POST never presents a token-limited answer as completed success', async t => {
  t.after(() => resetModelSignals());
  resetVectorIngestStateForTests();
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  setModelStopReason('length');
  const response = await POST(milvusAskRequest('请总结文档中的主要结论'));
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.equal(body.code, 'RAG_GENERATION_OUTPUT_LIMIT');
  assert.equal(body.success, false);
  assert.equal(body.answer, undefined);
});

test('POST ordinary SSE waits for output validation before publishing answer text and meters one generation', async t => {
  t.after(() => resetModelSignals());
  resetVectorIngestStateForTests();
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  let finish;
  const completed = new Promise(resolve => { finish = resolve; });
  let firstChunk;
  const produced = new Promise(resolve => { firstChunk = resolve; });
  t.after(() => finish());
  setModelStreamFixture(async function* () {
    yield new AIMessageChunk({ content: '', additional_kwargs: { reasoning_content: 'PRIVATE_REASONING' } });
    yield new AIMessageChunk({ content: '真实增量' });
    firstChunk();
    await completed;
    yield new AIMessageChunk({ content: '回答。', response_metadata: { done_reason: 'stop' },
      usage_metadata: { input_tokens: 9, output_tokens: 3, total_tokens: 12 } });
  });
  let body = '';
  const response = await captureAskProviderUsage(async () => {
    const request = milvusAskRequest('请总结文档中的主要结论');
    request.headers.set('accept', 'text/event-stream');
    const response = await POST(request);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (!body.includes('event: status')) {
      const next = await reader.read(); assert.equal(next.done, false);
      body += decoder.decode(next.value, { stream: true });
    }
    await produced;
    assert.doesNotMatch(body, /真实增量|event: answer_delta/);
    assert.doesNotMatch(body, /event: result/);
    finish();
    for (;;) { const next = await reader.read(); if (next.done) break; body += decoder.decode(next.value, { stream: true }); }
    reader.releaseLock();
    return response;
  });
  assert.doesNotMatch(body, /PRIVATE_REASONING/);
  assert.match(body, /event: answer_delta/);
  assert.match(body, /"answer":"真实增量回答。"/);
  assert.equal(getModelSignals().stream, 1);
  assert.equal(getModelSignals().generate, 1);
  assert.equal(globalThis.askModelTransportBindings[0].streamSignal,
    globalThis.askModelTransportBindings[0].options.requestSignal);
  const usage = readAskProviderUsage(response);
  assert.equal(usage.calls.generation, 1);
  assert.deepEqual(usage.tokens, { measurement: 'provider', inputTokens: 9, outputTokens: 3 });
});

test('POST rejects malformed answer presentation before success or SSE answer drafts, including Agent results', async t => {
  t.after(()=>{resetModelSignals();setScopedAgentFixture(undefined);});
  resetVectorIngestStateForTests();setMilvusFixture({searchResults:[denseResult()]});
  for(const answer of ['PRIVATE_BAD 事实[1] (score: 0.9998)。','PRIVATE_BAD 事实。\n\n引用：[1]']){
    for(const useAgenticRAG of [false,true]){
      resetModelSignals();setModelAnswer(answer);setScopedAgentFixture({answer});
      const response=await POST(milvusAskRequest('请总结主要结论',{useAgenticRAG}));
      const body=await response.json();assert.equal(response.status,502);assert.equal(body.code,'RAG_ANSWER_PRESENTATION_INVALID');
      assert.equal(body.answer,undefined);assert.ok(!JSON.stringify(body).includes('PRIVATE_BAD'));
      assert.ok(getModelSignals().prompts.every(prompt=>!prompt.includes('(score:')));
    }
    resetModelSignals();setModelAnswer(answer);
    const request=milvusAskRequest('请总结主要结论');request.headers.set('accept','text/event-stream');
    const text=await(await POST(request)).text();
    assert.match(text,/RAG_ANSWER_PRESENTATION_INVALID/);assert.doesNotMatch(text,/event: answer_delta|event: result|PRIVATE_BAD/);
  }
});

test('POST single judgments render verified quotes, retain one model call and fail safely for bad decisions',async t=>{
  t.after(()=>resetModelSignals());resetVectorIngestStateForTests();resetModelSignals();
  const fact='该部族始终在甲城附近活动。';setMilvusFixture({searchResults:[{...denseResult(),content:fact,metadata:{...denseResult().metadata,startOffset:0,endOffset:fact.length}}]});
  globalThis.askJudgmentFixture={verdict:'yes',sentences:['1:1']};
  const response=await POST(milvusAskRequest('该部族是否在甲城附近活动？'));
  const body=await response.json();assert.equal(response.status,200);assert.equal(body.answer,'是。\n\n原文：“'+fact+'”[1]');
  assert.equal(getModelSignals().generate,1);assert.equal(getModelSignals().stream??0,0);
  assert.equal(globalThis.askModelTransportBindings[0].invokeSignal,globalThis.askModelTransportBindings[0].options.requestSignal);
  globalThis.askJudgmentFixture={verdict:'yes',sentences:['PRIVATE_INVENTED']};
  const rejected=await POST(milvusAskRequest('该部族是否在甲城附近活动？'));
  assert.equal(rejected.status,502);const invalid=await rejected.json();assert.equal(invalid.code,'RAG_JUDGMENT_DECISION_INVALID');
  assert.equal(invalid.answer,undefined);assert.ok(!JSON.stringify(invalid).includes('PRIVATE_INVENTED'));
  const request=milvusAskRequest('该部族是否在甲城附近活动？');request.headers.set('accept','text/event-stream');
  const text=await(await POST(request)).text();assert.match(text,/RAG_JUDGMENT_DECISION_INVALID/);
  assert.doesNotMatch(text,/event: answer_delta|event: result|PRIVATE_INVENTED/);
  globalThis.askJudgmentFixture={verdict:'yes',sentences:['1:1']};setModelStopReason('length');
  const limited=await POST(milvusAskRequest('该部族是否在甲城附近活动？'));assert.equal(limited.status,502);
  assert.equal((await limited.json()).code,'RAG_GENERATION_OUTPUT_LIMIT');
});

test('POST streamed length termination sends a failed final envelope without answer drafts', async t => {
  t.after(() => resetModelSignals());
  resetVectorIngestStateForTests();
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals(); setModelStopReason('length');
  const request = milvusAskRequest('请总结文档中的主要结论');
  request.headers.set('accept', 'text/event-stream');
  const body = await (await POST(request)).text();
  assert.doesNotMatch(body, /event: answer_delta/);
  assert.match(body, /event: error/);
  assert.match(body, /"status":502/);
  assert.match(body, /RAG_GENERATION_OUTPUT_LIMIT/);
  assert.doesNotMatch(body, /event: result/);
  assert.doesNotMatch(body, /"answer":/);
  assert.equal(getModelSignals().stream, 1);
});

test('POST comparison SSE keeps structured selection private and streams only the final answer', async t => {
  t.after(() => resetModelSignals());
  resetVectorIngestStateForTests();
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  const request = milvusAskRequest('比较文档中的两种方法有什么不同');
  request.headers.set('accept', 'text/event-stream');
  const body = await (await POST(request)).text();
  assert.match(body, /event: answer_delta/);
  assert.match(body, /event: result/);
  assert.doesNotMatch(body, /"coverage"|"evidenceNumbers"/);
  assert.equal(getModelSignals().stream, 1);
  assert.deepEqual(globalThis.askModelTransportBindings.map(item => item.options.maxTokens), [1024, 128]);
});

test('POST Responses output limit retains the explicit 502 error with or without partial text', async t => {
  t.after(() => resetModelSignals());
  resetVectorIngestStateForTests();
  for (const text of ['partial Responses answer', '']) {
    setMilvusFixture({ searchResults: [denseResult()] });
    resetModelSignals();
    setModelStreamFixture(async function* () {
      yield new AIMessageChunk({ content: [{ type: 'text', text, index: 0 }] });
      yield new AIMessageChunk({ content: [], response_metadata: { model_provider: 'openai',
        status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
        usage_metadata: { input_tokens: 9, output_tokens: 1024, total_tokens: 1033 } });
    });
    const request = milvusAskRequest('请总结文档中的主要结论');
    request.headers.set('accept', 'text/event-stream');
    const body = await (await POST(request)).text();
    assert.match(body, /event: error/);
    assert.match(body, /"status":502/);
    assert.match(body, /RAG_GENERATION_OUTPUT_LIMIT/);
    assert.doesNotMatch(body, /event: result/);
    assert.doesNotMatch(body, /"answer":/);
  }
});

test('POST comparison coverage uses a separate bounded model and rejects truncated decisions', async t => {
  t.after(() => resetModelSignals());
  resetVectorIngestStateForTests();
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  setModelStopReason('length');
  const response = await POST(milvusAskRequest('比较文档中的两种方法有什么不同'));
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'RAG_GENERATION_OUTPUT_LIMIT');
  assert.equal(getModelSignals().generate, 0, 'a truncated decision must never start answer generation');
  assert.deepEqual(globalThis.askModelTransportBindings.map(item => item.options.maxTokens), [1024, 128]);
});

test('POST answers a greeting without vector or model work and returns public processing stages', async () => {
  resetVectorIngestStateForTests();
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('你好'));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.conversationMode, 'direct');
  assert.match(body.answer, /知识库助手/);
  assert.equal(body.processing.mode, 'direct');
  assert.equal(body.processing.retrievalSkipped, true);
  assert.deepEqual(body.evidence, []);
  assert.equal(body.retrievalDetails, undefined);
  assert.equal(getMilvusSignals().connect, 0);
  assert.equal(getMilvusSignals().search, 0);
  assert.equal(getModelSignals().embed, 0);
  assert.equal(getModelSignals().generate, 0);
});

test('POST answers identity and clock questions without loading the selected local model', async () => {
  for (const question of ['介绍你自己', '今天的日期', '今天的时间', '现在几点',
    '麻烦告诉我现在是啥时间，谢谢', '今天星期几', '明天几号', '东京现在几点',
    '3+2*4是多少', '你用的是什么模型', '今天上海天气怎么样',
    '你好，请问今天几号，现在几点']) {
    resetVectorIngestStateForTests();
    setMilvusFixture({ searchResults: [denseResult()] });
    resetModelSignals();
    const response = await POST(milvusAskRequest(question));
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.conversationMode, 'direct');
    assert.equal(body.modelUsage.llm, false);
    assert.equal(body.processing.retrievalSkipped, true);
    assert.equal(body.routing.route, 'direct');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(getModelSignals().generate, 0);
    assert.equal(getModelSignals().embed, 0);
    assert.equal(getMilvusSignals().search, 0);
  }
});

test('POST answers the selected model from validated runtime selection instead of model self-description', async () => {
  resetModelSignals();
  const response = await POST(milvusAskRequest('你用的是什么模型'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.match(body.answer, /llama3.1/);
  assert.deepEqual(body.answerSources, ['runtime-config']);
  assert.equal(getModelSignals().generate, 0);
});

test('POST authenticates direct tool requests before returning runtime or clock information', async () => {
  resetModelSignals();
  const request = milvusAskRequest('你用的是什么模型');
  request.headers.delete('authorization');
  const response = await POST(request);
  assert.equal(response.status, 401);
  assert.equal(getModelSignals().generate, 0);
});

test('POST direct tools work while vector search is disabled even with Agentic mode selected', async () => {
  process.env.RAG_VECTOR_BACKEND = 'disabled';
  resetModelSignals();
  setMilvusFixture({ searchResults: [] });
  try {
    const response = await POST(milvusAskRequest('今天星期几，3+2是多少', { useAgenticRAG: true }));
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.processing.retrievalSkipped, true);
    assert.equal(getModelSignals().generate, 0);
    assert.equal(getMilvusSignals().connect, 0);
    assert.equal(getScopedAgentSignals().length, 0);
  } finally { delete process.env.RAG_VECTOR_BACKEND; }
});

test('POST preserves knowledge work when a clock question includes document scope', async () => {
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  const response = await POST(milvusAskRequest('今天几号，并总结文档中的主要结论'));
  assert.equal(response.status, 200);
  assert.equal(getModelSignals().generate, 1);
  assert.equal(getMilvusSignals().search, 1);
});

test('unified publication blocks knowledge retrieval but preserves authenticated direct answers', async () => {
  for (const mode of ['active', 'invalid', '']) {
    process.env.RAG_UNIFIED_PUBLICATION_MODE = mode;
    setMilvusFixture({ searchResults: [denseResult()] });
    resetModelSignals();
    try {
      const request = milvusAskRequest('请总结文档中的主要结论');
      const denied = milvusAskRequest('请总结文档中的主要结论');
      denied.headers.delete('authorization');
      assert.equal((await POST(denied)).status, 401);
      const response = await POST(request);
      const body = await response.json();
      assert.equal(response.status, 503);
      assert.equal(body.code, 'PUBLICATION_READ_UNAVAILABLE');
      assert.equal(getMilvusSignals().connect, 0);
      assert.equal(getMilvusSignals().search, 0);
      assert.equal(getModelSignals().embed, 0);
      assert.equal(getModelSignals().generate, 0);
      const direct = await POST(milvusAskRequest('你好'));
      assert.equal(direct.status, 200);
      assert.equal((await direct.json()).conversationMode, 'direct');
    } finally { delete process.env.RAG_UNIFIED_PUBLICATION_MODE; }
  }
});

test('unified publication blocks legacy durable result reads and recovery', async () => {
  process.env.RAG_UNIFIED_PUBLICATION_MODE = 'active';
  try {
    const unauthorized = durableAskStatusRequest('example-key', { includeResult: true, threadId: 'example-thread' });
    unauthorized.headers.delete('authorization');
    assert.equal((await GET(unauthorized)).status, 401);
    const result = await GET(durableAskStatusRequest('example-key', { includeResult: true, threadId: 'example-thread' }));
    assert.equal(result.status, 503);
    assert.equal((await result.json()).code, 'PUBLICATION_READ_UNAVAILABLE');
    const recover = await PATCH(durableAskManagementRequest({ action: 'recover', threadId: 'example-thread',
      expectedRevision: 1, expectedGenerationId: 'generation-1' }));
    assert.equal(recover.status, 503);
    assert.equal((await recover.json()).code, 'PUBLICATION_READ_UNAVAILABLE');
  } finally { delete process.env.RAG_UNIFIED_PUBLICATION_MODE; }
});

test('OIDC rejects durable POST before model, retrieval or durable filesystem work', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  useOidcRoute(t);
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  const request = durableMilvusAskRequest('private OIDC durable question', 'oidc-durable-disabled');
  request.headers.set('authorization', 'Bearer oidc-route-token');
  const response = await POST(request);
  assert.equal(response.status, 422);
  assert.equal((await response.json()).code, 'OIDC_DURABLE_UNSUPPORTED');
  assert.equal(getModelSignals().embed, 0);
  assert.equal(getModelSignals().generate, 0);
  assert.equal(getMilvusSignals().connect, 0);
  assert.equal(existsSync(runtime.root), false);
});

test('OIDC executor defense rejects durable prepared input before provider or storage work', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  useOidcRoute(t);
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  const request = milvusAskRequest('private OIDC durable executor question');
  request.headers.set('authorization', 'Bearer oidc-route-token');
  const prepared = await prepareAskRequest(request, 'oidc-prepared-defense');
  const response = await executePreparedAsk(request, {
    ...prepared, input: { ...prepared.input, executionMode: 'durable' },
  });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).code, 'OIDC_DURABLE_UNSUPPORTED');
  assert.equal(getModelSignals().embed, 0);
  assert.equal(getModelSignals().generate, 0);
  assert.equal(getMilvusSignals().connect, 0);
  assert.equal(existsSync(runtime.root), false);
});

test('OIDC blocks every legacy durable read and management action for an authorized administrator', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  useOidcRoute(t);
  setMilvusFixture({ searchResults: [] });
  resetModelSignals();
  const unauthorized = durableAskStatusRequest('oidc-read-key', { includeResult: true, threadId: 'another-actor-thread' });
  unauthorized.headers.delete('authorization');
  assert.equal((await GET(unauthorized)).status, 401);
  for (const includeResult of [false, true]) {
    const request = durableAskStatusRequest('oidc-read-key', { includeResult, threadId: 'another-actor-thread' });
    request.headers.set('authorization', 'Bearer oidc-route-token');
    const response = await GET(request);
    assert.equal(response.status, 410);
    assert.equal((await response.json()).code, 'OIDC_DURABLE_UNSUPPORTED');
  }
  for (const action of ['recover', 'cancel', 'delete']) {
    const request = durableAskManagementRequest({ action, threadId: 'another-actor-thread', expectedRevision: 1, expectedGenerationId: 'generation-1' });
    request.headers.set('authorization', 'Bearer oidc-route-token');
    const response = await PATCH(request);
    assert.equal(response.status, 410);
    assert.equal((await response.json()).code, 'OIDC_DURABLE_UNSUPPORTED');
  }
  assert.equal(existsSync(runtime.root), false);
  assert.equal(getModelSignals().embed, 0);
  assert.equal(getModelSignals().generate, 0);
  assert.equal(getMilvusSignals().connect, 0);
});

test('OIDC synchronous Ask partitions context and answer cache identities by authenticated actor', async t => {
  useOidcRoute(t);
  const bodies = [];
  for (const actor of ['oidc-actor-a', 'oidc-actor-a', 'oidc-actor-b']) {
    setOidcRouteActor(actor);
    setMilvusFixture({ searchResults: [denseResult()] });
    resetModelSignals();
    const request = milvusAskRequest('same question and evidence for two principals');
    request.headers.set('authorization', 'Bearer oidc-route-token');
    request.headers.set('x-rag-actor-id', 'forged-client-actor');
    const response = await POST(request);
    assert.equal(response.status, 200);
    bodies.push(await response.json());
  }
  assert.deepEqual(bodies[0].cacheIdentity, bodies[1].cacheIdentity);
  assert.notEqual(bodies[0].cacheIdentity.context, bodies[2].cacheIdentity.context);
  assert.notEqual(bodies[0].cacheIdentity.answer, bodies[2].cacheIdentity.answer);
});

test('unified publication rejects retrieval before Ollama embedding warmup', async () => {
  const previousProvider = process.env.EMBEDDING_PROVIDER;
  process.env.EMBEDDING_PROVIDER = 'ollama';
  process.env.RAG_UNIFIED_PUBLICATION_MODE = 'active';
  globalThis.unifiedPublicationWarmCalls = 0;
  try {
    const response = await POST(milvusAskRequest('请总结文档中的主要结论'));
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'PUBLICATION_READ_UNAVAILABLE');
    assert.equal(globalThis.unifiedPublicationWarmCalls, 0);
  } finally {
    if (previousProvider === undefined) delete process.env.EMBEDDING_PROVIDER;
    else process.env.EMBEDDING_PROVIDER = previousProvider;
    delete process.env.RAG_UNIFIED_PUBLICATION_MODE;
    delete globalThis.unifiedPublicationWarmCalls;
  }
});

test('POST does not treat a greeting-prefixed knowledge question as direct chat', async () => {
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('你好，请总结文档中的主要结论'));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.conversationMode, undefined);
  assert.equal(getMilvusSignals().search, 1);
  assert.equal(getModelSignals().generate, 1);
});

test('POST rejects immediately while vector ingestion is active', async () => {
  resetVectorIngestStateForTests();
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  const lease = beginVectorIngest({
    operationId: 'private-ingest-request',
    collectionName: 'rag_documents',
    stage: 'embedding',
  });

  try {
    const response = await POST(askRequest());
    const body = await response.json();

    assert.equal(response.status, 503);
    assert.equal(body.success, false);
    assert.equal(body.code, 'RAG_INDEX_BUILDING');
    assert.equal(response.headers.get('retry-after'), '2');
    assert.equal(getMilvusSignals().connect, 0);
    assert.equal(getMilvusSignals().search, 0);
    assert.equal(getScopedAgentSignals().length, 0);
  } finally {
    lease.release();
    resetVectorIngestStateForTests();
  }
});

test('POST executes the authenticated agentic policy through createAgent', async () => {
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ answer: 'scoped answer' });

  const response = await POST(askRequest(undefined, { sessionId: 'agent-thread' }));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.answer, 'scoped answer');
  assert.equal(body.processing.mode, 'rag');
  assert.equal(body.processing.retrievalSkipped, false);
  assert.deepEqual(
    body.processing.steps.map(step => step.id),
    ['route', 'retrieve', 'rerank', 'generate']
  );
  assert.equal(body.evidence[0].tenantId, 'tenant-a');
  assert.equal(body.evidence[0].corpusId, 'corpus-a');
  assert.equal(response.headers.get('x-rag-policy'), 'agentic');
  assert.equal(response.headers.get('x-rag-status'), 'completed');
  assert.equal(response.headers.get('x-rag-trace-id'), body.traceId);
  assert.equal(body.agent.runtime, 'langchain-create-agent-v1');
  assert.equal(body.agent.toolCallCount, 1);
  assert.deepEqual(body.agent.servedEvidenceIds, ['dense-a']);
  assert.equal(body.workflow.runtime, 'langchain-create-agent-v1');
  assert.deepEqual(
    body.workflow.steps.map(step => [step.step, step.status]),
    [
      ['retrieve_original', 'completed'],
      ['agent_model_request_tool', 'completed'],
      ['read_scoped_rag_context', 'completed'],
      ['agent_model_answer', 'completed'],
    ]
  );
  assert.equal(body.workflow.retryCount, 0);
  assert.equal(body.queryAnalysis.analysisMode, 'canonical-create-agent');
  assert.equal(body.queryAnalysis.originalQuery, 'What is scoped?');
  assert.equal(typeof body.queryAnalysis.confidence, 'number');
  assert.equal(typeof body.queryAnalysis.quality.queryQualityScore, 'number');
  assert.equal(body.queryAnalysis.rewrittenQuery, undefined);
  assert.equal(body.queryAnalysis.needsRetrieval, undefined);
  assert.equal(body.retrievalDetails.quality, undefined);
  assert.equal(body.retrievalDetails.selfReflection, undefined);
  assert.equal(body.hallucinationCheck, undefined);
  assert.equal(getMilvusSignals().search, 1);
  const querySignals = getScopedAgentSignals();
  assert.equal(querySignals.length, 1);
  assert.equal(querySignals[0].signal instanceof AbortSignal, true);
  assert.equal(querySignals[0].signal.aborted, false);
  assert.equal(querySignals[0].threadId, 'agent-thread');
  assert.deepEqual(querySignals[0].includedEvidenceIds, ['dense-a']);
});

function scopedDiagnosticsFixture() {
  return {
    version: 'scoped-agent-diagnostics-v1',
    modelResponseCount: 2,
    usage: {
      measurement: 'provider',
      measuredModelResponses: 2,
      inputTokenCount: 120,
      outputTokenCount: 24,
    },
    citations: {
      validation: 'reference-only',
      status: 'valid',
      citationCount: 1,
      invalidCitationCount: 0,
      citedEvidenceIds: ['dense-a'],
    },
  };
}

test('POST exposes citation integrity and measured usage without changing answers', async () => {
  for (const status of ['valid', 'missing', 'invalid']) {
    setMilvusFixture({ searchResults: [denseResult()] });
    const diagnostics = scopedDiagnosticsFixture();
    diagnostics.citations.status = status;
    diagnostics.citations.citationCount = status === 'missing' ? 0 : 1;
    diagnostics.citations.invalidCitationCount = status === 'invalid' ? 1 : 0;
    diagnostics.citations.citedEvidenceIds = status === 'valid' ? ['dense-a'] : [];
    setScopedAgentFixture({ answer: 'observed answer', diagnostics });

    const response = await POST(askRequest());
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.answer, 'observed answer');
    assert.deepEqual(body.agent.diagnostics, diagnostics);
    assert.deepEqual(body.retrievalDetails.generation.diagnostics, diagnostics);
    assert.equal(body.agent.messages, undefined);
    assert.equal(body.agent.diagnostics.prompt, undefined);
  }
});

test('POST binds the agent answer cache to its prompt version', async t => {
  t.after(() => setScopedAgentPromptVersion('scoped-rag-answer-v2'));
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ answer: 'scoped answer' });
  const first = await (await POST(askRequest())).json();

  setScopedAgentPromptVersion('scoped-rag-answer-next-fixture');
  const next = await (await POST(askRequest())).json();
  assert.equal(first.cacheIdentity.context, next.cacheIdentity.context);
  assert.notEqual(first.cacheIdentity.answer, next.cacheIdentity.answer);
});

test('POST reranks canonical candidates and falls back without modifying their identity', async t => {
  t.after(() => setRerankFixture());
  const first = denseResult();
  const second = { ...denseResult(), id: 'dense-b', content: 'SECOND_FACT' };
  setRerankFixture({ configured: true });
  setMilvusFixture({ searchResults: [first, second] });
  setScopedAgentFixture({ answer: 'reranked' });
  const ranked = await (await POST(askRequest())).json();
  assert.deepEqual(ranked.evidence.map(item => item.id), ['dense-b', 'dense-a']);
  assert.deepEqual(ranked.agent.servedEvidenceIds, ['dense-b', 'dense-a']);
  assert.equal(ranked.retrievalDetails.rerank.applied, true);
  assert.deepEqual(ranked.retrievalDetails.diagnostics.rows.map(row => [
    row.evidenceId, row.beforeRerankRank, row.afterRerankRank, row.inContext,
  ]), [['dense-b', 2, 1, true], ['dense-a', 1, 2, true]]);
  assert.equal(ranked.retrievalDetails.diagnostics.qualityMeasurement, 'unmeasured');
  assert.equal(getRerankCalls(), 1);

  setRerankFixture({ configured: true, fail: true });
  const fallback = await (await POST(askRequest())).json();
  assert.deepEqual(fallback.evidence.map(item => item.id), ['dense-a', 'dense-b']);
  assert.equal(fallback.retrievalDetails.rerank.applied, false);
  assert.ok(fallback.retrievalDetails.diagnostics.rows.every(row => row.beforeRerankRank === undefined && row.afterRerankRank === undefined));
  assert.notEqual(ranked.cacheIdentity.answer, fallback.cacheIdentity.answer);

  setRerankFixture({ configured: true });
  await POST(askRequest(undefined, { enableReranking: false }));
  assert.equal(getRerankCalls(), 0);
});

test('POST bounded decision mode defaults to structured and isolates native rollback caches', async t => {
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'bounded';
  t.after(() => {
    delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
    delete process.env.RAG_AGENTIC_DECISION_MODE;
  });
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ answer: 'same answer [1]', answerDisposition: 'answer' });
  const structuredResponse = await POST(askRequest());
  const structured = await structuredResponse.json();
  assert.equal(structuredResponse.status, 200);
  assert.equal(getScopedAgentSignals()[0].decisionMode, 'structured');
  assert.equal(structured.agent.decisionMode, 'structured');
  assert.equal(structured.agent.answerDisposition, 'answer');
  assert.equal(structured.retrievalDetails.generation.decisionMode, 'structured');
  assert.equal(structured.retrievalDetails.generation.answerDisposition, 'answer');

  process.env.RAG_AGENTIC_DECISION_MODE = 'native-tools';
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ answer: 'same answer [1]' });
  const nativeResponse = await POST(askRequest());
  const native = await nativeResponse.json();
  assert.equal(nativeResponse.status, 200);
  assert.equal(getScopedAgentSignals()[0].decisionMode, 'native-tools');
  assert.equal(native.agent.decisionMode, 'native-tools');
  assert.equal(native.agent.answerDisposition, undefined);
  assert.notEqual(native.cacheIdentity.context, structured.cacheIdentity.context);
  assert.notEqual(native.cacheIdentity.answer, structured.cacheIdentity.answer);
});

test('POST rejects invalid bounded decision mode before retrieval or model work', async t => {
  t.mock.method(console, 'error', () => {});
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'bounded';
  process.env.RAG_AGENTIC_DECISION_MODE = 'unsupported-decision';
  t.after(() => {
    delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
    delete process.env.RAG_AGENTIC_DECISION_MODE;
  });
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ answer: 'must not run' });
  const response = await POST(askRequest());
  assert.equal(response.status, 502);
  assert.equal(getMilvusSignals().search, 0);
  assert.equal(getScopedAgentSignals().length, 0);
});

test('POST snapshot ignores bounded decision mode configuration and preserves cache identity', async t => {
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'snapshot';
  t.after(() => {
    delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
    delete process.env.RAG_AGENTIC_DECISION_MODE;
  });
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ answer: 'snapshot [1]' });
  const baseline = await (await POST(askRequest())).json();
  process.env.RAG_AGENTIC_DECISION_MODE = 'unsupported-bounded-only-setting';
  const response = await POST(askRequest());
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(getScopedAgentSignals().at(-1).decisionMode, undefined);
  assert.equal(body.agent.decisionMode, undefined);
  assert.deepEqual(body.cacheIdentity, baseline.cacheIdentity);
});

test('POST bounded projection omits invalid answer disposition text', async t => {
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'bounded';
  t.after(() => { delete process.env.RAG_AGENTIC_RETRIEVAL_MODE; });
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ answer: 'safe answer [1]', answerDisposition: 'PRIVATE_DECISION_REASON' });
  const response = await POST(askRequest());
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.agent.answerDisposition, undefined);
  assert.equal(body.retrievalDetails.generation.answerDisposition, undefined);
  assert.equal(JSON.stringify(body).includes('PRIVATE_DECISION_REASON'), false);
});

test('POST bounded agent searches within the original scope and binds final evidence to context/cache', async t => {
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'bounded';
  t.after(() => { delete process.env.RAG_AGENTIC_RETRIEVAL_MODE; });
  const first = denseResult();
  const extra = { ...denseResult(), id: 'followup-b', content: 'FOLLOWUP_FACT' };
  setMilvusFixture({ searchResults: [first] });
  setScopedAgentFixture({ answer: 'initial' });
  const baseline = await (await POST(askRequest())).json();

  setMilvusFixture({ searchResultsByCall: [[first], [extra]] });
  setScopedAgentFixture({ answer: 'initial and followup [1][2]', followupQuery: 'Expanded related fact' });
  resetModelSignals();
  const response = await POST(askRequest());
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body.agent.servedEvidenceIds, ['dense-a', 'followup-b']);
  assert.deepEqual(body.evidence.map(item => item.id), body.agent.servedEvidenceIds);
  assert.equal(body.agent.searchCallCount, 1);
  assert.equal(body.agent.retrievalMode, 'bounded');
  const searchRequests = getMilvusSignals().searchRequests;
  assert.deepEqual(searchRequests[1].options, searchRequests[0].options);
  assert.match(searchRequests[1].options.filter, /tenant_id/);
  assert.equal(searchRequests[1].topK, searchRequests[0].topK);
  assert.equal(getModelSignals().embeddedQueries.length, 2);
  assert.equal(getModelSignals().embeddedQueries[1], 'Expanded related fact');
  assert.match(body.context, /FOLLOWUP_FACT/);
  assert.equal(getMilvusSignals().search, 2);
  assert.equal(body.laneExecutions.some(lane => lane.laneId === 'agentic-followup-1'), true);
  assert.notEqual(body.cacheIdentity.context, baseline.cacheIdentity.context);
  assert.notEqual(body.cacheIdentity.answer, baseline.cacheIdentity.answer);
});

test('POST bounded ordered context caps evidence after active selection and reports omissions', async t => {
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'bounded';
  process.env.RAG_ABSTENTION_MODE = 'active';
  process.env.RAG_ORDERED_CONTEXT_MODE = 'active';
  t.after(() => {
    delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
    delete process.env.RAG_ABSTENTION_MODE;
    delete process.env.RAG_ORDERED_CONTEXT_MODE;
  });
  const rows = ['doc-a', 'doc-b'].flatMap(doc => Array.from({ length: 4 }, (_, index) =>
    orderedRow(doc + '-' + index, doc, index, 4, 'piece-' + index)));
  setMilvusFixture({ orderedRows: rows });
  setScopedAgentFixture({ answer: 'summary [1]' });
  const response = await POST(askRequest(undefined, { question: '请按顺序总结全部文档', topK: 2 }));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.agent.servedEvidenceIds.length, 6);
  assert.equal(body.retrievalDetails.contextPacking.truncated, true);
  assert.equal(body.retrievalDetails.contextPacking.excludedEvidenceIds.length, 2);
  assert.deepEqual(body.retrievalDetails.abstention.qualifiedEvidenceIds, body.agent.servedEvidenceIds);
  assert.equal(body.retrievalDetails.diagnostics.candidateCount, 8);
  assert.equal(body.retrievalDetails.diagnostics.contextCount, 6);
  assert.equal(body.retrievalDetails.diagnostics.citedCount, 1);
});

test('POST bounded follow-up applies the active dense threshold before generation', async t => {
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'bounded';
  process.env.RAG_ABSTENTION_MODE = 'active';
  process.env.RAG_DENSE_ABSTAIN_THRESHOLD = '0.8';
  t.after(() => {
    delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
    delete process.env.RAG_ABSTENTION_MODE;
    delete process.env.RAG_DENSE_ABSTAIN_THRESHOLD;
  });
  const weak = { ...denseResult(), id: 'weak-followup', score: 0.2, content: 'LOW_QUALITY_SHOULD_BE_EXCLUDED' };
  setMilvusFixture({ searchResultsByCall: [[denseResult()], [weak]] });
  setScopedAgentFixture({ followupQuery: 'missing fact', answer: 'initial fact [1]' });
  const response = await POST(askRequest());
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(getMilvusSignals().search, 2);
  assert.deepEqual(body.agent.servedEvidenceIds, ['dense-a']);
  assert.doesNotMatch(body.context, /LOW_QUALITY_SHOULD_BE_EXCLUDED/);
  assert.deepEqual(body.retrievalDetails.abstention.qualifiedEvidenceIds, ['dense-a']);
  assert.equal(body.retrievalDetails.diagnostics.candidateCount, 2);
  assert.equal(body.retrievalDetails.diagnostics.rows.find(row => row.evidenceId === 'weak-followup').inContext, false);
  assert.equal(body.retrievalDetails.diagnostics.citedCount, 1);
});

test('POST bounded follow-up rejects cross-tenant evidence before it reaches the agent result', async t => {
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'bounded';
  t.after(() => { delete process.env.RAG_AGENTIC_RETRIEVAL_MODE; });
  const forbidden = denseResult();
  forbidden.metadata = { ...forbidden.metadata, tenant_id: 'forbidden', tenantId: 'forbidden' };
  forbidden.id = 'forbidden';
  forbidden.content = 'NEVER_EXPORT_CROSS_TENANT';
  setMilvusFixture({ searchResultsByCall: [[denseResult()], [forbidden]] });
  setScopedAgentFixture({ followupQuery: 'attack', answer: 'must not finish' });
  const response = await POST(askRequest());
  const body = await response.json();
  assert.equal(body.success, false);
  assert.doesNotMatch(JSON.stringify(body), /NEVER_EXPORT_CROSS_TENANT/);
  assert.equal(getMilvusSignals().search, 2);
  assert.notEqual(response.status, 200);
});

test('POST reports a skipped createAgent step when scoped retrieval has no context', async () => {
  setMilvusFixture({ searchResults: [] });
  setScopedAgentFixture({ answer: 'must not run' });

  const response = await POST(askRequest());
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.answer, '根据当前知识库无法回答该问题。');
  assert.deepEqual(body.agent, {
    runtime: 'langchain-create-agent-v1',
    toolCallCount: 0,
    servedEvidenceIds: [],
  });
  assert.deepEqual(
    body.workflow.steps.map(step => [step.step, step.status]),
    [
      ['retrieve_original', 'completed'],
      ['agent_model_answer', 'skipped'],
    ]
  );
  assert.equal(body.queryAnalysis.analysisMode, 'canonical-create-agent');
  assert.equal(getScopedAgentSignals().length, 0);
});

test('POST keeps the legacy agentic implementation as an explicit server rollback', async () => {
  process.env.RAG_AGENTIC_RUNTIME = 'legacy';
  setAgenticFixture(agenticFixture());
  setScopedAgentFixture({ answer: 'must not run' });
  try {
    const response = await POST(askRequest());
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.answer, 'scoped answer');
    assert.equal(response.headers.get('x-rag-policy'), 'agentic');
    assert.equal(getAgenticQuerySignals().length, 1);
    assert.equal(getScopedAgentSignals().length, 0);
  } finally {
    delete process.env.RAG_AGENTIC_RUNTIME;
delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
  }
});

test('POST rejects an unknown agentic runtime before retrieval or model work', async t => {
  t.mock.method(console, 'error', () => {});
  process.env.RAG_AGENTIC_RUNTIME = 'unknown-runtime';
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ answer: 'must not run' });
  setAgenticFixture(agenticFixture());
  try {
    const response = await POST(askRequest());

    assert.equal(response.status, 502);
    assert.equal(getMilvusSignals().search, 0);
    assert.equal(getScopedAgentSignals().length, 0);
    assert.equal(getAgenticQuerySignals().length, 0);
  } finally {
    delete process.env.RAG_AGENTIC_RUNTIME;
delete process.env.RAG_AGENTIC_RETRIEVAL_MODE;
  }
});

test('POST fails closed before vector or model work when the vector backend is disabled', async () => {
  process.env.RAG_VECTOR_BACKEND = 'disabled';
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  try {
    const response = await POST(milvusAskRequest('maintenance-mode query'));
    const body = await response.json();

    assert.equal(response.status, 503);
    assert.equal(body.success, false);
    assert.equal(body.code, 'VECTOR_BACKEND_DISABLED');
    assert.equal(getMilvusSignals().connect, 0);
    assert.equal(getMilvusSignals().search, 0);
    assert.equal(getModelSignals().embed, 0);
    assert.equal(getModelSignals().generate, 0);
  } finally {
    delete process.env.RAG_VECTOR_BACKEND;
  }
});

test('POST activates bounded ordered context before lane execution and skips dense search', async () => {
  process.env.RAG_ORDERED_CONTEXT_MODE = 'active';
  setMilvusFixture({ orderedRows: orderedRows(), searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请按顺序总结全部文档'));
  const body = await response.json();
  const milvusSignals = getMilvusSignals();
  const modelSignals = getModelSignals();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-rag-policy'), 'milvus-2step');
  assert.equal(body.retrievalDetails.retrievalRoute.route, 'ordered-context');
  assert.equal(body.retrievalDetails.contextPacking.active, true);
  assert.equal(body.retrievalDetails.contextPacking.readerReason, 'complete');
  assert.equal(milvusSignals.query, 1);
  assert.equal(milvusSignals.search, 0);
  assert.equal(modelSignals.embed, 0);
  assert.equal(modelSignals.generate, 1);
  assert.deepEqual(modelSignals.llmCreations, [{
    modelName: 'llama3.1',
    requestTimeoutMs: 240_000,
  }]);
  assert.ok(modelSignals.prompts[0].indexOf('raw-a') < modelSignals.prompts[0].indexOf('raw-b'));
  assert.deepEqual(body.laneExecutions.map(item => item.retriever), ['milvus-ordered-corpus-v1']);
});

test('POST keeps ordered shadow diagnostic-only and off mode at zero reader calls', async () => {
  process.env.RAG_ORDERED_CONTEXT_MODE = 'shadow';
  setMilvusFixture({ orderedRows: orderedRows(), searchResults: [denseResult()] });
  resetModelSignals();
  const shadowResponse = await POST(milvusAskRequest('请按顺序总结全部文档'));
  const shadowBody = await shadowResponse.json();
  assert.equal(shadowResponse.status, 200);
  assert.equal(shadowBody.retrievalDetails.retrievalRoute.route, 'dense');
  assert.equal(shadowBody.retrievalDetails.contextPacking.readerReason, 'complete');
  assert.equal(getMilvusSignals().query, 1);
  assert.equal(getMilvusSignals().search, 1);
  assert.equal(getModelSignals().embed, 1);
  assert.match(getModelSignals().prompts[0], /dense evidence/);
  assert.equal(getModelSignals().prompts[0].includes('raw-a'), false);

  process.env.RAG_ORDERED_CONTEXT_MODE = 'off';
  setMilvusFixture({ orderedRows: orderedRows(), searchResults: [denseResult()] });
  resetModelSignals();
  const offResponse = await POST(milvusAskRequest('请按顺序总结全部文档'));
  assert.equal(offResponse.status, 200);
  assert.equal(getMilvusSignals().query, 0);
  assert.equal(getMilvusSignals().search, 1);
});

test('POST records ordered provider failures and preserves dense availability in shadow and active', async () => {
  for (const mode of ['shadow', 'active']) {
    process.env.RAG_ORDERED_CONTEXT_MODE = mode;
    setMilvusFixture({
      orderedQueryError: 'ordered provider connection reset',
      searchResults: [denseResult()],
    });
    resetModelSignals();

    const response = await POST(milvusAskRequest('请按顺序总结全部文档'));
    const body = await response.json();
    const signals = getMilvusSignals();
    const prompt = getModelSignals().prompts.join('\n');

    assert.equal(response.status, 200, mode);
    assert.equal(body.retrievalDetails.retrievalRoute.route, 'dense', mode);
    assert.equal(body.retrievalDetails.contextPacking.readerReason, 'provider_unavailable', mode);
    assert.equal(body.retrievalDetails.contextPacking.active, false, mode);
    assert.equal(signals.query, 1, mode);
    assert.equal(signals.search, 1, mode);
    assert.equal(getModelSignals().embed, 1, mode);
    assert.equal(getModelSignals().generate, 1, mode);
    assert.match(prompt, /dense evidence/, mode);
    assert.equal(prompt.includes('ordered provider connection reset'), false, mode);
    assert.equal(JSON.stringify(body).includes('ordered provider connection reset'), false, mode);
  }
});

test('POST bounds hanging ordered reads and keeps dense available in shadow and active', async t => {
  const keys = [
    'RAG_ORDERED_CONTEXT_MODE',
    'RAG_ORDERED_CONTEXT_READ_TIMEOUT_MS',
    'MILVUS_HYBRID_MODE',
  ];
  const snapshot = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.RAG_ORDERED_CONTEXT_READ_TIMEOUT_MS = '15';
  process.env.MILVUS_HYBRID_MODE = 'off';

  for (const mode of ['shadow', 'active']) {
    process.env.RAG_ORDERED_CONTEXT_MODE = mode;
    setMilvusFixture({
      hangOrderedQuery: true,
      orderedRows: orderedRows(),
      searchResults: [denseResult()],
    });
    resetModelSignals();

    const first = await POST(milvusAskRequest('请按顺序总结全部文档'));
    const firstBody = await first.json();
    assert.equal(first.status, 200, mode);
    assert.equal(firstBody.retrievalDetails.retrievalRoute.route, 'dense', mode);
    assert.equal(firstBody.retrievalDetails.contextPacking.readerReason, 'provider_unavailable', mode);
    assert.equal(getMilvusSignals().query, 1, mode);
    assert.equal(getMilvusSignals().search, 1, mode);
    assert.equal(getMilvusPendingProviderWork().orderedQuery, 1, mode);
    assert.match(getModelSignals().prompts.join('\n'), /dense evidence/, mode);

    const blocked = await POST(milvusAskRequest('请按顺序总结全部文档'));
    const blockedBody = await blocked.json();
    assert.equal(blocked.status, 200, mode);
    assert.equal(blockedBody.retrievalDetails.contextPacking.readerReason, 'provider_unavailable', mode);
    assert.equal(getMilvusSignals().query, 1, mode);
    assert.equal(getMilvusSignals().search, 2, mode);

    releaseMilvusProviderWork('orderedQuery');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getMilvusPendingProviderWork().orderedQuery, 0, mode);
  }
});

test('POST falls back to dense when active ordered corpus exceeds its chunk bound', async () => {
  process.env.RAG_ORDERED_CONTEXT_MODE = 'active';
  const rows = Array.from({ length: 257 }, (_, index) => orderedRow(
    'overflow-' + index,
    'doc-overflow',
    index,
    257,
    'overflow-' + index
  ));
  setMilvusFixture({ orderedRows: rows, searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请总结全部文档'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.retrievalRoute.route, 'dense');
  assert.equal(body.retrievalDetails.retrievalRoute.reason, 'ordered_context_corpus_unbounded');
  assert.equal(body.retrievalDetails.contextPacking.readerReason, 'chunk_limit_exceeded');
  assert.equal(getMilvusSignals().query, 1);
  assert.equal(getMilvusSignals().search, 1);
});

test('POST fails closed before dense search or generation on ordered scalar scope violation', async t => {
  t.mock.method(console, 'error', () => {});
  process.env.RAG_ORDERED_CONTEXT_MODE = 'active';
  const foreign = orderedRow('foreign', 'doc-a', 0, 1, 'foreign');
  foreign.tenant_id = 'tenant-b';
  setMilvusFixture({ orderedRows: [foreign], searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请总结全部文档'));
  const body = await response.json();
  assert.equal(response.status, 500);
  assert.equal(body.code, 'RAG_POLICY_FAILED');
  assert.equal(JSON.stringify(body).includes('tenant-b'), false);
  assert.equal(getMilvusSignals().search, 0);
  assert.equal(getModelSignals().generate, 0);
});

test('POST keeps hybrid mode off at zero hybrid I/O for identifier queries', async t => {
  configureHybridRouteEnvironment(t, 'off');
  setMilvusFixture({
    searchResults: [denseResult()],
    hybridHits: [hybridResult('HYBRID_OFF_MUST_NOT_RUN')],
  });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请查找错误码 ERR-42'));
  const body = await response.json();
  const signals = getMilvusSignals();

  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.retrievalRoute.route, 'dense');
  assert.equal(body.retrievalDetails.hybrid.probed, false);
  assert.equal(signals.hybridProbe, 0);
  assert.equal(signals.hybridSearch, 0);
  assert.equal(signals.search, 1);
  assert.equal(getModelSignals().prompts.join('\n').includes('HYBRID_OFF_MUST_NOT_RUN'), false);
});

test('POST bounds hanging hybrid probes and admission-blocks retries in shadow and active', async t => {
  configureHybridRouteEnvironment(t, 'shadow');
  process.env.RAG_HYBRID_PROBE_TIMEOUT_MS = '15';
  process.env.RAG_HYBRID_SEARCH_TIMEOUT_MS = '100';

  for (const mode of ['shadow', 'active']) {
    process.env.MILVUS_HYBRID_MODE = mode;
    setMilvusFixture({
      hangHybridProbe: true,
      searchResults: [denseResult()],
    });
    resetModelSignals();

    const first = await POST(milvusAskRequest('请查找错误码 ERR-42'));
    const firstBody = await first.json();
    assert.equal(first.status, 200, mode);
    assert.equal(firstBody.retrievalDetails.retrievalRoute.route, 'dense', mode);
    assert.equal(firstBody.retrievalDetails.hybrid.capability.reason, 'capability_probe_timeout', mode);
    assert.equal(getMilvusSignals().hybridProbe, 1, mode);
    assert.equal(getMilvusSignals().hybridSearch, 0, mode);
    assert.equal(getMilvusSignals().search, 1, mode);
    assert.equal(getMilvusPendingProviderWork().hybridProbe, 1, mode);

    const blocked = await POST(milvusAskRequest('请查找错误码 ERR-43'));
    const blockedBody = await blocked.json();
    assert.equal(blocked.status, 200, mode);
    assert.equal(blockedBody.retrievalDetails.hybrid.capability.reason, 'capability_probe_busy', mode);
    assert.equal(getMilvusSignals().hybridProbe, 1, mode);
    assert.equal(getMilvusSignals().search, 2, mode);
    assert.match(getModelSignals().prompts.join('\n'), /dense evidence/, mode);

    releaseMilvusProviderWork('hybridProbe');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getMilvusPendingProviderWork().hybridProbe, 0, mode);
  }
});

test('POST keeps required dense retrieval after hanging hybrid search in shadow and active', async t => {
  configureHybridRouteEnvironment(t, 'shadow');
  process.env.RAG_HYBRID_PROBE_TIMEOUT_MS = '100';
  process.env.RAG_HYBRID_SEARCH_TIMEOUT_MS = '15';

  for (const mode of ['shadow', 'active']) {
    process.env.MILVUS_HYBRID_MODE = mode;
    setMilvusFixture({
      hangHybridSearch: true,
      hybridHits: [hybridResult('HYBRID_LATE_MUST_NOT_SURFACE')],
      searchResults: [denseResult()],
    });
    resetModelSignals();

    const first = await POST(milvusAskRequest('请查找错误码 ERR-42'));
    const firstBody = await first.json();
    assert.equal(first.status, 200, mode);
    assert.equal(getMilvusSignals().hybridSearch, 1, mode);
    assert.equal(getMilvusSignals().search, 1, mode);
    assert.equal(getMilvusPendingProviderWork().hybridSearch, 1, mode);
    assert.equal(
      firstBody.laneExecutions.some(item => (
        item.retriever === 'milvus-native-hybrid-v1'
        && item.errorCode === 'RAG_LANE_TIMEOUT'
      )),
      true,
      mode
    );
    assert.match(getModelSignals().prompts.join('\n'), /dense evidence/, mode);
    assert.equal(JSON.stringify(firstBody).includes('HYBRID_LATE_MUST_NOT_SURFACE'), false, mode);

    const blocked = await POST(milvusAskRequest('请查找错误码 ERR-43'));
    const blockedBody = await blocked.json();
    assert.equal(blocked.status, 200, mode);
    assert.equal(getMilvusSignals().hybridSearch, 1, mode);
    assert.equal(getMilvusSignals().search, 2, mode);
    assert.equal(
      blockedBody.laneExecutions.some(item => (
        item.retriever === 'milvus-native-hybrid-v1'
        && item.errorCode === 'RAG_LANE_PROVIDER_BUSY'
      )),
      true,
      mode
    );

    releaseMilvusProviderWork('hybridSearch');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getMilvusPendingProviderWork().hybridSearch, 0, mode);
  }
});

test('POST executes shadow hybrid diagnostics without leaking shadow content into generation', async t => {
  configureHybridRouteEnvironment(t, 'shadow');
  setMilvusFixture({
    searchResults: [denseResult()],
    hybridHits: [hybridResult('HYBRID_SHADOW_PRIVATE')],
  });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请查找错误码 ERR-42'));
  const body = await response.json();
  const signals = getMilvusSignals();
  const prompt = getModelSignals().prompts.join('\n');

  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.retrievalRoute.route, 'dense');
  assert.equal(body.retrievalDetails.hybrid.probed, true);
  assert.equal(body.retrievalDetails.hybrid.active, false);
  assert.equal(signals.hybridProbe, 1);
  assert.equal(signals.hybridSearch, 1);
  assert.equal(signals.search, 1);
  assert.equal(getModelSignals().embed, 1);
  assert.match(prompt, /dense evidence/);
  assert.equal(prompt.includes('HYBRID_SHADOW_PRIVATE'), false);
  assert.equal(JSON.stringify(body.evidence).includes('HYBRID_SHADOW_PRIVATE'), false);
});

test('POST activates native hybrid evidence and skips the dense rollback lane', async t => {
  configureHybridRouteEnvironment(t, 'active');
  setMilvusFixture({
    searchResults: [denseResult()],
    hybridHits: [hybridResult('HYBRID_ACTIVE_EVIDENCE')],
  });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请查找错误码 ERR-42'));
  const body = await response.json();
  const signals = getMilvusSignals();
  const request = signals.hybridRequests[0];

  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.retrievalRoute.route, 'hybrid');
  assert.equal(body.retrievalDetails.hybrid.active, true);
  assert.equal(signals.hybridProbe, 1);
  assert.equal(signals.hybridSearch, 1);
  assert.equal(signals.search, 0);
  assert.equal(signals.connect, 0);
  assert.equal(signals.initialize, 0);
  assert.equal(getModelSignals().embed, 1);
  assert.equal(request.collectionName, request.manifestCollectionName);
  assert.equal(request.scope.tenantId, 'tenant-a');
  assert.equal(request.scope.corpusId, 'corpus-a');
  assert.equal(request.signalIsAbortSignal, true);
  assert.equal(body.evidence.some(item => item.content === 'HYBRID_ACTIVE_EVIDENCE'), true);
  assert.match(getModelSignals().prompts.join('\n'), /HYBRID_ACTIVE_EVIDENCE/);
  assert.equal(
    body.laneExecutions.some(item => item.retriever === 'milvus-native-hybrid-v1'),
    true
  );
});

test('POST falls back to dense when active hybrid capability is unavailable', async t => {
  configureHybridRouteEnvironment(t, 'active');
  setMilvusFixture({
    hybridCapability: {
      nativeHybridSearch: true,
      bm25Function: false,
      schemaCompatible: true,
      provider: 'milvus-native-test',
      reason: 'bm25_missing',
    },
    searchResults: [denseResult()],
  });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请查找错误码 ERR-42'));
  const body = await response.json();
  const signals = getMilvusSignals();

  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.retrievalRoute.route, 'dense');
  assert.equal(body.retrievalDetails.hybrid.probed, true);
  assert.equal(body.retrievalDetails.hybrid.usable, false);
  assert.equal(signals.hybridProbe, 1);
  assert.equal(signals.hybridSearch, 0);
  assert.equal(signals.search, 1);
});

test('POST uses dense rollback for empty or temporarily unavailable active hybrid results', async t => {
  configureHybridRouteEnvironment(t, 'active');
  setMilvusFixture({ hybridHits: [], searchResults: [denseResult()] });
  resetModelSignals();

  const emptyResponse = await POST(milvusAskRequest('请查找错误码 ERR-42'));
  assert.equal(emptyResponse.status, 200);
  assert.equal(getMilvusSignals().hybridSearch, 1);
  assert.equal(getMilvusSignals().search, 1);
  assert.match(getModelSignals().prompts.join('\n'), /dense evidence/);

  setMilvusFixture({ hybridSearchError: 'provider', searchResults: [denseResult()] });
  resetModelSignals();
  const unavailableResponse = await POST(milvusAskRequest('请查找错误码 ERR-43'));
  assert.equal(unavailableResponse.status, 200);
  assert.equal(getMilvusSignals().hybridSearch, 1);
  assert.equal(getMilvusSignals().search, 1);
  assert.match(getModelSignals().prompts.join('\n'), /dense evidence/);
});

test('POST fails closed before dense or generation on conflicting hybrid provenance aliases', async t => {
  t.mock.method(console, 'error', () => {});
  configureHybridRouteEnvironment(t, 'active');
  const conflicting = hybridResult('HYBRID_CONFLICT');
  conflicting.metadata.tenantId = 'tenant-b';
  setMilvusFixture({
    hybridHits: [conflicting],
    searchResults: [denseResult()],
  });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请查找错误码 ERR-42'));
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.equal(body.code, 'RAG_POLICY_FAILED');
  assert.equal(getMilvusSignals().hybridSearch, 1);
  assert.equal(getMilvusSignals().search, 0);
  assert.equal(getModelSignals().generate, 0);
  assert.equal(JSON.stringify(body).includes('tenant-b'), false);
});

test('POST keeps PDF visual off and pure-text active paths at zero visual work', async t => {
  configurePdfVisualRouteEnvironment(t, {
    mode: 'off',
    model: 'vision-model-a',
    multiInstance: true,
  });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const offResponse = await POST(milvusAskRequest('请分析第 1 页的图表'));
  const offBody = await offResponse.json();
  assert.equal(offResponse.status, 200);
  assert.equal(offBody.retrievalDetails.pdfVisual.requestedMode, 'off');
  assert.equal(offBody.retrievalDetails.pdfVisual.usable, false);
  assert.equal(getModelSignals().visualGenerate, 0);

  process.env.RAG_PDF_VISUAL_MODE = 'active';
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  const textResponse = await POST(milvusAskRequest('总结主要结论'));
  const textBody = await textResponse.json();
  assert.equal(textResponse.status, 200);
  assert.equal(textBody.retrievalDetails.pdfVisual.requestedVisual, false);
  assert.equal(textBody.retrievalDetails.pdfVisual.capabilityReason, 'text_intent');
  assert.equal(getModelSignals().visualGenerate, 0);
});

test('POST activates exact scoped PDF page evidence after dense retrieval', async t => {
  const fixture = await createPdfVisualRouteFixture(t, 'active');
  setMilvusFixture({ searchResults: [pdfDenseResult(fixture.identity)] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请分析第 1 页的图表'));
  const body = await response.json();
  const modelSignals = getModelSignals();

  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.pdfVisual.active, true);
  assert.equal(body.retrievalDetails.pdfVisual.evidenceCount, 1);
  assert.equal(body.retrievalDetails.pdfVisual.diagnostics.analysisCount, 1);
  assert.equal(
    body.evidence.some(item =>
      item.laneId === 'pdf-visual-active'
      && item.content === 'VISUAL_PAGE_EVIDENCE'
      && item.documentId === fixture.identity.documentId
    ),
    true
  );
  assert.equal(
    body.laneExecutions.some(item => item.retriever === 'pdf-visual-lane-v1'),
    true
  );
  assert.equal(modelSignals.visualGenerate, 1);
  assert.equal(modelSignals.generate, 1);
  assert.match(modelSignals.prompts.join('\n'), /VISUAL_PAGE_EVIDENCE/);
  assert.equal(JSON.stringify(body).includes('data:image'), false);
  assert.equal(JSON.stringify(body).includes(fixture.root), false);
});

test('POST executes PDF visual shadow analysis without exposing its body', async t => {
  await createPdfVisualRouteFixture(t, 'shadow');
  const identity = pdfVisualIdentity();
  setMilvusFixture({ searchResults: [pdfDenseResult(identity)] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请分析第 1 页的图表'));
  const body = await response.json();
  const modelSignals = getModelSignals();

  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.pdfVisual.active, false);
  assert.equal(body.retrievalDetails.pdfVisual.evidenceCount, 0);
  assert.equal(body.retrievalDetails.pdfVisual.diagnostics.analysisCount, 1);
  assert.equal(modelSignals.visualGenerate, 1);
  assert.equal(JSON.stringify(body.evidence).includes('VISUAL_PAGE_EVIDENCE'), false);
  assert.equal(modelSignals.prompts.join('\n').includes('VISUAL_PAGE_EVIDENCE'), false);
  assert.match(modelSignals.prompts.join('\n'), /dense PDF evidence/);
});

test('POST falls back to text when PDF visual model or exact manifest is unavailable', async t => {
  const root = await configurePdfVisualRouteEnvironment(t, {
    mode: 'active',
    model: 'vision-model-a',
  });
  const identity = pdfVisualIdentity();
  setMilvusFixture({ searchResults: [pdfDenseResult(identity)] });
  resetModelSignals();

  const missingResponse = await POST(milvusAskRequest('请分析第 1 页的图表'));
  const missingBody = await missingResponse.json();
  assert.equal(missingResponse.status, 200);
  assert.equal(missingBody.retrievalDetails.pdfVisual.evidenceCount, 0);
  assert.equal(missingBody.retrievalDetails.pdfVisual.diagnostics.missingManifestCount, 1);
  assert.equal(getModelSignals().visualGenerate, 0);
  assert.match(getModelSignals().prompts.join('\n'), /dense PDF evidence/);

  delete process.env.RAG_PDF_VISUAL_MODEL;
  process.env.RAG_PDF_VISUAL_MULTI_INSTANCE = 'true';
  setMilvusFixture({ searchResults: [pdfDenseResult(identity)] });
  resetModelSignals();
  const noModelResponse = await POST(milvusAskRequest('请分析第 1 页的图表'));
  const noModelBody = await noModelResponse.json();
  assert.equal(noModelResponse.status, 200);
  assert.equal(noModelBody.retrievalDetails.pdfVisual.usable, false);
  assert.equal(noModelBody.retrievalDetails.pdfVisual.capabilityReason, 'model_unavailable');
  assert.equal(getModelSignals().visualGenerate, 0);
  assert.equal(JSON.stringify(noModelBody).includes(root), false);
});

test('POST disables PDF visual active capability on an unsupported multi-instance topology', async t => {
  await configurePdfVisualRouteEnvironment(t, {
    mode: 'active',
    model: 'vision-model-a',
    multiInstance: true,
  });
  setMilvusFixture({ searchResults: [pdfDenseResult(pdfVisualIdentity())] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('请分析第 1 页的图表'));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.pdfVisual.usable, false);
  assert.equal(body.retrievalDetails.pdfVisual.capabilityReason, 'topology_unavailable');
  assert.equal(
    body.laneExecutions.some(item => item.retriever === 'pdf-visual-lane-v1'),
    false
  );
  assert.equal(getModelSignals().visualGenerate, 0);
  assert.match(getModelSignals().prompts.join('\n'), /dense PDF evidence/);
});

test('POST ordinary entity chat uses graph evidence and issues clickable citations for the actual served number', async t => {
  const fixture = await createMiroFishRouteFixture(t, { documentId: 'chat-entity-citation', marker: 'ENTITY_SOURCE', activate: true });
  configureCitationRouteEnvironment(t);
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  setModelAnswer('方案甲提升召回。[2]');
  const response = await POST(milvusAskRequest('介绍一下方案甲'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-rag-policy'), 'milvus-2step');
  assert.ok(body.evidence.some(item => item.documentId === fixture.identity.documentId));
  assert.match(getModelSignals().prompts.join('\n'), /ENTITY_SOURCE/);
  assert.deepEqual(getModelSignals().messageRoles.at(-1), ['system', 'user']);
  assert.equal(body.citations.status, 'available');
  assert.deepEqual(body.citations.items.map(item => item.number), [2]);
  assert.equal(body.citations.items[0].locator.includes(fixture.identity.documentId), false);
  assert.equal(body.retrievalDetails.graph.servedEvidenceCount, 1);
  assert.equal(body.retrievalDetails.graph.citedEvidenceCount, 1);
});

test('POST a supported single-document relationship can answer under active abstention', async t => {
  await createMiroFishRouteFixture(t, { documentId:'chat-local-relationship', marker:'RELATION_SOURCE', activate:true });
  const prior = process.env.RAG_ABSTENTION_MODE;
  process.env.RAG_ABSTENTION_MODE = 'active';
  t.after(() => { if(prior === undefined) delete process.env.RAG_ABSTENTION_MODE; else process.env.RAG_ABSTENTION_MODE=prior; });
  setMilvusFixture({ searchResults: [] });
  resetModelSignals();
  const response = await POST(milvusAskRequest('方案甲与方案乙之间有什么关系？'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(getModelSignals().generate, 1);
  assert.match(getModelSignals().prompts.join('\n'), /predicate/);
  assert.match(getModelSignals().prompts.join('\n'), /COMPARES_WITH/);
  assert.equal(body.answer, 'generated answer');
});

test('POST graph citations survive durable replay without persisting preview text or reminting locators', async t => {
  await configureDurableAskRoute(t,{mode:'active'});
  await createMiroFishRouteFixture(t,{documentId:'chat-durable-citation',marker:'PRIVATE_GRAPH_SOURCE_BODY',activate:true});
  configureCitationRouteEnvironment(t);
  setMilvusFixture({searchResults:[denseResult()]});
  resetModelSignals();
  setModelAnswer('方案甲提升召回。[2]');
  const first=await POST(durableMilvusAskRequest('介绍一下方案甲','chat-citation-replay-v1'));
  const body=await first.json();
  assert.equal(first.status,200);
  assert.equal(body.citations.status,'available');
  assert.deepEqual(body.citations.items.map(item=>item.number),[2]);
  assert.equal(JSON.stringify(body.citations).includes('PRIVATE_GRAPH_SOURCE_BODY'),false);
  assert.equal(body.evidence.some(item=>item.content !== undefined || item.metadata !== undefined),false);
  const replay=await POST(durableMilvusAskRequest('介绍一下方案甲','chat-citation-replay-v1'));
  assert.equal(replay.status,200);
  assert.equal(replay.headers.get('x-rag-durable-replay'),'true');
  assert.deepEqual((await replay.json()).citations,body.citations);
  assert.equal(getModelSignals().generate,1);
});

test('durable citation projection excludes raw source URLs from supplied envelopes', () => {
  for (const source of ['https://private.example.test/file.pdf?X-Amz-Signature=synthetic-secret',
    'https://synthetic-user:synthetic-password@private.example.test/file.pdf', 'private-file.pdf']) {
    const projected = sanitizeDurableAskReplayValue({ success: true, answer: '回答[1]', citations: {
      version: 'rag-citations/v1', status: 'available', partition: 'a'.repeat(64),
      items: [{ number: 1, locator: 'synthetic-opaque-locator', expiresAt: 2_000_000_000_000, source, page: 3 }],
      diagnostics: { reason: 'ready', citationCount: 1, invalidCitationCount: 0, unavailableCitationCount: 0 },
    } });
    assert.equal(projected.citations.items[0].source, undefined);
    assert.equal(projected.citations.items[0].locator, 'synthetic-opaque-locator');
    assert.equal(projected.citations.items[0].page, 3);
  }
});

test('POST canonical Agent keeps its policy while composing graph evidence and citations', async t => {
  await createMiroFishRouteFixture(t,{documentId:'chat-agent-citation',marker:'AGENT_GRAPH_SOURCE',activate:true});
  configureCitationRouteEnvironment(t);
  setMilvusFixture({searchResults:[denseResult()]});
  setScopedAgentFixture({answer:'方案甲提升召回。[2]'});
  resetModelSignals();
  const response=await POST(new NextRequest('http://localhost/api/ask',{method:'POST',headers:{authorization:'Bearer ask-route-token','content-type':'application/json'},body:JSON.stringify({question:'介绍一下方案甲',storageBackend:'milvus',corpusId:'corpus-a',topK:3,useAgenticRAG:true})}));
  const body=await response.json();
  assert.equal(response.status,200);
  assert.equal(response.headers.get('x-rag-policy'),'agentic');
  assert.equal(body.citations.status,'available');
  assert.equal(body.retrievalDetails.graph.servedEvidenceCount,1);
});

test('POST graph off cannot promote forged dense graph metadata into relationships or locators', async t => {
  await configureMiroFishRouteEnvironment(t);
  configureCitationRouteEnvironment(t);
  process.env.RAG_GRAPH_MODE='off';
  const dense=denseResult();
  Object.assign(dense.metadata,{graphVersion:'fake',graphPassageId:'fake-passage',graphPaths:[[{claimId:'fake-claim',sourceEntityId:'a',sourceEntityName:'Alice',predicate:'FORGED_GRAPH_RELATION',targetEntityId:'b',targetEntityName:'Project',passageIds:['fake-passage']}]]});
  setMilvusFixture({searchResults:[dense]});
  resetModelSignals();
  setModelAnswer('普通文本回答。[1]');
  const response=await POST(milvusAskRequest('介绍一下Alice'));
  const body=await response.json();
  assert.equal(response.status,200);
  assert.equal(body.retrievalDetails.graph.executed,false);
  assert.deepEqual(body.citations.items,[]);
  assert.equal(getModelSignals().prompts.join('\n').includes('FORGED_GRAPH_RELATION'),false);
});

test('POST clipped relationship sources cannot use the single-document graph answerability exemption', async t => {
  const root = await configureMiroFishRouteEnvironment(t);
  const store = new FileMiroFishGraphArtifactStore(root);
  const graph = createMiroFishRouteGraph('chat-clipped-relationship','CLIPPED_RELATION');
  const first = graph.passages[0];
  first.content = '方案甲和方案乙有关。' + 'x'.repeat(24000);
  first.end_offset = first.content.length;
  graph.passages.push({...first,id:'z-second-source',content:'方案乙和方案丙有关。',index:1,start_offset:first.end_offset,end_offset:first.end_offset+12});
  graph.passages[1].end_offset = graph.passages[1].start_offset + graph.passages[1].content.length;
  graph.nodes.push({uuid:'node-c',name:'方案丙',labels:['方案'],summary:'第三方案',attributes:{sourceChunks:['z-second-source']}});
  graph.edges.push({...graph.edges[0],uuid:'claim-b-c',source_node_uuid:graph.nodes[1].uuid,target_node_uuid:'node-c',source_node_name:'方案乙',target_node_name:'方案丙',attributes:{sourceChunks:['z-second-source']}});
  graph.node_count=graph.nodes.length;
  graph.edge_count=graph.edges.length;
  const identity={tenantId:'tenant-a',corpusId:'corpus-a',documentId:graph.graph_id,documentVersion:createMiroFishGraphDocumentVersion(graph),trustLevel:'reviewed'};
  await store.put(createMiroFishGraphArtifact({identity,graph}));
  await store.compareAndSetActive(miroFishRouteScope(),identity,0);
  const prior=process.env.RAG_ABSTENTION_MODE;
  process.env.RAG_ABSTENTION_MODE='active';
  t.after(()=>{if(prior===undefined)delete process.env.RAG_ABSTENTION_MODE;else process.env.RAG_ABSTENTION_MODE=prior;});
  setMilvusFixture({searchResults:[]});
  resetModelSignals();
  const response=await POST(milvusAskRequest('方案甲与方案丙之间有什么关系？'));
  const body=await response.json();
  assert.equal(response.status,200);
  assert.equal(body.retrievalDetails.contextPacking.truncated,true);
  assert.equal(getModelSignals().generate,0);
  assert.equal(body.retrievalDetails.graph.servedEvidenceCount,0);
});

test('POST entity graph shadow never enters prompt-visible evidence or clickable citations', async t => {
  await createMiroFishRouteFixture(t, {documentId:'chat-shadow-entity',marker:'PRIVATE_SHADOW_ENTITY',activate:true});
  process.env.RAG_GRAPH_MODE='shadow';
  setMilvusFixture({searchResults:[denseResult()]});
  resetModelSignals();
  const response = await POST(milvusAskRequest('介绍一下方案甲'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.graph.servedEvidenceCount, 0);
  assert.equal(body.retrievalDetails.graph.citedEvidenceCount, 0);
  assert.equal(getModelSignals().prompts.join('\n').includes('PRIVATE_SHADOW_ENTITY'), false);
  assert.deepEqual(body.citations.items, []);
});

test('POST resolves the scoped active graph pointer into a real graph lane', async t => {
  const fixture = await createMiroFishRouteFixture(t, {
    documentId: 'graph-active-a',
    marker: 'ACTIVE_GRAPH_EVIDENCE',
    activate: true,
  });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('比较方案甲与方案乙的影响'));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-rag-policy'), 'mirofish-research');
  assert.equal(
    body.laneExecutions.some(item => item.retriever === 'mirofish-graph-artifact-v2'),
    true
  );
  assert.equal(
    body.evidence.some(item => item.documentId === fixture.identity.documentId),
    true
  );
  assert.match(getModelSignals().prompts.join('\n'), /ACTIVE_GRAPH_EVIDENCE/);
});

test('POST executes graph shadow retrieval without exposing it to generation', async t => {
  const fixture = await createMiroFishRouteFixture(t, {
    documentId: 'graph-shadow-a',
    marker: 'SHADOW_GRAPH_EVIDENCE',
    activate: true,
  });
  process.env.RAG_GRAPH_MODE = 'shadow';
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('比较方案甲与方案乙的影响'));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.retrievalDetails.graph.requestedMode, 'shadow');
  assert.equal(body.retrievalDetails.graph.executed, true);
  assert.equal(body.retrievalDetails.graph.active, false);
  assert.equal(body.retrievalDetails.graph.shadowEvidenceCount, 1);
  assert.equal(
    body.laneExecutions.some(item => item.retriever === 'mirofish-graph-artifact-v2'),
    true
  );
  assert.equal(
    body.evidence.some(item => item.documentId === fixture.identity.documentId),
    false
  );
  assert.doesNotMatch(getModelSignals().prompts.join('\n'), /SHADOW_GRAPH_EVIDENCE/);
});

test('POST keeps graph shadow outside rerank, abstention, prompt, evidence, and cache identity', async t => {
  await createMiroFishRouteFixture(t, {
    documentId: 'graph-shadow-equivalence',
    marker: 'SHADOW_MUST_NOT_REACH_RERANK',
    activate: true,
  });
  const question = '比较方案甲与方案乙的影响';

  process.env.RAG_GRAPH_MODE = 'off';
  setMilvusFixture({ searchResults: [denseResult()] });
  setRerankFixture({ configured: true });
  resetModelSignals();
  const offResponse = await POST(milvusAskRequest(question));
  const offBody = await offResponse.json();
  const offPrompt = getModelSignals().prompts.join('\n');
  assert.equal(getRerankCalls(), 1);

  process.env.RAG_GRAPH_MODE = 'shadow';
  setMilvusFixture({ searchResults: [denseResult()] });
  setRerankFixture({ configured: true });
  resetModelSignals();
  const shadowResponse = await POST(milvusAskRequest(question));
  const shadowBody = await shadowResponse.json();
  const shadowPrompt = getModelSignals().prompts.join('\n');

  assert.equal(offResponse.status, 200);
  assert.equal(shadowResponse.status, 200);
  assert.equal(getRerankCalls(), 1);
  assert.doesNotMatch(JSON.stringify(getRerankInputs()), /SHADOW_MUST_NOT_REACH_RERANK/);
  assert.equal(shadowBody.retrievalDetails.graph.shadowEvidenceCount, 1);
  assert.deepEqual(shadowBody.evidence, offBody.evidence);
  assert.equal(shadowBody.answer, offBody.answer);
  assert.equal(shadowPrompt, offPrompt);
  assert.deepEqual(shadowBody.cacheIdentity, offBody.cacheIdentity);
});

test('POST degrades to dense when configured Neo4j is unreachable', async t => {
  const keys = [
    'RAG_GRAPH_MODE', 'RAG_GRAPH_BACKEND', 'NEO4J_URI', 'NEO4J_USERNAME',
    'NEO4J_PASSWORD', 'NEO4J_CONNECTION_TIMEOUT_MS',
  ];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, {
    RAG_GRAPH_MODE: 'shadow',
    RAG_GRAPH_BACKEND: 'neo4j',
    NEO4J_URI: 'bolt://127.0.0.1:1',
    NEO4J_USERNAME: 'neo4j',
    NEO4J_PASSWORD: 'unreachable-fixture',
    NEO4J_CONNECTION_TIMEOUT_MS: '100',
  });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('比较方案甲与方案乙的影响'));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-rag-policy'), 'milvus-2step');
  assert.equal(body.retrievalDetails.graph.requestedMode, 'shadow');
  assert.equal(body.retrievalDetails.graph.executed, false);
  assert.equal(getMilvusSignals().search, 1);
  assert.equal(getModelSignals().generate, 1);
});

test('optional graph discovery recognizes real Neo4j and Postgres connection error classes', () => {
  assert.equal(
    isOptionalKnowledgeGraphFailure(
      new Neo4jOperationError('verify connectivity', { code: 'ServiceUnavailable' })
    ),
    true
  );
  assert.equal(
    isOptionalKnowledgeGraphFailure(
      new PostgresQueryError('read active graph pointer', { code: 'ECONNREFUSED' })
    ),
    true
  );
});

test('POST uses dense fallback when active graph mode has no pointer', async t => {
  await configureMiroFishRouteEnvironment(t);
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('比较方案甲与方案乙的影响'));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-rag-policy'), 'milvus-2step');
  assert.equal(
    body.laneExecutions.some(item => item.retriever === 'mirofish-graph-artifact-v2'),
    false
  );
  assert.equal(getMilvusSignals().search, 1);
});

test('POST keeps pinned graph environment identity ahead of the active pointer', async t => {
  const fixture = await createMiroFishRouteFixture(t, {
    documentId: 'graph-active-old',
    marker: 'ACTIVE_OLD_EVIDENCE',
    activate: true,
  });
  const pinnedGraph = createMiroFishRouteGraph(
    'graph-pinned-new',
    'PINNED_GRAPH_EVIDENCE'
  );
  const pinnedIdentity = {
    tenantId: 'tenant-a',
    corpusId: 'corpus-a',
    documentId: pinnedGraph.graph_id,
    documentVersion: createMiroFishGraphDocumentVersion(pinnedGraph),
    trustLevel: 'reviewed',
  };
  await fixture.store.put(createMiroFishGraphArtifact({
    identity: pinnedIdentity,
    graph: pinnedGraph,
  }));
  process.env.RAG_MIROFISH_GRAPH_DOCUMENT_ID = pinnedIdentity.documentId;
  process.env.RAG_MIROFISH_GRAPH_DOCUMENT_VERSION = pinnedIdentity.documentVersion;
  process.env.RAG_MIROFISH_GRAPH_TRUST_LEVEL = pinnedIdentity.trustLevel;
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('比较方案甲与方案乙的影响'));
  const body = await response.json();
  const prompts = getModelSignals().prompts.join('\n');

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-rag-policy'), 'mirofish-research');
  assert.equal(
    body.evidence.some(item => item.documentId === pinnedIdentity.documentId),
    true
  );
  assert.match(prompts, /PINNED_GRAPH_EVIDENCE/);
  assert.doesNotMatch(prompts, /ACTIVE_OLD_EVIDENCE/);
});

test('POST does not touch the graph runtime while MiroFish mode is off', async t => {
  await configureMiroFishRouteEnvironment(t);
  process.env.RAG_MIROFISH_GRAPH_MODE = 'off';
  process.env.RAG_MIROFISH_GRAPH_MULTI_INSTANCE = 'true';
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('比较方案甲与方案乙的影响'));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-rag-policy'), 'milvus-2step');
  assert.equal(getMilvusSignals().search, 1);
});


test('POST keeps synchronous execution at zero durable filesystem I/O', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(milvusAskRequest('sync path must stay unchanged'));
  assert.equal(response.status, 200);
  assert.equal(existsSync(runtime.root), false);
  assert.equal(response.headers.get('x-rag-durable-thread-id'), null);
  assert.equal(getModelSignals().generate, 1);
});

test('POST durable execution requires runtime-management capability before I/O', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  process.env.RAG_SINGLE_TENANT_ROLE = 'viewer';
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(durableMilvusAskRequest(
    'viewer cannot allocate durable state',
    'durable-viewer-forbidden-0001'
  ));
  assert.equal(response.status, 403);
  assert.equal(getMilvusSignals().search, 0);
  assert.equal(getModelSignals().embed, 0);
  assert.equal(getModelSignals().generate, 0);
  assert.equal(existsSync(runtime.root), false);
});

test('GET durable status by idempotency key requires runtime-management capability before I/O', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  process.env.RAG_SINGLE_TENANT_ROLE = 'viewer';

  const response = await GET(durableAskStatusRequest(
    'durable-viewer-status-forbidden-0001'
  ));
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.code, 'RAG_CAPABILITY_FORBIDDEN');
  assert.equal(existsSync(runtime.root), false);
});

test('GET durable result by idempotency key requires runtime-management capability before I/O', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  process.env.RAG_SINGLE_TENANT_ROLE = 'viewer';

  const response = await GET(durableAskStatusRequest(
    'durable-viewer-result-forbidden-0001',
    { includeResult: true }
  ));
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.code, 'RAG_CAPABILITY_FORBIDDEN');
  assert.equal(existsSync(runtime.root), false);
});

test('POST rejects disabled durable execution before retrieval or model work', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'off' });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(durableMilvusAskRequest(
    'disabled durable query',
    'durable-disabled-0001'
  ));
  const body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.code, 'DURABLE_ASK_DISABLED');
  assert.equal(getMilvusSignals().search, 0);
  assert.equal(getModelSignals().embed, 0);
  assert.equal(getModelSignals().generate, 0);
  assert.equal(existsSync(runtime.root), false);
});

test('POST durable execution persists a minimal checkpoint and replays one result', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  const idempotencyKey = 'durable-replay-0001';
  const question = 'private durable replay question';
  const resultWithPrivateQueryAliases = denseResult();
  Object.assign(resultWithPrivateQueryAliases.metadata, {
    source: 'https://files.example.test/private.pdf?X-Amz-Signature=signed-secret',
    userQuery: question,
    query_text: question,
    questionText: question,
    apiToken: 'durable-secret-token',
    input: {
      rawQuery: question,
    },
  });
  setMilvusFixture({ searchResults: [resultWithPrivateQueryAliases] });
  resetModelSignals();

  const firstResponse = await POST(durableMilvusAskRequest(
    question,
    idempotencyKey
  ));
  const firstBody = await firstResponse.json();
  assert.equal(firstResponse.status, 200, firstResponse.status === 200 ? undefined : formatDurableFirstPostDiagnostic({
    status: firstResponse.status, body: firstBody, milvusSignals: getMilvusSignals(), modelSignals: getModelSignals(), scopedAgentCalls: getScopedAgentSignals().length,
  }));
  assert.equal(firstBody.answer, 'generated answer');
  assert.equal(firstBody.question, undefined);
  assert.equal(firstBody.context, undefined);
  assert.equal(firstBody.retrievalDetails, undefined);
  assert.equal(firstBody.evidence[0].content, undefined);
  assert.equal(firstBody.evidence[0].metadata, undefined);
  assert.equal(firstBody.evidence[0].source, undefined);
  assert.equal(firstBody.evidence[0].documentId, 'dense-doc-a');
  assert.equal(firstResponse.headers.get('x-rag-durable-status'), 'completed');
  assert.equal(firstResponse.headers.get('x-rag-durable-replay'), 'false');
  const threadId = firstResponse.headers.get('x-rag-durable-thread-id');
  assert.match(threadId, /^rag-ask-/);

  const firstSignals = getModelSignals();
  const replayResponse = await POST(durableMilvusAskRequest(
    question,
    idempotencyKey
  ));
  const replayBody = await replayResponse.json();
  assert.equal(replayResponse.status, 200);
  assert.deepEqual(replayBody, firstBody);
  assert.equal(replayResponse.headers.get('x-rag-durable-replay'), 'true');
  assert.deepEqual(getModelSignals(), firstSignals);

  const statusResponse = await GET(durableAskStatusRequest(
    idempotencyKey,
    { includeResult: true }
  ));
  const statusBody = await statusResponse.json();
  assert.equal(statusResponse.status, 200);
  assert.equal(statusBody.durable.status, 'completed');
  assert.equal(statusBody.durable.resultAvailable, true);
  assert.equal(statusBody.result.body.answer, 'generated answer');
  assert.equal(statusBody.result.body.question, undefined);
  assert.equal(getModelSignals().generate, 1);

  const checkpointText = await readTreeText(
    path.join(runtime.root, 'checkpoints')
  );
  const resultText = await readTreeText(
    path.join(runtime.root, 'ask-results')
  );
  assert.equal(checkpointText.includes(question), false);
  assert.equal(checkpointText.includes('generated answer'), false);
  assert.equal(resultText.includes(question), false);
  assert.equal(resultText.includes('durable-secret-token'), false);
  assert.equal(resultText.includes('signed-secret'), false);
  assert.equal(resultText.includes('dense evidence'), false);
  assert.equal(resultText.includes('generated answer'), true);

  const changedResponse = await POST(durableMilvusAskRequest(
    question + ' changed',
    idempotencyKey
  ));
  const changedBody = await changedResponse.json();
  assert.equal(changedResponse.status, 409);
  assert.ok([
    'DOCUMENT_VERSION_MISMATCH',
    'JOB_FINGERPRINT_MISMATCH',
  ].includes(changedBody.code));
  assert.equal(getModelSignals().generate, 1);
});

test('durable workflow metrics retain only public counters and never raw execution payloads', () => {
  const projected = sanitizeDurableAskReplayValue({ success: true, answer: 'answer', workflow: { steps: [{
    step: 'agent_model_answer', status: 'completed', input: 'PRIVATE_PROMPT', output: 'PRIVATE_OUTPUT', metadata: { context: 'PRIVATE_CONTEXT' },
    metrics: { evidenceCount: 0, toolCallCount: 1, answerCharacterCount: -1, stopReason: 'budget', prompt: 'PRIVATE_PROMPT', extra: { text: 'PRIVATE_CONTEXT' } },
  }] } });
  assert.deepEqual(projected.workflow.steps[0].metrics, { evidenceCount: 0, toolCallCount: 1, stopReason: 'budget' });
  assert.doesNotMatch(JSON.stringify(projected), /PRIVATE_/);
});

test('POST durable createAgent replay preserves safe agent and workflow diagnostics', async t => {
  await configureDurableAskRoute(t, { mode: 'active' });
  const idempotencyKey = 'durable-agentic-replay-0001';
  setMilvusFixture({ searchResults: [denseResult()] });
  const diagnostics = scopedDiagnosticsFixture();
  setScopedAgentFixture({
    answer: 'durable scoped answer',
    diagnostics: {
      ...diagnostics,
      prompt: 'must-not-persist-diagnostics-prompt',
      usage: { ...diagnostics.usage, rawProvider: 'must-not-persist-provider' },
      citations: { ...diagnostics.citations, context: 'must-not-persist-context' },
    },
  });
  resetModelSignals();

  const firstResponse = await POST(durableAgenticAskRequest(idempotencyKey));
  const firstBody = await firstResponse.json();
  assert.equal(firstResponse.status, 200, firstResponse.status === 200 ? undefined : formatDurableFirstPostDiagnostic({
    status: firstResponse.status,
    body: firstBody,
    milvusSignals: getMilvusSignals(),
    modelSignals: getModelSignals(),
    scopedAgentCalls: getScopedAgentSignals().length,
  }));
  assert.deepEqual(firstBody.agent, {
    runtime: 'langchain-create-agent-v1',
    toolCallCount: 1,
    servedEvidenceIds: ['dense-a'],
    diagnostics,
  });
  assert.equal(firstBody.workflow.runtime, 'langchain-create-agent-v1');
  assert.deepEqual(
    firstBody.workflow.steps.map(step => step.step),
    [
      'retrieve_original',
      'agent_model_request_tool',
      'read_scoped_rag_context',
      'agent_model_answer',
    ]
  );
  assert.equal(firstBody.workflow.steps[0].metadata, undefined);
  assert.equal(firstBody.workflow.steps[0].metrics.evidenceCount, 1);
  assert.equal(firstBody.context, undefined);
  assert.equal(firstBody.retrievalDetails, undefined);
  const firstAgentSignals = getScopedAgentSignals();

  const replayResponse = await POST(durableAgenticAskRequest(idempotencyKey));
  const replayBody = await replayResponse.json();
  assert.equal(replayResponse.status, 200);
  assert.deepEqual(replayBody, firstBody);
  assert.equal(replayResponse.headers.get('x-rag-durable-replay'), 'true');
  assert.deepEqual(getScopedAgentSignals(), firstAgentSignals);

  t.after(() => setScopedAgentPromptVersion('scoped-rag-answer-v2'));
  setScopedAgentPromptVersion('scoped-rag-answer-next-fixture');
  const changedPromptResponse = await POST(durableAgenticAskRequest(idempotencyKey));
  assert.equal(changedPromptResponse.status, 409);
  assert.deepEqual(getScopedAgentSignals(), firstAgentSignals);
});

test('POST durable bounded replay preserves the final evidence and rejects a mode change', async t => {
  await configureDurableAskRoute(t, { mode: 'active' });
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'bounded';
  t.after(() => { delete process.env.RAG_AGENTIC_RETRIEVAL_MODE; });
  const key = 'durable-bounded-replay-0001';
  setMilvusFixture({ searchResultsByCall: [[denseResult()], [{ ...denseResult(), id: 'followup-b', content: 'FOLLOWUP_FACT' }]] });
  setScopedAgentFixture({ answer: 'final [1][2]', followupQuery: 'Expanded fact', answerDisposition: 'answer' });
  const firstResponse = await POST(durableAgenticAskRequest(key));
  const first = await firstResponse.json();
  assert.equal(firstResponse.status, 200, firstResponse.status === 200 ? undefined : formatDurableBoundedFirstPostDiagnostic({
    status: firstResponse.status,
    body: first,
    milvusSignals: getMilvusSignals(),
    modelSignals: getModelSignals(),
    scopedAgentCalls: getScopedAgentSignals().length,
  }));
  assert.equal(first.agent.retrievalMode, 'bounded');
  assert.equal(first.agent.decisionMode, 'structured');
  assert.equal(first.agent.answerDisposition, 'answer');
  assert.equal(first.agent.searchCallCount, 1);
  assert.deepEqual(first.agent.servedEvidenceIds, ['dense-a', 'followup-b']);
  assert.equal(first.context, undefined);
  assert.equal(first.retrievalDetails, undefined);
  const calls = getMilvusSignals().search;
  const replayResponse = await POST(durableAgenticAskRequest(key));
  assert.deepEqual(await replayResponse.json(), first);
  assert.equal(replayResponse.headers.get('x-rag-durable-replay'), 'true');
  assert.equal(getMilvusSignals().search, calls);
  process.env.RAG_AGENTIC_DECISION_MODE = 'native-tools';
  const changedDecision = await POST(durableAgenticAskRequest(key));
  assert.equal(changedDecision.status, 409);
  assert.equal(getMilvusSignals().search, calls);
  delete process.env.RAG_AGENTIC_DECISION_MODE;
  process.env.RAG_AGENTIC_RETRIEVAL_MODE = 'snapshot';
  const changed = await POST(durableAgenticAskRequest(key));
  assert.equal(changed.status, 409);
  assert.equal(getMilvusSignals().search, calls);
});

test('POST maps durable result capacity exhaustion to 503', async t => {
  await configureDurableAskRoute(t, {
    mode: 'active',
    resultMaxArtifacts: 1,
  });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const first = await POST(durableMilvusAskRequest(
    'capacity first query',
    'durable-capacity-0001',
    undefined,
    'ask-durable-capacity-regression'
  ));
  assert.equal(first.status, 200);

  const exhausted = await POST(durableMilvusAskRequest(
    'capacity second query',
    'durable-capacity-0002'
  ));
  const body = await exhausted.json();
  assert.equal(exhausted.status, 503);
  assert.equal(body.code, 'DURABLE_ASK_RESULT_CAPACITY');
});

test('durable failure diagnostics preserve the pre-mapping static cause chain without private data', async t => {
  await configureDurableAskRoute(t, { mode: 'active', resultMaxArtifacts: 1 });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  const logs = [];
  t.mock.method(console, 'error', (...values) => logs.push(values));
  const requestId = 'ask-durable-diagnostic-capacity';
  const first = await POST(durableMilvusAskRequest('diagnostic first', 'durable-diag-capacity-0001', undefined, requestId));
  assert.equal(first.status, 200);
  const response = await POST(durableMilvusAskRequest('diagnostic second private query', 'durable-diag-capacity-0002', undefined, requestId));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'DURABLE_ASK_RESULT_CAPACITY');
  const entries = logs.filter(values => values[0] === '[Ask API] durable failure diagnostic').map(values => values[1]);
  assert.equal(entries.length, 1);
  const diagnostic = entries[0];
  assert.equal(diagnostic.stage, 'durable-catch');
  assert.equal(diagnostic.status, 503);
  assert.equal(diagnostic.mappedCode, 'DURABLE_ASK_RESULT_CAPACITY');
  assert.equal(diagnostic.publicCode, null);
  assert.ok(diagnostic.codeChain.includes('DURABLE_ASK_RESULT_CAPACITY'));
  assert.equal(diagnostic.requestIdHash, createHash('sha256').update('ask-durable-error/v1\0').update(requestId).digest('hex'));
  assert.ok(Object.isFrozen(diagnostic));
  assert.doesNotMatch(JSON.stringify(diagnostic), /diagnostic second|private query|ask-route-token|durable-diag-capacity|ask-durable-diagnostic-capacity|message|stack|localhost/);
});

test('durable failure diagnostics cover persisted 5xx returns without changing replay responses', async t => {
  await configureDurableAskRoute(t, { mode: 'active', tombstoneRetentionMs: 1 });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  const idempotencyKey = 'durable-diag-return-0001';
  const requestId = 'ask-durable-diagnostic-return';
  const request = () => durableMilvusAskRequest('diagnostic return', idempotencyKey, undefined, requestId);
  const seed = await POST(request());
  assert.equal(seed.status, 200);
  const status = (await (await GET(durableAskStatusRequest(idempotencyKey))).json()).durable;
  const durable = await import('@/lib/rag/core/durable-ask-workflow');
  const runtimeModule = await import('@/lib/rag/core/durable-workflow-runtime');
  const { createRetrievalScope } = await import('@/lib/security/retrieval-scope');
  const runtime = runtimeModule.getDurableWorkflowRuntime();
  const scope = createRetrievalScope({ tenantId: 'tenant-a', corpusId: 'corpus-a', enforceIsolation: true });
  const checkpoint = await durable.inspectDurableAsk({
    threadId: status.threadId,
    scope,
    checkpointStore: runtime.checkpointStore,
    resultStore: runtime.resultStore,
    integrityKey: runtime.integrityKey,
  });
  const deleted = await PATCH(durableAskManagementRequest({
    action: 'delete', threadId: checkpoint.identity.threadId,
    expectedRevision: checkpoint.revision, expectedGenerationId: checkpoint.generationId,
  }));
  assert.equal(deleted.status, 200);
  await new Promise(resolve => setTimeout(resolve, 10));
  // A thrown provider error pauses the workflow. Instead create a legal new
  // generation through the actual store APIs, without forging its readback.
  const sealed = await durable.invokeDurableAsk({
    identity: { threadId: checkpoint.identity.threadId, idempotencyKey, scope, ...checkpoint.job }, checkpointStore: runtime.checkpointStore,
    resultStore: runtime.resultStore, integrityKey: runtime.integrityKey,
    async execute({ stepExecutionId }) {
      return { ...storedDurableRouteResult(stepExecutionId, ''), status: 502,
        body: { success: false, code: 'AGENTIC_QUERY_FAILED', error: 'synthetic safe failure message' } };
    },
  });
  assert.equal(sealed.artifact.result.status, 502);
  const logs = [];
  t.mock.method(console, 'error', (...values) => logs.push(values));
  const response = await POST(request());
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.equal(body.code, 'AGENTIC_QUERY_FAILED');
  const entries = logs.filter(values => values[0] === '[Ask API] durable failure diagnostic').map(values => values[1]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].stage, 'durable-return');
  assert.equal(entries[0].status, 502);
  assert.equal(entries[0].publicCode, 'AGENTIC_QUERY_FAILED');
  assert.equal(entries[0].mappedCode, null);
  assert.deepEqual(entries[0].codeChain, ['AGENTIC_QUERY_FAILED']);
  assert.doesNotMatch(JSON.stringify(entries), /synthetic safe failure|ask-route-token|durable-diag-return|ask-durable-diagnostic-return|message|stack/);
  const replay = await POST(request());
  assert.equal(replay.status, response.status);
  assert.deepEqual(await replay.json(), body);
  assert.equal(replay.headers.get('x-rag-durable-replay'), 'true');
});

test('a broken durable diagnostic sink cannot change the mapped HTTP failure', async t => {
  await configureDurableAskRoute(t, { mode: 'active', resultMaxArtifacts: 1 });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();
  let diagnosticCalls = 0;
  t.mock.method(console, 'error', prefix => {
    if (prefix === '[Ask API] durable failure diagnostic') { diagnosticCalls++; throw new Error('private diagnostic sink failure'); }
  });
  const first = await POST(durableMilvusAskRequest('sink first', 'durable-diag-sink-0001'));
  assert.equal(first.status, 200);
  const response = await POST(durableMilvusAskRequest('sink second', 'durable-diag-sink-0002'));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'DURABLE_ASK_RESULT_CAPACITY');
  assert.equal(diagnosticCalls, 1);
});

test('POST preserves nested durable result integrity failures instead of reporting pause', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const first = await POST(durableMilvusAskRequest(
    'integrity fixture first query',
    'durable-integrity-0001'
  ));
  assert.equal(first.status, 200);
  const reservations = (await findTreeFiles(path.join(
    runtime.root,
    'ask-results'
  ))).filter(file => (
    file.includes(path.sep + 'reservations' + path.sep)
    && /[a-f0-9]{64}\.json$/.test(file)
  ));
  assert.equal(reservations.length, 1);
  await writeFile(
    reservations[0],
    '{"tampered":true}'
  );

  const failed = await POST(durableMilvusAskRequest(
    'integrity fixture first query',
    'durable-integrity-0001'
  ));
  const body = await failed.json();
  assert.equal(failed.status, 503);
  assert.equal(body.code, 'DURABLE_ASK_RESULT_INTEGRITY');
});

test('POST durable execution rejects unsupported multi-instance topology before work', async t => {
  const runtime = await configureDurableAskRoute(t, {
    mode: 'active',
    multiInstance: true,
  });
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const response = await POST(durableMilvusAskRequest(
    'topology guard query',
    'durable-topology-0001'
  ));
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.code, 'DURABLE_WORKFLOW_SHARED_CONTROL_PLANE_REQUIRED');
  assert.equal(getMilvusSignals().search, 0);
  assert.equal(getModelSignals().generate, 0);
  assert.equal(existsSync(runtime.root), false);
});

test('durable filesystem diagnostic retains only the closed operation without changing the HTTP failure', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  const { getDurableWorkflowRuntime } = await import('@/lib/rag/core/durable-workflow-runtime');
  let failure;
  try { await readFile(path.join(runtime.root, 'SYNTHETIC_PRIVATE_DIAGNOSTIC_FILE')); }
  catch (error) { failure = error; }
  assert.equal(failure.code, 'ENOENT');
  t.mock.method(getDurableWorkflowRuntime().checkpointStore, 'save', async () => { throw failure; });
  const logs = [];
  t.mock.method(console, 'error', (...values) => logs.push(values));
  const response = await POST(durableMilvusAskRequest('SYNTHETIC_PRIVATE_DIAGNOSTIC_QUERY', 'durable-io-diagnostic-0001'));
  assert.equal(response.status, 500);
  const records = logs.filter(values => values[0] === '[Ask API] durable failure diagnostic').map(values => values[1]);
  assert.equal(records.length, 1);
  assert.equal(records[0].stage, 'durable-catch');
  assert.equal(records[0].mappedCode, 'ENOENT');
  assert.deepEqual(records[0].codeChain, ['ENOENT']);
  assert.equal(records[0].systemCall, 'open');
  assert.doesNotMatch(JSON.stringify(records[0]), /SYNTHETIC_PRIVATE|message|stack|path/);
  assert.equal(Object.hasOwn(await response.json(), 'systemCall'), false);
});

test('PATCH delete is admin-only, revision-fenced, and purges terminal state', async t => {
  const runtime = await configureDurableAskRoute(t, {
    mode: 'active',
    checkpointMaxThreads: 1,
    resultMaxArtifacts: 1,
  });
  const idempotencyKey = 'durable-delete-0001';
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const completedResponse = await POST(durableMilvusAskRequest(
    'terminal delete query',
    idempotencyKey
  ));
  assert.equal(completedResponse.status, 200);
  const statusResponse = await GET(durableAskStatusRequest(idempotencyKey));
  const checkpoint = (await statusResponse.json()).durable;
  assert.equal(checkpoint.status, 'completed');
  const command = {
    action: 'delete',
    threadId: checkpoint.threadId,
    expectedRevision: checkpoint.revision,
    expectedGenerationId: checkpoint.generationId,
  };

  process.env.RAG_SINGLE_TENANT_ROLE = 'viewer';
  const forbidden = await PATCH(durableAskManagementRequest(command));
  assert.equal(forbidden.status, 403);
  process.env.RAG_SINGLE_TENANT_ROLE = 'owner';

  const staleFence = await PATCH(durableAskManagementRequest({
    ...command,
    expectedRevision: command.expectedRevision + 1,
  }));
  assert.equal(staleFence.status, 409);
  assert.equal((await staleFence.json()).code, 'DURABLE_CHECKPOINT_CONFLICT');

  const deletedResponse = await PATCH(durableAskManagementRequest(command));
  const deleted = await deletedResponse.json();
  assert.equal(deletedResponse.status, 200);
  assert.equal(deletedResponse.headers.get('x-rag-durable-status'), 'deleted');
  assert.equal(deleted.status, 'deleted');
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.checkpointDeleted, true);
  assert.equal(deleted.cleanupResumed, false);
  assert.equal(deleted.resultDeleted, true);
  assert.equal(deleted.resultDeletedCount, 1);
  assert.equal(deleted.generationId, checkpoint.generationId);
  assert.equal(deleted.cleanupAcknowledged, true);
  assert.equal(
    deletedResponse.headers.get('x-rag-durable-generation-id'),
    checkpoint.generationId
  );
  assert.equal(deleted.previousDurable.status, 'completed');
  assert.equal(deleted.previousDurable.resultAvailable, false);
  assert.equal(deleted.durable, undefined);

  const missing = await GET(durableAskStatusRequest(idempotencyKey));
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'DURABLE_WORKFLOW_NOT_FOUND');
  const retainedResultData = (await findTreeFiles(path.join(
    runtime.root,
    'ask-results'
  ))).filter(file => (
    file.includes(path.sep + 'artifacts' + path.sep)
    || file.includes(path.sep + 'reservations' + path.sep)
  ));
  assert.equal(retainedResultData.length, 0);

  const replacement = await POST(durableMilvusAskRequest(
    'replacement after terminal delete',
    'durable-delete-0002'
  ));
  assert.equal(replacement.status, 200);
});

test('PATCH resumes exact generation A cleanup after generation B starts', async t => {
  const runtime = await configureDurableAskRoute(t, {
    mode: 'active',
    resultMaxArtifacts: 4,
    tombstoneRetentionMs: 1,
  });
  const idempotencyKey = 'durable-delete-resume-0001';
  setMilvusFixture({ searchResults: [denseResult()] });
  resetModelSignals();

  const generationAResponse = await POST(durableMilvusAskRequest(
    'generation A cleanup query',
    idempotencyKey,
    undefined,
    'ask-durable-generation-regression'
  ));
  assert.equal(generationAResponse.status, 200);
  const generationAStatus = await GET(durableAskStatusRequest(idempotencyKey));
  const generationA = (await generationAStatus.json()).durable;
  const generationACommand = {
    action: 'delete',
    threadId: generationA.threadId,
    expectedRevision: generationA.revision,
    expectedGenerationId: generationA.generationId,
  };
  const reservations = (await findTreeFiles(path.join(
    runtime.root,
    'ask-results'
  ))).filter(file => (
    file.includes(path.sep + 'reservations' + path.sep)
    && /[a-f0-9]{64}\.json$/.test(file)
  ));
  assert.equal(reservations.length, 1);
  const injectedInvalidEntry = path.join(
    path.dirname(reservations[0]),
    'invalid-entry'
  );
  await writeFile(injectedInvalidEntry, 'transient cleanup fault');

  const interruptedCleanupResponse = await PATCH(
    durableAskManagementRequest(generationACommand)
  );
  const interruptedCleanup = await interruptedCleanupResponse.json();
  assert.equal(interruptedCleanupResponse.status, 503);
  assert.equal(interruptedCleanup.code, 'DURABLE_ASK_RESULT_INTEGRITY');
  await rm(injectedInvalidEntry, { force: true });
  await new Promise(resolve => setTimeout(resolve, 10));

  const generationBResponse = await POST(durableMilvusAskRequest(
    'generation B replacement query',
    idempotencyKey
  ));
  assert.equal(generationBResponse.status, 200);
  const generationBStatus = await GET(durableAskStatusRequest(
    idempotencyKey,
    { includeResult: true }
  ));
  const generationBBody = await generationBStatus.json();
  const generationB = generationBBody.durable;
  assert.notEqual(generationB.generationId, generationA.generationId);
  assert.equal(generationBBody.result.body.answer, 'generated answer');

  const resumedResponse = await PATCH(
    durableAskManagementRequest(generationACommand)
  );
  const resumed = await resumedResponse.json();
  assert.equal(resumedResponse.status, 200);
  assert.equal(resumed.cleanupResumed, true);
  assert.equal(resumed.checkpointDeleted, false);
  assert.equal(resumed.resultDeleted, true);
  assert.equal(resumed.resultDeletedCount, 1);
  assert.equal(resumed.cleanupAcknowledged, true);
  assert.equal(resumed.generationId, generationA.generationId);
  assert.equal(resumed.previousDurable, undefined);

  const retainedGenerationBResponse = await GET(durableAskStatusRequest(
    idempotencyKey,
    { includeResult: true }
  ));
  const retainedGenerationB = await retainedGenerationBResponse.json();
  assert.equal(retainedGenerationBResponse.status, 200);
  assert.equal(
    retainedGenerationB.durable.generationId,
    generationB.generationId
  );
  assert.equal(retainedGenerationB.durable.resultAvailable, true);
  assert.equal(retainedGenerationB.result.body.answer, 'generated answer');
  const retainedResultData = (await findTreeFiles(path.join(
    runtime.root,
    'ask-results'
  ))).filter(file => (
    file.includes(path.sep + 'artifacts' + path.sep)
    || file.includes(path.sep + 'reservations' + path.sep)
  ));
  assert.equal(retainedResultData.length, 2);
});

test('PATCH cancellation is admin-only and fences a running durable ask', async t => {
  const runtime = await configureDurableAskRoute(t, { mode: 'active' });
  const idempotencyKey = 'durable-cancel-0001';
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ waitForAbort: true });
  const controller = new AbortController();
  const pending = POST(durableAgenticAskRequest(
    idempotencyKey,
    controller.signal
  ));

  const queryStarted = await waitForScopedAgentSignal();
  if (!queryStarted) {
    controller.abort(new Error('test query-start timeout cleanup'));
    await pending;
  }
  assert.equal(queryStarted, true);
  assert.equal(getScopedAgentSignals().length, 1);
  const runningResponse = await GET(durableAskStatusRequest(idempotencyKey));
  const runningBody = await runningResponse.json();
  assert.equal(runningBody.durable.status, 'running');
  assert.equal(
    getScopedAgentSignals()[0].threadId,
    runningBody.durable.threadId
  );
  const command = {
    action: 'cancel',
    threadId: runningBody.durable.threadId,
    expectedRevision: runningBody.durable.revision,
    expectedGenerationId: runningBody.durable.generationId,
  };

  const activeDelete = await PATCH(durableAskManagementRequest({
    ...command,
    action: 'delete',
  }));
  assert.equal(activeDelete.status, 409);
  assert.equal(
    (await activeDelete.json()).code,
    'DURABLE_WORKFLOW_LEASE_MANAGEMENT_REJECTED'
  );

  process.env.RAG_SINGLE_TENANT_ROLE = 'viewer';
  const forbidden = await PATCH(durableAskManagementRequest(command));
  assert.equal(forbidden.status, 403);
  process.env.RAG_SINGLE_TENANT_ROLE = 'owner';

  const cancelledResponse = await PATCH(durableAskManagementRequest(command));
  const cancelledBody = await cancelledResponse.json();
  assert.equal(cancelledResponse.status, 200);
  assert.equal(cancelledBody.durable.status, 'cancelled');

  controller.abort(new Error('test release'));
  const pendingResponse = await pending;
  assert.equal(pendingResponse.status, 499);
  const finalStatus = await GET(durableAskStatusRequest(idempotencyKey));
  assert.equal((await finalStatus.json()).durable.status, 'cancelled');
  assert.equal(
    (await readTreeText(path.join(runtime.root, 'ask-results'))).length,
    0
  );
});

test('durable fixture step entry reports execution failure instead of leaving the test pending', async () => {
  const startupError = new Error('synthetic checkpoint startup failure');
  const entered = new Promise(() => {});
  await assert.rejects(waitForDurableFixtureStep(entered, Promise.resolve(startupError)), error => (
    error.message === 'Durable fixture execution settled before step entry'
    && error.cause === startupError
  ));
});

test('durable fixture step entry permits a held execution and consumes its later settlement', async () => {
  let release;
  const execution = new Promise(resolve => { release = resolve; });
  await waitForDurableFixtureStep(Promise.resolve(), execution);
  release(new Error('synthetic later execution failure'));
  await new Promise(resolve => setImmediate(resolve));
});

test('PATCH recovery releases an explicitly expired crashed-owner lease', async t => {
  let releaseStep;
  let stale;
  // Release and drain our held step before fixture storage is removed, even
  // when admission or an intermediate assertion fails.
  t.after(async () => { releaseStep?.(); await stale; });
  await configureDurableAskRoute(t, { mode: 'active' });
  const durable = await import('@/lib/rag/core/durable-ask-workflow');
  const runtimeModule = await import('@/lib/rag/core/durable-workflow-runtime');
  const { createRetrievalScope } = await import(
    '@/lib/security/retrieval-scope'
  );
  const durableRuntime = runtimeModule.getDurableWorkflowRuntime();
  const durableScope = createRetrievalScope({
    tenantId: 'tenant-a',
    corpusId: 'corpus-a',
    enforceIsolation: true,
  });
  const idempotencyKey = 'durable-recover-0001';
  const digests = durable.createDurableAskDigests({
    integrityKey: durableRuntime.integrityKey,
    query: 'crashed owner query',
    requestProjection: { kind: 'route-recovery-fixture' },
    routingProjection: { policyId: 'agentic' },
  });
  const identity = {
    threadId: durable.createDurableAskThreadId({
      integrityKey: durableRuntime.integrityKey,
      tenantId: durableScope.tenantId,
      corpusId: durableScope.corpusId,
      actorId: 'actor-a',
      idempotencyKey,
    }),
    idempotencyKey,
    scope: durableScope,
    ...digests,
  };
  let enteredStep;
  const entered = new Promise(resolve => { enteredStep = resolve; });
  const release = new Promise(resolve => { releaseStep = resolve; });
  stale = durable.invokeDurableAsk({
    identity,
    checkpointStore: durableRuntime.checkpointStore,
    resultStore: durableRuntime.resultStore,
    integrityKey: durableRuntime.integrityKey,
    adapterOptions: {
      leaseDurationMs: 900_000,
      now: () => new Date(Date.now() - 86_400_000),
    },
    async execute({ stepExecutionId }) {
      enteredStep();
      await release;
      return storedDurableRouteResult(stepExecutionId, 'stale answer');
    },
  }).catch(error => error);
  await waitForDurableFixtureStep(entered, stale);

  const running = await durable.inspectDurableAsk({
    threadId: identity.threadId,
    scope: durableScope,
    checkpointStore: durableRuntime.checkpointStore,
    resultStore: durableRuntime.resultStore,
    integrityKey: durableRuntime.integrityKey,
  });
  assert.equal(running.status, 'running');
  assert.ok(Date.parse(running.activeStep.leaseExpiresAt) < Date.now());

  const recoveredResponse = await PATCH(durableAskManagementRequest({
    action: 'recover',
    threadId: running.identity.threadId,
    expectedRevision: running.revision,
    expectedGenerationId: running.generationId,
  }));
  const recoveredBody = await recoveredResponse.json();
  assert.equal(recoveredResponse.status, 200);
  assert.equal(recoveredBody.durable.status, 'paused');
  assert.equal(recoveredBody.durable.lastFailureCode, 'EXPIRED_LEASE_RELEASED');

  releaseStep();
  assert.equal((await stale)?.code, 'DURABLE_CHECKPOINT_CONFLICT');
  const resumed = await durable.invokeDurableAsk({
    identity,
    checkpointStore: durableRuntime.checkpointStore,
    resultStore: durableRuntime.resultStore,
    integrityKey: durableRuntime.integrityKey,
    async execute({ stepExecutionId }) {
      return storedDurableRouteResult(stepExecutionId, 'resumed answer');
    },
  });
  assert.equal(resumed.workflow.resumed, true);
  assert.equal(resumed.artifact.result.body.answer, 'resumed answer');
});
test('generation deadline admission-blocks non-cooperative work until it settles', async () => {
  let releaseTimedOutWork;
  const timedOutWork = new Promise(resolve => { releaseTimedOutWork = resolve; });
  const modelKey = `test-non-cooperative-${Date.now()}`;

  await assert.rejects(
    invokeGenerationWithDeadline({
      modelKey,
      timeoutMs: 10,
      invoke: async signal => {
        assert.equal(signal.aborted, false);
        await timedOutWork;
        return 'late';
      },
    }),
    error => error?.code === 'RAG_GENERATION_TIMEOUT'
  );

  await assert.rejects(
    invokeGenerationWithDeadline({
      modelKey,
      timeoutMs: 10,
      invoke: async () => 'must not start',
    }),
    error => error?.code === 'RAG_GENERATION_PROVIDER_BUSY'
  );

  releaseTimedOutWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    await invokeGenerationWithDeadline({
      modelKey,
      timeoutMs: 50,
      invoke: async signal => {
        assert.equal(signal.aborted, false);
        return 'recovered';
      },
    }),
    'recovered'
  );
});

test('generation admission remains blocked until every concurrent timed-out call settles', async () => {
  const releases = [];
  let calls = 0;
  const modelKey = `test-concurrent-non-cooperative-${Date.now()}`;
  const invoke = async () => {
    calls++;
    if (calls <= 2) {
      return new Promise(resolve => {
        releases.push(() => resolve(`late-${calls}`));
      });
    }
    return 'recovered';
  };

  const timedOutCalls = await Promise.allSettled([
    invokeGenerationWithDeadline({ modelKey, timeoutMs: 10, invoke }),
    invokeGenerationWithDeadline({ modelKey, timeoutMs: 10, invoke }),
  ]);
  assert.deepEqual(
    timedOutCalls.map(result => result.status === 'rejected' ? result.reason.code : 'fulfilled'),
    ['RAG_GENERATION_TIMEOUT', 'RAG_GENERATION_TIMEOUT']
  );
  assert.equal(calls, 2);
  assert.equal(releases.length, 2);

  releases[1]();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(
    invokeGenerationWithDeadline({ modelKey, timeoutMs: 50, invoke }),
    error => error?.code === 'RAG_GENERATION_PROVIDER_BUSY'
  );
  assert.equal(calls, 2);

  releases[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    await invokeGenerationWithDeadline({ modelKey, timeoutMs: 50, invoke }),
    'recovered'
  );
  assert.equal(calls, 3);
});

test('generation deadline keeps a stable timeout error when the provider rejects on abort', async () => {
  const modelKey = `test-cooperative-${Date.now()}`;
  await assert.rejects(
    invokeGenerationWithDeadline({
      modelKey,
      timeoutMs: 10,
      invoke: signal => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException(
          'provider observed abort',
          'AbortError'
        )), { once: true });
      }),
    }),
    error => error?.code === 'RAG_GENERATION_TIMEOUT'
  );
});

test('generation request cancellation stays distinct from timeout and tracks non-cooperative work', async () => {
  const controller = new AbortController();
  let releaseCancelledWork;
  const cancelledWork = new Promise(resolve => { releaseCancelledWork = resolve; });
  const modelKey = `test-request-cancel-${Date.now()}`;
  const cancelled = invokeGenerationWithDeadline({
    modelKey,
    timeoutMs: 1000,
    signal: controller.signal,
    invoke: async signal => {
      assert.equal(signal.aborted, false);
      await cancelledWork;
      return 'late';
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('private disconnect reason'));

  await assert.rejects(cancelled, error => {
    assert.equal(error?.code, 'RAG_REQUEST_ABORTED');
    assert.equal(error.message.includes('private disconnect reason'), false);
    return true;
  });
  await assert.rejects(
    invokeGenerationWithDeadline({
      modelKey,
      timeoutMs: 1000,
      invoke: async () => 'must not start',
    }),
    error => error?.code === 'RAG_GENERATION_PROVIDER_BUSY'
  );

  releaseCancelledWork();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    await invokeGenerationWithDeadline({
      modelKey,
      timeoutMs: 1000,
      invoke: async () => 'recovered',
    }),
    'recovered'
  );
});

test('POST propagates NextRequest.signal and returns a stable cancellation envelope', async t => {
  const errorLogs = [];
  t.mock.method(console, 'error', (...values) => errorLogs.push(values));
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ waitForAbort: true });
  const controller = new AbortController();
  const pendingResponse = POST(askRequest(controller.signal));

  const queryStarted = await waitForScopedAgentSignal();
  if (!queryStarted) {
    controller.abort(new Error('test query-start timeout cleanup'));
    await pendingResponse;
  }
  assert.equal(queryStarted, true);
  assert.equal(getScopedAgentSignals().length, 1);
  controller.abort(new Error('private HTTP disconnect'));

  const response = await pendingResponse;
  const body = await response.json();
  const serialized = JSON.stringify({ body, errorLogs });
  assert.equal(response.status, 499);
  assert.equal(body.code, 'RAG_REQUEST_ABORTED');
  assert.equal(body.rag.error.code, 'RAG_REQUEST_ABORTED');
  assert.equal(response.headers.get('x-rag-status'), 'failed');
  assert.equal(serialized.includes('private HTTP disconnect'), false);
  assert.equal(getScopedAgentSignals()[0].signal.aborted, true);
});

test('POST maps terminal agentic failure to a content-free partial Kernel envelope', async t => {
  const errorLogs = [];
  t.mock.method(console, 'error', (...values) => errorLogs.push(values));
  setMilvusFixture({
    searchResults: [{
      ...denseResult(),
      content: 'private evidence content',
      metadata: {
        ...denseResult().metadata,
        private_metadata: 'must not leak on failure',
      },
    }],
  });
  setScopedAgentFixture({
    error: 'private provider failure: sk-do-not-leak',
    code: 'RAG_AGENT_PROVIDER_FAILED',
  });

  const response = await POST(askRequest());
  const body = await response.json();
  const serialized = JSON.stringify(body);
  const serializedLogs = JSON.stringify(errorLogs);

  assert.equal(response.status, 502);
  assert.equal(body.code, 'AGENTIC_QUERY_FAILED');
  assert.equal(body.rag.status, 'failed');
  assert.equal(body.rag.evidence[0].id, 'dense-a');
  assert.equal(body.rag.execution.stop_reason, 'failed');
  assert.deepEqual(
    body.rag.execution.transitions.slice(-2).map(transition => [
      transition.from,
      transition.to,
      transition.reason,
    ]),
    [
      ['evidence_ready', 'generating', 'agentic_generation_started'],
      ['generating', 'failed', 'agentic_generation_failed'],
    ]
  );
  assert.equal(response.headers.get('x-rag-policy'), 'agentic');
  assert.equal(response.headers.get('x-rag-status'), 'failed');
  for (const privateValue of [
    'private evidence content',
    'private provider failure',
    'sk-do-not-leak',
    'private_metadata',
  ]) {
    assert.equal(serialized.includes(privateValue), false);
    assert.equal(serializedLogs.includes(privateValue), false);
  }
  assert.match(serializedLogs, /RAG_POLICY_EXECUTION_FAILED/);
});

test('POST maps generation timeout to a stable 504 response and stage log', async t => {
  const errorLogs = [];
  t.mock.method(console, 'error', (...values) => errorLogs.push(values));
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({
    error: 'private provider timeout detail',
    code: 'RAG_GENERATION_TIMEOUT',
  });

  const response = await POST(askRequest());
  const body = await response.json();
  const serialized = JSON.stringify({ body, errorLogs });

  assert.equal(response.status, 504);
  assert.equal(body.code, 'RAG_GENERATION_TIMEOUT');
  assert.equal(body.rag.error.code, 'RAG_GENERATION_TIMEOUT');
  assert.match(JSON.stringify(errorLogs), /"failureStage":"generation"/);
  assert.match(JSON.stringify(errorLogs), /"innerCode":"RAG_GENERATION_TIMEOUT"/);
  assert.equal(serialized.includes('private provider timeout detail'), false);
});

test('POST preserves the partial agentic envelope when model construction fails', async t => {
  const errorLogs = [];
  t.mock.method(console, 'error', (...values) => errorLogs.push(values));
  setMilvusFixture({ searchResults: [denseResult()] });
  setScopedAgentFixture({ answer: 'must not run' });
  resetModelSignals();
  setCreateLLMError('private model factory configuration');

  try {
    const response = await POST(askRequest());
    const body = await response.json();
    const serialized = JSON.stringify({ body, errorLogs });

    assert.equal(response.status, 502);
    assert.equal(body.code, 'AGENTIC_QUERY_FAILED');
    assert.equal(body.rag.evidence[0].id, 'dense-a');
    assert.deepEqual(
      body.rag.execution.transitions.slice(-2).map(transition => transition.to),
      ['generating', 'failed']
    );
    assert.equal(body.rag.execution.stop_reason, 'failed');
    assert.equal(getScopedAgentSignals().length, 0);
    assert.equal(serialized.includes('private model factory configuration'), false);
  } finally {
    resetModelSignals();
  }
});

test('POST maps terminal createAgent budgets to a max_steps failure envelope', async t => {
  t.mock.method(console, 'error', () => {});

  for (const code of ['RAG_AGENT_MAX_STEPS', 'RAG_AGENT_TOOL_LIMIT']) {
    setMilvusFixture({ searchResults: [denseResult()] });
    setScopedAgentFixture({ error: 'private agent budget detail', code });

    const response = await POST(askRequest());
    const body = await response.json();

    assert.equal(response.status, 502);
    assert.equal(body.code, 'AGENTIC_QUERY_FAILED');
    assert.equal(body.rag.execution.stop_reason, 'max_steps');
    assert.deepEqual(
      body.rag.execution.transitions.slice(-2).map(transition => transition.to),
      ['generating', 'failed']
    );
    assert.equal(JSON.stringify(body).includes('private agent budget detail'), false);
  }
});

async function waitForScopedAgentSignal(timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (
    getScopedAgentSignals().length === 0
    && Date.now() < deadline
  ) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return getScopedAgentSignals().length > 0;
}

function waitForDurableFixtureStep(entered, execution) {
  // A pre-step failure never resolves entered. Race terminal execution instead
  // of turning a real failure into an event-loop cancellation of later tests.
  return Promise.race([entered, execution.then(outcome => {
    throw new Error('Durable fixture execution settled before step entry', { cause: outcome });
  })]);
}

const durableAskRouteEnvironmentKeys = [
  'RAG_DURABLE_ASK_MODE',
  'RAG_DURABLE_WORKFLOW_STORE_ROOT',
  'RAG_DURABLE_WORKFLOW_INTEGRITY_KEY',
  'RAG_DURABLE_WORKFLOW_MULTI_INSTANCE',
  'RAG_DURABLE_WORKFLOW_REQUIRE_SHARED_CONTROL_PLANE',
  'RAG_DURABLE_WORKFLOW_CONTROL_PLANE',
  'RAG_DURABLE_WORKFLOW_LEASE_MS',
  'RAG_DURABLE_WORKFLOW_MAX_THREADS',
  'RAG_DURABLE_WORKFLOW_RESULT_MAX_ARTIFACTS',
  'RAG_DURABLE_WORKFLOW_TOMBSTONE_RETENTION_MS',
  'RAG_ORDERED_CONTEXT_MODE',
  'MILVUS_HYBRID_MODE',
  'MILVUS_HYBRID_ENABLED',
  'RAG_MIROFISH_GRAPH_MODE',
  'RAG_PDF_VISUAL_MODE',
  'RAG_AGENTIC_RUNTIME', 'RAG_AGENTIC_RETRIEVAL_MODE', 'RAG_AGENTIC_DECISION_MODE',
  'RAG_SINGLE_TENANT_ROLE',
];

function useOidcRoute(t) {
  const previousMode = process.env.RAG_ACCESS_MODE;
  process.env.RAG_ACCESS_MODE = 'oidc';
  setOidcRouteActor('oidc-actor-a');
  t.after(() => {
    if (previousMode === undefined) delete process.env.RAG_ACCESS_MODE;
    else process.env.RAG_ACCESS_MODE = previousMode;
    setOidcRouteActor('oidc-actor-a');
  });
}

async function configureDurableAskRoute(
  t,
  {
    mode,
    multiInstance = false,
    leaseDurationMs,
    checkpointMaxThreads = 64,
    resultMaxArtifacts,
    tombstoneRetentionMs,
  } = {}
) {
  const parent = await mkdtemp(path.join(tmpdir(), 'ask-durable-route-'));
  const root = path.join(parent, 'runtime');
  const snapshot = Object.fromEntries(
    durableAskRouteEnvironmentKeys.map(key => [key, process.env[key]])
  );
  for (const key of durableAskRouteEnvironmentKeys) delete process.env[key];
  Object.assign(process.env, {
    RAG_DURABLE_ASK_MODE: mode ?? 'active',
    RAG_DURABLE_WORKFLOW_STORE_ROOT: root,
    RAG_DURABLE_WORKFLOW_INTEGRITY_KEY:
      'ask-route-durable-integrity-key-0123456789abcdef',
    RAG_DURABLE_WORKFLOW_CONTROL_PLANE: 'file',
    RAG_DURABLE_WORKFLOW_MAX_THREADS: String(checkpointMaxThreads),
    RAG_ORDERED_CONTEXT_MODE: 'off',
    MILVUS_HYBRID_MODE: 'off',
    RAG_MIROFISH_GRAPH_MODE: 'off',
    RAG_PDF_VISUAL_MODE: 'off',
    RAG_SINGLE_TENANT_ROLE: 'owner',
  });
  if (multiInstance) {
    process.env.RAG_DURABLE_WORKFLOW_MULTI_INSTANCE = 'true';
  }
  if (leaseDurationMs !== undefined) {
    process.env.RAG_DURABLE_WORKFLOW_LEASE_MS = String(leaseDurationMs);
  }
  if (resultMaxArtifacts !== undefined) {
    process.env.RAG_DURABLE_WORKFLOW_RESULT_MAX_ARTIFACTS = String(
      resultMaxArtifacts
    );
  }
  if (tombstoneRetentionMs !== undefined) {
    process.env.RAG_DURABLE_WORKFLOW_TOMBSTONE_RETENTION_MS = String(
      tombstoneRetentionMs
    );
  }
  t.after(async () => {
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(parent, { recursive: true, force: true });
  });
  return { parent, root };
}

function storedDurableRouteResult(traceId, answer) {
  return {
    schemaVersion: 'rag-durable-ask-http-v1',
    status: 200,
    headers: {
      'x-rag-status': 'completed',
      'x-rag-trace-id': traceId,
    },
    body: { success: true, answer },
  };
}

function durableMilvusAskRequest(question, idempotencyKey, signal, requestId = 'ask-route-durable-test') {
  return new NextRequest('http://localhost/api/ask', {
    method: 'POST',
    signal,
    headers: {
      authorization: 'Bearer ask-route-token',
      'content-type': 'application/json',
      'x-request-id': requestId,
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({
      question,
      executionMode: 'durable',
      storageBackend: 'milvus',
      corpusId: 'corpus-a',
      topK: 2,
    }),
  });
}

function durableAgenticAskRequest(idempotencyKey, signal) {
  return new NextRequest('http://localhost/api/ask', {
    method: 'POST',
    signal,
    headers: {
      authorization: 'Bearer ask-route-token',
      'content-type': 'application/json',
      'x-request-id': 'ask-route-durable-agentic-test',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({
      question: 'What is scoped?',
      executionMode: 'durable',
      storageBackend: 'milvus',
      useAgenticRAG: true,
      corpusId: 'corpus-a',
      topK: 2,
    }),
  });
}

function durableAskStatusRequest(
  idempotencyKey,
  { includeResult = false, threadId } = {}
) {
  const query = new URLSearchParams({ corpusId: 'corpus-a' });
  if (includeResult) query.set('includeResult', 'true');
  if (threadId) query.set('threadId', threadId);
  return new NextRequest('http://localhost/api/ask?' + query, {
    method: 'GET',
    headers: {
      authorization: 'Bearer ask-route-token',
      'x-request-id': 'ask-route-durable-status-test',
      'idempotency-key': idempotencyKey,
    },
  });
}

function durableAskManagementRequest(command) {
  return new NextRequest('http://localhost/api/ask?corpusId=corpus-a', {
    method: 'PATCH',
    headers: {
      authorization: 'Bearer ask-route-token',
      'content-type': 'application/json',
      'x-request-id': 'ask-route-durable-management-test',
    },
    body: JSON.stringify(command),
  });
}

async function readTreeText(root) {
  if (!existsSync(root)) return '';
  const entries = await readdir(root, { withFileTypes: true });
  const parts = [];
  for (const entry of entries.sort((left, right) => (
    left.name.localeCompare(right.name)
  ))) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) parts.push(await readTreeText(target));
    else if (entry.isFile()) parts.push(await readFile(target, 'utf8'));
  }
  return parts.join('\n');
}

async function findTreeFiles(root) {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  return (await Promise.all(entries.map(async entry => {
    const target = path.join(root, entry.name);
    return entry.isDirectory() ? findTreeFiles(target) : [target];
  }))).flat();
}

const pdfVisualRouteEnvironmentKeys = [
  'RAG_PDF_VISUAL_MODE',
  'RAG_PDF_VISUAL_MODEL',
  'RAG_PDF_VISUAL_STORE_ROOT',
  'RAG_PDF_VISUAL_MULTI_INSTANCE',
  'RAG_PDF_VISUAL_REQUIRE_SHARED_CONTROL_PLANE',
  'RAG_ORDERED_CONTEXT_MODE',
  'MILVUS_HYBRID_MODE',
  'MILVUS_HYBRID_ENABLED',
  'RAG_MIROFISH_GRAPH_MODE',
];

async function configurePdfVisualRouteEnvironment(
  t,
  { mode, model, multiInstance = false }
) {
  const root = await mkdtemp(path.join(tmpdir(), 'ask-pdf-visual-route-'));
  const snapshot = Object.fromEntries(
    pdfVisualRouteEnvironmentKeys.map(key => [key, process.env[key]])
  );
  for (const key of pdfVisualRouteEnvironmentKeys) delete process.env[key];
  Object.assign(process.env, {
    RAG_PDF_VISUAL_MODE: mode,
    RAG_PDF_VISUAL_STORE_ROOT: root,
    RAG_ORDERED_CONTEXT_MODE: 'off',
    MILVUS_HYBRID_MODE: 'off',
    RAG_MIROFISH_GRAPH_MODE: 'off',
  });
  if (model) process.env.RAG_PDF_VISUAL_MODEL = model;
  if (multiInstance) process.env.RAG_PDF_VISUAL_MULTI_INSTANCE = 'true';
  t.after(async () => {
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function createPdfVisualRouteFixture(t, mode) {
  const root = await configurePdfVisualRouteEnvironment(t, {
    mode,
    model: 'vision-model-a',
  });
  const source = new TextEncoder().encode('%PDF-1.7 visual route fixture');
  const imageBytes = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x01, 0x02, 0x03, 0x04,
  ]);
  const identity = pdfVisualIdentity();
  const manifest = buildPdfAssetManifest({
    source,
    sourceName: 'visual.pdf',
    documentId: identity.documentId,
    documentVersion: identity.documentVersion,
    parsed: {
      text: 'page one chart',
      pages: 1,
      pageTexts: ['page one chart'],
      parseMethod: 'pdf-parse-v2',
    },
    scope: miroFishRouteScope(),
    trustLevel: identity.trustLevel,
    pageImages: [{
      pageNumber: 1,
      imageRef: 'pages/page-0001.png',
      contentDigest: sha256PdfAsset(imageBytes),
      width: 1,
      height: 1,
      byteLength: imageBytes.byteLength,
      mimeType: 'image/png',
    }],
  });
  const store = new FilePdfAssetStore(root);
  await store.put({
    manifest,
    pageImages: [{ pageNumber: 1, bytes: imageBytes }],
  });
  return { root, store, manifest, identity };
}

function pdfVisualIdentity() {
  return {
    tenantId: 'tenant-a',
    corpusId: 'corpus-a',
    documentId: 'pdf:sha256:route-a',
    documentVersion: 'sha256:pdf-route-a',
    trustLevel: 'external',
  };
}

function pdfDenseResult(identity) {
  return {
    id: 'pdf-dense-a',
    content: 'dense PDF evidence',
    metadata: {
      tenant_id: identity.tenantId,
      corpus_id: identity.corpusId,
      document_id: identity.documentId,
      document_version: identity.documentVersion,
      trust_level: identity.trustLevel,
      source: 'visual.pdf',
      type: 'pdf',
    },
    score: 0.95,
    distance: 0.05,
  };
}

const miroFishRouteEnvironmentKeys = [
  'RAG_GRAPH_MODE',
  'RAG_MIROFISH_GRAPH_MODE',
  'RAG_MIROFISH_GRAPH_STORE_ROOT',
  'RAG_MIROFISH_GRAPH_DOCUMENT_ID',
  'RAG_MIROFISH_GRAPH_DOCUMENT_VERSION',
  'RAG_MIROFISH_GRAPH_TRUST_LEVEL',
  'RAG_MIROFISH_GRAPH_MULTI_INSTANCE',
  'RAG_MIROFISH_GRAPH_REQUIRE_SHARED_CONTROL_PLANE',
  'RAG_ORDERED_CONTEXT_MODE',
];

function configureCitationRouteEnvironment(t) {
  const keys=['RAG_CITATION_KEYS','RAG_CITATION_ACTIVE_KEY_ID','RAG_CITATION_ISSUER','RAG_CITATION_ENVIRONMENT','RAG_CITATION_KEY_RETIREMENTS','RAG_CITATION_REVOKED_KEY_IDS','RAG_CITATION_TTL_SECONDS','RAG_CITATION_MAX_TTL_SECONDS'];
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  for(const key of keys)delete process.env[key];
  Object.assign(process.env,{RAG_CITATION_KEYS:JSON.stringify({test:Buffer.alloc(32,7).toString('base64')}),RAG_CITATION_ACTIVE_KEY_ID:'test',RAG_CITATION_ISSUER:'chat-test',RAG_CITATION_ENVIRONMENT:'fixture'});
  t.after(()=>{for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}});
}

async function configureMiroFishRouteEnvironment(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'ask-mirofish-route-'));
  const snapshot = Object.fromEntries(
    miroFishRouteEnvironmentKeys.map(key => [key, process.env[key]])
  );
  for (const key of miroFishRouteEnvironmentKeys) delete process.env[key];
  Object.assign(process.env, {
    RAG_MIROFISH_GRAPH_MODE: 'active',
    RAG_MIROFISH_GRAPH_STORE_ROOT: root,
    RAG_ORDERED_CONTEXT_MODE: 'off',
  });
  t.after(async () => {
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function createMiroFishRouteFixture(
  t,
  { documentId, marker, activate }
) {
  const root = await configureMiroFishRouteEnvironment(t);
  const store = new FileMiroFishGraphArtifactStore(root);
  const graph = createMiroFishRouteGraph(documentId, marker);
  const identity = {
    tenantId: 'tenant-a',
    corpusId: 'corpus-a',
    documentId,
    documentVersion: createMiroFishGraphDocumentVersion(graph),
    trustLevel: 'reviewed',
  };
  await store.put(createMiroFishGraphArtifact({ identity, graph }));
  if (activate) {
    await store.compareAndSetActive(miroFishRouteScope(), identity, 0);
  }
  return { root, store, graph, identity };
}

function createMiroFishRouteGraph(documentId, marker) {
  const content = `${marker}: 方案甲提升召回，方案乙降低延迟。`;
  return {
    graph_id: documentId,
    nodes: [{
      uuid: `${documentId}-node-a`,
      name: '方案甲',
      labels: ['方案'],
      summary: '提升召回',
      attributes: { sourceChunks: [`${documentId}-passage`] },
    }, {
      uuid: `${documentId}-node-b`,
      name: '方案乙',
      labels: ['方案'],
      summary: '降低延迟',
      attributes: { sourceChunks: [`${documentId}-passage`] },
    }],
    edges: [{
      uuid: `${documentId}-edge`,
      name: 'COMPARES_WITH',
      fact: content,
      fact_type: 'COMPARES_WITH',
      source_node_uuid: `${documentId}-node-a`,
      target_node_uuid: `${documentId}-node-b`,
      source_node_name: '方案甲',
      target_node_name: '方案乙',
      attributes: { sourceChunks: [`${documentId}-passage`] },
      episodes: [],
    }],
    node_count: 2,
    edge_count: 1,
    artifact_version: 'mirofish-graph-v2',
    passages: [{
      id: `${documentId}-passage`,
      document_id: documentId,
      content,
      index: 0,
      start_offset: 0,
      end_offset: content.length,
    }],
    communities: [],
  };
}

function miroFishRouteScope() {
  return {
    tenantId: 'tenant-a',
    corpusId: 'corpus-a',
    allowedTrustLevels: ['trusted', 'reviewed', 'external'],
    enforceIsolation: true,
  };
}


function configureHybridRouteEnvironment(t, mode) {
  const keys = [
    'MILVUS_HYBRID_MODE',
    'MILVUS_HYBRID_ENABLED',
    'RAG_HYBRID_PROBE_TIMEOUT_MS',
    'RAG_HYBRID_SEARCH_TIMEOUT_MS',
    'RAG_ORDERED_CONTEXT_MODE',
    'RAG_MIROFISH_GRAPH_MODE',
  ];
  const snapshot = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  delete process.env.MILVUS_HYBRID_ENABLED;
  Object.assign(process.env, {
    MILVUS_HYBRID_MODE: mode,
    RAG_ORDERED_CONTEXT_MODE: 'off',
    RAG_MIROFISH_GRAPH_MODE: 'off',
  });
  t.after(() => {
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function askRequest(signal, overrides = {}) {
  return new NextRequest('http://localhost/api/ask', {
    method: 'POST',
    signal,
    headers: {
      authorization: 'Bearer ask-route-token',
      'content-type': 'application/json',
      'x-request-id': 'ask-route-test',
    },
    body: JSON.stringify({
      question: 'What is scoped?',
      storageBackend: 'milvus',
      useAgenticRAG: true,
      corpusId: 'corpus-a',
      topK: 2,
      ...overrides,
    }),
  });
}


function milvusAskRequest(question, overrides = {}) {
  return new NextRequest('http://localhost/api/ask', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ask-route-token',
      'content-type': 'application/json',
      'x-request-id': 'ask-route-ordered-test',
    },
    body: JSON.stringify({
      question,
      storageBackend: 'milvus',
      corpusId: 'corpus-a',
      topK: 2,
      ...overrides,
    }),
  });
}

function orderedRows() {
  return [
    orderedRow('ordered-b', 'doc-b', 0, 1, 'raw-b'),
    orderedRow('ordered-a', 'doc-a', 0, 1, 'raw-a'),
  ];
}

function orderedRow(id, documentId, chunkIndex, totalChunks, originalContent) {
  return {
    id,
    content: 'contextual-' + originalContent,
    source: documentId + '.md',
    metadata_json: JSON.stringify({
      originalContent,
      startOffset: chunkIndex * 10,
      endOffset: chunkIndex * 10 + originalContent.length,
    }),
    tenant_id: 'tenant-a',
    corpus_id: 'corpus-a',
    document_id: documentId,
    trust_level: 'reviewed',
    document_version: 'sha256:' + documentId,
    chunk_index: chunkIndex,
    total_chunks: totalChunks,
  };
}

function hybridResult(content) {
  return {
    id: 'hybrid-a',
    content,
    source: 'hybrid.md',
    metadata: {
      tenant_id: 'tenant-a',
      corpus_id: 'corpus-a',
      document_id: 'hybrid-doc-a',
      document_version: 'hybrid-v1',
      trust_level: 'reviewed',
      lexicalMatch: true,
    },
    score: 0.97,
  };
}

function denseResult() {
  return {
    id: 'dense-a',
    content: 'dense evidence',
    metadata: {
      tenant_id: 'tenant-a',
      corpus_id: 'corpus-a',
      document_id: 'dense-doc-a',
      document_version: 'dense-v1',
      trust_level: 'reviewed',
      source: 'dense.md',
    },
    score: 0.9,
    distance: 0.1,
  };
}
function agenticFixture(overrides = {}) {
  return {
    query: 'What is scoped?',
    originalQuery: 'What is scoped?',
    processedQuery: 'What is scoped?',
    topK: 2,
    similarityThreshold: 0,
    maxRetries: 2,
    gradePassThreshold: 0.5,
    retrievedDocuments: [{
      content: 'private evidence content',
      metadata: {
        tenant_id: 'tenant-a', corpus_id: 'corpus-a', trust_level: 'reviewed',
        document_id: 'document-a', document_version: 'v1',
        private_metadata: 'must not leak on failure',
      },
      score: 0.9,
      relevanceScore: 0.9,
    }],
    originalQueryResults: [],
    processedQueryResults: [],
    context: 'private evidence content',
    answer: 'scoped answer',
    currentStep: 'completed',
    retryCount: 0,
    shouldRewrite: false,
    shouldRetrieve: true,
    workflowSteps: [],
    startTime: 1,
    endTime: 2,
    totalDuration: 1,
    retrievalQuality: { overallScore: 0.9 },
    ...overrides,
  };
}
