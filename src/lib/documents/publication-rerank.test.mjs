import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const { rerankPublicationEvidence, resolvePublicationReranker } = await import('./publication-rerank.ts');
const evidence = Array.from({length:3},(_,i)=>({id:'c'+i,content:'body '+i,tenantId:'t',corpusId:'c',documentId:'d',documentVersion:'v',trustLevel:'external',laneId:'document-search',retrievalScore:1/(i+1)}));
const config={enabled:true,provider:'cohere',model:'admitted-model'};
const env={RERANK_PROVIDER:'cohere',RERANK_MODEL:'admitted-model',COHERE_API_KEY:'test-secret'};
const provider=(run)=>({name:'cohere',model:'admitted-model',rerank:run});
const rows=(docs)=>docs.map((d,i)=>({...d,originalIndex:i,relevanceScore:i/10}));

test('a model-specific threshold filters only validated rerank scores, inclusively, before final Top K',async()=>{
  const p=provider(async(q,docs)=>rows(docs));
  const result=await rerankPublicationEvidence(evidence,'q',2,p,{minimumScore:.2});
  assert.deepEqual(result.evidence.map(e=>e.id),['c2']);
  assert.deepEqual(result.diagnostics.threshold,{stage:'rerank',value:.2,rejectedCount:2});
  assert.deepEqual(result.diagnostics.afterEvidenceIds,['c2']);
  assert.deepEqual(result.candidateStage.candidates.map(r=>[r.chunkId,r.decision]),[['c2','retained'],['c1','threshold'],['c0','threshold']]);
  assert.equal(result.candidateStage.scoreKind,'provider-relevance');
  const empty=await rerankPublicationEvidence(evidence,'q',2,p,{minimumScore:2.5});
  assert.equal(empty.diagnostics.status,'completed');assert.deepEqual(empty.evidence,[]);
  assert.equal(empty.diagnostics.threshold.rejectedCount,3);
  assert.equal(empty.candidateStage.status,'completed');assert.equal(empty.candidateStage.retainedCount,0);
  assert.equal((await rerankPublicationEvidence(evidence,'q',2,p,{minimumScore:-2})).evidence.length,2);
  for(const minimumScore of [NaN,Infinity,-Infinity,null,'0.2'])await assert.rejects(rerankPublicationEvidence(evidence,'q',2,p,{minimumScore}));
});

test('below-threshold malformed rows cannot be hidden by score filtering',async()=>{
  await assert.rejects(rerankPublicationEvidence(evidence,'q',2,provider(async(q,docs)=>[
    {...rows(docs)[0],originalIndex:99,relevanceScore:-5},...rows(docs).slice(1),
  ]),{minimumScore:0}));
});

test('reranker is disabled by default and enabled identity must match server admission',()=>{
  assert.equal(resolvePublicationReranker({enabled:false},{}),undefined);
  const selected=resolvePublicationReranker(config,env);assert.equal(selected.model,'admitted-model');
  for(const changed of [{...env,RERANK_MODEL:'other'},{...env,RERANK_PROVIDER:'voyage'},{...env,COHERE_API_KEY:''}])assert.throws(()=>resolvePublicationReranker(config,changed));
  assert.throws(()=>resolvePublicationReranker({...config,provider:'ollama'},env));
});
test('one bounded call reranks server-owned evidence and keeps retrieval and rerank scores separate',async()=>{
  let calls=0;
  const result=await rerankPublicationEvidence(evidence,'query',2,provider(async(q,docs,k,options)=>{
    calls++;assert.equal(q,'query');assert.equal(k,docs.length);assert.ok(options.signal);
    assert.deepEqual(Object.keys(docs[0]).sort(),['content','id']);
    return rows(docs).reverse();
  }));
  assert.equal(calls,1);assert.deepEqual(result.evidence.map(e=>e.id),['c2','c1']);
  assert.equal(result.evidence[0].retrievalScore,1/3);assert.equal(result.evidence[0].rerankScore,.2);
  assert.equal(evidence[0].rerankScore,undefined);assert.equal(result.diagnostics.status,'completed');
});
test('duplicate evidence IDs across documents cannot confuse provider identity',async()=>{
  const input=[evidence[0],{...evidence[1],id:evidence[0].id,documentId:'other'}];
  const result=await rerankPublicationEvidence(input,'q',1,provider(async(q,docs)=>{
    assert.notEqual(docs[0].id,docs[1].id);return rows(docs).reverse();
  }));assert.equal(result.evidence[0].documentId,'other');
});
test('malformed, partial or forged provider output fails closed without fallback',async()=>{
  const changes=[r=>r.slice(1),r=>[r[0],r[0],r[2]],r=>[{...r[0],originalIndex:99},...r.slice(1)],
    r=>[{...r[0],id:'foreign'},...r.slice(1)],r=>[{...r[0],content:'injected'},...r.slice(1)],
    r=>[{...r[0],relevanceScore:NaN},...r.slice(1)]];
  for(const change of changes)await assert.rejects(rerankPublicationEvidence(evidence,'q',2,provider(async(q,docs)=>change(rows(docs)))));
  await assert.rejects(rerankPublicationEvidence(evidence,'q',2,provider(async()=>{throw new Error('PRIVATE');})),e=>!e.message.includes('PRIVATE'));
});
test('empty candidates avoid calls; oversized input rejects before calls',async()=>{
  let calls=0;const p=provider(async()=>{calls++;return [];});
  assert.deepEqual((await rerankPublicationEvidence([],'q',2,p)).evidence,[]);
  await assert.rejects(rerankPublicationEvidence([{...evidence[0],content:'x'.repeat(32769)}],'q',2,p));
  assert.equal(calls,0);
});
test('cancellation and noncooperative deadline reject with no success or fallback',async()=>{
  const abort=new AbortController();abort.abort();let calls=0;
  await assert.rejects(rerankPublicationEvidence(evidence,'q',2,provider(async()=>{calls++;return [];}),{signal:abort.signal}));
  assert.equal(calls,0);
  await assert.rejects(rerankPublicationEvidence(evidence,'q',2,provider(async()=>new Promise(()=>{})),{timeoutMs:15}),e=>e.code==='PUBLICATION_RERANK_UNAVAILABLE');
});

test('in-flight cancellation reaches provider and synchronous late output cannot beat the deadline',async()=>{
  const abort=new AbortController();let entered;
  const started=new Promise(resolve=>{entered=resolve;});let providerSignal;
  const pending=rerankPublicationEvidence(evidence,'q',2,provider(async(q,docs,k,options)=>{
    providerSignal=options.signal;entered();return new Promise(()=>{});
  }),{signal:abort.signal});
  await started;abort.abort();await assert.rejects(pending);assert.equal(providerSignal.aborted,true);
  await assert.rejects(rerankPublicationEvidence(evidence,'q',2,provider(async(q,docs)=>{
    const until=performance.now()+25;while(performance.now()<until){}return rows(docs);
  }),{timeoutMs:10}),e=>e.code==='PUBLICATION_RERANK_UNAVAILABLE');
});

test('rerank call and latency join the existing generation-token observer without inventing rerank usage',async()=>{
  const {captureAskProviderUsage,readAskProviderUsage}=await import('../rag/core/provider-usage-observer.ts');
  const response=await captureAskProviderUsage(async()=>{
    await rerankPublicationEvidence(evidence,'q',2,provider(async(q,docs)=>rows(docs)));
    return Response.json({ok:true});
  });
  const usage=readAskProviderUsage(response);
  assert.deepEqual(usage.calls,{generation:0,embedding:0,rerank:1});assert.ok(usage.latencyMs.rerank>=0);
  assert.deepEqual(usage.tokens,{measurement:'provider',inputTokens:0,outputTokens:0}); // No generation calls in this fixture.
  assert.equal(usage.rerankTokens,undefined);
});
