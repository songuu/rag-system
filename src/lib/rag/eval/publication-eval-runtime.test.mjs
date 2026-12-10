import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
const recordSampleContext = new AsyncLocalStorage();
const recordSamples = [];
globalThis.__t10d2bPublicationRecordPort = {
  createRun: () => Object.freeze({ runId: randomUUID() }),
  withSample: (input, work) => { recordSamples.push(input); return recordSampleContext.run(input, work); },
};
registerHooks({ resolve(s,c,next) {
  if (s === '../../documents/retrieval-record-eval-context') return {
    shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`
      export const createEvalRetrievalRecordRun = () => globalThis.__t10d2bPublicationRecordPort.createRun();
      export const withAuthorizedEvalRetrievalRecordSample = (input, work) => globalThis.__t10d2bPublicationRecordPort.withSample(input, work);
    `),
  };
  try { return next(s,c); } catch(e) {
  if(e.code==='ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s+'.ts',c); throw e;
} } });
const { createPublicationEvalRuntime } = await import('./publication-eval-runtime.ts');
const { resolveKnowledgeConfig } = await import('../../knowledge/config-resolver.ts');
const {observeProviderInvocation,readAskProviderUsage}=await import('../core/provider-usage-observer.ts');
const hash = value => createHash('sha256').update(value).digest('hex');
function fixture() {
  const embeddingDigest = 'b'.repeat(64), llmDigest = 'a'.repeat(64);
  const embeddingName = 'rag-publication-' + embeddingDigest + ':latest';
  const version = '0.15.1';
  const embeddingRevision = 'sha256:' + hash(JSON.stringify({ schema:'ollama-publication/v1',
    digest:embeddingDigest,runtimeVersion:version,numCtx:8192,truncate:false }));
  const env = { RAG_UNIFIED_PUBLICATION_MODE:'active',MODEL_PROVIDER:'ollama',EMBEDDING_PROVIDER:'ollama',
    RAG_ACCESS_MODE:'single-tenant-token',RAG_DEFAULT_TENANT_ID:'t',RAG_DEFAULT_CORPUS_ID:'c',
    RAG_SINGLE_TENANT_TOKEN:'PRIVATE_TEST_TOKEN',RAG_SEMANTIC_ROUTER:'off',OLLAMA_BASE_URL:'http://127.0.0.1:11434',
    OLLAMA_NUM_CTX:'16384' };
  const view = { tenantId:'t',corpusId:'c',allowedTrustLevels:['trusted','reviewed','external'],
    digest:'sha256:'+'c'.repeat(64),documents:[{documentId:'doc',collection:'col',collectionId:'col-id',
      indexName:'idx',indexUuid:'idx-id',embedding:{model:embeddingName,revision:embeddingRevision,dimension:1024,indexSchema:'milvus-publication/v1'}}] };
  const files = { 'src/app/api/ask/route.ts':'export const route = 1;',
    'src/lib/rag/retrieval/ask-route-contract.ts':'prompt content',
    'src/lib/rag/eval/metrics.ts':'ignored eval source','src/lib/rag/core/kernel.test.mjs':'ignored test',
    'package.json':'{}','pnpm-lock.yaml':'lockfileVersion: 9' };
  let calls=0, reads=0, postCalls=0, configReads=0, knowledgeState={version:'0',draft:null,active:null};
  const tags = {models:[{name:'model:latest',digest:llmDigest},{name:embeddingName,digest:embeddingDigest}]};
  const ports = { env:()=>env, listSourceFiles:async()=>Object.keys(files),
    resolveConfiguration:async(scope,environment)=>{configReads++;return resolveKnowledgeConfig(scope,{env:environment,store:{getState:async()=>knowledgeState}});},
    readSourceFile:async name=>Buffer.from(files[name]),
    readView:async scope=>{reads++;assert.equal(scope.enforceIsolation,true);return structuredClone(view);},
    fetch:async (url,options)=>{calls++; assert.equal(options.method,'GET');assert.equal(options.redirect,'error');
      assert.ok(options.signal instanceof AbortSignal);assert.equal(options.headers,undefined);
      if(String(url).endsWith('/api/tags'))return Response.json(tags);
      assert.ok(String(url).endsWith('/api/version'));return Response.json({version});},
    post:async request=>{postCalls++;assert.equal(request.headers.get('authorization'),'Bearer PRIVATE_TEST_TOKEN');
      assert.equal(request.constructor.name,'NextRequest'); assert.ok(request.signal instanceof AbortSignal);
      const body=await request.json();assert.equal(body.executionMode,'sync');assert.equal(body.storageBackend,'milvus');
      assert.equal(body.question,'What is policy?');assert.equal(body.corpusId,'c');
      assert.equal(body.securityContext,undefined);assert.equal(body.scope,undefined);
      return Response.json({success:true});},
  };
  const options = {projectRoot:process.cwd(),model:'model',topK:3};
  const input = {question:'What is policy?',scope:{tenantId:'t',corpusId:'c',allowedTrustLevels:['trusted','reviewed','external']},
    topK:3,similarityThreshold:0,llmModel:'model',embeddingModel:embeddingName};
  return {options,ports,env,view,files,tags,input,setKnowledgeState(value){knowledgeState=value;},get configReads(){return configReads;},get calls(){return calls;},get reads(){return reads;},get postCalls(){return postCalls;}};
}

test('only authorized actual POST dispatch receives the server sample binding and frozen scalar configuration', async () => {
  const f = fixture(), state = await activeConfiguration(f);
  f.setKnowledgeState(state);
  const authorization = { actorId:'11111111-1111-4111-8111-111111111111', tenantId:'t', corpusId:'c', role:'viewer',
    accessMode:'oidc', requestId:'server-request', apiCredentialId:'22222222-2222-4222-8222-222222222222' };
  f.ports.authenticate = async () => ({ ...authorization, enforceIsolation:true });
  const before = recordSamples.length;
  const originalPost = f.ports.post;
  const bindings = [];
  f.ports.post = async request => {
    const binding = recordSampleContext.getStore();
    assert.ok(binding, 'an actual authorized sample must have an internal server binding');
    assert.deepEqual(binding.authorization, authorization);
    assert.deepEqual(binding.knowledgeConfig, { source:'active', revision:state.active.revision,
      configDigest:state.active.configDigest, indexFingerprint:state.active.indexFingerprint });
    assert.match(binding.fallbackRun.runId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(Object.keys(binding).sort(), ['authorization','fallbackRun','knowledgeConfig']);
    assert.equal(request.headers.has('x-rag-eval-run-id'), false);
    assert.equal((await request.clone().json()).evalRunId, undefined);
    bindings.push(binding);
    return originalPost(request);
  };
  const runtime = createPublicationEvalRuntime(f.options, f.ports);
  await runtime.observeRuntime(); assert.equal(recordSamples.length, before);
  await runtime.invokeAsk(f.input); await runtime.invokeAsk(f.input);
  assert.equal(recordSamples.length, before + 2); assert.equal(f.postCalls, 2);
  assert.equal(bindings[0].fallbackRun, bindings[1].fallbackRun);
  assert.equal(recordSampleContext.getStore(), undefined);
});

test('scope/authentication/configuration rejection and cancelled probes register no actual record sample', async () => {
  const before = recordSamples.length;
  const scope = fixture();
  await assert.rejects(createPublicationEvalRuntime(scope.options, scope.ports).invokeAsk({ ...scope.input,
    scope:{ ...scope.input.scope, corpusId:'other' } }), /scope-mismatch/);
  const auth = fixture(); auth.ports.authenticate = async () => { throw new Error('PRIVATE_AUTH'); };
  await assert.rejects(createPublicationEvalRuntime(auth.options, auth.ports).invokeAsk(auth.input), /authentication-failed/);
  const config = fixture(); config.ports.resolveConfiguration = async () => { throw new Error('PRIVATE_CONFIG'); };
  await assert.rejects(createPublicationEvalRuntime(config.options, config.ports).invokeAsk(config.input), /ask-failed/);
  const cancelled = fixture(), controller = new AbortController(); controller.abort();
  await assert.rejects(createPublicationEvalRuntime({ ...cancelled.options, signal:controller.signal }, cancelled.ports).invokeAsk(cancelled.input));
  assert.equal(recordSamples.length, before);
  for (const f of [scope, auth, config, cancelled]) assert.equal(f.postCalls, 0);
});

test('a failed or late dispatched POST is a single sample and is never retried by eval observation', async () => {
  const before = recordSamples.length, failed = fixture();
  let failedCalls = 0;
  failed.ports.post = async () => { failedCalls++; assert.ok(recordSampleContext.getStore()); throw new Error('PRIVATE_POST'); };
  await assert.rejects(createPublicationEvalRuntime(failed.options, failed.ports).invokeAsk(failed.input), /ask-failed/);
  assert.equal(failedCalls, 1); assert.equal(recordSamples.length, before + 1);
  const late = fixture(), controller = new AbortController(); let lateCalls = 0, release;
  const blocked = new Promise(resolve => { release = resolve; });
  late.ports.post = async () => { lateCalls++; controller.abort(); await blocked; return Response.json({ success:true }); };
  await assert.rejects(createPublicationEvalRuntime({ ...late.options, signal:controller.signal }, late.ports).invokeAsk(late.input), /cancelled/);
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(lateCalls, 1); assert.equal(recordSamples.length, before + 2);
});

async function activeConfiguration(f,revision='1') {
  const schema=await import('../../knowledge/config-schema.ts'),config=schema.createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision='sha256:'+'f'.repeat(64);
  config.embedding={provider:'ollama',...f.view.documents[0].embedding};
  config.answer.model=f.options.model;config.retrieval.topK=f.options.topK;
  config.answer.contextTokenBudget=512;config.answer.maxOutputTokens=256;
  config.retrieval.policy.denseCandidateK=7;config.retrieval.policy.lexicalCandidateK=9;
  const parsed=schema.parseKnowledgeBaseConfig(config);
  const active={revision,config:parsed,configDigest:schema.knowledgeConfigDigest(parsed),indexFingerprint:schema.knowledgeIndexFingerprint(parsed),actorId:'actor',source:'manual',createdAt:'2026-11-10T00:00:00.000Z'};
  return {version:revision,draft:active,active};
}

async function trustedRerankFixture({empty=false,threshold}={}) {
  const f=fixture(),state=await activeConfiguration(f);
  const schema=await import('../../knowledge/config-schema.ts');
  const core=await import('../../documents/publication-rerank-identity.ts');
  const {resolvePublicationReranker,rerankPublicationEvidence}=await import('../../documents/publication-rerank.ts');
  state.active.config.retrieval.rerank={enabled:true,provider:'cohere',model:'admitted-model'};
  if(threshold!==undefined)state.active.config.retrieval.policy.threshold={stage:'rerank',value:threshold};
  state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);f.setKnowledgeState(state);
  f.env.RERANK_PROVIDER='cohere';f.env.RERANK_MODEL='admitted-model';
  let identity={profile:'publication-rerank-identity/v1',provider:'cohere',model:'admitted-model',
    revision:'sha256:'+'1'.repeat(64),deploymentDigest:'sha256:'+'2'.repeat(64)};
  let calls=0,responseMutation=value=>value,skip=false;
  const port={observe:async()=>({...identity}),rerank:async request=>{
    calls++;return responseMutation({identity:{...identity},invocationId:request.invocationId,requestDigest:request.requestDigest,
      ranking:request.documents.map((_,index)=>({index,score:.9}))});
  }};
  let deployment=core.createRerankDeployment(identity,port);
  f.ports.resolveRerankDeployment=async()=>deployment;
  const originalPost=f.ports.post;
  const configIdentity={source:'active',revision:state.active.revision,configDigest:state.active.configDigest,indexFingerprint:state.active.indexFingerprint};
  f.ports.post=async request=>{
    const body=await request.clone().json();await originalPost(request);
    const evidence=empty?[]:[{id:'chunk-a',tenantId:'t',corpusId:'c',documentId:'doc',documentVersion:'v1',
      trustLevel:'reviewed',source:'doc.txt',content:'Verified source sentence.',laneId:'document-search',retrievalScore:.8,metadata:{}}];
    let result={evidence,diagnostics:{status:'completed',provider:'cohere',model:'admitted-model',revision:identity.revision}};
    if(!skip)result=await rerankPublicationEvidence(evidence,body.question,f.options.topK,
      resolvePublicationReranker(state.active.config.retrieval.rerank,f.env),threshold===undefined?{}:{minimumScore:threshold});
    return Response.json({success:true,question:body.question,answer:'Verified source sentence. [1]',
      knowledgeConfig:configIdentity,publicationViewDigest:f.view.digest,models:{llm:'model',embedding:f.input.embeddingModel},
      evidence:result.evidence,retrievalDetails:{diagnostics:{rerank:result.diagnostics}}});
  };
  return {...f,f,core,state,get identity(){return {...identity};},get actualCalls(){return calls;},
    mutateResponse(fn){responseMutation=fn;},skipActualCall(){skip=true;},replaceDeployment(next){identity={...next};deployment=core.createRerankDeployment(identity,port);}};
}

test('trusted local rerank observation enters the actual publication path and binds the same Response',async()=>{
  const f=await trustedRerankFixture(),runtime=createPublicationEvalRuntime(f.options,f.ports);
  const observed=await runtime.observeRuntime();
  assert.deepEqual(observed.rerank,{enabled:true,provider:'cohere',model:'admitted-model',revision:f.identity.revision,
    deploymentDigest:f.identity.deploymentDigest,topN:3});
  const response=await runtime.invokeAsk(f.input),receipt=f.core.readVerifiedRerankExecution(response);
  assert.equal(response.status,200);assert.equal(f.actualCalls,1);assert.equal(f.f.postCalls,1);
  assert.equal(receipt.actualInvocation,true);assert.equal(receipt.status,'completed');
  assert.deepEqual(receipt.identity,f.identity);assert.equal(receipt.candidateCount,1);
  assert.equal(f.core.readVerifiedRerankExecution(response.clone()),undefined);
  assert.equal((await response.json()).evidence[0].rerankScore,.9);
});

test('frozen rerank revision and deployment changes reject before POST',async()=>{
  for(const field of ['revision','deploymentDigest']){
    const f=await trustedRerankFixture(),runtime=createPublicationEvalRuntime(f.options,f.ports);
    await runtime.observeRuntime();f.replaceDeployment({...f.identity,[field]:'sha256:'+'3'.repeat(64)});
    await assert.rejects(runtime.invokeAsk(f.input),/request-binding-mismatch/);
    assert.equal(f.f.postCalls,0);assert.equal(f.actualCalls,0);
  }
});

test('mutating a returned observation cannot rewrite the frozen rerank comparison',async()=>{
  const f=await trustedRerankFixture(),runtime=createPublicationEvalRuntime(f.options,f.ports);
  const observed=await runtime.observeRuntime(),next={...f.identity,revision:'sha256:'+'7'.repeat(64)};
  observed.rerank.revision=next.revision;f.replaceDeployment(next);
  await assert.rejects(runtime.invokeAsk(f.input),/request-binding-mismatch/);
  assert.equal(f.f.postCalls,0);assert.equal(f.actualCalls,0);
});

test('actual rerank identity, request nonce, digest and complete ranking are required',async()=>{
  for(const mutate of [r=>({...r,identity:{...r.identity,revision:'sha256:'+'4'.repeat(64)}}),
    r=>({...r,identity:undefined}),r=>({...r,invocationId:'replayed'}),r=>({...r,requestDigest:'sha256:'+'4'.repeat(64)}),
    r=>({...r,ranking:[]})]){
    const f=await trustedRerankFixture();f.mutateResponse(mutate);
    await assert.rejects(createPublicationEvalRuntime(f.options,f.ports).invokeAsk(f.input),/rerank-identity-unavailable/);
    assert.equal(f.actualCalls,1);assert.equal(f.f.postCalls,1);
  }
});

test('JSON diagnostics cannot replace a trusted rerank execution receipt',async()=>{
  const f=await trustedRerankFixture();f.skipActualCall();
  await assert.rejects(createPublicationEvalRuntime(f.options,f.ports).invokeAsk(f.input),/rerank-identity-unavailable/);
  assert.equal(f.actualCalls,0);assert.equal(f.f.postCalls,1);
});

test('empty retrieval and completed threshold rejection keep different actual-call proofs',async()=>{
  for(const empty of [true,false]){
    const f=await trustedRerankFixture({empty,threshold:2});
    const response=await createPublicationEvalRuntime(f.options,f.ports).invokeAsk(f.input);
    const receipt=f.core.readVerifiedRerankExecution(response);
    assert.equal(receipt.status,empty?'empty':'completed');assert.equal(receipt.actualInvocation,!empty);
    assert.equal(receipt.candidateCount,empty?0:1);assert.equal(f.actualCalls,empty?0:1);
    assert.deepEqual((await response.json()).evidence,[]);
  }
});

test('trusted rerank HTTP fixture observes deployment and binds the actual nonce without cloud calls or retries',async()=>{
  const f=await trustedRerankFixture();let observations=0,calls=0,corrupt=false;
  const server=createServer(async(request,response)=>{
    response.setHeader('content-type','application/json');
    if(request.method==='GET'&&request.url==='/identity'){observations++;response.end(JSON.stringify(f.identity));return;}
    if(request.method==='POST'&&request.url==='/rerank'){
      calls++;let raw='';for await(const chunk of request)raw+=chunk;const body=JSON.parse(raw);
      assert.equal(body.query,f.input.question);assert.equal(body.documents[0].content,'Verified source sentence.');
      assert.equal(body.topN,1);assert.match(body.requestDigest,/^sha256:[a-f0-9]{64}$/);
      response.end(JSON.stringify({identity:f.identity,invocationId:corrupt?'old-request':body.invocationId,
        requestDigest:body.requestDigest,ranking:[{index:0,score:.95}]}));return;
    }
    response.statusCode=404;response.end('{}');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const base='http://127.0.0.1:'+server.address().port;
    const deployment=f.core.createRerankDeployment(f.identity,{
      observe:async signal=>(await fetch(base+'/identity',{signal,redirect:'error'})).json(),
      rerank:async({signal,...body})=>(await fetch(base+'/rerank',{method:'POST',signal,redirect:'error',
        headers:{'content-type':'application/json'},body:JSON.stringify(body)})).json(),
    });
    f.ports.resolveRerankDeployment=async()=>deployment;
    const runtime=createPublicationEvalRuntime(f.options,f.ports);
    assert.equal((await runtime.observeRuntime()).rerank.revision,f.identity.revision);
    const response=await runtime.invokeAsk(f.input);
    assert.equal(f.core.readVerifiedRerankExecution(response).actualInvocation,true);
    assert.equal((await response.json()).evidence[0].rerankScore,.95);
    assert.equal(observations,4);assert.equal(calls,1);assert.equal(f.actualCalls,0);
    corrupt=true;
    await assert.rejects(runtime.invokeAsk(f.input),/rerank-identity-unavailable/);
    assert.equal(calls,2,'one failed actual call is never automatically replayed');
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

function sharedFixture(){
  const f=fixture();f.env.RAG_CORPUS_QUERY_MODE='private-canary';
  const security={actorId:'e3c045bc-d4af-4bd7-9b43-f8d774ce847e',tenantId:'t',corpusId:'c',role:'owner',accessMode:'oidc',enforceIsolation:true,requestId:'eval'};
  f.ports.authenticate=async()=>security;
  const identity={tenantId:'t',corpusId:'c',allowedTrustLevels:[...f.view.allowedTrustLevels],viewDigest:f.view.digest,
    rootDigest:'sha256:'+'d'.repeat(64),resourceVectorDigest:'sha256:'+'e'.repeat(64),recipeDigest:'sha256:'+'f'.repeat(64),
    embedding:{...f.view.documents[0].embedding}};
  let observations=0;
  f.ports.observeCorpus=async input=>{observations++;assert.equal(input.security,security);assert.equal(input.scope.enforceIsolation,true);
    assert.deepEqual(input.trust,f.view.allowedTrustLevels);input.signal.throwIfAborted();return structuredClone(identity);};
  f.ports.readView=async()=>{throw new Error('shared must not read old per-document view');};
  return {f,identity,security,get observations(){return observations;}};
}

test('shared evaluation binds root vector recipe and implementation without the old whole-corpus view',async()=>{
  const s=sharedFixture(),runtime=createPublicationEvalRuntime(s.f.options,s.f.ports);
  const first=await runtime.observeRuntime();
  assert.deepEqual(first.index.corpus,{profile:'corpus-query/v1',rootDigest:s.identity.rootDigest,
    resourceVectorDigest:s.identity.resourceVectorDigest,recipeDigest:s.identity.recipeDigest,productionAuthorized:false});
  assert.equal(first.index.revision,s.identity.viewDigest);
  assert.equal((await runtime.invokeAsk(s.f.input)).status,200);assert.equal(s.observations,2);assert.equal(s.f.postCalls,1);
  s.identity.resourceVectorDigest='sha256:'+'8'.repeat(64);
  await assert.rejects(runtime.invokeAsk(s.f.input),/request-binding-mismatch/);assert.equal(s.f.postCalls,1);
  const other=await createPublicationEvalRuntime(s.f.options,s.f.ports).observeRuntime();
  assert.notEqual(other.index.id,first.index.id);assert.equal(other.implementationSha256,first.implementationSha256);
});

test('shared eval refuses non-owner authority, identity scope or hashes, and unbound reranking before dispatch',async()=>{
  for(const mutate of [s=>{s.security.role='admin';},s=>{s.security.accessMode='single-tenant-token';},
    s=>{s.identity.tenantId='other';},s=>{s.identity.allowedTrustLevels=['quarantined'];},s=>{s.identity.recipeDigest='fake';}]){
    const s=sharedFixture();mutate(s);
    await assert.rejects(createPublicationEvalRuntime(s.f.options,s.f.ports).invokeAsk(s.f.input));assert.equal(s.f.postCalls,0);
  }
  const s=sharedFixture(),state=await activeConfiguration(s.f),schema=await import('../../knowledge/config-schema.ts');
  state.active.config.retrieval.rerank={enabled:true,provider:'cohere',model:'admitted-model'};
  state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);s.f.setKnowledgeState(state);
  await assert.rejects(createPublicationEvalRuntime(s.f.options,s.f.ports).observeRuntime(),/rerank-identity-unavailable/);
  assert.equal(s.observations,0);assert.equal(s.f.postCalls,0);
});

test('request metadata is frozen as a retrieval factor and shipped only as an additional Ask constraint',async()=>{
  const f=fixture(),metadataFilter=[{field:'page_number',operator:'in',value:[1,2]}];
  const original=structuredClone(metadataFilter);
  const runtime=createPublicationEvalRuntime({...f.options,metadataFilter},f.ports);
  metadataFilter[0].value.push(99);
  const observed=await runtime.observeRuntime();
  assert.deepEqual(observed.retrieval.metadataFilter,original);
  const post=f.ports.post;
  f.ports.post=async request=>{assert.deepEqual((await request.clone().json()).metadataFilter,original);return post(request);};
  assert.equal((await runtime.invokeAsk(f.input)).status,200);
  const other=await createPublicationEvalRuntime({...f.options,metadataFilter:[{field:'page_number',operator:'eq',value:3}]},f.ports).observeRuntime();
  assert.notDeepEqual(other.retrieval.metadataFilter,observed.retrieval.metadataFilter);
  assert.throws(()=>createPublicationEvalRuntime({...f.options,metadataFilter:[{field:'corpus_id',operator:'eq',value:'other'}]},f.ports));
});
test('custom schema filters freeze effective defaults but forward only the request delta to Ask',async()=>{
  const f=fixture(),state=await activeConfiguration(f),schema=await import('../../knowledge/config-schema.ts');
  state.active.config.metadata={fields:[{name:'department',type:'string',required:true},{name:'approved',type:'boolean',required:false}],
    filter:[{field:'department',operator:'eq',value:'engineering'}]};
  state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);state.active.indexFingerprint=schema.knowledgeIndexFingerprint(state.active.config);
  f.setKnowledgeState(state);
  const metadataFilter=[{field:'approved',operator:'eq',value:false}];
  const runtime=createPublicationEvalRuntime({...f.options,metadataFilter},f.ports);
  const factors=await runtime.observeRuntime();assert.deepEqual(factors.retrieval.metadataFilter,[...state.active.config.metadata.filter,...metadataFilter]);
  const post=f.ports.post;f.ports.post=async request=>{assert.deepEqual((await request.clone().json()).metadataFilter,metadataFilter);return post(request);};
  assert.equal((await runtime.invokeAsk(f.input)).status,200);
  const invalid=fixture();invalid.setKnowledgeState(state);
  await assert.rejects(createPublicationEvalRuntime({...invalid.options,metadataFilter:[{field:'unknown',operator:'eq',value:'x'}]},invalid.ports).observeRuntime());
  assert.equal(invalid.calls,0);assert.equal(invalid.postCalls,0);
});

test('active evaluation observes effective knowledge configuration and binds its exact revision to Ask',async()=>{
  const f=fixture();f.setKnowledgeState(await activeConfiguration(f));
  const runtime=createPublicationEvalRuntime(f.options,f.ports),observed=await runtime.observeRuntime();
  assert.equal(observed.retrieval.knowledgeConfig.revision,'1');
  assert.equal(observed.retrieval.publicationPolicy.denseCandidateK,7);
  assert.equal(observed.context.maxTokens,512);assert.equal(observed.model.parameters.maxOutputTokens,256);
  const post=f.ports.post;let header;
  f.ports.post=async request=>{header=request.headers.get('x-rag-knowledge-config-revision');return post(request);};
  assert.equal((await runtime.invokeAsk(f.input)).status,200);assert.equal(header,'1');
  assert.equal(f.configReads,2,'each operation reads one snapshot, not one per phase');
  assert.equal(JSON.stringify(observed).includes('PRIVATE_TEST_TOKEN'),false);
});

test('enabled cloud rerank without immutable identity cannot be observed or dispatched as a non-rerank control',async()=>{
  const f=fixture(),state=await activeConfiguration(f),schema=await import('../../knowledge/config-schema.ts');
  state.active.config.retrieval.rerank={enabled:true,provider:'cohere',model:'admitted-model'};
  state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);f.setKnowledgeState(state);
  const runtime=createPublicationEvalRuntime(f.options,f.ports);
  await assert.rejects(runtime.observeRuntime(),/rerank-identity-unavailable/);
  await assert.rejects(runtime.invokeAsk(f.input),/rerank-identity-unavailable/);
  assert.equal(f.calls,0);assert.equal(f.postCalls,0);assert.equal(f.reads,0);
});

test('active evaluation rejects changed revisions, option overrides and mismatched indexes before dispatch',async()=>{
  const f=fixture();f.setKnowledgeState(await activeConfiguration(f));
  const runtime=createPublicationEvalRuntime(f.options,f.ports);await runtime.observeRuntime();
  f.setKnowledgeState(await activeConfiguration(f,'2'));
  await assert.rejects(runtime.invokeAsk(f.input),/request-binding-mismatch/);assert.equal(f.postCalls,0);
  const options=fixture();options.setKnowledgeState(await activeConfiguration(options));
  const overridden=createPublicationEvalRuntime({...options.options,topK:4},options.ports);
  await assert.rejects(overridden.observeRuntime(),/request-binding-mismatch/);assert.equal(options.calls,0);
  const index=fixture();const state=await activeConfiguration(index);state.active.config.embedding.dimension=768;
  const schema=await import('../../knowledge/config-schema.ts');state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);state.active.indexFingerprint=schema.knowledgeIndexFingerprint(state.active.config);
  index.setKnowledgeState(state);await assert.rejects(createPublicationEvalRuntime(index.options,index.ports).observeRuntime());assert.equal(index.calls,0);
});

test('construction has no IO and observation binds real source, snapshot and installed model identities',async()=>{
  const f=fixture();const runtime=createPublicationEvalRuntime(f.options,f.ports);
  assert.equal(f.calls,0);assert.equal(f.reads,0);
  const config=await runtime.observeRuntime();
  assert.equal(config.model.revision,'sha256:'+'a'.repeat(64));
  assert.equal(config.model.parameters.numCtx,16384);assert.equal(config.model.parameters.temperature,0.7);
  assert.equal(config.model.parameters.maxRetries,0);assert.equal(config.model.parameters.providerVersion,'0.15.1');
  assert.equal(config.embedding.revision,f.view.documents[0].embedding.revision);
  assert.equal(config.embedding.dimensions,1024);assert.equal(config.index.revision,f.view.digest);
  assert.equal(config.retrieval.similarityThreshold,0);assert.equal(config.context.maxTokens,4000);
  assert.equal(config.cache.mode,'disabled');assert.equal(config.rerank.enabled,false);
  assert.match(config.implementationSha256,/^[a-f0-9]{64}$/);assert.equal(config.promptSha256,hash('prompt content'));
  assert.equal(JSON.stringify(config).includes('PRIVATE_TEST_TOKEN'),false);
  assert.equal(f.calls,2);
});
test('retrieval policy drift is captured in its own experiment factor',async()=>{
  const f=fixture(),runtime=createPublicationEvalRuntime(f.options,f.ports);
  const baseline=await runtime.observeRuntime();
  f.env.RAG_PUBLICATION_RETRIEVAL_POLICY=JSON.stringify({fusion:{mode:'weighted',semanticWeight:.7,keywordWeight:.3}});
  const candidate=await runtime.observeRuntime();
  assert.equal(candidate.implementationSha256,baseline.implementationSha256);
  assert.equal(candidate.model.parameters.environmentSha256,baseline.model.parameters.environmentSha256);
  assert.equal(candidate.retrieval.publicationPolicy.fusion.mode,'weighted');
  assert.notDeepEqual(candidate.retrieval,baseline.retrieval);
});

test('each observation rereads source, credentials, publication view and model inventory',async()=>{
  const f=fixture(), runtime=createPublicationEvalRuntime(f.options,f.ports);
  const first=await runtime.observeRuntime();
  f.files['src/lib/rag/eval/metrics.ts']='eval change'; f.files['src/lib/rag/core/kernel.test.mjs']='test change';
  assert.equal((await runtime.observeRuntime()).implementationSha256,first.implementationSha256);
  f.files['src/lib/runtime-added.ts']='new runtime';
  assert.notEqual((await runtime.observeRuntime()).implementationSha256,first.implementationSha256);
  f.env.RAG_SINGLE_TENANT_TOKEN='SECOND_PRIVATE_TOKEN';
  assert.notEqual((await runtime.observeRuntime()).model.parameters.environmentSha256,first.model.parameters.environmentSha256);
  f.view.digest='sha256:'+'d'.repeat(64);
  assert.notEqual((await runtime.observeRuntime()).index.revision,first.index.revision);
  f.tags.models[0].digest='e'.repeat(64);
  assert.notEqual((await runtime.observeRuntime()).model.revision,first.model.revision);
});

test('legacy modes, cloud providers, remote endpoints and fictitious thresholds fail before IO',async()=>{
  for(const mutate of [f=>{f.env.RAG_UNIFIED_PUBLICATION_MODE='off';},f=>{f.env.MODEL_PROVIDER='openai';},
    f=>{f.env.EMBEDDING_PROVIDER='siliconflow';},f=>{f.env.OLLAMA_BASE_URL='https://provider.example';},
    f=>{f.env.OLLAMA_BASE_URL='http://user:secret@127.0.0.1:11434';},
    f=>{f.env.OLLAMA_BASE_URL='http://127.0.0.1:11434/private';},f=>{f.options.similarityThreshold=0.5;}]) {
    const f=fixture();mutate(f);
    await assert.rejects(async()=>createPublicationEvalRuntime(f.options,f.ports).observeRuntime());
    assert.equal(f.calls,0);assert.equal(f.reads,0);
  }
});

test('unknown, mixed, missing or changed published embedding identities never pass observation',async()=>{
  for(const mutate of [f=>{f.view.documents=[];},f=>{f.view.documents.push({...structuredClone(f.view.documents[0]),documentId:'other',embedding:{...f.view.documents[0].embedding,dimension:768}});},
    f=>{f.view.documents[0].embedding.model='arbitrary-tag';},f=>{f.view.documents[0].embedding.revision='unknown';},
    f=>{f.tags.models[1].digest='f'.repeat(64);},f=>{f.tags.models.pop();},
    f=>{f.tags.models.push(structuredClone(f.tags.models[0]));},f=>{f.view.tenantId='foreign';}]) {
    const f=fixture();mutate(f);
    await assert.rejects(createPublicationEvalRuntime(f.options,f.ports).observeRuntime());assert.equal(f.postCalls,0);
  }
});

test('real authentication precedes snapshot reads and secret-bearing failures are redacted',async()=>{
  const f=fixture();f.env.RAG_EVAL_TOKEN='WRONG_PRIVATE_TOKEN';
  await assert.rejects(createPublicationEvalRuntime(f.options,f.ports).observeRuntime(),e=>
    e.message.startsWith('[publication-eval runtime]')&&!e.message.includes('PRIVATE'));
  assert.equal(f.reads,0);assert.equal(f.calls,0);
  const other=fixture();other.ports.fetch=async()=>{throw Error('PRIVATE_CONNECTION_WITH_TOKEN');};
  await assert.rejects(createPublicationEvalRuntime(other.options,other.ports).observeRuntime(),e=>!e.message.includes('PRIVATE_CONNECTION'));
});

test('invoke enters actual NextRequest POST path with authenticated headers and fixed config only',async()=>{
  const f=fixture(),runtime=createPublicationEvalRuntime(f.options,f.ports);
  assert.equal((await runtime.invokeAsk(f.input)).ok,true);assert.equal(f.postCalls,1);
  for(const mutate of [i=>{i.scope.tenantId='other';},i=>{i.scope.allowedTrustLevels=['reviewed'];},
    i=>{i.embeddingModel='other';},i=>{i.topK=9;},i=>{i.similarityThreshold=0.5;},i=>{i.llmModel='other';}]) {
    const input=structuredClone(f.input);mutate(input);await assert.rejects(runtime.invokeAsk(input));
  }
  assert.equal(f.postCalls,1);
});

test('semantic routing model digest is independently pinned when the actual entry may use it',async()=>{
  const f=fixture();delete f.env.RAG_SEMANTIC_ROUTER;f.env.FAST_LLM_MODEL='router';
  await assert.rejects(createPublicationEvalRuntime(f.options,f.ports).observeRuntime());
  f.tags.models.push({name:'router:latest',digest:'e'.repeat(64)});
  const config=await createPublicationEvalRuntime(f.options,f.ports).observeRuntime();
  assert.deepEqual(config.model.parameters.routingModel,{name:'router',revision:'sha256:'+'e'.repeat(64)});
});

test('optional evaluation judge identity is pinned without invoking its model',async()=>{
  const f=fixture();f.options.judgeModel='judge';
  await assert.rejects(createPublicationEvalRuntime(f.options,f.ports).observeRuntime());
  f.tags.models.push({name:'judge:latest',digest:'f'.repeat(64)});
  const runtime=createPublicationEvalRuntime(f.options,f.ports);
  const first=await runtime.observeRuntime();
  assert.deepEqual(first.model.parameters.evalJudge,{name:'judge',revision:'sha256:'+'f'.repeat(64)});
  f.tags.models.at(-1).digest='e'.repeat(64);
  const second=await runtime.observeRuntime();
  assert.notEqual(second.model.parameters.evalJudge.revision,first.model.parameters.evalJudge.revision);
  assert.equal(f.postCalls,0);
});

test('runtime associates actual provider observations only with the real Ask response',async()=>{
  const f=fixture(), expected=Response.json({success:true,answer:'ok'});
  f.ports.post=async()=>{
    await observeProviderInvocation('generation',async()=>({usage_metadata:{input_tokens:11,output_tokens:2}}));
    await observeProviderInvocation('embedding',async()=>Response.json({embeddings:[[1]]}));
    return expected;
  };
  const runtime=createPublicationEvalRuntime(f.options,f.ports);
  const response=await runtime.invokeAsk(f.input);
  assert.equal(response,expected);
  const usage=readAskProviderUsage(response);
  assert.deepEqual(usage.calls,{generation:1,embedding:1,rerank:0});
  assert.deepEqual(usage.tokens,{measurement:'provider',inputTokens:11,outputTokens:2});
  assert.equal(f.calls,2);
  assert.deepEqual(await response.json(),{success:true,answer:'ok'});
});

test('cancelled and noncooperative operations stop within deadline and cannot dispatch Ask',async()=>{
  const f=fixture();const abort=new AbortController();abort.abort('PRIVATE_ABORT_REASON');
  await assert.rejects(createPublicationEvalRuntime({...f.options,signal:abort.signal},f.ports).observeRuntime(),e=>!e.message.includes('PRIVATE'));
  assert.equal(f.reads,0);
  const stuck=fixture();stuck.ports.readView=async()=>new Promise(()=>{});stuck.ports.timeoutMs=10;
  await assert.rejects(createPublicationEvalRuntime(stuck.options,stuck.ports).invokeAsk(stuck.input),/deadline|timed out/);
  assert.equal(stuck.postCalls,0);
});
