import {randomBytes,randomUUID} from 'node:crypto';

/** Real prepared assets and SQL protocol seals; no provider resources exist. */
export async function seedCorpusBuildFixture(db,{scope,documentIds=['Z-last','中文知识','emoji😀','A-first','alpha','测试🧪'],includeKnowledgeIdentity=true,knowledgeIdentityOverride}) {
 const [{PostgresDocumentPublicationStore},{PostgresPublicationAssetStore,preparePublicationAsset},{materializePublicationManifests},
  {PostgresKnowledgeConfigStore},{createDefaultKnowledgeBaseConfig},{resolveKnowledgeConfig,knowledgeConfigIdentity}]=await Promise.all([
  import('../publication-control-cas.ts'),import('../publication-asset-store.ts'),import('../publication-publisher.ts'),
  import('../../knowledge/postgres-config-store.ts'),import('../../knowledge/config-schema.ts'),import('../../knowledge/config-resolver.ts')]);
 const client={query:(sql,args)=>db.query(sql,args),async withTransaction(_label,work){await db.query('begin');try{const value=await work({query:(sql,args)=>db.query(sql,args)});await db.query('commit');return value;}catch(error){await db.query('rollback');throw error;}}};
 await db.query('insert into tenants(id,name) values($1,$1) on conflict do nothing',[scope.tenantId]);await db.query("insert into corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'integration') on conflict do nothing",[scope.tenantId,scope.corpusId]);
 const configStore=new PostgresKnowledgeConfigStore(client);let state=await configStore.getState(scope);
 if(!state.active){const config=createDefaultKnowledgeBaseConfig();config.ingestion.parserRevision='sha256:'+'1'.repeat(64);config.embedding.model='rag-publication-'+'b'.repeat(64)+':latest';config.embedding.revision='sha256:'+'c'.repeat(64);config.embedding.dimension=768;
  state=await configStore.saveDraft(scope,{expectedVersion:state.version,config,actorId:'corpus-fixture',source:'manual'});await configStore.activate(scope,{expectedVersion:state.version,draftRevision:state.draft.revision,actorId:'corpus-fixture'});}
 const env={OLLAMA_LLM_MODEL:'llama3.1',OLLAMA_EMBEDDING_MODEL:'rag-publication-'+'b'.repeat(64)+':latest',EMBEDDING_PROVIDER:'ollama',RAG_ALLOWED_LLM_MODELS:'llama3.1',RAG_ALLOWED_EMBEDDING_MODELS:'rag-publication-'+'b'.repeat(64)+':latest'};
 const knowledge=await resolveKnowledgeConfig(scope,{client,env}),control=new PostgresDocumentPublicationStore(client),assets=new PostgresPublicationAssetStore(client),docs=[];
 for(const documentId of documentIds){const source=Buffer.from('Prepared corpus '+documentId+' / '+randomUUID());const dimension=knowledge.config.embedding.dimension;
  const vector=Array.from({length:dimension},(_,i)=>[0.1,-0.2,1e-8,Math.PI,1/3,-1.23456789][i%6]);
  const prepared=preparePublicationAsset({...scope,documentId,sourceBytes:source,sourceIdentityBytes:source,originalName:documentId+'.txt',contentType:'text/plain',sourceKind:'text',
   embedding:{...knowledge.config.embedding},splitter:{name:'fixture',revision:'v1',chunkSize:500,chunkOverlap:0},
   chunks:[{chunkIndex:0,content:source.toString(),trustLevel:'external',embedding:vector,metadata:{...(includeKnowledgeIdentity?{knowledgeConfig:knowledgeIdentityOverride??knowledgeConfigIdentity(knowledge)}:{}),note:'中文😀'}}]});
  const candidate=await control.begin({...scope,documentId,idempotencyKey:randomUUID(),contentVersion:prepared.contentVersion,manifestDigest:prepared.manifestDigest,
   physicalCollection:'rag_publication_'+randomBytes(16).toString('hex'),requiredProviders:['milvus','elasticsearch']});const attempt=await control.claim(candidate,120000);await assets.stage(attempt,prepared);
  const manifests=materializePublicationManifests({...scope,enforceIsolation:true,allowedTrustLevels:['trusted','reviewed','external','quarantined']},attempt,prepared),indexName='codex-generation-seal-'+randomBytes(16).toString('hex'),indexUuid='corpus_'+randomBytes(16).toString('hex'),diagnostic='sha256:'+'d'.repeat(64);
  await db.query("insert into elasticsearch_publication_operations(operation_id,tenant_id,corpus_id,document_id,generation,revision,manifest_digest,physical_collection,content_version,index_name,owner_marker,state,index_uuid) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'bound',$12)",
   [randomUUID(),scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,prepared.manifestDigest,attempt.physicalCollection,prepared.contentVersion,indexName,randomBytes(32).toString('hex'),indexUuid]);
  for(const[provider,name,id,profile,manifest]of[['milvus',attempt.physicalCollection,(BigInt('0x'+randomBytes(7).toString('hex'))+BigInt(1)).toString(),'milvus-exclusive-strong-v1',manifests.milvusManifestJson],['elasticsearch',indexName,indexUuid,'elasticsearch-write-block-pit-v1',manifests.elasticsearchManifestJson]])
   await db.query('select rag_record_publication_seal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',[scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,attempt.physicalCollection,provider,name,id,profile,diagnostic,diagnostic,manifest]);
  await db.query('select rag_publish_document_generation($1,$2,$3,$4,$5,$6,$7,$8)',[scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,attempt.physicalCollection,prepared.manifestDigest]);
  docs.push({documentId,prepared,attempt});
 }
 return {knowledge,docs,configStore,client,env};
}
