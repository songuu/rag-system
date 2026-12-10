import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import pg from 'pg';
import {withCorpusRootFixture} from './corpus-root-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(error){if(error.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw error;}}});
const enabled=process.env.T08_CORPUS_BACKUP_ALLOW_LOCAL_DRILL==='1';
const entries=['rag_acquire_corpus_backup_pin(uuid,uuid,text,text,jsonb)','rag_read_corpus_backup_pin(uuid,uuid,text,text,boolean)','rag_finish_corpus_backup_pin(uuid,uuid,text,text,boolean)'];
const frame=values=>{const hash=createHash('sha256');for(const value of values){const bytes=Buffer.from(String(value));const size=Buffer.alloc(4);size.writeUInt32BE(bytes.length);hash.update(size);hash.update(bytes);}return 'sha256:'+hash.digest('hex');};
const inventoryDigest=receipt=>frame(['corpus-backup/inventory/v1',receipt.pinId,receipt.tenantId,receipt.corpusId,receipt.roots.length,receipt.resources.length,
 ...receipt.roots.map(root=>frame(['corpus-backup/root/v1',root.rootId,root.generation,root.state,root.rootDigest,root.resourceVectorDigest,root.resourceReferenceIds.length,...root.resourceReferenceIds])),
 ...receipt.resources.map(resource=>frame(['corpus-backup/resource/v1',...['provider','shardId','physicalGeneration','resourceReferenceId','resourceEpoch','sealAttemptId','operationId','backendId','backendIdentity','resourceId','resourceName','rowCount','manifestDigest','sealDigest','schemaDigest','bindingJson'].map(key=>resource[key])]))]);
async function backupClient(ctx){
 const role='corpus_backup_'+randomBytes(6).toString('hex'),password=randomBytes(32).toString('hex');
 await ctx.db.query(`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);
 const {grantCorpusBackupRole}=await import('../migrate-postgres.mjs');await grantCorpusBackupRole(ctx.db,role);
 const client=new pg.Client({...ctx.options,user:role,password});ctx.addClient(client);await client.connect();
 return {client,role};
}
const invoke=async(client,name,args)=>(await client.query('select public.'+name+'('+args.map((_,index)=>'$'+(index+1)).join(',')+') result',args)).rows[0].result;
const pinCalls=(ctx,client)=>({
 acquire:(pinId,secret,actor=ctx.actor)=>invoke(client,'rag_acquire_corpus_backup_pin',[pinId,secret,ctx.scope.tenantId,ctx.scope.corpusId,actor]),
 read:(pinId,secret,current=true)=>invoke(client,'rag_read_corpus_backup_pin',[pinId,secret,ctx.scope.tenantId,ctx.scope.corpusId,current]),
 finish:(pinId,secret,settled=true)=>invoke(client,'rag_finish_corpus_backup_pin',[pinId,secret,ctx.scope.tenantId,ctx.scope.corpusId,settled]),
});

test('managed backup pin includes retained roots and deduplicates nine physical shard pairs',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 for(const entry of entries)assert.ok((await ctx.db.query('select to_regprocedure($1)::text name',['public.'+entry])).rows[0].name,'Missing managed backup entry: '+entry);
 const {seedCorpusBuildFixture}=await import('../../src/lib/documents/test-fixtures/corpus-build-fixture.mjs');
 const original='bounded-feed-document',originalShard=(await ctx.db.query('select rag_corpus_build_shard($1) n',[original])).rows[0].n,documentIds=[];
 for(let shard=0;shard<8;shard++){if(shard===originalShard)continue;for(let index=0;index<1000;index++){const id='backup-shard-'+shard+'-'+index;if((await ctx.db.query('select rag_corpus_build_shard($1) n',[id])).rows[0].n===shard){documentIds.push(id);break;}}}
 await seedCorpusBuildFixture(ctx.db,{scope:ctx.scope,documentIds});
 const first=await ctx.seedPublishedRoot();assert.equal(first.root.shards.length,8);
 await seedCorpusBuildFixture(ctx.db,{scope:ctx.scope,documentIds:[original]});
 const input=await ctx.newLease(),changed=await ctx.seedSealForInput({...input,shardId:originalShard});
 const selections=first.root.shards.map(shard=>shard.shardId===originalShard?{shardId:shard.shardId,kind:'seal',sealAttemptId:changed.receipt.attempt.sealAttemptId}:{shardId:shard.shardId,kind:'reuse',fromRootId:first.root.rootId});
 const prepared=await ctx.prepare(input,{selections}),second=await ctx.commit(prepared,input);assert.equal(second.root.shards.filter(shard=>shard.reusedFromRootId===first.root.rootId).length,7);
 const {client,role}=await backupClient(ctx),calls=pinCalls(ctx,client),pinId=randomUUID(),secret=randomUUID();
 const receipt=await calls.acquire(pinId,secret);assert.equal(receipt.profile,'corpus-backup-pin/v1');assert.equal(receipt.state,'active');
 assert.equal(receipt.roots.length,2);assert.deepEqual(receipt.roots.map(root=>root.state),['retained','active']);assert.equal(receipt.resources.length,18);
 assert.equal(receipt.roots.flatMap(root=>root.resourceReferenceIds).length,32);assert.equal(receipt.inventoryDigest,inventoryDigest(receipt));
 assert.equal((await ctx.db.query('select count(*)::integer n from publication_resource_pin_members where pin_id=$1',[pinId])).rows[0].n,18);
 assert.deepEqual(await calls.acquire(pinId,secret),receipt);assert.deepEqual(await calls.read(pinId,secret),receipt);
 assert.equal(receipt.archiveComplete,false);assert.equal(receipt.onlineActivationAllowed,false);assert.equal(receipt.physicalDeletionAuthorized,false);
 for(const resource of receipt.resources){const binding=JSON.parse(resource.bindingJson);assert.equal(binding.resourceId,resource.resourceId);assert.equal(binding.tenantId,ctx.scope.tenantId);assert.equal(binding.corpusId,ctx.scope.corpusId);assert.equal(Object.hasOwn(binding,'ownerToken'),false);}
 const alias=(await ctx.db.query("select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prorettype<>'trigger'::regtype and has_function_privilege($1,p.oid,'execute') order by proname",[role])).rows.map(row=>row.proname);
 assert.deepEqual(alias,entries.map(entry=>entry.split('(')[0]).sort());
 await assert.rejects(client.query('select * from corpus_backup_pins'),error=>error.code==='42501');
 for(const oldRole of [ctx.appRole,ctx.operatorRole,ctx.coordinatorRole,ctx.publisherRole,ctx.sharedReaderRole])for(const entry of entries)assert.equal((await ctx.db.query("select has_function_privilege($1,to_regprocedure('public.'||$2),'execute') allowed",[oldRole,entry])).rows[0].allowed,false);
 for(const action of [()=>calls.read(pinId,randomUUID()),()=>calls.finish(pinId,randomUUID()),()=>calls.acquire(pinId,randomUUID())])await assert.rejects(action,error=>['P0001','P0002'].includes(error.code));
 await assert.rejects(invoke(client,'rag_read_corpus_backup_pin',[pinId,secret,ctx.scope.tenantId,'wrong-corpus',false]),error=>error.code==='P0002');
 const methods=[()=>ctx.db.query('select rag_finish_publication_resource_pin($1,$2,null,null,true)',[pinId,'backup']),()=>ctx.db.query('select rag_finish_publication_backup_pin($1,true)',[pinId]),()=>ctx.db.query('select rag_reconcile_publication_resource_pin($1,$2)',[pinId,'sha256:'+'a'.repeat(64)])];
 for(const method of methods)await assert.rejects(method,error=>error.code==='42501');
 const next=await ctx.newLease(),reused=second.root.shards.map(shard=>({shardId:shard.shardId,kind:'reuse',fromRootId:second.root.rootId}));
 await ctx.commit(await ctx.prepare(next,{selections:reused}),next);
 assert.deepEqual(await calls.read(pinId,secret),receipt,'New roots and legitimate resource epochs must not rebind the frozen backup.');
 assert.deepEqual(await calls.acquire(pinId,secret),receipt);
 const pendingId=randomUUID(),pendingSecret=randomUUID();await client.query('begin');
 try{
  await calls.acquire(pendingId,pendingSecret);await ctx.db.query("set statement_timeout='1000ms'");
  try{
   await assert.rejects(ctx.db.query('select rag_finish_publication_backup_pin($1,true)',[pendingId]),error=>['P0002','42501'].includes(error.code));
   await assert.rejects(ctx.db.query('select rag_reconcile_publication_resource_pin($1,$2)',[pendingId,'sha256:'+'c'.repeat(64)]),error=>['P0002','42501'].includes(error.code));
  }finally{await ctx.db.query("set statement_timeout='30000ms'");}
  await client.query('commit');
 }catch(error){await client.query('rollback');throw error;}
 assert.equal((await calls.read(pendingId,pendingSecret)).state,'active');await calls.finish(pendingId,pendingSecret);
 await ctx.db.query('update rag_auth_principals set disabled=true where id=$1',[ctx.actor.actorId]);
 await assert.rejects(calls.read(pinId,secret),error=>error.code==='42501');assert.deepEqual(await calls.read(pinId,secret,false),receipt);
 await ctx.db.query('update rag_auth_principals set disabled=false where id=$1',[ctx.actor.actorId]);
 assert.equal((await calls.finish(pinId,secret,false)).state,'unknown');await assert.rejects(calls.finish(pinId,secret,true),error=>error.code==='P0001');
 for(const method of methods)await assert.rejects(method,error=>error.code==='42501');
 assert.equal((await calls.read(pinId,secret,false)).state,'unknown');await assert.rejects(calls.read(pinId,secret,true),error=>error.code==='P0001');
 const otherPin=randomUUID(),otherSecret=randomUUID();await calls.acquire(otherPin,otherSecret);assert.equal((await calls.finish(otherPin,otherSecret)).state,'released');
 await assert.rejects(calls.finish(otherPin,otherSecret,false),error=>error.code==='P0001');assert.equal((await calls.read(otherPin,otherSecret,false)).state,'released');
 ctx.report.profile='t08-corpus-backup-pins-pg/v1';ctx.report.verified={twoRootsNinePairs:true,historicalEpochSupported:true,secretReplayFrozen:true,oldRolesNotExpanded:true,legacyFinishReconcileDenied:true,pendingAcquireLegacyFinishDenied:true,unknownRetained:true,currentOwnerRequired:true};
},{chunks:2}));

test('managed backup rejects partial restore, GC, late unknown, non-owner and capacity faults',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 const first=await ctx.seedPublishedRoot(),{client}=await backupClient(ctx),calls=pinCalls(ctx,client),pinId=randomUUID(),secret=randomUUID();
 const receipt=await calls.acquire(pinId,secret),ownerCalls=pinCalls(ctx,ctx.db),resource=receipt.resources[0];
 const {assertCorpusBackupPostgresCapability}=await import('../../src/lib/documents/corpus-backup-capability.ts');await assertCorpusBackupPostgresCapability(client);
 const role=(await client.query('select current_user name')).rows[0].name;
 await ctx.db.query(`grant select(secret_hash) on public.corpus_backup_pins to "${role}"`);
 try{await assert.rejects(assertCorpusBackupPostgresCapability(client),/capability/);}finally{await ctx.db.query(`revoke select(secret_hash) on public.corpus_backup_pins from "${role}"`);}
 await assertCorpusBackupPostgresCapability(client);
 for(const role of ['member','admin']){
  const actor={...ctx.actor,actorId:randomUUID(),role};
  await ctx.db.query('insert into rag_auth_principals(id,issuer,subject) values($1,$2,$1)',[actor.actorId,'https://backup-owner-fixture.invalid']);
  await ctx.db.query('insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$2,$3)',[actor.actorId,ctx.scope.tenantId,role]);
  await ctx.db.query('insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,$4)',[actor.actorId,ctx.scope.tenantId,ctx.scope.corpusId,role]);
  await assert.rejects(calls.acquire(randomUUID(),randomUUID(),actor),error=>error.code==='42501');
 }
 await client.query('begin isolation level repeatable read');try{await assert.rejects(calls.acquire(randomUUID(),randomUUID()),error=>error.code==='55000');}finally{await client.query('rollback');}
 await assert.rejects(ctx.db.query('update corpus_backup_pins set actor_json=actor_json where pin_id=$1',[pinId]),error=>error.code==='23514');
 const faults=[
  ['delete from publication_resource_pin_members where pin_id=$1 and resource_id=$2',[pinId,resource.resourceReferenceId],()=>ownerCalls.read(pinId,secret,false)],
  ['delete from corpus_publication_root_shards where root_id=$1',[first.root.rootId],()=>ownerCalls.read(pinId,secret)],
  ['delete from corpus_publication_root_members where root_id=$1',[first.root.rootId],()=>ownerCalls.read(pinId,secret)],
  ['delete from corpus_build_members where(tenant_id,corpus_id,request_id)=($1,$2,$3)',[ctx.scope.tenantId,ctx.scope.corpusId,first.root.requestId],()=>ownerCalls.read(pinId,secret)],
  ["update publication_resources set state='gc_fenced',epoch=epoch+1 where id=$1",[resource.resourceReferenceId],()=>ownerCalls.acquire(randomUUID(),randomUUID())],
  ["update corpus_provider_operations set state='unknown',event_revision=event_revision+1 where operation_id=$1",[resource.operationId],()=>ownerCalls.read(pinId,secret)],
 ];
 for(const [sql,args,operation]of faults){
  await ctx.db.query('begin');try{
   await ctx.db.query('set local session_replication_role=replica');await ctx.db.query(sql,args);await ctx.db.query('set local session_replication_role=origin');
   await assert.rejects(operation,error=>['P0001','P0002'].includes(error.code));
  }finally{await ctx.db.query('rollback');}
 }
 for(const [sql,args]of [['select rag_finish_publication_backup_pin($1,true)',[pinId]],['select rag_reconcile_publication_resource_pin($1,$2)',[pinId,'sha256:'+'d'.repeat(64)]]]){
  await ctx.db.query('begin');try{
   await ctx.db.query('set local session_replication_role=replica');await ctx.db.query('delete from corpus_backup_pins where pin_id=$1',[pinId]);await ctx.db.query('set local session_replication_role=origin');
   await assert.rejects(ctx.db.query(sql,args),error=>error.code==='42501');
  }finally{await ctx.db.query('rollback');}
 }
 await ctx.db.query('begin');try{
  await ctx.db.query('set local session_replication_role=replica');
  await ctx.db.query("insert into publication_resource_roots(id,tenant_id,corpus_id,root_kind,root_key,generation,binding_digest,vector_digest,sealed,state) select gen_random_uuid(),tenant_id,corpus_id,root_kind,root_key,generation+n,binding_digest,vector_digest,true,'retained' from publication_resource_roots cross join generate_series(100,131) n where id=$1",[first.root.rootId]);
  await ctx.db.query('set local session_replication_role=origin');
  await assert.rejects(ownerCalls.acquire(randomUUID(),randomUUID()),error=>error.code==='54000');
 }finally{await ctx.db.query('rollback');}
 await ctx.db.query('begin');try{
  await ctx.db.query('set local session_replication_role=replica');
  await ctx.db.query("insert into publication_resource_roots(id,tenant_id,corpus_id,root_kind,root_key,generation,binding_digest,vector_digest,sealed,state) select gen_random_uuid(),tenant_id,corpus_id,root_kind,'legacy-corpus-backup-fixture',generation,binding_digest,vector_digest,true,'retained' from publication_resource_roots where id=$1",[first.root.rootId]);
  await ctx.db.query('set local session_replication_role=origin');
  await assert.rejects(ownerCalls.acquire(randomUUID(),randomUUID()),error=>error.code==='P0001');
 }finally{await ctx.db.query('rollback');}
 assert.deepEqual(await calls.read(pinId,secret),receipt);await calls.finish(pinId,secret);
 ctx.report.profile='t08-corpus-backup-faults-pg/v1';ctx.report.verified={partialPinAndRootRejected:true,gcAndLateUnknownRejected:true,currentOwnerOnly:true,readCommittedOnly:true,rootCapacityFailClosed:true,unmanagedRegistryRejected:true,immutableSession:true};
},{chunks:2}));

test('v1 rejects root-before-writer and unacknowledged shared effects before any index RPC',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 const {assertDocumentBackupCoverage}=await import('../lib/rag-backup-coverage.mjs');
 const {snapshotPublishedIndices}=await import('../lib/rag-backup-indices.mjs');
 const {client}=await backupClient(ctx),calls=pinCalls(ctx,client);
 await assertDocumentBackupCoverage(ctx.db);await ctx.newLease();await assertDocumentBackupCoverage(ctx.db);
 await assert.rejects(calls.acquire(randomUUID(),randomUUID()),error=>error.code==='P0002');
 const attempt=await ctx.newAttempt();assert.equal((await ctx.db.query('select count(*)::integer n from corpus_provider_operations')).rows[0].n,0);
 await assert.rejects(assertDocumentBackupCoverage(ctx.db),error=>error.code==='0A000'&&/shared.*v2/.test(error.message));
 await ctx.dispatchAction(attempt.input,'milvus',randomUUID(),'open',ctx.backends.milvus);
 assert.equal((await ctx.db.query('select resource_id from corpus_provider_operations')).rows[0].resource_id,null);
 let providerCalls=0;const provider=new Proxy({},{get(){providerCalls++;throw new Error('No index RPC is permitted by a v1 shared-source rejection.');}});
 await assert.rejects(snapshotPublishedIndices({pgClient:ctx.db,milvus:provider,elasticsearch:provider,beforeRead:async()=>{throw new Error('Reference admission must not precede coverage rejection.');}}),error=>error.code==='0A000'&&/shared.*v2/.test(error.message));
 assert.equal(providerCalls,0);
 ctx.report.profile='t08-corpus-backup-v1-coverage-pg/v1';ctx.report.verified={purePreparationAllowed:true,noRootDoesNotIssuePin:true,trustedEffectBeforeWriterRejected:true,unknownActualResourceRejected:true,noIndexRpc:true};
},{chunks:2}));

test('fixed PG snapshot keeps managed pin admission operational and excludes later pins from its inventory',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 await ctx.seedPublishedRoot();const {client}=await backupClient(ctx),calls=pinCalls(ctx,client);
 const {openBackupDatabase}=await import('../lib/rag-backup-postgres.mjs');
 const url=new URL('postgresql://127.0.0.1/'+ctx.options.database);url.username=ctx.options.user;url.password=ctx.options.password;url.port=String(ctx.options.port);
 const snapshot=await openBackupDatabase({databaseUrl:url.href,containerId:ctx.report.containerId});
 try{
  await snapshot.beginSnapshot();const before=await snapshot.inventory();assert.equal(before.find(row=>row.tableName==='corpus_backup_pins').count,0);
  await client.query("set statement_timeout='3000ms'");const pinId=randomUUID(),secret=randomUUID(),receipt=await calls.acquire(pinId,secret);assert.ok(receipt.resources.length>=2);
  assert.equal((await calls.read(pinId,secret)).state,'active');const during=await snapshot.inventory();assert.deepEqual(during,before);
  assert.equal((await calls.finish(pinId,secret)).state,'released');
 }finally{await snapshot.close();}
 ctx.report.profile='t08-corpus-backup-fixed-snapshot-pg/v1';ctx.report.verified={managedPinNotShareLocked:true,fixedSnapshotInventoryStable:true,allResourcesPinned:true,sessionRemainsInInventory:true};
},{chunks:2}));

test('0047 preserves legacy finish and reconcile function OIDs and exact caller grants on upgrade',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 const {loadMigrations,runMigrationSession}=await import('../migrate-postgres.mjs'),migrations=await loadMigrations();
 const database='backup_upgrade_'+randomBytes(6).toString('hex');await ctx.db.query(`create database "${database}"`);
 const client=new pg.Client({...ctx.options,database});await client.connect();
 try{
  await runMigrationSession(client,{migrations:migrations.filter(migration=>migration.version<'0047')});
  const role='backup_legacy_'+randomBytes(6).toString('hex'),delegate='backup_delegate_'+randomBytes(6).toString('hex');
  await client.query(`create role "${role}" nologin`);await client.query(`create role "${delegate}" nologin`);
  const signatures=['rag_finish_publication_resource_pin(uuid,text,text,text,boolean)','rag_reconcile_publication_resource_pin(uuid,text)'];
  for(const signature of signatures)await client.query(`grant execute on function public.${signature} to "${role}" with grant option`);
  await client.query(`set role "${role}"`);
  try{for(const signature of signatures)await client.query(`grant execute on function public.${signature} to "${delegate}"`);}
  finally{await client.query('reset role');}
  const inspect=async()=>{
   const values=[];
   for(const signature of signatures){
    const oid=(await client.query('select to_regprocedure($1)::oid id',['public.'+signature])).rows[0].id;
    const acl=(await client.query("select a.grantor::text,a.grantee::text,a.privilege_type,a.is_grantable from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where p.oid=$1 order by a.grantor,a.grantee,a.privilege_type,a.is_grantable",[oid])).rows;
    values.push({oid,acl});
   }
   return values;
  };
  const before=await inspect();
  // Compile a dependent legacy entry before replacing the implementation.
  await client.query('prepare cached_legacy_backup_finish(uuid) as select rag_finish_publication_backup_pin($1,true)');
  await assert.rejects(client.query('execute cached_legacy_backup_finish('+"'"+randomUUID()+"'"+')'),error=>error.code==='P0002');
  await runMigrationSession(client,{migrations});assert.deepEqual(await inspect(),before);
  for(const signature of ['rag_finish_publication_resource_pin_before_corpus_backup_guard(uuid,text,text,text,boolean)','rag_reconcile_publication_resource_pin_before_corpus_backup_guard(uuid,text)'])assert.equal((await client.query('select has_function_privilege($1,to_regprocedure($2),\'execute\') allowed',[role,'public.'+signature])).rows[0].allowed,false);
  const after=(await client.query("select count(*)::integer n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname in('rag_acquire_corpus_backup_pin','rag_read_corpus_backup_pin','rag_finish_corpus_backup_pin')")).rows[0].n;assert.equal(after,3);
 }finally{await client.end();}
 ctx.report.profile='t08-corpus-backup-upgrade-pg/v1';ctx.report.verified={legacyFunctionOidsPreserved:true,legacyExecuteAndGrantOptionsPreserved:true,newAliasesPrivate:true};
},{chunks:2}));
