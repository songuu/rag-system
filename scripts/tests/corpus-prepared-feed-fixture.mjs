import {randomBytes,randomUUID} from 'node:crypto';
import {seedCorpusBuildFixture} from '../../src/lib/documents/test-fixtures/corpus-build-fixture.mjs';

/** Real source construction with protocol-only SQL seals; no provider RPC. */
export async function seedPreparedFeedFixture(db,{scope,documentId='bounded-feed-document',chunks=24,preparationSettings,embeddingSettings,
  metadataFields=[{name:'category',type:'string',required:false},{name:'published',type:'boolean',required:false}],
  documentMetadata={category:'engineering',published:true},pageFactory=chunkIndex=>chunkIndex+1,
  contentFactory=chunkIndex=>'"\\'.repeat(15000)+String(chunkIndex)}) {
  const [{PostgresKnowledgeConfigStore},{createDefaultKnowledgeBaseConfig}]=await Promise.all([
    import('../../src/lib/knowledge/postgres-config-store.ts'),import('../../src/lib/knowledge/config-schema.ts')]);
  await db.query('insert into tenants(id,name) values($1,$1) on conflict do nothing',[scope.tenantId]);
  await db.query("insert into corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'integration') on conflict do nothing",[scope.tenantId,scope.corpusId]);
  const client={query:(sql,args)=>db.query(sql,args),async withTransaction(_label,work){await db.query('begin');
    try{const result=await work({query:(sql,args)=>db.query(sql,args)});await db.query('commit');return result;}
    catch(error){await db.query('rollback');throw error;}}};
  const configStore=new PostgresKnowledgeConfigStore(client),config=createDefaultKnowledgeBaseConfig();
  config.ingestion.parserRevision='sha256:'+'1'.repeat(64);config.embedding.model='rag-publication-'+'b'.repeat(64)+':latest';
  // Real T06 drills opt into the installed recipe before activating the KB.
  // Protocol-only fixtures retain their original deterministic placeholder.
  if(preparationSettings){
    if(preparationSettings.parser!=='builtin'||preparationSettings.ocrEnabled)throw Error('Preparation fixture requires the builtin no-OCR recipe.');
    Object.assign(config.ingestion,{parserRevision:preparationSettings.builtinRevision,pdfProvider:preparationSettings.pdfProvider,ocrEnabled:false});
  }
  config.embedding.revision='sha256:'+'c'.repeat(64);config.embedding.dimension=768;
  // Only the loopback Worker drill opts into its runtime-derived identity.
  if(embeddingSettings){
    if(Object.keys(embeddingSettings).sort().join(',')!=='dimension,model,revision'||embeddingSettings.model!=='rag-publication-'+'b'.repeat(64)+':latest'
      ||embeddingSettings.dimension!==768||!/^sha256:[a-f0-9]{64}$/.test(embeddingSettings.revision))throw Error('Invalid loopback fixture embedding identity.');
    Object.assign(config.embedding,embeddingSettings);
  }
  config.metadata.fields=metadataFields;
  let state=await configStore.getState(scope);
  state=await configStore.saveDraft(scope,{expectedVersion:state.version,config,actorId:'feed-fixture',source:'manual'});
  await configStore.activate(scope,{expectedVersion:state.version,draftRevision:state.draft.revision,actorId:'feed-fixture'});
  const fixture=await seedCorpusBuildFixture(db,{scope,documentIds:[]});
  const [{PostgresDocumentPublicationStore},{PostgresPublicationAssetStore,preparePublicationAsset},
    {materializePublicationManifests},{knowledgeConfigIdentity}]=await Promise.all([
    import('../../src/lib/documents/publication-control-cas.ts'),import('../../src/lib/documents/publication-asset-store.ts'),
    import('../../src/lib/documents/publication-publisher.ts'),import('../../src/lib/knowledge/config-resolver.ts')]);
  const source=Buffer.from('prepared feed fixture '+documentId),dimension=fixture.knowledge.config.embedding.dimension;
  const prepared=preparePublicationAsset({...scope,documentId,sourceBytes:source,sourceIdentityBytes:source,
    originalName:'保留引用😀.txt',contentType:'text/plain',sourceKind:'text',documentMetadata,
    embedding:{...fixture.knowledge.config.embedding},splitter:{name:'fixture',revision:'v1',chunkSize:65000,chunkOverlap:0},
    chunks:Array.from({length:chunks},(_,chunkIndex)=>({chunkIndex,content:contentFactory(chunkIndex),trustLevel:'external',
      source:'原文😀',page:pageFactory(chunkIndex),startOffset:chunkIndex*65000,endOffset:chunkIndex*65000+60000,
      embedding:Array.from({length:dimension},(_,i)=>[0.1,-0.2,1e-8,Math.PI,1/3,-1.23456789][i%6]),
      metadata:{knowledgeConfig:knowledgeConfigIdentity(fixture.knowledge),note:'私有来源 metadata 不应被展开到过滤字段'}}))});
  const control=new PostgresDocumentPublicationStore(fixture.client),assets=new PostgresPublicationAssetStore(fixture.client);
  const candidate=await control.begin({...scope,documentId,idempotencyKey:randomUUID(),contentVersion:prepared.contentVersion,
    manifestDigest:prepared.manifestDigest,physicalCollection:'rag_publication_'+randomBytes(16).toString('hex'),requiredProviders:['milvus','elasticsearch']});
  const attempt=await control.claim(candidate,120000);await assets.stage(attempt,prepared);
  const manifests=materializePublicationManifests({...scope,enforceIsolation:true,allowedTrustLevels:['trusted','reviewed','external','quarantined']},attempt,prepared);
  const indexName='codex-generation-seal-'+randomBytes(16).toString('hex'),indexUuid='feed_'+randomBytes(16).toString('hex'),diagnostic='sha256:'+'d'.repeat(64);
  await db.query("insert into elasticsearch_publication_operations(operation_id,tenant_id,corpus_id,document_id,generation,revision,manifest_digest,physical_collection,content_version,index_name,owner_marker,state,index_uuid) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'bound',$12)",
    [randomUUID(),scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,prepared.manifestDigest,attempt.physicalCollection,prepared.contentVersion,indexName,randomBytes(32).toString('hex'),indexUuid]);
  for(const[provider,name,id,profile,manifest]of[
    ['milvus',attempt.physicalCollection,(BigInt('0x'+randomBytes(7).toString('hex'))+BigInt(1)).toString(),'milvus-exclusive-strong-v1',manifests.milvusManifestJson],
    ['elasticsearch',indexName,indexUuid,'elasticsearch-write-block-pit-v1',manifests.elasticsearchManifestJson]])
    await db.query('select rag_record_publication_seal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',
      [scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,attempt.physicalCollection,provider,name,id,profile,diagnostic,diagnostic,manifest]);
  await db.query('select rag_publish_document_generation($1,$2,$3,$4,$5,$6,$7,$8)',
    [scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,attempt.physicalCollection,prepared.manifestDigest]);
  return {...fixture,docs:[{documentId,prepared,attempt,manifests}]};
}
