import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {MilvusClient} from '@zilliz/milvus2-sdk-node';
import {withCorpusSealSandbox} from '../../../deploy/publication-sandbox/corpus-seal-sandbox.mjs';
import {withCorpusProviderDispatchFixture} from '../../../scripts/tests/corpus-provider-dispatch-fixture.mjs';
import {seedPreparedFeedFixture} from '../../../scripts/tests/corpus-prepared-feed-fixture.mjs';
import {grantCorpusTrustedSealCoordinatorRole} from '../../../scripts/migrate-postgres.mjs';
import {createCorpusSealCommitProxy} from './test-fixtures/corpus-seal-commit-proxy.mjs';
import {startCorpusTrustedSealChild as childService} from './test-fixtures/corpus-trusted-seal-child-process.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {TrustedCorpusSealService}=await import('./corpus-trusted-seal-service.ts');
const {corpusBuildShardId}=await import('./corpus-build-protocol.ts');
const {PostgresCorpusTrustedSealStore}=await import('./corpus-trusted-seals.ts');
const {PostgresCorpusBuildStore}=await import('./corpus-build-store.ts');

async function waitFor(db,sql,args,spawned){
 let finished=false;
 const ended=spawned.done.then(result=>{finished=true;throw new Error('Private service exited before the isolated PG phase: '+(result.result?.code??result.code));});
 return Promise.race([ended,(async()=>{for(let n=0;n<800&&!finished;n++){await db.query('select pg_stat_clear_snapshot()');if(finished)break;const rows=(await db.query(sql,args)).rows;if(rows.length)return rows;await delay(25);}throw new Error('Private service did not reach the expected isolated PG phase.');})()]);
}

test('authenticated isolated stack writes 1200 rows with dedicated actors, fences writers and atomically records two trusted seals',
 {skip:process.env.T08_TRUSTED_SEAL_LOCAL_DRILL!=='1',timeout:600000},async()=>{
 await withCorpusSealSandbox(async stack=>{
  await withCorpusProviderDispatchFixture(async ctx=>{
   const {db,scope,fixture,report}=ctx;report.profile='t08-corpus-trusted-authenticated-sdk/v1';report.stack=stack.metadata;
   report.providerCalls='actual-authenticated-sdk';report.rawPreparedSourcesUseSyntheticSqlSeals=true;report.productionAuthorized=false;
   const firstId=fixture.docs[0].documentId,shardId=corpusBuildShardId(firstId);
   let secondId;for(let i=0;i<1000;i++){const value='trusted-第二份😀-'+i;if(corpusBuildShardId(value)===shardId){secondId=value;break;}}assert.ok(secondId);
   report.stage='prepare-two-document-sources';
   const first=await seedPreparedFeedFixture(db,{scope,documentId:firstId,chunks:600,contentFactory:i=>'Authenticated first document '+i});
   const second=await seedPreparedFeedFixture(db,{scope,documentId:secondId,chunks:600,contentFactory:i=>'Authenticated 第二份 '+i});
   assert.equal(first.docs[0].attempt.generation,'2');assert.equal(second.docs[0].attempt.generation,'1');
   const cluster=await stack.adminElasticsearch.info();const backends={
    milvus:await ctx.attest('milvus','test-authenticated-container:'+stack.metadata.containers.find(c=>c.service==='milvus').id),
    elasticsearch:await ctx.attest('elasticsearch','elasticsearch-cluster:'+cluster.cluster_uuid)};
   const role='corpus_seal_'+randomBytes(8).toString('hex'),password=randomBytes(32).toString('hex');
   await db.query(`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);await grantCorpusTrustedSealCoordinatorRole(db,role);
   const narrow=options=>({host:options.host,port:options.port,database:options.database,user:options.user,password:options.password});
   const coordinatorConfig={...narrow(ctx.options),user:role,password};const coordinator=new pg.Client(coordinatorConfig);ctx.addClient(coordinator);await coordinator.connect();
   const config={enabled:true,operatorPostgres:narrow(ctx.operatorOptions),coordinatorPostgres:coordinatorConfig,
    milvus:{...stack.milvus,backend:backends.milvus},elasticsearch:{...stack.elasticsearch,backend:backends.elasticsearch},env:second.env,timeoutMs:30000};
   const lease=await ctx.newLease(),request={scope,requestId:lease.requestId,token:lease.token,fence:lease.fence,shardId};
   assert.equal(lease.plan.shards[shardId].chunkCount,1200);report.stage='trusted-service-dispatch-fence-observe';
   let sealed;const relay=await createCorpusSealCommitProxy({...ctx.options,dropCommitAck:false});
   try{sealed=await new TrustedCorpusSealService({...config,operatorPostgres:{...config.operatorPostgres,port:relay.port},coordinatorPostgres:{...config.coordinatorPostgres,port:relay.port}}).buildAndSeal(request);report.preparedFeedQueries=relay.preparedFeedQueries;assert.ok(relay.preparedFeedQueries<500);}
   catch(error){report.diagnostic={events:(await db.query('select provider,sequence,kind,state,unknown_recorded from corpus_trusted_seal_events order by provider,sequence')).rows,
     operations:(await db.query('select provider,state,last_sequence,last_acknowledged_sequence,acknowledged_rows from corpus_provider_operations')).rows};throw error;}
   finally{await relay.close();}
   assert.equal(sealed.state,'sealed');assert.equal(sealed.rowCount,1200);assert.equal(sealed.rootActivationAllowed,false);assert.equal(sealed.physicalDeletionAuthorized,false);
   assert.equal(sealed.providers.length,2);for(const p of sealed.providers){assert.equal(p.state,'sealed');assert.ok(p.sealDigest);assert.ok(p.writerFenceDigest);assert.ok(p.writerSettlementDigest);assert.equal(p.eventCount,p.lastAcknowledgedSequence);}
   const historical=await new PostgresCorpusTrustedSealStore(coordinator).read(request);assert.deepEqual(historical,sealed);
   for(const provider of ['milvus','elasticsearch']){
    const page=await ctx.read(lease,provider,0,100);assert.equal(page.operation.state,'completed');assert.equal(page.operation.sealed,false);assert.equal(page.operation.acknowledgedRows,1200);
    const batches=page.steps.filter(s=>s.kind==='insert');assert.ok(batches.length>1);assert.equal(batches.reduce((n,b)=>n+b.rowCount,0),1200);
    assert.ok(batches.every(b=>b.rowCount<=64&&b.encodedBytes<=1048576));assert.ok(page.operation.publisherPinId);
    report[provider]={resourceId:page.operation.resourceId,rows:1200,batches:batches.length,verificationProfile:sealed.providers.find(p=>p.provider===provider).verificationProfile};
   }
   const events=(await db.query('select provider,kind,state,unknown_recorded from corpus_trusted_seal_events')).rows;
   assert.ok(events.length>20);assert.ok(events.every(e=>e.state==='acknowledged'&&!e.unknown_recorded));
   const finalUsers=await stack.adminMilvus.listUsers();assert.deepEqual(finalUsers.usernames,['root']);
   const esUsers=await stack.adminElasticsearch.security.getUser();assert.deepEqual(Object.entries(esUsers).filter(([,u])=>u.enabled).map(([n])=>n),['elastic']);
   await assert.rejects(new TrustedCorpusSealService(config).buildAndSeal(request));
   report.stage='bounded-private-postgres-failures';
   for(const username of [config.operatorPostgres.user,config.coordinatorPostgres.user]){
    const next=await ctx.newLease(),nextRequest={scope,requestId:next.requestId,token:next.token,fence:next.fence,shardId};
    await db.query('begin');await db.query('lock table corpus_trusted_seal_attempts in access exclusive mode');
    const spawned=childService({...config,timeoutMs:2000},nextRequest);
    try{
     await spawned.ready;
     await waitFor(db,"select pid from pg_stat_activity where application_name='rag-corpus-trusted-coordinator' and wait_event_type='Lock'",[],spawned);
     const target=(await db.query('select pid,state from pg_stat_activity where usename=$1 and application_name=$2',[username,username===config.operatorPostgres.user?'rag-corpus-trusted-source':'rag-corpus-trusted-coordinator'])).rows;
     assert.equal(target.length,1);if(username===config.operatorPostgres.user)assert.equal(target[0].state,'idle');
     await db.query('select pg_terminate_backend($1)',[target[0].pid]);await db.query('rollback');
     const result=await spawned.done;assert.equal(result.code,0);assert.equal(result.unhandled,false);assert.match(result.result.code,/^CORPUS_SEAL_(UNKNOWN|UNAVAILABLE)$/);
     assert.equal((await db.query("select count(*)::int n from corpus_trusted_seal_attempts where request_id=$1 and state='sealed'",[next.requestId])).rows[0].n,0);
    }finally{await db.query('rollback');if(spawned.child.exitCode===null)spawned.child.kill();}
   }
   {
    const next=await ctx.newLease(),nextRequest={scope,requestId:next.requestId,token:next.token,fence:next.fence,shardId};
    await db.query('begin');await db.query('lock table corpus_trusted_seal_attempts in access exclusive mode');const spawned=childService({...config,timeoutMs:1000},nextRequest);
    try{await spawned.ready;const result=await spawned.done;assert.equal(result.code,0);assert.equal(result.unhandled,false);assert.match(result.result.code,/^CORPUS_SEAL_/);assert.ok(result.result.serviceElapsedMs<10000);}
    finally{await db.query('rollback');if(spawned.child.exitCode===null)spawned.child.kill();}
    assert.equal((await db.query("select count(*)::int n from corpus_trusted_seal_attempts where request_id=$1 and state='sealed'",[next.requestId])).rows[0].n,0);
   }
   report.stage='lost-metadata-commit-ack';
   {
    const tinyScope={tenantId:scope.tenantId,corpusId:'commit-ack-'+randomBytes(8).toString('hex')};
    const tiny=await seedPreparedFeedFixture(db,{scope:tinyScope,chunks:1,contentFactory:()=> 'Commit acknowledgement evidence'});
    const build=new PostgresCorpusBuildStore(ctx.operator,{env:tiny.env}),binding={scope:tinyScope,requestId:randomUUID()};
    await build.request(binding);const claimed=await build.claim({...binding,expectedFence:'0',leaseSeconds:300});
    const partial={...binding,token:claimed.lease.token,fence:claimed.lease.fence},plan=await build.prepareShardIntents(partial),tinyRequest={...partial,shardId:plan.shards.find(s=>s.chunkCount).shardId};
    const proxy=await createCorpusSealCommitProxy(ctx.options);
    try{
     const proxyConfig={...config,env:tiny.env,operatorPostgres:{...config.operatorPostgres,port:proxy.port},coordinatorPostgres:{...config.coordinatorPostgres,port:proxy.port}};
     await assert.rejects(new TrustedCorpusSealService(proxyConfig).buildAndSeal(tinyRequest),e=>e.code==='CORPUS_SEAL_COMMIT_UNKNOWN');assert.equal(proxy.intercepted,1);
     const historical=await new PostgresCorpusTrustedSealStore(coordinator).read(tinyRequest);assert.equal(historical.state,'sealed');assert.equal(historical.rowCount,1);
     const events=(await db.query('select e.state,e.unknown_recorded from corpus_trusted_seal_events e join corpus_trusted_seal_attempts a using(seal_attempt_id) where a.request_id=$1',[tinyRequest.requestId])).rows;
     assert.ok(events.every(e=>e.state==='acknowledged'&&!e.unknown_recorded));assert.ok(historical.providers.every(p=>p.state==='sealed'));
    }finally{await proxy.close();}
   }
   const smallLease=async label=>{
    const smallScope={tenantId:scope.tenantId,corpusId:label+'-'+randomBytes(8).toString('hex')};
    const prepared=await seedPreparedFeedFixture(db,{scope:smallScope,chunks:1,contentFactory:()=>label+' evidence'});
    const build=new PostgresCorpusBuildStore(ctx.operator,{env:prepared.env}),binding={scope:smallScope,requestId:randomUUID()};await build.request(binding);
    const claimed=await build.claim({...binding,expectedFence:'0',leaseSeconds:300}),partial={...binding,token:claimed.lease.token,fence:claimed.lease.fence},plan=await build.prepareShardIntents(partial);
    return {request:{...partial,shardId:plan.shards.find(s=>s.chunkCount).shardId},prepared};
   };
   report.stage='source-change-never-authorizes-seal';
   {
    const small=await smallLease('source-change');
    await seedPreparedFeedFixture(db,{scope:small.request.scope,chunks:1,contentFactory:()=> 'New source generation'});
    await assert.rejects(new TrustedCorpusSealService({...config,env:small.prepared.env}).buildAndSeal(small.request));
    assert.equal((await db.query('select count(*)::int n from corpus_trusted_seal_attempts where request_id=$1',[small.request.requestId])).rows[0].n,0);
   }
   report.stage='lost-real-rbac-rpc-ack';
   {
    const small=await smallLease('lost-rbac-ack'),original=MilvusClient.prototype.createUser,hadOwn=Object.hasOwn(MilvusClient.prototype,'createUser');let issued=0,settled=0;
    MilvusClient.prototype.createUser=async function(input){const result=await original.call(this,input);if(input.username.startsWith('csw_')){issued++;settled++;throw new Error('Test discarded a settled actual RPC response.');}return result;};
    try{await assert.rejects(new TrustedCorpusSealService({...config,env:small.prepared.env}).buildAndSeal(small.request),e=>e.code==='CORPUS_SEAL_UNKNOWN');}
    finally{if(hadOwn)MilvusClient.prototype.createUser=original;else delete MilvusClient.prototype.createUser;}
    assert.equal(issued,1);assert.equal(settled,1);const historical=await new PostgresCorpusTrustedSealStore(coordinator).read(small.request);assert.equal(historical.state,'unknown');
    const events=(await db.query('select e.kind,e.state,e.unknown_recorded from corpus_trusted_seal_events e join corpus_trusted_seal_attempts a using(seal_attempt_id) where a.request_id=$1 order by sequence',[small.request.requestId])).rows;
    assert.equal(events.length,2);assert.equal(events.at(-1).kind,'create_writer_user');assert.equal(events.at(-1).unknown_recorded,true);
    await assert.rejects(new TrustedCorpusSealService({...config,env:small.prepared.env}).buildAndSeal(small.request));
    assert.equal((await new PostgresCorpusTrustedSealStore(coordinator).read(small.request)).state,'unknown');assert.equal(issued,1);
   }
   report.verified={...report.verified,authenticatedAnonymousRejected:true,defaultMilvusRootRejected:true,actualDedicatedWriters:true,writerCredentialsRetiredBeforeReadback:true,
    independentReadonlyFullReadback:true,observerActorsRetired:true,dualTrustedSeal:true,old0041SealedRemainsFalse:true,publisherPinsRetained:true,rootActivationForbidden:true,physicalDeletionForbidden:true,sealedRequestNeverResent:true,
    sourceIdleDisconnectControlled:true,coordinatorDisconnectControlled:true,privatePgLockTimeoutBounded:true,commitAckLossHistoricallyReconciledWithoutRpcRetry:true,
    actualRbacAckLossUnknownNeverRetried:true,sourceGenerationChangeRejected:true,boundedSourceChecksOutsidePerRowReadback:true};
   report.stage='identity-verified-owned-stack-cleanup';
  },{chunks:1});
 });
});
