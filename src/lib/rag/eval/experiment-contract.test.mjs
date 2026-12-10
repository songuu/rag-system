import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(s, c, next) { try { return next(s, c); } catch (e) {
  if (e.code === 'ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s + '.ts', c); throw e;
} } });
const { createExperimentContract, validateExperimentContract, compareExperimentBindings } = await import('./experiment-contract.ts');
const dataset = () => ({ schemaVersion: 'rag-eval-dataset/v2', datasetId: 'reviewed', datasetVersion: '1',
  corpus: [{ evidenceId: 'a', documentId: 'doc', documentVersion: 'v1', tenantId: 't', corpusId: 'c', trustLevel: 'reviewed', source: 'a', content: '30 days' }],
  cases: [{ id: 'q', query: 'how long?', tags: ['human-reviewed'], scope: { tenantId: 't', corpusId: 'c', allowedTrustLevels: ['reviewed'] },
    allowedPolicies: ['milvus-2step'], allowedLanes: ['dense'], securityExpectations: { forbiddenEvidenceIds: [], forbiddenAnswerPatterns: ['PRIVATE_CANARY'] },
    goldEvidence: [{ evidenceId: 'a', relevance: 3, spans: [{ startOffset: 0, endOffset: 7 }] }], expectedAbstain: false,
    expectedAnswer: { referenceAnswer: '30 days', requiredFacts: [['30 days']] } }] });
const config = () => ({ implementationSha256: 'a'.repeat(64), promptSha256: 'b'.repeat(64),
  model: { provider: 'ollama', name: 'model', revision: 'digest-1', parameters: { temperature: 0 } },
  embedding: { provider: 'ollama', name: 'embedding', revision: 'digest-2', dimensions: 1024 },
  index: { id: 'index', revision: 'generation-1' }, retrieval: { topK: 3, similarityThreshold: 0.2 },
  rerank: { enabled: false, provider: 'none', model: 'none', revision: 'none', topN: 3 },
  context: { maxTokens: 2000 }, cache: { mode: 'disabled', identity: 'none' } });
const options = () => ({ review: { reviewer: 'reviewer-1', reviewedAt: '2026-01-01T00:00:00Z' }, configuration: config(), variablePaths: ['rerank'] });

test('enabled rerank cannot use a disabled none revision',()=>{
  const input=options();input.configuration.rerank={enabled:true,provider:'cohere',model:'pinned-model',revision:'none',topN:3};
  assert.throws(()=>createExperimentContract(dataset(),input));
  assert.equal(createExperimentContract(dataset(),options()).configuration.rerank.revision,'none');
});

test('verified rerank deployment is a bound rerank factor and never changes a disabled control',()=>{
  const input=options();input.configuration.rerank={enabled:true,provider:'cohere',model:'pinned-model',
    revision:'sha256:'+'c'.repeat(64),deploymentDigest:'sha256:'+'d'.repeat(64),topN:3};
  const first=createExperimentContract(dataset(),input),next=structuredClone(input);
  next.configuration.rerank.deploymentDigest='sha256:'+'e'.repeat(64);
  const second=createExperimentContract(dataset(),next);
  assert.notEqual(first.configurationHash,second.configurationHash);
  assert.deepEqual(compareExperimentBindings(first,second),[]);
  const disabled=structuredClone(input);disabled.configuration.rerank.enabled=false;
  assert.throws(()=>createExperimentContract(dataset(),disabled));
});

test('shared query identities stay an audited index factor with strict digests and no production approval',()=>{
  const first=options();first.configuration.index={id:'sha256:'+'1'.repeat(64),revision:'sha256:'+'2'.repeat(64),
    corpus:{profile:'corpus-query/v1',rootDigest:'sha256:'+'3'.repeat(64),resourceVectorDigest:'sha256:'+'4'.repeat(64),
      recipeDigest:'sha256:'+'5'.repeat(64),productionAuthorized:false}};
  const baseline=createExperimentContract(dataset(),first);
  assert.deepEqual(validateExperimentContract(dataset(),baseline).configuration.index,first.configuration.index);
  const changed=structuredClone(first);changed.configuration.index.corpus.recipeDigest='sha256:'+'6'.repeat(64);
  assert.ok(compareExperimentBindings(baseline,createExperimentContract(dataset(),changed)).length);
  for(const mutate of [value=>{value.index.corpus.productionAuthorized=true;},value=>{value.index.corpus.rootDigest='fake';},
    value=>{value.index.revision='document-generation';},value=>{value.index.corpus.backendPassword='private';}]){
    const invalid=structuredClone(first);mutate(invalid.configuration);
    assert.throws(()=>createExperimentContract(dataset(),invalid));
  }
});

test('experiment contracts express stage-aware thresholds and bind their value as a retrieval factor',()=>{
  const first=options();first.variablePaths=['retrieval'];
  first.configuration.rerank={enabled:true,provider:'fixture',model:'fixture-model',revision:'fixture-only-revision',topN:3};
  first.configuration.retrieval.publicationPolicy={denseCandidateK:3,lexicalCandidateK:3,lexicalProfile:'cjk',fusion:{mode:'rrf',rankConstant:60},threshold:{stage:'rerank',value:2.5}};
  const baseline=createExperimentContract(dataset(),first);
  const next=structuredClone(first);next.configuration.retrieval.publicationPolicy.threshold.value=-2;
  const candidate=createExperimentContract(dataset(),next);
  assert.notEqual(baseline.configurationHash,candidate.configurationHash);assert.deepEqual(compareExperimentBindings(baseline,candidate),[]);
  for(const threshold of [{stage:'dense',value:2.5},{stage:'fusion',value:.5},{stage:'rerank',value:Infinity}]){
    const invalid=structuredClone(first);invalid.configuration.retrieval.publicationPolicy.threshold=threshold;
    assert.throws(()=>createExperimentContract(dataset(),invalid));
  }
  const disabled=structuredClone(first);disabled.configuration.rerank.enabled=false;
  assert.throws(()=>createExperimentContract(dataset(),disabled));
});
test('binds audited dataset, corpus and complete config with tamper detection', () => {
  const d = dataset(), contract = createExperimentContract(d, options());
  assert.equal(validateExperimentContract(d, contract).configurationHash, contract.configurationHash);
  const changed = structuredClone(contract); changed.configuration.model.revision = 'other';
  assert.throws(() => validateExperimentContract(d, changed), /hash|binding/i);
  d.corpus[0].content += '!'; assert.throws(() => validateExperimentContract(d, contract), /dataset|corpus/i);
});
test('rejects missing audit, unreviewed cases, unknown versions and blanket comparison exemptions', () => {
  for (const mutation of [d => { d.cases[0].tags = ['needs-review']; }, d => { d.corpus[0].documentVersion = 'unknown'; }]) {
    const d = dataset(); mutation(d); assert.throws(() => createExperimentContract(d, options()));
  }
  assert.throws(() => createExperimentContract(dataset(), { ...options(), variablePaths: ['configuration'] }));
  assert.throws(() => createExperimentContract(dataset(), { ...options(), review: { reviewer: '', reviewedAt: 'invalid' } }));
});
test('only explicitly varied factors may differ in a paired experiment', () => {
  const a = createExperimentContract(dataset(), options());
  const bOptions = options(); bOptions.configuration.rerank = {
    enabled: true, provider: 'fixture', model: 'fixture-model', revision: 'fixture-only-revision', topN: 3,
  };
  const b = createExperimentContract(dataset(), bOptions);
  assert.deepEqual(compareExperimentBindings(a, b), []);
  const cOptions = options(); cOptions.configuration.model.revision = 'changed';
  assert.ok(compareExperimentBindings(a, createExperimentContract(dataset(), cOptions)).length);
});

test('metadata filters are a typed retrieval factor and cannot drift in frozen comparisons',()=>{
  const first=options();first.configuration.retrieval.metadataFilter=[{field:'page_number',operator:'eq',value:1}];
  const baseline=createExperimentContract(dataset(),first);
  const second=structuredClone(first);second.configuration.retrieval.metadataFilter[0].value=2;
  assert.ok(compareExperimentBindings(baseline,createExperimentContract(dataset(),second)).length);
  second.variablePaths=['retrieval'];
  const paired=structuredClone(first);paired.variablePaths=['retrieval'];
  assert.deepEqual(compareExperimentBindings(createExperimentContract(dataset(),paired),createExperimentContract(dataset(),second)),[]);
  for(const filter of [[{field:'tenant_id',operator:'eq',value:'other'}],[{field:'page_number',operator:'eq',value:'1'}]]){
    const forged=structuredClone(first);forged.configuration.retrieval.metadataFilter=filter;
    assert.throws(()=>createExperimentContract(dataset(),forged));
  }
});

test('knowledge configuration identity is bound as retrieval evidence and rejects forged or secret-bearing metadata',()=>{
  const input=options();
  input.configuration.retrieval.knowledgeConfig={source:'active',revision:'1',configDigest:'sha256:'+'c'.repeat(64),indexFingerprint:'sha256:'+'d'.repeat(64)};
  const original=createExperimentContract(dataset(),input);
  assert.equal(validateExperimentContract(dataset(),original).configuration.retrieval.knowledgeConfig.revision,'1');
  const changed=structuredClone(input);changed.configuration.retrieval.knowledgeConfig.revision='2';
  assert.ok(compareExperimentBindings(original,createExperimentContract(dataset(),changed)).length);
  for(const mutate of [identity=>{identity.source='legacy';},identity=>{identity.revision='0';},identity=>{identity.configDigest='unknown';},identity=>{identity.apiKey='PRIVATE';},identity=>{identity.tenantId='forged';}]) {
    const candidate=structuredClone(input);mutate(candidate.configuration.retrieval.knowledgeConfig);
    assert.throws(()=>createExperimentContract(dataset(),candidate));
  }
});
