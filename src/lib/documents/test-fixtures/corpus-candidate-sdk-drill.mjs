import assert from 'node:assert/strict';
import {ConsistencyLevelEnum} from '@zilliz/milvus2-sdk-node';
import {grantCorpusCandidateReaderRole} from '../../../../scripts/migrate-postgres.mjs';
import {assertCorpusCandidateReaderPostgresCapability} from '../corpus-candidate-capability.ts';
import {PostgresCorpusCandidateReaderStore,withCorpusCandidateReaderPin,compileCorpusCandidateTombstoneFilters} from '../corpus-candidate-read.ts';

const fields=['id','shard_id','physical_generation','document_id','document_generation','chunk_index','row_digest'];
function hit(provider,row){return {provider,shardId:Number(row.shard_id),physicalGeneration:row.physical_generation,
 documentId:row.document_id,documentGeneration:row.document_generation,chunkIndex:Number(row.chunk_index),logicalChunkId:row.id,rowDigest:row.row_digest};}
function success(response){assert.equal(response.status.error_code,'Success');return response;}

/** Uses the test-owned authenticated admin clients only as read probes. This is
 * not evidence for a production read-only backend credential profile. */
export async function runCorpusCandidateSdkDrill({ctx,stack,actor,root,firstId,secondId,roleClient,strictReader}){
 const {db,scope,report}=ctx,args=[scope.tenantId,scope.corpusId];
 const statesBefore=(await db.query("select p.state,count(*)::int n from corpus_candidate_reader_pins c join publication_resource_pins p using(pin_id) group by p.state")).rows;
 const priorState=state=>statesBefore.find(r=>r.state===state)?.n??0;
 const resourceVector=(await db.query('select rag_corpus_root_resource_vector($1) v',[root.rootId])).rows[0].v;
 report.stage='candidate-five-entry-role';
 const role=await roleClient(ctx,'candidate',grantCorpusCandidateReaderRole);
 await assertCorpusCandidateReaderPostgresCapability(role.client);
 const store=new PostgresCorpusCandidateReaderStore(role.client),view=await store.readView({scope,actor,trust:['external']});
 assert.ok(view);assert.equal(view.root.rootId,root.rootId);assert.equal(view.allowedDocumentCount,2);assert.deepEqual(view.tombstones,[]);
 const filterFor=view=>Object.fromEntries(compileCorpusCandidateTombstoneFilters({store,view}).map(f=>[f.provider,f]));
 const filters=filterFor(view);
 const queryMilvus=async(f,extra='',parameters={})=>success(await stack.adminMilvus.query({collection_name:f.resourceName,
  consistency_level:ConsistencyLevelEnum.Strong,filter:f.milvus.expression+extra,exprValues:{...f.milvus.parameters,...parameters},
  output_fields:fields,limit:64,timeout:30000})).data;
 const queryEs=async(f)=>{
  const response=await stack.adminElasticsearch.search({index:f.resourceName,size:64,track_total_hits:true,_source:fields,
   query:{bool:{filter:[f.elasticsearch.query,{term:{chunk_index:0}}]}}},{maxRetries:0});
  assert.equal(response.timed_out,false);assert.equal(response._shards.failed,0);return response.hits.hits.map(h=>h._source);
 };
 const assertActiveVector=async()=>{
  const rows=(await db.query(`select c.pin_id,(select count(*)::int from publication_resource_pin_members m where m.pin_id=c.pin_id) n
   from corpus_candidate_reader_pins c join publication_resource_pins p on p.pin_id=c.pin_id
   where(c.tenant_id,c.corpus_id)=($1,$2) and p.state='active'`,args)).rows;
  assert.equal(rows.length,1);assert.equal(rows[0].n,2);
  await assert.rejects(db.query('select rag_finish_publication_reader_pin($1,$2,$3,true)',[rows[0].pin_id,...args]),e=>e.code==='42501');
 };
 let firstHit;
 report.stage='actual-provider-hits-to-canonical-projection';
 const verified=await withCorpusCandidateReaderPin({store,scope,view},async work=>{
  await assertActiveVector();
  const [dense,lexical]=await Promise.all([work.track(()=>queryMilvus(filters.milvus,' && chunk_index == {sampleIndex}',{sampleIndex:0})),work.track(()=>queryEs(filters.elasticsearch))]);
  assert.equal(dense.length,2);assert.equal(lexical.length,2);
  firstHit=hit('milvus',dense.find(r=>r.document_id===firstId));
  return work.readCandidates([firstHit,hit('elasticsearch',lexical.find(r=>r.document_id===secondId))]);
 });
 assert.deepEqual(verified.map(r=>r.content),['Root first evidence 0','共享 root evidence 0']);
 for(const value of verified){assert.equal(store.isVerifiedCandidate(value),true);assert.equal(store.isVerifiedCandidate({...value}),false);
  assert.equal(Object.hasOwn(value,'embeddingBase64'),false);assert.equal(Object.hasOwn(value,'payload'),false);
  assert.equal(value.onlineActivationAllowed,false);assert.equal(value.physicalDeletionAuthorized,false);}
 assert.equal((await db.query("select count(*)::int n from corpus_candidate_reader_pins c join publication_resource_pins p using(pin_id) where p.state='released'")).rows[0].n,priorState('released')+1);
 report.stage='controlled-test-header-withdrawal';
 const oldHead=(await db.query('select active_generation from document_publication_heads where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[...args,firstId])).rows[0];
 // Owner-only test mutation exercises freshness, not HTTP/lifecycle authorization.
 await db.query('update document_publication_heads set revoked=true,active_generation=null,generation=generation+1,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[...args,firstId]);
 const current=await store.readView({scope,actor,trust:['external']});assert.ok(current);
 assert.deepEqual(current.tombstones,[firstId]);assert.equal(current.allowedDocumentCount,1);assert.notEqual(current.viewDigest,view.viewDigest);
 await assert.rejects(store.acquireReaderPin({scope,view}));await assert.rejects(strictReader.readView({scope,actor,trust:['external']}));
 const filtered=filterFor(current);
 assert.match(filtered.milvus.milvus.expression,/document_id != \{tombstone0\}/);
 report.stage='actual-bound-tombstone-count-and-ann';
 const surviving=await withCorpusCandidateReaderPin({store,scope,view:current},async work=>{
  await assertActiveVector();
  const counts=await Promise.all([
   work.track(async()=>{const f=filtered.milvus;return Number(success(await stack.adminMilvus.query({collection_name:f.resourceName,
    consistency_level:ConsistencyLevelEnum.Strong,filter:f.milvus.expression,exprValues:f.milvus.parameters,output_fields:['count(*)'],timeout:30000})).data[0]['count(*)']);}),
   work.track(async()=>Number((await stack.adminElasticsearch.count({index:filtered.elasticsearch.resourceName,query:filtered.elasticsearch.elasticsearch.query},{maxRetries:0})).count)),
  ]);assert.deepEqual(counts,[600,600]);
  const payload=(await db.query('select payload from document_publication_asset_chunks where(tenant_id,corpus_id,document_id,generation,chunk_index)=($1,$2,$3,$4,0)',[...args,secondId,'1'])).rows[0].payload;
  const encoded=Buffer.from(payload.embeddingBase64,'base64'),vector=Array.from({length:768},(_,i)=>encoded.readFloatLE(i*4));
  const [ann,lexical]=await Promise.all([
   work.track(async()=>{const f=filtered.milvus,response=success(await stack.adminMilvus.search({collection_name:f.resourceName,data:[vector],anns_field:'embedding',limit:5,
    consistency_level:ConsistencyLevelEnum.Strong,output_fields:fields,params:{ef:64},filter:f.milvus.expression,exprValues:f.milvus.parameters,timeout:30000}));
    const rows=response.results?.length===1&&Array.isArray(response.results[0])?response.results[0]:response.results;assert.ok(Array.isArray(rows));assert.ok(rows.length>0&&rows.length<=5);return rows;}),
   work.track(()=>queryEs(filtered.elasticsearch)),
  ]);
  assert.equal(lexical.length,1);for(const r of [...ann,...lexical])assert.equal(r.document_id,secondId);
  return work.readCandidates(ann.map(r=>hit('milvus',r)));
 });
 assert.ok(surviving.every(r=>r.documentId===secondId&&r.content.startsWith('共享 root evidence ')));
 await assert.rejects(withCorpusCandidateReaderPin({store,scope,view:current},work=>work.readCandidates([firstHit])),e=>e.code==='CORPUS_CANDIDATE_CONFLICT');
 assert.equal((await db.query("select count(*)::int n from corpus_candidate_reader_pins c join publication_resource_pins p using(pin_id) where p.state='unknown'")).rows[0].n,priorState('unknown')+1);
 await db.query('update document_publication_heads set revoked=false,active_generation=$4,generation=generation+1,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[...args,firstId,oldHead.active_generation]);
 const aba=await store.readView({scope,actor,trust:['external']});assert.deepEqual(aba.tombstones,[firstId]);
 const after=await db.query('select count(*)::int n from corpus_provider_operations');assert.equal(after.rows[0].n,2);
 assert.deepEqual((await db.query('select rag_corpus_root_resource_vector($1) v',[root.rootId])).rows[0].v,resourceVector);
 assert.equal(aba.root.resourceVectorDigest,root.resourceVectorDigest);
 Object.assign(report.verified,{candidateFiveEntryRole:true,candidateWholeVectorPinned:true,actualProviderHitsCanonicalized:true,canonicalSafeOutputOnly:true,
  candidatePinSettledRelease:true,candidateLegacyFinishBlocked:true,currentTombstonePreservesOtherDocument:true,staleCandidateViewRejected:true,
  actualBackendFilteredCounts600:true,actualBoundMilvusAnnTombstones:true,actualStructuredEsTombstones:true,tombstonedCandidateRejected:true,
  candidateFailedPinUnknown:true,headerAbaCannotRestoreOldMember:true,candidateReadNoProviderWrites:true});
 report.candidate={profile:current.profile,rootId:root.rootId,tombstones:current.tombstones.length,allowedDocuments:current.allowedDocumentCount,filteredRowsPerProvider:600,
  canonicalCandidates:verified.length+surviving.length,backendCredentials:'test-owned-admin-read-probes',lifecycleChange:'controlled-test-owner-header-mutation'};
}
