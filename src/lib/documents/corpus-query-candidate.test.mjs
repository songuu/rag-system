import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {retrieveCorpusQuery,pointCorpusQuery}=await import('./corpus-query.ts');
const {candidateQueryFixture}=await import('./test-fixtures/corpus-query-candidate-fixture.mjs');

test('real reader proves 130 documents across all eight shards and releases only after close/current',async()=>{
  const g=candidateQueryFixture(),result=await retrieveCorpusQuery(g.input());
  assert.equal(result.view.root.documentCount,130);assert.equal(result.view.root.shards.length,8);
  assert.equal(g.calls.filter(c=>c.kind==='dense').length,8);assert.equal(g.calls.filter(c=>c.kind==='lexical').length,1);
  assert.equal(result.candidates.length,6);assert.ok(result.bounds.canonicalBytes>0);
  assert.equal(result.candidates.every(r=>g.store.isVerifiedCandidate(r.candidate)),true);
  assert.equal(result.candidates.every(r=>r.candidate.content==='canonical 商用文本\nrow'),true);
  assert.deepEqual(g.events.slice(-4),['resources-current','close','current','released']);
  assert.doesNotMatch(JSON.stringify(result),/NEVER_OUTPUT|private_note|memberJson|sourceJson|payloadJson/);
});

test('exact document point preview acquires an independent full-vector pin',async()=>{
  const g=candidateQueryFixture(),row=g.rows[129];
  const result=await pointCorpusQuery({...g.input(),documentId:row.hit.documentId,logicalChunkId:row.hit.logicalChunkId});
  assert.equal(result.candidate.logicalChunkId,row.hit.logicalChunkId);
  assert.equal(result.candidate.content,row.row.content);assert.equal(g.calls.length,1);
  assert.equal(g.calls[0].filter.milvus.parameters.queryDocumentId,row.hit.documentId);
  assert.equal(g.events.at(-1),'released');
});

test('empty metadata/page mask uses no resource proof, embedding or provider RPC',async()=>{
  const g=candidateQueryFixture();
  const result=await retrieveCorpusQuery(g.input({metadataFilter:[{field:'page_number',operator:'eq',value:null}]}));
  assert.equal(result.candidates.length,0);assert.equal(g.calls.length,0);assert.equal(g.events.includes('proofs'),false);assert.equal(g.events.at(-1),'released');
});

test('wire header mismatch fails against the issued mask and preserves an unknown pin identity',async()=>{
  const g=candidateQueryFixture(),dense=g.port.dense;
  g.port.dense=async input=>{const page=await dense(input);return {...page,hits:page.hits.map(h=>({...h,header:{...h.header,contentVersion:'sha256:'+'e'.repeat(64)}}))};};
  await assert.rejects(retrieveCorpusQuery(g.input({strategy:'semantic'})),e=>e.code==='CORPUS_QUERY_PROTOCOL_INVALID'&&typeof e.pinId==='string');
  assert.equal(g.events.includes('canonical'),false);assert.equal(g.events.at(-1),'unknown');
  assert.deepEqual([...g.states.values()],['unknown']);
});
