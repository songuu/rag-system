import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {parsePublicationRetrievalPolicy,rankConfiguredPublicationCandidates,rankConfiguredPublicationCandidateStages,rankCorpusPublicationCandidateStages}=await import('./publication-retrieval-policy.ts');
const rows=[{documentId:'a',generation:'1',dense:[{id:'a1',score:.9},{id:'a2',score:.2}],lexical:[{score:1,document:{chunk_id:'a1'}},{score:10,document:{chunk_id:'a2'}}]}];

test('trusted shared admission pool is bounded independently from request-facing ranking',()=>{
  const dense=Array.from({length:300},(_,i)=>({id:'chunk-'+String(i).padStart(3,'0'),score:1-i/300}));
  const input=[{documentId:'document',generation:'1',dense,lexical:[]}],policy=parsePublicationRetrievalPolicy(undefined,3);
  assert.throws(()=>rankConfiguredPublicationCandidateStages(input,3,'semantic',undefined,policy,101));
  const shared=rankCorpusPublicationCandidateStages(input,3,'semantic',undefined,policy);
  assert.equal(shared.ranking.length,256);assert.equal(shared.poolExhausted,false);
  assert.throws(()=>rankCorpusPublicationCandidateStages(input,3,'semantic',undefined,policy,257));
  assert.equal(rankCorpusPublicationCandidateStages([{...input[0],dense:dense.slice(0,256)}],3,'semantic',undefined,policy).poolExhausted,true);
  assert.deepEqual(shared.ranking.slice(0,3),rankConfiguredPublicationCandidates(input,3,'semantic',undefined,policy));
});

test('stage observations explain actual dense gates and fusion selection without changing ranking',()=>{
  const policy=parsePublicationRetrievalPolicy({threshold:{stage:'dense',value:.8}},1);
  const observed=rankConfiguredPublicationCandidateStages(rows,1,'hybrid',undefined,policy);
  assert.deepEqual(observed.ranking,rankConfiguredPublicationCandidates(rows,1,'hybrid',undefined,policy));
  const [dense,lexical,fusion]=observed.candidateStages;
  assert.deepEqual(dense.candidates.map(r=>[r.chunkId,r.decision,r.score]),[['a1','retained',.9],['a2','threshold',.2]]);
  assert.equal(dense.retainedCount,1);assert.equal(lexical.retainedCount,2);
  assert.equal(fusion.totalCount,2);assert.equal(fusion.retainedCount,1);
  assert.equal(fusion.candidates[1].decision,'top-k');assert.equal(fusion.scoreKind,'rrf');
  assert.equal(rankConfiguredPublicationCandidateStages(rows,1,'keyword',undefined,policy).candidateStages[0].status,'disabled');
  assert.equal(rankConfiguredPublicationCandidateStages(rows,1,'semantic',undefined,policy).candidateStages[1].status,'disabled');
});

test('zero weighted candidates are diagnosed separately from final Top K clipping',()=>{
  const policy=parsePublicationRetrievalPolicy({fusion:{mode:'weighted',semanticWeight:1,keywordWeight:0}},1);
  const observed=rankConfiguredPublicationCandidateStages([{...rows[0],dense:[]}],1,'hybrid',undefined,policy);
  assert.deepEqual(observed.ranking,[]);assert.equal(observed.candidateStages[2].retainedCount,0);
  assert.ok(observed.candidateStages[2].candidates.every(r=>r.decision==='zero-weight'));
});

test('trusted rerank pool can exceed final Top K without increasing retrieval candidate depths',()=>{
  const policy=parsePublicationRetrievalPolicy({denseCandidateK:2,lexicalCandidateK:3},1);
  assert.equal(rankConfiguredPublicationCandidates(rows,1,'hybrid',undefined,policy).length,1);
  assert.equal(rankConfiguredPublicationCandidates(rows,1,'hybrid',undefined,policy,3).length,2);
  for(const limit of [0,101,1.5])assert.throws(()=>rankConfiguredPublicationCandidates(rows,1,'hybrid',undefined,policy,limit));
});

test('rerank thresholds preserve dense and lexical candidates until the model score exists',()=>{
  const policy=parsePublicationRetrievalPolicy({threshold:{stage:'rerank',value:2.5}},2);
  assert.deepEqual(policy.threshold,{stage:'rerank',value:2.5});
  const result=rankConfiguredPublicationCandidates(rows,2,'hybrid',undefined,policy);
  assert.equal(result.length,2);assert.equal(result.find(r=>r.chunkId==='a2').denseRank,2);
  assert.equal(rankConfiguredPublicationCandidates(rows,2,'semantic',undefined,policy).length,2);
  assert.equal(parsePublicationRetrievalPolicy({threshold:{stage:'rerank',value:-2}},2).threshold.value,-2);
});
test('bounded policies reject unknown scope, meaningless fused thresholds and invalid weights',()=>{
  for(const value of [null,{fusion:null},{denseCandidateK:null},{lexicalCandidateK:null},{lexicalProfile:null},{fusion:{mode:'rrf',rankConstant:null}},
    {tenantId:'evil'},{denseCandidateK:101},{fusion:{mode:'weighted',semanticWeight:2}},
    {threshold:{stage:'fusion',value:.1}},{threshold:{stage:'rerank',value:Infinity}},{threshold:{stage:'rerank',value:null}},{threshold:{stage:'dense',value:NaN}}])
    assert.throws(()=>parsePublicationRetrievalPolicy(value,2));
  assert.throws(()=>parsePublicationRetrievalPolicy({denseCandidateK:1},2));
});
test('weighted score changes ordering and reports raw stages without treating fusion as cosine',()=>{
  const dense=parsePublicationRetrievalPolicy({fusion:{mode:'weighted',semanticWeight:1,keywordWeight:0}},2);
  const lexical=parsePublicationRetrievalPolicy({fusion:{mode:'weighted',semanticWeight:0,keywordWeight:1}},2);
  assert.equal(rankConfiguredPublicationCandidates(rows,2,'hybrid',undefined,dense)[0].chunkId,'a1');
  const result=rankConfiguredPublicationCandidates(rows,2,'hybrid',undefined,lexical);
  assert.equal(result[0].chunkId,'a2');assert.equal(result[0].stages.lexicalScore,10);
  assert.equal(result[0].stages.scoreKind,'weighted');
});
test('dense threshold removes a dense contribution, preserving independently matched lexical evidence',()=>{
  const policy=parsePublicationRetrievalPolicy({threshold:{stage:'dense',value:.8}},2);
  const result=rankConfiguredPublicationCandidates(rows,2,'hybrid',undefined,policy);
  const low=result.find(x=>x.chunkId==='a2'); assert.equal(low.denseRank,undefined); assert.equal(low.lexicalRank,2);
  assert.equal(rankConfiguredPublicationCandidates(rows,2,'semantic',undefined,policy).length,1);
});
test('multi-document weighted lexical scores must come from the global DFS corpus',()=>{
  const both=[...rows,{documentId:'b',generation:'2',dense:[{id:'b1',score:.8}],lexical:[{score:100,document:{chunk_id:'b1'}}]}];
  const policy=parsePublicationRetrievalPolicy({},2);
  assert.throws(()=>rankConfiguredPublicationCandidates(both,2,'hybrid',undefined,policy),/global/);
});
test('a zero-weight lane cannot contribute otherwise unmatched candidates',()=>{
  const policy=parsePublicationRetrievalPolicy({fusion:{mode:'weighted',semanticWeight:0,keywordWeight:1}},2);
  assert.deepEqual(rankConfiguredPublicationCandidates([{...rows[0],lexical:[]}],2,'hybrid',undefined,policy),[]);
});
