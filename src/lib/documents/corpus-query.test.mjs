import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
const fixtureUrl=new URL('./test-fixtures/corpus-query-engine-fixture.mjs',import.meta.url).href;
registerHooks({resolve(s,c,next){
  if(c.parentURL?.endsWith('/corpus-query.ts')&&s==='./corpus-candidate-read')return {url:fixtureUrl,shortCircuit:true};
  try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}
}});
const engine=await import('./corpus-query.ts');
const f=await import('./test-fixtures/corpus-query-engine-fixture.mjs');

test('non-prefix ANN refill keeps its top-k parent cutoff consumable by the real eval observer',async()=>{
 const {observePublicationCandidateStages}=await import('../rag/eval/publication-stage-observation.ts');
 const g=f.fixture({shards:1,perShard:128});
 for(let group=0;group<4;group++){
  const doc=g.rows[group*32].hit.documentId;
  for(let i=group*32;i<(group+1)*32;i++){
   const row=g.rows[i];Object.assign(row.hit,{documentId:doc,chunkIndex:i%32});
   Object.assign(row.canonical,{documentId:doc,chunkIndex:i%32,content:'same canonical parent',startOffset:0,endOffset:21});
   row.metadata={chunkProfile:'parent-child',parentId:'parent-'+String(group+1).repeat(64),startOffset:0,endOffset:21};
  }
 }
 const ranges={16:[[0,8],[32,40]],32:[[64,80],[96,112]],64:[[0,16],[32,48],[64,80],[96,112]]};
 g.port.dense=async input=>({hits:ranges[input.limit].flatMap(([a,b])=>g.rows.slice(a,b)).map(row=>({candidate:{...row.hit},score:row.dense,header:{contentVersion:row.canonical.contentVersion,trustLevel:row.canonical.trustLevel}})),total:128,exhausted:false});
 const result=await engine.retrieveCorpusQuery(g.input({topK:3,strategy:'semantic'}));assert.equal(result.bounds.rounds,3);assert.equal(result.candidates.length,3);
 assert.ok(result.candidateStages.find(s=>s.stage==='parent-dedup').candidates.some(c=>c.decision==='top-k'));
 const corpus=new Map(g.rows.map(r=>[r.hit.logicalChunkId,{evidenceId:r.hit.logicalChunkId,documentId:r.hit.documentId,documentVersion:r.canonical.contentVersion,tenantId:'tenant',corpusId:'corpus',trustLevel:'external',source:r.canonical.source,content:r.canonical.content,metadata:{publicationGeneration:'1'}}]));
 const ids=result.candidates.map(r=>r.candidate.logicalChunkId);
 const stages=[...result.candidateStages,{stage:'rerank',status:'disabled',scoreKind:'provider-relevance',totalCount:0,retainedCount:0,omittedCount:0,candidates:[]}];
 assert.doesNotThrow(()=>observePublicationCandidateStages(stages,{corpus,scope:{tenantId:'tenant',corpusId:'corpus',allowedTrustLevels:['external']},finalCandidates:ids,context:ids,rerankEnabled:false}));
});

test('eight dense shards and one global lexical query share a full pin and canonical ranking',async()=>{
  const g=f.fixture({shards:8,perShard:4});
  const result=await engine.retrieveCorpusQuery(g.input({topK:6}));
  assert.equal(g.calls.filter(c=>c.kind==='dense').length,8);
  assert.equal(g.calls.filter(c=>c.kind==='lexical').length,1);
  assert.equal(g.calls.find(c=>c.kind==='lexical').resources.length,8);
  assert.ok(g.maxConcurrency<=4);assert.equal(result.candidates.length,6);
  assert.equal(result.view,g.view);assert.equal(result.recipe.embedding.dimension,768);
  assert.equal(result.candidates.every(r=>r.candidate.content.startsWith('canonical ')),true);
  assert.deepEqual(g.events.slice(0,4),['pin','mask','proofs','open']);
  assert.deepEqual(g.events.slice(-3),['assert-resources','close','release']);
  for(const stage of result.candidateStages)for(const row of stage.candidates)assert.match(row.documentVersion,/^sha256:/);
  assert.equal(JSON.stringify(result).includes('FORGED'),false);
});

test('an empty canonical mask starts no embedding or backend operation',async()=>{
  const g=f.fixture({shards:8,perShard:2,emptyMask:true});
  const result=await engine.retrieveCorpusQuery(g.input());
  assert.equal(result.candidates.length,0);assert.equal(g.calls.length,0);
  assert.deepEqual(g.events,['pin','mask','release']);
});

test('file type rejection replenishes bounded depths and preserves source-null document fallback',async()=>{
  const g=f.fixture({shards:1,perShard:40,canonical:(c,i)=>({...c,source:i<17?'wrong.txt':null})});
  // Keep identity canonical: only the source string determines this fixture's file type.
  g.rows.forEach((r,i)=>{if(i>=17)r.canonical.source='selected.PDF';});
  const result=await engine.retrieveCorpusQuery(g.input({topK:3,fileType:'pdf',strategy:'semantic'}));
  assert.deepEqual(g.calls.filter(c=>c.kind==='dense').map(c=>c.limit),[16,32]);
  assert.equal(result.candidates.length,3);assert.equal(result.bounds.rounds,2);
});

test('nonexhausted recall at maximum depth fails instead of returning a partial answer',async()=>{
  const g=f.fixture({shards:1,perShard:70,canonical:c=>({...c,source:'wrong.txt'})});
  await assert.rejects(engine.retrieveCorpusQuery(g.input({topK:2,fileType:'pdf',strategy:'semantic'})),e=>e.code==='CORPUS_QUERY_BUDGET_EXCEEDED');
  assert.deepEqual(g.calls.filter(c=>c.kind==='dense').map(c=>c.limit),[16,32,64]);
  assert.equal(g.events.at(-1),'unknown');
});

test('proven exhaustion permits fewer than top K after canonical filtering',async()=>{
  const g=f.fixture({shards:2,perShard:3,canonical:(c,i)=>({...c,source:i===0?'only.pdf':'wrong.txt'})});
  const result=await engine.retrieveCorpusQuery(g.input({topK:4,fileType:'pdf',strategy:'semantic'}));
  assert.equal(result.candidates.length,1);assert.equal(result.bounds.exhausted,true);
});

test('cross-provider identity drift and unmasked raw rows fail before canonical output',async()=>{
  for(const alter of [h=>({...h,candidate:{...h.candidate,rowDigest:f.sha('e')}}),h=>({...h,candidate:{...h.candidate,documentGeneration:'2'}})]){
    const g=f.fixture({shards:1,perShard:3,lexicalMutate:alter});
    await assert.rejects(engine.retrieveCorpusQuery(g.input()));assert.equal(g.events.at(-1),'unknown');
  }
});

test('a failed branch waits for a non-cooperative sibling and closes before marking unknown',async()=>{
  let release;const blocked=new Promise(resolve=>{release=resolve;});
  const g=f.fixture({shards:3,perShard:3,denseHook:async(s)=>{if(s===0)throw Error('secret backend password');if(s===1)await blocked;}});
  let done=false;const pending=engine.retrieveCorpusQuery(g.input({strategy:'semantic'})).finally(()=>{done=true;});
  await new Promise(resolve=>setTimeout(resolve,15));assert.equal(done,false);assert.equal(g.events.includes('close'),false);
  release();await assert.rejects(pending,e=>!e.message.includes('password'));
  assert.deepEqual(g.events.slice(-3),['assert-resources','close','unknown']);
});

test('close failures and cancellation prevent release',async()=>{
  const a=f.fixture({shards:1,perShard:1,closeFails:true});await assert.rejects(engine.retrieveCorpusQuery(a.input()));assert.equal(a.events.at(-1),'unknown');
  const controller=new AbortController();const b=f.fixture({shards:1,perShard:1,denseHook:()=>controller.abort()});
  await assert.rejects(engine.retrieveCorpusQuery(b.input({signal:controller.signal})));assert.equal(b.events.at(-1),'unknown');
});

test('cleanup cannot replace the first safe query error or skip draining the client',async()=>{
 const {CorpusQueryError}=await import('./corpus-query-protocol.ts');
 const g=f.fixture({shards:1,perShard:1});
 g.port.dense=async()=>{throw new CorpusQueryError('CORPUS_QUERY_BUDGET_EXCEEDED');};
 g.port.assertResources=async()=>{throw new CorpusQueryError('CORPUS_QUERY_UNAVAILABLE');};
 await assert.rejects(engine.retrieveCorpusQuery(g.input({strategy:'semantic'})),e=>e.code==='CORPUS_QUERY_BUDGET_EXCEEDED');
 assert.equal(g.events.includes('close'),true);assert.equal(g.events.at(-1),'unknown');
});

test('point lookup uses a new full pin and current exact filters without embedding',async()=>{
  const g=f.fixture({shards:8,perShard:2}),row=g.rows[5];
  const result=await engine.pointCorpusQuery({...g.input(),documentId:row.hit.documentId,logicalChunkId:row.hit.logicalChunkId});
  assert.equal(result.candidate.content,row.canonical.content);assert.equal(g.calls.length,1);assert.equal(g.calls[0].kind,'point');
  assert.equal(g.calls[0].filter.skip,false);assert.equal(g.events.includes('embedding'),false);assert.equal(g.events.at(-1),'release');
});

test('unsupported lexical profile, excessive ranking pool and topK are rejected before pin',async()=>{
  for(const patch of [{topK:65},{topK:2,rankingLimit:65},{policy:{denseCandidateK:4,lexicalCandidateK:4,lexicalProfile:'cjk-smartcn',fusion:{mode:'rrf',rankConstant:60}}}]){
    const g=f.fixture();await assert.rejects(engine.retrieveCorpusQuery(g.input(patch)));assert.equal(g.events.length,0);
  }
});

test('complete canonical parent duplicates trigger refill without consuming final slots',async()=>{
  const g=f.fixture({shards:1,perShard:30}),parentDocument=g.rows[0].hit.documentId;
  for(let i=0;i<17;i++){
    const row=g.rows[i];row.hit.documentId=parentDocument;row.hit.chunkIndex=i;
    Object.assign(row.canonical,{documentId:parentDocument,chunkIndex:i,content:'same canonical parent',startOffset:0,endOffset:21});
    row.metadata={chunkProfile:'parent-child',parentId:'parent-'+'b'.repeat(64),startOffset:0,endOffset:21};
  }
  const result=await engine.retrieveCorpusQuery(g.input({topK:3,strategy:'semantic'}));
  assert.deepEqual(g.calls.filter(c=>c.kind==='dense').map(c=>c.limit),[16,32]);
  assert.deepEqual(result.candidates.map(r=>r.candidate.logicalChunkId),[g.rows[0],g.rows[17],g.rows[18]].map(r=>r.hit.logicalChunkId));
  assert.equal(result.candidateStages.find(s=>s.stage==='parent-dedup').retainedCount,3);
});

test('weighted and threshold ranking uses original comparable lane scores',async()=>{
  const g=f.fixture({shards:2,perShard:3});
  const result=await engine.retrieveCorpusQuery(g.input({topK:3,policy:{denseCandidateK:3,lexicalCandidateK:3,lexicalProfile:'cjk',fusion:{mode:'weighted',semanticWeight:0.5,keywordWeight:0.5},threshold:{stage:'dense',value:0.9}}}));
  assert.equal(result.candidates[0].score,1);assert.equal(result.candidates[0].denseScore,1);
  assert.equal(result.candidates[1].denseScore,null);assert.ok(result.candidates[1].lexicalScore>0);
});

test('a canonical prefix limit cannot masquerade as exhausted filtered recall',async()=>{
  const g=f.fixture({shards:8,perShard:40,canonical:c=>({...c,source:'wrong.txt'})});
  await assert.rejects(engine.retrieveCorpusQuery(g.input({topK:3,strategy:'semantic',fileType:'pdf'})),e=>e.code==='CORPUS_QUERY_BUDGET_EXCEEDED');
  assert.equal(g.events.at(-1),'unknown');
});

test('actual canonical byte accounting is enforced across reads',async()=>{
  const g=f.fixture({shards:1,perShard:3});g.store.canonicalCharge=2*1024*1024;
  await assert.rejects(engine.retrieveCorpusQuery(g.input()),e=>e.code==='CORPUS_QUERY_BUDGET_EXCEEDED');
  assert.equal(g.events.at(-1),'unknown');
});

test('malformed totals, duplicate hits and provider payload fields fail closed',async()=>{
  for(const mutate of [p=>({...p,total:p.total+1}),p=>({...p,hits:[...p.hits,p.hits[0]]}),p=>({...p,hits:p.hits.map(h=>({...h,body:'FORGED body'}))})]){
    const g=f.fixture({shards:1,perShard:3}),dense=g.port.dense;g.port.dense=async i=>mutate(await dense(i));
    await assert.rejects(engine.retrieveCorpusQuery(g.input({strategy:'semantic'})),e=>e.code==='CORPUS_QUERY_PROTOCOL_INVALID');
    assert.equal(g.events.at(-1),'unknown');
  }
});

test('provider accessors and proxies never execute while validating raw pages',async()=>{
  let getters=0;
  for(const make of [()=>Object.defineProperty({},'hits',{enumerable:true,get(){getters++;return [];}}),()=>new Proxy({},{ownKeys(){getters++;return [];}})]){
    const g=f.fixture();g.port.dense=async()=>make();await assert.rejects(engine.retrieveCorpusQuery(g.input({strategy:'semantic'})));
  }
  assert.equal(getters,0);
});

test('source-null fileType matching uses the canonical document identifier',async()=>{
  const g=f.fixture({shards:1,perShard:1}),row=g.rows[0];
  let name='canonical.PDF',i=0;while((await import('./corpus-build-protocol.ts')).corpusBuildShardId(name)!==0)name=`canonical-${++i}.PDF`;
  row.hit.documentId=name;row.canonical.documentId=name;row.canonical.source=null;
  const result=await engine.retrieveCorpusQuery(g.input({topK:1,fileType:'pdf',strategy:'semantic'}));
  assert.equal(result.candidates.length,1);assert.equal(result.candidates[0].candidate.source,null);
});

test('an approximate cosine tail cannot prove unseen threshold exhaustion',async()=>{
  const g=f.fixture({shards:1,perShard:70});
  await assert.rejects(engine.retrieveCorpusQuery(g.input({topK:3,strategy:'semantic',policy:{denseCandidateK:3,lexicalCandidateK:3,lexicalProfile:'cjk',fusion:{mode:'rrf',rankConstant:60},threshold:{stage:'dense',value:0.999}}})),e=>e.code==='CORPUS_QUERY_BUDGET_EXCEEDED');
  assert.equal(g.events.at(-1),'unknown');
});

test('required wire version and trust headers are checked before ranking and canonical issuance',async()=>{
  for(const mutate of [h=>{const copy={...h};delete copy.header;return copy;},h=>({...h,header:{...h.header,contentVersion:f.sha('e')}}),h=>({...h,header:{...h.header,trustLevel:'trusted'}}),h=>({...h,header:{...h.header,extra:'FORGED'}})]){
    const g=f.fixture({lexicalMutate:mutate});
    await assert.rejects(engine.retrieveCorpusQuery(g.input()),e=>e.code==='CORPUS_QUERY_PROTOCOL_INVALID');
    assert.equal(g.events.includes('canonical'),false);assert.equal(g.events.at(-1),'unknown');
  }
});

test('an allowed wire trust value must still equal its canonical source trust',async()=>{
  const g=f.fixture({lexicalMutate:h=>({...h,header:{...h.header,trustLevel:'reviewed'}})});g.view.trust.push('reviewed');
  // Both values are allowed by the view, but duplicate provider IDs disagree.
  await assert.rejects(engine.retrieveCorpusQuery(g.input()),e=>e.code==='CORPUS_QUERY_PROTOCOL_INVALID');
  const one=f.fixture();one.view.trust.push('reviewed');const dense=one.port.dense;
  one.port.dense=async input=>{const page=await dense(input);return {...page,hits:page.hits.map(h=>({...h,header:{...h.header,trustLevel:'reviewed'}}))};};
  await assert.rejects(engine.retrieveCorpusQuery(one.input({strategy:'semantic'})),e=>e.code==='CORPUS_QUERY_PROTOCOL_INVALID');
  assert.equal(one.events.at(-1),'unknown');
});

test('provider hits must honor an exact requested document even within the same shard',async()=>{
  const g=f.fixture({shards:1,perShard:3});
  // The deliberately broken port ignores queryDocumentId and returns row zero.
  await assert.rejects(engine.retrieveCorpusQuery(g.input({documentId:g.rows[2].hit.documentId,topK:1,strategy:'semantic'})),e=>e.code==='CORPUS_QUERY_PROTOCOL_INVALID');
  assert.equal(g.events.includes('canonical'),false);assert.equal(g.events.at(-1),'unknown');
});
