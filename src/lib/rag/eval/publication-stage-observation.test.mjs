import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {observePublicationCandidateStages}=await import('./publication-stage-observation.ts');
const corpus=new Map(['a','b','c'].map(id=>[id,{evidenceId:id,documentId:'doc-'+id,documentVersion:'v1',tenantId:'t',corpusId:'c',trustLevel:'reviewed',source:id+'.txt',content:'private '+id,metadata:{publicationGeneration:'1'}}]));
const row=(id,decision='retained',score=.5)=>({position:1,documentId:'doc-'+id,documentVersion:'v1',generation:'1',chunkId:id,score,decision});
const stage=(name,rows,status='completed')=>({stage:name,status,scoreKind:({lexical:'bm25',fusion:'rrf','parent-dedup':'retrieval',rerank:'provider-relevance',context:'context-selection'})[name]??'cosine',totalCount:rows.length,retainedCount:rows.filter(r=>['retained','context-truncated'].includes(r.decision)).length,omittedCount:0,candidates:rows.map((r,i)=>({...r,position:i+1}))});
const options=(rerankEnabled=true)=>({corpus,scope:{tenantId:'t',corpusId:'c',allowedTrustLevels:['reviewed']},finalCandidates:['a'],context:['a'],rerankEnabled});
const records=()=>[stage('dense',[row('b'),row('a')]),stage('lexical',[],'empty'),stage('fusion',[row('b'),row('a')]),stage('parent-dedup',[row('b'),row('a')]),stage('rerank',[row('a'),row('b','threshold',.1)]),stage('context',[row('a','context-truncated',null)])];
const find=(a,name)=>a.find(s=>s.stage===name);

test('complete actual fusion and rerank records preserve distinct pre-context candidate lists',()=>{
  assert.deepEqual(observePublicationCandidateStages(records(),options()),{candidates:['b','a'],reranked:['a'],context:['a']});
});

test('parent refill can report a verified top-k cutoff without weakening final selection proof',()=>{
 const all=records();all[3]=stage('parent-dedup',[row('b','top-k'),row('a')]);all[4]=stage('rerank',[],'disabled');
 const observed=observePublicationCandidateStages(all,options(false));assert.deepEqual(observed.candidates,['b','a']);
 assert.throws(()=>observePublicationCandidateStages(all,{...options(false),finalCandidates:['b']}),/selection proof/);
});
test('missing or omitted stages stay unmeasurable instead of falling back to final evidence',()=>{
  assert.deepEqual(observePublicationCandidateStages([],options()),{});
  const all=records();all[0]={...all[0],totalCount:3,retainedCount:2,omittedCount:1};
  assert.equal(observePublicationCandidateStages(all,options()).candidates,undefined);
  const missing=records().filter(s=>s.stage!=='rerank');assert.equal(observePublicationCandidateStages(missing,options()).reranked,undefined);
});
test('empty candidates and completed-all-rejected differ from disabled or uncalled rerank',()=>{
  const all=[stage('dense',[],'empty'),stage('lexical',[],'empty'),stage('fusion',[],'empty'),stage('parent-dedup',[],'empty'),stage('rerank',[],'empty'),stage('context',[],'empty')];
  const o={...options(),finalCandidates:[],context:[]};
  assert.deepEqual(observePublicationCandidateStages(all,o),{candidates:[],context:[]});
  all[4]=stage('rerank',[],'disabled');assert.equal(observePublicationCandidateStages(all,{...o,rerankEnabled:false}).reranked,undefined);
  const rejected=records();rejected[4]=stage('rerank',[row('a','threshold'),row('b','threshold')]);rejected[5]=stage('context',[],'empty');
  assert.deepEqual(observePublicationCandidateStages(rejected,o).reranked,[]);
});
test('counts, positions, duplicates, score kinds and phase order cannot be fabricated',()=>{
  const changes=[a=>a[0].retainedCount=99,a=>a[0].omittedCount=1,a=>a[0].candidates[0].position=2,
    a=>a[0].candidates[1]={...a[0].candidates[0],position:2},a=>a[0].scoreKind='probability',a=>a.reverse(),a=>a.push(a[0])];
  for(const change of changes){const a=records();change(a);assert.throws(()=>observePublicationCandidateStages(a,options()));}
});
test('out-of-corpus, cross-scope, changed version and conflicting generation rows fail safely',()=>{
  const changes=[r=>r.chunkId='outside',r=>r.documentId='other',r=>r.documentVersion='PRIVATE_INPUT',r=>r.generation='2'];
  for(const change of changes){const a=records();change(a[0].candidates[0]);assert.throws(()=>observePublicationCandidateStages(a,options()),e=>!e.message.includes('PRIVATE_INPUT'));}
  assert.throws(()=>observePublicationCandidateStages(records(),{...options(),scope:{tenantId:'other',corpusId:'c',allowedTrustLevels:['reviewed']}}));
});
test('phase links and final/context proofs must agree even though rerank may reorder input',()=>{
  const changes=[a=>find(a,'parent-dedup').candidates.reverse().forEach((r,i)=>r.position=i+1),a=>find(a,'rerank').candidates[0].decision='threshold',a=>find(a,'context').candidates[0].decision='context-budget'];
  for(const change of changes){const a=records();change(a);for(const s of a)s.retainedCount=s.candidates.filter(r=>['retained','context-truncated'].includes(r.decision)).length;assert.throws(()=>observePublicationCandidateStages(a,options()));}
  assert.throws(()=>observePublicationCandidateStages(records(),{...options(),rerankEnabled:false}));
});

test('fusion cannot invent or lose IDs from a fully observed dense and lexical union',()=>{
  const a=records();a[0]=stage('dense',[row('b')]);
  assert.throws(()=>observePublicationCandidateStages(a,options()));
  const missing=records().filter(s=>s.stage!=='dense');
  assert.equal(observePublicationCandidateStages(missing,options()).candidates,undefined);
  const keyword=records();keyword[0]=stage('dense',[],'disabled');keyword[1]=stage('lexical',[row('b'),row('a')]);
  assert.deepEqual(observePublicationCandidateStages(keyword,options()).candidates,['b','a']);
});
test('an uncalled rerank cannot coexist with completed lane execution proof',()=>{
  const a=['dense','lexical','fusion','parent-dedup','rerank','context'].map(name=>stage(name,[],'empty'));
  assert.throws(()=>observePublicationCandidateStages(a,{...options(),finalCandidates:[],context:[],reranking:{before:['a'],after:[]}}));
});
test('omitted rows cannot conceal contradictions visible in final or context proofs',()=>{
  const a=records(),context=find(a,'context');
  find(a,'rerank').candidates[1].decision='retained';find(a,'rerank').retainedCount=2;
  context.totalCount=2;context.omittedCount=1;context.candidates[0].decision='context-budget';context.retainedCount=1;
  assert.throws(()=>observePublicationCandidateStages(a,{...options(),finalCandidates:['a','b']}));
});
