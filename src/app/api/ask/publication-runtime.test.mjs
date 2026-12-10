import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

const mocks={
  '@/lib/documents/retrieval-record-execution-context':`export function admitCurrentAskRetrievalRecord(input){(globalThis.publicationRecordAdmissions??=[]).push({input,configReads:globalThis.knowledgeConfigReads});if(!globalThis.publicationRecordEnabled)return null;return {setConfig(value){globalThis.publicationRecordFacts.push({kind:'config',value});},observe(value){globalThis.publicationRecordFacts.push({kind:'observation',value});},setResultCount(value){globalThis.publicationRecordFacts.push({kind:'resultCount',value});}};}`,
  '@/lib/postgres/client':`export function getPostgresClient(){return {};}`,
  '@/lib/documents/publication-reader-capability':`export async function assertPublicationReaderPostgresCapability(){globalThis.publicationInitialChecks++;}`,
  '@/lib/documents/publication-view':`export async function readPublicationView(){globalThis.publicationInitialChecks++;return {digest:'issued',documents:[{embedding:{model:'pinned-model'}}]};} export async function assertPublicationViewCurrent(){globalThis.publicationViewChecks++;if(globalThis.publicationViewChanged)throw new Error('changed');}`,
  '@/lib/documents/publication-search-runtime':`export async function searchPublishedDocuments(input){globalThis.publicationSearchInput=input;if(globalThis.publicationSearchError)throw globalThis.publicationSearchError instanceof Error?globalThis.publicationSearchError:new Error('unavailable');return {evidence:globalThis.publicationEvidence,diagnostics:{viewDigest:globalThis.publicationDigest||'issued',embeddingExecuted:globalThis.publicationEmbeddingExecuted,...(globalThis.publicationRerank?{rerank:globalThis.publicationRerank}:{}),...(globalThis.publicationCandidateStages?{candidateStages:globalThis.publicationCandidateStages}:{})}};} export async function searchPublishedDocumentsForAnswer(input){return {...(globalThis.publicationCorpusAuthority?{corpus:globalThis.publicationCorpusAuthority}:{view:{digest:'issued',documents:[{embedding:{model:'pinned-model'}}]}}),result:await searchPublishedDocuments(input)};}`,
  '@/lib/model-config':`export function createLLM(name,options){globalThis.publicationModelCalls++;globalThis.publicationModelName=name;globalThis.publicationModelOptions=options;return {withStructuredOutput(schema,settings){return {async invoke(messages,invokeOptions){globalThis.publicationInvokeSignal=invokeOptions?.signal;globalThis.publicationMessages=messages;globalThis.publicationStructuredSettings=settings;if(globalThis.publicationOnGenerate)globalThis.publicationOnGenerate();return {parsed:globalThis.publicationDecision??{verdict:'unknown',sentences:[]},raw:{response_metadata:{done_reason:globalThis.publicationStopReason||'stop'}}};}};},async invoke(messages,invokeOptions){globalThis.publicationInvokeSignal=invokeOptions?.signal;globalThis.publicationMessages=messages;if(globalThis.publicationOnGenerate)globalThis.publicationOnGenerate();return {content:globalThis.publicationAnswer??'资料说明知识库已发布。[1]',response_metadata:{done_reason:globalThis.publicationStopReason||'stop'}};}};}`,
  '@/lib/rag/citations/publication-runtime':`export async function issuePublishedAnswerCitations(){return {status:'available',items:[]};}`,
  './runtime':`export async function invokeGenerationWithDeadline(input){return input.invoke(input.signal||new AbortController().signal);}`,
};
const root=path.resolve('src');
registerHooks({resolve(s,c,next){if(mocks[s])return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mocks[s])};
  if(s==='./postgres-config-store'&&c.parentURL?.includes('/knowledge/'))return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(`export class PostgresKnowledgeConfigStore {async getState(){globalThis.knowledgeConfigReads++;if(globalThis.knowledgeConfigReadFailure)throw new Error('private config unavailable');return globalThis.knowledgeConfigState??{version:'0',draft:null,active:null};}}`)};
  if(s==='next/server')return next('next/server.js',c);
  if(s.startsWith('@/'))return next(pathToFileURL(path.join(root,s.slice(2)+'.ts')).href,c);
  if(s.startsWith('.')&&c.parentURL?.startsWith('file:')){const u=new URL(s+'.ts',c.parentURL);if(existsSync(fileURLToPath(u)))return next(u.href,c);}return next(s,c);}});
const {executePublishedAsk}=await import('./publication-runtime.ts');
const prepared={requestId:'request',body:{},securityContext:{tenantId:'tenant',corpusId:'corpus',actorId:'actor',role:'owner',enforceIsolation:true,accessMode:'single-tenant-token'},input:{question:'知识库如何发布？',executionMode:'sync',topK:5,llmModel:'test-model',embeddingModel:'mutable-tag'}};
const evidence={id:'chunk',tenantId:'tenant',corpusId:'corpus',documentId:'doc',documentVersion:'v1',trustLevel:'external',content:'知识库通过统一版本发布。',source:'a.txt',laneId:'document-search',retrievalScore:1,startOffset:0,metadata:{chunkIndex:0}};
function reset(){globalThis.publicationEvidence=[evidence];globalThis.publicationDigest=undefined;globalThis.publicationSearchError=false;globalThis.publicationViewChanged=false;globalThis.publicationModelCalls=0;globalThis.publicationViewChecks=0;globalThis.publicationOnGenerate=undefined;globalThis.publicationStopReason=undefined;globalThis.knowledgeConfigState=undefined;globalThis.knowledgeConfigReadFailure=false;globalThis.knowledgeConfigReads=0;globalThis.publicationRecordEnabled=false;globalThis.publicationRecordAdmissions=[];globalThis.publicationRecordFacts=[];}

test('published Ask admits before configuration and sends only the pinned identity and scalar retrieval/context facts', async () => {
  reset();globalThis.publicationRecordEnabled=true;globalThis.knowledgeConfigState=await activeState();
  globalThis.publicationEvidence=[evidence,{...evidence,id:'large-secret-id',content:'PRIVATE_CONTEXT '.repeat(5000)}];
  const body=await(await executePublishedAsk(new Request('http://local'),prepared)).json();
  assert.equal(globalThis.publicationRecordAdmissions.length,1);
  assert.equal(globalThis.publicationRecordAdmissions[0].configReads,0);
  const admission=globalThis.publicationRecordAdmissions[0].input;
  assert.deepEqual(Object.keys(admission),['authorization']);
  assert.equal(admission.authorization.actorId,prepared.securityContext.actorId);
  assert.equal(admission.authorization.requestId,prepared.requestId);
  assert.deepEqual(globalThis.publicationRecordFacts[0],{kind:'config',value:body.knowledgeConfig});
  assert.equal(typeof globalThis.publicationSearchInput.onObservation,'function');
  globalThis.publicationSearchInput.onObservation({kind:'embedding',executed:true});
  const context=globalThis.publicationRecordFacts.find(fact=>fact.kind==='observation'&&fact.value.name==='context').value;
  assert.deepEqual(Object.keys(context).sort(),['elapsedMs','inputCount','kind','name','outputCount','state']);
  assert.equal(context.inputCount,2);assert.equal(context.outputCount,body.evidence.length);
  assert.equal(context.state,'completed');assert.ok(Number.isSafeInteger(context.elapsedMs));
  assert.deepEqual(globalThis.publicationRecordFacts.filter(fact=>fact.kind==='resultCount'),[{kind:'resultCount',value:body.evidence.length}]);
  assert.deepEqual(globalThis.publicationRecordFacts.at(-1),{kind:'observation',value:{kind:'embedding',executed:true}});
  assert.doesNotMatch(JSON.stringify({admission,facts:globalThis.publicationRecordFacts}),/PRIVATE_CONTEXT|large-secret-id|knowledgeBase|question|evidence/);
});

test('published Ask keeps admission on configuration failure and known identity on rejected preconditions without sealing internally', async () => {
  reset();globalThis.publicationRecordEnabled=true;globalThis.knowledgeConfigReadFailure=true;
  await assert.rejects(executePublishedAsk(new Request('http://local'),prepared),error=>error.status===503);
  assert.equal(globalThis.publicationRecordAdmissions.length,1);assert.deepEqual(globalThis.publicationRecordFacts,[]);
  reset();globalThis.publicationRecordEnabled=true;globalThis.knowledgeConfigState=await activeState();
  await assert.rejects(executePublishedAsk(new Request('http://local',{headers:{'x-rag-knowledge-config-revision':'2'}}),prepared),error=>error.status===409);
  assert.equal(globalThis.publicationRecordAdmissions.length,1);
  assert.equal(globalThis.publicationRecordFacts.length,1);assert.equal(globalThis.publicationRecordFacts[0].value.revision,'1');
  assert.equal(globalThis.publicationModelCalls,0);
});

test('durable and already aborted published executions never admit a retrieval record', async () => {
  reset();globalThis.publicationRecordEnabled=true;
  await assert.rejects(executePublishedAsk(new Request('http://local'),{...prepared,input:{...prepared.input,executionMode:'durable'}}),error=>error.status===503);
  const controller=new AbortController();controller.abort();
  await assert.rejects(executePublishedAsk(new Request('http://local',{signal:controller.signal}),prepared));
  assert.deepEqual(globalThis.publicationRecordAdmissions,[]);assert.equal(globalThis.knowledgeConfigReads,0);
});

test('empty published context is an explicit zero and later freshness failure never seals an internal success', async () => {
  reset();globalThis.publicationRecordEnabled=true;globalThis.publicationEvidence=[];
  await executePublishedAsk(new Request('http://local'),prepared);
  assert.deepEqual(globalThis.publicationRecordFacts.find(fact=>fact.kind==='resultCount'),{kind:'resultCount',value:0});
  assert.equal(globalThis.publicationRecordFacts.find(fact=>fact.kind==='observation').value.state,'empty');
  reset();globalThis.publicationRecordEnabled=true;globalThis.publicationOnGenerate=()=>{globalThis.publicationViewChanged=true;};
  await assert.rejects(executePublishedAsk(new Request('http://local'),prepared),/changed/);
  assert.equal(globalThis.publicationRecordFacts.some(fact=>fact.kind==='resultCount'),true);
  assert.equal(globalThis.publicationRecordFacts.some(fact=>fact.kind==='terminal'||fact.kind==='seal'),false);
});

async function activeState(revision='1') {
  const schema=await import('../../../lib/knowledge/config-schema.ts');
  const config=schema.createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision='sha256:'+'a'.repeat(64);
  config.embedding={provider:'ollama',model:'rag-publication-'+'b'.repeat(64)+':latest',revision:'sha256:'+'c'.repeat(64),dimension:768,indexSchema:'milvus-publication/v1'};
  config.retrieval.topK=2;config.retrieval.policy=schema.createDefaultKnowledgeBaseConfig().retrieval.policy;
  config.retrieval.policy.denseCandidateK=7;config.retrieval.policy.lexicalCandidateK=9;
  config.answer.model='configured-model';config.answer.contextTokenBudget=512;config.answer.maxOutputTokens=256;
  const parsed=schema.parseKnowledgeBaseConfig(config);
  const active={revision,config:parsed,configDigest:schema.knowledgeConfigDigest(parsed),indexFingerprint:schema.knowledgeIndexFingerprint(parsed),actorId:'actor',source:'manual',createdAt:'2026-11-10T00:00:00.000Z'};
  return {version:revision,draft:active,active};
}

async function explicitPrepared(body) {
  const { validateAskInput } = await import('../../../lib/security/request-validation.ts');
  const raw = { question: prepared.input.question, llmModel: prepared.input.llmModel,
    embeddingModel: prepared.input.embeddingModel, ...body };
  return { ...prepared, body: raw, input: validateAskInput(raw, {
    RAG_ALLOWED_LLM_MODELS: 'test-model,configured-model', RAG_ALLOWED_EMBEDDING_MODELS: 'mutable-tag',
  }) };
}

for (const active of [false, true]) {
  for (const body of [{ useAgenticRAG: true }, { useAdaptiveEntityRAG: true },
    { similarityThreshold: 0.8 }, { maxRetries: 3 }]) {
    test(`published Ask rejects unsupported ${Object.keys(body)[0]} with ${active ? 'active' : 'fallback'} configuration before retrieval`, async () => {
      reset(); globalThis.publicationSearchInput = undefined;
      if (active) globalThis.knowledgeConfigState = await activeState();
      const input = await explicitPrepared(active ? { ...body, llmModel: 'configured-model' } : body);
      await assert.rejects(executePublishedAsk(new Request('http://local'), input),
        error => error.status === 422 && error.code === 'KNOWLEDGE_CONFIG_OVERRIDE_UNSUPPORTED');
      assert.equal(globalThis.publicationSearchInput, undefined);
      assert.equal(globalThis.publicationModelCalls, 0);
    });
  }
}

test('published Ask binds an explicit rerank choice to its active configuration', async () => {
  for (const enabled of [false, true]) {
    reset();
    const state = await activeState();
    state.active.config.retrieval.rerank = enabled
      ? { enabled: true, provider: 'cohere', model: 'rerank-v3.5' } : { enabled: false };
    const { knowledgeConfigDigest } = await import('../../../lib/knowledge/config-schema.ts');
    state.active.configDigest = knowledgeConfigDigest(state.active.config);
    globalThis.knowledgeConfigState = state;
    const request = await explicitPrepared({ llmModel: 'configured-model', enableReranking: enabled });
    const response = await executePublishedAsk(new Request('http://local'), request);
    assert.equal(response.status, 200);
    assert.equal(globalThis.publicationSearchInput.knowledgeConfig.config.retrieval.rerank.enabled, enabled);
    globalThis.publicationSearchInput = undefined; globalThis.publicationModelCalls = 0;
    await assert.rejects(executePublishedAsk(new Request('http://local'), await explicitPrepared({
      llmModel: 'configured-model', enableReranking: !enabled,
    })), error => error.status === 422 && error.code === 'KNOWLEDGE_CONFIG_OVERRIDE_UNSUPPORTED');
    assert.equal(globalThis.publicationSearchInput, undefined);
    assert.equal(globalThis.publicationModelCalls, 0);
  }
});

test('published Ask rejects enabling fallback rerank and accepts explicit neutral options', async () => {
  reset(); globalThis.publicationSearchInput = undefined;
  await assert.rejects(executePublishedAsk(new Request('http://local'),
    await explicitPrepared({ enableReranking: true })),
  error => error.status === 422 && error.code === 'KNOWLEDGE_CONFIG_OVERRIDE_UNSUPPORTED');
  assert.equal(globalThis.publicationSearchInput, undefined);
  assert.equal(globalThis.publicationModelCalls, 0);
  const response = await executePublishedAsk(new Request('http://local'), await explicitPrepared({
    useAgenticRAG: false, useAdaptiveEntityRAG: false, similarityThreshold: 0, maxRetries: 0, enableReranking: false,
  }));
  assert.equal(response.status, 200);
  assert.equal(globalThis.publicationModelCalls, 1);
});

test('Ask uses shared authority for freshness, citations and embedding without reading document view',async()=>{
  reset();let checks=0,citations=0;
  const security={...prepared.securityContext,accessMode:'oidc'};
  globalThis.publicationCorpusAuthority={viewDigest:'issued',embedding:{model:'shared-pinned-model'},
    assertCurrent:async signal=>{checks++;assert.ok(signal instanceof AbortSignal);if(globalThis.publicationViewChanged)throw new Error('shared changed');},
    issueCitations:async input=>{citations++;assert.equal(input.security,security);assert.deepEqual(input.servedEvidence,[evidence]);return {status:'available',items:[]};}};
  try{
    const body=await(await executePublishedAsk(new Request('http://local'),{...prepared,securityContext:security})).json();
    assert.equal(body.models.embedding,'shared-pinned-model');assert.equal(body.publicationViewDigest,'issued');
    assert.equal(globalThis.publicationSearchInput.security,security);
    assert.equal(globalThis.publicationViewChecks,0);assert.equal(checks,2);assert.equal(citations,1);
    globalThis.publicationOnGenerate=()=>{globalThis.publicationViewChanged=true;};
    await assert.rejects(executePublishedAsk(new Request('http://local'),{...prepared,securityContext:security}),/shared changed/);
    assert.equal(citations,1);
  }finally{delete globalThis.publicationCorpusAuthority;reset();}
});

test('shared Ask reports actual embedding execution for keyword hits and empty dense results',async()=>{
 for(const [executed,rows] of [[false,[evidence]],[true,[]]]){
  reset();globalThis.publicationEvidence=rows;globalThis.publicationEmbeddingExecuted=executed;
  globalThis.publicationCorpusAuthority={viewDigest:'issued',embedding:{model:'shared'},assertCurrent:async()=>{},issueCitations:async()=>({status:'available',items:[]})};
  try{const body=await(await executePublishedAsk(new Request('http://local'),{...prepared,securityContext:{...prepared.securityContext,accessMode:'oidc'}})).json();assert.equal(body.modelUsage.embedding,executed);}
  finally{delete globalThis.publicationCorpusAuthority;delete globalThis.publicationEmbeddingExecuted;reset();}
 }
});

test('Ask passes the same typed request metadata selection to the shared retrieval service',async()=>{
  reset();
  const metadataFilter=[{field:'page_number',operator:'eq',value:2}];
  const response=await executePublishedAsk(new Request('http://local'),{...prepared,input:{...prepared.input,metadataFilter}});
  assert.equal(response.status,200);assert.deepEqual(globalThis.publicationSearchInput.metadataFilter,metadataFilter);
});

test('published judgments validate exact source text and still enforce output limit and current view',async()=>{
  reset();const question='知识库是否通过统一版本发布？';
  try{
    globalThis.publicationDecision={verdict:'yes',sentences:['1:1']};
    const response=await executePublishedAsk(new Request('http://local'),{...prepared,input:{...prepared.input,question}});
    assert.equal(response.status,200);assert.equal((await response.json()).answer,'是。\n\n原文：“'+evidence.content+'”[1]');
    assert.equal(globalThis.publicationModelCalls,1);assert.equal(globalThis.publicationStructuredSettings.name,'grounded_judgment');
    assert.equal(globalThis.publicationInvokeSignal,globalThis.publicationModelOptions.requestSignal);
    globalThis.publicationDecision={verdict:'yes',sentences:['PRIVATE_INVENTED']};
    await assert.rejects(executePublishedAsk(new Request('http://local'),{...prepared,input:{...prepared.input,question}}),e=>e.code==='RAG_JUDGMENT_DECISION_INVALID'&&!e.message.includes('PRIVATE_INVENTED'));
    globalThis.publicationDecision={verdict:'yes',sentences:['1:1']};globalThis.publicationStopReason='length';
    await assert.rejects(executePublishedAsk(new Request('http://local'),{...prepared,input:{...prepared.input,question}}),e=>e.code==='RAG_GENERATION_OUTPUT_LIMIT');
    globalThis.publicationStopReason='stop';globalThis.publicationOnGenerate=()=>{globalThis.publicationViewChanged=true;};
    await assert.rejects(executePublishedAsk(new Request('http://local'),{...prepared,input:{...prepared.input,question}}),/changed/);
  }finally{delete globalThis.publicationDecision;delete globalThis.publicationStructuredSettings;reset();}
});

test('published judgment without a verifiable complete sentence reports no model invocation',async()=>{
  reset();delete globalThis.publicationStructuredSettings;
  globalThis.publicationEvidence=[{...evidence,startOffset:100}];
  try{
    const body=await(await executePublishedAsk(new Request('http://local'),{...prepared,input:{...prepared.input,question:'知识库是否通过统一版本发布？'}})).json();
    assert.match(body.answer,/^现有资料无法判断/);assert.equal(body.modelUsage.llm,false);
    assert.equal(globalThis.publicationStructuredSettings,undefined);
  }finally{reset();}
});

test('published unsupported negative form reports a system limitation without claiming absent evidence',async()=>{
  reset();delete globalThis.publicationStructuredSettings;
  const question='知识库是否从未通过统一版本发布？';
  try{
    const body=await(await executePublishedAsk(new Request('http://local'),{...prepared,input:{...prepared.input,question}})).json();
    assert.equal(body.question,question);assert.match(body.answer,/^当前系统暂不能可靠核验/);
    assert.equal(body.modelUsage.llm,false);assert.equal(globalThis.publicationStructuredSettings,undefined);
  }finally{reset();}
});

test('Ask hides retrieval scores from the model and rejects malformed generated attribution',async()=>{
  reset();globalThis.publicationEvidence=[{...evidence,rerankScore:.9998}];
  try{
    const response=await executePublishedAsk(new Request('http://local'),prepared);
    const body=await response.json();
    assert.doesNotMatch(globalThis.publicationMessages[1].content,/\(score:/);
    assert.equal(body.retrievalDetails.searchResults[0].rerankScore,.9998);
    for(const answer of ['PRIVATE_BODY 根据[1] (score: 0.9998)可知。','PRIVATE_BODY 资料说明已发布。\n\n引用：[1]']){
      globalThis.publicationAnswer=answer;
      await assert.rejects(executePublishedAsk(new Request('http://local'),prepared),e=>e.code==='RAG_ANSWER_PRESENTATION_INVALID'&&!e.message.includes('PRIVATE_BODY'));
    }
  }finally{delete globalThis.publicationAnswer;}
});

test('Ask reports an actual completed shared rerank with separate scores and lane proof',async()=>{
  reset();globalThis.publicationRerank={status:'completed',provider:'cohere',model:'admitted-model',beforeEvidenceIds:['other','chunk'],afterEvidenceIds:['chunk'],candidateCount:2,returnedCount:1,scoreKind:'provider-relevance'};
  globalThis.publicationEvidence=[{...evidence,rerankScore:.87}];
  try {
    const body=await (await executePublishedAsk(new Request('http://local'),prepared)).json();
    assert.deepEqual(body.laneExecutions[0].reranking,{beforeEvidenceIds:['other','chunk'],afterEvidenceIds:['chunk']});
    assert.equal(body.retrievalDetails.searchResults[0].similarity,1);assert.equal(body.retrievalDetails.searchResults[0].rerankScore,.87);
    assert.equal(body.evidence[0].rerankScore,.87);
  } finally {delete globalThis.publicationRerank;}
});

test('Ask appends actual context selection without mutating shared candidate records or exposing bodies',async()=>{
  reset();globalThis.publicationCandidateStages=[];
  globalThis.publicationEvidence=[evidence,{...evidence,id:'large',content:'large private body '.repeat(5000)}];
  try {
    const body=await(await executePublishedAsk(new Request('http://local'),prepared)).json();
    const stage=body.retrievalDetails.diagnostics.candidateStages.at(-1);
    assert.equal(stage.stage,'context');assert.equal(stage.totalCount,2);assert.equal(stage.retainedCount,body.evidence.length);
    assert.ok(stage.candidates.every(row=>row.score===null&&row.documentVersion==='v1'));
    assert.ok(stage.candidates.some(row=>row.decision==='context-truncated'||row.decision==='context-budget'));
    assert.equal(JSON.stringify(stage).includes('large private body'),false);assert.deepEqual(globalThis.publicationCandidateStages,[]);
  } finally {delete globalThis.publicationCandidateStages;}
});

test('a completed rerank rejecting all candidates abstains without generation and retains the threshold proof',async()=>{
  reset();globalThis.publicationEvidence=[];
  globalThis.publicationRerank={status:'completed',provider:'cohere',model:'admitted-model',beforeEvidenceIds:['chunk'],afterEvidenceIds:[],candidateCount:1,returnedCount:0,scoreKind:'provider-relevance',threshold:{stage:'rerank',value:2.5,rejectedCount:1}};
  try {
    const body=await (await executePublishedAsk(new Request('http://local'),prepared)).json();
    assert.match(body.answer,/无法回答/);assert.equal(globalThis.publicationModelCalls,0);
    assert.deepEqual(body.evidence,[]);assert.deepEqual(body.laneExecutions[0].reranking.afterEvidenceIds,[]);
    assert.equal(body.retrievalDetails.diagnostics.rerank.threshold.rejectedCount,1);
  } finally {delete globalThis.publicationRerank;}
});

test('active knowledge configuration is read once and binds retrieval, model, budgets and response identity',async()=>{
  reset();globalThis.knowledgeConfigState=await activeState();
  globalThis.publicationEvidence=[evidence,{...evidence,id:'large-chunk',content:'资料条款内容。'.repeat(500)}];
  const response=await executePublishedAsk(new Request('http://local'),prepared);
  const body=await response.json();
  assert.equal(globalThis.knowledgeConfigReads,1);
  assert.equal(globalThis.publicationSearchInput.topK,2);
  assert.equal(globalThis.publicationSearchInput.knowledgeConfig.revision,'1');
  assert.equal(globalThis.publicationModelOptions.maxTokens,256);
  assert.equal(globalThis.publicationModelName,'configured-model');
  assert.equal(body.models.llm,'configured-model');
  assert.equal(body.knowledgeConfig.revision,'1');
  assert.equal(body.retrievalDetails.topK,2);
  assert.ok(body.retrievalDetails.contextPacking.tokenEstimate<=512);
});

test('active request overrides, stale revision and configuration failures reject before retrieval or generation',async()=>{
  for(const body of [{topK:1},{llmModel:'other-model'},{enableReranking:true},{useAgenticRAG:true},{useAdaptiveEntityRAG:true}]) {
    reset();globalThis.knowledgeConfigState=await activeState();globalThis.publicationSearchInput=undefined;
    await assert.rejects(executePublishedAsk(new Request('http://local'),{...prepared,body}),error=>error.status===422);
    assert.equal(globalThis.publicationSearchInput,undefined);assert.equal(globalThis.publicationModelCalls,0);
  }
  reset();globalThis.knowledgeConfigState=await activeState();
  await assert.rejects(executePublishedAsk(new Request('http://local',{headers:{'x-rag-knowledge-config-revision':'2'}}),prepared),error=>error.status===409);
  reset();globalThis.knowledgeConfigReadFailure=true;
  await assert.rejects(executePublishedAsk(new Request('http://local'),prepared),error=>error.status===503);
  assert.equal(globalThis.publicationModelCalls,0);
});

test('an activation during answer generation cannot mix the request snapshot with the next revision',async()=>{
  reset();globalThis.knowledgeConfigState=await activeState('1');
  const next=await activeState('2');next.active.config.answer.model='next-model';
  const schema=await import('../../../lib/knowledge/config-schema.ts');next.active.configDigest=schema.knowledgeConfigDigest(next.active.config);
  globalThis.publicationOnGenerate=()=>{globalThis.knowledgeConfigState=next;};
  const first=await(await executePublishedAsk(new Request('http://local'),prepared)).json();
  assert.equal(first.models.llm,'configured-model');assert.equal(first.knowledgeConfig.revision,'1');
  assert.equal(globalThis.knowledgeConfigReads,1);
  const second=await(await executePublishedAsk(new Request('http://local'),prepared)).json();
  assert.equal(second.models.llm,'next-model');assert.equal(second.knowledgeConfig.revision,'2');
});
test('published Ask translates known retrieval configuration failures into the same safe 422 contract',async()=>{
  const {PublicationRetrievalPolicyError,PublicationLexicalProfileUnavailableError}=await import('../../../lib/documents/publication-retrieval-policy.ts');
  const {RequestValidationError}=await import('../../../lib/security/request-validation.ts');
  for(const error of [new PublicationRetrievalPolicyError(),new PublicationLexicalProfileUnavailableError()]) {
    reset();globalThis.publicationSearchError=error;
    await assert.rejects(executePublishedAsk(new Request('http://local'),prepared),e=>e instanceof RequestValidationError&&e.status===422&&e.code===error.code);
    assert.equal(globalThis.publicationModelCalls,0);
  }
});

test('published generation binds its deadline signal to transport and limits output',async()=>{reset();await executePublishedAsk(new Request('http://local'),prepared);assert.equal(globalThis.publicationModelOptions.requestSignal,globalThis.publicationInvokeSignal);assert.ok(globalThis.publicationModelOptions.requestSignal instanceof AbortSignal);assert.equal(globalThis.publicationModelOptions.maxTokens,1024);});
test('published ask reuses the retrieval-issued view without a duplicate authority read', async () => {
  reset();globalThis.publicationInitialChecks=0;
  const body=await(await executePublishedAsk(new Request('http://local'),prepared)).json();
  assert.equal(globalThis.publicationInitialChecks,0);
  assert.equal(globalThis.publicationViewChecks,2,'both generation and citation fences remain');
  assert.equal(body.publicationViewDigest,'issued');
  assert.equal('view' in body,false,'the internal authorization view must not become HTTP payload');
});
test('published generation fails explicitly on output truncation',async()=>{reset();globalThis.publicationStopReason='length';await assert.rejects(executePublishedAsk(new Request('http://local'),prepared),e=>e.code==='RAG_GENERATION_OUTPUT_LIMIT');});
test('published ask uses authorized hybrid evidence and the existing grounded answer prompt',async()=>{reset();const response=await executePublishedAsk(new Request('http://local',{signal:new AbortController().signal}),prepared);const body=await response.json();assert.equal(body.success,true);assert.equal(body.evidence[0].id,'chunk');assert.equal(body.models.embedding,'pinned-model');assert.equal(globalThis.publicationSearchInput.scope.tenantId,'tenant');assert.equal(globalThis.publicationSearchInput.strategy,'hybrid');assert.equal(globalThis.publicationModelCalls,1);assert.ok(globalThis.publicationMessages.some(m=>m.content.includes(evidence.content)));assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(globalThis.publicationViewChecks,2);});
test('no evidence abstains without invoking a model',async()=>{reset();globalThis.publicationEvidence=[];const body=await(await executePublishedAsk(new Request('http://local'),prepared)).json();assert.match(body.answer,/无法回答/);assert.equal(globalThis.publicationModelCalls,0);});
test('view changes during retrieval or generation fail closed',async()=>{reset();globalThis.publicationDigest='different';await assert.rejects(executePublishedAsk(new Request('http://local'),prepared),e=>e.code==='PUBLICATION_VIEW_CHANGED');assert.equal(globalThis.publicationModelCalls,0);reset();globalThis.publicationOnGenerate=()=>{globalThis.publicationViewChanged=true;};await assert.rejects(executePublishedAsk(new Request('http://local'),prepared),/changed/);});
test('unavailable published retrieval never invokes generation and old durable tasks stay gated',async()=>{reset();globalThis.publicationSearchError=true;await assert.rejects(executePublishedAsk(new Request('http://local'),prepared),/unavailable/);assert.equal(globalThis.publicationModelCalls,0);await assert.rejects(executePublishedAsk(new Request('http://local'),{...prepared,input:{...prepared.input,executionMode:'durable'}}),e=>e.code==='PUBLICATION_READ_UNAVAILABLE');});
