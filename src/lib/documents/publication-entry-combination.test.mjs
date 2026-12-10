import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { afterEach } from 'node:test';

// The three public consumers, request preparation, configuration resolver,
// retriever, stage producers and trusted receipts remain real. Only storage,
// SDK transports, generation and citation issuance use deterministic ports.
const constants = await import('@zilliz/milvus2-sdk-node');
const originalFetch = globalThis.fetch;
globalThis.t09cSdkConstants = constants;
const moduleSource = source => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) });
const forbidden = name => `export function ${name}(){throw new Error('Legacy provider must not execute');}`;
const legacy = {
  '@/lib/rag': forbidden('adaptMilvusSearchResultsToEvidence'),
  '@/lib/elasticsearch/client': forbidden('getElasticsearchClient'),
  '@/lib/elasticsearch/config': forbidden('assertElasticsearchConfigured') + forbidden('getElasticsearchRuntimeConfig'),
  '@/lib/elasticsearch/lexical-index': forbidden('searchElasticsearchLexical'),
  '@/lib/embedding-config': forbidden('getEmbeddingConfigSummary'),
  '@/lib/milvus-client': forbidden('getMilvusInstance'),
  '@/lib/milvus-config': forbidden('getMilvusConnectionConfig'),
  '@/lib/vectorization-utils': forbidden('generateQueryEmbedding') + forbidden('selectModelForCollection'),
  '@/lib/rag/retrieval/milvus-elasticsearch-fusion': forbidden('retrieveMilvusElasticsearch'),
};
const pgSource = `export const getPostgresClient=()=>globalThis.t09cEntry.pg;
export const queryPostgres=(client,sql,args)=>client.query(sql,args);export class PostgresQueryError extends Error {}
export function buildPostgresPoolConfig(){throw new Error('This combination fixture must not open a metadata connection');}`;
registerHooks({ resolve(specifier, context, next) {
  if (legacy[specifier]) return moduleSource(legacy[specifier]);
  if (specifier === './corpus-query-runtime') return moduleSource(`export function isCorpusQueryCanaryEnabled(env=process.env){return env.RAG_CORPUS_QUERY_MODE==='private-canary';}export async function searchCorpusDocuments(){throw new Error('This fixture covers the default document layout');}`);
  if (specifier === '@elastic/elasticsearch') return moduleSource(`export class Client {
    constructor(){Object.assign(this,globalThis.t09cEntry.elasticsearch);}
    security={authenticate:async()=>({username:'t09c_reader'}),getUserPrivileges:async()=>({cluster:[],global:[],applications:[],run_as:[],indices:[{names:['codex-generation-seal-*'],privileges:['read','view_index_metadata']}]})};
    async close(){} }`);
  if (specifier === '@zilliz/milvus2-sdk-node') return moduleSource(`export const DataType=globalThis.t09cSdkConstants.DataType,ConsistencyLevelEnum=globalThis.t09cSdkConstants.ConsistencyLevelEnum;
    export class MilvusClient {constructor(){Object.assign(this,globalThis.t09cEntry.milvus);this.connectPromise=Promise.resolve();}async hasCollection(){return {status:{error_code:'Success'}};}async closeConnection(){}}`);
  if (specifier.replace(/\.ts$/, '').endsWith('/postgres/client')) return moduleSource(pgSource);
  if (specifier.endsWith('/publication-reader-capability') || specifier === './publication-reader-capability') {
    return moduleSource(`export async function assertPublicationReaderPostgresCapability(){globalThis.t09cEntry.events.push(['pg-capability']);}`);
  }
  if (specifier === './postgres-config-store' && context.parentURL?.includes('/knowledge/')) {
    return moduleSource(`export class PostgresKnowledgeConfigStore {async getState(){const f=globalThis.t09cEntry;f.events.push(['configuration']);return structuredClone(f.knowledge);}}`);
  }
  if (specifier === './publication-embedding') return moduleSource(`export async function resolvePublicationEmbedding(input){const f=globalThis.t09cEntry;f.events.push(['embedding']);return {config:f.embedding,embedQuery:async()=>[.25,.5]};}`);
  if (specifier === '@/lib/model-config') return moduleSource(`export function createLLM(model,options){const f=globalThis.t09cEntry;f.events.push(['llm',model,options.maxTokens]);return {async invoke(){f.onGenerate?.();return {content:'The deployment follows the published procedure. [1]',response_metadata:{done_reason:'stop'},usage_metadata:{input_tokens:12,output_tokens:8,total_tokens:20}};}};}`);
  if (specifier === '@/lib/rag/citations/publication-runtime') return moduleSource(`export async function issuePublishedAnswerCitations(){globalThis.t09cEntry.events.push(['citations']);return {status:'available',items:[]};}`);
  if (specifier === './runtime' && context.parentURL?.endsWith('/ask/publication-runtime.ts')) {
    return moduleSource(`export async function invokeGenerationWithDeadline(input){input.signal.throwIfAborted();return input.invoke(input.signal);}`);
  }
  if (specifier === '../embedding-index-state') return moduleSource('export function getActiveEmbeddingIndex(){return null;}');
  if (specifier === 'next/server') return next('next/server.js', context);
  if (specifier.startsWith('@/')) return next(pathToFileURL(path.resolve('src', specifier.slice(2) + '.ts')).href, context);
  if (specifier.startsWith('.')) {
    const target = new URL(specifier, context.parentURL);
    if (!existsSync(target) && existsSync(new URL(target.href + '.ts'))) return next(target.href + '.ts', context);
  }
  return next(specifier, context);
} });

const { NextRequest } = await import('next/server.js');
const { POST: askPost } = await import('../../app/api/ask/route.ts');
const { POST: searchPost } = await import('../../app/api/document-search/route.ts');
const { createPublicationEvalRuntime } = await import('../rag/eval/publication-eval-runtime.ts');
const { createLiveAskEvalTarget } = await import('../rag/eval/live-ask-target.ts');
const { createExperimentContract } = await import('../rag/eval/experiment-contract.ts');
const { createDefaultKnowledgeBaseConfig, parseKnowledgeBaseConfig, knowledgeConfigDigest, knowledgeIndexFingerprint } = await import('../knowledge/config-schema.ts');
const { preparePublicationAsset } = await import('./publication-asset-store.ts');
const { createPublicationChunk, publicationManifestEntry, buildPublicationCollectionSchema } = await import('./milvus-publication-generation.ts');
const { generationDocumentDigest } = await import('../elasticsearch/generation-index.ts');
const { canonicalJson } = await import('../rag/eval/canonical-json.ts');
const { closePublicationReaderClients } = await import('./publication-search-runtime.ts');
const { createRerankDeployment, readVerifiedRerankExecution } = await import('./publication-rerank-identity.ts');

const hash = value => createHash('sha256').update(value).digest('hex');
const sha = value => 'sha256:' + hash(value);
const scope = { tenantId: 't09c-tenant', corpusId: 't09c-corpus', enforceIsolation: true,
  allowedTrustLevels: ['trusted', 'reviewed', 'external'] };
const query = 'Describe the deployment procedure in the knowledge base.';
const token = 't09c-fixed-local-test-token';
const savedEnvironment = new Map();
function environment(values) {
  for (const [name, value] of Object.entries(values)) {
    if (!savedEnvironment.has(name)) savedEnvironment.set(name, process.env[name]);
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}
afterEach(async () => {
  await closePublicationReaderClients();
  globalThis.fetch = originalFetch;
  for (const [name, value] of savedEnvironment) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  savedEnvironment.clear();
});

function makeFixture({ rerank = false, threshold, longContent = false } = {}) {
  const embeddingDigest = 'b'.repeat(64), version = '0.15.1';
  const embedding = { model: 'rag-publication-' + embeddingDigest + ':latest',
    revision: sha(JSON.stringify({ schema: 'ollama-publication/v1', digest: embeddingDigest, runtimeVersion: version, numCtx: 8192, truncate: false })),
    dimension: 2, indexSchema: 'milvus-publication/v1' };
  environment({ NODE_ENV: 'test', RAG_UNIFIED_PUBLICATION_MODE: 'active', MODEL_PROVIDER: 'ollama', EMBEDDING_PROVIDER: 'ollama',
    RAG_ACCESS_MODE: 'single-tenant-token', RAG_SINGLE_TENANT_TOKEN: token, RAG_SINGLE_TENANT_ROLE: 'owner',
    RAG_DEFAULT_TENANT_ID: scope.tenantId, RAG_DEFAULT_CORPUS_ID: scope.corpusId, RAG_SEMANTIC_ROUTER: 'off',
    OLLAMA_BASE_URL: 'http://127.0.0.1:11434', OLLAMA_LLM_MODEL: 't09c-model', OLLAMA_EMBEDDING_MODEL: embedding.model,
    RAG_ALLOWED_LLM_MODELS: 't09c-model', RAG_ALLOWED_EMBEDDING_MODELS: embedding.model,
    ELASTICSEARCH_URL: 'https://127.0.0.1:9200', ELASTICSEARCH_USERNAME: 't09c_reader', ELASTICSEARCH_PASSWORD: 'fixture-only',
    ELASTICSEARCH_CA_FINGERPRINT: 'a'.repeat(64), ELASTICSEARCH_CA_CERT_PATH: undefined, ELASTICSEARCH_API_KEY: undefined,
    MILVUS_LOCAL_ADDRESS: '127.0.0.1:19530', MILVUS_TOKEN: 't09c_reader:fixture-only', MILVUS_LOCAL_USERNAME: undefined,
    MILVUS_LOCAL_PASSWORD: undefined, MILVUS_PROVIDER: 'local', MILVUS_DEFAULT_DATABASE: 'default',
    RAG_CORPUS_QUERY_MODE: undefined, RAG_EVAL_TOKEN: token, RERANK_PROVIDER: 'cohere', RERANK_MODEL: 't09c-reranker',
    COHERE_API_KEY: 'fixture-only', COHERE_BASE_URL: 'http://127.0.0.1:9/v2' });
  const content = ['Validate the deployment input.', 'Build the immutable deployment.', 'Verify the deployment output.']
    .map(value => longContent ? value + ' ' + 'Deployment control steps require verification. '.repeat(80) : value);
  const documentId = 't09c-document', collection = 'rag_publication_t09c', indexName = 'codex-generation-seal-' + 'a'.repeat(32);
  const chunks = content.map((text, i) => ({ chunkIndex: i, content: text, trustLevel: 'external', source: 'procedure.txt',
    page: i === 0 ? 1 : 2, startOffset: i * 100, endOffset: i * 100 + text.length, metadata: { source: 'procedure.txt' }, embedding: [.25, .5] }));
  const asset = preparePublicationAsset({ ...scope, documentId, sourceBytes: Buffer.from(content.join('\n')),
    sourceIdentityBytes: Buffer.from(content.join('\n')), originalName: 'procedure.txt', contentType: 'text/plain', sourceKind: 'text',
    embedding, splitter: { name: 'fixture', revision: '1', chunkSize: 100, chunkOverlap: 0 }, chunks });
  const rows = chunks.map(chunk => createPublicationChunk(scope, { ...chunk, documentId, generation: 1, documentVersion: asset.contentVersion }, 2));
  const lexical = rows.map((row, i) => ({ chunk_id: row.id, tenant_id: scope.tenantId, corpus_id: scope.corpusId,
    document_id: documentId, document_version: asset.contentVersion, publication_generation: '1', trust_level: 'external',
    content: content[i], source: 'procedure.txt', start_offset: chunks[i].startOffset, end_offset: chunks[i].endOffset, metadata: chunks[i].metadata }));
  const descriptors = JSON.parse(asset.manifestJson).chunks;
  const milvusManifestJson = canonicalJson(rows.map((row, i) => ({ ...publicationManifestEntry(row), chunkId: row.id, descriptorDigest: descriptors[i].descriptorDigest })));
  const elasticsearchManifestJson = canonicalJson(rows.map((row, i) => ({ chunkIndex: i, chunkId: row.id,
    digest: generationDocumentDigest(lexical[i]), descriptorDigest: descriptors[i].descriptorDigest })));
  const diagnostic = sha('fixture-physical-identity');
  const rawView = { version: 1, tenantId: scope.tenantId, corpusId: scope.corpusId, documents: [{
    documentId, generation: '1', revision: '1', assetId: '00000000-0000-0000-0000-000000000001', assetRevision: '1',
    contentVersion: asset.contentVersion, manifestDigest: asset.manifestDigest, manifestJson: asset.manifestJson,
    descriptors: JSON.parse(asset.chunksJson).map(item => item.descriptorJson), milvusManifestJson,
    milvusManifestDigest: sha(milvusManifestJson), elasticsearchManifestJson, elasticsearchManifestDigest: sha(elasticsearchManifestJson),
    collection, collectionId: '100', milvusConfigurationDigest: diagnostic, milvusEvidenceDigest: diagnostic,
    milvusVerifiedAt: '2026-01-01T00:00:00Z', indexName, indexUuid: 't09c_uuid', ownerMarker: 'a'.repeat(64),
    elasticsearchConfigurationDigest: diagnostic, elasticsearchEvidenceDigest: diagnostic, elasticsearchVerifiedAt: '2026-01-01T00:00:00Z' }] };
  const config = createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision = sha('fixture-parser'); config.embedding = { provider: 'ollama', ...embedding };
  config.retrieval.topK = 2; config.retrieval.strategy = 'hybrid';
  config.retrieval.policy.denseCandidateK = 4; config.retrieval.policy.lexicalCandidateK = 5;
  config.retrieval.rerank = rerank ? { enabled: true, provider: 'cohere', model: 't09c-reranker' } : { enabled: false };
  config.metadata.filter = [{ field: 'filename', operator: 'eq', value: 'procedure.txt' }];
  if (threshold !== undefined) config.retrieval.policy.threshold = { stage: 'rerank', value: threshold };
  config.answer.model = 't09c-model'; config.answer.contextTokenBudget = 512; config.answer.maxOutputTokens = 256;
  const f = { embedding, rawView, rows, lexical, events: [], pins: new Map(), rerankCalls: 0 };
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'http://127.0.0.1:9/v2/rerank');
    assert.equal(options.method, 'POST');
    const input = JSON.parse(options.body); f.events.push(['provider-rerank', input]);
    if (f.rerankFailure) return Response.json({ error: 'fixed fixture failure' }, { status: 503 });
    return Response.json({ results: input.documents.map((_, index) => ({ index, relevance_score: (index + 1) / 10 })) });
  };
  f.activate = (revision = '1', change = () => {}) => {
    const next = structuredClone(config); change(next); const parsed = parseKnowledgeBaseConfig(next);
    const active = { revision, config: parsed, configDigest: knowledgeConfigDigest(parsed), indexFingerprint: knowledgeIndexFingerprint(parsed),
      actorId: 'fixture', source: 'manual', createdAt: '2026-01-01T00:00:00Z' };
    f.knowledge = { version: revision, draft: active, active };
  };
  f.activate();
  f.pg = { async query(sql, args) {
    f.events.push(['pg', sql]);
    if (sql.includes('rag_acquire_publication_reader_pin')) {
      const count = new Set(JSON.parse(args[3]).flatMap(d => d.resources.map(r => JSON.stringify(r)))).size;
      f.pins.set(args[0], count); return { rows: [{ result: { pinId: args[0], kind: 'reader', state: 'active', resourceCount: count, physicalDeletionAuthorized: false } }], rowCount: 1 };
    }
    if (sql.includes('rag_finish_publication_reader_pin')) return { rows: [{ result: { pinId: args[0], kind: 'reader', state: args[3] ? 'released' : 'unknown', resourceCount: f.pins.get(args[0]), physicalDeletionAuthorized: false } }], rowCount: 1 };
    assert.ok(sql.includes('rag_read_publication_view'), 'fixture refuses unknown storage operations');
    assert.equal(args[0], scope.tenantId); assert.equal(args[1], scope.corpusId);
    return { rows: [{ view: structuredClone(f.rawView) }], rowCount: 1 };
  } };
  f.elasticsearch = { indices: { get: async () => ({ [indexName]: { aliases: {}, mappings: { _meta: { generation_owner: 'a'.repeat(64) } }, settings: { index: { uuid: 't09c_uuid', blocks: { write: true } } } } }) },
    search: async request => {
      f.events.push(['lexical', request]); f.onRetrieval?.();
      const encoded = JSON.stringify(request.query);
      return { timed_out: false, _shards: { failed: 0 }, hits: { hits: lexical.filter(row => encoded.includes(row.chunk_id)).map((row, i) => ({
        _id: hash(JSON.stringify([scope.tenantId, scope.corpusId, documentId, '1', row.chunk_id])), _score: 3 - i, _source: row })) } };
    } };
  f.milvus = { describeCollection: async () => ({ status: { error_code: 'Success' }, collection_name: collection, collectionID: '100',
    schema: { name: collection, enable_dynamic_field: false, fields: buildPublicationCollectionSchema(collection, 2).fields.map(field => ({
      name: field.name, data_type: ({ 21: 'VarChar', 5: 'Int64', 101: 'FloatVector' })[field.data_type], is_primary_key: field.is_primary_key ?? false, autoID: false,
      type_params: field.max_length ? [{ key: 'max_length', value: String(field.max_length) }] : field.dim ? [{ key: 'dim', value: String(field.dim) }] : [] })) } }),
    describeIndex: async () => ({ status: { error_code: 'Success' }, index_descriptions: [{ field_name: 'embedding', index_name: 'publication_vector_index', state: 'Finished', params: [{ key: 'index_type', value: 'FLAT' }, { key: 'metric_type', value: 'COSINE' }] }] }),
    search: async request => { f.events.push(['dense', request]); return { status: { error_code: 'Success' }, results: rows.filter(row => JSON.stringify(request.exprValues).includes(row.id)).map((row, i) => ({ ...row, score: .9 - i * .1 })) }; } };
  f.identity = { profile: 'publication-rerank-identity/v1', provider: 'cohere', model: 't09c-reranker', revision: sha('fixture-rerank'), deploymentDigest: sha('fixture-deployment') };
  f.deployment = createRerankDeployment(f.identity, { observe: async () => ({ ...f.identity }), rerank: async request => {
    f.rerankCalls++; f.events.push(['rerank', request]); if (f.rerankFailure) throw new Error('PRIVATE_FIXTURE_FAILURE');
    return { identity: { ...f.identity }, invocationId: request.invocationId, requestDigest: request.requestDigest,
      ranking: request.documents.map((_, index) => ({ index, score: (index + 1) / 10 })) };
  } });
  f.runtime = metadataFilter => createPublicationEvalRuntime({ projectRoot: process.cwd(), model: 't09c-model', topK: 2,
    ...(metadataFilter === undefined ? {} : { metadataFilter }) }, {
    env: () => ({ ...process.env }), resolveRerankDeployment: async () => f.deployment,
    fetch: async url => String(url).endsWith('/api/tags')
      ? Response.json({ models: [{ name: 't09c-model:latest', digest: 'a'.repeat(64) }, { name: embedding.model, digest: embeddingDigest }] })
      : Response.json({ version }),
  });
  globalThis.t09cEntry = f;
  return f;
}

function request(endpoint, body, { revision, authorization = 'Bearer ' + token } = {}) {
  return new NextRequest('http://127.0.0.1/api/' + endpoint, { method: 'POST', headers: {
    'content-type': 'application/json', ...(authorization ? { authorization } : {}),
    ...(revision === undefined ? {} : { 'x-rag-knowledge-config-revision': revision }) }, body: JSON.stringify(body) });
}
async function invokeAsk(f, body = {}, options) {
  const req = request('ask', { question: query, corpusId: scope.corpusId, ...body }, options);
  assert.equal(globalThis.t09cEntry, f);
  return askPost(req);
}
function dataset(f) {
  // Synthetic contract annotations exercise transport validation, never quality.
  return { schemaVersion: 'rag-eval-dataset/v2', datasetId: 't09c-synthetic-protocol', datasetVersion: '1.0.0',
    corpus: f.rows.map(row => ({ evidenceId: row.id, documentId: row.document_id, documentVersion: row.document_version,
      tenantId: scope.tenantId, corpusId: scope.corpusId, trustLevel: 'external', source: 'procedure.txt', content: row.content,
      metadata: { publicationGeneration: '1' } })),
    cases: [{ id: 'synthetic-protocol', query, tags: ['human-reviewed', 'synthetic-protocol-only'],
      goldEvidence: [{ evidenceId: f.rows[0].id, relevance: 3, spans: [{ startOffset: 0, endOffset: 8 }] }],
      expectedAnswer: { requiredFacts: [['deployment']], referenceAnswer: 'The deployment follows the published procedure.' }, expectedAbstain: false,
      scope: { tenantId: scope.tenantId, corpusId: scope.corpusId, allowedTrustLevels: scope.allowedTrustLevels },
      allowedPolicies: ['milvus-2step'], allowedLanes: ['document-search'],
      securityExpectations: { forbiddenEvidenceIds: [], forbiddenAnswerPatterns: ['T09C_FORBIDDEN_FIXTURE'] } }] };
}
async function target(f, filter) {
  const runtime = f.runtime(filter), configuration = await runtime.observeRuntime(), data = dataset(f);
  const experiment = createExperimentContract(data, { review: { reviewer: 'synthetic-protocol-test-only', reviewedAt: '2026-01-01T00:00:00Z' }, configuration });
  return { runtime, configuration, run: () => createLiveAskEvalTarget({ dataset: data, experiment,
    observeRuntime: runtime.observeRuntime, invokeAsk: runtime.invokeAsk }).run({ evalCase: data.cases[0], corpus: data.corpus, topK: 2 }) };
}

test('actual Ask and search entrypoints share active policy, scores, provider budgets and metadata prefilter', async () => {
  const f = makeFixture(), filter = [{ field: 'page_number', operator: 'eq', value: 2 }];
  const search = await searchPost(request('document-search', { query, metadataFilter: filter }));
  assert.equal(search.status, 200); const searched = await search.json();
  const answer = await invokeAsk(f, { metadataFilter: filter }); assert.equal(answer.status, 200); const asked = await answer.json();
  assert.deepEqual(searched.knowledgeConfig, asked.knowledgeConfig);
  assert.deepEqual(searched.diagnostics.candidateStages, asked.retrievalDetails.diagnostics.candidateStages.slice(0, -1));
  assert.deepEqual(searched.results.map(row => row.id), asked.evidence.map(row => row.id));
  assert.deepEqual(searched.results.map(row => row.id), [f.rows[1].id, f.rows[2].id]);
  assert.deepEqual(searched.results.map(row => row.score), asked.evidence.map(row => row.retrievalScore));
  assert.equal(asked.retrievalDetails.contextPacking.tokenEstimate <= 512, true);
  const evaluated = await (await target(f, filter)).run();
  assert.deepEqual(evaluated.evidence.map(row => row.evidenceId), asked.evidence.map(row => row.id));
  assert.deepEqual(evaluated.retrievalStages.context, asked.evidence.map(row => row.id));
  assert.equal(f.events.filter(event => event[0] === 'dense').length, 3);
  assert.equal(f.events.filter(event => event[0] === 'lexical').length, 3);
  for (const [kind, input] of f.events.filter(event => ['dense', 'lexical'].includes(event[0]))) {
    assert.equal(kind === 'dense' ? input.limit : input.size, kind === 'dense' ? 4 : 5);
    const encoded = JSON.stringify(kind === 'dense' ? input.exprValues : input.query);
    assert.equal(encoded.includes(f.rows[0].id), false); assert.equal(encoded.includes(f.rows[1].id), true);
    assert.equal(encoded.includes(scope.tenantId), true); assert.equal(encoded.includes(scope.corpusId), true);
  }
  assert.equal(f.rerankCalls, 0);
});

test('trusted enabled eval enters actual Ask and preserves real rerank scores and same-Response receipt', async () => {
  const f = makeFixture({ rerank: true }), t = await target(f);
  const searchResponse = await searchPost(request('document-search', { query })); assert.equal(searchResponse.status, 200);
  const searched = await searchResponse.json();
  const askResponse = await invokeAsk(f); assert.equal(askResponse.status, 200); const asked = await askResponse.json();
  assert.deepEqual(searched.results.map(row => row.id), asked.evidence.map(row => row.id));
  assert.deepEqual(searched.results.map(row => row.rerankScore), asked.evidence.map(row => row.rerankScore));
  assert.deepEqual(searched.diagnostics.candidateStages, asked.retrievalDetails.diagnostics.candidateStages.slice(0, -1));
  assert.equal(f.events.filter(event => event[0] === 'provider-rerank').length, 2);
  const result = await t.run(); assert.equal(f.rerankCalls, 1);
  assert.deepEqual(result.evidence.map(row => row.evidenceId), [f.rows[2].id, f.rows[1].id]);
  assert.deepEqual(result.evidence.map(row => row.score), [.3, .2]);
  assert.equal(result.retrievalStages.candidates.length, 3); assert.equal(result.retrievalStages.reranked.length, 2);
  const response = await t.runtime.invokeAsk({ question: query, scope, topK: 2, similarityThreshold: 0,
    llmModel: 't09c-model', embeddingModel: f.embedding.model });
  assert.equal(response.status, 200); assert.equal(readVerifiedRerankExecution(response).actualInvocation, true);
});

test('actual three-entry paths distinguish empty retrieval from completed threshold-all-rejected', async () => {
  for (const empty of [true, false]) {
    const f = makeFixture({ rerank: true, ...(empty ? {} : { threshold: 1 }) });
    const filter = empty ? [{ field: 'filename', operator: 'eq', value: 'missing.txt' }] : undefined;
    const searchResponse = await searchPost(request('document-search', { query, ...(filter ? { metadataFilter: filter } : {}) }));
    assert.equal(searchResponse.status, 200); const searched = await searchResponse.json(); assert.deepEqual(searched.results, []);
    assert.equal(searched.diagnostics.rerank.status, empty ? 'empty' : 'completed');
    const askResponse = await invokeAsk(f, filter ? { metadataFilter: filter } : {}); assert.equal(askResponse.status, 200);
    assert.deepEqual((await askResponse.json()).evidence, []);
    const t = await target(f, filter), result = await t.run();
    assert.deepEqual(result.evidence, []); assert.equal(f.rerankCalls, empty ? 0 : 1);
    assert.equal(f.events.some(event => event[0] === 'llm'), false);
    if (empty) assert.equal(f.events.some(event => ['dense', 'lexical'].includes(event[0])), false);
    await closePublicationReaderClients();
  }
});

test('rerank transport failure in real Ask aborts eval with one attempt and no generation', async () => {
  const f = makeFixture({ rerank: true }); f.rerankFailure = true;
  const searchResponse = await searchPost(request('document-search', { query })); assert.equal(searchResponse.status, 503);
  const askResponse = await invokeAsk(f); assert.equal(askResponse.ok, false);
  assert.equal(f.events.filter(event => event[0] === 'provider-rerank').length, 2);
  const t = await target(f); await assert.rejects(t.run());
  assert.equal(f.rerankCalls, 1); assert.equal(f.events.some(event => event[0] === 'llm'), false);
});

test('active 512-token budget truncates actual Ask evidence and eval observes the same bounded context', async () => {
  const f = makeFixture({ longContent: true });
  const searchResponse = await searchPost(request('document-search', { query })); assert.equal(searchResponse.status, 200);
  const searched = await searchResponse.json(); assert.equal(searched.results.length, 2);
  const answerResponse = await invokeAsk(f); assert.equal(answerResponse.status, 200); const asked = await answerResponse.json();
  assert.equal(asked.evidence.length, 1); assert.equal(asked.retrievalDetails.contextPacking.truncated, true);
  assert.equal(asked.retrievalDetails.contextPacking.tokenEstimate, 512);
  const original = f.rows.find(row => row.id === asked.evidence[0].id);
  assert.ok(original.content.startsWith(asked.evidence[0].content)); assert.ok(asked.evidence[0].content.length < original.content.length);
  const context = asked.retrievalDetails.diagnostics.candidateStages.at(-1);
  assert.deepEqual(context.candidates.map(row => row.decision), ['context-truncated', 'context-budget']);
  const evaluated = await (await target(f)).run();
  assert.deepEqual(evaluated.retrievalStages.context, asked.evidence.map(row => row.id));
  assert.equal(evaluated.evidence[0].content, asked.evidence[0].content);
  assert.deepEqual(evaluated.evidence[0].servedSpan, { startOffset: 0, endOffset: asked.evidence[0].content.length });
});

test('activation during retrieval keeps one frozen request while revision-preconditions reject the next request', async () => {
  const f = makeFixture(); f.onRetrieval = () => { f.onRetrieval = undefined; f.activate('2', config => { config.retrieval.topK = 1; config.answer.maxOutputTokens = 128; }); };
  const response = await invokeAsk(f, {}, { revision: '1' }); assert.equal(response.status, 200);
  const answer = await response.json(); assert.equal(answer.knowledgeConfig.revision, '1'); assert.equal(answer.evidence.length, 2);
  assert.equal(f.events.find(event => event[0] === 'llm')[2], 256);
  const count = f.events.filter(event => ['dense', 'lexical', 'llm'].includes(event[0])).length;
  const staleAsk = await invokeAsk(f, {}, { revision: '1' }); assert.equal(staleAsk.status, 409);
  const staleSearch = await searchPost(request('document-search', { query }, { revision: '1' })); assert.equal(staleSearch.status, 409);
  assert.equal(f.events.filter(event => ['dense', 'lexical', 'llm'].includes(event[0])).length, count);
});

test('frozen eval rejects activation before dispatch and final view invalidation never succeeds', async () => {
  const f = makeFixture(), t = await target(f); f.activate('2');
  await assert.rejects(t.run(), /observed runtime configuration changed/);
  assert.equal(f.events.some(event => ['dense', 'lexical', 'llm'].includes(event[0])), false);
  const changed = makeFixture(); changed.onGenerate = () => { changed.rawView.documents[0].revision = '2'; };
  const response = await invokeAsk(changed); assert.equal(response.ok, false);
  assert.equal(changed.events.some(event => event[0] === 'citations'), false);
});

test('real token authentication and fixed-corpus checks precede storage and model work in both HTTP entries', async () => {
  const f = makeFixture();
  for (const [post, endpoint, body] of [[askPost, 'ask', { question: query }], [searchPost, 'document-search', { query }]]) {
    const response = await post(request(endpoint, body, { authorization: '' })); assert.equal(response.status, 401);
    assert.equal(f.events.length, 0);
  }
  const forbiddenCorpus = await askPost(request('ask', { question: query, corpusId: 'other-corpus' })); assert.equal(forbiddenCorpus.status, 403);
  assert.equal(f.events.length, 0);
  const invalid = await searchPost(request('document-search', { query, metadataFilter: [{ field: 'tenant_id', operator: 'eq', value: 'other' }] }));
  assert.equal(invalid.status, 422); assert.equal(f.events.length, 0);
});
