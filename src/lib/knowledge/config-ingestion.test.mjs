import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const errorModule = new URL('./config-store.ts', import.meta.url).href;
const storeMock = `import { KnowledgeConfigError } from ${JSON.stringify(errorModule)};
  export class PostgresKnowledgeConfigStore {
    constructor(client){this.client=client;}
    async getState(){globalThis.ingestionReads++;return globalThis.ingestionState;}
    async withActiveRevision(scope,expected,work){globalThis.ingestionFences.push({scope,expected});
      if((globalThis.ingestionState.active?.revision??null)!==expected)throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');
      const result=await work(globalThis.ingestionTransaction);
      if(globalThis.ingestionCommitLost)throw new Error('Commit result unavailable');return result;}
  }`;
const mocks = {
  './postgres-config-store': storeMock,
  '../knowledge/postgres-config-store': storeMock,
  './publication-embedding': `export async function resolvePublicationEmbedding(options){globalThis.ingestionEmbeddingOptions=options;
    return {config:{model:'rag-publication-'+ 'a'.repeat(64)+':latest',revision:'sha256:'+ 'b'.repeat(64),dimension:2,indexSchema:'milvus-publication/v1'},
      async embedDocuments(texts){globalThis.ingestionEmbedCalls++;if(globalThis.ingestionAfterEmbedding)globalThis.ingestionAfterEmbedding();return texts.map(()=>[0.1,0.2]);}};}`,
  './publication-request-queue': `export class PublicationRequestQueue{async state(){return 'not_observed';}}`,
  './publication-queue-ingest': `export class PublicationEnqueueUnknownError extends Error{code='PUBLICATION_ENQUEUE_UNKNOWN';constructor(id,cause){super('Unknown enqueue outcome',{cause});this.requestId=id;}}
    export async function enqueuePipelinePublication(id,input,client){globalThis.ingestionEnqueued={id,input,client};return {status:'accepted',requestId:id,documentId:input.documentId};}`,
};
registerHooks({ resolve(specifier, context, next) {
  if (mocks[specifier]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]) };
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
    const target = new URL(specifier + '.ts', context.parentURL);
    if (existsSync(fileURLToPath(target))) return next(target.href, context);
  }
  return next(specifier, context);
} });
const { createLegacyKnowledgeConfig } = await import('./legacy-config.ts');
const { knowledgeConfigDigest, knowledgeIndexFingerprint } = await import('./config-schema.ts');
const { resolveKnowledgeConfig } = await import('./config-resolver.ts');
const { preparePublicationDocument } = await import('../documents/publication-preparation.ts');
const { enqueueUploadedPublication, previewUploadedPublication } = await import('../documents/publication-upload.ts');
const settings = await import('../documents/preparation-settings.ts');
const scope = { tenantId: 'ingestion-tenant', corpusId: 'ingestion-corpus' };
const client = { marker: 'original-client' };
const text = Array.from({ length: 180 }, (_, index) => `第${index}段资料需要保留原文位置。`).join('\n');
const input = { requestId: '9281353e-1426-415c-b5ea-834c9ac728b8', filename: 'knowledge.txt',
  contentType: 'text/plain', contentBase64: Buffer.from(text).toString('base64') };

function reset(size = 100, overlap = 20) {
  const config = createLegacyKnowledgeConfig({});
  config.embedding.model = 'rag-publication-' + 'a'.repeat(64) + ':latest';
  config.embedding.revision = 'sha256:' + 'b'.repeat(64);
  config.embedding.dimension = 2;
  config.ingestion.chunking.sizeChars = size; config.ingestion.chunking.overlapChars = overlap;
  const active = { revision: '1', config, configDigest: knowledgeConfigDigest(config), indexFingerprint: knowledgeIndexFingerprint(config),
    actorId: 'knowledge-admin', source: 'manual', createdAt: '2026-11-10T00:00:00.000Z' };
  globalThis.ingestionState = { version: '2', active, draft: active };
  globalThis.ingestionReads = 0; globalThis.ingestionFences = []; globalThis.ingestionEmbedCalls = 0;
  globalThis.ingestionEnqueued = undefined; globalThis.ingestionEmbeddingOptions = undefined;
  globalThis.ingestionTransaction = { marker: 'fenced-transaction' };
  globalThis.ingestionCommitLost = false; globalThis.ingestionAfterEmbedding = undefined;
  return config;
}

test('active chunk size and overlap reach the actual preparation engine while default legacy hashes stay stable', async () => {
  const config = reset();
  const legacy = await preparePublicationDocument(Buffer.from(text), input.filename, {}, new AbortController().signal);
  const configured = await preparePublicationDocument(Buffer.from(text), input.filename, {}, new AbortController().signal, config);
  assert.ok(configured.chunks.length > legacy.chunks.length);
  assert.ok(configured.chunks.every(chunk => chunk.content.length < 200));
  assert.equal(configured.splitter.chunkSize, 100); assert.equal(configured.splitter.chunkOverlap, 20);
  config.ingestion.chunking.sizeChars = 500; config.ingestion.chunking.overlapChars = 50;
  const same = await preparePublicationDocument(Buffer.from(text), input.filename, {}, new AbortController().signal, config);
  assert.equal(same.chunkHash, legacy.chunkHash);
  assert.equal(same.configurationDigest, legacy.configurationDigest);
});

test('preview and upload share one active recipe and immutable embedding identity, then enqueue inside the fence', async () => {
  const config = reset();
  const snapshot = await resolveKnowledgeConfig(scope, { store: { getState: async () => globalThis.ingestionState } });
  const preview = await previewUploadedPublication(input, new AbortController().signal, 30_000, snapshot);
  const accepted = await enqueueUploadedPublication({ ...input, expectedChunkHash: preview.chunkHash }, scope, client);
  assert.equal(globalThis.ingestionReads, 1);
  assert.equal(globalThis.ingestionEmbeddingOptions.model, config.embedding.model);
  assert.equal(globalThis.ingestionEmbeddingOptions.revision, config.embedding.revision);
  assert.equal(globalThis.ingestionEmbeddingOptions.dimension, 2);
  assert.equal(globalThis.ingestionEmbeddingOptions.authorizeConfiguredSource, true);
  assert.equal(globalThis.ingestionFences.length, 1);
  assert.equal(globalThis.ingestionFences[0].expected, '1');
  assert.equal(globalThis.ingestionEnqueued.client, globalThis.ingestionTransaction);
  assert.deepEqual(preview.chunks.map(chunk => chunk.content), globalThis.ingestionEnqueued.input.documents.map(chunk => chunk.content));
  assert.equal(globalThis.ingestionEnqueued.input.documents[0].metadata.preparationHash, preview.chunkHash);
  assert.equal(accepted.knowledgeConfig.revision, '1');
  assert.equal(preview.knowledgeConfig.revision, '1');
  assert.doesNotMatch(JSON.stringify(accepted.knowledgeConfig), /configuration|apiKey|baseUrl/);
});

test('a configuration switch after embedding is rejected before dispatching the prepared request', async () => {
  reset();
  globalThis.ingestionAfterEmbedding = () => { globalThis.ingestionState = { ...globalThis.ingestionState,
    active: { ...globalThis.ingestionState.active, revision: '3' } }; };
  await assert.rejects(() => enqueueUploadedPublication(input, scope, client), error => error.code === 'KNOWLEDGE_CONFIG_CHANGED' && error.status === 409);
  assert.equal(globalThis.ingestionEnqueued, undefined);
  assert.equal(globalThis.ingestionEmbedCalls, 1);
});

test('uncertain fence commit after enqueue retains the request-specific unknown outcome', async () => {
  reset(); globalThis.ingestionCommitLost = true;
  await assert.rejects(() => enqueueUploadedPublication(input, scope, client), error => error.code === 'PUBLICATION_ENQUEUE_UNKNOWN'
    && error.requestId === input.requestId);
  assert.ok(globalThis.ingestionEnqueued);
});

test('parser code or service identity drift is rejected before preparation without mutating environment', () => {
  const config = reset();
  assert.equal(typeof settings.assertKnowledgePreparationAvailable, 'function');
  assert.doesNotThrow(() => settings.assertKnowledgePreparationAvailable(config, {}));
  assert.throws(() => settings.assertKnowledgePreparationAvailable(config, { PDF_PARSE_PROVIDER: 'liteparse' }),
    error => error.code === 'KNOWLEDGE_CONFIG_UNSUPPORTED');
  config.ingestion.parser = 'docling'; config.ingestion.parserRevision = 'sha256:' + 'd'.repeat(64);
  assert.doesNotThrow(() => settings.assertKnowledgePreparationAvailable(config, {
    RAG_DOCLING_URL: 'http://127.0.0.1:5001', RAG_DOCLING_REVISION: config.ingestion.parserRevision,
  }));
  assert.throws(() => settings.assertKnowledgePreparationAvailable(config, { RAG_DOCLING_URL: 'https://user:password@untrusted.example',
    RAG_DOCLING_REVISION: config.ingestion.parserRevision }), error => error.code === 'KNOWLEDGE_CONFIG_UNSUPPORTED');
});
