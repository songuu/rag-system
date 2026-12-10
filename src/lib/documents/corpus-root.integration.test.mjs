import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import pg from 'pg';
import {ConsistencyLevelEnum} from '@zilliz/milvus2-sdk-node';
import {withCorpusSealSandbox} from '../../../deploy/publication-sandbox/corpus-seal-sandbox.mjs';
import {withCorpusProviderDispatchFixture} from '../../../scripts/tests/corpus-provider-dispatch-fixture.mjs';
import {seedPreparedFeedFixture} from '../../../scripts/tests/corpus-prepared-feed-fixture.mjs';
import {grantCorpusTrustedSealCoordinatorRole,grantCorpusRootPublisherRole,grantCorpusSharedReaderRole} from '../../../scripts/migrate-postgres.mjs';
import {createCorpusRootCommitProxy} from './test-fixtures/corpus-root-commit-proxy.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {TrustedCorpusSealService}=await import('./corpus-trusted-seal-service.ts');
const {corpusBuildShardId}=await import('./corpus-build-protocol.ts');
const {PostgresCorpusRootPublicationStore}=await import('./corpus-root-publication.ts');
const {PostgresCorpusRootReaderStore,withCorpusRootReaderPin}=await import('./corpus-root-view.ts');
const {assertCorpusRootPublisherPostgresCapability,assertCorpusSharedReaderPostgresCapability}=await import('./corpus-root-capability.ts');

const prefilterEnabled=process.env.T08_METADATA_PREFILTER_LOCAL_DRILL==='1';
const candidateEnabled=process.env.T08_CANDIDATE_LOCAL_DRILL==='1'||prefilterEnabled;
const prefilterMetadataFields=[{name:'category',type:'string',required:false},{name:'published',type:'boolean',required:false},
 {name:'released_at',type:'date',required:false},{name:'nullable_label',type:'string',required:false}];
const enabled=process.env.T08_ROOT_CAS_LOCAL_DRILL==='1'||candidateEnabled;
const narrow=o=>({host:o.host,port:o.port,database:o.database,user:o.user,password:o.password});
async function roleClient(ctx,label,grant){
 const role='root_'+label+'_'+randomBytes(8).toString('hex'),password=randomBytes(32).toString('hex');
 await ctx.db.query(`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);
 await grant(ctx.db,role);const config={...narrow(ctx.options),user:role,password};
 const client=new pg.Client({...config,connectionTimeoutMillis:3000,statement_timeout:30000});
 // Test-owned wire disconnects must be observed as adapter errors, never as an
 // unhandled idle-client event outside the assertion being exercised.
 client.on('error',()=>{});ctx.addClient(client);await client.connect();return {client,config,role};
}

test('authenticated SDK seals feed an atomic root CAS, complete-vector reader pin and unchanged-shard reuse',
 {skip:!enabled,timeout:600000},async()=>{
 await withCorpusSealSandbox(async stack=>{
  await withCorpusProviderDispatchFixture(async ctx=>{
   const {db,scope,report}=ctx;report.profile='t08-corpus-root-authenticated-sdk/v1';report.stack=stack.metadata;
   report.providerCalls='actual-authenticated-sdk';report.rawPreparedSourcesUseSyntheticSqlSeals=true;report.productionAuthorized=false;
   const firstId=ctx.fixture.docs[0].documentId,shardId=corpusBuildShardId(firstId);let secondId;
   for(let i=0;i<1000;i++){const id='root-中文😀-'+i;if(corpusBuildShardId(id)===shardId){secondId=id;break;}}assert.ok(secondId);
   const metadataFields=prefilterMetadataFields;
   const first=await seedPreparedFeedFixture(db,{scope,documentId:firstId,chunks:600,contentFactory:i=>'Root first evidence '+i,
    ...(prefilterEnabled?{metadataFields,documentMetadata:{category:'engineering',published:true,released_at:'2026-11-11T00:00:00.000Z',nullable_label:null}}:{})});
   const second=await seedPreparedFeedFixture(db,{scope,documentId:secondId,chunks:600,contentFactory:i=>'共享 root evidence '+i,
    ...(prefilterEnabled?{metadataFields,documentMetadata:{category:'other',published:false,released_at:'2026-11-11T08:00:00+08:00'},pageFactory:i=>i===1?undefined:i+1}:{})});
   assert.equal(first.docs[0].attempt.generation,'2');assert.equal(second.docs[0].attempt.generation,'1');
   const cluster=await stack.adminElasticsearch.info(),backends={
    milvus:await ctx.attest('milvus','test-authenticated-container:'+stack.metadata.containers.find(c=>c.service==='milvus').id),
    elasticsearch:await ctx.attest('elasticsearch','elasticsearch-cluster:'+cluster.cluster_uuid)};
   const coordinator=await roleClient(ctx,'seal',grantCorpusTrustedSealCoordinatorRole);
   const publisher=await roleClient(ctx,'publisher',grantCorpusRootPublisherRole),readerRole=await roleClient(ctx,'reader',grantCorpusSharedReaderRole);
   await assertCorpusRootPublisherPostgresCapability(publisher.client);await assertCorpusSharedReaderPostgresCapability(readerRole.client);
   const actor={actorId:randomUUID(),accessMode:'oidc',role:'owner',apiCredentialId:null};
   await db.query('insert into rag_auth_principals(id,issuer,subject) values($1,$2,$3)',[actor.actorId,'https://root-fixture.invalid',actor.actorId]);
   await db.query("insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'owner')",[actor.actorId,scope.tenantId]);
   await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')",[actor.actorId,scope.tenantId,scope.corpusId]);
   const lease=await ctx.newLease();assert.equal(lease.plan.shards[shardId].chunkCount,1200);
   report.stage='genuine-shared-seals';
   const sealed=await new TrustedCorpusSealService({enabled:true,operatorPostgres:narrow(ctx.operatorOptions),coordinatorPostgres:coordinator.config,
    milvus:{...stack.milvus,backend:backends.milvus},elasticsearch:{...stack.elasticsearch,backend:backends.elasticsearch},env:second.env,timeoutMs:30000})
    .buildAndSeal({scope,requestId:lease.requestId,token:lease.token,fence:lease.fence,shardId});
   assert.equal(sealed.state,'sealed');assert.equal(sealed.rowCount,1200);
   const pub=new PostgresCorpusRootPublicationStore(publisher.client),reader=new PostgresCorpusRootReaderStore(readerRole.client);
   const prepare=async(input,shards)=>{
    const h=await pub.readHead({scope,actor});return pub.prepare({scope,operationId:randomUUID(),requestId:input.requestId,leaseToken:input.token,buildFence:input.fence,
     body:{actor,expected:{headRevision:h.headRevision,visibilityEpoch:h.visibilityEpoch,rootId:h.rootId},planDigest:input.plan.planDigest,shards}});
   };
   const commit=(input,op)=>pub.commit({scope,operationId:op.operationId,leaseToken:input.token,buildFence:input.fence,intentDigest:op.intentDigest});
   report.stage='actual-root-prepare-commit';
   const prepared=await prepare(lease,[{shardId,kind:'seal',sealAttemptId:sealed.sealAttemptId}]),accepted=await commit(lease,prepared);
   assert.equal(accepted.state,'committed');assert.equal(accepted.root.generation,'1');assert.equal(accepted.root.chunkCount,1200);
   assert.equal(accepted.root.onlineActivationAllowed,false);assert.equal(accepted.root.physicalDeletionAuthorized,false);
   assert.deepEqual(await pub.readOperation({scope,operationId:accepted.operationId}),accepted);
   for(const provider of accepted.root.shards[0].providers)assert.equal(BigInt(provider.resourceEpoch),BigInt(provider.sealResourceEpoch)+BigInt(1));
   const view=await reader.readView({scope,actor,trust:['external']});assert.ok(view);
   const resources=accepted.root.shards.flatMap(s=>s.providers),byProvider=Object.fromEntries(resources.map(r=>[r.provider,r]));
   report.stage='complete-pin-before-real-readonly-rpcs';
   const counts=await withCorpusRootReaderPin({store:reader,scope,view},async({track})=>{
    const pins=(await db.query("select p.pin_id,(select count(*)::int from publication_resource_pin_members m where m.pin_id=p.pin_id) n from publication_resource_pins p where p.kind='reader' and p.state='active' and(p.tenant_id,p.corpus_id)=($1,$2)",[scope.tenantId,scope.corpusId])).rows;
    assert.equal(pins.length,1);assert.equal(pins[0].n,2);
    return Promise.all([
     track(async()=>{const r=await stack.adminMilvus.query({collection_name:byProvider.milvus.resourceName,consistency_level:ConsistencyLevelEnum.Strong,output_fields:['count(*)'],filter:'',timeout:30000});assert.equal(r.status.error_code,'Success');return Number(r.data[0]['count(*)']);}),
     track(async()=>Number((await stack.adminElasticsearch.count({index:byProvider.elasticsearch.resourceName},{maxRetries:0})).count)),
    ]);
   });
   assert.deepEqual(counts,[1200,1200]);
   const firstPin=(await db.query("select pin_id,state from publication_resource_pins where kind='reader' and(tenant_id,corpus_id)=($1,$2)",[scope.tenantId,scope.corpusId])).rows;
   assert.equal(firstPin.length,1);assert.equal(firstPin[0].state,'released');
   await assert.rejects(db.query('select rag_finish_publication_reader_pin($1,$2,$3,true)',[firstPin[0].pin_id,scope.tenantId,scope.corpusId]));
   report.stage='reuse-without-provider-writes';const next=await ctx.newLease();
   const nextIntent=await prepare(next,[{shardId,kind:'reuse',fromRootId:accepted.root.rootId}]),proxy=await createCorpusRootCommitProxy(ctx.options);
   const uncertainClient=new pg.Client({...publisher.config,port:proxy.port});uncertainClient.on('error',()=>{});ctx.addClient(uncertainClient);
   let reused;
   try{
    await uncertainClient.connect();await assertCorpusRootPublisherPostgresCapability(uncertainClient);
    await assert.rejects(new PostgresCorpusRootPublicationStore(uncertainClient).commit({scope,operationId:nextIntent.operationId,leaseToken:next.token,buildFence:next.fence,intentDigest:nextIntent.intentDigest}),error=>error.code==='CORPUS_ROOT_COMMIT_UNKNOWN');
    assert.equal(proxy.intercepted,1);reused=await pub.readOperation({scope,operationId:nextIntent.operationId});assert.ok(reused);
   }finally{await uncertainClient.end().catch(()=>{});await proxy.close();}
   assert.equal(reused.root.generation,'2');assert.equal(reused.root.shards[0].reusedFromRootId,accepted.root.rootId);
   for(const p of reused.root.shards[0].providers){const old=byProvider[p.provider];assert.equal(p.resourceId,old.resourceId);assert.equal(p.sealResourceEpoch,old.sealResourceEpoch);assert.equal(BigInt(p.resourceEpoch),BigInt(old.resourceEpoch)+BigInt(1));}
   assert.equal((await db.query('select state from publication_resource_roots where id=$1',[accepted.root.rootId])).rows[0].state,'retained');
   assert.equal((await db.query('select count(*)::int n from corpus_provider_operations')).rows[0].n,2);
   await assert.rejects(reader.acquireReaderPin({scope,view}));
   const current=await reader.readView({scope,actor,trust:['external']});assert.ok(current);
   await assert.rejects(withCorpusRootReaderPin({store:reader,scope,view:current},async({track})=>track(async()=>{throw new Error('Controlled private read failure.');})));
   assert.equal((await db.query("select count(*)::int n from publication_resource_pins where kind='reader' and state='unknown' and(tenant_id,corpus_id)=($1,$2)",[scope.tenantId,scope.corpusId])).rows[0].n,1);
   report.verified={authenticatedSharedSeals:true,generationsIndependent:true,rootCasAtomic:true,postRegistrationEpochBound:true,originalSealEpochPreserved:true,
    fullVectorPinnedBeforeRealReadonlyRpc:true,actualBackendCounts1200:true,settledPinReleased:true,legacyFinishBlocked:true,unchangedShardReusedWithoutProviderWrites:true,
    oldRootRetained:true,staleViewRejected:true,failedReadPinUnknown:true,rootCommitAckLossHistoricallyReconciled:true,restrictedPublisherAndReader:true,onlineActivationForbidden:true,physicalDeletionForbidden:true};
   report.root={generation:reused.root.generation,rootId:reused.root.rootId,resources:resources.length,rows:1200,preparedRows:first.docs[0].attempt.generation+'/'+second.docs[0].attempt.generation};
   if(candidateEnabled){
    report.profile=prefilterEnabled?'t08-corpus-prefilter-authenticated-sdk/v1':'t08-corpus-candidate-authenticated-sdk/v1';
    if(prefilterEnabled){
     const {runCorpusMetadataPrefilterSdkDrill}=await import('./test-fixtures/corpus-metadata-prefilter-sdk-drill.mjs');
     await runCorpusMetadataPrefilterSdkDrill({ctx,stack,actor,root:reused.root,firstId,secondId,roleClient});
    }
    const {runCorpusCandidateSdkDrill}=await import('./test-fixtures/corpus-candidate-sdk-drill.mjs');
    await runCorpusCandidateSdkDrill({ctx,stack,actor,root:reused.root,firstId,secondId,roleClient,strictReader:reader});
   }
   report.stage='identity-verified-owned-stack-cleanup';
  },{chunks:1,...(prefilterEnabled?{metadataFields:prefilterMetadataFields}:{})});
 });
});
