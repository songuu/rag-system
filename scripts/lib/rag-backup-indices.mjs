import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {assertDocumentBackupCoverage} from './rag-backup-coverage.mjs';

const PROFILE = 'rag-index-backup/v1';
const MAX_RESOURCES = 2048, MAX_ROWS = 100000, MAX_BYTES = 256 * 1024 * 1024;
const FIELDS = ['id','tenant_id','corpus_id','document_id','publication_generation','document_version','trust_level','chunk_index','content','embedding','payload_digest'];
const TRUST = ['trusted','reviewed','external','quarantined'];
const unwrap = value => value?.body ?? value;
const fail = message => { throw new Error(`RAG index recovery: ${message}`); };
const integer = value => /^(0|[1-9][0-9]*)$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : fail('invalid integer.');
const stable = value => JSON.stringify(value,(_key,v)=>v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
const digest = value => `sha256:${createHash('sha256').update(stable(value)).digest('hex')}`;
const clone = value => JSON.parse(JSON.stringify(value));
function success(result){const status=result?.status??result;if(status?.error_code!=='Success'||(status.code!==undefined&&integer(status.code)!==0))fail('Milvus operation failed.');return result;}
const safeName = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,254}$/.test(value);
const safeIndex = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,254}$/.test(value);
const safeId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\x00-\x20\x7f]/.test(value);
let helpersPromise;
function helpers(){return helpersPromise ??= Promise.all([import('../../src/lib/documents/publication-publisher.ts'),import('../../src/lib/documents/milvus-publication-generation.ts'),import('../../src/lib/elasticsearch/generation-index.ts'),import('@zilliz/milvus2-sdk-node')]).then(([publisher,milvus,es,sdk])=>({...publisher,...milvus,...es,...sdk}));}
function calls({signal,timeoutMs=30000}={}) {
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)fail('invalid RPC timeout.');
 return async work=>{
  signal?.throwIfAborted();let timer,abort;
  try{return await Promise.race([Promise.resolve().then(()=>{signal?.throwIfAborted();return work();}),new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(new Error('RAG index recovery RPC deadline exceeded; mutation outcome may be unknown.')),timeoutMs);
   abort=()=>reject(signal.reason??new Error('RAG index recovery cancelled; mutation outcome may be unknown.'));signal?.addEventListener('abort',abort,{once:true});
  })]);}finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
 };
}
const ATTEMPTS_SQL = `select a.tenant_id,a.corpus_id,a.document_id,a.generation::text,a.expected_revision::text as revision,
 h.active_generation::text,h.generation::text as head_generation,h.revision::text as head_revision,h.revoked,a.content_version,a.manifest_digest,a.physical_collection,a.required_providers,
 s.manifest_json from public.document_publication_attempts a
 join public.document_publication_heads h using(tenant_id,corpus_id,document_id)
 left join public.document_publication_assets s on (s.tenant_id,s.corpus_id,s.document_id,s.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation)
 where a.generation=h.active_generation or a.status='published' or exists(select 1 from public.document_publication_provider_seals p where
 (p.tenant_id,p.corpus_id,p.document_id,p.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation))
 order by a.tenant_id,a.corpus_id,a.document_id,a.generation limit 2049`;
async function authoritative(pgClient,rpc){
 await rpc(()=>assertDocumentBackupCoverage(pgClient));
 const orphaned=(await rpc(()=>pgClient.query(`/* rag_backup_active_head_audit */ select 1 from public.document_publication_heads h where h.active_generation is not null and not exists(select 1 from public.document_publication_attempts a join public.document_publication_assets s using(tenant_id,corpus_id,document_id,generation) where (a.tenant_id,a.corpus_id,a.document_id,a.generation)=(h.tenant_id,h.corpus_id,h.document_id,h.active_generation) and a.status='published') limit 1`))).rows;
 if(!Array.isArray(orphaned)||orphaned.length)fail('active head lacks a published attempt or canonical asset.');
 // Ordinary ready documents have mutable legacy indices that this format cannot
 // reconstruct. Do not report a complete index backup while omitting that path.
 // Raw queued uploads are deliberately absent: they are not retrieval sources.
 // Revocation clears active_generation but retains sealed history and a ready
 // asset; matching that retained pair preserves withdrawal instead of rejecting it.
 const legacy=(await rpc(()=>pgClient.query(`/* rag_backup_legacy_retrieval_audit */
 select 1 from public.document_assets d
 where (d.metadata->>'persistence_status'='ready' or exists(
   select 1 from public.elasticsearch_lexical_chunks c where
   (c.tenant_id,c.corpus_id,c.document_id)=(d.tenant_id,d.corpus_id,d.external_document_id)))
 and d.metadata->>'retrieval_enabled' is distinct from 'false'
 and coalesce(d.metadata->>'lifecycle','active')='active'
 and not exists(select 1 from public.document_publication_heads h
   join public.document_publication_attempts a on
   (a.tenant_id,a.corpus_id,a.document_id)=(h.tenant_id,h.corpus_id,h.document_id)
   and (a.generation=h.active_generation or h.revoked)
   join public.document_publication_assets s on
   (s.tenant_id,s.corpus_id,s.document_id,s.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation)
   where (h.tenant_id,h.corpus_id,h.document_id)=(d.tenant_id,d.corpus_id,d.external_document_id)
   and (a.status='published' or (h.revoked and a.status='revoked'))
   and cardinality(a.required_providers)=2 and a.required_providers @> array['milvus','elasticsearch']::text[]
   and a.content_version=d.source_hash and s.content_version=a.content_version
   and s.manifest_digest=a.manifest_digest
   and coalesce(nullif(d.metadata #>> '{document,documentVersion}',''),
     nullif(d.metadata #>> '{document,document_version}',''),d.source_hash)=a.content_version
   and exists(select 1 from public.document_publication_provider_seals p where
     (p.tenant_id,p.corpus_id,p.document_id,p.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation)
     and p.provider='milvus')
   and exists(select 1 from public.document_publication_provider_seals p where
     (p.tenant_id,p.corpus_id,p.document_id,p.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation)
     and p.provider='elasticsearch')) limit 1`))).rows;
 if(!Array.isArray(legacy)||legacy.length)fail('unsupported legacy retrieval data; this index backup supports unified paired publications only.');
 const attempts=(await rpc(()=>pgClient.query(ATTEMPTS_SQL))).rows;
 if(!Array.isArray(attempts)||attempts.length>MAX_RESOURCES)fail('retained resource capacity exceeded.');
 const output=[],h=await helpers();let count=0,bytes=0;
 for(const row of attempts){
  if(!Array.isArray(row.required_providers)||row.required_providers.length!==2||!['milvus','elasticsearch'].every(p=>row.required_providers.includes(p)))fail('only paired Milvus/Elasticsearch publications are supported; Neo4j requires a separate backup.');
  const values=[row.tenant_id,row.corpus_id,row.document_id,row.generation];
  const seals=(await rpc(()=>pgClient.query('select provider,resource_name,resource_id,provider_manifest_json from public.document_publication_provider_seals where tenant_id=$1 and corpus_id=$2 and document_id=$3 and generation=$4::bigint',values))).rows;
  const chunks=(await rpc(()=>pgClient.query('select payload from public.document_publication_asset_chunks where tenant_id=$1 and corpus_id=$2 and document_id=$3 and generation=$4::bigint order by chunk_index limit 1001',values))).rows;
  if(!Array.isArray(seals)||seals.length!==2||new Set(seals.map(s=>s.provider)).size!==2||!Array.isArray(chunks)||chunks.length<1||chunks.length>1000)fail('publication pair or canonical chunks are incomplete.');
  const identity={tenantId:row.tenant_id,corpusId:row.corpus_id,documentId:row.document_id,generation:String(row.generation),revision:String(row.revision),headGeneration:String(row.head_generation),headRevision:String(row.head_revision),activeGeneration:row.active_generation===null?null:String(row.active_generation),revoked:row.revoked,contentVersion:row.content_version,manifestDigest:row.manifest_digest};
  const original=(await rpc(()=>pgClient.query('select source_bytes,source_identity_bytes from public.document_publication_assets where tenant_id=$1 and corpus_id=$2 and document_id=$3 and generation=$4::bigint',values))).rows;
  if(!Array.isArray(original)||original.length!==1||original[0].source_bytes===null||original[0].source_identity_bytes===null)fail('publication original is unavailable.');
  const asset={...identity,manifestJson:row.manifest_json,sourceBytes:Buffer.from(original[0].source_bytes),sourceIdentityBytes:Buffer.from(original[0].source_identity_bytes),chunksJson:JSON.stringify(chunks.map(c=>c.payload))};
  const data=h.materializePublicationManifests({...identity,enforceIsolation:true,allowedTrustLevels:TRUST},identity,asset);
  const dense=seals.find(s=>s.provider==='milvus'),lexical=seals.find(s=>s.provider==='elasticsearch');
  if(!dense||!lexical||dense.provider_manifest_json!==data.milvusManifestJson||lexical.provider_manifest_json!==data.elasticsearchManifestJson||dense.resource_name!==row.physical_collection||!safeName(dense.resource_name)||!safeIndex(lexical.resource_name)||!safeId(dense.resource_id)||!safeId(lexical.resource_id))fail('provider manifest or physical identity disagrees with PostgreSQL assets.');
  count+=data.rows.length;if(count>MAX_ROWS)fail('total row capacity exceeded.');
  const esDocuments=data.lexicalDocuments.map(source=>({id:createHash('sha256').update(JSON.stringify([identity.tenantId,identity.corpusId,identity.documentId,identity.generation,source.chunk_id])).digest('hex'),source:{...source,publication_generation:identity.generation}}));
  const resource={identity,assetManifestJson:asset.manifestJson,milvus:{collectionName:dense.resource_name,collectionId:dense.resource_id,rows:data.rows,providerManifestJson:dense.provider_manifest_json},elasticsearch:{indexName:lexical.resource_name,indexUuid:lexical.resource_id,documents:esDocuments,providerManifestJson:lexical.provider_manifest_json}};
  // Enforce the aggregate byte budget while reading PostgreSQL, before keeping
  // another resource. A row-count limit alone does not bound vector JSON memory.
  bytes+=Buffer.byteLength(JSON.stringify(resource));if(bytes>MAX_BYTES)fail('index backup byte capacity exceeded.');
  output.push(resource);
 }
 return output;
}
function dataIdentity(resource){return {identity:resource.identity,assetManifestJson:resource.assetManifestJson,milvus:{rows:resource.milvus.rows,providerManifestJson:resource.milvus.providerManifestJson},elasticsearch:{documents:resource.elasticsearch.documents,providerManifestJson:resource.elasticsearch.providerManifestJson}};}
async function schemaFor(milvus,resource,rpc){
 const response=success(await rpc(()=>milvus.describeCollection({collection_name:resource.milvus.collectionName})));
 if(response.collection_name!==resource.milvus.collectionName||String(response.collectionID)!==resource.milvus.collectionId||response.schema?.name!==resource.milvus.collectionName||response.schema.enable_dynamic_field===true)fail('Milvus physical identity or schema changed.');
 const h=await helpers(),dimension=JSON.parse(resource.assetManifestJson).embedding.dimension;
 const expected=h.buildPublicationCollectionSchema(resource.milvus.collectionName,dimension),fields=response.schema.fields;
 if(!Array.isArray(fields)||fields.length!==expected.fields.length)fail('Milvus schema differs from the publication contract.');
 for(const field of expected.fields){
  const observed=fields.find(f=>f.name===field.name),type=typeof field.data_type==='number'?h.DataType[field.data_type]:field.data_type;
  const params=['max_length','dim'].filter(k=>field[k]!==undefined).map(k=>({key:k,value:String(field[k])}));
  if(!observed||observed.data_type!==type||Boolean(observed.is_primary_key)!==Boolean(field.is_primary_key)||observed.autoID===true||observed.nullable===true||stable(observed.type_params??[])!==stable(params))fail('Milvus schema differs from the publication contract.');
 }
 const result=success(await rpc(()=>milvus.describeIndex({collection_name:resource.milvus.collectionName,field_name:'embedding'})));
 if(!Array.isArray(result.index_descriptions)||result.index_descriptions.length!==1)fail('Milvus vector index is unavailable.');
 const idx=result.index_descriptions[0];if(idx.field_name!=='embedding'||!safeName(idx.index_name)||idx.state!=='Finished'||!Array.isArray(idx.params))fail('Milvus index is not Finished.');
 const params=Object.fromEntries(idx.params.map(p=>[p.key,p.value]));
 if(new Set(idx.params.map(p=>p.key)).size!==idx.params.length||!['FLAT','HNSW'].includes(params.index_type)||params.metric_type!=='COSINE'||Object.keys(params).some(k=>!['index_type','metric_type','params','M','efConstruction'].includes(k)))fail('unsupported Milvus index parameters.');
 const options=params.params?JSON.parse(params.params):{};
 for(const key of ['M','efConstruction']){if(params[key]!==undefined)options[key]=params[key];if(options[key]!==undefined)options[key]=integer(options[key]);}
 if(Object.keys(options).some(key=>!['M','efConstruction'].includes(key)))fail('unsupported Milvus build parameters.');
 if(params.index_type==='HNSW'&&(!Number.isSafeInteger(Number(options.M))||!Number.isSafeInteger(Number(options.efConstruction))))fail('incomplete HNSW index parameters.');
 return {schema:expected,indexes:[{field_name:'embedding',index_name:idx.index_name,index_type:params.index_type,metric_type:params.metric_type,params:options}]};
}
async function readDense(milvus,resource,rpc){
 const name=resource.milvus.collectionName,expected=resource.milvus.rows;
 const count=async()=>{const r=success(await rpc(()=>milvus.query({collection_name:name,consistency_level:0,filter:'',output_fields:['count(*)']})));if(!Array.isArray(r.data)||r.data.length!==1||integer(r.data[0]['count(*)'])!==expected.length)fail('Milvus complete row count mismatch.');};
 await count();const seen=new Set();
 for(let start=0;start<expected.length;start+=32){
  const batch=expected.slice(start,start+32),r=success(await rpc(()=>milvus.query({collection_name:name,consistency_level:0,filter:'id in {ids}',exprValues:{ids:batch.map(row=>row.id)},limit:32,output_fields:FIELDS})));
  if(!Array.isArray(r.data)||r.data.length!==batch.length)fail('Milvus complete readback is incomplete.');
  for(const actual of r.data){const row=batch.find(row=>row.id===actual.id);if(!row||seen.has(row.id))fail('Milvus duplicate or unexpected row.');
   const normalized={};for(const field of FIELDS)normalized[field]=field==='embedding'?actual[field]?.map?.(v=>Math.fround(v)):['publication_generation','chunk_index'].includes(field)?integer(actual[field]):actual[field];
   if(stable(normalized)!==stable(row))fail('Milvus complete payload differs from the canonical manifest.');seen.add(row.id);
  }
 }
 if(seen.size!==expected.length)fail('Milvus complete readback is incomplete.');await count();
}
async function esDescriptor(elasticsearch,resource,rpc){
 const name=resource.elasticsearch.indexName,result=unwrap(await rpc(()=>elasticsearch.indices.get({index:name,allow_no_indices:false,ignore_unavailable:false,expand_wildcards:'none'})));
 if(!result||Object.keys(result).length!==1||!result[name])fail('Elasticsearch exact index is unavailable.');
 const found=result[name];if(found.settings?.index?.uuid!==resource.elasticsearch.indexUuid||![true,'true'].includes(found.settings?.index?.blocks?.write)||!found.mappings?.properties)fail('Elasticsearch physical identity or write block changed.');
 const settings={};for(const key of ['analysis','similarity','number_of_shards','number_of_replicas'])if(found.settings.index[key]!==undefined)settings[key]=clone(found.settings.index[key]);
 return {mappings:clone(found.mappings),settings};
}
async function readLexical(elasticsearch,resource,rpc){
 let pit,primary;
 try{
  const opened=unwrap(await rpc(()=>elasticsearch.openPointInTime({index:resource.elasticsearch.indexName,keep_alive:'1m',allow_partial_search_results:false})));
  if(typeof opened.id!=='string'||!opened.id||opened._shards?.failed)fail('Elasticsearch PIT is unavailable.');pit=opened.id;
  const expected=new Map(resource.elasticsearch.documents.map(d=>[d.id,d.source])),seen=new Set();let after;
  for(;;){
   const r=unwrap(await rpc(()=>elasticsearch.search({pit:{id:pit,keep_alive:'1m'},query:{match_all:{}},size:32,track_total_hits:true,sort:[{chunk_id:'asc'},{_shard_doc:'asc'}],...(after?{search_after:after}:{})})));
   if(typeof r.pit_id==='string'&&r.pit_id)pit=r.pit_id;
   if(r.timed_out!==false||r._shards?.failed!==0||r.hits?.total?.relation!=='eq'||r.hits.total.value!==expected.size||!Array.isArray(r.hits.hits)||r.hits.hits.length>32)fail('Elasticsearch complete scan failed.');
   const hits=r.hits.hits;if(!hits.length){if(seen.size!==expected.size)fail('Elasticsearch complete scan is incomplete.');break;}
   for(const hit of hits){if(!expected.has(hit._id)||seen.has(hit._id)||stable(hit._source)!==stable(expected.get(hit._id))||!Array.isArray(hit.sort)||hit.sort.length!==2||hit.sort[0]!==hit._source.chunk_id||!Number.isSafeInteger(hit.sort[1])||hit.sort[1]<0)fail('Elasticsearch complete payload or pagination differs from the manifest.');seen.add(hit._id);}
   const next=hits.at(-1).sort;if(after&&stable(after)===stable(next))fail('Elasticsearch pagination did not advance.');after=next;
   if(seen.size>expected.size)fail('Elasticsearch complete scan exceeds expected rows.');
  }
 }catch(error){primary=error;throw error;}finally{if(pit){try{const closed=unwrap(await rpc(()=>elasticsearch.closePointInTime({id:pit})));if(closed.succeeded!==true)fail('Elasticsearch PIT cleanup failed.');}catch(error){if(!primary)throw error;Object.defineProperty(primary,'pitCleanupFailed',{value:true,configurable:true});}}}
}
/** Full logical index backup; observations do not mint or extend production seals. */
export async function snapshotPublishedIndices(input){
 const {pgClient,milvus,elasticsearch}=input,rpc=calls(input),resources=await authoritative(pgClient,rpc);let bytes=0;
 if(typeof input.beforeRead!=='function')fail('backup resource pin admission callback is required.');
 await input.beforeRead(resources.flatMap(r=>[{provider:'milvus',resourceName:r.milvus.collectionName,resourceId:r.milvus.collectionId},{provider:'elasticsearch',resourceName:r.elasticsearch.indexName,resourceId:r.elasticsearch.indexUuid}]));
 for(const r of resources){
  Object.assign(r.milvus,await schemaFor(milvus,r,rpc));Object.assign(r.elasticsearch,await esDescriptor(elasticsearch,r,rpc));
  await readDense(milvus,r,rpc);await readLexical(elasticsearch,r,rpc);
  const before=[digest(r.milvus.schema),digest(r.milvus.indexes),digest(r.elasticsearch.mappings),digest(r.elasticsearch.settings)];
  const dense=await schemaFor(milvus,r,rpc),lexical=await esDescriptor(elasticsearch,r,rpc);
  if(stable(before)!==stable([digest(dense.schema),digest(dense.indexes),digest(lexical.mappings),digest(lexical.settings)]))fail('index configuration changed during backup.');
  r.datasetDigest=digest(dataIdentity(r));bytes+=Buffer.byteLength(JSON.stringify(r));if(bytes>MAX_BYTES)fail('index backup byte capacity exceeded.');
 }
 const snapshot={profile:PROFILE,productionCapable:false,resources};snapshot.digest=digest(snapshot);if(Buffer.byteLength(JSON.stringify(snapshot))>MAX_BYTES)fail('index backup byte capacity exceeded.');return snapshot;
}
function validateSnapshot(snapshot){
 if(!snapshot||snapshot.profile!==PROFILE||snapshot.productionCapable!==false||!Array.isArray(snapshot.resources)||snapshot.resources.length>MAX_RESOURCES||Buffer.byteLength(JSON.stringify(snapshot))>MAX_BYTES)fail('invalid index backup profile or capacity.');
 const {digest:expected,...body}=snapshot;if(digest(body)!==expected)fail('index backup digest mismatch.');
 let rows=0;const collections=new Set(),indices=new Set();
 for(const r of snapshot.resources){
  if(!r?.identity||!safeName(r.milvus?.collectionName)||!safeId(r.milvus.collectionId)||!safeIndex(r.elasticsearch?.indexName)||!safeId(r.elasticsearch.indexUuid)||!Array.isArray(r.milvus.rows)||r.milvus.rows.length<1||r.milvus.rows.length>1000||!Array.isArray(r.elasticsearch.documents)||r.elasticsearch.documents.length!==r.milvus.rows.length||digest(dataIdentity(r))!==r.datasetDigest||collections.has(r.milvus.collectionName)||indices.has(r.elasticsearch.indexName))fail('invalid resource pair or dataset digest.');
  rows+=r.milvus.rows.length;if(rows>MAX_ROWS)fail('index restore row capacity exceeded.');collections.add(r.milvus.collectionName);indices.add(r.elasticsearch.indexName);
  const dimension=JSON.parse(r.assetManifestJson).embedding?.dimension;if(!Number.isSafeInteger(dimension)||dimension<1||dimension>65536||r.milvus.rows.some(row=>!Array.isArray(row.embedding)||row.embedding.length!==dimension||row.embedding.some(v=>typeof v!=='number'||!Number.isFinite(v))))fail('invalid backup vector dimension.');
  if(!Array.isArray(r.milvus.indexes)||r.milvus.indexes.length!==1||r.milvus.indexes[0].field_name!=='embedding'||!['FLAT','HNSW'].includes(r.milvus.indexes[0].index_type)||r.milvus.indexes[0].metric_type!=='COSINE'||!safeName(r.milvus.indexes[0].index_name)||!r.elasticsearch.mappings?.properties)fail('unsupported restore index configuration.');
 }
 return snapshot;
}
/** Rebind no state: verify that the restored PostgreSQL and encrypted index backup agree exactly. */
export async function verifySnapshotAgainstDatabase({pgClient,snapshot,...options}){
 validateSnapshot(snapshot);const resources=await authoritative(pgClient,calls(options));
 if(resources.length!==snapshot.resources.length||resources.some((r,i)=>digest(dataIdentity(r))!==snapshot.resources[i].datasetDigest||r.milvus.collectionName!==snapshot.resources[i].milvus.collectionName||r.milvus.collectionId!==snapshot.resources[i].milvus.collectionId||r.elasticsearch.indexName!==snapshot.resources[i].elasticsearch.indexName||r.elasticsearch.indexUuid!==snapshot.resources[i].elasticsearch.indexUuid))fail('restored PostgreSQL heads, assets or provider identities do not match this backup set.');
 return {verified:true,resources:resources.length,rows:resources.reduce((sum,r)=>sum+r.milvus.rows.length,0),digest:snapshot.digest,productionCapable:false};
}
/** Reconstructs fresh resources for offline validation only. Never rewrites heads or trusted seals. */
export async function restorePublishedIndices(input){
 const {snapshot,milvus,elasticsearch,namespace,onPlanned,onCreated,signal}=input;
 if(typeof namespace!=='string'||!/^t14a_[a-f0-9]{16}$/.test(namespace))fail('isolated restore namespace is required.');
 validateSnapshot(snapshot);if(typeof onPlanned!=='function'||typeof onCreated!=='function')fail('durable planned/created journal callbacks are required.');
 const rpc=calls(input),owner=`t14a-owner:${namespace}:${randomBytes(16).toString('hex')}`;
 const plans=snapshot.resources.map((r,i)=>({sourceCollection:r.milvus.collectionName,sourceCollectionId:r.milvus.collectionId,sourceIndex:r.elasticsearch.indexName,sourceIndexUuid:r.elasticsearch.indexUuid,collectionName:`codex_${namespace}_${i}`,indexName:`codex-${namespace.replaceAll('_','-')}-${i}`,ownerMarker:owner}));
 for(const plan of plans){const found=success(await rpc(()=>milvus.hasCollection({collection_name:plan.collectionName})));if(found.value!==false||unwrap(await rpc(()=>elasticsearch.indices.exists({index:plan.indexName})))!==false)fail('restore namespace already exists; overwrite is forbidden.');}
 await onPlanned(clone(plans));signal?.throwIfAborted();const restored=[];const h=await helpers();
 for(let i=0;i<plans.length;i++){
  const plan=plans[i],source=snapshot.resources[i],dimension=JSON.parse(source.assetManifestJson).embedding.dimension;
  success(await rpc(()=>milvus.createCollection({...h.buildPublicationCollectionSchema(plan.collectionName,dimension),description:owner})));
  const created=success(await rpc(()=>milvus.describeCollection({collection_name:plan.collectionName})));if(created.schema?.description!==owner||created.collection_name!==plan.collectionName||!safeId(String(created.collectionID)))fail('new Milvus restore ownership is unverified.');
  plan.collectionId=String(created.collectionID);await onCreated({...clone(plan),provider:'milvus'});
  const esCreated=unwrap(await rpc(()=>elasticsearch.indices.create({index:plan.indexName,mappings:{...clone(source.elasticsearch.mappings),_meta:{...clone(source.elasticsearch.mappings._meta??{}),t14aOwner:owner,productionCapable:false}},settings:clone(source.elasticsearch.settings)})));
  if(esCreated.acknowledged!==true)fail('Elasticsearch restore creation is unacknowledged; retain planned resources.');
  const found=unwrap(await rpc(()=>elasticsearch.indices.get({index:plan.indexName})))?.[plan.indexName];if(found?.mappings?._meta?.t14aOwner!==owner||!safeId(found?.settings?.index?.uuid))fail('new Elasticsearch restore ownership is unverified.');
  plan.indexUuid=found.settings.index.uuid;await onCreated({...clone(plan),provider:'elasticsearch'});
  for(let start=0;start<source.milvus.rows.length;start+=32){
   const batch=source.milvus.rows.slice(start,start+32),inserted=success(await rpc(()=>milvus.insert({collection_name:plan.collectionName,data:clone(batch)})));if(integer(inserted.insert_cnt)!==batch.length)fail('Milvus restore insert count differs.');
   const documents=source.elasticsearch.documents.slice(start,start+32),operations=documents.flatMap(d=>[{create:{_index:plan.indexName,_id:d.id}},clone(d.source)]);
   const written=unwrap(await rpc(()=>elasticsearch.bulk({operations,refresh:false})));if(written.errors!==false||!Array.isArray(written.items)||written.items.length!==documents.length||written.items.some(item=>item.create?.status!==201))fail('Elasticsearch immutable restore write failed.');
  }
  success(await rpc(()=>milvus.flushSync({collection_names:[plan.collectionName]})));
  success(await rpc(()=>milvus.createIndex({collection_name:plan.collectionName,...clone(source.milvus.indexes[0])})));
  const deadline=performance.now()+120000;
  for(;;){const state=success(await rpc(()=>milvus.describeIndex({collection_name:plan.collectionName,field_name:'embedding'}))).index_descriptions;if(Array.isArray(state)&&state.length===1&&state[0].state==='Finished')break;if(!Array.isArray(state)||state.some(s=>s.state==='Failed')||performance.now()>=deadline)fail('restored Milvus index did not finish.');await delay(100,undefined,{signal});}
  success(await rpc(()=>milvus.loadCollectionSync({collection_name:plan.collectionName})));
  const refreshed=unwrap(await rpc(()=>elasticsearch.indices.refresh({index:plan.indexName})));if(refreshed._shards?.failed!==0)fail('restored Elasticsearch refresh failed.');
  const blocked=unwrap(await rpc(()=>elasticsearch.indices.addBlock({index:plan.indexName,block:'write',allow_no_indices:false,ignore_unavailable:false,expand_wildcards:'none'})));if(blocked.acknowledged!==true)fail('Elasticsearch restore write block is unacknowledged.');
  const target={...source,milvus:{...source.milvus,collectionName:plan.collectionName,collectionId:plan.collectionId},elasticsearch:{...source.elasticsearch,indexName:plan.indexName,indexUuid:plan.indexUuid}};
  const assertConfiguration=async()=>{const dense=await schemaFor(milvus,target,rpc),lexical=await esDescriptor(elasticsearch,target,rpc);if(stable(dense.indexes)!==stable(source.milvus.indexes)||stable(lexical.mappings)!==stable({...source.elasticsearch.mappings,_meta:{...source.elasticsearch.mappings._meta,t14aOwner:owner,productionCapable:false}})||stable(lexical.settings)!==stable(source.elasticsearch.settings))fail('restored index configuration differs from the backup.');};
  await assertConfiguration();await readDense(milvus,target,rpc);await readLexical(elasticsearch,target,rpc);await assertConfiguration();
  const verificationDigest=digest({datasetDigest:source.datasetDigest,collectionId:plan.collectionId,indexUuid:plan.indexUuid});restored.push({...clone(plan),datasetDigest:source.datasetDigest,verificationDigest,verified:true,productionCapable:false});await onCreated({...clone(restored.at(-1)),provider:'pair-verified'});
 }
 return {profile:'rag-index-restore/v1',productionCapable:false,resources:restored,verificationDigest:digest(restored)};
}
