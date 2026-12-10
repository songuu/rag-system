import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import pg from 'pg';
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier+'.ts',context);
    throw error;
  }
} });
const { PostgresIngestionJobStore } = await import('./postgres-ingestion-job-store.ts');
const { PublicationRequestQueue } = await import('./publication-request-queue.ts');
const { preparePublicationAsset } = await import('./publication-asset-store.ts');
const { getPostgresClient,closePostgresPool } = await import('../postgres/client.ts');
const { getPostgresRuntimeConfig } = await import('../postgres/env.ts');
const { createLegacyKnowledgeConfig } = await import('../knowledge/legacy-config.ts');
const { knowledgeConfigDigest,knowledgeIndexFingerprint } = await import('../knowledge/config-schema.ts');
const { PostgresKnowledgeConfigStore } = await import('../knowledge/postgres-config-store.ts');
const { grantApplicationRole,grantDirectReadonlyRole,loadMigrations } = await import('../../../scripts/migrate-postgres.mjs');

function target(value) {
  const url=new URL(value);
  assert.ok(['postgres:','postgresql:'].includes(url.protocol));
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname));
  assert.ok(!url.search&&!url.hash);assert.match(url.pathname,/^\/rag_ingestion_test_[a-z0-9_]+$/);
  return url;
}
test('ingestion integration rejects ordinary, remote and overridden databases',()=>{
  for(const value of ['postgresql://a:b@db.internal/rag_ingestion_test_x','postgresql://a:b@localhost/production',
    'postgresql://a:b@localhost/rag_ingestion_test_x?host=remote','postgresql://a:b@localhost/rag_ingestion_test_x#override'])assert.throws(()=>target(value));
});
const appUrl=process.env.RAG_INGESTION_TEST_DATABASE_URL;
const ownerUrl=process.env.RAG_INGESTION_OPERATOR_TEST_DATABASE_URL;
test('real PostgreSQL immutable sources, scoped idempotency, leases, cancellation and atomic publication handoff',{
  skip:!(appUrl&&ownerUrl&&process.env.RAG_INGESTION_TEST_ALLOW_MUTATIONS==='1')&&'Requires isolated loopback ingestion application/operator URLs and explicit mutation flag.',
  timeout:90_000,
},async t=>{
  const appTarget=target(appUrl),ownerTarget=target(ownerUrl);
  assert.equal(appTarget.host,ownerTarget.host);assert.equal(appTarget.pathname,ownerTarget.pathname);
  const database=ownerTarget.pathname.slice(1),suffix=randomUUID().replaceAll('-','');
  const tenantId='ingestion-t-'+suffix,corpora=['ingestion-a-'+suffix,'ingestion-b-'+suffix,'ingestion-c-'+suffix,'ingestion-metadata-'+suffix];
  const owner=new pg.Client({connectionString:ownerUrl,ssl:false,connectionTimeoutMillis:3000,statement_timeout:12000});
  const env={POSTGRES_URL:appUrl,POSTGRES_SSL_MODE:'disable',RAG_PERSISTENCE_BACKEND:'postgres',RAG_DEFAULT_TENANT_ID:tenantId,RAG_DEFAULT_CORPUS_ID:corpora[0]};
  const app=getPostgresClient(getPostgresRuntimeConfig(env));assert.ok(app);
  const store=new PostgresIngestionJobStore(app),scope={tenantId,corpusId:corpora[0]},foreign={tenantId,corpusId:corpora[1]},empty={tenantId,corpusId:corpora[2]};
  const ro='ingestion_ro_'+suffix.slice(0,16),principal=randomUUID(),credential=randomUUID();
  let verified=false,createdReader=false;const pending=[];
  t.after(async()=>{
    await Promise.allSettled(pending);
    try { if(verified){
      assert.equal((await owner.query('select current_database() as name')).rows[0].name,database);
      if((await owner.query("select to_regclass('public.publication_request_admissions') as relation")).rows[0].relation){
        await owner.query('delete from public.publication_request_admissions a using public.publication_requests r where a.request_id=r.request_id and r.tenant_id=$1',[tenantId]);
      }
      await owner.query('delete from public.publication_requests where tenant_id=$1',[tenantId]);
      await owner.query('delete from public.tenants where id=$1',[tenantId]);
      await owner.query('delete from public.rag_auth_principals where id=$1',[principal]);
      assert.equal(Number((await owner.query('select count(*) as n from public.ingestion_jobs where tenant_id=$1',[tenantId])).rows[0].n),0);
      if(createdReader){await owner.query(`drop owned by "${ro}"`);await owner.query(`drop role "${ro}"`);}
    }}finally{await closePostgresPool();await owner.end();}
  });
  try {
    await owner.connect();
    for(const client of [owner,app])assert.equal((await client.query('select current_database() as name')).rows[0].name,database);
    assert.notEqual((await owner.query('select current_user as name')).rows[0].name,(await app.query('select current_user as name')).rows[0].name);
    const expected=(await loadMigrations()).find(m=>m.version==='0030');
    assert.equal((await owner.query("select checksum from public.rag_schema_migrations where version='0030'")).rows[0]?.checksum,expected.checksum);
    verified=true;
    await owner.query('insert into public.tenants(id,name) values($1,$1)',[tenantId]);
    for(const id of corpora)await owner.query("insert into public.corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'test')",[tenantId,id]);
    const legacy=createLegacyKnowledgeConfig({});
    const knowledge=s=>({scope:s,headVersion:'0',source:'legacy',revision:null,config:legacy,configDigest:knowledgeConfigDigest(legacy),indexFingerprint:knowledgeIndexFingerprint(legacy)});
    const source=Buffer.alloc(600100,0x61),requestId=randomUUID();
    const input=(s=scope,id=requestId,bytes=source)=>({scope:s,requestId:id,filename:'a.txt',contentType:'text/plain',actorId:'local-dev',accessMode:'local-dev',role:'owner',knowledge:knowledge(s),
      source:(async function*(){for(let i=0;i<bytes.length;i+=31001)yield bytes.subarray(i,i+31001);})()});
    const assetFor=(job,bytes)=>preparePublicationAsset({tenantId:job.tenantId,corpusId:job.corpusId,documentId:job.documentId,
      sourceBytes:bytes,sourceIdentityBytes:Buffer.from('parsed'),originalName:'a.txt',contentType:'text/plain',sourceKind:'txt',
      embedding:{model:'test',revision:'test',dimension:2,indexSchema:'milvus-publication/v1'},
      splitter:{name:'recursive-character',revision:'test',chunkSize:500,chunkOverlap:50},
      chunks:[{chunkIndex:0,content:'parsed',trustLevel:'external',startOffset:0,endOffset:6,embedding:[1,0]}]});
    const accepted=await store.accept(input());assert.equal(accepted.replayed,false);assert.equal(accepted.job.sourceChunks,3);
    assert.equal(accepted.job.sourceSha256,'sha256:'+createHash('sha256').update(source).digest('hex'));
    const duplicate=await store.accept(input());assert.equal(duplicate.replayed,true);assert.equal(duplicate.job.id,accepted.job.id);
    const upper='ABCDEFAB-1111-4111-8111-111111111111';
    const canonical=await store.accept(input(scope,upper,Buffer.from('case')));
    assert.equal(canonical.job.requestId,upper.toLowerCase());
    assert.equal((await store.accept(input(scope,upper.toLowerCase(),Buffer.from('case')))).job.id,canonical.job.id);
    await store.cancel(scope,upper);
    await assert.rejects(store.accept(input(scope,requestId,Buffer.from('different'))),{code:'INGESTION_CONFLICT'});
    const concurrentId=randomUUID();
    const same=await Promise.all([store.accept(input(scope,concurrentId)),store.accept(input(scope,concurrentId))]);
    assert.equal(same[0].job.id,same[1].job.id);assert.deepEqual(same.map(r=>r.replayed).sort(),[false,true]);
    await store.cancel(scope,concurrentId);
    const conflictId=randomUUID();
    const conflicts=await Promise.allSettled([store.accept(input(scope,conflictId,Buffer.from('one'))),store.accept(input(scope,conflictId,Buffer.from('two')))]);
    assert.equal(conflicts.filter(r=>r.status==='fulfilled').length,1);assert.equal(conflicts.find(r=>r.status==='rejected').reason.code,'INGESTION_CONFLICT');
    await store.cancel(scope,conflictId);
    const other=await store.accept(input(foreign));assert.notEqual(other.job.id,accepted.job.id);await store.cancel(foreign,requestId);
    assert.equal(await store.get({tenantId,corpusId:'unknown'},requestId),null);
    const claim=await store.claim({leaseSeconds:60});assert.equal(claim.job.id,accepted.job.id);
    const pieces=[];for await(const chunk of store.readSource(claim.lease))pieces.push(chunk);assert.deepEqual(Buffer.concat(pieces),source);
    assert.equal(await store.heartbeat({...claim.lease,token:randomUUID()},60),false);assert.equal(await store.heartbeat(claim.lease,60),true);
    assert.equal(await store.retry({...claim.lease,generation:'99'},{errorCode:'TEMPORARY_PROVIDER',retryable:true,delaySeconds:0}),false);
    const asset=assetFor(claim.job,source);
    await assert.rejects(store.handoff(claim.lease,async tx=>{await new PublicationRequestQueue(tx).enqueue(claim.job.id,asset);throw new Error('rollback marker');}),/rollback marker/);
    assert.equal(await new PublicationRequestQueue(app).state(claim.job.id,{...scope,documentId:claim.job.documentId}),'not_observed');
    const done=await store.handoff(claim.lease,async tx=>new PublicationRequestQueue(tx).enqueue(claim.job.id,asset));assert.equal(done.state,'prepared');
    assert.equal(await new PublicationRequestQueue(app).state(claim.job.id,{...scope,documentId:claim.job.documentId}),'queued');
    await assert.rejects(store.cancel(scope,requestId),{code:'INGESTION_NOT_CANCELLABLE'});
    await assert.rejects(store.handoff(claim.lease,async()=>assert.fail('stale worker cannot enqueue')),{code:'INGESTION_LEASE_LOST'});
    const upload=(await owner.query('select upload_id from public.ingestion_jobs where id=$1',[done.id])).rows[0].upload_id;
    await assert.rejects(app.query('update public.ingestion_uploads set byte_size=1 where upload_id=$1',[upload]),e=>e.code==='55000');
    await assert.rejects(app.query('delete from public.ingestion_upload_chunks where upload_id=$1',[upload]),e=>e.code==='55000');
    await assert.rejects(app.query("insert into public.ingestion_upload_chunks(upload_id,chunk_index,data) values($1,3,'x'::bytea)",[upload]),e=>e.code==='55000');
    await assert.rejects(app.query("update public.ingestion_jobs set actor_id='other' where id=$1",[done.id]),e=>e.code==='42501');
    await assert.rejects(app.query("update public.ingestion_jobs set status='queued' where id=$1",[done.id]),e=>e.code==='55000');
    const retryId=randomUUID();await store.accept(input(scope,retryId,Buffer.from('retry')));
    let leased=await store.claim({leaseSeconds:60});const oldLease=leased.lease;
    await owner.query("update public.ingestion_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",[leased.job.id]);
    leased=await store.claim({leaseSeconds:60});assert.equal(leased.job.attempts,2);assert.notEqual(leased.lease.generation,oldLease.generation);
    assert.equal(await store.heartbeat(oldLease,60),false);
    await store.retry(leased.lease,{errorCode:'TRANSIENT_PROVIDER',retryable:true,delaySeconds:0});
    leased=await store.claim({leaseSeconds:60});assert.equal(leased.job.attempts,3);
    await owner.query("update public.ingestion_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",[leased.job.id]);
    assert.equal(await store.claim({leaseSeconds:60}),null);assert.equal((await store.get(scope,retryId)).state,'failed');
    const expiryId=randomUUID();await store.accept(input(scope,expiryId,Buffer.from('expiry')));
    const expiring=await store.claim({leaseSeconds:60});
    await owner.query("update public.ingestion_jobs set lease_expires_at=clock_timestamp()+interval '800 milliseconds' where id=$1",[expiring.job.id]);
    let waiter;
    await owner.query('begin');
    try {
      await owner.query('select id from public.ingestion_jobs where id=$1 for update',[expiring.job.id]);
      const ownerPid=(await owner.query('select pg_backend_pid() as pid')).rows[0].pid;
      waiter=store.retry(expiring.lease,{errorCode:'RETRY_AFTER_LOCK',retryable:true,delaySeconds:0});
      let blocked=false;
      for(let attempt=0;attempt<30&&!blocked;attempt++){
        blocked=(await owner.query(`select exists(select 1 from pg_stat_activity a where a.datname=current_database()
          and $1=any(pg_blocking_pids(a.pid))) as blocked`,[ownerPid])).rows[0].blocked;
        if(!blocked)await new Promise(r=>setTimeout(r,5));
      }
      assert.equal(blocked,true,'The actual lease update must be waiting on this row lock.');
      await new Promise(r=>setTimeout(r,1000));
    }finally{await owner.query('rollback');}
    assert.equal(await waiter,false,'An update that waited past lease expiry must not revive the expired attempt.');
    await store.cancel(scope,expiryId);
    const configStore=new PostgresKnowledgeConfigStore(app),pinned=structuredClone(legacy);
    pinned.embedding.model='rag-publication-'+'b'.repeat(64)+':latest';pinned.embedding.revision='sha256:'+'c'.repeat(64);
    await configStore.saveDraft(empty,{expectedVersion:'0',config:pinned,actorId:'local-dev',source:'manual'});
    const pendingId=randomUUID();await store.accept(input(empty,pendingId,Buffer.from('pending')));
    await assert.rejects(configStore.activate(empty,{expectedVersion:'1',draftRevision:'1',actorId:'local-dev'}),{code:'KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED'});
    await store.cancel(empty,pendingId);assert.equal((await configStore.activate(empty,{expectedVersion:'1',draftRevision:'1',actorId:'local-dev'})).active.revision,'1');
    const largeId=randomUUID();const large={...input(scope,largeId),source:(async function*(){for(let i=0;i<200;i++)yield Buffer.alloc(262144,0x62);})()};
    const big=await store.accept(large);assert.equal(big.job.sourceBytes,50*1024*1024);assert.equal(big.job.sourceChunks,200);
    const bigLease=await store.claim({leaseSeconds:60});assert.equal(bigLease.job.id,big.job.id);
    const bigAsset=assetFor(big.job,Buffer.alloc(50*1024*1024,0x62));
    assert.equal((await store.handoff(bigLease.lease,tx=>new PublicationRequestQueue(tx).enqueue(big.job.id,bigAsset))).state,'prepared');
    assert.equal(await new PublicationRequestQueue(app).state(big.job.id,{...scope,documentId:big.job.documentId}),'queued');
    await assert.rejects(owner.query(`select public.rag_stage_publication_asset($1,$2,$3,1,1,$4::uuid,$5,$6,$7,$8::bytea,$9::bytea,$10::jsonb)`,
      [tenantId,scope.corpusId,big.job.documentId,randomUUID(),'ragpub_test',bigAsset.contentVersion,bigAsset.manifestJson,
        Buffer.from(bigAsset.sourceBytes),Buffer.from(bigAsset.sourceIdentityBytes),bigAsset.chunksJson]),
    error=>error.code==='P0001','50 MiB must pass source validation and reach the intentionally absent publication head.');
    await assert.rejects(store.accept({...input(scope,randomUUID()),source:(async function*(){for(let i=0;i<200;i++)yield Buffer.alloc(262144);yield Buffer.from('x');})()}),{code:'INGESTION_TOO_LARGE'});
    const uncertain=new PostgresIngestionJobStore({query:app.query,async withTransaction(operation,work){
      await app.withTransaction(operation,work);throw new Error('private lost commit response');
    }});
    const unknownId=randomUUID();
    await assert.rejects(uncertain.accept(input(scope,unknownId,Buffer.from('unknown'))),
      error=>error.code==='INGESTION_UNKNOWN'&&error.requestId===unknownId&&!error.message.includes('private'));
    const observed=await store.get(scope,unknownId);assert.equal(observed.state,'queued');
    assert.equal((await store.accept(input(scope,unknownId,Buffer.from('unknown')))).job.id,observed.id);
    const uncertainLease=await store.claim({leaseSeconds:60});assert.equal(uncertainLease.job.id,observed.id);
    await assert.rejects(uncertain.handoff(uncertainLease.lease,tx=>new PublicationRequestQueue(tx).enqueue(observed.id,assetFor(observed,Buffer.from('unknown')))),
      error=>error.code==='INGESTION_UNKNOWN'&&error.requestId===unknownId);
    assert.equal((await store.get(scope,unknownId)).state,'prepared');
    assert.equal(await new PublicationRequestQueue(app).state(observed.id,{...scope,documentId:observed.documentId}),'queued');
    const appRole=(await app.query('select current_user as name')).rows[0].name;
    await grantApplicationRole(owner,appRole);
    await owner.query(`create role "${ro}" nologin`);createdReader=true;
    await owner.query(`grant select (data) on public.ingestion_upload_chunks to "${ro}"`);
    await grantDirectReadonlyRole(owner,ro);
    assert.equal((await owner.query("select has_column_privilege($1,'public.ingestion_upload_chunks','data','SELECT') as allowed",[ro])).rows[0].allowed,false);
    assert.equal((await owner.query("select has_function_privilege($1,'public.rag_lock_ingestion_authorization(text,text,text,text)','EXECUTE') as allowed",[ro])).rows[0].allowed,false);
    await owner.query('insert into public.rag_auth_principals(id,issuer,subject) values($1,$2,$1)',[principal,'http://127.0.0.1/test']);
    await owner.query("insert into public.rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'member')",[principal,tenantId]);
    await owner.query("insert into public.rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'member')",[principal,tenantId,scope.corpusId]);
    await owner.query(`insert into public.rag_auth_api_credentials(id,token_hash,principal_id,tenant_id,corpus_id,role,created_at,expires_at)
      values($1,$2,$3,$4,$5,'member',clock_timestamp(),clock_timestamp()+interval '1 hour')`,[credential,'a'.repeat(64),principal,tenantId,scope.corpusId]);
    let unlock,locked,lockPid;const lockedPromise=new Promise(r=>{locked=r;});const release=new Promise(r=>{unlock=r;});
    const ownerPid=(await owner.query('select pg_backend_pid() as pid')).rows[0].pid;
    const fence=app.withTransaction('test real authorization lock',async tx=>{const rows=await tx.query('select * from public.rag_lock_ingestion_authorization($1,$2,$3,$4)',[principal,tenantId,scope.corpusId,credential]);assert.equal(rows.rows.length,1);lockPid=(await tx.query('select pg_backend_pid() as pid')).rows[0].pid;locked();await release;});
    pending.push(fence);await lockedPromise;
    let revoked=false;const revoke=owner.query('update public.rag_auth_api_credentials set revoked_at=clock_timestamp() where id=$1',[credential]).then(()=>{revoked=true;});pending.push(revoke);
    try {
      let blocked=false;
      for(let attempt=0;attempt<50&&!blocked;attempt++){
        blocked=(await app.query('select $1::integer=any(pg_blocking_pids($2::integer)) as blocked',[lockPid,ownerPid])).rows[0].blocked;
        if(!blocked)await new Promise(r=>setTimeout(r,5));
      }
      assert.equal(blocked,true,'The operator credential revocation must wait on the actual application authorization fence.');
      assert.equal(revoked,false);
    }finally{unlock();}
    await fence;await revoke;
    assert.equal((await app.query('select * from public.rag_lock_ingestion_authorization($1,$2,$3,$4)',[principal,tenantId,scope.corpusId,credential])).rows.length,0);
    const customScope={tenantId,corpusId:corpora[3]},customConfig=structuredClone(pinned);
    customConfig.metadata.fields=[{name:'department',type:'string',required:true},{name:'approved',type:'boolean',required:false}];
    customConfig.metadata.filter=[{field:'department',operator:'eq',value:'engineering'}];
    await configStore.saveDraft(customScope,{expectedVersion:'0',config:customConfig,actorId:'local-dev',source:'manual'});
    await configStore.activate(customScope,{expectedVersion:'1',draftRevision:'1',actorId:'local-dev'});
    const customKnowledge={...knowledge(customScope),source:'active',revision:'1',headVersion:'2',config:customConfig,
      configDigest:knowledgeConfigDigest(customConfig),indexFingerprint:knowledgeIndexFingerprint(customConfig)};
    const metadataId=randomUUID();
    const customInput=(documentMetadata,selected=customKnowledge,id=metadataId)=>({...input(customScope,id,Buffer.from('metadata source')),
      knowledge:selected,documentMetadata});
    const customAccepted=await store.accept(customInput({department:'engineering',approved:false}));
    assert.deepEqual(customAccepted.job.documentMetadata,{department:'engineering',approved:false});
    const driftId=randomUUID();
    await assert.rejects(store.accept({...customInput({department:'engineering'},customKnowledge,driftId),expectedKnowledgeRevision:'999'}),{code:'KNOWLEDGE_CONFIG_CHANGED'});
    assert.equal((await owner.query('select count(*)::integer n from public.ingestion_jobs where request_id=$1',[driftId])).rows[0].n,0);
    assert.equal((await owner.query('select count(*)::integer n from public.ingestion_uploads where tenant_id=$1 and corpus_id=$2',[tenantId,corpora[3]])).rows[0].n,1);
    const replay=await store.accept(customInput({approved:false,department:'engineering'}));
    assert.equal(replay.replayed,true);assert.equal(replay.job.id,customAccepted.job.id);
    await assert.rejects(store.accept(customInput({department:'finance',approved:false})),{code:'INGESTION_CONFLICT'});
    const invalidId=randomUUID();
    await assert.rejects(store.accept(customInput({},customKnowledge,invalidId)),{code:'DOCUMENT_METADATA_INVALID'});
    assert.equal((await owner.query('select count(*)::integer n from public.ingestion_jobs where request_id=$1',[invalidId])).rows[0].n,0);
    await assert.rejects(app.query("update public.ingestion_jobs set document_metadata='{}'::jsonb where id=$1",[customAccepted.job.id]),e=>e.code==='42501');
    await assert.rejects(owner.query("update public.ingestion_jobs set document_metadata='{}'::jsonb where id=$1",[customAccepted.job.id]),e=>e.code==='55000');
    const future=structuredClone(customKnowledge);future.revision='999';future.headVersion='1000';
    future.config.metadata.fields.push({name:'region',type:'string',required:true});
    future.configDigest=knowledgeConfigDigest(future.config);future.indexFingerprint=knowledgeIndexFingerprint(future.config);
    const frozenReplay=await store.accept({...customInput({department:'engineering',approved:false},future),expectedKnowledgeRevision:'1'});
    assert.equal(frozenReplay.replayed,true);assert.equal(frozenReplay.job.knowledge.revision,'1');
    assert.deepEqual(frozenReplay.job.documentMetadata,customAccepted.job.documentMetadata);
  }catch(error){
    if(error instanceof assert.AssertionError)throw error;
    const code=typeof error?.code==='string'&&/^[A-Z0-9_]{1,80}$/.test(error.code)?error.code:'UNAVAILABLE';
    throw new Error(`Isolated ingestion integration failed (${code}).`);
  }
});
