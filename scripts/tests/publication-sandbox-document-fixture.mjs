import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client as ElasticsearchClient } from '@elastic/elasticsearch';
import { MilvusClient, ConsistencyLevelEnum } from '@zilliz/milvus2-sdk-node';
import { createConnectorWorkerEmbeddingFixture } from './connector-worker-embedding-fixture.mjs';
import { readSandboxConfig } from '../../deploy/publication-sandbox/sandbox.mjs';
import { runPublicationOnce } from '../publication-worker.mjs';
import { TrustedPublicationService } from '../../src/lib/documents/publication-trusted-service.ts';
import { PostgresIngestionJobStore } from '../../src/lib/documents/postgres-ingestion-job-store.ts';
import { receiveIngestionUpload } from '../../src/lib/documents/ingestion-upload.ts';
import { runIngestionOnce } from '../../src/lib/documents/ingestion-worker.ts';
import { PostgresKnowledgeConfigStore } from '../../src/lib/knowledge/postgres-config-store.ts';
import { createDefaultKnowledgeBaseConfig } from '../../src/lib/knowledge/config-schema.ts';
import { resolveKnowledgeConfig } from '../../src/lib/knowledge/config-resolver.ts';
import { resolvePublicationPreparationSettings } from '../../src/lib/documents/preparation-settings.ts';
import { reloadEmbeddingConfig } from '../../src/lib/embedding-config.ts';
import { PublicationRequestQueue } from '../../src/lib/documents/publication-request-queue.ts';
import { readPublicationView, readPublicationSource, readPublicationChunk } from '../../src/lib/documents/publication-view.ts';
import { PostgresPublicationIntentStore } from '../../src/lib/documents/publication-runtime-publisher-intent.ts';
import { PublicationGrantJournal } from '../../src/lib/documents/publication-grant-journal.ts';
import { runPublicationLifecycle } from './publication-sandbox-lifecycle-fixture.mjs';

/** Runs only inside the parent's fresh sandbox. Fixed vectors are the sole
 * model fixture; production preparation/enqueue/publisher ports are unchanged. */
export async function runDocumentPublication({ id, config, owner, app, publisher, setStage, lifecycle = false }) {
  const oracle = await createConnectorWorkerEmbeddingFixture();
  const env = { RAG_ACCESS_MODE: 'oidc', RAG_DOCUMENT_PARSER: 'builtin', PDF_PARSE_PROVIDER: 'pdf-parse', PDF_PARSE_OCR_ENABLED: 'false',
    RAG_CHUNK_PROFILE: 'general', RAG_PUBLICATION_LEXICAL_PROFILE: 'cjk', RAG_UNIFIED_PUBLICATION_MODE: 'active',
    RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS: 'true', EMBEDDING_PROVIDER: 'ollama', OLLAMA_EMBEDDING_MODEL: 'nomic-embed-text',
    RAG_ALLOWED_EMBEDDING_MODELS: 'nomic-embed-text', OLLAMA_BASE_URL: oracle.baseUrl, RAG_ALLOWED_LLM_MODELS: 'llama3.1' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])), nativeFetch = globalThis.fetch;
  const backends = [];
  try {
    Object.assign(process.env, env); reloadEmbeddingConfig();
    globalThis.fetch = (url, init) => {
      assert.equal(new URL(url instanceof Request ? url.url : url).origin, oracle.baseUrl);
      return nativeFetch(url, init);
    };
    const client = { query: (sql, args) => app.query(sql, args), async withTransaction(_label, work) {
      await app.query('begin');
      try { const result = await work({ query: (sql, args) => app.query(sql, args) }); await app.query('commit'); return result; }
      catch (error) { await app.query('rollback'); throw error; }
    } };
    setStage('document-configuration');
    const suffix = randomUUID(), scope = { tenantId: 'publication-t-' + suffix, corpusId: 'publication-c-' + suffix }, actorId = randomUUID();
    await owner.query('insert into tenants(id,name) values($1,$1)', [scope.tenantId]);
    await owner.query("insert into corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'integration')", [scope.tenantId, scope.corpusId]);
    await owner.query('insert into rag_auth_principals(id,issuer,subject) values($1,$2,$3)', [actorId, 'https://publication-fixture.invalid', actorId]);
    await owner.query("insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'owner')", [actorId, scope.tenantId]);
    await owner.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')", [actorId, scope.tenantId, scope.corpusId]);
    const configs = new PostgresKnowledgeConfigStore(client), recipe = createDefaultKnowledgeBaseConfig();
    recipe.ingestion.parserRevision = resolvePublicationPreparationSettings().builtinRevision;
    Object.assign(recipe.embedding, oracle.embedding);
    const initial = await configs.getState(scope), draft = await configs.saveDraft(scope, { expectedVersion: initial.version, config: recipe, actorId, source: 'manual' });
    await configs.activate(scope, { expectedVersion: draft.version, draftRevision: draft.draft.revision, actorId });
    const knowledge = await resolveKnowledgeConfig(scope, { client });
    setStage('document-receive-worker');
    const requestId = randomUUID(), source = Buffer.from('Publication integration verifies immutable source citations.\n知识库发布验证原文与引用。\n');
    const store = new PostgresIngestionJobStore(client), queue = new PublicationRequestQueue(client);
    const accepted = await receiveIngestionUpload(new Request('http://127.0.0.1/fixture-upload', {
      method: 'POST', headers: { 'x-rag-request-id': requestId, 'x-rag-filename': 'publication-fixture.txt',
        'x-rag-knowledge-config-revision': knowledge.revision, 'content-type': 'text/plain', 'content-length': String(source.length) }, body: source,
    }), { ...scope, actorId, accessMode: 'oidc', role: 'owner' }, { store, resolveKnowledge: () => resolveKnowledgeConfig(scope, { client }) });
    assert.equal(accepted.replayed, false);
    assert.equal((await runIngestionOnce({ store, client }, { heartbeatIntervalMs: 30000, jobTimeoutMs: 30000 })).state, 'prepared');
    const job = await store.get(scope, requestId); assert.equal(job.state, 'prepared');
    const documentScope = { ...scope, documentId: job.documentId, enforceIsolation: true, allowedTrustLevels: ['external'] };
    assert.equal((await queue.result(job.id, documentScope)).currentlyActive, false);
    assert.equal((await readPublicationView(documentScope, client)).documents.length, 0);
    const rows = (await owner.query('select manifest_json,chunks_json,source_identity_bytes from publication_requests where request_id=$1::uuid', [job.id])).rows;
    assert.equal(rows.length, 1);
    const chunks = rows[0].chunks_json; assert.equal(chunks.length, 1);
    assert.ok(chunks[0].content.includes('immutable source citations'));
    const counts = oracle.counts(); assert.equal(counts.embed, 1); assert.equal(counts.unexpected, 0);
    const publishOnce = async prefix => {
    setStage(prefix + '-service-publication');
    let operationId, serviceCalls = 0;
    const operationPath = join(config.path, prefix + '-operation.json');
    await runPublicationOnce(id, { loadSandbox: readSandboxConfig,
      persistOperation(path, operation) {
        assert.equal(path, config.path); operationId = operation;
        const fd = openSync(operationPath, 'wx', 0o600);
        try { writeFileSync(fd, JSON.stringify({ operationId })); fsyncSync(fd); } finally { closeSync(fd); }
      },
      reportOperation(operation) { assert.equal(JSON.parse(readFileSync(operationPath, 'utf8')).operationId, operation); },
      createService(value) { serviceCalls++; return new TrustedPublicationService(value); },
    });
    assert.equal(serviceCalls, 1);
    return operationId;
    };
    let readbackEs, readbackMilvus;
    const verifyPublication = async (queueId, operationId, prefix) => {
    setStage(prefix + '-published-readback');
    const result = await queue.result(queueId, documentScope);
    assert.equal(result.operationId, operationId); assert.equal(result.attemptState, 'published'); assert.equal(result.currentlyActive, true);
    const intent = await new PostgresPublicationIntentStore(publisher).inspect(documentScope, operationId);
    assert.equal(intent.state, 'published'); assert.equal(intent.currentlyActive, true); assert.equal(intent.generation, result.generation);
    const view = await readPublicationView(documentScope, client); assert.equal(view.documents.length, 1);
    const document = view.documents[0]; assert.equal(document.documentId, job.documentId); assert.equal(document.generation, result.generation);
    const original = await readPublicationSource(view, job.documentId, documentScope, client);
    assert.deepEqual(original.bytes, source); assert.deepEqual(original.identityBytes, rows[0].source_identity_bytes);
    assert.equal((await readPublicationChunk(view, job.documentId, 0, documentScope, client)).content, chunks[0].content);
    const seals = (await owner.query('select provider,verification_profile,manifest_digest,evidence_digest,resource_name,resource_id,provider_manifest_digest from document_publication_provider_seals where tenant_id=$1 and corpus_id=$2 and document_id=$3 and generation=$4::bigint order by provider', [scope.tenantId, scope.corpusId, job.documentId, result.generation])).rows;
    assert.deepEqual(seals.map(row => row.provider), ['elasticsearch', 'milvus']);
    assert.deepEqual(seals.map(row => row.verification_profile), ['elasticsearch-write-block-pit-v1', 'milvus-exclusive-strong-v1']);
    for (const seal of seals) { assert.equal(seal.manifest_digest, document.manifestDigest); assert.match(seal.evidence_digest, /^sha256:[a-f0-9]{64}$/); }
    const graphs = (await owner.query('select graph_version,graph_manifest_digest from document_graph_publication_seals where tenant_id=$1 and corpus_id=$2 and document_id=$3 and generation=$4::bigint', [scope.tenantId, scope.corpusId, job.documentId, result.generation])).rows;
    assert.equal(graphs.length, 1);
    setStage(prefix + '-backend-readback');
    const esOptions = { node: `https://127.0.0.1:${config.ports.elasticsearch}`, tls: { ca: config.ca }, maxRetries: 0, requestTimeout: 5000 };
    const es = new ElasticsearchClient({ ...esOptions, auth: { username: 'pub_reader', password: config.credentials.esReader } }); backends.push(() => es.close());
    readbackEs = es;
    const writer = new ElasticsearchClient({ ...esOptions, auth: { username: 'pub_writer', password: config.credentials.esWriter } }); backends.push(() => writer.close());
    const settings = await es.indices.getSettings({ index: document.indexName });
    assert.equal(String(settings[document.indexName].settings.index.blocks.write), 'true');
    const hits = (await es.search({ index: document.indexName, size: 8, query: { match_all: {} } })).hits.hits;
    assert.equal(hits.length, 1); assert.equal(hits[0]._source.content, chunks[0].content);
    await assert.rejects(writer.index({ index: document.indexName, id: 'fixture-seal-write-probe', document: hits[0]._source }),
      error => error.meta?.body?.error?.type === 'cluster_block_exception' && error.statusCode === 403);
    const options = { address: `127.0.0.1:${config.ports.milvus}`, timeout: 5000, maxRetries: 0, isGlobal: false, __SKIP_CONNECT__: true, channelOptions: { 'grpc.enable_retries': 0 } };
    const milvus = new MilvusClient({ ...options, username: 'pub_reader', password: config.credentials.milvusReader }); backends.push(() => milvus.closeConnection());
    readbackMilvus = milvus;
    const admin = new MilvusClient({ ...options, username: 'root', password: config.credentials.milvusAdmin }); backends.push(() => admin.closeConnection());
    const observed = await milvus.query({ collection_name: document.collection, consistency_level: ConsistencyLevelEnum.Strong, filter: '', limit: 8, output_fields: ['id', 'content', 'embedding'] });
    assert.equal(observed.status.error_code, 'Success'); assert.equal(observed.data.length, 1); assert.equal(observed.data[0].content, chunks[0].content);
    assert.equal(observed.data[0].embedding.length, 768); assert.ok(Array.from(observed.data[0].embedding).every(value => value === 0.125));
    const journal = new PublicationGrantJournal(publisher), identity = await journal.readIntent(operationId);
    assert.equal(identity.collection, document.collection);
    assert.equal((await admin.listUsers()).usernames.includes(identity.username), false);
    assert.equal((await admin.listRoles()).results.some(role => role.role?.name === identity.role), false);
    assert.equal((await journal.listEvents(operationId)).at(-1).phase, 'unknown');
    assert.deepEqual(oracle.counts(), counts); // Publisher may not re-embed the prepared asset.
    return { result, intent, view, document, seals, graph: graphs[0] };
    };
    const operationId = await publishOnce('document'), previous = await verifyPublication(job.id, operationId, 'document');
    const lifecycleDiagnostics = lifecycle ? await runPublicationLifecycle({ owner, client, publisher, scope: documentScope, actorId, job, previous,
      publishOnce, verifyPublication, embeddingCounts: () => oracle.counts(), setStage,
      async verifyRetainedResources(document) {
        assert.equal(await readbackEs.indices.exists({ index: document.indexName }), true);
        const response = await readbackMilvus.hasCollection({ collection_name: document.collection });
        assert.equal(response.status.error_code, 'Success'); assert.equal(response.value, true);
      },
      async assertWorkerIdle() { assert.equal((await runIngestionOnce({ store, client })).state, 'idle'); },
    }) : {};
    return { syntheticVectors: true, workerPreparationInjected: false, workerEnqueueInjected: false, syntheticSqlSeals: false,
      chunkCount: 1, embeddingCalls: 1, defaultWorkerPrepared: true, preparedOutputInvisible: true, realServicePublished: true,
      queueAndIntentActive: true, threeBackendSealsRecorded: true, sourceAndChunkMatched: true, elasticsearchWriteBlockRejected: true,
      milvusRowsAndVectorsMatched: true, generationIdentityRetiredJournalUnknown: true, publisherDidNotReembed: true, ...lifecycleDiagnostics };
  } finally {
    await Promise.allSettled(backends.map(close => close()));
    globalThis.fetch = nativeFetch;
    for (const key of Object.keys(env)) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    reloadEmbeddingConfig(); await oracle.close();
  }
}
