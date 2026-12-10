import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {execFileSync} from 'node:child_process';
import {mkdir,writeFile,unlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import pg from 'pg';
import {runMigrationSession,grantCorpusBuildOperatorRole} from '../../../scripts/migrate-postgres.mjs';
import {createPrivateDirectory} from '../../../scripts/lib/rag-backup-state.mjs';
import {seedCorpusBuildFixture} from './test-fixtures/corpus-build-fixture.mjs';

registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);
  throw error;
}}});
const enabled=process.env.T08_SHARD_INTENTS_ALLOW_LOCAL_DRILL==='1';
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',windowsHide:true,timeout:60000}).trim();
const signatures=[
  'rag_prepare_corpus_shard_intents(uuid,text,text,uuid,bigint)',
  'rag_read_corpus_shard_intents(uuid,text,text,bigint)',
  'rag_corpus_shard_input_digest(uuid,text,text,integer)',
  'rag_corpus_shard_intent_receipt(public.corpus_shard_attempts)',
  'rag_keep_corpus_shard_attempt()',
  'rag_keep_corpus_shard_intent()',
];

test('private shard intents persist one fenced allocation without dispatch or fake resources',
  {skip:!enabled,timeout:180000},async()=>{
    const suffix=randomBytes(8).toString('hex'),name='rag-shard-intents-t08-'+suffix;
    const database='rag_shard_intents_test_'+suffix,owner='shard_owner',password=randomBytes(32).toString('hex');
    const role='shard_operator_'+suffix,rolePassword=randomBytes(32).toString('hex'),appRole='shard_app_'+suffix;
    const directory=path.resolve('.codex-tmp/t08-shard-intents-'+suffix),envPath=path.join(directory,'postgres.env');
    const reportPath=path.resolve('.codex-tmp/t08-shard-intents-drill-'+suffix+'.json');
    await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
    await writeFile(envPath,`POSTGRES_USER=${owner}\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=${database}\n`,{flag:'wx',mode:0o600});
    const report={profile:'t08-shard-intents-pg/v1',fixtureId:suffix,containerName:name,database,
      syntheticSqlSeals:true,providerCalls:0,modelCalls:0,providerDispatchAllowed:false,activeRootId:null,verified:{}};
    let containerId,db,operator,peer;
    await writeFile(reportPath,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
    try {
      containerId=docker('run','--pull=never','--rm','-d','--name',name,'--env-file',envPath,
        '--publish','127.0.0.1:0:5432','--tmpfs','/var/lib/postgresql/data:rw,size=512m','postgres:17-bookworm');
      assert.match(containerId,/^[a-f0-9]{64}$/);report.containerId=containerId;
      const ports=JSON.parse(docker('inspect',containerId,'--format','{{json .NetworkSettings.Ports}}'))['5432/tcp'];
      assert.equal(ports.length,1);assert.equal(ports[0].HostIp,'127.0.0.1');
      const options={host:'127.0.0.1',port:Number(ports[0].HostPort),database,user:owner,password,
        connectionTimeoutMillis:1000,statement_timeout:20000};
      for(let attempt=0;attempt<60;attempt++){
        const candidate=new pg.Client(options);
        try{await candidate.connect();db=candidate;break;}catch{await candidate.end().catch(()=>{});await delay(200);}
      }
      assert.ok(db);report.stage='migrations';
      await db.query(`create role "${appRole}" nosuperuser nocreatedb nocreaterole noinherit`);
      report.migrations=(await runMigrationSession(db,{appRole})).applied.length;
      assert.ok(report.migrations>=39,'the new shard intent protocol must be migrated');
      await db.query(`create role "${role}" login password '${rolePassword}' nosuperuser nocreatedb nocreaterole noinherit`);
      await grantCorpusBuildOperatorRole(db,role);
      operator=new pg.Client({...options,user:role,password:rolePassword});peer=new pg.Client({...options,user:role,password:rolePassword});
      await operator.connect();await peer.connect();
      const [{PostgresCorpusBuildStore},protocol,{assertCorpusBuildOperatorPostgresCapability}]=await Promise.all([
        import('./corpus-build-store.ts'),import('./corpus-shard-intents.ts'),import('./corpus-build-capability.ts')]);
      await assertCorpusBuildOperatorPostgresCapability(operator);
      report.stage='real-preparation';
      const scope={tenantId:'shard-t-'+suffix,corpusId:'shard-c-'+suffix};
      const fixture=await seedCorpusBuildFixture(db,{scope});
      const store=new PostgresCorpusBuildStore(operator,{env:fixture.env});
      const other=new PostgresCorpusBuildStore(peer,{env:fixture.env});
      const request=()=>({scope,requestId:randomUUID()});
      const newLease=async(leaseSeconds=90)=>{
        const binding=request();await store.request(binding);
        const leased=await store.claim({...binding,expectedFence:'0',leaseSeconds});
        return {...binding,token:leased.lease.token,fence:leased.lease.fence,leased};
      };
      const prepare=(client,input)=>client.query('select public.rag_prepare_corpus_shard_intents($1::uuid,$2::text,$3::text,$4::uuid,$5::bigint) as result',
        [input.requestId,input.scope.tenantId,input.scope.corpusId,input.token,input.fence]).then(result=>result.rows[0].result);
      const read=(client,input)=>client.query('select public.rag_read_corpus_shard_intents($1::uuid,$2::text,$3::text,$4::bigint) as result',
        [input.requestId,input.scope.tenantId,input.scope.corpusId,input.fence]).then(result=>result.rows[0].result);
      const members=async(binding)=>{
        const items=[];let afterDocumentId;
        do{const page=await store.readMembers({...binding,afterDocumentId,limit:2});items.push(...page.items);afterDocumentId=page.nextAfter??undefined;}while(afterDocumentId);
        return items;
      };
      const allocations=async(requestId)=>(await db.query('select count(*)::integer total from corpus_shard_attempts where request_id=$1',[requestId])).rows[0].total;
      const registry=async()=>(await db.query('select (select count(*)::integer from publication_resources) resources,(select count(*)::integer from publication_resource_roots) roots,(select count(*)::integer from document_publication_provider_seals) seals')).rows[0];

      report.stage='concurrent-idempotent-allocation';
      const input=await newLease(),beforeRegistry=await registry();
      const plans=await Promise.all([store.prepareShardIntents(input),other.prepareShardIntents(input)]);
      assert.deepEqual(plans[0],plans[1]);const plan=plans[0];
      assert.equal(await allocations(input.requestId),1);assert.deepEqual(await registry(),beforeRegistry);
      assert.equal((await db.query('select count(*)::integer total from corpus_shard_intents where request_id=$1',[input.requestId])).rows[0].total,8);
      assert.deepEqual(await store.prepareShardIntents(input),plan);assert.deepEqual(await store.readShardIntents(input),plan);
      assert.equal(plan.state,'not_dispatched');assert.equal(plan.layoutMode,'document');assert.equal(plan.activeRootId,null);
      assert.equal(plan.providerDispatchAllowed,false);assert.equal(plan.physicalDeletionAuthorized,false);
      assert.equal(plan.shards.length,8);assert.equal(plan.documentCount,fixture.docs.length);
      assert.equal(JSON.stringify(plan).includes(input.token),false);
      assert.equal(protocol.verifyCorpusShardIntentMembers(plan,await members(input)),true);
      assert.equal(protocol.computeCorpusShardIntentPlanDigest(plan),plan.planDigest);
      const inputDigests=protocol.computeCorpusShardInputDigests(scope,plan.indexFingerprint,await members(input));
      assert.deepEqual(plan.shards.map(shard=>shard.inputDigest),inputDigests);
      assert.ok(plan.shards.some(shard=>shard.documentCount===0));
      for(const shard of plan.shards){
        assert.equal(shard.inputDigest,(await db.query('select rag_corpus_shard_input_digest($1,$2,$3,$4) digest',
          [input.requestId,scope.tenantId,scope.corpusId,shard.shardId])).rows[0].digest);
        if(shard.chunkCount===0){assert.equal(shard.physicalGeneration,null);assert.equal(shard.milvus,null);assert.equal(shard.elasticsearch,null);}
        else for(const provider of ['milvus','elasticsearch']){
          assert.equal(shard[provider].reservedName,'rag_corpus_'+shard.physicalGeneration.replaceAll('-',''));
          assert.equal(shard[provider].backendId,null);assert.equal(shard[provider].resourceId,null);
        }
      }
      Object.assign(report.verified,{realPreparation:true,concurrentPrepareOneIdentity:true,atomicEightShards:true,
        stableReplay:true,sqlTypeScriptDigestParity:true,emptyShardsHaveNoResources:true,noRegistryOrSealMutation:true,noTokenInReceipt:true});

      report.stage='scope-and-lease-rejection';
      assert.equal(await store.readShardIntents({...input,scope:{...scope,corpusId:'absent'}}),undefined);
      assert.equal(await store.readShardIntents({...input,fence:'2'}),undefined);
      await assert.rejects(prepare(operator,{...input,token:randomUUID()}),error=>error.code==='P0001');
      await assert.rejects(prepare(operator,{...input,fence:'0'}),error=>error.code==='22023');
      await assert.rejects(prepare(operator,{...input,requestId:randomUUID()}),error=>error.code==='P0002');
      await operator.query('begin isolation level repeatable read');
      try{await assert.rejects(prepare(operator,input),error=>error.code==='55000');}finally{await operator.query('rollback');}
      await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()-interval '1 second' where request_id=$1",[input.requestId]);
      await assert.rejects(prepare(operator,input),error=>error.code==='P0001');assert.deepEqual(await store.readShardIntents(input),plan);
      const reclaimed=await store.claim({...input,expectedFence:input.fence,leaseSeconds:90});
      const newInput={...input,token:reclaimed.lease.token,fence:reclaimed.lease.fence};
      const nextPlan=await store.prepareShardIntents(newInput);assert.notEqual(nextPlan.attemptId,plan.attemptId);
      for(const [index,shard] of nextPlan.shards.entries())if(shard.chunkCount){
        assert.notEqual(shard.physicalGeneration,plan.shards[index].physicalGeneration);
        for(const provider of ['milvus','elasticsearch']){
          assert.notEqual(shard[provider].operationId,plan.shards[index][provider].operationId);
          assert.notEqual(shard[provider].reservedName,plan.shards[index][provider].reservedName);
        }
      }
      assert.deepEqual(await store.readShardIntents(input),plan);await assert.rejects(prepare(operator,input),error=>error.code==='P0001');
      assert.equal(await allocations(input.requestId),2);
      await store.abandon(newInput);assert.deepEqual(await store.readShardIntents(newInput),nextPlan);
      await assert.rejects(prepare(operator,newInput),error=>error.code==='P0001');
      const foreignScope={...scope,corpusId:'other-shard-c-'+suffix};
      await seedCorpusBuildFixture(db,{scope:foreignScope,documentIds:['foreign-source']});
      const foreignBinding={scope:foreignScope,requestId:input.requestId};
      await store.request(foreignBinding);
      const foreignLease=await store.claim({...foreignBinding,expectedFence:'0',leaseSeconds:90});
      const foreignPlan=await store.prepareShardIntents({...foreignBinding,token:foreignLease.lease.token,fence:foreignLease.lease.fence});
      assert.notEqual(foreignPlan.attemptId,plan.attemptId);
      assert.deepEqual(await store.readShardIntents(input),plan);
      assert.deepEqual(await store.readShardIntents({...foreignBinding,fence:'1'}),foreignPlan);
      await assert.rejects(prepare(operator,{...input,scope:foreignScope}),error=>error.code==='P0001');
      Object.assign(report.verified,{scopeAndFenceReadIsolation:true,wrongAndExpiredLeasesRejected:true,
        sameRequestUuidIndependentAcrossScopes:true,readCommittedRequired:true,newFenceUsesNewIdentities:true,historicalPlansSurviveReclaimAndAbandon:true});

      report.stage='lost-acknowledgment';
      const uncertainInput=await newLease();
      const uncertainClient={async query(sql,args){const result=await operator.query(sql,args);
        if(sql.includes('rag_prepare_corpus_shard_intents'))throw Object.assign(new Error('synthetic post-commit acknowledgement lost'),{code:'ECONNRESET'});
        return result;}};
      const uncertain=new PostgresCorpusBuildStore(uncertainClient,{env:fixture.env});
      await assert.rejects(uncertain.prepareShardIntents(uncertainInput),error=>error.code==='CORPUS_BUILD_UNKNOWN'&&error.requestId===uncertainInput.requestId);
      const recovered=await store.readShardIntents(uncertainInput);assert.ok(recovered);assert.deepEqual(await store.prepareShardIntents(uncertainInput),recovered);
      assert.equal(await allocations(uncertainInput.requestId),1);report.verified.lostAckReconcilesOriginalFence=true;

      report.stage='source-verification-crossing-expiry';
      const timed=await newLease(2);let blockedPreparation;
      await db.query('begin');
      try{
        await db.query('lock table public.document_publication_asset_chunks in access exclusive mode');
        blockedPreparation=prepare(operator,timed);blockedPreparation.catch(()=>{});let blocked=false;
        for(let poll=0;poll<50;poll++){
          await db.query('select pg_stat_clear_snapshot()');
          if((await db.query("select exists(select 1 from pg_stat_activity where usename=$1 and wait_event_type='Lock' and query like '%rag_prepare_corpus_shard_intents%') blocked",[role])).rows[0].blocked){blocked=true;break;}
          await delay(20);
        }
        assert.equal(blocked,true);await db.query("select pg_sleep(greatest(0,extract(epoch from $1::timestamptz-clock_timestamp()))+0.1)",[timed.leased.lease.expiresAt]);
        await db.query('commit');
      }catch(error){await db.query('rollback');await blockedPreparation?.catch(()=>{});throw error;}
      await assert.rejects(blockedPreparation,error=>error.code==='P0001');assert.equal(await allocations(timed.requestId),0);
      assert.equal(await read(operator,timed),null);report.verified.expiryDuringSourceScanRollsBack=true;

      report.stage='allocation-crossing-expiry';
      const delayed=await newLease(2);
      await db.query(`create function public.t08_delay_intent_seal() returns trigger language plpgsql set search_path=pg_catalog as $$
        begin if new.shard_id=7 then perform pg_sleep(greatest(0,extract(epoch from (select lease_expires_at from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(new.tenant_id,new.corpus_id,new.request_id))-clock_timestamp()))+0.1);end if;return new;end $$`);
      await db.query('create trigger zz_t08_delay_intent_seal before insert on public.corpus_shard_intents for each row execute function public.t08_delay_intent_seal()');
      try{await assert.rejects(prepare(operator,delayed),error=>error.code==='P0001');}
      finally{await db.query('drop trigger zz_t08_delay_intent_seal on public.corpus_shard_intents');await db.query('drop function public.t08_delay_intent_seal()');}
      assert.equal(await allocations(delayed.requestId),0);assert.equal(await read(operator,delayed),null);
      report.verified.expiryDuringPersistenceRollsBack=true;

      report.stage='operational-revisions-vs-input-identity';
      const semantic=await newLease(),semanticPlan=await store.prepareShardIntents(semantic);
      await db.query('update document_assets set metadata=metadata where tenant_id=$1 and corpus_id=$2 and external_document_id=$3',
        [scope.tenantId,scope.corpusId,fixture.docs[0].documentId]);
      await db.query('update document_publication_heads set revision=revision+1 where tenant_id=$1 and corpus_id=$2 and document_id=$3',
        [scope.tenantId,scope.corpusId,fixture.docs[0].documentId]);
      await assert.rejects(prepare(operator,semantic),error=>error.code==='P0038');
      const refreshed=await newLease(),refreshedPlan=await store.prepareShardIntents(refreshed);
      assert.notEqual(refreshedPlan.snapshotDigest,semanticPlan.snapshotDigest);
      assert.deepEqual(refreshedPlan.shards.map(shard=>shard.inputDigest),semanticPlan.shards.map(shard=>shard.inputDigest));
      await db.query("update document_assets set metadata=jsonb_set(metadata,'{operator_note}','\"semantic-change\"') where tenant_id=$1 and corpus_id=$2 and external_document_id=$3",
        [scope.tenantId,scope.corpusId,fixture.docs[0].documentId]);
      await assert.rejects(prepare(operator,refreshed),error=>error.code==='P0038');
      const changed=await newLease(),changedPlan=await store.prepareShardIntents(changed);
      assert.ok(changedPlan.shards.some((shard,index)=>shard.inputDigest!==refreshedPlan.shards[index].inputDigest));
      Object.assign(report.verified,{replayStillChecksCurrentSources:true,operationalRevisionsDoNotChangeShardInput:true,semanticMetadataChangesShardInput:true});

      report.stage='membership-and-configuration-drift';
      const addition=await newLease();await store.prepareShardIntents(addition);
      const added=await seedCorpusBuildFixture(db,{scope,documentIds:['added-source']});
      await assert.rejects(prepare(operator,addition),error=>error.code==='P0038');
      const withdrawal=await newLease();await store.prepareShardIntents(withdrawal);
      const head=(await db.query('select revision::text from document_publication_heads where tenant_id=$1 and corpus_id=$2 and document_id=$3',[scope.tenantId,scope.corpusId,added.docs[0].documentId])).rows[0];
      await db.query('select rag_request_publication_withdrawal($1,$2,$3,$4,$5,$6,$7,$8)',
        [randomUUID(),scope.tenantId,scope.corpusId,added.docs[0].documentId,head.revision,'shard-fixture','revoke',['trusted','reviewed','external','quarantined']]);
      await assert.rejects(prepare(operator,withdrawal),error=>error.code==='P0038');
      const configuration=await newLease(),configurationPlan=await store.prepareShardIntents(configuration);
      let state=await fixture.configStore.getState(scope);const config=structuredClone(state.active.config);config.answer.contextTokenBudget++;
      state=await fixture.configStore.saveDraft(scope,{expectedVersion:state.version,config,actorId:'shard-fixture',source:'manual'});
      await fixture.configStore.activate(scope,{expectedVersion:state.version,draftRevision:state.draft.revision,actorId:'shard-fixture'});
      await assert.rejects(prepare(operator,configuration),error=>error.code==='P0039');
      assert.deepEqual(await store.readShardIntents(configuration),configurationPlan);
      Object.assign(report.verified,{sourceAdditionAndOfficialWithdrawalBlockReplay:true,configurationDriftBlocksReplay:true,historicalReadIgnoresCurrentConfiguration:true});

      report.stage='private-permissions-and-hard-constraints';
      const rights=await db.query(`select count(*)::integer total,bool_and(not has_function_privilege($1,p.oid,'EXECUTE')) app_denied,
        bool_and(not exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE')) public_denied
        from pg_proc p where p.oid=any(array(select to_regprocedure(s) from unnest($2::text[]) s))`,[appRole,signatures.map(signature=>'public.'+signature)]);
      assert.deepEqual(rights.rows[0],{total:6,app_denied:true,public_denied:true});
      for(const table of ['corpus_shard_attempts','corpus_shard_intents'])await assert.rejects(operator.query('select * from public.'+table),error=>error.code==='42501');
      await db.query(`set role "${appRole}"`);
      try{for(const table of ['corpus_shard_attempts','corpus_shard_intents'])await assert.rejects(db.query('select * from public.'+table),error=>error.code==='42501');}
      finally{await db.query('reset role');}
      for(const signature of signatures.slice(2))assert.equal((await db.query('select has_function_privilege($1,to_regprocedure($2),\'EXECUTE\') allowed',[role,'public.'+signature])).rows[0].allowed,false);
      await db.query(`grant select(attempt_id) on public.corpus_shard_attempts to "${role}"`);
      try{await assert.rejects(assertCorpusBuildOperatorPostgresCapability(operator));}finally{await db.query(`revoke select(attempt_id) on public.corpus_shard_attempts from "${role}"`);}
      await assertCorpusBuildOperatorPostgresCapability(operator);
      for(const signature of ['rag_corpus_shard_input_digest(uuid,text,text,integer)','rag_corpus_build_hash(text[])']){
        await db.query(`grant execute on function public.${signature} to "${role}"`);
        try{await assert.rejects(assertCorpusBuildOperatorPostgresCapability(operator));}
        finally{await db.query(`revoke execute on function public.${signature} from "${role}"`);}
        await assertCorpusBuildOperatorPostgresCapability(operator);
      }
      for(const statement of ["update corpus_shard_attempts set provider_dispatch_allowed=true where request_id=$1",
        "update corpus_shard_attempts set active_root_id=gen_random_uuid() where request_id=$1",
        "update corpus_shard_attempts set physical_deletion_authorized=true where request_id=$1",
        "update corpus_shard_attempts set plan_sealed=false where request_id=$1",
        "update corpus_shard_intents set input_digest=input_digest where request_id=$1",
        "delete from corpus_shard_intents where request_id=$1","delete from corpus_shard_attempts where request_id=$1"])
        await assert.rejects(db.query(statement,[input.requestId]),error=>error.code==='23514');
      // INSERT does not execute the immutable UPDATE trigger: these exercise the hard CHECKs directly.
      for(const column of ['provider_dispatch_allowed','physical_deletion_authorized','active_root_id']){
        const value=column==='active_root_id'?'gen_random_uuid()':'true';
        await assert.rejects(db.query(`insert into public.corpus_shard_attempts(tenant_id,corpus_id,request_id,build_fence,attempt_id,
          config_head_version,config_revision,config_digest,index_fingerprint,member_digest,source_fingerprint,layout_digest,snapshot_digest,
          document_count,chunk_count,plan_digest,${column})
          select tenant_id,corpus_id,request_id,99,gen_random_uuid(),config_head_version,config_revision,config_digest,index_fingerprint,
          member_digest,source_fingerprint,layout_digest,snapshot_digest,document_count,chunk_count,plan_digest,${value}
          from public.corpus_shard_attempts where(tenant_id,corpus_id,request_id,build_fence)=($1,$2,$3,1)`,
          [scope.tenantId,scope.corpusId,input.requestId]),error=>error.code==='23514');
      }
      await db.query('begin');
      try{
        await db.query(`insert into public.corpus_shard_attempts(tenant_id,corpus_id,request_id,build_fence,attempt_id,
          config_head_version,config_revision,config_digest,index_fingerprint,member_digest,source_fingerprint,layout_digest,snapshot_digest,
          document_count,chunk_count,plan_digest)
          select tenant_id,corpus_id,request_id,99,gen_random_uuid(),config_head_version,config_revision,config_digest,index_fingerprint,
          member_digest,source_fingerprint,layout_digest,snapshot_digest,document_count,chunk_count,$4
          from public.corpus_shard_attempts where(tenant_id,corpus_id,request_id,build_fence)=($1,$2,$3,1)`,
          [scope.tenantId,scope.corpusId,input.requestId,'sha256:'+'0'.repeat(64)]);
        for(const shard of plan.shards){
          const generation=shard.chunkCount?randomUUID():null,reserved=generation?'rag_corpus_'+generation.replaceAll('-',''):null;
          await db.query(`insert into public.corpus_shard_intents(tenant_id,corpus_id,request_id,build_fence,shard_id,document_count,chunk_count,
            input_digest,physical_generation,milvus_operation_id,milvus_reserved_name,elasticsearch_operation_id,elasticsearch_reserved_name)
            values($1,$2,$3,99,$4,$5,$6,$7,$8,$9,$10,$11,$10)`,
            [scope.tenantId,scope.corpusId,input.requestId,shard.shardId,shard.documentCount,shard.chunkCount,shard.inputDigest,
              generation,generation?randomUUID():null,reserved,generation?randomUUID():null]);
        }
        await assert.rejects(db.query('update public.corpus_shard_attempts set plan_sealed=true where(tenant_id,corpus_id,request_id,build_fence)=($1,$2,$3,99)',
          [scope.tenantId,scope.corpusId,input.requestId]),error=>error.code==='23514'&&error.message==='corpus shard allocation digest differs');
      }finally{await db.query('rollback');}
      await assert.rejects(db.query("update corpus_shard_intents set milvus_backend_id=gen_random_uuid() where request_id=$1",[input.requestId]),error=>error.code==='23514');
      Object.assign(report.verified,{sixFunctionsDenyAppAndPublic:true,operatorCannotReadTablesOrExecuteHelpers:true,
        appCannotReadPrivateTables:true,columnOvergrantRejected:true,invokerHelperOvergrantRejected:true,immutablePlansAndChildren:true,
        dispatchRootDeletionAndRealIdsForbidden:true,hardChecksRejectIllegalInserts:true,unboundPlanDigestCannotSeal:true});
      report.documentCount=plan.documentCount;report.planDigest=plan.planDigest;report.status='passed';
    }catch(error){report.status='failed';report.error={name:error.name,message:error.message,code:error.code};throw error;}
    finally {
      await Promise.allSettled([db?.end(),operator?.end(),peer?.end()]);
      if(containerId){
        const inspect=JSON.parse(docker('inspect',containerId))[0];
        assert.equal(inspect.Id,containerId);assert.equal(inspect.Name,'/'+name);assert.equal(inspect.Config.Image,'postgres:17-bookworm');
        assert.deepEqual(inspect.HostConfig.Tmpfs,{'/var/lib/postgresql/data':'rw,size=512m'});
        assert.equal(inspect.Mounts.filter(mount=>mount.Type==='volume'||mount.Type==='bind').length,0);
        docker('stop',containerId);report.containerRemoved=true;
      }
      await unlink(envPath);report.testCredentialsDestroyed=true;
      await writeFile(reportPath,JSON.stringify(report,null,2));process.stdout.write(JSON.stringify({shardIntentDrill:report.status,reportPath})+'\n');
    }
  });
