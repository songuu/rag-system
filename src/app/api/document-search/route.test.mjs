import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const asModule = source => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) });
globalThis.documentSearchCalls = [];
const evidence = (id, source) => ({ id, documentId:id, source, tenantId:'tenant-a', corpusId:'corpus-a',
  documentVersion:'v1', trustLevel:'external', content:'matching text', retrievalScore:1, laneId:'document-search', metadata:{} });
globalThis.documentSearchRows = Array.from({ length: 8 }, (_, index) =>
  evidence(`other-${index}`, `other-${index}.txt`)).concat(evidence('target', 'REPORT.PDF'));
const mocks = {
  '@/lib/documents/retrieval-record-runtime': `export function admitSearchRetrievalRecord(input){globalThis.documentRecordAdmissions?.push(input);if(!globalThis.documentRecordEnabled)return null;const executionId=crypto.randomUUID();return {executionId,setConfig(value){globalThis.documentRecordConfig=value;},observe(value){globalThis.documentRecordObservations?.push(value);},seal(value){globalThis.documentRecordTerminal=value;return {state:globalThis.documentRecordState||'scheduled',executionId};}};}`,
  '@/lib/rag': `export function adaptMilvusSearchResultsToEvidence(results) { return results; }`,
  '@/lib/documents/document-type-filter': `
    export class DocumentTypeFilterUnavailableError extends Error { constructor() { super('unavailable'); this.status=503; this.code='DOCUMENT_TYPE_FILTER_UNAVAILABLE'; } }
    export async function listDocumentIdsForFileType(scope, type) { globalThis.documentSearchCalls.push(['catalog', scope, type]); return ['target']; }
    export function applyDocumentTypeToMilvusOptions(options, ids) { return { ...options, exprValues: { ...options.exprValues, fileTypeDocumentIds: ids } }; }
  `,
  '@/lib/elasticsearch/client': `export async function getElasticsearchClient() { return {}; }`,
  '@/lib/elasticsearch/config': `export function getElasticsearchRuntimeConfig() { return { mode:'active', indexName:'test', rrfRankConstant:60 }; } export function assertElasticsearchConfigured() {}`,
  '@/lib/elasticsearch/lexical-index': `export async function searchElasticsearchLexical(input) { globalThis.documentSearchCalls.push(['lexical', input]); return globalThis.documentSearchRows.filter(row => !input.documentIds || input.documentIds.includes(row.documentId)).slice(0,input.topK); }`,
  '@/lib/embedding-config': `export function getEmbeddingConfigSummary() { return { model:'test' }; }`,
  '@/lib/milvus-client': `export function getMilvusInstance() { return { async connect(){}, async initializeCollection(){}, getConfig(){ return { embeddingDimension:2 }; }, async search(vector, topK, options) { globalThis.documentSearchCalls.push(['dense', options]); return globalThis.documentSearchRows.filter(row => !options.exprValues.fileTypeDocumentIds || options.exprValues.fileTypeDocumentIds.includes(row.documentId)).slice(0,topK); } }; }`,
  '@/lib/milvus-config': `export function getMilvusConnectionConfig() { return {}; }`,
  '@/lib/vectorization-utils': `export function selectModelForCollection() { return 'test'; } export async function generateQueryEmbedding() { return [1,0]; }`,
  '@/lib/rag/vector-backend': `export function isVectorBackendDisabled() { return false; } export const VECTOR_BACKEND_DISABLED_CODE='disabled', VECTOR_BACKEND_DISABLED_MESSAGE='disabled';`,
  '@/lib/rag/vector-ingest-state': `export function assertVectorSearchReady() {} export class VectorIndexBuildingError extends Error {}`,
  '@/lib/security/request-context': `export class RagSecurityError extends Error {status=403;toResponseBody(){return {error:{code:'FORBIDDEN'}};}} export function assertCapability(context){if(context.role==='viewer'||globalThis.documentSearchDenyTuning)throw new RagSecurityError();} export async function resolveRagSecurityContext(request,options) { if(globalThis.documentSearchAuthCalls)globalThis.documentSearchAuthCalls.push(options);if(options?.capability==='manage-runtime'&&globalThis.documentSearchDenyTuning)throw new RagSecurityError();return { tenantId:'tenant-a', corpusId:'corpus-a', enforceIsolation:true,role:globalThis.documentSearchRole||'admin' }; }`,
  '@/lib/documents/publication-search-runtime': `export async function searchPublishedDocuments(input) { globalThis.documentSearchCalls.push(['published',input]);input.onObservation?.({kind:'embedding',executed:false}); if(globalThis.publicationSearchFails)throw Object.assign(new Error('private backend detail'),{code:'PUBLICATION_READ_UNAVAILABLE'});return {evidence:globalThis.documentSearchRows.filter(row=>row.documentId==='target'),diagnostics:{status:'published-view',mode:'unified',viewDigest:'issued'}}; }`,
};
registerHooks({ resolve(specifier, context, next) {
  if (mocks[specifier]) return asModule(mocks[specifier]);
  if(specifier==='./postgres-config-store'&&context.parentURL?.includes('/knowledge/'))return asModule(`export class PostgresKnowledgeConfigStore {async getState(){if(globalThis.documentKnowledgeFailure)throw new Error('private knowledge database failure');return globalThis.documentKnowledgeState??{version:'0',draft:null,active:null};}}`);
  if(specifier==='../postgres/client'&&context.parentURL?.includes('/knowledge/'))return asModule(`export function getPostgresClient(){return {};}`);
  if (specifier === 'next/server') return next('next/server.js', context);
  if (specifier.startsWith('@/')) return next(pathToFileURL(path.resolve('src', specifier.slice(2) + '.ts')).href, context);
  if (specifier.startsWith('.')) {
    const target = new URL(specifier, context.parentURL);
    if (!existsSync(target) && existsSync(new URL(target.href + '.ts'))) return next(target.href + '.ts', context);
  }
  return next(specifier, context);
} });
const { POST, GET } = await import('./route.ts');

test('authorized search schedules a separate terminal without changing its legacy response envelope',async()=>{
  const previous=process.env.RAG_UNIFIED_PUBLICATION_MODE;process.env.RAG_UNIFIED_PUBLICATION_MODE='active';
  globalThis.documentRecordEnabled=true;globalThis.documentRecordAdmissions=[];globalThis.documentRecordObservations=[];
  try{
    const response=await POST(new Request('http://localhost/api/document-search',{method:'POST',headers:{'content-type':'application/json','x-request-id':'client-correlation'},body:JSON.stringify({query:'PRIVATE-QUERY',actorId:'forged',security:{actorId:'forged'}})}));
    assert.equal(response.status,200);const body=await response.json();assert.equal(body.query,'PRIVATE-QUERY');assert.equal(body.requestId,'client-correlation');assert.equal(body.count,1);
    assert.equal(response.headers.get('x-rag-retrieval-record-state'),'scheduled');assert.match(response.headers.get('x-rag-retrieval-execution-id'),/^[a-f0-9-]{36}$/);
    assert.deepEqual(globalThis.documentRecordTerminal,{succeeded:true,resultCount:1,failureCode:'SEARCH_FAILED'});
    assert.equal(globalThis.documentRecordConfig.source,'legacy');assert.deepEqual(globalThis.documentRecordObservations,[{kind:'embedding',executed:false}]);
    assert.doesNotMatch(JSON.stringify(globalThis.documentRecordAdmissions),/PRIVATE-QUERY|forged|content|headers/);
    globalThis.documentRecordState='unavailable';
    const unavailable=await POST(new Request('http://localhost/api/document-search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'test'})}));
    assert.equal(unavailable.status,200);assert.equal(unavailable.headers.get('x-rag-retrieval-record-state'),'unavailable');assert.equal((await unavailable.json()).success,true);
    globalThis.documentRecordAdmissions=[];globalThis.documentSearchDenyTuning=true;
    const denied=await POST(new Request('http://localhost/api/document-search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'test',retrieval:{}})}));
    assert.equal(denied.status,403);assert.equal(globalThis.documentRecordAdmissions.length,0);assert.equal(denied.headers.get('x-rag-retrieval-execution-id'),null);
  }finally{delete globalThis.documentRecordEnabled;delete globalThis.documentRecordAdmissions;delete globalThis.documentRecordObservations;delete globalThis.documentRecordState;delete globalThis.documentSearchDenyTuning;if(previous===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=previous;}
});

test('authorized configuration failure records unavailable identity and preserves its original status',async()=>{
  const previous=process.env.RAG_UNIFIED_PUBLICATION_MODE;process.env.RAG_UNIFIED_PUBLICATION_MODE='active';
  globalThis.documentRecordEnabled=true;globalThis.documentKnowledgeFailure=true;delete globalThis.documentRecordConfig;
  try{
    const response=await POST(new Request('http://localhost/api/document-search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'test'})}));
    assert.equal(response.status,503);assert.equal(response.headers.get('x-rag-retrieval-record-state'),'scheduled');assert.equal(globalThis.documentRecordConfig,undefined);
    assert.deepEqual(globalThis.documentRecordTerminal,{succeeded:false,resultCount:null,failureCode:'SEARCH_CONFIGURATION_UNAVAILABLE'});
  }finally{delete globalThis.documentRecordEnabled;delete globalThis.documentKnowledgeFailure;if(previous===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=previous;}
});

test('published search forwards only the authenticated security context to its shared adapter',async()=>{
  const previous=process.env.RAG_UNIFIED_PUBLICATION_MODE;process.env.RAG_UNIFIED_PUBLICATION_MODE='active';
  globalThis.documentSearchCalls=[];
  try{
    const response=await POST(new Request('http://localhost/api/document-search',{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({query:'matching',security:{role:'owner',actorId:'forged'},scope:{tenantId:'forged'}})}));
    assert.equal(response.status,200);
    const input=globalThis.documentSearchCalls.find(call=>call[0]==='published')[1];
    assert.equal(input.security.tenantId,'tenant-a');assert.equal(input.security.role,'admin');assert.equal(input.security.actorId,undefined);
    assert.equal(input.scope.tenantId,'tenant-a');
  }finally{if(previous===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=previous;}
});

test('capability discovery refuses a legacy rerank threshold without an active reranker',async()=>{
  const mode=process.env.RAG_UNIFIED_PUBLICATION_MODE,policy=process.env.RAG_PUBLICATION_RETRIEVAL_POLICY;
  process.env.RAG_UNIFIED_PUBLICATION_MODE='active';process.env.RAG_PUBLICATION_RETRIEVAL_POLICY=JSON.stringify({threshold:{stage:'rerank',value:.5}});
  globalThis.documentSearchCalls=[];
  try {
    const response=await GET(new Request('http://localhost/api/document-search'));
    assert.equal(response.status,422);assert.equal((await response.json()).error.code,'KNOWLEDGE_CONFIG_INVALID');
    assert.equal(globalThis.documentSearchCalls.length,0);
  } finally {
    if(mode===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=mode;
    if(policy===undefined)delete process.env.RAG_PUBLICATION_RETRIEVAL_POLICY;else process.env.RAG_PUBLICATION_RETRIEVAL_POLICY=policy;
  }
});

test('active knowledge search and capability discovery use the same effective policy and reject transient overrides',async()=>{
  const previous=process.env.RAG_UNIFIED_PUBLICATION_MODE;process.env.RAG_UNIFIED_PUBLICATION_MODE='active';
  const schema=await import('../../../lib/knowledge/config-schema.ts');const config=schema.createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision='sha256:'+'a'.repeat(64);
  config.embedding={provider:'ollama',model:'rag-publication-'+'b'.repeat(64)+':latest',revision:'sha256:'+'c'.repeat(64),dimension:768,indexSchema:'milvus-publication/v1'};
  config.retrieval.topK=2;config.retrieval.strategy='keyword';config.retrieval.policy.denseCandidateK=4;config.retrieval.policy.lexicalCandidateK=6;
  const active={revision:'1',config,configDigest:schema.knowledgeConfigDigest(config),indexFingerprint:schema.knowledgeIndexFingerprint(config),actorId:'actor',source:'manual',createdAt:'2026-11-10T00:00:00.000Z'};
  globalThis.documentKnowledgeState={version:'1',draft:active,active};globalThis.documentSearchCalls=[];
  const request=(body,headers={})=>new Request('http://localhost/api/document-search',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({query:'matching',...body})});
  try {
    const capabilities=await(await GET(new Request('http://localhost/api/document-search'))).json();
    assert.equal(capabilities.canTune,false);assert.equal(capabilities.topK,2);assert.equal(capabilities.strategy,'keyword');
    assert.equal(capabilities.policy.lexicalCandidateK,6);assert.equal(capabilities.knowledgeConfig.revision,'1');
    const response=await POST(request({}));assert.equal(response.status,200);
    assert.equal((await response.json()).strategy,'keyword');
    const published=globalThis.documentSearchCalls.find(call=>call[0]==='published')[1];
    assert.equal(published.topK,2);assert.equal(published.knowledgeConfig.revision,'1');
    for(const body of [{topK:3},{strategy:'semantic'},{retrieval:{denseCandidateK:9,lexicalCandidateK:9}}]) {
      globalThis.documentSearchCalls=[];assert.equal((await POST(request(body))).status,422);assert.equal(globalThis.documentSearchCalls.length,0);
    }
    assert.equal((await POST(request({},{'x-rag-knowledge-config-revision':'2'}))).status,409);
    const oldAllowlist=process.env.RAG_ALLOWED_LLM_MODELS;
    process.env.RAG_ALLOWED_LLM_MODELS='approved-other';globalThis.documentSearchCalls=[];
    try {
      for(const response of [await POST(request({})),await GET(new Request('http://localhost/api/document-search'))]) {
        assert.equal(response.status,403);assert.equal((await response.json()).error.code,'MODEL_NOT_ALLOWED');
      }
      assert.equal(globalThis.documentSearchCalls.length,0);
    }finally{if(oldAllowlist===undefined)delete process.env.RAG_ALLOWED_LLM_MODELS;else process.env.RAG_ALLOWED_LLM_MODELS=oldAllowlist;}
    globalThis.documentKnowledgeFailure=true;
    assert.equal((await POST(request({}))).status,503);
    assert.equal((await GET(new Request('http://localhost/api/document-search'))).status,503);
  }finally{delete globalThis.documentKnowledgeState;delete globalThis.documentKnowledgeFailure;if(previous===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=previous;}
});

test('query users can narrow metadata without runtime tuning, while legacy requests reject it',async()=>{
  const previous=process.env.RAG_UNIFIED_PUBLICATION_MODE;
  globalThis.documentSearchRole='viewer';globalThis.documentSearchCalls=[];globalThis.documentSearchAuthCalls=[];
  const metadataFilter=[{field:'filename',operator:'eq',value:'a.pdf'}];
  const request=filter=>new Request('http://localhost/api/document-search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'source',metadataFilter:filter})});
  try{
    process.env.RAG_UNIFIED_PUBLICATION_MODE='active';
    const response=await POST(request(metadataFilter));assert.equal(response.status,200);
    const input=globalThis.documentSearchCalls.find(call=>call[0]==='published')[1];
    assert.deepEqual(input.metadataFilter,metadataFilter);assert.equal(input.scope.tenantId,'tenant-a');
    assert.ok(globalThis.documentSearchAuthCalls.every(call=>call.capability==='query'));
    globalThis.documentSearchCalls=[];
    assert.equal((await POST(request([{field:'tenant_id',operator:'eq',value:'forged'}]))).status,422);
    assert.equal(globalThis.documentSearchCalls.length,0);
      for(const bad of [{field:'role',operator:'eq',value:'owner'},{field:'page_number',operator:'eq',value:'2'},{field:'department',operator:'eq',value:{nested:'forged'}}]){
        assert.equal((await POST(request([bad]))).status,422);assert.equal(globalThis.documentSearchCalls.length,0);
      }
    process.env.RAG_UNIFIED_PUBLICATION_MODE='off';
    assert.equal((await POST(request(metadataFilter))).status,422);assert.equal(globalThis.documentSearchCalls.length,0);
  }finally{
    if(previous===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=previous;
    globalThis.documentSearchRole='admin';
  }
});

test('tuning requires manage-runtime, is transient, and cannot inject scope',async()=>{
  const previous=process.env.RAG_UNIFIED_PUBLICATION_MODE;process.env.RAG_UNIFIED_PUBLICATION_MODE='active';
  globalThis.documentSearchAuthCalls=[];globalThis.documentSearchCalls=[];
  const request=body=>new Request('http://localhost/api/document-search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'source',topK:1,...body})});
  try {
    globalThis.documentSearchDenyTuning=true;
    assert.equal((await POST(request({retrieval:{}}))).status,403);
    assert.equal(globalThis.documentSearchCalls.length,0);
    assert.deepEqual(globalThis.documentSearchAuthCalls.map(c=>c.capability),['query','manage-runtime']);
    globalThis.documentSearchDenyTuning=false;
    const response=await POST(request({retrieval:{fusion:{mode:'weighted',semanticWeight:.7,keywordWeight:.3}}}));
    assert.equal(response.status,200);
    assert.equal(globalThis.documentSearchCalls.find(c=>c[0]==='published')[1].retrievalPolicy.fusion.mode,'weighted');
    assert.equal((await POST(request({retrieval:{tenantId:'forged'}}))).status,422);
    globalThis.documentSearchRole='viewer';
    const capabilities=await GET(new Request('http://localhost/api/document-search'));
    assert.equal(capabilities.headers.get('cache-control'),'no-store');assert.equal((await capabilities.json()).canTune,false);
    globalThis.documentSearchRole='admin';globalThis.documentSearchDenyTuning=true;
    assert.equal((await (await GET(new Request('http://localhost/api/document-search'))).json()).canTune,false);
  } finally {if(previous===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=previous;
    delete globalThis.documentSearchDenyTuning;delete globalThis.documentSearchAuthCalls;delete globalThis.documentSearchRole;}
});

for (const strategy of ['semantic', 'keyword', 'hybrid']) {
  test(`${strategy} applies type selection before candidates are truncated`, async () => {
    globalThis.documentSearchCalls = [];
    const request = new Request('http://localhost/api/document-search', { method:'POST',
      headers:{ 'content-type':'application/json' },
      body:JSON.stringify({ query:'test', topK:1, fileType:'pdf', strategy }) });
    const response = await POST(request);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.results.map(item => item.documentId), ['target']);
    const calls = globalThis.documentSearchCalls;
    assert.equal(calls[0][0], 'catalog');
    if (strategy !== 'keyword') assert.deepEqual(calls.find(call => call[0] === 'dense')[1].exprValues.fileTypeDocumentIds, ['target']);
    if (strategy !== 'semantic') assert.deepEqual(calls.find(call => call[0] === 'lexical')[1].documentIds, ['target']);
  });
}

for (const mode of ['invalid', '']) {
  test(`unified publication ${JSON.stringify(mode)} fails before any legacy search`, async () => {
    const previous = process.env.RAG_UNIFIED_PUBLICATION_MODE;
    process.env.RAG_UNIFIED_PUBLICATION_MODE = mode;
    globalThis.documentSearchCalls = [];
    try {
      const response = await POST(new Request('http://localhost/api/document-search', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'test', strategy: 'hybrid' }),
      }));
      assert.equal(response.status, 503);
      assert.equal((await response.json()).error.code, 'PUBLICATION_READ_UNAVAILABLE');
      assert.deepEqual(globalThis.documentSearchCalls, []);
    } finally {
      if (previous === undefined) delete process.env.RAG_UNIFIED_PUBLICATION_MODE;
      else process.env.RAG_UNIFIED_PUBLICATION_MODE = previous;
    }
  });
}

test('active publication uses private published-view retrieval and never calls legacy providers',async()=>{
  const previous=process.env.RAG_UNIFIED_PUBLICATION_MODE;process.env.RAG_UNIFIED_PUBLICATION_MODE='active';
  globalThis.documentSearchCalls=[];
  try{
    const response=await POST(new Request('http://localhost/api/document-search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'test',topK:100,fileType:'pdf',strategy:'hybrid'})}));
    assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    const value=await response.json();assert.equal(value.results[0].documentId,'target');
    assert.deepEqual(globalThis.documentSearchCalls.map(call=>call[0]),['published']);
    const input=globalThis.documentSearchCalls[0][1];assert.equal(input.topK,100);assert.equal(input.fileType,'pdf');
    assert.equal(input.scope.tenantId,'tenant-a');assert.equal(input.scope.corpusId,'corpus-a');assert.equal(input.scope.enforceIsolation,true);
  }finally{if(previous===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=previous;}
});

test('active backend failure returns unavailable without a legacy fallback',async()=>{
  const previous=process.env.RAG_UNIFIED_PUBLICATION_MODE;process.env.RAG_UNIFIED_PUBLICATION_MODE='active';
  globalThis.publicationSearchFails=true;globalThis.documentSearchCalls=[];
  try{
    const response=await POST(new Request('http://localhost/api/document-search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'test'})}));
    assert.equal(response.status,503);assert.equal((await response.json()).error.code,'PUBLICATION_READ_UNAVAILABLE');
    assert.deepEqual(globalThis.documentSearchCalls.map(call=>call[0]),['published']);
  }finally{globalThis.publicationSearchFails=false;if(previous===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=previous;}
});
