import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test, { afterEach } from 'node:test';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const asModule = source => ({ shortCircuit:true, url:'data:text/javascript,'+encodeURIComponent(source) });
globalThis.publicationSearchCalls=[];
globalThis.publicationKnowledgeReads=0;
globalThis.publicationIssuedView=Object.freeze({digest:'issued-view',tenantId:'tenant-a',corpusId:'corpus-a',documents:[]});
globalThis.publicationSearchResult={viewDigest:'issued-view',ranking:[{documentId:'doc-a',generation:'2',chunkId:'chunk-a',score:0.9,denseRank:1}],documents:[{documentId:'doc-a',generation:'2',sources:[{chunkId:'chunk-a',source:'a.pdf'}],originalName:'a.pdf',dense:[{id:'chunk-a',document_id:'doc-a',document_version:'version-a',content:'content',trust_level:'external',chunk_index:0,score:0.9}],lexical:[]}],productionAuthorized:false};
const mocks={
  '@elastic/elasticsearch': `export class Client { constructor(config){globalThis.publicationSearchCalls.push(['es',config]);} async close(){globalThis.publicationSearchCalls.push(['es-close']);if(globalThis.publicationEsCloseFailure)throw globalThis.publicationEsCloseFailure;} security={authenticate:async()=>{globalThis.publicationSearchCalls.push(['es-auth']);if(globalThis.publicationAuthFailure)throw globalThis.publicationAuthFailure;return {username:'pub_reader'};},getUserPrivileges:async()=>{globalThis.publicationSearchCalls.push(['es-privileges']);if(globalThis.publicationPrivilegesWait)await globalThis.publicationPrivilegesWait;return {cluster:globalThis.publicationElevatedPrivileges?['all']:[],global:[],applications:[],run_as:[],indices:[{names:['codex-generation-seal-*','rag-publication-*'],privileges:['read','view_index_metadata']} ]};}}; }`,
  '@zilliz/milvus2-sdk-node': `export class MilvusClient {constructor(config){globalThis.publicationSearchCalls.push(['milvus',config]);if(globalThis.publicationMilvusConstructionFailure)throw globalThis.publicationMilvusConstructionFailure;this.connectPromise=Promise.resolve();}async hasCollection(){globalThis.publicationSearchCalls.push(['milvus-probe']);return {status:{error_code:'Success'}};}async closeConnection(){globalThis.publicationSearchCalls.push(['milvus-close']);}}`,
};
registerHooks({resolve(specifier,context,next){
  if(mocks[specifier])return asModule(mocks[specifier]);
  if(specifier==='./corpus-query-runtime')return asModule(`export function isCorpusQueryCanaryEnabled(env=process.env){return env.RAG_CORPUS_QUERY_MODE==='private-canary';}export async function searchCorpusDocuments(input,env){globalThis.publicationSearchCalls.push(['corpus',input,env]);if(input.security?.accessMode!=='oidc'||input.security?.role!=='owner'||input.security.tenantId!==input.scope.tenantId||input.security.corpusId!==input.scope.corpusId)throw Object.assign(new Error('Forbidden corpus canary'),{code:'CORPUS_QUERY_FORBIDDEN',status:403});return {corpus:globalThis.publicationCorpusAuthority,result:{evidence:[],diagnostics:{viewDigest:'shared-view',status:'published-view',mode:'unified',knowledgeConfig:{},denseCandidateCount:0,lexicalCandidateCount:0}}};}`);
  if(specifier==='./postgres-config-store'&&context.parentURL?.includes('/knowledge/'))return asModule(`export class PostgresKnowledgeConfigStore {async getState(){globalThis.publicationKnowledgeReads++;if(globalThis.publicationKnowledgeFailure)throw new Error('private configuration failure');return globalThis.publicationKnowledgeState??{version:'0',draft:null,active:null};}}`);
  if(specifier==='../postgres/client')return asModule(`export function getPostgresClient(){return {query:async()=>({rows:[]})};}`);
  if(specifier==='./publication-reader-capability')return asModule(`export async function assertPublicationReaderPostgresCapability(){globalThis.publicationSearchCalls.push(['pg-capability']);if(globalThis.publicationCapabilityWait)await globalThis.publicationCapabilityWait;}`);
  if(specifier==='./publication-view'&&context.parentURL?.endsWith('/publication-search-runtime.ts'))return asModule(`export async function readPublicationChunk(view,documentId,chunkIndex,scope){globalThis.publicationSearchCalls.push(['read-chunk',documentId,chunkIndex]);if(globalThis.publicationChunkWait)await globalThis.publicationChunkWait;if(view!==globalThis.publicationIssuedView||view.tenantId!==scope.tenantId||view.corpusId!==scope.corpusId)throw new Error('Unissued publication view');const chunk=globalThis.publicationHydratedChunks?.[documentId+':'+chunkIndex];if(!chunk)throw new Error('Unavailable publication chunk');return chunk;}export async function assertPublicationViewCurrent(view){globalThis.publicationSearchCalls.push(['hydrate-freshness']);if(view!==globalThis.publicationIssuedView||globalThis.publicationHydrationStale)throw new Error('Publication view changed');}`);
  if(specifier==='./publication-embedding')return asModule(`export async function resolvePublicationEmbedding(input){globalThis.publicationSearchCalls.push(['embedding',input]);return {config:{model:input.model,revision:input.revision,dimension:input.dimension,indexSchema:'milvus-publication/v1'},embedQuery:async(_text,_signal,onInvocation)=>{if(!globalThis.publicationQueryCacheHit)onInvocation?.();return [1,0];}};}`);
  if(specifier==='./publication-retrieval')return asModule(`export async function retrievePublicationCorpus(input,onIssuedView){globalThis.publicationSearchCalls.push(['retrieve',input]);if(!globalThis.publicationSuppressIssuedView)onIssuedView?.(globalThis.publicationIssuedView);if(globalThis.publicationRetrievalWait)await globalThis.publicationRetrievalWait;await input.embedding(globalThis.publicationPublishedEmbedding??{model:'alias',revision:'sha256:revision',dimension:2,indexSchema:'milvus-publication/v1'},'query');return globalThis.publicationSearchResult;}`);
  if(specifier.startsWith('.')){const url=new URL(specifier,context.parentURL);if(!existsSync(url)&&existsSync(new URL(url.href+'.ts')))return next(url.href+'.ts',context);}
  return next(specifier,context);
}});
const {searchPublishedDocuments,searchPublishedDocumentsForAnswer,resolvePublicationReaderConfig,closePublicationReaderClients,retryFailedPublicationReaderClosures}=await import('./publication-search-runtime.ts');
afterEach(async()=>{delete globalThis.publicationElevatedPrivileges;delete globalThis.publicationKnowledgeState;delete globalThis.publicationKnowledgeFailure;delete globalThis.publicationPublishedEmbedding;delete globalThis.publicationHydratedChunks;delete globalThis.publicationHydrationStale;globalThis.publicationIssuedView=Object.freeze({digest:'issued-view',tenantId:'tenant-a',corpusId:'corpus-a',documents:[]});await closePublicationReaderClients?.();});
const config={ELASTICSEARCH_URL:'https://127.0.0.1:9200',ELASTICSEARCH_USERNAME:'pub_reader',ELASTICSEARCH_PASSWORD:'secret',ELASTICSEARCH_CA_FINGERPRINT:'a'.repeat(64),MILVUS_LOCAL_ADDRESS:'127.0.0.1:19530',MILVUS_TOKEN:'pub_reader:secret'};
const request={scope:{tenantId:'tenant-a',corpusId:'corpus-a',allowedTrustLevels:['external'],enforceIsolation:true},query:'query',strategy:'semantic',topK:100};

test('search observation publishes only scalar stages and actual embedding invocation',async()=>{
  const prior=globalThis.publicationSearchResult,observations=[];
  globalThis.publicationSearchResult={...prior,candidateStages:[{stage:'dense',status:'completed',scoreKind:'cosine',totalCount:1,retainedCount:0,omittedCount:0,candidates:[{documentId:'PRIVATE-DOCUMENT',chunkId:'PRIVATE-CHUNK'}]}]};
  try{
    await searchPublishedDocuments({...request,onObservation:value=>observations.push(value)},config);
    assert.deepEqual(observations.filter(value=>value.kind==='embedding'),[{kind:'embedding',executed:false},{kind:'embedding',executed:true}]);
    assert.deepEqual(observations.find(value=>value.kind==='stage'&&value.name==='dense'),{kind:'stage',name:'dense',state:'completed',elapsedMs:null,inputCount:1,outputCount:0});
    assert.doesNotMatch(JSON.stringify(observations),/PRIVATE|documentId|chunkId|query|content|candidates|secret/);
    await searchPublishedDocuments({...request,onObservation(){throw new Error('optional observation failed');}},config);
  }finally{globalThis.publicationSearchResult=prior;}
});

test('a query vector cache hit never reports an actual embedding provider invocation',async()=>{
  const observations=[];globalThis.publicationQueryCacheHit=true;
  try{
    await searchPublishedDocuments({...request,onObservation:value=>observations.push(value)},config);
    assert.deepEqual(observations.filter(value=>value.kind==='embedding'),[{kind:'embedding',executed:false}]);
  }finally{delete globalThis.publicationQueryCacheHit;}
});

test('search cancellation reports its first cause and no late completion observation',async()=>{
  let release;globalThis.publicationRetrievalWait=new Promise(resolve=>{release=resolve;});
  const observations=[],controller=new AbortController();
  try{
    const pending=searchPublishedDocuments({...request,signal:controller.signal,onObservation:value=>observations.push(value)},config);
    await new Promise(resolve=>setImmediate(resolve));controller.abort();
    await assert.rejects(pending,error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
    const sealed=structuredClone(observations);release();await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(observations,sealed);
    assert.deepEqual(observations.filter(value=>value.kind==='interruption'),[{kind:'interruption',reason:'cancelled'}]);
  }finally{release();delete globalThis.publicationRetrievalWait;}
});

test('the existing search deadline emits a scalar timeout while preserving unavailable status',async()=>{
  const originalTimeout=AbortSignal.timeout,deadline=new AbortController(),controller=new AbortController(),observations=[];
  let release;globalThis.publicationCapabilityWait=new Promise(resolve=>{release=resolve;});
  AbortSignal.timeout=()=>deadline.signal;
  try{
    const pending=searchPublishedDocuments({...request,signal:controller.signal,onObservation:value=>observations.push(value)},config);
    await new Promise(resolve=>setImmediate(resolve));deadline.abort();controller.abort();
    await assert.rejects(pending,error=>error.status===503&&error.code==='PUBLICATION_READ_UNAVAILABLE');
    assert.deepEqual(observations.filter(value=>value.kind==='interruption'),[{kind:'interruption',reason:'timed-out'}]);
    assert.deepEqual(observations.filter(value=>value.kind==='embedding'),[{kind:'embedding',executed:false}]);
  }finally{AbortSignal.timeout=originalTimeout;release();delete globalThis.publicationCapabilityWait;await new Promise(resolve=>setImmediate(resolve));}
});

test('private corpus canary uses the shared adapter and preserves its distinct answer authority',async()=>{
  globalThis.publicationSearchCalls=[];
  const corpus=Object.freeze({viewDigest:'shared-view'});globalThis.publicationCorpusAuthority=corpus;
  const security={actorId:'owner',tenantId:'tenant-a',corpusId:'corpus-a',accessMode:'oidc',role:'owner',enforceIsolation:true};
  const env={RAG_CORPUS_QUERY_MODE:'private-canary'};
  try{
    const answer=await searchPublishedDocumentsForAnswer({...request,security},env);
    assert.equal(answer.corpus,corpus);assert.equal('view' in answer,false);
    assert.equal(answer.result.diagnostics.viewDigest,'shared-view');
    const search=await searchPublishedDocuments({...request,security},env);
    assert.equal(search.diagnostics.viewDigest,'shared-view');
    assert.deepEqual(globalThis.publicationSearchCalls.map(call=>call[0]),['corpus','corpus']);
    assert.equal(globalThis.publicationSearchCalls[0][1].security,security);
    for(const changed of [undefined,{...security,role:'admin'},{...security,accessMode:'single-tenant-token'},{...security,corpusId:'other'}]){
      await assert.rejects(searchPublishedDocuments({...request,security:changed},env),error=>error.status===403);
    }
    assert.equal(globalThis.publicationSearchCalls.some(call=>call[0]==='retrieve'),false);
  }finally{delete globalThis.publicationCorpusAuthority;}
});

async function activeKnowledgeState() {
  const schema=await import('../knowledge/config-schema.ts');const config=schema.createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision='sha256:'+'a'.repeat(64);
  config.embedding={provider:'ollama',model:'rag-publication-'+'b'.repeat(64)+':latest',revision:'sha256:'+'c'.repeat(64),dimension:2,indexSchema:'milvus-publication/v1'};
  config.retrieval.topK=2;config.retrieval.strategy='hybrid';config.retrieval.policy.denseCandidateK=4;config.retrieval.policy.lexicalCandidateK=6;
  const parsed=schema.parseKnowledgeBaseConfig(config);
  const active={revision:'1',config:parsed,configDigest:schema.knowledgeConfigDigest(parsed),indexFingerprint:schema.knowledgeIndexFingerprint(parsed),actorId:'actor',source:'manual',createdAt:'2026-11-10T00:00:00.000Z'};
  return {version:'1',draft:active,active};
}

test('active rerank uses an admitted provider, expanded pool, separate scores and final view checks',async()=>{
  const schema=await import('../knowledge/config-schema.ts');const state=await activeKnowledgeState();
  state.active.config.retrieval.rerank={enabled:true,provider:'cohere',model:'admitted-model'};
  state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);
  globalThis.publicationKnowledgeState=state;
  const selected=state.active.config.embedding;
  globalThis.publicationPublishedEmbedding={model:selected.model,revision:selected.revision,dimension:selected.dimension,indexSchema:selected.indexSchema};
  globalThis.publicationIssuedView={digest:'issued-view',tenantId:'tenant-a',corpusId:'corpus-a',documents:[{embedding:globalThis.publicationPublishedEmbedding}]};
  const before=globalThis.publicationSearchResult,fetchBefore=globalThis.fetch;
  const candidates=Array.from({length:3},(_,i)=>({id:'chunk-'+i,document_id:'doc-a',document_version:'version-a',content:'body '+i,trust_level:'external',chunk_index:i,score:.9-i/10}));
  const {rankConfiguredPublicationCandidateStages}=await import('./publication-retrieval-policy.ts');
  const candidateStages=rankConfiguredPublicationCandidateStages([{documentId:'doc-a',generation:'2',dense:candidates,lexical:[]}],2,'hybrid',undefined,state.active.config.retrieval.policy,6).candidateStages;
  globalThis.publicationSearchResult={...before,candidateStages,ranking:candidates.map((r,i)=>({documentId:'doc-a',generation:'2',chunkId:r.id,score:r.score,denseRank:i+1})),documents:[{...before.documents[0],dense:candidates,lexical:[]}]};
  globalThis.publicationSearchCalls=[];let calls=0;
  globalThis.fetch=async(url,init)=>{
    calls++;assert.equal(url,'https://api.cohere.com/v2/rerank');
    const body=JSON.parse(init.body);assert.equal(body.model,'admitted-model');assert.equal(body.top_n,3);
    assert.deepEqual(body.documents,['body 0','body 1','body 2']);assert.ok(init.signal);
    return Response.json({results:[{index:2,relevance_score:.98},{index:0,relevance_score:.7},{index:1,relevance_score:.2}]});
  };
  const env={...config,RERANK_PROVIDER:'cohere',RERANK_MODEL:'admitted-model',COHERE_API_KEY:'fixture-key'};
  try {
    const result=await searchPublishedDocuments(request,env);
    assert.equal(calls,1);assert.deepEqual(result.evidence.map(e=>e.id),['chunk-2','chunk-0']);
    assert.equal(result.evidence[0].rerankScore,.98);assert.equal(result.evidence[0].retrievalScore,.7);
    assert.deepEqual(result.diagnostics.rerank,{status:'completed',provider:'cohere',model:'admitted-model',candidateCount:3,returnedCount:2,scoreKind:'provider-relevance',beforeEvidenceIds:['chunk-0','chunk-1','chunk-2'],afterEvidenceIds:['chunk-2','chunk-0']});
    assert.equal(globalThis.publicationSearchCalls.find(c=>c[0]==='retrieve')[1].rankingLimit,6);
    assert.equal(globalThis.publicationSearchCalls.filter(c=>c[0]==='hydrate-freshness').length,2);
    state.active.config.retrieval.policy.threshold={stage:'rerank',value:.8};
    state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);
    const gated=await searchPublishedDocumentsForAnswer(request,env);
    assert.deepEqual(gated.result.evidence.map(e=>e.id),['chunk-2']);
    assert.deepEqual(gated.result.diagnostics.rerank.threshold,{stage:'rerank',value:.8,rejectedCount:2});
    assert.deepEqual(gated.result.diagnostics.candidateStages.map(s=>s.stage),['dense','lexical','fusion','parent-dedup','rerank']);
    assert.equal(gated.result.diagnostics.candidateStages.at(-1).retainedCount,1);
    assert.equal(JSON.stringify(gated.result.diagnostics.candidateStages).includes('body '),false);
    state.active.config.retrieval.policy.threshold={stage:'rerank',value:1};
    state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);
    const empty=await searchPublishedDocuments(request,env);
    assert.deepEqual(empty.evidence,[]);assert.equal(empty.diagnostics.rerank.status,'completed');
    assert.equal(calls,3);
    globalThis.publicationSearchCalls=[];
    await assert.rejects(searchPublishedDocuments(request,{...env,RERANK_MODEL:'different'}),e=>e.status===503);
    assert.equal(globalThis.publicationSearchCalls.length,0);assert.equal(calls,3);
    globalThis.fetch=async()=>{globalThis.publicationHydrationStale=true;return Response.json({results:candidates.map((_,index)=>({index,relevance_score:index}))});};
    await assert.rejects(searchPublishedDocumentsForAnswer(request,env),e=>e.status===503&&e.phase==='rerank');
  } finally {globalThis.fetch=fetchBefore;globalThis.publicationSearchResult=before;}
});

test('rerank threshold cannot enable a model through legacy or request policy',async()=>{
  globalThis.publicationSearchCalls=[];
  const retrievalPolicy={denseCandidateK:100,lexicalCandidateK:100,lexicalProfile:'cjk',fusion:{mode:'rrf',rankConstant:60},threshold:{stage:'rerank',value:.5}};
  await assert.rejects(searchPublishedDocuments({...request,retrievalPolicy},config),e=>e.code==='INVALID_PUBLICATION_RETRIEVAL_POLICY'&&e.status===422);
  await assert.rejects(searchPublishedDocuments(request,{...config,RAG_PUBLICATION_RETRIEVAL_POLICY:JSON.stringify(retrievalPolicy)}),e=>e.status===422);
  assert.deepEqual(globalThis.publicationSearchCalls,[]);
});

test('active search uses the server snapshot and verifies its index before query embedding',async()=>{
  globalThis.publicationSearchCalls=[];globalThis.publicationKnowledgeReads=0;
  globalThis.publicationKnowledgeState=await activeKnowledgeState();
  const selected=globalThis.publicationKnowledgeState.active.config.embedding;
  const embedding={model:selected.model,revision:selected.revision,dimension:selected.dimension,indexSchema:selected.indexSchema};
  globalThis.publicationPublishedEmbedding=embedding;
  globalThis.publicationIssuedView={digest:'issued-view',tenantId:'tenant-a',corpusId:'corpus-a',documents:[{embedding}]};
  const result=await searchPublishedDocuments(request,config);
  assert.equal(globalThis.publicationKnowledgeReads,1);
  const retrieved=globalThis.publicationSearchCalls.find(call=>call[0]==='retrieve')[1];
  assert.equal(retrieved.topK,2);assert.equal(retrieved.strategy,'hybrid');
  assert.equal(retrieved.retrievalPolicy.denseCandidateK,4);
  assert.equal(result.diagnostics.knowledgeConfig.revision,'1');
  assert.equal(globalThis.publicationSearchCalls.find(call=>call[0]==='embedding')[1].authorizeConfiguredSource,true);
  globalThis.publicationSearchCalls=[];
  globalThis.publicationIssuedView={...globalThis.publicationIssuedView,documents:[{embedding:{...embedding,dimension:768}}]};
  await assert.rejects(searchPublishedDocuments(request,config),error=>error.status===409);
  assert.equal(globalThis.publicationSearchCalls.some(call=>call[0]==='embedding'),false);
});

test('active policy overrides and failed configuration reads never reach backend construction',async()=>{
  globalThis.publicationSearchCalls=[];globalThis.publicationKnowledgeState=await activeKnowledgeState();
  await assert.rejects(searchPublishedDocuments({...request,retrievalPolicy:{denseCandidateK:100,lexicalCandidateK:100,lexicalProfile:'cjk',fusion:{mode:'rrf',rankConstant:60}}},config),error=>error.status===422);
  assert.equal(globalThis.publicationSearchCalls.length,0);
  delete globalThis.publicationKnowledgeState;globalThis.publicationKnowledgeFailure=true;
  await assert.rejects(searchPublishedDocuments(request,config),error=>error.status===503);
  assert.equal(globalThis.publicationSearchCalls.length,0);
});

test('default and request metadata filters intersect in the shared executor before retrieval',async()=>{
  globalThis.publicationSearchCalls=[];
  const state=await activeKnowledgeState(),schema=await import('../knowledge/config-schema.ts');
  state.active.config.metadata.filter=[{field:'filename',operator:'eq',value:'policies.pdf'}];
  state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);state.active.indexFingerprint=schema.knowledgeIndexFingerprint(state.active.config);
  globalThis.publicationKnowledgeState=state;
  const selected=state.active.config.embedding;
  globalThis.publicationPublishedEmbedding={model:selected.model,revision:selected.revision,dimension:selected.dimension,indexSchema:selected.indexSchema};
  globalThis.publicationIssuedView={digest:'issued-view',tenantId:'tenant-a',corpusId:'corpus-a',documents:[{embedding:globalThis.publicationPublishedEmbedding}]};
  const requested=[{field:'page_number',operator:'in',value:[1,2]}];
  const result=await searchPublishedDocuments({...request,metadataFilter:requested},config);
  const effective=globalThis.publicationSearchCalls.find(call=>call[0]==='retrieve')[1].metadataFilter;
  assert.deepEqual(effective,[...state.active.config.metadata.filter,...requested]);
  assert.equal(result.diagnostics.metadataFilterCount,2);assert.match(result.diagnostics.metadataFilterDigest,/^sha256:[a-f0-9]{64}$/);
  globalThis.publicationSearchCalls=[];
  await searchPublishedDocuments({...request,metadataFilter:[]},config);
  assert.deepEqual(globalThis.publicationSearchCalls.find(call=>call[0]==='retrieve')[1].metadataFilter,state.active.config.metadata.filter);
  globalThis.publicationSearchCalls=[];
  await assert.rejects(searchPublishedDocuments({...request,metadataFilter:[{field:'tenant_id',operator:'eq',value:'other'}]},config),error=>error.status===422);
  assert.equal(globalThis.publicationSearchCalls.length,0);
});
test('custom metadata fields bind defaults and reject undeclared or mistyped filters before provider construction',async()=>{
  const state=await activeKnowledgeState(),schema=await import('../knowledge/config-schema.ts');
  state.active.config.metadata={fields:[{name:'department',type:'string',required:true}],filter:[{field:'department',operator:'eq',value:'engineering'}]};
  state.active.configDigest=schema.knowledgeConfigDigest(state.active.config);state.active.indexFingerprint=schema.knowledgeIndexFingerprint(state.active.config);
  globalThis.publicationKnowledgeState=state;globalThis.publicationSearchCalls=[];
  const selected=state.active.config.embedding;
  globalThis.publicationPublishedEmbedding={model:selected.model,revision:selected.revision,dimension:selected.dimension,indexSchema:selected.indexSchema};
  globalThis.publicationIssuedView={digest:'issued-view',tenantId:'tenant-a',corpusId:'corpus-a',documents:[{embedding:globalThis.publicationPublishedEmbedding}]};
  await searchPublishedDocuments({...request,metadataFilter:[]},config);
  const effective=globalThis.publicationSearchCalls.find(call=>call[0]==='retrieve')[1];
  assert.deepEqual(effective.metadataFields,state.active.config.metadata.fields);assert.deepEqual(effective.metadataFilter,state.active.config.metadata.filter);
  for(const filter of [{field:'unknown',operator:'eq',value:'x'},{field:'department',operator:'eq',value:1}]){
    globalThis.publicationSearchCalls=[];
    await assert.rejects(searchPublishedDocuments({...request,metadataFilter:[filter]},config),e=>e.status===422);
    assert.equal(globalThis.publicationSearchCalls.length,0);
  }
});

test('tightened active model policy keeps its 403 before search backend construction',async()=>{
  globalThis.publicationSearchCalls=[];globalThis.publicationKnowledgeState=await activeKnowledgeState();
  await assert.rejects(searchPublishedDocuments(request,{...config,RAG_ALLOWED_LLM_MODELS:'approved-other'}),
    error=>error.status===403&&error.code==='MODEL_NOT_ALLOWED');
  assert.equal(globalThis.publicationSearchCalls.length,0);
});
test('search and answer use the same frozen server policy and fingerprint',async()=>{
  const candidate={...config,RAG_PUBLICATION_RETRIEVAL_POLICY:JSON.stringify({denseCandidateK:100,lexicalCandidateK:100,fusion:{mode:'weighted',semanticWeight:.7,keywordWeight:.3}})};
  globalThis.publicationSearchCalls=[];
  const search=await searchPublishedDocuments(request,candidate);
  const answer=await searchPublishedDocumentsForAnswer(request,candidate);
  assert.deepEqual(search.diagnostics.retrievalPolicy,answer.result.diagnostics.retrievalPolicy);
  assert.equal(search.diagnostics.policyDigest,answer.result.diagnostics.policyDigest);
  assert.equal(globalThis.publicationSearchCalls.filter(c=>c[0]==='retrieve').every(c=>c[1].retrievalPolicy.fusion.mode==='weighted'),true);
});

test('unified search privately constructs readers and returns only issued-view ranked evidence',async()=>{
  globalThis.publicationSearchCalls=[];
  const result=await searchPublishedDocuments(request,config);
  assert.equal(result.evidence[0].documentId,'doc-a');
  assert.equal(result.evidence[0].documentVersion,'version-a');
  assert.equal(result.evidence[0].retrievalScore,0.9);
  assert.equal(Object.hasOwn(result.evidence[0].metadata,'retrievalStages'),false);
  assert.equal(result.diagnostics.viewDigest,'issued-view');
  const calls=globalThis.publicationSearchCalls;
  assert.equal(calls.find(c=>c[0]==='milvus')[1].maxRetries,0);
  assert.equal(calls.find(c=>c[0]==='es')[1].maxRetries,0);
  assert.equal(calls.filter(c=>c[0]==='embedding').length,1);
  assert.deepEqual(calls.find(c=>c[0]==='embedding')[1].scope,request.scope);
  assert.equal(calls.filter(c=>c[0]==='es-close').length,0);
  assert.equal(calls.filter(c=>c[0]==='milvus-close').length,0);
});

test('search and answer collapse repeated parent evidence after presentation in existing rank order',async()=>{
  const prior=globalThis.publicationSearchResult;
  const metadata={chunkProfile:'parent-child',parentId:'parent-'+'a'.repeat(64),startOffset:0,endOffset:20};
  const document={documentId:'doc-a',generation:'2',originalName:'a.pdf',sources:[],dense:[],lexical:
    ['child-high','child-low'].map(chunkId=>({document:{chunk_id:chunkId,content:'同一个父块正文',
      document_version:'version-a',trust_level:'external',source:'a.pdf',metadata}}))};
  globalThis.publicationSearchResult={...prior,documents:[document],ranking:[
    {documentId:'doc-a',generation:'2',chunkId:'child-high',score:.9,lexicalRank:1},
    {documentId:'doc-a',generation:'2',chunkId:'child-low',score:.8,lexicalRank:2}]};
  try{
    const search=await searchPublishedDocuments(request,config);
    const answer=await searchPublishedDocumentsForAnswer(request,config);
    assert.deepEqual(search.evidence.map(item=>item.id),['child-high']);
    assert.deepEqual(answer.result.evidence,search.evidence);
    assert.equal(search.evidence[0].metadata.parentId,metadata.parentId);
    assert.equal(search.diagnostics.lexicalCandidateCount,2);
  }finally{globalThis.publicationSearchResult=prior;}
});

function denseParentFixture(){
  const ids=['child-high','child-low','ordinary'];
  const metadata={chunkProfile:'parent-child',parentId:'parent-'+'a'.repeat(64),startOffset:0,endOffset:20};
  const rows=ids.map((id,chunk_index)=>({id,chunk_index,document_id:'doc-a',document_version:'version-a',
    content:chunk_index<2?'同一个父块正文':'另一段普通正文',trust_level:'external',score:.9-chunk_index/10}));
  globalThis.publicationHydratedChunks=Object.fromEntries(rows.map(row=>['doc-a:'+row.chunk_index,{content:row.content,metadata}]));
  globalThis.publicationIssuedView={digest:'issued-view',tenantId:'tenant-a',corpusId:'corpus-a',documents:[
    {documentId:'doc-a',generation:'2',contentVersion:'version-a',sourceChunks:rows.map(row=>({id:row.id,chunkIndex:row.chunk_index}))}]};
  return {viewDigest:'issued-view',productionAuthorized:false,documents:[
    {documentId:'doc-a',generation:'2',originalName:'a.pdf',sources:[],dense:rows,lexical:[]}],
    ranking:rows.map((row,index)=>({documentId:'doc-a',generation:'2',chunkId:row.id,score:row.score,denseRank:index+1}))};
}

test('dense duplicate bodies hydrate only missing ranked metadata from the exact issued view',async()=>{
  const prior=globalThis.publicationSearchResult;globalThis.publicationSearchCalls=[];
  globalThis.publicationSearchResult=denseParentFixture();
  try{
    const result=await searchPublishedDocuments(request,config);
    assert.deepEqual(result.evidence.map(item=>item.id),['child-high','ordinary']);
    assert.deepEqual(globalThis.publicationSearchCalls.filter(call=>call[0]==='read-chunk'),[
      ['read-chunk','doc-a',0],['read-chunk','doc-a',1]]);
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='hydrate-freshness').length,1);
    assert.equal(result.diagnostics.denseCandidateCount,3);
  }finally{globalThis.publicationSearchResult=prior;}
});

test('mixed dense and lexical siblings hydrate only the missing metadata; ordinary repeated bodies survive',async()=>{
  const prior=globalThis.publicationSearchResult;
  try{
    globalThis.publicationSearchResult=denseParentFixture();globalThis.publicationSearchCalls=[];
    const document=globalThis.publicationSearchResult.documents[0],first=document.dense[0];
    document.lexical=[{document:{chunk_id:first.id,content:first.content,document_version:first.document_version,
      trust_level:first.trust_level,metadata:globalThis.publicationHydratedChunks['doc-a:0'].metadata}}];
    const mixed=await searchPublishedDocuments(request,config);
    assert.deepEqual(mixed.evidence.map(item=>item.id),['child-high','ordinary']);
    assert.deepEqual(globalThis.publicationSearchCalls.filter(call=>call[0]==='read-chunk'),[['read-chunk','doc-a',1]]);
    globalThis.publicationSearchResult=denseParentFixture();
    for(const chunk of Object.values(globalThis.publicationHydratedChunks))chunk.metadata={chunkProfile:'structure-aware'};
    const ordinary=await searchPublishedDocuments(request,config);
    assert.deepEqual(ordinary.evidence.map(item=>item.id),['child-high','child-low','ordinary']);
  }finally{globalThis.publicationSearchResult=prior;}
});

test('dense metadata hydration refuses more than fifty reads before IO',async()=>{
  const prior=globalThis.publicationSearchResult;
  try{
    globalThis.publicationSearchResult=denseParentFixture();globalThis.publicationSearchCalls=[];
    const result=globalThis.publicationSearchResult,template=result.documents[0].dense[0];
    result.documents[0].dense=Array.from({length:51},(_,chunk_index)=>({...template,id:'child-'+chunk_index,chunk_index}));
    result.ranking=result.documents[0].dense.map((row,index)=>({documentId:'doc-a',generation:'2',chunkId:row.id,score:.9,denseRank:index+1}));
    await assert.rejects(searchPublishedDocuments(request,config),error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
    assert.equal(globalThis.publicationSearchCalls.some(call=>call[0]==='read-chunk'),false);
  }finally{globalThis.publicationSearchResult=prior;}
});

test('dense hydration rejects mismatched view identity, content or final freshness',async()=>{
  const prior=globalThis.publicationSearchResult;
  try{
    globalThis.publicationSearchResult=denseParentFixture();globalThis.publicationSearchCalls=[];
    globalThis.publicationIssuedView.documents[0].sourceChunks[0].id='other-chunk';
    await assert.rejects(searchPublishedDocuments(request,config),error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
    assert.equal(globalThis.publicationSearchCalls.some(call=>call[0]==='read-chunk'),false);
    globalThis.publicationSearchResult=denseParentFixture();
    globalThis.publicationHydratedChunks['doc-a:0'].content='changed';
    await assert.rejects(searchPublishedDocuments(request,config),error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
    globalThis.publicationSearchResult=denseParentFixture();globalThis.publicationHydrationStale=true;
    await assert.rejects(searchPublishedDocuments(request,config),error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
  }finally{globalThis.publicationSearchResult=prior;}
});

test('cancelling dense hydration starts no later publication chunk reads',async()=>{
  const prior=globalThis.publicationSearchResult;globalThis.publicationSearchCalls=[];
  globalThis.publicationSearchResult=denseParentFixture();
  let release;globalThis.publicationChunkWait=new Promise(resolve=>{release=resolve;});
  const controller=new AbortController();
  const pending=searchPublishedDocuments({...request,signal:controller.signal},config);
  try{
    await new Promise(resolve=>setImmediate(resolve));controller.abort();
    await assert.rejects(pending,error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
    release();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='read-chunk').length,1);
  }finally{release();delete globalThis.publicationChunkWait;globalThis.publicationSearchResult=prior;}
});

test('sequential and concurrent searches reuse transports but repeat every authority check',async()=>{
  globalThis.publicationSearchCalls=[];
  await searchPublishedDocuments(request,config);
  await Promise.all([searchPublishedDocuments(request,config),searchPublishedDocuments(request,config)]);
  const count=name=>globalThis.publicationSearchCalls.filter(call=>call[0]===name).length;
  assert.equal(count('es'),1);assert.equal(count('milvus'),1);
  for(const name of ['pg-capability','es-auth','es-privileges','milvus-probe','retrieve'])assert.equal(count(name),3,name);
});

test('answer search returns the same issued view after one authority pass without changing public search JSON', async () => {
  globalThis.publicationSearchCalls=[];
  const answer=await searchPublishedDocumentsForAnswer({...request,view:{digest:'forged'}},config);
  assert.equal(answer.view,globalThis.publicationIssuedView);
  assert.equal(answer.view.digest,answer.result.diagnostics.viewDigest);
  assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='pg-capability').length,1);
  assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='retrieve').length,1);
  assert.equal('view' in answer.result,false);
  const publicResult=await searchPublishedDocuments(request,config);
  assert.deepEqual(Object.keys(publicResult).sort(),['diagnostics','evidence']);
});

test('answer search fails closed when no matching issued view is available', async () => {
  const original=globalThis.publicationIssuedView;
  try {
    globalThis.publicationSuppressIssuedView=true;
    await assert.rejects(searchPublishedDocumentsForAnswer(request,config),error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
    delete globalThis.publicationSuppressIssuedView;
    globalThis.publicationIssuedView={...original,digest:'changed'};
    await assert.rejects(searchPublishedDocumentsForAnswer(request,config),error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
  } finally { delete globalThis.publicationSuppressIssuedView;globalThis.publicationIssuedView=original; }
});

test('answer search never returns a captured view after cancellation', async () => {
  let release;globalThis.publicationRetrievalWait=new Promise(resolve=>{release=resolve;});
  const controller=new AbortController();
  const pending=searchPublishedDocumentsForAnswer({...request,signal:controller.signal},config);
  try {
    await new Promise(resolve=>setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending,error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
  } finally { release();delete globalThis.publicationRetrievalWait;await new Promise(resolve=>setImmediate(resolve)); }
});

test('credentials and TLS content rotation construct new readers instead of reusing old transports',async()=>{
  globalThis.publicationSearchCalls=[];
  const folder=await mkdtemp(join(tmpdir(),'publication-reader-ca-'));
  const caPath=join(folder,'ca.pem');
  try{
    await writeFile(caPath,'first certificate');
    const withCa={...config,ELASTICSEARCH_CA_CERT_PATH:caPath};
    await searchPublishedDocuments(request,withCa);
    await searchPublishedDocuments(request,{...withCa,ELASTICSEARCH_PASSWORD:'rotated'});
    await writeFile(caPath,'second certificate');
    await searchPublishedDocuments(request,withCa);
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='es').length,3);
    assert.deepEqual(globalThis.publicationSearchCalls.filter(call=>call[0]==='es').map(call=>call[1].tls.ca),
      ['first certificate','first certificate','second certificate']);
  }finally{await unlink(caPath).catch(error=>{if(error.code!=='ENOENT')throw error;});await rmdir(folder);}
});

test('a reused reader rejects changed privileges before retrieval and is retired',async()=>{
  globalThis.publicationSearchCalls=[];
  await searchPublishedDocuments(request,config);
  globalThis.publicationElevatedPrivileges=true;
  await assert.rejects(searchPublishedDocuments(request,config),error=>error.phase==='reader-capability');
  assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='retrieve').length,1);
  delete globalThis.publicationElevatedPrivileges;
  await searchPublishedDocuments(request,config);
  assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='es').length,2);
});

test('cancelling an in-flight search never closes a client leased by another request',async()=>{
  globalThis.publicationSearchCalls=[];
  let release;globalThis.publicationRetrievalWait=new Promise(resolve=>{release=resolve;});
  const controller=new AbortController();
  const cancelled=searchPublishedDocuments({...request,signal:controller.signal},config);
  const other=searchPublishedDocuments(request,config);
  try{
    await new Promise(resolve=>setImmediate(resolve));controller.abort();
    await assert.rejects(cancelled,error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='es-close').length,0);
    release();await other;await new Promise(resolve=>setImmediate(resolve));
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='es-close').length,1);
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='milvus-close').length,1);
  }finally{release();delete globalThis.publicationRetrievalWait;await other.catch(()=>{});}
});

test('reader configuration rejects privileged identities, insecure ES, remote Milvus and missing TLS validation',()=>{
  for(const bad of [{ELASTICSEARCH_USERNAME:'elastic'},{ELASTICSEARCH_URL:'http://127.0.0.1:9200'},{ELASTICSEARCH_CA_FINGERPRINT:''},{MILVUS_TOKEN:'root:secret'},{MILVUS_LOCAL_ADDRESS:'remote.example:19530'}]){
    assert.throws(()=>resolvePublicationReaderConfig({...config,...bad}),error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
  }
});

test('reader configuration permits allowlisted container/VPC hosts while preserving TLS and least-privilege constraints',()=>{
  const cloud = resolvePublicationReaderConfig({
    ...config,
    RAG_PUBLICATION_ALLOWED_HOSTS: 'elasticsearch,milvus.internal',
    ELASTICSEARCH_URL: 'https://elasticsearch:9200',
    MILVUS_LOCAL_ADDRESS: 'milvus.internal:19530',
  });
  assert.equal(cloud.node, 'https://elasticsearch:9200/');
  assert.equal(cloud.milvusAddress, 'milvus.internal:19530');

  for (const invalid of [
    { RAG_PUBLICATION_ALLOWED_HOSTS: '*.internal', ELASTICSEARCH_URL: 'https://es.internal:9200' },
    { RAG_PUBLICATION_ALLOWED_HOSTS: 'elasticsearch', MILVUS_LOCAL_ADDRESS: 'unlisted.internal:19530' },
    { RAG_PUBLICATION_ALLOWED_HOSTS: 'elasticsearch,milvus', ELASTICSEARCH_URL: 'http://elasticsearch:9200' },
    { RAG_PUBLICATION_ALLOWED_HOSTS: 'elasticsearch,milvus', ELASTICSEARCH_URL: 'https://elasticsearch:9200', ELASTICSEARCH_CA_FINGERPRINT: '' },
    { RAG_PUBLICATION_ALLOWED_HOSTS: 'elasticsearch,milvus', ELASTICSEARCH_URL: 'https://elasticsearch:9200', ELASTICSEARCH_USERNAME: 'elastic' },
    { RAG_PUBLICATION_ALLOWED_HOSTS: 'elasticsearch,milvus', MILVUS_LOCAL_ADDRESS: 'milvus:19530', MILVUS_TOKEN: 'root:secret' },
  ]) {
    assert.throws(() => resolvePublicationReaderConfig({ ...config, ...invalid }), error => error.code === 'PUBLICATION_READ_UNAVAILABLE');
  }
});

test('pre-cancelled search does no backend IO',async()=>{
  globalThis.publicationSearchCalls=[];
  const controller=new AbortController();controller.abort();
  await assert.rejects(searchPublishedDocuments({...request,signal:controller.signal},config));
  assert.deepEqual(globalThis.publicationSearchCalls,[]);
});

test('ranked result with no verified provider evidence fails closed',async()=>{
  const prior=globalThis.publicationSearchResult;
  globalThis.publicationSearchResult={...prior,ranking:[{documentId:'doc-a',generation:'2',chunkId:'missing',score:1}]};
  try{await assert.rejects(searchPublishedDocuments(request,config),/unavailable/i);}finally{globalThis.publicationSearchResult=prior;}
});

test('cancellation of a hanging authority check cannot start late backend queries',async()=>{
  let release;globalThis.publicationCapabilityWait=new Promise(resolve=>{release=resolve;});
  globalThis.publicationSearchCalls=[];const controller=new AbortController();
  const pending=searchPublishedDocuments({...request,signal:controller.signal},config);
  await new Promise(resolve=>setImmediate(resolve));controller.abort();
  await assert.rejects(pending,error=>error.code==='PUBLICATION_READ_UNAVAILABLE');
  release();await new Promise(resolve=>setImmediate(resolve));
  delete globalThis.publicationCapabilityWait;
  assert.deepEqual(globalThis.publicationSearchCalls.map(call=>call[0]),['pg-capability']);
});

test('failed authentication retains its client until a sibling privilege RPC settles',async()=>{
  globalThis.publicationSearchCalls=[];
  const failure=new Error('fixture auth failure');globalThis.publicationAuthFailure=failure;
  let release;globalThis.publicationPrivilegesWait=new Promise(resolve=>{release=resolve;});
  const pending=searchPublishedDocuments(request,config);
  let settled=false;void pending.then(()=>{settled=true;},()=>{settled=true;});
  try{
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(settled,false);
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='es-close').length,0);
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='retrieve').length,0);
    release();await assert.rejects(pending,error=>error.cause===failure);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='es-close').length,1);
  }finally{release();delete globalThis.publicationAuthFailure;delete globalThis.publicationPrivilegesWait;await pending.catch(()=>{});}
});

test('a partial construction remains tracked if its surviving ES transport fails to close',async()=>{
  globalThis.publicationSearchCalls=[];
  globalThis.publicationMilvusConstructionFailure=new Error('fixture constructor failure');
  globalThis.publicationEsCloseFailure=new Error('fixture close failure');
  try{
    await assert.rejects(searchPublishedDocuments(request,config),error=>error.phase==='reader-construction');
    await assert.rejects(closePublicationReaderClients(),/cleanup failed/i);
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='es-close').length,1);
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='milvus-close').length,0);
    delete globalThis.publicationEsCloseFailure;
    await retryFailedPublicationReaderClosures();
    assert.equal(globalThis.publicationSearchCalls.filter(call=>call[0]==='es-close').length,2);
  }finally{
    delete globalThis.publicationEsCloseFailure;delete globalThis.publicationMilvusConstructionFailure;
    await retryFailedPublicationReaderClosures();
  }
});
