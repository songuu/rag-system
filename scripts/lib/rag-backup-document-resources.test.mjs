import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {preparePublicationAsset}=await import('../../src/lib/documents/publication-asset-store.ts');
const {materializePublicationManifests}=await import('../../src/lib/documents/publication-publisher.ts');
const {enumerateDocumentBackupPairs,readDocumentBackupExpectations}=await import('./rag-backup-document-resources.mjs');
const digest='sha256:'+'a'.repeat(64),scope={tenantId:'tenant',corpusId:'corpus'};
function fixture(){
 const identity={...scope,documentId:'document',generation:'1',revision:'1'};
 const asset=preparePublicationAsset({...identity,sourceBytes:Buffer.from('source'),sourceIdentityBytes:Buffer.from('source'),originalName:'a.txt',contentType:'text/plain',sourceKind:'text',
  embedding:{model:'model',revision:'revision',dimension:2,indexSchema:'v1'},splitter:{name:'test',revision:'1',chunkSize:100,chunkOverlap:0},chunks:[{chunkIndex:0,content:'source',trustLevel:'external',embedding:[0.25,0.5]}]});
 Object.assign(identity,{contentVersion:asset.contentVersion,manifestDigest:asset.manifestDigest});
 const materialized=materializePublicationManifests({...scope,enforceIsolation:true,allowedTrustLevels:['external']},identity,asset);
 const attempt={tenant_id:scope.tenantId,corpus_id:scope.corpusId,document_id:identity.documentId,generation:'1',revision:'1',content_version:asset.contentVersion,manifest_digest:asset.manifestDigest,
  physical_collection:'rag_publication_'+'a'.repeat(32),required_providers:['milvus','elasticsearch']};
 const seals=[{provider:'milvus',resource_name:attempt.physical_collection,resource_id:'123',provider_manifest_json:materialized.milvusManifestJson},
  {provider:'elasticsearch',resource_name:'codex-generation-seal-'+'a'.repeat(32),resource_id:'es-id',provider_manifest_json:materialized.elasticsearchManifestJson}];
 let corrupt=false;const calls=[];
 const pgClient={async query(sql,values){calls.push({sql,values});if(sql.includes('rag_v2_document_attempts'))return {rows:[structuredClone(attempt)]};
  if(sql.includes('rag_v2_document_seals'))return {rows:structuredClone(seals)};
  if(sql.includes('rag_v2_document_original'))return {rows:[{source_bytes:asset.sourceBytes,source_identity_bytes:asset.sourceIdentityBytes}]};
  if(sql.includes('rag_v2_document_asset'))return {rows:[{manifest_json:asset.manifestJson,manifest_digest:asset.manifestDigest,content_version:asset.contentVersion,created_at:new Date('2026-01-01T00:00:00Z'),source_bytes:asset.sourceBytes,source_identity_bytes:asset.sourceIdentityBytes}]};
  if(sql.includes('rag_v2_document_chunks'))return {rows:values[4]===-1?JSON.parse(asset.chunksJson).map(payload=>({chunk_index:payload.chunkIndex,payload:corrupt?{...payload,content:'tampered'}:payload})):[]};
  throw new Error('Unexpected query');}};
 return {pgClient,calls,attempt,seals,asset,materialized,corrupt(){corrupt=true;}};
}
test('document resource enumeration keeps bounded headers, including retained generations',async()=>{
 const f=fixture(),pairs=[];for await(const pair of enumerateDocumentBackupPairs({pgClient:f.pgClient,scope}))pairs.push(pair);
 assert.equal(pairs.length,1);assert.equal(pairs[0].rowCount,1);assert.equal(pairs[0].dimension,2);
 assert.equal(pairs[0].milvus.resourceId,'123');assert.equal(JSON.stringify(pairs).includes('embeddingBase64'),false);
 const expected=await readDocumentBackupExpectations({pgClient:f.pgClient,scope,documentProof:pairs[0].documentProof});
 assert.deepEqual(expected.milvusRows,f.materialized.rows);assert.equal(expected.elasticsearchRows[0].row.publication_generation,'1');
});
test('unsupported provider, foreign scope and incomplete pairs fail before native IO',async()=>{
 for(const change of [f=>{f.attempt.required_providers.push('neo4j');},f=>{f.attempt.corpus_id='other';},f=>{f.seals.pop();}]){
  const f=fixture();change(f);await assert.rejects(async()=>{for await(const pair of enumerateDocumentBackupPairs({pgClient:f.pgClient,scope}))void pair;},/backup.*(scope|paired|incomplete|unsupported)/i);
 }
});
test('canonical rows are read as bounded per-document oracles and reject tampering',async()=>{
 const f=fixture(),pairs=[];for await(const pair of enumerateDocumentBackupPairs({pgClient:f.pgClient,scope}))pairs.push(pair);
 f.corrupt();await assert.rejects(readDocumentBackupExpectations({pgClient:f.pgClient,scope,documentProof:pairs[0].documentProof}));
 assert.ok(f.calls.every(c=>!c.sql.includes('document_assets')&&!c.sql.includes('active_generation=')));
});
test('malformed scope and credential-like extra document proof fields are rejected',async()=>{
 const f=fixture();await assert.rejects(async()=>{for await(const pair of enumerateDocumentBackupPairs({pgClient:f.pgClient,scope:{...scope,secret:'private'}}))void pair;});
 await assert.rejects(readDocumentBackupExpectations({pgClient:f.pgClient,scope,documentProof:{documentId:'d',generation:'1',revision:'1',contentVersion:digest,providerManifestDigest:digest,dimension:2,password:'private'}}));
});
