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
import {CORPUS_BUILD_FUNCTIONS} from './corpus-build-capability-sql.mjs';
import {seedCorpusBuildFixture} from './test-fixtures/corpus-build-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const enabled=process.env.T08_CORPUS_BUILD_ALLOW_LOCAL_DRILL==='1';
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',windowsHide:true,timeout:60000}).trim();
test('private corpus builds bind real preparation, UTF8 frames, scoped idempotency and DB-clock lease fencing',{skip:!enabled,timeout:180000},async()=>{
 const suffix=randomBytes(8).toString('hex'),name='rag-corpus-build-t08-'+suffix,database='rag_corpus_build_test_'+suffix,owner='corpus_owner',password=randomBytes(32).toString('hex'),role='corpus_operator_'+suffix,rolePassword=randomBytes(32).toString('hex'),appRole='corpus_app_'+suffix;
 const directory=path.resolve('.codex-tmp/t08-corpus-build-'+suffix),envPath=path.join(directory,'postgres.env'),reportPath=path.resolve('.codex-tmp/t08-corpus-build-drill-'+suffix+'.json');await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
 await writeFile(envPath,`POSTGRES_USER=${owner}
POSTGRES_PASSWORD=${password}
POSTGRES_DB=${database}
`,{flag:'wx',mode:0o600});const report={profile:'t08-corpus-build-foundation-pg/v1',fixtureId:suffix,containerName:name,database,syntheticSqlSeals:true,providerCalls:0,modelCalls:0,activeRootId:null,providerDispatchAllowed:false};let id,db,operator,peer;
 await writeFile(reportPath,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
 try{
  id=docker('run','--pull=never','--rm','-d','--name',name,'--env-file',envPath,'--publish','127.0.0.1:0:5432','--tmpfs','/var/lib/postgresql/data:rw,size=512m','postgres:17-bookworm');assert.match(id,/^[a-f0-9]{64}$/);report.containerId=id;
  const ports=JSON.parse(docker('inspect',id,'--format','{{json .NetworkSettings.Ports}}'))['5432/tcp'];assert.equal(ports.length,1);assert.equal(ports[0].HostIp,'127.0.0.1');const options={host:'127.0.0.1',port:Number(ports[0].HostPort),database,user:owner,password,connectionTimeoutMillis:1000,statement_timeout:20000};
  for(let i=0;i<60;i++){const c=new pg.Client(options);try{await c.connect();db=c;break;}catch{await c.end().catch(()=>{});await delay(200);}}assert.ok(db);
  await db.query(`create role "${appRole}" nosuperuser nocreatedb nocreaterole noinherit`);report.stage='migrations';report.migrations=(await runMigrationSession(db,{appRole})).applied.length;assert.ok(report.migrations>=38);
  await db.query(`create role "${role}" login password '${rolePassword}' nosuperuser nocreatedb nocreaterole noinherit`);await grantCorpusBuildOperatorRole(db,role);
  operator=new pg.Client({...options,user:role,password:rolePassword});peer=new pg.Client({...options,user:role,password:rolePassword});await operator.connect();await peer.connect();
  const [{PostgresCorpusBuildStore},{verifySnapshotMembers,corpusBuildShardId,corpusBuildFrameHash},{assertCorpusBuildOperatorPostgresCapability}]=await Promise.all([import('./corpus-build-store.ts'),import('./corpus-build-protocol.ts'),import('./corpus-build-capability.ts')]);
  await assertCorpusBuildOperatorPostgresCapability(operator);
  await db.query(`grant select(id) on public.document_assets to "${role}"`);
  try { await assert.rejects(assertCorpusBuildOperatorPostgresCapability(operator)); }
  finally { await db.query(`revoke select(id) on public.document_assets from "${role}"`); }
  await assertCorpusBuildOperatorPostgresCapability(operator);
  const functionRights=await db.query(`select count(*)::integer as total,
    bool_and(not has_function_privilege($1,p.oid,'EXECUTE')) as app_denied,
    bool_and(not exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      where a.grantee=0 and a.privilege_type='EXECUTE')) as public_denied
    from pg_proc p where p.oid=any(array(select to_regprocedure(s) from unnest($2::text[]) s))`,
    [appRole,CORPUS_BUILD_FUNCTIONS.map(x=>'public.'+x)]);
  assert.deepEqual(functionRights.rows[0],{total:CORPUS_BUILD_FUNCTIONS.length,app_denied:true,public_denied:true});

  const scope={tenantId:'corpus-t-'+suffix,corpusId:'corpus-c-'+suffix};report.stage='real-preparation';const fixture=await seedCorpusBuildFixture(db,{scope});
  const store=new PostgresCorpusBuildStore(operator,{env:fixture.env}),other=new PostgresCorpusBuildStore(peer,{env:fixture.env});
  const call=async(client,name,args)=>{const result=await client.query('select public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') as result',args);return result.rows[0].result;};
  report.stage='utf8-hash-frames';for(const text of['ASCII','中文','emoji😀','测试🧪','x'.repeat(256)])assert.equal((await db.query('select rag_corpus_build_shard($1) value',[text])).rows[0].value,corpusBuildShardId(text));
  for(const frame of[['a','中😀','0','768'],['corpus-build/members/v1','0']])assert.equal((await db.query('select rag_corpus_build_hash($1::text[]) value',[frame])).rows[0].value,corpusBuildFrameHash(frame));
  const request={scope,requestId:randomUUID()};report.stage='snapshot-request';const receipt=await store.request(request);assert.equal(receipt.state,'pending');assert.equal(receipt.documentCount,fixture.docs.length);assert.equal(receipt.chunkCount,fixture.docs.length);assert.equal(receipt.providerDispatchAllowed,false);assert.equal(receipt.activeRootId,null);assert.equal(receipt.fence,'0');assert.equal(receipt.leaseExpiresAt,null);
  assert.deepEqual(await store.request(request),receipt);await assert.rejects(call(operator,'rag_request_corpus_build',[request.requestId,scope.tenantId,scope.corpusId,{...fixture.knowledge,headVersion:'999'}]),e=>e.code==='P0001');
  const members=[];let after;do{const page=await store.readMembers({...request,afterDocumentId:after,limit:2});members.push(...page.items);after=page.nextAfter??undefined;}while(after);assert.equal(members.length,fixture.docs.length);assert.equal(verifySnapshotMembers(receipt,members),true);
  assert.equal((await store.read({...request,scope:{...scope,corpusId:'absent'}})),undefined);await assert.rejects(store.readMembers({...request,requestId:randomUUID()}),e=>e.status===404);
  await db.query("update document_assets set metadata=jsonb_set(metadata,'{chunks}','999999') where tenant_id=$1 and corpus_id=$2",[scope.tenantId,scope.corpusId]);const untrustedCount={scope,requestId:randomUUID()},honest=await store.request(untrustedCount);assert.equal(honest.chunkCount,fixture.docs.length);
  report.stage='claim-race';const race=await Promise.allSettled([store.claim({...untrustedCount,expectedFence:'0',leaseSeconds:30}),other.claim({...untrustedCount,expectedFence:'0',leaseSeconds:30})]);assert.equal(race.filter(r=>r.status==='fulfilled').length,1);assert.equal(race.find(r=>r.status==='rejected').reason.status,409);const lease=race.find(r=>r.status==='fulfilled').value;
  const read=await store.read(untrustedCount);assert.equal(Object.hasOwn(read,'lease'),false);assert.equal(Object.hasOwn(read,'token'),false);
  const renewed=await store.renew({...untrustedCount,token:lease.lease.token,fence:lease.lease.fence,leaseSeconds:40});assert.equal(renewed.lease.token,lease.lease.token);
  await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()-interval '1 second' where request_id=$1",[untrustedCount.requestId]);await assert.rejects(store.renew({...untrustedCount,...lease.lease,leaseSeconds:30}),e=>e.status===409);
  const reclaimed=await store.claim({...untrustedCount,expectedFence:lease.lease.fence,leaseSeconds:30});assert.notEqual(reclaimed.lease.token,lease.lease.token);assert.equal(reclaimed.lease.fence,'2');await assert.rejects(store.abandon({...untrustedCount,...lease.lease}),e=>e.status===409);
  report.stage='renewal-crossing-expiry';
  const timedRequest={scope,requestId:randomUUID()};await store.request(timedRequest);
  const timedLease=await store.claim({...timedRequest,expectedFence:'0',leaseSeconds:2});
  await db.query('begin');let renewal;
  try {
    await db.query('lock table public.document_publication_asset_chunks in access exclusive mode');
    renewal=store.renew({...timedRequest,...timedLease.lease,leaseSeconds:30});renewal.catch(()=>{});
    let blocked=false;
    for(let i=0;i<50;i++) {
      await db.query('select pg_stat_clear_snapshot()');
      const activity=await db.query("select exists(select 1 from pg_stat_activity where usename=$1 and wait_event_type='Lock' and query like '%rag_renew_corpus_build%') as blocked",[role]);
      if(activity.rows[0].blocked){blocked=true;break;}await delay(20);
    }
    assert.equal(blocked,true,'renewal must reach source verification before expiry');
    await db.query("select pg_sleep(greatest(0,extract(epoch from $1::timestamptz-clock_timestamp()))+0.1)",[timedLease.lease.expiresAt]);
    await db.query('commit');
  }catch(error){await db.query('rollback');await renewal?.catch(()=>{});throw error;}
  await assert.rejects(renewal,e=>e.code==='CORPUS_BUILD_CONFLICT');
  assert.deepEqual(await store.read(timedRequest),timedLease.receipt);
  await store.abandon({...timedRequest,...timedLease.lease});
  report.stage='source-drift';await db.query("update document_assets set metadata=jsonb_set(metadata,'{operator_note}','\"changed\"') where tenant_id=$1 and corpus_id=$2 and external_document_id=$3",[scope.tenantId,scope.corpusId,fixture.docs[0].documentId]);await assert.rejects(store.renew({...untrustedCount,...reclaimed.lease,leaseSeconds:30}),e=>e.code==='CORPUS_BUILD_SOURCE_CHANGED');
  const abandoned=await store.abandon({...untrustedCount,...reclaimed.lease});assert.equal(abandoned.state,'abandoned');assert.deepEqual(await store.abandon({...untrustedCount,...reclaimed.lease}),abandoned);await assert.rejects(store.claim({...untrustedCount,expectedFence:'2',leaseSeconds:30}),e=>e.status===409);
  await assert.rejects(store.claim({...request,expectedFence:'0',leaseSeconds:30}),e=>e.code==='CORPUS_BUILD_SOURCE_CHANGED');
  report.stage='membership-drift';
  const addedRequest={scope,requestId:randomUUID()};await store.request(addedRequest);
  const additional=await seedCorpusBuildFixture(db,{scope,documentIds:['new-source']});
  await assert.rejects(store.claim({...addedRequest,expectedFence:'0',leaseSeconds:30}),e=>e.code==='CORPUS_BUILD_SOURCE_CHANGED');
  const revokedRequest={scope,requestId:randomUUID()};await store.request(revokedRequest);
  const head=(await db.query('select revision::text from document_publication_heads where tenant_id=$1 and corpus_id=$2 and document_id=$3',[scope.tenantId,scope.corpusId,additional.docs[0].documentId])).rows[0];
  await call(db,'rag_request_publication_withdrawal',[randomUUID(),scope.tenantId,scope.corpusId,additional.docs[0].documentId,head.revision,'corpus-fixture','revoke',['trusted','reviewed','external','quarantined']]);
  await assert.rejects(store.claim({...revokedRequest,expectedFence:'0',leaseSeconds:30}),e=>e.code==='CORPUS_BUILD_SOURCE_CHANGED');
  report.stage='repeatable-read-rejected';
  await operator.query('begin isolation level repeatable read');
  try{await assert.rejects(call(operator,'rag_claim_corpus_build',[request.requestId,scope.tenantId,scope.corpusId,'0',30]),e=>e.code==='55000');}
  finally{await operator.query('rollback');}
  report.stage='configuration-drift';const cfgRequest={scope,requestId:randomUUID()},cfgReceipt=await store.request(cfgRequest);let state=await fixture.configStore.getState(scope);const config=structuredClone(state.active.config);config.answer.contextTokenBudget=config.answer.contextTokenBudget+1;state=await fixture.configStore.saveDraft(scope,{expectedVersion:state.version,config,actorId:'corpus-fixture',source:'manual'});await fixture.configStore.activate(scope,{expectedVersion:state.version,draftRevision:state.draft.revision,actorId:'corpus-fixture'});
  await assert.rejects(store.claim({...cfgRequest,expectedFence:'0',leaseSeconds:30}),e=>e.code==='CORPUS_BUILD_CONFIG_CHANGED');assert.deepEqual(await store.read(cfgRequest),cfgReceipt);
  report.stage='lost-ack';const uncertainInput={scope,requestId:randomUUID()},uncertainClient={async query(sql,args){const result=await operator.query(sql,args);if(sql.includes('rag_request_corpus_build'))throw Object.assign(new Error('synthetic commit acknowledgement lost'),{code:'ECONNRESET'});return result;}};
  const uncertain=new PostgresCorpusBuildStore(uncertainClient,{env:fixture.env});await assert.rejects(uncertain.request(uncertainInput),e=>e.status===503&&e.requestId===uncertainInput.requestId);assert.equal((await store.read(uncertainInput)).state,'pending');
  report.stage='scoped-request-identity';
  const foreignScope={...scope,corpusId:'other-c-'+suffix};
  await seedCorpusBuildFixture(db,{scope:foreignScope,documentIds:['other-source']});
  const foreign=await store.request({scope:foreignScope,requestId:request.requestId});
  assert.equal(foreign.requestId,request.requestId);assert.equal(foreign.corpusId,foreignScope.corpusId);
  assert.equal((await store.read(request)).corpusId,scope.corpusId);
  report.stage='missing-prepared-configuration';
  const missingScope={...scope,corpusId:'unbound-c-'+suffix};
  await seedCorpusBuildFixture(db,{scope:missingScope,documentIds:['unbound-source'],includeKnowledgeIdentity:false});
  await assert.rejects(store.request({scope:missingScope,requestId:randomUUID()}),e=>e.code==='CORPUS_BUILD_SOURCE_CHANGED');
  report.stage='incompatible-index-recipe';
  const recipeScope={...scope,corpusId:'wrong-recipe-c-'+suffix};
  const recipeFixture=await seedCorpusBuildFixture(db,{scope:recipeScope,documentIds:[]});
  await assert.rejects(store.request({scope:recipeScope,requestId:randomUUID()}),e=>e.code==='CORPUS_BUILD_CAPACITY_EXCEEDED');
  let recipeState=await recipeFixture.configStore.getState(recipeScope);
  const changedRecipe=structuredClone(recipeState.active.config);changedRecipe.ingestion.chunking.sizeChars+=50;
  recipeState=await recipeFixture.configStore.saveDraft(recipeScope,{expectedVersion:recipeState.version,config:changedRecipe,actorId:'corpus-fixture',source:'manual'});
  await assert.rejects(recipeFixture.configStore.activate(recipeScope,{expectedVersion:recipeState.version,draftRevision:recipeState.draft.revision,actorId:'corpus-fixture'}),e=>e.code==='KNOWLEDGE_CONFIG_REINDEX_REQUIRED');
  // Disaster injection: real preparation with an incorrect draft recipe binding,
  // plus synthetic SQL seals. The normal activation guard remains enabled.
  await seedCorpusBuildFixture(db,{scope:recipeScope,documentIds:['wrong-recipe-source'],knowledgeIdentityOverride:{source:'active',revision:recipeState.draft.revision,configDigest:recipeState.draft.configDigest,indexFingerprint:recipeState.draft.indexFingerprint}});
  await assert.rejects(store.request({scope:recipeScope,requestId:randomUUID()}),e=>e.code==='CORPUS_BUILD_SOURCE_CHANGED');
  report.stage='hard-checks-and-private-access';await assert.rejects(db.query("update corpus_build_requests set layout_mode='corpus' where request_id=$1",[request.requestId]),e=>['23514'].includes(e.code));await assert.rejects(db.query('update corpus_build_requests set provider_dispatch_allowed=true where request_id=$1',[request.requestId]),e=>e.code==='23514');await assert.rejects(db.query('update corpus_build_requests set active_root_id=gen_random_uuid() where request_id=$1',[request.requestId]),e=>e.code==='23514');
  await assert.rejects(operator.query('select * from corpus_build_requests'),e=>e.code==='42501');await assert.rejects(operator.query('select rag_corpus_build_shard($1)',['hidden']),e=>e.code==='42501');await db.query(`set role "${appRole}"`);try{await assert.rejects(db.query('select rag_read_corpus_build($1,$2,$3)',[request.requestId,scope.tenantId,scope.corpusId]),e=>e.code==='42501');}finally{await db.query('reset role');}
  await assert.rejects(db.query('update corpus_build_members set member_json=member_json where request_id=$1',[request.requestId]),e=>e.code==='23514');await assert.rejects(db.query('delete from corpus_build_requests where request_id=$1',[request.requestId]),e=>e.code==='23514');
  report.stage='damaged-source-chain';await db.query('alter table document_publication_asset_chunks disable trigger document_publication_chunk_immutable');try{await db.query("update document_publication_asset_chunks set payload=jsonb_set(payload,'{embeddingBase64}',to_jsonb('AAAA'::text)) where document_id=$1",[fixture.docs[1].documentId]);}finally{await db.query('alter table document_publication_asset_chunks enable trigger document_publication_chunk_immutable');}await assert.rejects(store.request({scope,requestId:randomUUID()}),e=>e.code==='CORPUS_BUILD_SOURCE_CHANGED');
  report.verified={realPreparationFloat32:true,utf8FrameParity:true,memberDigestParity:true,stableRequestReplay:true,foreignScopeSameRequestIndependent:true,privateReadNoToken:true,scopedRead404:true,catalogCountsNotTrusted:true,concurrentClaims:true,databaseClockExpiry:true,renewalCrossingExpiryRejected:true,newFenceAndTokenOnReclaim:true,oldTokenRejected:true,sourceMetadataDrift:true,sourceAdditionAndRevocationDrift:true,readCommittedRequired:true,configurationDrift:true,compatibleOldRecipeAccepted:true,missingPreparedRecipeRejected:true,incompatiblePreparedRecipeRejected:true,incompatibleActivationStillBlocked:true,emptyCorpusCapacityRejected:true,lostAcknowledgmentReconciled:true,noActivationPossible:true,privateTablesAndHelpersDenied:true,allSixPublicAndAppDenied:true,columnSelectOvergrantRejected:true,immutableMembersAndHeaders:true,corruptVectorRejected:true};report.documentCount=receipt.documentCount;report.snapshotDigest=receipt.snapshotDigest;report.status='passed';
 }catch(error){report.status='failed';report.error={name:error.name,message:error.message,code:error.code};throw error;}
 finally{await Promise.allSettled([db?.end(),operator?.end(),peer?.end()]);if(id){const inspect=JSON.parse(docker('inspect',id))[0];assert.equal(inspect.Id,id);assert.equal(inspect.Name,'/'+name);assert.equal(inspect.Config.Image,'postgres:17-bookworm');assert.deepEqual(inspect.HostConfig.Tmpfs,{'/var/lib/postgresql/data':'rw,size=512m'});assert.equal(inspect.Mounts.filter(m=>m.Type==='volume'||m.Type==='bind').length,0);docker('stop',id);report.containerRemoved=true;}await unlink(envPath);report.testCredentialsDestroyed=true;await writeFile(reportPath,JSON.stringify(report,null,2));process.stdout.write(JSON.stringify({corpusBuildDrill:report.status,reportPath})+'\n');}
});
