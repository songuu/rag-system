import {createHash} from 'node:crypto';
import {types} from 'node:util';

export const BACKUP_DOCUMENT_LIMITS=Object.freeze({pairs:2048,rows:1000,chunkPayloadBytes:12*1024*1024,vectorBytes:8*1024*1024,manifestBytes:256*1024,providerManifestBytes:4*1024*1024});
const TRUST=['trusted','reviewed','external','quarantined'];
const SHA=/^sha256:[a-f0-9]{64}$/;
const SCOPE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const fail=message=>{throw new Error('RAG v2 backup '+message+'.');};
export const backupSha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
export const compareBackupStrings=(a,b)=>a<b?-1:a>b?1:0;

/** Data copied before an await must not execute caller accessors or toJSON.
 * This separate control-plane budget does not expand query/root DTO limits. */
export function copyBackupPlanData(value,maxBytes=8*1024*1024){
 const ancestors=new Set();let nodes=0;
 function visit(item,depth){
  if(++nodes>200000||depth>24)fail('data capacity exceeded');
  if(item===null||typeof item==='boolean')return item;
  if(typeof item==='number'){if(!Number.isFinite(item))fail('data is invalid');return item;}
  if(typeof item==='string'){if(Buffer.byteLength(item)>maxBytes||Buffer.from(item).toString('utf8')!==item)fail('text capacity or encoding is invalid');return item;}
  if(!item||typeof item!=='object'||types.isProxy(item)||ancestors.has(item)||Object.getOwnPropertySymbols(item).length)fail('data shape is invalid');
  const array=Array.isArray(item),prototype=Object.getPrototypeOf(item),descriptors=Object.getOwnPropertyDescriptors(item);
  if(array?prototype!==Array.prototype:prototype!==Object.prototype&&prototype!==null)fail('data prototype is invalid');
  ancestors.add(item);let copied;
  if(array){if(item.length>10000||Object.keys(descriptors).length!==item.length+1)fail('array capacity or shape is invalid');
   copied=Array.from({length:item.length},(_,index)=>{const d=descriptors[index];if(!d||!('value'in d)||!d.enumerable)fail('array item is invalid');return visit(d.value,depth+1);});
  }else copied=Object.fromEntries(Object.keys(descriptors).sort(compareBackupStrings).map(key=>{const d=descriptors[key];if(!('value'in d)||!d.enumerable)fail('object item is invalid');return [key,visit(d.value,depth+1)];}));
  ancestors.delete(item);return copied;
 }
 const result=visit(value,0);if(Buffer.byteLength(JSON.stringify(result))>maxBytes)fail('data byte capacity exceeded');return result;
}
export const stableBackupJson=value=>JSON.stringify(copyBackupPlanData(value));
export function freezeBackupData(value){if(value&&typeof value==='object'){for(const child of Object.values(value))freezeBackupData(child);Object.freeze(value);}return value;}
export function closedBackupData(value,fields){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==[...fields].sort().join(','))fail('data fields are invalid');return value;}
export function parseBackupScope(input){const value=closedBackupData(copyBackupPlanData(input,1024),['tenantId','corpusId']);if(!SCOPE.test(value.tenantId)||!SCOPE.test(value.corpusId)||typeof value.tenantId!=='string'||typeof value.corpusId!=='string')fail('scope is invalid');return freezeBackupData(value);}
function text(value,max){if(typeof value!=='string'||!value||value!==value.trim()||Buffer.byteLength(value)>max||/[\x00-\x1f\x7f]/.test(value))fail('document identity is invalid');return value;}
function decimal(value,safe=false){if(typeof value!=='string'||!/^[1-9][0-9]{0,18}$/.test(value)||BigInt(value)>9223372036854775807n||safe&&!Number.isSafeInteger(Number(value)))fail('document generation or revision exceeds capacity');return value;}
function hash(value){if(typeof value!=='string'||!SHA.test(value))fail('document digest is invalid');return value;}
let helpersPromise;
async function helpers(){return helpersPromise??=Promise.all([import('../../src/lib/documents/publication-publisher.ts'),import('../../src/lib/rag/eval/canonical-json.ts')]).then(modules=>Object.assign({},...modules.map(m=>({...m.default,...m}))));}
const ATTEMPTS_SQL=`/* rag_v2_document_attempts */
select a.tenant_id,a.corpus_id,a.document_id,a.generation::text,a.expected_revision::text revision,a.content_version,a.manifest_digest,a.physical_collection,a.required_providers
from public.document_publication_attempts a join public.document_publication_heads h using(tenant_id,corpus_id,document_id)
where a.generation=h.active_generation or a.status='published' or exists(select 1 from public.document_publication_provider_seals s where(s.tenant_id,s.corpus_id,s.document_id,s.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation))
order by a.tenant_id collate "C",a.corpus_id collate "C",a.document_id collate "C",a.generation limit 2049`;
function identityOf(row,scope){
 if(row.tenant_id!==scope.tenantId||row.corpus_id!==scope.corpusId)fail('scope has uncovered document resources');
 return {...scope,documentId:text(row.document_id,256),generation:decimal(String(row.generation),true),revision:decimal(String(row.revision)),contentVersion:hash(row.content_version),manifestDigest:hash(row.manifest_digest)};
}
async function readAssetMetadata(pgClient,identity){
 const values=[identity.tenantId,identity.corpusId,identity.documentId,identity.generation];
 const result=await pgClient.query(`/* rag_v2_document_asset */ select manifest_json,manifest_digest,content_version,created_at from public.document_publication_assets where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4::bigint)`,values);
 if(result.rows.length!==1)fail('document canonical asset is incomplete');const asset=result.rows[0];
 if(typeof asset.manifest_json!=='string'||Buffer.byteLength(asset.manifest_json)>BACKUP_DOCUMENT_LIMITS.manifestBytes||asset.manifest_digest!==identity.manifestDigest||asset.content_version!==identity.contentVersion||backupSha(asset.manifest_json)!==identity.manifestDigest)fail('document asset manifest differs');
 const manifest=JSON.parse(asset.manifest_json),h=await helpers();
 if(h.canonicalJson(manifest)!==asset.manifest_json||manifest.profile!=='rag-publication-asset/v1'||manifest.tenantId!==identity.tenantId||manifest.corpusId!==identity.corpusId||manifest.documentId!==identity.documentId||manifest.contentVersion!==identity.contentVersion
  ||!Array.isArray(manifest.chunks)||manifest.chunks.length<1||manifest.chunks.length>BACKUP_DOCUMENT_LIMITS.rows||!Number.isSafeInteger(manifest.embedding?.dimension)||manifest.embedding.dimension<1||manifest.embedding.dimension>65536||manifest.chunks.length*manifest.embedding.dimension*4>BACKUP_DOCUMENT_LIMITS.vectorBytes)fail('document asset shape or vector capacity is invalid');
 return {asset,manifest};
}
async function readSeals(pgClient,identity){
 const {rows}=await pgClient.query(`/* rag_v2_document_seals */ select provider,resource_name,resource_id,provider_manifest_json from public.document_publication_provider_seals where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4::bigint) order by provider collate "C"`,[identity.tenantId,identity.corpusId,identity.documentId,identity.generation]);
 if(!Array.isArray(rows)||rows.length!==2||new Set(rows.map(r=>r.provider)).size!==2||rows.some(r=>!['milvus','elasticsearch'].includes(r.provider)))fail('document provider paired seals are incomplete');
 const parsed={};for(const row of rows){
  if(typeof row.provider_manifest_json!=='string'||Buffer.byteLength(row.provider_manifest_json)>BACKUP_DOCUMENT_LIMITS.providerManifestBytes||!Array.isArray(JSON.parse(row.provider_manifest_json)))fail('document provider manifest capacity is invalid');
  const resourceName=text(row.resource_name,255),resourceId=text(row.resource_id,128);
  if(!(row.provider==='milvus'?/^[A-Za-z_][A-Za-z0-9_]{0,254}$/:/^[a-z][a-z0-9_-]{0,254}$/).test(resourceName)||/\s/.test(resourceId))fail('document native identity is invalid');
  parsed[row.provider]={resourceName,resourceId,providerManifestDigest:backupSha(row.provider_manifest_json),providerManifestJson:row.provider_manifest_json};
 }
 return parsed;
}
/** Only bounded per-generation metadata is retained by the caller. Native rows
 * are materialized later, one document at a time, solely as a readback oracle. */
export async function* enumerateDocumentBackupPairs({pgClient,scope:rawScope}){
 const scope=parseBackupScope(rawScope),{rows}=await pgClient.query(ATTEMPTS_SQL);
 if(!Array.isArray(rows)||rows.length>BACKUP_DOCUMENT_LIMITS.pairs)fail('document retained pair capacity exceeded');
 for(const row of rows){
  if(!Array.isArray(row.required_providers)||row.required_providers.length!==2||new Set(row.required_providers).size!==2||!['milvus','elasticsearch'].every(p=>row.required_providers.includes(p)))fail('unsupported document providers; paired Milvus and Elasticsearch are required');
  const identity=identityOf(row,scope),{manifest}=await readAssetMetadata(pgClient,identity),seals=await readSeals(pgClient,identity);
  if(seals.milvus.resourceName!==row.physical_collection||Object.values(seals).some(seal=>JSON.parse(seal.providerManifestJson).length!==manifest.chunks.length))fail('document paired manifest or resource identity differs');
  const documentProof={documentId:identity.documentId,generation:identity.generation,revision:identity.revision,contentVersion:identity.contentVersion,providerManifestDigest:seals.milvus.providerManifestDigest,dimension:manifest.embedding.dimension};
  yield freezeBackupData({identity,documentProof,rowCount:manifest.chunks.length,dimension:manifest.embedding.dimension,
   milvus:{resourceName:seals.milvus.resourceName,resourceId:seals.milvus.resourceId,providerManifestDigest:seals.milvus.providerManifestDigest},
   elasticsearch:{resourceName:seals.elasticsearch.resourceName,resourceId:seals.elasticsearch.resourceId,providerManifestDigest:seals.elasticsearch.providerManifestDigest}});
 }
}
export async function readDocumentBackupExpectations({pgClient,scope:rawScope,documentProof:rawProof,provider='milvus',manifestDigest}){
 const scope=parseBackupScope(rawScope),proof=closedBackupData(copyBackupPlanData(rawProof,2048),['documentId','generation','revision','contentVersion','providerManifestDigest','dimension']);
 if(!['milvus','elasticsearch'].includes(provider))fail('document provider is invalid');
 text(proof.documentId,256);decimal(proof.generation,true);decimal(proof.revision);hash(proof.contentVersion);hash(proof.providerManifestDigest);
 const values=[scope.tenantId,scope.corpusId,proof.documentId,proof.generation];
 const metadata=await pgClient.query(`/* rag_v2_document_asset */ select manifest_json,manifest_digest,content_version,created_at from public.document_publication_assets where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4::bigint)`,values);
 if(metadata.rows.length!==1)fail('document canonical asset is incomplete');
 const identity={...scope,documentId:proof.documentId,generation:proof.generation,revision:proof.revision,contentVersion:proof.contentVersion,manifestDigest:manifestDigest??metadata.rows[0].manifest_digest};
 const {asset,manifest}=await readAssetMetadata(pgClient,identity),seals=await readSeals(pgClient,identity);
 if(proof.dimension!==manifest.embedding.dimension||proof.providerManifestDigest!==seals[provider].providerManifestDigest)fail('document proof differs from the immutable asset');
 const originals=(await pgClient.query(`/* rag_v2_document_original */ select source_bytes,source_identity_bytes from public.document_publication_assets where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4::bigint)`,values)).rows;
 if(originals.length!==1||!(originals[0].source_bytes instanceof Uint8Array)||!(originals[0].source_identity_bytes instanceof Uint8Array))fail('document original is unavailable');
 const chunks=[];let after=-1,bytes=0;
 for(;;){
  const page=(await pgClient.query(`/* rag_v2_document_chunks */ select chunk_index,payload from public.document_publication_asset_chunks where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4::bigint) and chunk_index>$5 order by chunk_index limit 32`,[...values,after])).rows;
  if(!Array.isArray(page)||page.length>32)fail('document canonical page capacity exceeded');if(!page.length)break;
  for(const entry of page){if(entry.chunk_index!==chunks.length||chunks.length>=manifest.chunks.length)fail('document canonical chunk sequence differs');
   bytes+=Buffer.byteLength(JSON.stringify(entry.payload));if(bytes>BACKUP_DOCUMENT_LIMITS.chunkPayloadBytes)fail('document canonical payload capacity exceeded');
   chunks.push(entry.payload);after=entry.chunk_index;
  }
 }
 const h=await helpers(),materialized=h.materializePublicationManifests({...scope,enforceIsolation:true,allowedTrustLevels:TRUST},identity,
  {...identity,manifestJson:asset.manifest_json,sourceBytes:originals[0].source_bytes,sourceIdentityBytes:originals[0].source_identity_bytes,chunksJson:JSON.stringify(chunks)});
 if(materialized.milvusManifestJson!==seals.milvus.providerManifestJson||materialized.elasticsearchManifestJson!==seals.elasticsearch.providerManifestJson)fail('document canonical provider manifests differ');
 return {milvusRows:materialized.rows,elasticsearchRows:materialized.lexicalDocuments.map(row=>({id:createHash('sha256').update(JSON.stringify([scope.tenantId,scope.corpusId,proof.documentId,proof.generation,row.chunk_id])).digest('hex'),row:{...row,publication_generation:proof.generation}}))};
}
