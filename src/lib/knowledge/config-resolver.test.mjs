import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { resolveKnowledgeConfig, knowledgeConfigIdentity, assertKnowledgeConfigEmbedding,
  assertKnowledgeConfigPrecondition } = await import('./config-resolver.ts');
const { createDefaultKnowledgeBaseConfig, knowledgeConfigDigest, knowledgeIndexFingerprint } = await import('./config-schema.ts');
const scope = { tenantId: 'workspace-a', corpusId: 'knowledge-a' };
const state = active => ({ version: active?.revision ?? '0', active, draft: null });
function revision(id = '1', topK = 3) {
  const config = createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision = 'sha256:' + 'a'.repeat(64);
  config.embedding.model = 'rag-publication-' + 'b'.repeat(64) + ':latest';
  config.embedding.revision = 'sha256:' + 'c'.repeat(64);
  config.retrieval.topK = topK;
  config.retrieval.policy.denseCandidateK = topK;
  config.retrieval.policy.lexicalCandidateK = topK;
  return { revision: id, config, configDigest: knowledgeConfigDigest(config), indexFingerprint: knowledgeIndexFingerprint(config),
    actorId: 'principal-a', source: 'manual', createdAt: '2026-11-10T00:00:00.000Z' };
}
const store = value => ({ getState: async () => value });

test('only a successful read without active configuration can use projected legacy settings', async () => {
  const snapshot = await resolveKnowledgeConfig(scope, { store: store({ ...state(null), draft: revision() }), env: {
    OLLAMA_EMBEDDING_MODEL: 'legacy-model', OLLAMA_LLM_MODEL: 'legacy-answer',
    OPENAI_API_KEY: 'PRIVATE_KEY', OPENAI_BASE_URL: 'https://private.example',
  } });
  assert.equal(snapshot.source, 'legacy');
  assert.equal(snapshot.revision, null);
  assert.equal(snapshot.config.embedding.model, 'legacy-model');
  assert.equal(snapshot.config.answer.model, 'legacy-answer');
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_KEY|private\.example/);
});

test('legacy projection follows the actual provider model and dimension, ignoring obsolete aliases', async () => {
  for (const [env, provider, model, dimension, llm] of [
    [{ EMBEDDING_PROVIDER: 'openai', OPENAI_EMBEDDING_MODEL: 'text-embedding-3-large', MODEL_PROVIDER: 'openai', OPENAI_LLM_MODEL: 'gpt-4o-mini' }, 'openai', 'text-embedding-3-large', 3072, 'gpt-4o-mini'],
    [{ OLLAMA_EMBEDDING_MODEL: 'bge-m3', OLLAMA_LLM_MODEL: 'qwen3:8b' }, 'ollama', 'bge-m3', 1024, 'qwen3:8b'],
    [{ EMBEDDING_PROVIDER: 'custom', CUSTOM_EMBEDDING_MODEL: 'private-model', CUSTOM_EMBEDDING_DIMENSION: '512', MODEL_PROVIDER: 'custom', CUSTOM_LLM_MODEL: 'private-llm' }, 'custom', 'private-model', 512, 'private-llm'],
  ]) {
    const snapshot = await resolveKnowledgeConfig(scope, { store: store(state(null)), env: {
      ...env, EMBEDDING_MODEL: 'obsolete', EMBEDDING_DIMENSION: '7', LLM_MODEL: 'obsolete',
    } });
    assert.equal(snapshot.config.embedding.provider, provider);
    assert.equal(snapshot.config.embedding.model, model);
    assert.equal(snapshot.config.embedding.dimension, dimension);
    assert.equal(snapshot.config.answer.model, llm);
  }
});

test('active model policy is rechecked when the instance allowlist tightens', async () => {
  const active = revision();
  const env = { RAG_ALLOWED_LLM_MODELS: 'llama3.1', RAG_ALLOWED_EMBEDDING_MODELS: 'nomic-embed-text' };
  await resolveKnowledgeConfig(scope, { store: store(state(active)), env });
  for (const tightened of [{ RAG_ALLOWED_LLM_MODELS: 'allowed-other' }, { RAG_ALLOWED_EMBEDDING_MODELS: 'allowed-other' }]) {
    await assert.rejects(resolveKnowledgeConfig(scope, { store: store(state(active)), env: { ...env, ...tightened } }),
      error => error.code === 'MODEL_NOT_ALLOWED' && error.status === 403);
  }
});

test('database failure and corrupt active identities never fall back to environment', async () => {
  await assert.rejects(() => resolveKnowledgeConfig(scope, { store: { getState: async () => { throw new Error('PRIVATE_DATABASE'); } } }),
    error => error.code === 'KNOWLEDGE_CONFIG_UNAVAILABLE' && !error.message.includes('PRIVATE_DATABASE'));
  const corrupt = revision(); corrupt.configDigest = 'sha256:' + '0'.repeat(64);
  await assert.rejects(() => resolveKnowledgeConfig(scope, { store: store(state(corrupt)) }),
    error => error.code === 'KNOWLEDGE_CONFIG_UNAVAILABLE');
});

test('a request keeps its complete frozen A snapshot after B is activated', async () => {
  let current = revision(); let reads = 0;
  const repository = { getState: async () => { reads++; return state(current); } };
  const a = await resolveKnowledgeConfig(scope, { store: repository });
  current.config.retrieval.topK = 49;
  current = revision('2', 5);
  const b = await resolveKnowledgeConfig(scope, { store: repository });
  assert.equal(reads, 2);
  assert.equal(a.config.retrieval.topK, 3);
  assert.equal(b.config.retrieval.topK, 5);
  assert.equal(a.revision, '1'); assert.equal(b.revision, '2');
  assert.throws(() => { a.config.retrieval.policy.fusion.mode = 'weighted'; }, TypeError);
  assert.deepEqual(Object.keys(knowledgeConfigIdentity(a)).sort(), ['source', 'revision', 'configDigest', 'indexFingerprint'].sort());
});

test('active configuration cannot query an embedding generation with a different immutable identity', async () => {
  const snapshot = await resolveKnowledgeConfig(scope, { store: store(state(revision())) });
  const embedded = { model: snapshot.config.embedding.model, revision: snapshot.config.embedding.revision,
    dimension: snapshot.config.embedding.dimension, indexSchema: 'milvus-publication/v1' };
  assert.doesNotThrow(() => assertKnowledgeConfigEmbedding(snapshot, [embedded]));
  for (const changed of [{ model: 'other' }, { revision: 'sha256:' + 'd'.repeat(64) }, { dimension: 2 }, { indexSchema: 'other' }]) {
    assert.throws(() => assertKnowledgeConfigEmbedding(snapshot, [{ ...embedded, ...changed }]), error => error.code === 'KNOWLEDGE_CONFIG_REINDEX_REQUIRED');
  }
});

test('request preconditions detect configuration drift without selecting historical revisions', async () => {
  const snapshot = await resolveKnowledgeConfig(scope, { store: store(state(revision())) });
  assert.doesNotThrow(() => assertKnowledgeConfigPrecondition(snapshot, null));
  assert.doesNotThrow(() => assertKnowledgeConfigPrecondition(snapshot, '1'));
  for (const supplied of ['2', 'legacy', 'malformed']) {
    assert.throws(() => assertKnowledgeConfigPrecondition(snapshot, supplied), error => error.code === 'KNOWLEDGE_CONFIG_CHANGED');
  }
});
