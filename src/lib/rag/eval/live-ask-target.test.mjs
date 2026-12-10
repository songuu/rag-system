import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(s,c,next) { try { return next(s,c); } catch(e) { if(e.code==='ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s+'.ts',c); throw e; } } });
const { createLiveAskEvalTarget } = await import('./live-ask-target.ts');
const { createExperimentContract } = await import('./experiment-contract.ts');
const { captureAskProviderUsage,observeProviderInvocation }=await import('../core/provider-usage-observer.ts');
async function fixture() {
  const dataset = JSON.parse(await readFile(new URL('./fixtures/e1b-canonical-v2.json', import.meta.url)));
  dataset.cases.forEach(item => { item.tags = ['human-reviewed']; if (item.expectedAnswer) item.expectedAnswer.referenceAnswer = item.expectedAnswer.requiredFacts.map(fact => fact[0]).join(' '); }); // Synthetic input, confined to this test.
  const configuration = { implementationSha256:'a'.repeat(64), promptSha256:'b'.repeat(64),
    model:{provider:'ollama',name:'m',revision:'d1',parameters:{temperature:0.7}},
    embedding:{provider:'ollama',name:'e',revision:'d2',dimensions:1024}, index:{id:'idx',revision:'view1'},
    retrieval:{topK:3,similarityThreshold:0},rerank:{enabled:false,provider:'none',model:'none',revision:'none',topN:3},
    context:{maxTokens:4000},cache:{mode:'disabled',identity:'none'} };
  const experiment = createExperimentContract(dataset,{review:{reviewer:'synthetic-test-only',reviewedAt:'2026-01-01T00:00:00Z'},configuration});
  const doc=dataset.corpus.find(item=>item.evidenceId===dataset.cases[0].goldEvidence[0].evidenceId);
  const evidence={...doc,id:doc.evidenceId,laneId:'document-search',retrievalScore:0.9};
  const payload={success:true,answer:'v1 [1]',traceId:'test-live-1',publicationViewDigest:'view1',models:{llm:'m',embedding:'e'},evidence:[evidence],laneExecutions:[],
    retrievalDetails:{searchTime:1,llmTime:1,searchResults:[{document:{id:doc.evidenceId,content:doc.content,metadata:{source:doc.source,documentId:doc.documentId,documentVersion:doc.documentVersion}}}],contextPacking:{includedEvidenceIds:[doc.evidenceId]}}};
  return {dataset,configuration,experiment,payload,doc,input:{evalCase:{query:dataset.cases[0].query,scope:dataset.cases[0].scope},corpus:dataset.corpus,topK:3}};
}
test('calls real Ask transport with only query/scope/config and preserves missing observations',async()=>{
  const f=await fixture(); let calls=0;
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,
    invokeAsk:async input=>{calls++;assert.equal('goldEvidence' in input,false);return Response.json(f.payload);}});
  const r=await target.run(f.input);assert.equal(calls,1);assert.equal(r.retrievalStages.candidates,undefined);
  assert.equal(r.retrievalStages.reranked,undefined);assert.equal(r.usage.costMeasurement,'unavailable');
  assert.equal(r.observation.calls,'unavailable');assert.equal(r.observation.citations,'reference-only');
  assert.equal(r.citations[0].evidenceId,f.doc.evidenceId);
});

test('live Ask rejects a response from a different knowledge configuration even when view and models match',async()=>{
  const identity={source:'active',revision:'1',configDigest:'sha256:'+'c'.repeat(64),indexFingerprint:'sha256:'+'d'.repeat(64)};
  for(const actual of [undefined,{...identity,revision:'2'},{...identity,configDigest:'sha256:'+'e'.repeat(64)},
    {...identity,indexFingerprint:'sha256:'+'f'.repeat(64)},{...identity,source:'legacy',revision:null}]){
    const f=await fixture();f.configuration.retrieval.knowledgeConfig=identity;f.payload.knowledgeConfig=actual;
    f.experiment=createExperimentContract(f.dataset,{review:{reviewer:'synthetic-test-only',reviewedAt:'2026-01-01T00:00:00Z'},configuration:f.configuration});
    let calls=0;const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,
      invokeAsk:async()=>{calls++;return Response.json(f.payload);}});
    await assert.rejects(target.run(f.input),/knowledge configuration/);
    await assert.rejects(target.run(f.input),/halted/);assert.equal(calls,1);
  }
  const f=await fixture();f.configuration.retrieval.knowledgeConfig=identity;f.payload.knowledgeConfig={...identity};
  f.experiment=createExperimentContract(f.dataset,{review:{reviewer:'synthetic-test-only',reviewedAt:'2026-01-01T00:00:00Z'},configuration:f.configuration});
  await createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,
    invokeAsk:async()=>Response.json(f.payload)}).run(f.input);
});

async function stagedFixture(){
  const f=await fixture();const other=f.dataset.corpus.find(d=>d.evidenceId!==f.doc.evidenceId&&d.tenantId===f.doc.tenantId&&d.corpusId===f.doc.corpusId&&f.input.evalCase.scope.allowedTrustLevels.includes(d.trustLevel));
  f.configuration.rerank={enabled:true,provider:'cohere',model:'fixture-reranker',revision:'sha256:'+'1'.repeat(64),deploymentDigest:'sha256:'+'2'.repeat(64),topN:3};
  f.configuration.retrieval.knowledgeConfig={source:'active',revision:'1',configDigest:'sha256:'+'3'.repeat(64),indexFingerprint:'sha256:'+'4'.repeat(64)};
  f.configuration.index.revision='sha256:'+'5'.repeat(64);
  f.payload.publicationViewDigest=f.configuration.index.revision;f.payload.knowledgeConfig={...f.configuration.retrieval.knowledgeConfig};
  f.payload.question=f.input.evalCase.query;
  f.experiment=createExperimentContract(f.dataset,{review:{reviewer:'synthetic-test-only',reviewedAt:'2026-01-01T00:00:00Z'},configuration:f.configuration});
  const row=(doc,decision='retained',score=.5)=>({documentId:doc.documentId,documentVersion:doc.documentVersion,generation:'1',chunkId:doc.evidenceId,score,decision});
  const stage=(name,rows)=>({stage:name,status:rows.length?'completed':'empty',scoreKind:({dense:'cosine',lexical:'bm25',fusion:'rrf','parent-dedup':'retrieval',rerank:'provider-relevance',context:'context-selection'})[name],totalCount:rows.length,retainedCount:rows.filter(r=>['retained','context-truncated'].includes(r.decision)).length,omittedCount:0,candidates:rows.map((r,i)=>({...r,position:i+1}))});
  f.payload.retrievalDetails.diagnostics={candidateStages:[stage('dense',[row(other),row(f.doc)]),stage('lexical',[]),stage('fusion',[row(other),row(f.doc)]),stage('parent-dedup',[row(other),row(f.doc)]),stage('rerank',[row(f.doc),row(other,'threshold',.1)]),stage('context',[row(f.doc,'retained',null)])]};
  f.payload.laneExecutions=[{status:'completed',reranking:{beforeEvidenceIds:[other.evidenceId,f.doc.evidenceId],afterEvidenceIds:[f.doc.evidenceId]}}];
  return {...f,other};
}

async function trustedFixtureResponse(f){
  if(!f.configuration.rerank.enabled)return Response.json(f.payload);
  const {createRerankDeployment,withVerifiedRerankExecution}=await import('../../documents/publication-rerank-identity.ts');
  const {resolvePublicationReranker,rerankPublicationEvidence}=await import('../../documents/publication-rerank.ts');
  const identity={profile:'publication-rerank-identity/v1',provider:'cohere',model:'fixture-reranker',
    revision:f.configuration.rerank.revision,deploymentDigest:f.configuration.rerank.deploymentDigest};
  const deployment=createRerankDeployment(identity,{observe:async()=>({...identity}),rerank:async request=>({
    identity:{...identity},invocationId:request.invocationId,requestDigest:request.requestDigest,
    ranking:request.documents.map((_,index)=>({index,score:index===0?.1:.9})),
  })});
  const before=f.payload.laneExecutions[0]?.reranking?.beforeEvidenceIds;
  const candidates=before?.length===0?[]:[f.other,f.doc].map(doc=>({...doc,id:doc.evidenceId,laneId:'document-search',retrievalScore:.5,metadata:{}}));
  return withVerifiedRerankExecution(deployment,{query:f.input.evalCase.query,tenantId:f.doc.tenantId,corpusId:f.doc.corpusId,
    knowledgeConfig:f.configuration.retrieval.knowledgeConfig,viewDigest:f.configuration.index.revision},async()=>{
    const provider=resolvePublicationReranker({enabled:true,provider:'cohere',model:'fixture-reranker'},
      {RERANK_PROVIDER:'cohere',RERANK_MODEL:'fixture-reranker'});
    await rerankPublicationEvidence(candidates,f.input.evalCase.query,3,provider,{minimumScore:.5});
    return Response.json(f.payload);
  });
}

test('enabled rerank cannot be proved by model revisions or receipts copied into JSON',async()=>{
  const f=await stagedFixture();
  f.payload.rerankExecutionReceipt={status:'completed',actualInvocation:true,identity:{provider:f.configuration.rerank.provider,
    model:f.configuration.rerank.model,revision:f.configuration.rerank.revision}};
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,
    invokeAsk:async()=>Response.json(f.payload)});
  await assert.rejects(target.run(f.input),/trusted rerank/);
});

test('copied Responses and different query or deployment cannot reuse a trusted execution',async()=>{
  for(const mode of ['copy','query','revision','deploymentDigest']){
    const f=await stagedFixture();const original=await trustedFixtureResponse(f);
    const response=mode==='copy'?original.clone():original;
    if(mode==='query')f.input.evalCase.query+=' another question';
    if(mode==='revision'||mode==='deploymentDigest'){
      f.configuration.rerank[mode]='sha256:'+'9'.repeat(64);
      f.experiment=createExperimentContract(f.dataset,{review:{reviewer:'synthetic-test-only',reviewedAt:'2026-01-01T00:00:00Z'},configuration:f.configuration});
    }
    const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,
      invokeAsk:async()=>response});
    await assert.rejects(target.run(f.input),/trusted rerank/);
  }
});

test('a historical same-query Response cannot become this live run execution',async()=>{
  const f=await stagedFixture();const historical=await trustedFixtureResponse(f);let invokeCalls=0;
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,
    invokeAsk:async()=>{invokeCalls++;return historical;}});
  await assert.rejects(target.run(f.input),/trusted rerank/);
  assert.equal(invokeCalls,1);
});

test('a trusted empty invocation cannot certify nonempty served evidence',async()=>{
  const f=await stagedFixture();delete f.payload.retrievalDetails.diagnostics;
  f.payload.laneExecutions[0].reranking={beforeEvidenceIds:[],afterEvidenceIds:[]};
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,
    invokeAsk:async()=>await trustedFixtureResponse(f)});
  await assert.rejects(target.run(f.input),/trusted rerank/);
});
test('actual publication stages replace final-result inference and preserve pre-rerank candidates',async()=>{
  const f=await stagedFixture();const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,invokeAsk:async()=>await trustedFixtureResponse(f)});
  const result=await target.run(f.input);
  assert.deepEqual(result.retrievalStages,{candidates:[f.other.evidenceId,f.doc.evidenceId],reranked:[f.doc.evidenceId],context:[f.doc.evidenceId]});
});
test('omitted candidate rows remain null metrics even when final searchResults are present',async()=>{
  const f=await stagedFixture();const fusion=f.payload.retrievalDetails.diagnostics.candidateStages[0];
  fusion.totalCount=3;fusion.omittedCount=1;
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,invokeAsk:async()=>await trustedFixtureResponse(f)});
  const result=await target.run(f.input);assert.equal(result.retrievalStages.candidates,undefined);
  const {evaluateRetrievalStages}=await import('./retrieval-stage-metrics.ts');
  assert.equal(evaluateRetrievalStages([],result.retrievalStages,3).candidates,null);
});
test('invalid stage identity is redacted, invalidates observation and prevents subsequent dispatch',async()=>{
  const f=await stagedFixture();f.payload.retrievalDetails.diagnostics.candidateStages[0].candidates[0].documentVersion='PRIVATE_STAGE_INPUT';let calls=0;
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,invokeAsk:async()=>{calls++;return await trustedFixtureResponse(f);}});
  await assert.rejects(target.run(f.input),e=>/stage observation/.test(e.message)&&!e.message.includes('PRIVATE_STAGE_INPUT'));
  await assert.rejects(target.run(f.input),/halted/);assert.equal(calls,1);
});

test('legacy multiple lanes cannot turn one lane proof into a global reranked list',async()=>{
  const f=await stagedFixture();delete f.payload.retrievalDetails.diagnostics;
  f.payload.laneExecutions.push({status:'completed'});
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,invokeAsk:async()=>await trustedFixtureResponse(f)});
  assert.equal((await target.run(f.input)).retrievalStages.reranked,undefined);
});
test('legacy empty-input proof does not claim that a reranker was called',async()=>{
  const f=await stagedFixture();delete f.payload.retrievalDetails.diagnostics;
  f.payload.laneExecutions[0].reranking={beforeEvidenceIds:[],afterEvidenceIds:[]};
  f.payload.evidence=[];f.payload.retrievalDetails.searchResults=[];
  f.payload.retrievalDetails.contextPacking.includedEvidenceIds=[];
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,invokeAsk:async()=>await trustedFixtureResponse(f)});
  assert.equal((await target.run(f.input)).retrievalStages.reranked,undefined);
});
test('every rerank lane is validated even when multiple proofs prevent a global metric',async()=>{
  for(const disabled of [false,true]){
    const f=await stagedFixture();delete f.payload.retrievalDetails.diagnostics;
    f.payload.laneExecutions.push({status:'completed',reranking:{beforeEvidenceIds:['OUTSIDE_CORPUS'],afterEvidenceIds:['OUTSIDE_CORPUS']}});
    if(disabled){f.configuration.rerank={enabled:false,provider:'none',model:'none',revision:'none',topN:3};f.experiment=createExperimentContract(f.dataset,{review:{reviewer:'synthetic-test-only',reviewedAt:'2026-01-01T00:00:00Z'},configuration:f.configuration});}
    const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,invokeAsk:async()=>await trustedFixtureResponse(f)});
    await assert.rejects(target.run(f.input));
  }
});
test('fails before dispatch on configuration drift and stops later dispatches',async()=>{
  const f=await fixture();let calls=0; const changed=structuredClone(f.configuration);changed.model.revision='changed';
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>changed,invokeAsk:async()=>{calls++;return Response.json(f.payload);}});
  await assert.rejects(target.run(f.input),/configuration/i);await assert.rejects(target.run(f.input),/halted/i);assert.equal(calls,0);
});
test('rejects corpus, model and publication drift without returning a successful measurement',async()=>{
  for(const change of [p=>{p.publicationViewDigest='changed';},p=>{p.models.llm='other';},p=>{p.evidence[0].content='altered';},p=>{p.retrievalDetails.searchResults[0].document.id='unknown';}]){
    const f=await fixture();change(f.payload);
    const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,invokeAsk:async()=>Response.json(f.payload)});
    await assert.rejects(target.run(f.input));
  }
});
test('response failure never leaks response body and snapshot changes after dispatch invalidate result',async()=>{
  const f=await fixture();let n=0;
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>n++ ? {...f.configuration,promptSha256:'c'.repeat(64)}:f.configuration,invokeAsk:async()=>Response.json(f.payload)});
  await assert.rejects(target.run(f.input),/configuration/i);
  const failed=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,invokeAsk:async()=>new Response('SECRET',{status:500})});
  await assert.rejects(failed.run(f.input), e=>/500/.test(e.message)&&!e.message.includes('SECRET'));
});
test('legitimate context prefix is retained as served text without exposing omitted evidence',async()=>{
  const f=await fixture();const prefix=f.payload.evidence[0].content.slice(0,10);
  f.payload.evidence[0].content=prefix;f.payload.evidence[0].metadata={contextTruncated:true};
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,invokeAsk:async()=>Response.json(f.payload)});
  const result=await target.run(f.input);assert.equal(result.evidence[0].content,prefix);
  assert.deepEqual(result.evidence[0].servedSpan,{startOffset:0,endOffset:10});
});
test('post-execution version checks do not inflate request latency',async()=>{
  const f=await fixture();let time=0,reads=0;
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,now:()=>time,
    observeRuntime:async()=>{if(reads++)time+=1000;return f.configuration;},invokeAsk:async()=>{time+=20;return Response.json(f.payload);}});
  const result=await target.run(f.input);assert.equal(result.usage.totalLatencyMs,20);
});
test('uses request-local observed provider tokens and calls while keeping evaluation overhead separate',async()=>{
  const f=await fixture();delete f.payload.retrievalDetails.searchTime;delete f.payload.retrievalDetails.llmTime;
  const target=createLiveAskEvalTarget({dataset:f.dataset,experiment:f.experiment,observeRuntime:async()=>f.configuration,
    invokeAsk:async()=>{
      await new Promise(resolve=>setTimeout(resolve,20)); // Simulated independent preflight.
      return captureAskProviderUsage(async()=>{
        await observeProviderInvocation('generation',async()=>({usage_metadata:{input_tokens:12,output_tokens:4}}));
        return Response.json(f.payload);
      });
    }});
  const result=await target.run(f.input);
  assert.equal(result.usage.tokenMeasurement,'provider');assert.equal(result.usage.inputTokens,12);
  assert.equal(result.usage.generationCalls,1);assert.equal(result.observation.calls,'provider');
  assert.equal(result.usageObservation.calls.embedding,0);
});
