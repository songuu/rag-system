import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-candidate-read.ts');
const f=await import('./test-fixtures/corpus-candidate-client-fixture.mjs');
const hashes=await import('./test-fixtures/corpus-candidate-filter-protocol-fixture.mjs');

function fixture(){
 const g=f.candidateFixture();let mutate=v=>v,blocked;const events=g.events;
 const client={async query(sql,args){if(!sql.includes('read_corpus_candidate_filter_documents'))return g.client.query(sql,args);
  events.push('filter');if(blocked)await blocked;
  const row={documentId:g.hit.documentId,documentGeneration:g.hit.documentGeneration,shardId:g.hit.shardId,contentVersion:g.row.contentVersion,
   manifestDigest:g.sourceRow.member.manifestDigest,sourceJson:f.pgJson(g.sourceRow.source),sourceCreatedAt:g.sourceRow.sourceCreatedAt};
  row.projectionDigest=hashes.projectionDigest(g.view,args[0],row);
  const result={profile:'corpus-candidate-filter-documents/v1',pinId:args[0],rootId:g.view.root.rootId,headRevision:g.view.headRevision,
   visibilityEpoch:g.view.visibilityEpoch,viewDigest:g.view.viewDigest,documentCount:1,documents:[row],onlineActivationAllowed:false,physicalDeletionAuthorized:false};
  result.receiptDigest=hashes.receiptDigest(result);return {rows:[{result:mutate(result)}]};
 }};
 return {...g,store:new p.PostgresCorpusCandidateReaderStore(client),mutate:fn=>{mutate=fn;},block:promise=>{blocked=promise;}};
}
const issued=g=>g.store.readView({scope:f.scope,actor:f.actor,trust:['external']});

test('query raw header and canonical page checks use the same active mask',async()=>{
 const g=fixture(),view=await issued(g);let mask,safe;
 await p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},async work=>{
  mask=await work.readFilterMask({metadataFilter:[{field:'page_number',operator:'eq',value:2}]});
  assert.equal(p.assertCorpusCandidateMaskHit({store:g.store,mask,candidate:g.hit}),true);
  assert.equal(p.assertCorpusCandidateMaskHit({store:g.store,mask,candidate:{...g.hit,documentGeneration:'99'}}),false);
  [safe]=await work.readCandidates([g.hit]);
  assert.equal(p.assertCorpusCandidateMaskHit({store:g.store,mask,candidate:safe}),true);
  assert.ok(work.canonicalBytes()>Buffer.byteLength(safe.content));
  assert.equal(g.store.getRecipe(view).embedding.dimension,768);
  const details=p.getCorpusVerifiedCandidateDetails({store:g.store,view,candidate:safe});
  assert.equal(details.member.contentVersion,safe.contentVersion);assert.deepEqual(details.metadata,{});
  assert.throws(()=>p.getCorpusVerifiedCandidateDetails({store:g.store,view,candidate:{...safe}}));
 });
 assert.throws(()=>p.assertCorpusCandidateMaskHit({store:g.store,mask,candidate:g.hit}));
});

test('metadata SQL is automatically tracked and only issued masks compile while their pin is active',async()=>{
 const g=fixture(),view=await issued(g);let mask;
 await p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},async work=>{
  mask=await work.readFilterMask({metadataFilter:[{field:'department',operator:'eq',value:'research'}]});
  assert.deepEqual(mask.documentIds,[g.hit.documentId]);assert.equal(mask.pages,null);
  const filters=p.compileCorpusCandidateMetadataFilters({store:g.store,mask});assert.equal(filters.length,2);assert.ok(filters.every(v=>!v.skip));
  assert.match(filters.find(v=>v.provider==='milvus').milvus.expression,/document_id in \{allowedDocumentIds\}/);
  for(const copy of [{...mask},structuredClone(mask)])assert.throws(()=>p.compileCorpusCandidateMetadataFilters({store:g.store,mask:copy}),p.CorpusCandidateError);
  assert.throws(()=>p.compileCorpusCandidateMetadataFilters({store:new p.PostgresCorpusCandidateReaderStore(g.client),mask}));
 });
 assert.deepEqual(g.events,['acquire','current','filter','current','settled']);assert.equal(g.state(),'released');
 assert.throws(()=>p.compileCorpusCandidateMetadataFilters({store:g.store,mask}));
 assert.doesNotMatch(JSON.stringify(mask),/sourceJson|sourceCreatedAt|documentMetadata|secret/);
});

test('empty document or page predicates compile to safe skipped branches',async()=>{
 for(const filter of [[{field:'department',operator:'eq',value:'missing'}],[{field:'page_number',operator:'eq',value:null}]]){
  const g=fixture(),view=await issued(g);
  await p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},async work=>{
   const mask=await work.readFilterMask({metadataFilter:filter}),filters=p.compileCorpusCandidateMetadataFilters({store:g.store,mask});
   assert.ok(filters.every(v=>v.skip));assert.deepEqual(filters.find(v=>v.provider==='elasticsearch').elasticsearch.query,{match_none:{}});
  });
 }
});

test('invalid mask requests reject before SQL without evaluating caller hooks',async()=>{
 const g=fixture(),view=await issued(g),pin=await g.store.acquireReaderPin({scope:f.scope,view});let hooks=0;
 for(const metadataFilter of [[{field:'not_schema',operator:'eq',value:'x'}],new Proxy([],{ownKeys(){hooks++;return [];}}),[{field:'department',operator:'eq',get value(){hooks++;return 'x';}}]]){
  await assert.rejects(g.store.readFilterMask({pin,metadataFilter}),p.CorpusCandidateError);
 }
 assert.equal(hooks,0);assert.equal(g.events.includes('filter'),false);
 await assert.rejects(g.store.readFilterMask({pin:{...pin},metadataFilter:[]}));
});

test('forged source projection or receipt retains unknown and does not issue a partial mask',async()=>{
 for(const mutate of [v=>({...v,receiptDigest:f.sha('f')}),v=>({...v,documentCount:0}),v=>({...v,documents:[{...v.documents[0],sourceJson:'{}'}]})]){
  const g=fixture(),view=await issued(g);g.mutate(mutate);
  await assert.rejects(p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},work=>work.readFilterMask({metadataFilter:[]})),p.CorpusCandidateError);
  assert.equal(g.state(),'unknown');assert.equal(g.events.includes('settled'),false);
 }
});

test('detached metadata SQL drains before final current and release',async()=>{
 const g=fixture(),view=await issued(g);let release;g.block(new Promise(r=>{release=r;}));
 const task=p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},async work=>{void work.readFilterMask({metadataFilter:[]});return 'done';});
 for(let i=0;i<10&&!g.events.includes('filter');i++)await new Promise(r=>setImmediate(r));
 assert.equal(g.events.includes('filter'),true);assert.equal(g.events.includes('settled'),false);release();
 assert.equal(await task,'done');assert.equal(g.state(),'released');
});
