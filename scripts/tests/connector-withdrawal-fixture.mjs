import {randomUUID,randomBytes} from 'node:crypto';

/** Synthetic SQL seals only. No connector, model or backend RPC is performed. */
export async function stageConnectorPublication(db,scope,documentId,bytes,embedding,{published=true}={}){
 const [{PostgresDocumentPublicationStore},{preparePublicationAsset,PostgresPublicationAssetStore},{materializePublicationManifests}]=await Promise.all([
  import('../../src/lib/documents/publication-control.ts'),import('../../src/lib/documents/publication-asset-store.ts'),import('../../src/lib/documents/publication-publisher.ts')]);
 const s={...scope,documentId},control=new PostgresDocumentPublicationStore(db);
 const asset=preparePublicationAsset({...s,sourceBytes:bytes,sourceIdentityBytes:bytes,originalName:'connector.txt',contentType:'text/plain',sourceKind:'text',
  embedding:{...embedding,revision:embedding.revision??'synthetic-fixture'},splitter:{name:'fixture',revision:'1',chunkSize:500,chunkOverlap:0},
  chunks:[{chunkIndex:0,content:bytes.toString(),trustLevel:'external',embedding:Array(embedding.dimension).fill(1)}]});
 const candidate=await control.begin({...s,idempotencyKey:randomUUID(),contentVersion:asset.contentVersion,manifestDigest:asset.manifestDigest,
  physicalCollection:'codex_connector_'+randomBytes(12).toString('hex'),requiredProviders:['milvus','elasticsearch']});
 const attempt=await control.claim(candidate,60000);await new PostgresPublicationAssetStore(db).stage(attempt,asset);
 if(published){
  const manifests=materializePublicationManifests(scope,attempt,asset),indexName='codex-generation-seal-'+randomBytes(16).toString('hex'),indexUuid='fixture_'+randomBytes(12).toString('hex');
  const marker='a'.repeat(64),digest='sha256:'+'b'.repeat(64),collectionId=(BigInt('0x'+randomBytes(7).toString('hex'))+1n).toString();
  await db.query(`insert into elasticsearch_publication_operations(operation_id,tenant_id,corpus_id,document_id,generation,revision,manifest_digest,physical_collection,content_version,index_name,owner_marker,state,index_uuid)
   values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'bound',$12)`,[randomUUID(),s.tenantId,s.corpusId,documentId,attempt.generation,attempt.revision,asset.manifestDigest,attempt.physicalCollection,asset.contentVersion,indexName,marker,indexUuid]);
  for(const [provider,name,id,profile,manifest] of [['milvus',attempt.physicalCollection,collectionId,'milvus-exclusive-strong-v1',manifests.milvusManifestJson],['elasticsearch',indexName,indexUuid,'elasticsearch-write-block-pit-v1',manifests.elasticsearchManifestJson]]){
   await db.query('select rag_record_publication_seal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',[s.tenantId,s.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,attempt.physicalCollection,provider,name,id,profile,digest,digest,manifest]);
  }
  await db.query('select rag_publish_document_generation($1,$2,$3,$4,$5,$6,$7,$8)',[s.tenantId,s.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,attempt.physicalCollection,asset.manifestDigest]);
 }else{
  await db.query(`insert into document_assets(tenant_id,corpus_id,external_document_id,original_name,content_type,source_hash,metadata)
   values($1,$2,$3,'connector.txt','text/plain',$4,$5::jsonb)`,[scope.tenantId,scope.corpusId,documentId,asset.contentVersion,
   JSON.stringify({source_kind:'text',persistence_status:'ready',document:{trustLevel:'external'}})]);
 }
 const headRevision=(await db.query('select revision::text from document_publication_heads where tenant_id=$1 and corpus_id=$2 and document_id=$3',[scope.tenantId,scope.corpusId,documentId])).rows[0].revision;
 return {asset,attempt,control,headRevision};
}
