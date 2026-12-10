import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });

const {
  parseKnowledgeBaseConfig, createDefaultKnowledgeBaseConfig, knowledgeConfigDigest,
  knowledgeIndexFingerprint, assertExecutableKnowledgeConfig, DEFAULT_KNOWLEDGE_SEPARATORS,
} = await import('./config-schema.ts');

const hash = 'sha256:' + 'a'.repeat(64);
const invalid = error => error?.code === 'KNOWLEDGE_CONFIG_INVALID' && error.status === 422;
const unsupported = error => error?.code === 'KNOWLEDGE_CONFIG_UNSUPPORTED' && error.status === 422;

test('known rerank adapters are executable query policy and do not change the index fingerprint',()=>{
  const config=executable();const fingerprint=knowledgeIndexFingerprint(config);
  for(const provider of ['siliconflow','cohere','voyage']){
    config.retrieval.rerank={enabled:true,provider,model:'admitted-model'};
    assert.doesNotThrow(()=>assertExecutableKnowledgeConfig(config));
    assert.equal(knowledgeIndexFingerprint(config),fingerprint);
  }
});

test('rerank threshold is executable only with an enabled reranker and stays outside the index fingerprint',()=>{
  const config=executable(),fingerprint=knowledgeIndexFingerprint(config);
  config.retrieval.rerank={enabled:true,provider:'cohere',model:'admitted-model'};
  config.retrieval.policy.threshold={stage:'rerank',value:2.5};
  assert.doesNotThrow(()=>assertExecutableKnowledgeConfig(config));
  assert.equal(knowledgeIndexFingerprint(config),fingerprint);
  config.retrieval.rerank={enabled:false};
  assert.throws(()=>parseKnowledgeBaseConfig(config),invalid);
});
function executable() {
  const config = createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision = hash;
  config.embedding.model = 'rag-publication-' + 'b'.repeat(64) + ':latest';
  config.embedding.revision = hash;
  return config;
}

test('defaults are complete pure drafts, with independent nested values and explicit unresolved identities', () => {
  const first = createDefaultKnowledgeBaseConfig();
  const second = createDefaultKnowledgeBaseConfig();
  assert.deepEqual(parseKnowledgeBaseConfig(first), first);
  assert.deepEqual(first.ingestion.chunking.separators, [...DEFAULT_KNOWLEDGE_SEPARATORS]);
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.ingestion.parserRevision, null);
  assert.equal(first.embedding.revision, null);
  assert.equal(first.retrieval.topK, 3);
  assert.equal(first.answer.maxOutputTokens, 1024);
  first.ingestion.chunking.separators.push('synthetic');
  assert.deepEqual(second.ingestion.chunking.separators, [...DEFAULT_KNOWLEDGE_SEPARATORS]);
  assert.throws(() => assertExecutableKnowledgeConfig(second), unsupported);
});

test('known pinned Ollama configuration and supported builtin/docling modes are executable', () => {
  const config = executable();
  assert.doesNotThrow(() => assertExecutableKnowledgeConfig(config));
  config.ingestion.chunking.mode = 'one';
  assert.doesNotThrow(() => assertExecutableKnowledgeConfig(config));
  config.ingestion.parser = 'docling';
  for (const mode of ['heading', 'table-row', 'page']) {
    config.ingestion.chunking.mode = mode;
    assert.doesNotThrow(() => assertExecutableKnowledgeConfig(config));
  }
});

test('T06 configuration enables preprocessing, custom separators and explicit parent-child recipes', () => {
  for (const mode of ['general','heading','table-row','page','one','parent-child']) {
    const config = executable();
    config.ingestion.chunking.mode = mode;
    config.ingestion.chunking.separators = ['\n\n','；',''];
    config.ingestion.preprocessing = { normalizeWhitespace:true,removeUrls:true,removeEmails:true };
    if (mode === 'parent-child') config.ingestion.chunking.parentChild = { childSizeChars:100,childOverlapChars:20 };
    assert.deepEqual(parseKnowledgeBaseConfig(config),config);
    assert.doesNotThrow(() => assertExecutableKnowledgeConfig(config));
  }
});

test('parent-child parameters are strict and old incomplete drafts remain readable without activation', () => {
  const draft=executable();draft.ingestion.chunking.mode='parent-child';
  assert.deepEqual(parseKnowledgeBaseConfig(draft),draft);
  assert.throws(()=>assertExecutableKnowledgeConfig(draft),unsupported);
  for (const recipe of [{childSizeChars:15,childOverlapChars:0},{childSizeChars:501,childOverlapChars:0},
    {childSizeChars:100,childOverlapChars:51},{childSizeChars:100,childOverlapChars:0,apiKey:'secret'}]) {
    assert.throws(()=>parseKnowledgeBaseConfig({...draft,ingestion:{...draft.ingestion,chunking:{...draft.ingestion.chunking,parentChild:recipe}}}),invalid);
  }
  const wrong=executable();wrong.ingestion.chunking.parentChild={childSizeChars:100,childOverlapChars:10};
  assert.throws(()=>parseKnowledgeBaseConfig(wrong),invalid);
});

for (const [name, mutate] of [
  ['root secret', c => { c.apiKey = 'PRIVATE_INPUT_SECRET'; }],
  ['ingestion URL', c => { c.ingestion.baseUrl = 'https://private.example'; }],
  ['chunking scope', c => { c.ingestion.chunking.tenantId = 'other-tenant'; }],
  ['preprocessing extension', c => { c.ingestion.preprocessing.eval = 'private'; }],
  ['metadata extension', c => { c.metadata.actorId = 'other-actor'; }],
  ['embedding credentials', c => { c.embedding.apiKey = 'PRIVATE_INPUT_SECRET'; }],
  ['retrieval credentials', c => { c.retrieval.apiKey = 'PRIVATE_INPUT_SECRET'; }],
  ['reranker URL', c => { c.retrieval.rerank.baseUrl = 'https://private.example'; }],
  ['answer credentials', c => { c.answer.apiKey = 'PRIVATE_INPUT_SECRET'; }],
]) test(`strict configuration rejects ${name} without disclosing its value`, () => {
  const config = executable(); mutate(config);
  assert.throws(() => parseKnowledgeBaseConfig(config), error => invalid(error) && !error.message.includes('PRIVATE_INPUT_SECRET'));
});

for (const [name, mutate] of [
  ['fractional version', c => { c.schemaVersion = 1.1; }],
  ['NaN budget', c => { c.answer.contextTokenBudget = NaN; }],
  ['infinite dimension', c => { c.embedding.dimension = Infinity; }],
  ['unsafe integer', c => { c.embedding.dimension = Number.MAX_SAFE_INTEGER + 1; }],
  ['small chunks', c => { c.ingestion.chunking.sizeChars = 99; }],
  ['excessive overlap', c => { c.ingestion.chunking.overlapChars = 251; }],
  ['excessive topK', c => { c.retrieval.topK = 51; }],
  ['insufficient candidates', c => { c.retrieval.policy.denseCandidateK = 2; }],
  ['rerank threshold without reranker', c => { c.retrieval.policy.threshold = { stage: 'rerank', value: 0.5 }; }],
  ['invalid fusion sum', c => { c.retrieval.policy.fusion = { mode: 'weighted', semanticWeight: 0.8, keywordWeight: 0.8 }; }],
  ['invalid hash', c => { c.embedding.revision = 'mutable-tag'; }],
  ['model URL', c => { c.answer.model = 'https://private.example/model'; }],
  ['string coercion', c => { c.ingestion.ocrEnabled = 'false'; }],
]) test(`configuration rejects ${name}`, () => {
  const config = executable(); mutate(config);
  assert.throws(() => parseKnowledgeBaseConfig(config), invalid);
});

test('retrieval policy uses the existing parser defaults and accepts weighted fusion and dense admission', () => {
  const config = executable();
  config.retrieval.policy = { fusion: { mode: 'weighted', semanticWeight: 0.4, keywordWeight: 0.6 }, threshold: { stage: 'dense', value: 0.2 } };
  const parsed = parseKnowledgeBaseConfig(config);
  assert.deepEqual(parsed.retrieval.policy, {
    denseCandidateK: 3, lexicalCandidateK: 3, lexicalProfile: 'cjk',
    fusion: { mode: 'weighted', semanticWeight: 0.4, keywordWeight: 0.6 }, threshold: { stage: 'dense', value: 0.2 },
  });
});

test('metadata filter names and primitive types are checked against declared fields and safe builtins', () => {
  const config = executable();
  config.metadata.fields = [{ name: 'department', type: 'string', required: false }, { name: 'amount', type: 'number', required: true }];
  config.metadata.filter = [{ field: 'department', operator: 'in', value: ['财务', '研发'] }, { field: 'amount', operator: 'eq', value: 12.5 }, { field: 'page_number', operator: 'eq', value: 2 }];
  assert.deepEqual(parseKnowledgeBaseConfig(config).metadata, config.metadata);
  for (const field of ['undefined_field', 'tenant_id', 'corpus_id', 'actor_id']) {
    const other = structuredClone(config); other.metadata.filter[0].field = field;
    assert.throws(() => parseKnowledgeBaseConfig(other), invalid);
  }
  config.metadata.filter[1].value = '12.5';
  assert.throws(() => parseKnowledgeBaseConfig(config), invalid);
});

test('metadata definitions cannot replace scope, builtins or reserved credential fields', () => {
  for (const name of ['tenant_id', 'corpus_id', 'actor_id', 'document_id', 'filename', 'api_key', '__proto__']) {
    const config = executable(); config.metadata.fields = [{ name, type: 'string', required: false }];
    assert.throws(() => parseKnowledgeBaseConfig(config), invalid);
  }
  const duplicate = executable();
  duplicate.metadata.fields = [{ name: 'department', type: 'string', required: false }, { name: 'department', type: 'number', required: true }];
  assert.throws(() => parseKnowledgeBaseConfig(duplicate), invalid);
});

test('date metadata filters reject calendar rollover for both dates and timestamps', () => {
  const config = executable();
  config.metadata.fields = [{ name: 'published_at', type: 'date', required: false }];
  for (const value of ['2026-02-31T12:00:00Z', '2026-02-31', '2026-01-01T25:00:00Z']) {
    config.metadata.filter = [{ field: 'published_at', operator: 'eq', value }];
    assert.throws(() => parseKnowledgeBaseConfig(config), invalid);
  }
  config.metadata.filter = [{ field: 'published_at', operator: 'eq', value: '2026-01-31T23:30:00-06:00' }];
  assert.equal(parseKnowledgeBaseConfig(config).metadata.filter[0].value, '2026-01-31T23:30:00-06:00');
});

test('configuration has a 32 KiB canonical JSON limit and rejects accessors, proxies and cycles before normalization', () => {
  const oversized = executable();
  oversized.metadata.filter = [{ field: 'filename', operator: 'in', value: Array(64).fill('a'.repeat(512)) }];
  assert.throws(() => parseKnowledgeBaseConfig(oversized), invalid);
  let reads = 0;
  const accessor = executable();
  Object.defineProperty(accessor.answer, 'model', { enumerable: true, get() { reads++; return 'llama3.1'; } });
  assert.throws(() => parseKnowledgeBaseConfig(accessor), invalid);
  assert.equal(reads, 0);
  assert.throws(() => parseKnowledgeBaseConfig(new Proxy(executable(), {})), invalid);
  const cyclic = executable(); cyclic.self = cyclic;
  assert.throws(() => parseKnowledgeBaseConfig(cyclic), invalid);
});

for (const [name, mutate] of [
  ['parent-child chunks', c => { c.ingestion.chunking.mode = 'parent-child'; }],
  ['OCR', c => { c.ingestion.ocrEnabled = true; }],
  ['reranking', c => { c.retrieval.rerank = { enabled: true, provider: 'ollama', model: 'local-reranker' }; }],
  ['streaming', c => { c.answer.outputMode = 'stream'; }],
  ['unknown prompt', c => { c.answer.promptVersion = 'future-prompt/v2'; }],
  ['remote embedding', c => { c.embedding.provider = 'openai'; }],
  ['unpinned model', c => { c.embedding.model = 'nomic-embed-text'; }],
  ['missing embedding revision', c => { c.embedding.revision = null; }],
  ['missing parser revision', c => { c.ingestion.parserRevision = null; }],
]) test(`valid drafts cannot activate unsupported ${name}`, () => {
  const config = executable(); mutate(config);
  assert.doesNotThrow(() => parseKnowledgeBaseConfig(config));
  assert.throws(() => assertExecutableKnowledgeConfig(config), unsupported);
});
test('T11 strictEvidence and partialAnswerPolicy=refuse are executable under validated outputMode', () => {
  const config = executable();
  config.answer.strictEvidence = true;
  config.answer.partialAnswerPolicy = 'refuse';
  config.answer.outputMode = 'validated';
  assert.doesNotThrow(() => assertExecutableKnowledgeConfig(config));
});
test('declared custom metadata is executable but schema types and reserved identities remain strict',()=>{
  const config=executable();config.metadata.fields=[{name:'department',type:'string',required:true}];
  config.metadata.filter=[{field:'department',operator:'eq',value:'engineering'}];
  assert.doesNotThrow(()=>assertExecutableKnowledgeConfig(config));
  config.metadata.filter[0].value=7;assert.throws(()=>parseKnowledgeBaseConfig(config),invalid);
  config.metadata.filter=[];config.metadata.fields[0].name='role';assert.throws(()=>parseKnowledgeBaseConfig(config),invalid);
});

test('canonical digests are independent of object insertion order and parsing does not mutate caller values', () => {
  const config = executable();
  const reverse = value => Array.isArray(value) ? value.map(reverse) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverse(item)])) : value;
  const before = JSON.stringify(config);
  const parsed = parseKnowledgeBaseConfig(config);
  parsed.answer.model = 'another-model';
  assert.equal(JSON.stringify(config), before);
  assert.match(knowledgeConfigDigest(config), /^sha256:[a-f0-9]{64}$/);
  assert.equal(knowledgeConfigDigest(config), knowledgeConfigDigest(reverse(config)));
  assert.equal(knowledgeIndexFingerprint(config), knowledgeIndexFingerprint(reverse(config)));
});

test('query and answer changes alter the config digest while keeping the index fingerprint', () => {
  const first = executable(); const second = structuredClone(first);
  second.retrieval.strategy = 'semantic'; second.retrieval.topK = 2;
  second.retrieval.policy.fusion.rankConstant = 80;
  second.answer.model = 'another-model'; second.answer.contextTokenBudget = 6000;
  assert.notEqual(knowledgeConfigDigest(first), knowledgeConfigDigest(second));
  assert.equal(knowledgeIndexFingerprint(first), knowledgeIndexFingerprint(second));
});

for (const [name, mutate] of [
  ['parser', c => { c.ingestion.parser = 'docling'; }],
  ['parser revision', c => { c.ingestion.parserRevision = 'sha256:' + 'c'.repeat(64); }],
  ['chunk size', c => { c.ingestion.chunking.sizeChars = 600; }],
  ['preprocessing', c => { c.ingestion.preprocessing.removeEmails = true; }],
  ['metadata', c => { c.metadata.fields = [{ name: 'department', type: 'string', required: false }]; }],
  ['embedding revision', c => { c.embedding.revision = 'sha256:' + 'c'.repeat(64); }],
  ['lexical analyzer', c => { c.retrieval.policy.lexicalProfile = 'cjk-smartcn'; }],
]) test(`index fingerprint changes when ${name} changes`, () => {
  const first = executable(); const second = structuredClone(first); mutate(second);
  assert.notEqual(knowledgeIndexFingerprint(first), knowledgeIndexFingerprint(second));
});
