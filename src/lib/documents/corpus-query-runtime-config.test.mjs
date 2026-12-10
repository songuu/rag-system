import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {registerHooks} from 'node:module';
import test from 'node:test';
const asModule=source=>({shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)});
registerHooks({resolve(s,c,next){
  if(s==='../postgres/client'&&c.parentURL?.endsWith('/corpus-query-runtime.ts'))return asModule(`export function getPostgresClient(){return {};}export function createPostgresQueryClient(){return {};}`);
  if(s==='./corpus-query-reader-capability')return asModule(`export async function assertCorpusQueryReaderPostgresCapability(){}`);
  if(s==='./corpus-candidate-read')return asModule(`export class CorpusCandidateError extends Error{}export class PostgresCorpusCandidateReaderStore{getRecipe(){return globalThis.corpusRuntimeConfigRecipe;}async readView(){return globalThis.corpusRuntimeConfigView;}}export function getCorpusVerifiedCandidateDetails(){throw new Error('No candidates in this configuration test');}`);
  if(s==='./publication-embedding')return asModule(`export async function resolvePublicationEmbedding(){return {config:globalThis.corpusRuntimeConfigRecipe.embedding,embedQuery:async(_text,_signal,onInvocation)=>{globalThis.corpusRuntimeEmbeddingCalls++;if(!globalThis.corpusRuntimeQueryCacheHit)onInvocation?.();return [1,0];}};}`);
  if(s==='./corpus-query-provider')return asModule(`export function createCorpusQueryRecallPort(){return {};}`);
  if(s==='./corpus-query')return asModule(`export async function retrieveCorpusQuery(input){globalThis.corpusRuntimeEngineInputs.push(input);input.onView(globalThis.corpusRuntimeConfigView);if(globalThis.corpusRuntimeForceEmbedding)await input.embedding(globalThis.corpusRuntimeConfigRecipe.embedding,input.query,input.signal);return {view:globalThis.corpusRuntimeConfigView,candidates:[],ranking:[],candidateStages:[],bounds:{},recipe:globalThis.corpusRuntimeConfigRecipe};}export async function pointCorpusQuery(){throw new Error('Not used');}`);
  try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}
}});
const {searchCorpusDocuments}=await import('./corpus-query-runtime.ts');
const {createDefaultKnowledgeBaseConfig,parseKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint}=await import('../knowledge/config-schema.ts');
const {resolveKnowledgeConfig}=await import('../knowledge/config-resolver.ts');
const {publicationMetadataFilterDigest}=await import('./publication-metadata-filter.ts');

test('runtime passes only request metadata to the engine while diagnostics bind eighteen defaults plus one request',async()=>{
  const directory=await mkdtemp(path.join(tmpdir(),'corpus-query-config-'));
  try{
    const file=path.join(directory,'manifest.json'),scope={tenantId:'tenant',corpusId:'corpus',enforceIsolation:true,allowedTrustLevels:['external']};
    const security={...scope,actorId:'00000000-0000-4000-8000-000000000001',role:'owner',accessMode:'oidc',requestId:'config-test'};
    const value=createDefaultKnowledgeBaseConfig();value.ingestion.parserRevision='sha256:'+'1'.repeat(64);
    value.embedding={provider:'ollama',model:'rag-publication-'+'b'.repeat(64)+':latest',revision:'sha256:'+'2'.repeat(64),dimension:768,indexSchema:'milvus-publication/v1'};
    value.retrieval.strategy='keyword';value.retrieval.topK=3;
    value.metadata.filter=Array.from({length:18},(_,i)=>({field:'filename',operator:'in',value:['legal.txt','part-'+i]}));
    const config=parseKnowledgeBaseConfig(value),active={revision:'1',config,configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config),actorId:'config-test',source:'manual',createdAt:'2026-11-20T00:00:00.000Z'};
    const knowledge=await resolveKnowledgeConfig(scope,{env:{EMBEDDING_PROVIDER:'ollama',OLLAMA_EMBEDDING_MODEL:config.embedding.model,RAG_ALLOWED_LLM_MODELS:config.answer.model,RAG_ALLOWED_EMBEDDING_MODELS:config.embedding.model},store:{getState:async()=>({version:'2',active,draft:active})}});
    globalThis.corpusRuntimeConfigRecipe={embedding:config.embedding,metadataFields:[],defaultFilter:config.metadata.filter};
    globalThis.corpusRuntimeConfigView={tenantId:scope.tenantId,corpusId:scope.corpusId,actor:{actorId:security.actorId},trust:['external'],viewDigest:'sha256:'+'3'.repeat(64),
      root:{rootId:'root',rootDigest:'sha256:'+'4'.repeat(64),resourceVectorDigest:'sha256:'+'5'.repeat(64),configDigest:knowledge.configDigest,indexFingerprint:knowledge.indexFingerprint},recipeDigest:'sha256:'+'6'.repeat(64)};
    globalThis.corpusRuntimeEngineInputs=[];globalThis.corpusRuntimeEmbeddingCalls=0;
    await writeFile(file,JSON.stringify({profile:'corpus-query-credentials/v1',profiles:[{provider:'milvus',backendId:'00000000-0000-4000-8000-000000000002',backendIdentity:'fixture',username:'query_reader',role:'query_role',resources:['rag_corpus_'+'7'.repeat(32)],passwordRef:'env:RAG_CORPUS_QUERY_PASSWORD',endpoint:{address:'127.0.0.1:19530',tls:false,caRef:null}}]}));
    const env={RAG_CORPUS_QUERY_MODE:'private-canary',RAG_CORPUS_QUERY_DATABASE_URL:'postgresql://query:unused@127.0.0.1:1/fixture',RAG_CORPUS_QUERY_POSTGRES_SSL_MODE:'disable',RAG_CORPUS_QUERY_CREDENTIALS_FILE:file};
    const request=[{field:'page_number',operator:'eq',value:2}];
    const observations=[];
    const observed=await searchCorpusDocuments({query:'corpus',strategy:'keyword',topK:3,scope,security,knowledgeConfig:knowledge,metadataFilter:request,onObservation:value=>observations.push(value)},env);
    assert.deepEqual(globalThis.corpusRuntimeEngineInputs[0].metadataFilter,request);
    assert.equal(observed.result.diagnostics.metadataFilterCount,19);
    assert.equal(observed.result.diagnostics.embeddingExecuted,false);
    assert.deepEqual(observations.filter(value=>value.kind==='embedding'),[{kind:'embedding',executed:false}]);
    assert.deepEqual(observations.find(value=>value.kind==='stage'),{kind:'stage',name:'rerank',state:'disabled',elapsedMs:null,inputCount:0,outputCount:0});
    assert.doesNotMatch(JSON.stringify(observations),/query|corpus|documentId|candidate|recipe|sha256/);
    assert.equal(observed.result.diagnostics.metadataFilterDigest,publicationMetadataFilterDigest([...config.metadata.filter,...request],[]));
    const defaultOnly=await searchCorpusDocuments({query:'corpus',strategy:'keyword',topK:3,scope,security,knowledgeConfig:knowledge},env);
    assert.deepEqual(globalThis.corpusRuntimeEngineInputs[1].metadataFilter,[]);
    assert.equal(defaultOnly.result.diagnostics.metadataFilterCount,18);
    globalThis.corpusRuntimeForceEmbedding=true;
    const embeddingObservations=[];
    const embedded=await searchCorpusDocuments({query:'corpus',strategy:'semantic',topK:3,scope,security,knowledgeConfig:knowledge,onObservation:value=>embeddingObservations.push(value)},env);
    assert.equal(embedded.result.evidence.length,0);assert.equal(embedded.result.diagnostics.embeddingExecuted,true);assert.equal(globalThis.corpusRuntimeEmbeddingCalls,1);
    assert.deepEqual(embeddingObservations.filter(value=>value.kind==='embedding'),[{kind:'embedding',executed:false},{kind:'embedding',executed:true}]);
    globalThis.corpusRuntimeQueryCacheHit=true;
    const cacheObservations=[];
    const cached=await searchCorpusDocuments({query:'corpus',strategy:'semantic',topK:3,scope,security,knowledgeConfig:knowledge,onObservation:value=>cacheObservations.push(value)},env);
    // The old diagnostic describes the engine embedding path; safe records
    // separately observe actual provider IO and must stay false on this hit.
    assert.equal(cached.result.diagnostics.embeddingExecuted,true);
    assert.deepEqual(cacheObservations.filter(value=>value.kind==='embedding'),[{kind:'embedding',executed:false}]);
  }finally{
    assert.equal(path.dirname(path.resolve(directory)),path.resolve(tmpdir()));assert.match(path.basename(directory),/^corpus-query-config-/);
    await rm(directory,{recursive:true,force:true});delete globalThis.corpusRuntimeConfigRecipe;delete globalThis.corpusRuntimeConfigView;delete globalThis.corpusRuntimeEngineInputs;delete globalThis.corpusRuntimeForceEmbedding;delete globalThis.corpusRuntimeEmbeddingCalls;delete globalThis.corpusRuntimeQueryCacheHit;
  }
});
