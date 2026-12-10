import {enumerateDocumentBackupPairs,readDocumentBackupExpectations,parseBackupScope,copyBackupPlanData,closedBackupData,
 compareBackupStrings,stableBackupJson,backupSha,freezeBackupData} from './rag-backup-document-resources.mjs';

export const BACKUP_RESOURCE_PLAN_LIMITS=Object.freeze({resources:4608,documentResources:4096,sharedResources:512,planBytes:8*1024*1024,providerRows:7000000,sharedDescriptors:13500,descriptorBytes:16*1024*1024});
const FIELDS=['artifactId','resourceKey','layout','provider','tenantId','corpusId','backendId','backendIdentity','resourceId','resourceName','rowCount','dimension','manifestDigest','schemaDigest','bindingJson','documentProof'];
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA=/^sha256:[a-f0-9]{64}$/;
const fail=message=>{throw new Error('RAG v2 backup resource plan '+message+'.');};
const nativeKey=value=>JSON.stringify([value.provider,value.backendId,value.resourceId]);
const resourceKey=value=>backupSha(stableBackupJson([value.layout,value.provider,value.tenantId,value.corpusId,value.backendId,value.backendIdentity,value.resourceId,value.resourceName]));
const ordering=(a,b)=>compareBackupStrings(a.provider,b.provider)||compareBackupStrings(a.backendId,b.backendId)||compareBackupStrings(a.resourceId,b.resourceId);
function text(value,max){if(typeof value!=='string'||!value||value!==value.trim()||Buffer.byteLength(value)>max||/[\x00-\x1f\x7f]/.test(value))fail('identity is invalid');return value;}
function hash(value){if(typeof value!=='string'||!SHA.test(value))fail('digest is invalid');return value;}
function uuid(value){if(typeof value!=='string'||!UUID.test(value))fail('UUID is invalid');return value;}
function integer(value,min,max){if(!Number.isSafeInteger(value)||value<min||value>max)fail('row or dimension capacity is invalid');return value;}
function decimal(value,safe=false){if(typeof value!=='string'||!/^[1-9][0-9]{0,18}$/.test(value)||BigInt(value)>9223372036854775807n||safe&&!Number.isSafeInteger(Number(value)))fail('document generation or revision is invalid');return value;}
let helpersPromise;
function helpers(){return helpersPromise??=Promise.all([
 import('../../src/lib/documents/corpus-backup-protocol.ts'),import('../../src/lib/documents/corpus-provider-schema.ts'),
 import('../../src/lib/documents/corpus-build-protocol.ts'),import('../../src/lib/documents/corpus-shard-intents.ts'),
 import('../../src/lib/documents/corpus-physical-row.ts'),import('../../src/lib/documents/corpus-streamed-manifest.ts'),
 import('../../src/lib/documents/prepared-publication-chunk.ts'),import('../../src/lib/documents/corpus-provider-adapters.ts'),
]).then(modules=>Object.assign({},...modules.map(m=>({...m.default,...m}))));}

export function parseBackupResourceHeader(input){
 const value=closedBackupData(copyBackupPlanData(input,32*1024),FIELDS),scope=parseBackupScope({tenantId:value.tenantId,corpusId:value.corpusId});
 if(!/^resource-[0-9]{6}$/.test(value.artifactId)||!['document','corpus'].includes(value.layout)||!['milvus','elasticsearch'].includes(value.provider))fail('header shape is invalid');
 uuid(value.backendId);text(value.backendIdentity,256);text(value.resourceId,128);text(value.resourceName,255);hash(value.manifestDigest);hash(value.resourceKey);
 if(/\s/.test(value.resourceId)||!(value.provider==='milvus'?/^[A-Za-z_][A-Za-z0-9_]{0,254}$/:/^[a-z][a-z0-9_-]{0,254}$/).test(value.resourceName))fail('native identity is invalid');
 integer(value.rowCount,1,value.layout==='corpus'?13500:1000);integer(value.dimension,1,65536);
 if(value.layout==='corpus'){
  if(value.documentProof!==null||value.dimension!==768||typeof value.bindingJson!=='string'||Buffer.byteLength(value.bindingJson)>8192)fail('shared resource proof shape is invalid');hash(value.schemaDigest);
  const binding=copyBackupPlanData(JSON.parse(value.bindingJson),8192);
  if(binding.provider!==value.provider||binding.tenantId!==scope.tenantId||binding.corpusId!==scope.corpusId||binding.backendId!==value.backendId||binding.backendIdentity!==value.backendIdentity||binding.resourceId!==value.resourceId||binding.reservedName!==value.resourceName)fail('shared binding identity differs');
 }else{
  if(value.bindingJson!==null||value.schemaDigest!==null)fail('document resource proof shape is invalid');
  const proof=closedBackupData(value.documentProof,['documentId','generation','revision','contentVersion','providerManifestDigest','dimension']);
  text(proof.documentId,256);decimal(proof.generation,true);decimal(proof.revision);hash(proof.contentVersion);hash(proof.providerManifestDigest);
  if(proof.dimension!==value.dimension||value.rowCount*value.dimension*4>8*1024*1024)fail('document vector capacity is invalid');
 }
 if(value.resourceKey!==resourceKey(value))fail('native resource key differs');return freezeBackupData(value);
}

// A full public dump is not a scoped physical backup unless every retrieval
// lineage is covered. The supported-source profile deliberately rejects legacy,
// graph and unfinished external writers instead of producing a partial archive.
const SOURCE_AUDIT_SQL=`/* rag_v2_source_audit */ select
 current_setting('transaction_isolation')='repeatable read'
 and not exists(select 1 from public.document_publication_heads h where h.active_generation is not null and not exists(
  select 1 from public.document_publication_attempts a join public.document_publication_assets s using(tenant_id,corpus_id,document_id,generation)
  where(a.tenant_id,a.corpus_id,a.document_id,a.generation)=(h.tenant_id,h.corpus_id,h.document_id,h.active_generation) and a.status='published'))
 and not exists(select 1 from public.document_assets d where(d.metadata->>'persistence_status'='ready' or exists(select 1 from public.elasticsearch_lexical_chunks c where(c.tenant_id,c.corpus_id,c.document_id)=(d.tenant_id,d.corpus_id,d.external_document_id)))
  and d.metadata->>'retrieval_enabled' is distinct from 'false' and coalesce(d.metadata->>'lifecycle','active')='active'
  and not exists(select 1 from public.document_publication_heads h join public.document_publication_attempts a
   on(a.tenant_id,a.corpus_id,a.document_id)=(h.tenant_id,h.corpus_id,h.document_id) and(a.generation=h.active_generation or h.revoked)
   join public.document_publication_assets s on(s.tenant_id,s.corpus_id,s.document_id,s.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation)
   where(h.tenant_id,h.corpus_id,h.document_id)=(d.tenant_id,d.corpus_id,d.external_document_id)
   and(a.status='published' or(h.revoked and a.status='revoked')) and cardinality(a.required_providers)=2
   and a.required_providers @> array['milvus','elasticsearch']::text[] and a.content_version=d.source_hash
   and s.content_version=a.content_version and s.manifest_digest=a.manifest_digest
   and coalesce(nullif(d.metadata#>>'{document,documentVersion}',''),nullif(d.metadata#>>'{document,document_version}',''),d.source_hash)=a.content_version
   and exists(select 1 from public.document_publication_provider_seals p where(p.tenant_id,p.corpus_id,p.document_id,p.generation,p.provider)=(a.tenant_id,a.corpus_id,a.document_id,a.generation,'milvus'))
   and exists(select 1 from public.document_publication_provider_seals p where(p.tenant_id,p.corpus_id,p.document_id,p.generation,p.provider)=(a.tenant_id,a.corpus_id,a.document_id,a.generation,'elasticsearch'))))
 and not exists(select 1 from public.publication_resource_roots r where(r.tenant_id,r.corpus_id) is distinct from($1::text,$2::text))
 and not exists(select 1 from public.corpus_provider_operations o where(o.tenant_id,o.corpus_id) is distinct from($1::text,$2::text) or o.state<>'completed' or o.resource_id is null
  or not exists(select 1 from public.corpus_provider_trusted_seals seal join public.corpus_publication_root_shards shard on shard.seal_attempt_id=seal.seal_attempt_id
   join public.publication_resource_roots root on root.id=shard.root_id where seal.operation_id=o.operation_id and seal.provider=o.provider and root.state in('active','retained')))
 and not exists(select 1 from public.corpus_trusted_seal_attempts a where(a.tenant_id,a.corpus_id) is distinct from($1::text,$2::text) or a.state<>'sealed')
 and not exists(select 1 from public.corpus_provider_trusted_seals s where s.state<>'sealed')
 and not exists(select 1 from public.publication_operation_intents i where not exists(select 1 from public.document_publication_provider_seals s
  where(s.tenant_id,s.corpus_id,s.document_id,s.provider,s.resource_name,s.manifest_digest)=(i.tenant_id,i.corpus_id,i.document_id,'milvus',i.physical_collection,i.manifest_digest)))
 and not exists(select 1 from public.elasticsearch_publication_operations o where o.state<>'bound' or not exists(select 1 from public.document_publication_provider_seals s
  where(s.tenant_id,s.corpus_id,s.document_id,s.generation,s.provider,s.resource_name,s.resource_id,s.manifest_digest)=(o.tenant_id,o.corpus_id,o.document_id,o.generation,'elasticsearch',o.index_name,o.index_uuid,o.manifest_digest)))
 and not exists(select 1 from public.graph_active_snapshots where graph_version is not null)
 and not exists(select 1 from public.graph_snapshot_lifecycle where state<>'deleted')
 and not exists(select 1 from public.graph_build_jobs where status<>'queued') as supported`;
const SHARED_ROOT_SQL=`/* rag_v2_shared_roots */ select r.root_id::text,r.generation::text,x.state,r.root_digest,r.resource_vector_digest,
 (select jsonb_agg(p.value->>'resourceReferenceId' order by s.shard_id,case when p.value->>'provider'='milvus' then 0 else 1 end)
  from public.corpus_publication_root_shards s cross join lateral jsonb_array_elements(s.providers_json) p where s.root_id=r.root_id) resource_reference_ids
 from public.corpus_publication_roots r join public.publication_resource_roots x on x.id=r.root_id
 where(r.tenant_id,r.corpus_id) =($1,$2) and x.state in('active','retained') order by r.generation,r.root_id limit 33`;
const SHARED_PROOFS_SQL=`/* rag_v2_shared_proofs */ select distinct jsonb_build_object(
 'provider',r.provider,'shardId',s.shard_id,'physicalGeneration',s.physical_generation::text,'resourceReferenceId',r.id::text,'resourceEpoch',r.epoch::text,
 'sealAttemptId',s.seal_attempt_id::text,'operationId',j.operation_id::text,'backendId',r.backend_id::text,'backendIdentity',j.backend_identity,'resourceId',r.physical_id,'resourceName',r.resource_name,
 'rowCount',s.row_count,'manifestDigest',s.manifest_digest,'sealDigest',seal.seal_digest,'schemaDigest',seal.schema_digest,
 'bindingJson',jsonb_build_object('requestId',j.request_id::text,'tenantId',j.tenant_id,'corpusId',j.corpus_id,'buildFence',j.build_fence::text,'attemptId',j.attempt_id::text,
 'shardId',j.shard_id,'provider',j.provider,'operationId',j.operation_id::text,'physicalGeneration',j.physical_generation::text,'planDigest',j.plan_digest,'snapshotDigest',j.snapshot_digest,'indexFingerprint',j.index_fingerprint,
 'reservedName',j.reserved_name,'backendId',j.backend_id::text,'backendIdentity',j.backend_identity,'ownerMarker',j.owner_marker,'resourceId',j.resource_id)::text) proof
 from public.corpus_publication_root_shards s cross join lateral jsonb_array_elements(s.providers_json) p
 join public.publication_resources r on r.id=(p.value->>'resourceReferenceId')::uuid
 join public.corpus_provider_trusted_seals seal on seal.seal_attempt_id=s.seal_attempt_id and seal.provider=r.provider
 join public.corpus_provider_operations j on j.operation_id=seal.operation_id
 where s.root_id=any($3::uuid[]) and(j.tenant_id,j.corpus_id)=($1::text,$2::text) limit 513`;
async function verifiedSharedResources(pgClient,scope,supplied){
 const roots=(await pgClient.query(SHARED_ROOT_SQL,[scope.tenantId,scope.corpusId])).rows;
 if(!Array.isArray(roots)||roots.length>32)fail('shared root capacity exceeded');
 if(supplied===null||supplied===undefined){if(roots.length)fail('shared root inventory was omitted');return {inventory:null,resources:[]};}
 const captured=copyBackupPlanData(supplied,2*1024*1024),h=await helpers();
 const inventory=h.parseCorpusBackupPinReceipt(captured,{pinId:captured.pinId,...scope});
 const expectedRoots=inventory.roots.map(r=>({root_id:r.rootId,generation:r.generation,state:r.state,root_digest:r.rootDigest,resource_vector_digest:r.resourceVectorDigest,resource_reference_ids:r.resourceReferenceIds}));
 if(stableBackupJson(roots)!==stableBackupJson(expectedRoots))fail('fixed snapshot shared root inventory differs');
 for(const root of inventory.roots)await pgClient.query('/* rag_v2_assert_shared_root */ select public.rag_assert_corpus_backup_root($1::uuid)',[root.rootId]);
 const proofs=(await pgClient.query(SHARED_PROOFS_SQL,[scope.tenantId,scope.corpusId,inventory.roots.map(r=>r.rootId)])).rows;
 if(!Array.isArray(proofs)||proofs.length!==inventory.resources.length)fail('shared source proofs are incomplete');
 const expected=new Map(inventory.resources.map(p=>[p.resourceReferenceId,p]));
 for(const row of proofs){const proof=row.proof,prior=expected.get(proof?.resourceReferenceId);if(!prior||stableBackupJson(proof)!==stableBackupJson(prior))fail('trusted shared resource proof differs');expected.delete(proof.resourceReferenceId);}
 if(expected.size)fail('trusted shared resource proof is missing');return {inventory,resources:inventory.resources};
}
export async function buildBackupResourcePlan({pgClient,scope:rawScope,sharedInventory=null}){
 const scope=parseBackupScope(rawScope),audit=await pgClient.query(SOURCE_AUDIT_SQL,[scope.tenantId,scope.corpusId]);
 if(audit.rows.length!==1||audit.rows[0].supported!==true)fail('unsupported or uncovered source, graph or unfinished writer; a held repeatable-read snapshot is required');
 const {inventory,resources:shared}=await verifiedSharedResources(pgClient,scope,sharedInventory),documents=[];
 for await(const pair of enumerateDocumentBackupPairs({pgClient,scope}))documents.push(pair);
 const registered=(await pgClient.query(`/* rag_v2_registered_resources */ select r.id::text,r.provider,r.backend_id::text,b.backend_identity,b.verified,r.physical_id,r.resource_name,r.state
  from public.publication_resources r join public.publication_resource_backends b on(b.provider,b.backend_id)=(r.provider,r.backend_id)
  order by r.provider collate "C",r.backend_id,r.physical_id collate "C" limit 4609`)).rows;
 if(!Array.isArray(registered)||registered.length>BACKUP_RESOURCE_PLAN_LIMITS.resources)fail('registered resource capacity exceeded');
 const registry=new Map();for(const item of registered){const key=JSON.stringify([item.provider,item.resource_name,item.physical_id]);if(registry.has(key)||item.state!=='live'||item.verified!==true)fail('native resource registry is ambiguous, fenced or unverified');registry.set(key,item);}
 const output=[];
 function add(input){
  const item=registry.get(JSON.stringify([input.provider,input.resourceName,input.resourceId]));
  if(!item||item.backend_id!==input.backendId||item.backend_identity!==input.backendIdentity)fail('native registry coverage or backend identity differs');
  registry.delete(JSON.stringify([input.provider,input.resourceName,input.resourceId]));output.push(input);
 }
 for(const pair of documents)for(const provider of ['milvus','elasticsearch']){
  const seal=pair[provider],item=registry.get(JSON.stringify([provider,seal.resourceName,seal.resourceId]));if(!item)fail('document native registry is incomplete');
  add({layout:'document',provider,...scope,backendId:item.backend_id,backendIdentity:item.backend_identity,resourceId:seal.resourceId,resourceName:seal.resourceName,rowCount:pair.rowCount,dimension:pair.dimension,
   manifestDigest:pair.identity.manifestDigest,schemaDigest:null,bindingJson:null,documentProof:{...pair.documentProof,providerManifestDigest:seal.providerManifestDigest}});
 }
 for(const proof of shared)add({layout:'corpus',provider:proof.provider,...scope,backendId:proof.backendId,backendIdentity:proof.backendIdentity,resourceId:proof.resourceId,resourceName:proof.resourceName,
  rowCount:proof.rowCount,dimension:768,manifestDigest:proof.manifestDigest,schemaDigest:proof.schemaDigest,bindingJson:proof.bindingJson,documentProof:null});
 if(registry.size)fail('registered physical resources are not covered by the archive');
 if(output.length>BACKUP_RESOURCE_PLAN_LIMITS.resources||output.reduce((sum,r)=>sum+r.rowCount,0)>BACKUP_RESOURCE_PLAN_LIMITS.providerRows)fail('physical resource or total row capacity exceeded');
 output.sort(ordering);const seen=new Set(),resources=output.map((input,index)=>{
  const key=nativeKey(input);if(seen.has(key))fail('duplicate physical resource identity');seen.add(key);
  return parseBackupResourceHeader({...input,artifactId:'resource-'+String(index).padStart(6,'0'),resourceKey:resourceKey(input)});
 });
 const body={profile:'rag-backup-resource-plan/v2',scope,sharedInventoryDigest:inventory?.inventoryDigest??null,resources,archiveComplete:false,productionActivated:false,physicalDeletionAuthorized:false};
 const captured=copyBackupPlanData(body,BACKUP_RESOURCE_PLAN_LIMITS.planBytes);
 return freezeBackupData({...captured,planDigest:backupSha(stableBackupJson(captured))});
}
export async function verifyBackupResourcePlan({pgClient,scope,sharedInventory=null,expectedPlan}){
 const expected=copyBackupPlanData(expectedPlan,BACKUP_RESOURCE_PLAN_LIMITS.planBytes),actual=await buildBackupResourcePlan({pgClient,scope,sharedInventory});
 if(stableBackupJson(actual)!==stableBackupJson(expected))fail('restored complete physical plan differs');return actual;
}
export function getDocumentBackupReferences(plan){
 const captured=copyBackupPlanData(plan,BACKUP_RESOURCE_PLAN_LIMITS.planBytes);
 if(captured.profile!=='rag-backup-resource-plan/v2'||!Array.isArray(captured.resources))fail('document reference plan is invalid');
 return freezeBackupData(captured.resources.map(parseBackupResourceHeader).filter(r=>r.layout==='document').map(({provider,resourceName,resourceId})=>({provider,resourceName,resourceId})));
}

async function sharedOracleContext(pgClient,resource){
 const h=await helpers(),binding=h.parseCorpusProviderSchemaBinding(JSON.parse(resource.bindingJson),resource.provider);
 const row=(await pgClient.query(`/* rag_v2_historical_plan */ select public.rag_corpus_shard_intent_receipt(a) plan,b.embedding_json,b.knowledge_json
  from public.corpus_shard_attempts a join public.corpus_build_requests b using(tenant_id,corpus_id,request_id)
  where(a.tenant_id,a.corpus_id,a.request_id,a.build_fence)=($1,$2,$3::uuid,$4::bigint) and a.plan_sealed`,[resource.tenantId,resource.corpusId,binding.requestId,binding.buildFence])).rows;
 if(row.length!==1)fail('original shared shard plan is unavailable');
 const plan=h.parseCorpusShardIntentPlan(row[0].plan,{scope:{tenantId:resource.tenantId,corpusId:resource.corpusId},requestId:binding.requestId},binding.buildFence);
 const embedding=h.parseCorpusPhysicalEmbedding(row[0].embedding_json,plan),metadataFields=row[0].knowledge_json?.config?.metadata?.fields;
 if(!Array.isArray(metadataFields)||binding.attemptId!==plan.attemptId||binding.planDigest!==plan.planDigest||binding.snapshotDigest!==plan.snapshotDigest||binding.indexFingerprint!==plan.indexFingerprint
  ||plan.shards[binding.shardId].physicalGeneration!==binding.physicalGeneration||plan.shards[binding.shardId].chunkCount!==resource.rowCount)fail('original shared binding differs from its plan');
 const rawMembers=(await pgClient.query(`/* rag_v2_historical_members */ select member_json from public.corpus_build_members where(tenant_id,corpus_id,request_id)=($1,$2,$3::uuid) order by document_id collate "C" limit 1001`,[resource.tenantId,resource.corpusId,binding.requestId])).rows;
 if(rawMembers.length<1||rawMembers.length>1000)fail('historical member capacity exceeded');const members=rawMembers.map(row=>h.parseCorpusBuildMember(row.member_json));
 h.verifyCorpusShardIntentMembers(plan,members);
 const stream=h.createCorpusStreamedManifest({plan,members,embedding,shardId:binding.shardId,metadataFields});
 return {h,binding,plan,embedding,metadataFields,members,stream};
}
async function* sharedExpectedRows(pgClient,resource){
 const {h,binding,plan,embedding,metadataFields,members,stream}=await sharedOracleContext(pgClient,resource);let total=0,descriptorBytes=0;
 for(const member of members.filter(member=>member.shardId===binding.shardId)){
  const values=[resource.tenantId,resource.corpusId,member.documentId,member.documentGeneration];
  const assets=(await pgClient.query(`/* rag_v2_historical_asset */ select manifest_json,manifest_digest,created_at from public.document_publication_assets where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4::bigint)`,values)).rows;
  if(assets.length!==1)fail('historical prepared asset is missing');const asset=assets[0];
  if(typeof asset.manifest_json!=='string'||Buffer.byteLength(asset.manifest_json)>256*1024||asset.manifest_digest!==member.manifestDigest||backupSha(asset.manifest_json)!==member.manifestDigest)fail('historical asset manifest differs');
  const manifest=JSON.parse(asset.manifest_json);
  if(manifest.profile!=='rag-publication-asset/v1'||manifest.tenantId!==resource.tenantId||manifest.corpusId!==resource.corpusId||manifest.documentId!==member.documentId||manifest.contentVersion!==member.contentVersion||!Array.isArray(manifest.chunks)||manifest.chunks.length!==member.chunkCount)fail('historical manifest identity differs');
  const source={originalName:manifest.source?.originalName,sourceKind:manifest.source?.sourceKind,documentMetadata:manifest.source?.documentMetadata??{}};
  const date=asset.created_at instanceof Date?asset.created_at.toISOString():asset.created_at;let after=-1,memberRows=0;
  for(;;){
   const page=(await pgClient.query(`/* rag_v2_historical_chunks */ select chunk_index,payload from public.document_publication_asset_chunks where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4::bigint) and chunk_index>$5 order by chunk_index limit 32`,[...values,after])).rows;
   if(!Array.isArray(page)||page.length>32)fail('historical canonical page capacity exceeded');if(!page.length)break;
   for(const item of page){
    if(item.chunk_index!==memberRows||memberRows>=member.chunkCount||Buffer.byteLength(JSON.stringify(item.payload))>256*1024)fail('historical canonical chunk sequence or size differs');
    const descriptor=manifest.chunks[item.chunk_index];if(descriptor?.chunkIndex!==item.chunk_index||typeof descriptor.descriptorDigest!=='string')fail('historical chunk descriptor is missing');
    const decoded=h.decodePreparedPublicationChunk({payload:item.payload,chunkIndex:item.chunk_index,dimension:embedding.dimension,sourceDescriptorDigest:descriptor.descriptorDigest});
    const row=h.createCorpusPhysicalRow({plan,embedding,shardId:binding.shardId,metadataFields,row:{member,source,sourceCreatedAt:date,payload:item.payload,sourceDescriptorDigest:descriptor.descriptorDigest,logicalChunkId:h.corpusPreparedLogicalChunkId({tenantId:resource.tenantId,corpusId:resource.corpusId},member,decoded)}});
    stream.append(row);total++;memberRows++;after=item.chunk_index;
    descriptorBytes+=Buffer.byteLength(row.logicalChunkId)+Buffer.byteLength(row.rowDigest)+Buffer.byteLength(row.sourceDescriptorDigest)+32;
    if(total>BACKUP_RESOURCE_PLAN_LIMITS.sharedDescriptors||descriptorBytes>BACKUP_RESOURCE_PLAN_LIMITS.descriptorBytes)fail('historical descriptor capacity exceeded');
    yield {id:row.logicalChunkId,row:resource.provider==='milvus'?h.corpusPhysicalRowToMilvus(row):h.corpusPhysicalRowToElasticsearch(row)};
   }
  }
  if(memberRows!==member.chunkCount)fail('historical canonical member is incomplete');
 }
 const receipt=stream.finish();if(total!==resource.rowCount||receipt.manifestDigest!==resource.manifestDigest)fail('historical streamed manifest differs from the trusted seal');
}
/** Canonical rows are an oracle only. Providers must archive their independently
 * observed native rows, and must consume this iterator to its final proof. */
export async function* readBackupExpectedRows({pgClient,resource:rawResource}){
 const resource=parseBackupResourceHeader(rawResource);
 if(resource.layout==='document'){
  const expected=await readDocumentBackupExpectations({pgClient,scope:{tenantId:resource.tenantId,corpusId:resource.corpusId},documentProof:resource.documentProof,provider:resource.provider,manifestDigest:resource.manifestDigest});
  const rows=resource.provider==='milvus'?expected.milvusRows.map(row=>({id:row.id,row})):expected.elasticsearchRows;
  if(rows.length!==resource.rowCount)fail('document expected row count differs');for(const row of rows)yield row;
 }else yield*sharedExpectedRows(pgClient,resource);
}
