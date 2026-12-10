import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {createPublicationCandidateStage,createPublicationSelectionStage,bindPublicationCandidateStageVersions}=await import('./publication-candidate-stages.ts');
const row=(i,decision='retained')=>({documentId:'doc',documentVersion:null,generation:'1',chunkId:'chunk-'+i,score:i/100,decision});
test('candidate stages bound projection, preserve order and count all decisions without exposing bodies',()=>{
  const rows=Array.from({length:75},(_,i)=>({...row(i,i<60?'retained':'top-k'),content:'PRIVATE_BODY',metadata:{secret:'SECRET'}}));
  const stage=createPublicationCandidateStage('fusion','completed','rrf',rows);
  assert.equal(stage.totalCount,75);assert.equal(stage.retainedCount,60);assert.equal(stage.omittedCount,25);
  assert.equal(stage.candidates.length,50);assert.equal(stage.candidates[49].position,50);
  assert.equal(stage.candidates[0].chunkId,'chunk-0');assert.equal(JSON.stringify(stage).includes('PRIVATE'),false);
  rows[0].score=99;assert.equal(stage.candidates[0].score,0);
});
test('selection stage uses document/version identity rather than colliding chunk IDs',()=>{
  const a={id:'same',documentId:'a',documentVersion:'v',content:'body',retrievalScore:.2,metadata:{publicationGeneration:'1'}};
  const b={...a,documentId:'b'};
  const parent=createPublicationSelectionStage('parent-dedup',[a,b],[b]);
  assert.deepEqual(parent.candidates.map(c=>c.decision),['parent-duplicate','retained']);
  const context=createPublicationSelectionStage('context',[a,b],[{...b,content:'truncated'}]);
  assert.equal(context.scoreKind,'context-selection');assert.deepEqual(context.candidates.map(c=>c.score),[null,null]);
  assert.deepEqual(context.candidates.map(c=>c.decision),['context-budget','context-truncated']);assert.equal(context.retainedCount,1);
});
test('empty and disabled stages explicitly distinguish no candidates from no execution',()=>{
  assert.equal(createPublicationCandidateStage('rerank','disabled','provider-relevance',[]).status,'disabled');
  const empty=createPublicationCandidateStage('rerank','empty','provider-relevance',[]);
  assert.equal(empty.totalCount,0);assert.equal(empty.retainedCount,0);assert.equal(empty.omittedCount,0);
});

test('diagnostic rows bind versions to the issued view and preserve cross-version selection identities',()=>{
  const stage=createPublicationCandidateStage('dense','completed','cosine',[row(1)]);
  const view=[{documentId:'doc',generation:'1',contentVersion:'v1'}];
  assert.equal(bindPublicationCandidateStageVersions([stage],view)[0].candidates[0].documentVersion,'v1');
  assert.equal(stage.candidates[0].documentVersion,null);
  assert.throws(()=>bindPublicationCandidateStageVersions([stage],[]),/issued view/);
  assert.throws(()=>bindPublicationCandidateStageVersions([{...stage,candidates:[{...stage.candidates[0],documentVersion:'other'}]}],view),/issued view/);
  const a={id:'same',documentId:'doc',documentVersion:'v1',content:'same',metadata:{publicationGeneration:'1'}},b={...a,documentVersion:'v2'};
  const context=createPublicationSelectionStage('context',[a,b],[b]);
  assert.deepEqual(context.candidates.map(c=>[c.documentVersion,c.decision]),[['v1','context-budget'],['v2','retained']]);
});
