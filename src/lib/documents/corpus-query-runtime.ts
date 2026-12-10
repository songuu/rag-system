import {createHash} from 'node:crypto';
import {open} from 'node:fs/promises';
import {Pool} from 'pg';
import {getPostgresClient,createPostgresQueryClient,type PostgresQueryClient} from '../postgres/client';
import {getPostgresRuntimeConfig} from '../postgres/env';
import {RequestValidationError} from '../security/request-validation';
import type {RagSecurityContext} from '../security/request-context';
import type {RagRetrievalScope,RagTrustLevel} from '../security/retrieval-scope';
import type {RagEvidence} from '../rag/core/types';
import {CitationError,createCitationLocatorCodec} from '../rag/citations/locator-codec';
import {resolveKnowledgeConfig,assertKnowledgeConfigEmbedding,knowledgeConfigIdentity} from '../knowledge/config-resolver';
import {KnowledgeConfigError} from '../knowledge/config-store';
import {assertCorpusQueryReaderPostgresCapability} from './corpus-query-reader-capability';
import {PostgresCorpusCandidateReaderStore,getCorpusVerifiedCandidateDetails,CorpusCandidateError,type CorpusCandidateView} from './corpus-candidate-read';
import {parseCorpusQueryCredentialManifest,CORPUS_QUERY_CREDENTIAL_LIMITS} from './corpus-query-credentials';
import {createCorpusQueryRecallPort} from './corpus-query-provider';
import {retrieveCorpusQuery,pointCorpusQuery} from './corpus-query';
import {isIssuedCorpusQueryError} from './corpus-query-protocol';
import {createCorpusAnswerAuthority,previewCorpusDocumentCitation,type IssuedCorpusAnswerAuthority} from './corpus-query-citations';
import {resolvePublicationEmbedding} from './publication-embedding';
import {resolvePublicationMetadataFilter,publicationMetadataFilterDigest} from './publication-metadata-filter';
import {parsePublicationRetrievalPolicy,resolvePublicationRetrievalPolicy,PublicationRetrievalPolicyError} from './publication-retrieval-policy';
import {resolvePublicationReranker,rerankPublicationEvidence,PUBLICATION_RERANK_LIMITS,type PublicationRerankDiagnostics} from './publication-rerank';
import {createPublicationCandidateStage} from './publication-candidate-stages';
import type {CorpusBuildEmbedding} from './corpus-build-protocol';
import type {CorpusRootActor} from './corpus-root-protocol';
import type {PublicationSearchRuntimeInput,PublicationSearchResult,PublicationSearchObservation} from './publication-search-runtime';

export type {IssuedCorpusAnswerAuthority} from './corpus-query-citations';
export interface CorpusQueryRuntimeIdentity {
 tenantId:string;corpusId:string;allowedTrustLevels:readonly string[];viewDigest:string;rootDigest:string;
 resourceVectorDigest:string;recipeDigest:string;embedding:CorpusBuildEmbedding;
}
export function isCorpusQueryCanaryEnabled(env:NodeJS.ProcessEnv=process.env):boolean{return env.RAG_CORPUS_QUERY_MODE==='private-canary';}
function forbidden():RequestValidationError{return new RequestValidationError('CORPUS_QUERY_FORBIDDEN','共享语料验收仅允许当前工作区的 OIDC owner。',403);}
function unavailable():RequestValidationError{return new RequestValidationError('CORPUS_QUERY_UNAVAILABLE','共享语料检索暂不可用。',503);}
function admit(scope:RagRetrievalScope,security:RagSecurityContext|undefined,env:NodeJS.ProcessEnv):{security:RagSecurityContext;actor:CorpusRootActor}{
 if(!isCorpusQueryCanaryEnabled(env)||!security||security.accessMode!=='oidc'||security.role!=='owner'||!security.enforceIsolation||!scope.enforceIsolation||security.tenantId!==scope.tenantId||security.corpusId!==scope.corpusId)throw forbidden();
 return {security:Object.freeze({...security}),actor:Object.freeze({actorId:security.actorId,accessMode:'oidc',role:'owner',apiCredentialId:security.apiCredentialId??null})};
}
function safeError(error:unknown):never {
 if(error instanceof RequestValidationError||error instanceof KnowledgeConfigError||error instanceof PublicationRetrievalPolicyError||error instanceof CitationError)throw error;
 if(isIssuedCorpusQueryError(error)||error instanceof CorpusCandidateError)throw new RequestValidationError(error.code,'共享语料检索无法完成，请检查配置或稍后重试。',error.status);
 throw unavailable();
}
/** This independent seven-entry connection never inherits application credentials. */
async function withQueryDatabase<T>(env:NodeJS.ProcessEnv,work:(db:PostgresQueryClient,store:PostgresCorpusCandidateReaderStore)=>Promise<T>):Promise<T>{
 const url=env.RAG_CORPUS_QUERY_DATABASE_URL?.trim();if(!url)throw unavailable();
 const config=getPostgresRuntimeConfig({...env,DATABASE_URL:url,POSTGRES_URL:url,
  POSTGRES_SSL_MODE:env.RAG_CORPUS_QUERY_POSTGRES_SSL_MODE??'verify-full',POSTGRES_MAX_CONNECTIONS:'4',POSTGRES_CONNECTION_TIMEOUT_MS:'3000',POSTGRES_IDLE_TIMEOUT_MS:'1000'});
 let pool:Pool|undefined;
 const db=createPostgresQueryClient(config,c=>{pool=new Pool({...c,application_name:'rag-corpus-query-reader',statement_timeout:5000,query_timeout:6000});return pool;});
 try{await assertCorpusQueryReaderPostgresCapability(db);return await work(db,new PostgresCorpusCandidateReaderStore(db));}
 finally{await pool?.end();}
}
async function readManifest(env:NodeJS.ProcessEnv,signal:AbortSignal){
 const file=env.RAG_CORPUS_QUERY_CREDENTIALS_FILE?.trim();if(!file)throw unavailable();
 const handle=await open(file,'r');
 try{const maximum=CORPUS_QUERY_CREDENTIAL_LIMITS.manifestBytes;const stat=await handle.stat();if(!stat.isFile()||stat.size<1||stat.size>maximum)throw unavailable();
  const bytes=Buffer.alloc(maximum+1);let used=0;
  while(used<bytes.length){signal.throwIfAborted();const {bytesRead}=await handle.read(bytes,used,bytes.length-used,null);if(!bytesRead)break;used+=bytesRead;}
  if(used>maximum)throw unavailable();const text=bytes.subarray(0,used).toString('utf8');if(!Buffer.from(text).equals(bytes.subarray(0,used)))throw unavailable();
  return parseCorpusQueryCredentialManifest(JSON.parse(text));
 }finally{await handle.close();}
}
function freshness(env:NodeJS.ProcessEnv,view:CorpusCandidateView,actor:CorpusRootActor){
 return async(signal?:AbortSignal)=>{signal?.throwIfAborted();await withQueryDatabase(env,async(_db,store)=>{
  const current=await store.readView({scope:{tenantId:view.tenantId,corpusId:view.corpusId},actor,trust:view.trust});
  if(!current||current.viewDigest!==view.viewDigest)throw new CorpusCandidateError('CORPUS_CANDIDATE_SOURCE_CHANGED');
 });signal?.throwIfAborted();};
}
export async function searchCorpusDocuments(input:PublicationSearchRuntimeInput,env:NodeJS.ProcessEnv=process.env):Promise<{corpus:IssuedCorpusAnswerAuthority;result:PublicationSearchResult}>{
 const admitted=admit(input.scope,input.security,env),signal=AbortSignal.any([AbortSignal.timeout(30_000),...(input.signal?[input.signal]:[])]);
  let observationOpen=true;
  const observe=(value:PublicationSearchObservation)=>{if(observationOpen){try{input.onObservation?.(value);}catch{/* Optional metadata must not alter search. */}}};
  observe({kind:'embedding',executed:false});
  const interrupted=()=>observe({kind:'interruption',reason:input.signal?.aborted?'cancelled':'timed-out'});
  signal.addEventListener('abort',interrupted,{once:true});if(signal.aborted)interrupted();
 try{return await withQueryDatabase(env,async(_db,store)=>{
  signal.throwIfAborted();const app=getPostgresClient();if(!app)throw unavailable();
  const knowledge=input.knowledgeConfig??await resolveKnowledgeConfig(input.scope,{client:app,env});
  if(knowledge.scope.tenantId!==input.scope.tenantId||knowledge.scope.corpusId!==input.scope.corpusId)throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID');
  const active=knowledge.source==='active'?knowledge.config:null,topK=active?.retrieval.topK??input.topK;
  if(topK>64)throw new RequestValidationError('CORPUS_QUERY_BUDGET_EXCEEDED','共享语料最多返回 64 条证据。',422);
  const policy=active?.retrieval.policy??(input.retrievalPolicy===undefined?resolvePublicationRetrievalPolicy(env,topK):parsePublicationRetrievalPolicy(input.retrievalPolicy,topK));
  if(active&&input.retrievalPolicy!==undefined&&JSON.stringify(parsePublicationRetrievalPolicy(input.retrievalPolicy,topK))!==JSON.stringify(policy))throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
  const metadataFields=active?.metadata.fields??[],metadataFilter=resolvePublicationMetadataFilter(active?.metadata.filter??[],input.metadataFilter??[],metadataFields);
  const reranker=active?resolvePublicationReranker(active.retrieval.rerank,env):undefined;
  if(policy?.threshold?.stage==='rerank'&&!reranker)throw new PublicationRetrievalPolicyError();
  if(reranker&&topK>PUBLICATION_RERANK_LIMITS.candidates)throw new RequestValidationError('CORPUS_QUERY_BUDGET_EXCEEDED','重排最多返回 50 条证据。',422);
  const rankingLimit=reranker&&policy?Math.min(PUBLICATION_RERANK_LIMITS.candidates,Math.max(topK,policy.denseCandidateK,policy.lexicalCandidateK)):topK;
  const manifest=await readManifest(env,signal),port=createCorpusQueryRecallPort({manifest,env});
  let embeddingExecuted=false;
  // The pinned recipe applies defaults once inside the mask protocol. Passing
  // the diagnostic merged filter here would count defaults twice toward 32.
  const observed=await retrieveCorpusQuery({store,scope:{tenantId:input.scope.tenantId,corpusId:input.scope.corpusId},actor:admitted.actor,trust:input.scope.allowedTrustLevels,port,
   query:input.query,topK,rankingLimit,strategy:active?.retrieval.strategy??input.strategy,policy,metadataFilter:input.metadataFilter??[],documentId:input.documentId,fileType:input.fileType,signal,
   onView(view){if(view.root.indexFingerprint!==knowledge.indexFingerprint||view.root.configDigest!==knowledge.configDigest)throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_REINDEX_REQUIRED');assertKnowledgeConfigEmbedding(knowledge,[store.getRecipe(view).embedding]);},
   async embedding(published,query,requestedSignal){
    assertKnowledgeConfigEmbedding(knowledge,[published]);const session=await resolvePublicationEmbedding({model:published.model,revision:published.revision,dimension:published.dimension,signal:requestedSignal,scope:input.scope,...(knowledge.source==='active'?{authorizeConfiguredSource:true as const}:{})});
     if(JSON.stringify(session.config)!==JSON.stringify(published))throw unavailable();embeddingExecuted=true;
     return session.embedQuery(query,requestedSignal,()=>observe({kind:'embedding',executed:true}));
   }});
  const assertCurrent=freshness(env,observed.view,admitted.actor);
  let evidence:RagEvidence[]=observed.candidates.map(row=>{
   const c=row.candidate,details=getCorpusVerifiedCandidateDetails({store,view:observed.view,candidate:c}),rank=observed.ranking.find(r=>r.chunkId===c.logicalChunkId);
   return {id:c.logicalChunkId,tenantId:c.tenantId,corpusId:c.corpusId,documentId:c.documentId,documentVersion:c.contentVersion,content:c.content,source:c.source??c.filterMetadata.filename??c.documentId,trustLevel:c.trustLevel,laneId:'document-search',retrievalScore:row.score,
    ...(c.page===null?{}:{page:c.page}),...(c.startOffset===null?{}:{startOffset:c.startOffset}),...(c.endOffset===null?{}:{endOffset:c.endOffset}),
    metadata:{...details.metadata,chunkIndex:c.chunkIndex,totalChunks:details.member.chunkCount,publicationGeneration:c.documentGeneration,denseMatch:row.denseRank!==undefined,lexicalMatch:row.lexicalRank!==undefined,...(rank?.stages?{retrievalStages:rank.stages}:{})}};
  });
  const candidateStages=[...observed.candidateStages];let rerank:PublicationRerankDiagnostics|undefined;
  if(reranker){await assertCurrent(signal);const result=await rerankPublicationEvidence(evidence,input.query,topK,reranker,{signal,...(policy?.threshold?.stage==='rerank'?{minimumScore:policy.threshold.value}:{})});await assertCurrent(signal);evidence=result.evidence;rerank=result.diagnostics;candidateStages.push(result.candidateStage);}
  else candidateStages.push(createPublicationCandidateStage('rerank','disabled','provider-relevance',[]));
  await assertCurrent(signal);
  const corpus=createCorpusAnswerAuthority({store,view:observed.view,candidates:observed.candidates.map(r=>r.candidate),security:admitted.security,assertCurrent});
  const result:PublicationSearchResult={evidence,diagnostics:{status:'published-view',mode:'unified',viewDigest:observed.view.viewDigest,knowledgeConfig:knowledgeConfigIdentity(knowledge),candidateStages,embeddingExecuted,
   denseCandidateCount:candidateStages.find(s=>s.stage==='dense')?.totalCount??0,lexicalCandidateCount:candidateStages.find(s=>s.stage==='lexical')?.totalCount??0,...(rerank?{rerank}:{}),
   ...(metadataFilter.length?{metadataFilterDigest:publicationMetadataFilterDigest(metadataFilter,metadataFields),metadataFilterCount:metadataFilter.length}:{}),
   ...(policy?{retrievalPolicy:policy,policyDigest:'sha256:'+createHash('sha256').update(JSON.stringify(['publication-retrieval/v1',policy])).digest('hex')}:{}),
   corpus:{profile:'corpus-query/v1',rootDigest:observed.view.root.rootDigest,resourceVectorDigest:observed.view.root.resourceVectorDigest,recipeDigest:observed.view.recipeDigest,onlineActivationAllowed:false,physicalDeletionAuthorized:false,productionAuthorized:false}}};
   for(const stage of candidateStages)observe({kind:'stage',name:stage.stage,state:stage.status,elapsedMs:null,inputCount:stage.totalCount,outputCount:stage.retainedCount});
   return {corpus,result};
  });}catch(error){safeError(error);}finally{observationOpen=false;signal.removeEventListener('abort',interrupted);}
}
export async function observeCorpusQueryIdentity(input:{scope:RagRetrievalScope;security:RagSecurityContext;trust:RagTrustLevel[];signal?:AbortSignal},env:NodeJS.ProcessEnv=process.env):Promise<CorpusQueryRuntimeIdentity>{
 const {actor}=admit(input.scope,input.security,env);
 try{return await withQueryDatabase(env,async(_db,store)=>{input.signal?.throwIfAborted();const view=await store.readView({scope:{tenantId:input.scope.tenantId,corpusId:input.scope.corpusId},actor,trust:input.trust});if(!view)throw unavailable();input.signal?.throwIfAborted();
  return {tenantId:view.tenantId,corpusId:view.corpusId,allowedTrustLevels:view.trust,viewDigest:view.viewDigest,rootDigest:view.root.rootDigest,resourceVectorDigest:view.root.resourceVectorDigest,recipeDigest:view.recipeDigest,embedding:store.getRecipe(view).embedding};
 });}catch(error){safeError(error);}
}
export async function previewCorpusCitation(input:{locator:string;security:RagSecurityContext;signal?:AbortSignal},env:NodeJS.ProcessEnv=process.env){
 // Decode before opening a database or reading a backend credential manifest.
 const locator=createCitationLocatorCodec().decodeDocument(input.locator);
 if(locator.actorId!==input.security.actorId||locator.tenantId!==input.security.tenantId||locator.corpusId!==input.security.corpusId)throw new CitationError('RAG_CITATION_INVALID');
 const scope:RagRetrievalScope={tenantId:input.security.tenantId,corpusId:input.security.corpusId,enforceIsolation:true,allowedTrustLevels:[locator.trustLevel]},admitted=admit(scope,input.security,env);
 const signal=AbortSignal.any([AbortSignal.timeout(30_000),...(input.signal?[input.signal]:[])]);
 try{return await withQueryDatabase(env,async(_db,store)=>{
  const manifest=await readManifest(env,signal),port=createCorpusQueryRecallPort({manifest,env});
  const point=await pointCorpusQuery({store,scope:{tenantId:scope.tenantId,corpusId:scope.corpusId},actor:admitted.actor,trust:scope.allowedTrustLevels,port,documentId:locator.documentId,logicalChunkId:locator.chunkId,metadataFilter:[],signal});
  return previewCorpusDocumentCitation({store,view:point.view,candidate:point.candidate,locator:input.locator,security:admitted.security,signal,assertCurrent:freshness(env,point.view,admitted.actor)});
 });}catch(error){safeError(error);}
}
