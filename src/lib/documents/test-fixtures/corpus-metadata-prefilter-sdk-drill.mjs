import assert from 'node:assert/strict';
import {ConsistencyLevelEnum} from '@zilliz/milvus2-sdk-node';
import {grantCorpusFilteredReaderRole} from '../../../../scripts/migrate-postgres.mjs';
import {assertCorpusFilteredReaderPostgresCapability} from '../corpus-filtered-reader-capability.ts';
import {PostgresCorpusCandidateReaderStore,withCorpusCandidateReaderPin,compileCorpusCandidateMetadataFilters} from '../corpus-candidate-read.ts';

const fields=['id','shard_id','physical_generation','document_id','document_generation','chunk_index','row_digest'];
const eq=(field,value)=>({field,operator:'eq',value});
const inside=(field,value)=>({field,operator:'in',value});
const success=r=>{assert.equal(r.status.error_code,'Success');return r;};

/** Isolated authenticated admin clients are test read probes, not production
 * query credential evidence. No provider mutation is issued by this helper. */
export async function runCorpusMetadataPrefilterSdkDrill({ctx,stack,actor,root,firstId,secondId,roleClient}){
 const {db,scope,report}=ctx;
 report.stage='metadata-prefilter-six-entry-role';
 const role=await roleClient(ctx,'filtered',grantCorpusFilteredReaderRole);await assertCorpusFilteredReaderPostgresCapability(role.client);
 const store=new PostgresCorpusCandidateReaderStore(role.client),view=await store.readView({scope,actor,trust:['external']});
 assert.equal(view.root.rootId,root.rootId);assert.equal(view.allowedDocumentCount,2);
 const vectorBefore=(await db.query('select rag_corpus_root_resource_vector($1) v',[root.rootId])).rows[0].v;
 const created=(await db.query('select document_id,created_at from document_publication_assets where(tenant_id,corpus_id)=($1,$2) and(document_id,generation) in(($3,2),($4,1))',[scope.tenantId,scope.corpusId,firstId,secondId])).rows;
 assert.equal(created.length,2);const uploaded=created.find(r=>r.document_id===firstId).created_at.toISOString();
 const cases=[
  {name:'equivalent-date',filters:[eq('released_at','2026-11-10T19:00:00-05:00')],rows:1200},
  {name:'explicit-null-not-missing',filters:[eq('nullable_label',null)],rows:600},
  {name:'null-in-not-missing',filters:[inside('nullable_label',[null,'absent'])],rows:600},
  {name:'boolean-false',filters:[eq('published',false)],rows:600},
  {name:'empty-document-mask',filters:[eq('category','absent')],rows:0},
  {name:'null-page-is-missing',filters:[eq('page_number',null)],rows:0},
  {name:'fractional-null-page-in',filters:[inside('page_number',[null,1.5,2])],rows:1},
  {name:'date-and-pages',filters:[eq('released_at','2026-11-11T00:00:00Z'),inside('page_number',[1,2])],rows:3},
  {name:'page-intersection',filters:[inside('page_number',[1,2]),eq('page_number',2)],rows:1},
  {name:'uploaded-millisecond-precision',filters:[eq('uploaded_at',uploaded.replace('Z','+00:00'))],rows:created.filter(r=>r.created_at.toISOString()===uploaded).length*600},
 ];
 let reads=0,canonical=0;const observed=[];
 for(const entry of cases){
  report.stage='metadata-prefilter-'+entry.name;
  const before=reads;
  const counts=await withCorpusCandidateReaderPin({store,scope,view},async work=>{
   const mask=await work.readFilterMask({metadataFilter:entry.filters}),compiled=compileCorpusCandidateMetadataFilters({store,mask});
   assert.equal(compiled.length,2);
   const active=(await db.query(`select c.pin_id,(select count(*)::int from publication_resource_pin_members m where m.pin_id=c.pin_id) n
    from corpus_candidate_reader_pins c join publication_resource_pins p using(pin_id) where p.state='active'`)).rows;
   assert.equal(active.length,1);assert.equal(active[0].n,2);
   const values=await Promise.all(compiled.map(filter=>filter.skip?Promise.resolve(0):work.track(async()=>{
    reads++;
    if(filter.provider==='milvus')return Number(success(await stack.adminMilvus.query({collection_name:filter.resourceName,
     consistency_level:ConsistencyLevelEnum.Strong,filter:filter.milvus.expression,exprValues:filter.milvus.parameters,output_fields:['count(*)'],timeout:30000})).data[0]['count(*)']);
    return Number((await stack.adminElasticsearch.count({index:filter.resourceName,query:filter.elasticsearch.query},{maxRetries:0})).count);
   })));
   if(entry.name==='equivalent-date'){
    const filter=compiled.find(f=>f.provider==='milvus');
    const rows=await work.track(async()=>{reads++;return success(await stack.adminMilvus.query({collection_name:filter.resourceName,
     consistency_level:ConsistencyLevelEnum.Strong,filter:filter.milvus.expression+' && chunk_index == {sampleIndex}',
     exprValues:{...filter.milvus.parameters,sampleIndex:0},output_fields:fields,limit:64,timeout:30000})).data;});
    assert.equal(rows.length,2);
    const safe=await work.readCandidates(rows.map(row=>({provider:'milvus',shardId:Number(row.shard_id),physicalGeneration:row.physical_generation,
     documentId:row.document_id,documentGeneration:row.document_generation,chunkIndex:Number(row.chunk_index),logicalChunkId:row.id,rowDigest:row.row_digest})));
    assert.deepEqual(new Set(safe.map(r=>r.documentId)),new Set([firstId,secondId]));
    for(const item of safe){assert.equal(store.isVerifiedCandidate(item),true);assert.equal(mask.documentIds.includes(item.documentId),true);assert.equal(Object.hasOwn(item,'embeddingBase64'),false);}
    canonical+=safe.length;
   }
   return values;
  });
  assert.deepEqual(counts,[entry.rows,entry.rows]);if(entry.rows===0)assert.equal(reads,before);
  observed.push({name:entry.name,rowsPerProvider:entry.rows});
 }
 assert.equal(canonical,2);
 assert.equal((await db.query('select count(*)::int n from corpus_provider_operations')).rows[0].n,2);
 assert.deepEqual((await db.query('select rag_corpus_root_resource_vector($1) v',[root.rootId])).rows[0].v,vectorBefore);
 Object.assign(report.verified,{filteredSixEntryRole:true,canonicalMetadataPrefilterBeforeRecall:true,actualEquivalentDatePrefilter:true,
  actualExplicitNullMissingPrefilter:true,actualBooleanFalsePrefilter:true,actualPageIntersectionPrefilter:true,actualUploadedAtPrecisionPrefilter:true,
  emptyMaskDispatchesNoRpc:true,filteredCandidatesCanonicalized:true,prefilterReadsNoProviderWrites:true});
 report.prefilter={profile:'corpus-candidate-filter-mask/v1',cases:observed,canonicalCandidates:canonical,backendReadProbes:reads,
  backendCredentials:'test-owned-admin-read-probes',productionQueryAdapterActivated:false};
}
