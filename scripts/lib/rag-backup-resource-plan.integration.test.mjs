import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
import {withCorpusRootFixture} from '../tests/corpus-root-fixture.mjs';
import {buildBackupResourcePlan,readBackupExpectedRows,verifyBackupResourcePlan,getDocumentBackupReferences} from './rag-backup-resource-plan.mjs';
const enabled=process.env.T08_CORPUS_BACKUP_V2_METADATA_ALLOW_LOCAL_DRILL==='1';

test('mixed snapshot plan reads retained canonical generations without current feed or tombstone filtering',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 const {createCorpusStreamedManifest}=await import('../../src/lib/documents/corpus-streamed-manifest.ts');
 const {createCorpusPhysicalRow}=await import('../../src/lib/documents/corpus-physical-row.ts');
 const firstInput=await ctx.newLease(),selections=[];
 const members=(await ctx.db.query('select member_json from corpus_build_members where(tenant_id,corpus_id,request_id)=($1,$2,$3) order by document_id collate "C"',
  [ctx.scope.tenantId,ctx.scope.corpusId,firstInput.requestId])).rows.map(row=>row.member_json);
 const build=(await ctx.db.query('select embedding_json,knowledge_json from corpus_build_requests where(tenant_id,corpus_id,request_id)=($1,$2,$3)',
  [ctx.scope.tenantId,ctx.scope.corpusId,firstInput.requestId])).rows[0];
 for(const shard of firstInput.plan.shards.filter(s=>s.chunkCount>0)){
  const stream=createCorpusStreamedManifest({plan:firstInput.plan,members,embedding:build.embedding_json,shardId:shard.shardId,metadataFields:build.knowledge_json.config.metadata.fields});
  let cursor=null;do{
   const page=(await ctx.operator.query('select rag_read_corpus_prepared_feed($1,$2,$3,$4,$5,$6,$7,$8) result',
    [firstInput.requestId,ctx.scope.tenantId,ctx.scope.corpusId,firstInput.token,firstInput.fence,shard.shardId,32,cursor])).rows[0].result;
   for(const row of page.rows)stream.append(createCorpusPhysicalRow({plan:firstInput.plan,embedding:build.embedding_json,shardId:shard.shardId,row,metadataFields:build.knowledge_json.config.metadata.fields}));
   cursor=page.nextCursor;
  }while(cursor);
  const expected=stream.finish(),attempt={input:{...firstInput,shardId:shard.shardId},secret:randomUUID()};
  await ctx.action(attempt.input,attempt.secret,'open',ctx.openBody);
  for(const provider of ['milvus','elasticsearch']){await ctx.provision(attempt,provider);const operation=await ctx.completeWriter(attempt,provider);await ctx.drain(attempt,provider,operation.resourceId);await ctx.retire(attempt,provider);}
  const body={...await ctx.sealBody(attempt),manifestDigest:expected.manifestDigest};
  const sealed=await ctx.action(attempt.input,attempt.secret,'seal',body);
  selections.push({shardId:shard.shardId,kind:'seal',sealAttemptId:sealed.attempt.sealAttemptId});
 }
 const first=await ctx.seedPublishedRoot({input:firstInput,selections}),input=await ctx.newLease();
 const second=await ctx.seedPublishedRoot({input,selections:input.plan.shards.filter(s=>s.chunkCount>0).map(s=>({shardId:s.shardId,kind:'reuse',fromRootId:first.root.rootId}))});
 const pinId=randomUUID(),secret=randomUUID();
 const receipt=(await ctx.db.query('select public.rag_acquire_corpus_backup_pin($1,$2,$3,$4,$5) result',[pinId,secret,ctx.scope.tenantId,ctx.scope.corpusId,ctx.actor])).rows[0].result;
 // Synthetic SQL source seals are explicit fixture facts. Register their IDs
 // only for this metadata drill; this does not assert native resources exist.
 await ctx.db.query(`insert into public.publication_resources(provider,backend_id,physical_id,resource_name)
  select s.provider,b.backend_id,s.resource_id,s.resource_name from public.document_publication_provider_seals s join public.publication_resource_backends b using(provider)
  on conflict(provider,backend_id,physical_id) do nothing`);
 await ctx.db.query('update public.document_publication_heads set revoked=true,active_generation=null,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',
  [ctx.scope.tenantId,ctx.scope.corpusId,ctx.fixture.docs[0].documentId]);
 await ctx.db.query('begin isolation level repeatable read');
 try{
  const plan=await buildBackupResourcePlan({pgClient:ctx.db,scope:ctx.scope,sharedInventory:receipt});
  assert.equal(plan.resources.filter(r=>r.layout==='corpus').length,first.root.shards.length*2);
  assert.equal(getDocumentBackupReferences(plan).length,ctx.fixture.docs.length*2);
  const rows=new Map();
  for(const resource of plan.resources){let count=0;for await(const expected of readBackupExpectedRows({pgClient:ctx.db,resource})){assert.equal(typeof expected.id,'string');assert.ok(expected.row);count++;}
   assert.equal(count,resource.rowCount);rows.set(resource.resourceKey,count);
  }
  assert.equal(receipt.roots.length,2);assert.equal(second.root.shards.every(s=>s.reusedFromRootId===first.root.rootId),true);
  await verifyBackupResourcePlan({pgClient:ctx.db,scope:ctx.scope,sharedInventory:receipt,expectedPlan:plan});
  for(const mutation of [async()=>ctx.db.query(`insert into publication_operation_intents(operation_id,tenant_id,corpus_id,document_id,content_version,manifest_digest,physical_collection)
    values($1,$2,$3,'unfinished','sha256:'||repeat('a',64),'sha256:'||repeat('b',64),$4)`,[randomUUID(),ctx.scope.tenantId,ctx.scope.corpusId,'rag_publication_'+randomUUID().replaceAll('-','')]),
   // A durable completed dispatcher ACK can exist before trusted registration
   // or root publication. Its unregistered native target is still coverage.
   async()=>ctx.db.query(`insert into corpus_provider_operations select(jsonb_populate_record(null::corpus_provider_operations,to_jsonb(o)||jsonb_build_object(
    'operation_id',i.milvus_operation_id,'request_id',i.request_id,'build_fence',i.build_fence,'shard_id',i.shard_id,'attempt_id',a.attempt_id,
    'physical_generation',i.physical_generation,'plan_digest',a.plan_digest,'snapshot_digest',a.snapshot_digest,'index_fingerprint',a.index_fingerprint,
    'reserved_name',i.milvus_reserved_name,'publisher_pin_id',$2::uuid,'resource_id','999999999'))).* from corpus_shard_intents i
    join corpus_shard_attempts a using(tenant_id,corpus_id,request_id,build_fence) join corpus_provider_operations o on o.shard_id=i.shard_id and o.provider='milvus'
    where i.request_id=$1::uuid and i.chunk_count>0 limit 1`,[input.requestId,randomUUID()]),
   async()=>ctx.db.query("insert into graph_snapshot_lifecycle(tenant_id,corpus_id,graph_version) values($1,$2,'unfinished-graph')",[ctx.scope.tenantId,ctx.scope.corpusId])]){
   await ctx.db.query('savepoint unsupported_source');await mutation();
   await assert.rejects(buildBackupResourcePlan({pgClient:ctx.db,scope:ctx.scope,sharedInventory:receipt}),/unsupported|uncovered/);
   await ctx.db.query('rollback to savepoint unsupported_source');await ctx.db.query('release savepoint unsupported_source');
  }
  ctx.report.profile='t08-corpus-backup-v2-metadata-pg/v1';ctx.report.verified={mixedDocumentAndShared:true,retainedOriginalGenerations:true,currentRevocationDoesNotErasePhysicalRows:true,fullImmutableManifestOracle:true,completePhysicalPlanRecomputed:true,unknownDocumentIntentRejected:true,unregisteredCompletedSharedOperationRejected:true,unpublishedGraphRejected:true,providerCallsZero:true};
 }finally{await ctx.db.query('rollback');}
},{chunks:2}));
