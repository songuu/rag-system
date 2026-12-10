import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(s,c,next) { try { return next(s,c); } catch (error) {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s+'.ts',c);
  throw error;
} } });
const { knowledgeConfigurationDraft, buildKnowledgeConfiguration, knowledgePreparationBlocker } = await import('./knowledge-settings-form.ts');
const { createDefaultKnowledgeBaseConfig, parseKnowledgeBaseConfig } = await import('../../lib/knowledge/config-schema.ts');
function configuration() {
  const value=createDefaultKnowledgeBaseConfig();
  value.ingestion.parserRevision='sha256:'+'a'.repeat(64);
  value.embedding={provider:'ollama',model:'rag-publication-'+'b'.repeat(64)+':latest',revision:'sha256:'+'c'.repeat(64),dimension:768,indexSchema:'milvus-publication/v1'};
  value.metadata={fields:[{name:'department',type:'string',required:false}],filter:[{field:'department',operator:'eq',value:'研发'}]};
  return value;
}
test('query form round trips an executable configuration without replacing other sections',()=>{
  const base=configuration();
  assert.deepEqual(buildKnowledgeConfiguration(base,knowledgeConfigurationDraft(base)),base);
  const draft={...knowledgeConfigurationDraft(base),strategy:'semantic',topK:'4',denseCandidateK:'6',lexicalCandidateK:'7',answerModel:'local-model:latest',contextTokenBudget:'512',maxOutputTokens:'256'};
  const next=buildKnowledgeConfiguration(base,draft);
  assert.deepEqual(parseKnowledgeBaseConfig(next),next);
  assert.deepEqual(next.ingestion,base.ingestion);assert.deepEqual(next.embedding,base.embedding);assert.deepEqual(next.metadata,base.metadata);
  assert.equal(next.retrieval.topK,4);assert.equal(next.retrieval.policy.denseCandidateK,6);assert.equal(next.answer.contextTokenBudget,512);
  assert.equal(next.answer.strictEvidence,false);assert.equal(next.answer.outputMode,'validated');assert.equal(base.retrieval.topK,3);
  assert.notEqual(next.metadata,base.metadata);
});
test('empty, fractional, out-of-bound and contradictory budgets do not become writes',()=>{
  const base=configuration(),draft=knowledgeConfigurationDraft(base);
  for(const change of [{topK:''},{topK:'0'},{topK:'51'},{topK:'3.5'},{topK:'3e0'},{denseCandidateK:'2'},{lexicalCandidateK:'101'},{contextTokenBudget:'511'},{contextTokenBudget:'32001'},{maxOutputTokens:'127'},{maxOutputTokens:'1025'},{answerModel:'https://private.example/model'},{answerModel:' model'},{strategy:'agentic'}]) {
    assert.throws(()=>buildKnowledgeConfiguration(base,{...draft,...change}),/配置|候选|模型|预算|策略/);
  }
});
test('dense thresholds keep cosine bounds and rerank thresholds require an enabled model',()=>{
  const base=configuration(),draft=knowledgeConfigurationDraft(base);
  assert.equal(buildKnowledgeConfiguration(base,{...draft,thresholdStage:'dense',thresholdValue:'-0.25'}).retrieval.policy.threshold.value,-.25);
  for(const change of [{thresholdStage:'dense',thresholdValue:'1.1'},{thresholdStage:'dense',thresholdValue:''},{thresholdStage:'rerank',thresholdValue:'.8'}]) {
    assert.throws(()=>buildKnowledgeConfiguration(base,{...draft,...change}),/阈值|重排|配置/);
  }
  base.retrieval.rerank={enabled:true,provider:'cohere',model:'admitted'};
  const next=buildKnowledgeConfiguration(base,{...draft,thresholdStage:'rerank',thresholdValue:'5.5'});
  assert.deepEqual(next.retrieval.rerank,base.retrieval.rerank);assert.equal(next.retrieval.policy.threshold.value,5.5);
});
test('removing a threshold preserves the fusion and index profile',()=>{
  const base=configuration();base.retrieval.policy={...base.retrieval.policy,fusion:{mode:'weighted',semanticWeight:.6,keywordWeight:.4},threshold:{stage:'dense',value:.4}};
  const next=buildKnowledgeConfiguration(base,{...knowledgeConfigurationDraft(base),thresholdStage:'none',thresholdValue:''});
  assert.equal(Object.hasOwn(next.retrieval.policy,'threshold'),false);assert.deepEqual(next.retrieval.policy.fusion,base.retrieval.policy.fusion);
  assert.equal(next.retrieval.policy.lexicalProfile,base.retrieval.policy.lexicalProfile);
});
test('unprepared and unsupported pipeline identities are explicit activation blockers',()=>{
  assert.equal(knowledgePreparationBlocker(configuration()),'');
  const legacy=configuration();legacy.embedding.revision=null;assert.match(knowledgePreparationBlocker(legacy),/初始化|模型/);
  const parser=configuration();parser.ingestion.parserRevision=null;assert.match(knowledgePreparationBlocker(parser),/初始化|解析/);
  const unsupported=configuration();unsupported.answer.outputMode='stream';assert.match(knowledgePreparationBlocker(unsupported),/不支持/);
  const strictValidated=configuration();strictValidated.answer.strictEvidence=true;strictValidated.answer.partialAnswerPolicy='refuse';assert.equal(knowledgePreparationBlocker(strictValidated),'');
});
test('serialized form size and malformed server sections are rejected before submission',()=>{
  const base=configuration(),draft=knowledgeConfigurationDraft(base);
  assert.throws(()=>knowledgeConfigurationDraft({...base,answer:null}),/配置/);
  assert.throws(()=>buildKnowledgeConfiguration({...base,metadata:{...base.metadata,extra:'x'.repeat(40*1024)}},draft),/32KiB/);
});
