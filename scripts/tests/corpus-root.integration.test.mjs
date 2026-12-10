import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {withCorpusRootFixture,CORPUS_ROOT_ENTRIES,CORPUS_SHARED_ENTRIES} from './corpus-root-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const enabled=process.env.T08_CORPUS_ROOT_ALLOW_LOCAL_DRILL==='1';
test('real PG corpus root CAS protects the full resource vector and secret reader pins',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 const {db,scope,report}=ctx;report.stage='head-and-first-root';
 const head=await ctx.head();assert.equal(head.headRevision,'0');assert.equal(head.rootId,null);
 const first=await ctx.seedPublishedRoot();assert.equal(first.operation.state,'committed');assert.equal(first.root.generation,'1');assert.equal(first.root.onlineActivationAllowed,false);
 assert.deepEqual(await ctx.readOperation(first.operation.operationId),first.operation);
 assert.deepEqual(await ctx.commit(first.prepared,first.input),first.operation);
 assert.equal((await db.query('select count(*)::integer n from corpus_publication_root_members where root_id=$1',[first.root.rootId])).rows[0].n,first.root.documentCount);
 for(const shard of first.root.shards)for(const provider of shard.providers){const before=first.prepared.capturedShards.find(x=>x.shardId===shard.shardId).providers.find(x=>x.provider===provider.provider);assert.equal(BigInt(provider.resourceEpoch),BigInt(before.resourceEpoch)+1n);assert.equal(provider.sealResourceEpoch,before.sealResourceEpoch);}
 report.verified.firstRootAtomicPostEpoch=true;
 report.stage='reader-pin-unknown-and-legacy-guards';const view=await ctx.view();assert.equal(view.root.rootId,first.root.rootId);
 const pinned=await ctx.acquire(view);assert.equal(pinned.pin.resourceCount,first.root.shards.length*2);assert.equal((await ctx.readPin(pinned)).state,'active');
 await assert.rejects(db.query('select rag_finish_publication_reader_pin($1,$2,$3,true)',[pinned.pinId,scope.tenantId,scope.corpusId]),e=>e.code==='42501');
 await assert.rejects(ctx.finish({...pinned,secret:randomUUID()}),e=>e.code==='P0002');
 assert.equal((await ctx.finish(pinned,false)).state,'unknown');await assert.rejects(ctx.finish(pinned,true),e=>e.code==='P0001');
 assert.equal((await ctx.readPin(pinned,false)).state,'unknown');await assert.rejects(ctx.readPin(pinned,true),e=>e.code==='P0001');
 const settled=await ctx.acquire(view);assert.equal((await ctx.finish(settled)).state,'released');
 for(const fn of ['rag_retire_publication_resource_root','rag_release_publication_resource_root'])await assert.rejects(db.query('select '+fn+'($1,$2)',[first.root.rootId,'sha256:'+'a'.repeat(64)]),e=>e.code==='42501');
 await assert.rejects(db.query('select rag_set_publication_root_retention($1,clock_timestamp(),$2)',[first.root.rootId,'sha256:'+'a'.repeat(64)]),e=>e.code==='42501');
 report.verified.secretPinWholeVectorAndUnknown=true;
 report.stage='least-privilege';
 for(const[role,allowed]of [[ctx.publisherRole,CORPUS_ROOT_ENTRIES],[ctx.sharedReaderRole,CORPUS_SHARED_ENTRIES]]){
  const rights=(await db.query("select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prorettype<>'trigger'::regtype and has_function_privilege($1,p.oid,'execute') order by p.proname",[role])).rows.map(x=>x.proname);assert.deepEqual(rights,allowed.map(x=>x.split('(')[0]).sort());
 }
 await assert.rejects(ctx.publisher.query('select * from corpus_publication_roots'),e=>e.code==='42501');
 await assert.rejects(ctx.sharedReader.query('select rag_corpus_root_binding_digest($1)',[first.root.rootId]),e=>e.code==='42501');
 for(const mode of['local-dev','token'])await assert.rejects(ctx.head({...ctx.actor,accessMode:mode}),e=>e.code==='22023');
 for(const role of[ctx.appRole,ctx.operatorRole,ctx.coordinatorRole])for(const signature of[...CORPUS_ROOT_ENTRIES,...CORPUS_SHARED_ENTRIES])assert.equal((await db.query("select has_function_privilege($1,to_regprocedure('public.'||$2),'execute') allowed",[role,signature])).rows[0].allowed,false);
 report.verified.independentFourEntryLogins=true;report.verified.legacyRolesNoNewAuthority=true;
}));


test('real PG incremental eight-shard reuse, CAS, epoch and OIDC/visibility fences',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 const {db,scope,report}=ctx;report.stage='eight-shard-source';
 const {seedCorpusBuildFixture}=await import('../../src/lib/documents/test-fixtures/corpus-build-fixture.mjs');
 const {parseCorpusRootOperation}=await import('../../src/lib/documents/corpus-root-publication.ts');
 const {parseCorpusRootViewData}=await import('../../src/lib/documents/corpus-root-view.ts');
 const original='bounded-feed-document',originalShard=(await db.query('select rag_corpus_build_shard($1) n',[original])).rows[0].n,documentIds=[];
 for(let shard=0;shard<8;shard++){if(shard===originalShard)continue;for(let i=0;i<1000;i++){const id='root-shard-'+shard+'-'+i;if((await db.query('select rag_corpus_build_shard($1) n',[id])).rows[0].n===shard){documentIds.push(id);break;}}}
 await seedCorpusBuildFixture(db,{scope,documentIds});
 const first=await ctx.seedPublishedRoot();assert.equal(first.root.shards.length,8);parseCorpusRootOperation(first.operation);parseCorpusRootViewData(await ctx.view());
 await seedCorpusBuildFixture(db,{scope,documentIds:[original]});
 const input=await ctx.newLease(),changed=await ctx.seedSealForInput({...input,shardId:originalShard});
 const selections=first.root.shards.map(s=>s.shardId===originalShard?{shardId:s.shardId,kind:'seal',sealAttemptId:changed.receipt.attempt.sealAttemptId}:{shardId:s.shardId,kind:'reuse',fromRootId:first.root.rootId});
 const expected=await ctx.head(),a=await ctx.prepare(input,{expected,selections}),b=await ctx.prepare(input,{expected,selections,client:ctx.peerPublisher});
 const settled=await Promise.allSettled([ctx.commit(a,input),ctx.commit(b,input,ctx.peerPublisher)]);assert.equal(settled.filter(x=>x.status==='fulfilled').length,1);assert.equal(settled.filter(x=>x.status==='rejected').length,1);
 const second=settled.find(x=>x.status==='fulfilled').value;parseCorpusRootOperation(second);assert.equal(second.root.generation,'2');
 assert.equal(second.root.shards.filter(x=>x.reusedFromRootId===first.root.rootId).length,7);
 for(const shard of second.root.shards.filter(x=>x.shardId!==originalShard)){const prior=first.root.shards.find(x=>x.shardId===shard.shardId);assert.equal(shard.inputDigest,prior.inputDigest);for(let n=0;n<2;n++){assert.equal(shard.providers[n].sealResourceEpoch,prior.providers[n].sealResourceEpoch);assert.equal(BigInt(shard.providers[n].resourceEpoch),BigInt(prior.providers[n].resourceEpoch)+1n);}}
 assert.equal((await db.query('select state from publication_resource_roots where id=$1',[first.root.rootId])).rows[0].state,'retained');
 for(const root of[first.root,second.root])for(const fn of['rag_retire_publication_resource_root','rag_release_publication_resource_root'])await assert.rejects(db.query('select '+fn+'($1,$2)',[root.rootId,'sha256:'+'a'.repeat(64)]),e=>e.code==='42501');
 report.verified.eightShardSevenReuseOneChanged=true;report.verified.twoConnectionOnlyOneCas=true;
 report.stage='prepared-epoch-and-acl-ABA';
 const reuse=second.root.shards.map(s=>({shardId:s.shardId,kind:'reuse',fromRootId:second.root.rootId}));
 const lease=await ctx.newLease(),intent=await ctx.prepare(lease,{selections:reuse});
 const resource=second.root.shards[0].providers[0];await db.query('begin');await db.query('update publication_resources set epoch=epoch+1 where id=$1',[resource.resourceReferenceId]);
 await assert.rejects(ctx.commit(intent,lease,db),e=>e.code==='P0001');await db.query('rollback');assert.equal((await ctx.readOperation(intent.operationId)).state,'prepared');assert.equal((await ctx.head()).rootId,second.root.rootId);
 const aclIntent=await ctx.prepare(lease,{selections:reuse});await db.query('update rag_auth_principals set disabled=true where id=$1',[ctx.actor.actorId]);await db.query('update rag_auth_principals set disabled=false where id=$1',[ctx.actor.actorId]);
 await assert.rejects(ctx.commit(aclIntent,lease),e=>e.code==='P0001');
 report.verified.epochAndAclABAReject=true;
 report.stage='viewer-and-credential-expiry';
 const viewer={...ctx.actor,actorId:randomUUID(),role:'viewer'};await db.query('insert into rag_auth_principals(id,issuer,subject) values($1,$2,$1)',[viewer.actorId,'https://viewer-fixture.invalid']);
 await db.query("insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'viewer')",[viewer.actorId,scope.tenantId]);await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'viewer')",[viewer.actorId,scope.tenantId,scope.corpusId]);
 assert.equal((await ctx.view(viewer)).actor.role,'viewer');await assert.rejects(ctx.head(viewer),e=>e.code==='42501');await assert.rejects(ctx.view(viewer,['quarantined']),e=>e.code==='42501');
 const credential=randomUUID();await db.query("insert into rag_auth_api_credentials(id,token_hash,principal_id,tenant_id,corpus_id,role,created_at,expires_at) values($1,$2,$3,$4,$5,'owner',clock_timestamp(),clock_timestamp()+interval '2 seconds')",[credential,'f'.repeat(64),ctx.actor.actorId,scope.tenantId,scope.corpusId]);
 const credentialActor={...ctx.actor,apiCredentialId:credential};const expiredIntent=await ctx.prepare(lease,{identity:credentialActor,selections:reuse});await db.query("update rag_auth_api_credentials set expires_at=created_at+interval '1 millisecond' where id=$1",[credential]);await assert.rejects(ctx.commit(expiredIntent,lease),e=>e.code==='42501');
 report.verified.viewerAndCredentialExpiry=true;
 report.stage='visibility-header-ABA-and-trylock';
 const view=await ctx.view(),pin=await ctx.acquire(view);const before=await ctx.head();
 await db.query("update document_assets set metadata=metadata||'{\"rootFixture\":true}'::jsonb where(tenant_id,corpus_id,external_document_id)=($1,$2,$3)",[scope.tenantId,scope.corpusId,original]);
 await db.query("update document_assets set metadata=metadata-'rootFixture' where(tenant_id,corpus_id,external_document_id)=($1,$2,$3)",[scope.tenantId,scope.corpusId,original]);
 assert.ok(BigInt((await ctx.head()).visibilityEpoch)>BigInt(before.visibilityEpoch));await assert.rejects(ctx.readPin(pin,true),e=>['P0038','P0001'].includes(e.code));await assert.rejects(ctx.acquire(view),e=>['P0038','P0001'].includes(e.code));assert.equal((await ctx.finish(pin)).state,'released');
 await ctx.publisher.query('begin');await ctx.head(ctx.actor,ctx.publisher);
 const started=Date.now();await assert.rejects(db.query('update document_publication_heads set revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[scope.tenantId,scope.corpusId,original]),e=>e.code==='55P03');assert.ok(Date.now()-started<2000);await ctx.publisher.query('rollback');
 report.verified.visibilityABAAndLegacyTrylock=true;
 report.stage='isolation-rejection';await ctx.publisher.query('begin isolation level repeatable read');try{await assert.rejects(ctx.head(),e=>e.code==='55000');}finally{await ctx.publisher.query('rollback');}
 report.verified.readCommittedAdmissionOnly=true;
},{chunks:6}));


test('real PG rejects closed-input, partial seal, late journal unknown, GC and reversed legacy locks',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 const {db,scope,report}=ctx;report.stage='closed-selections-and-partial-seal';
 const head=await ctx.head(),input=await ctx.newLease();
 const partial=await ctx.newAttempt();await assert.rejects(ctx.prepare(partial.input,{expected:head,selections:[{shardId:partial.input.shardId,kind:'seal',sealAttemptId:partial.receipt.attempt.sealAttemptId}]}),e=>e.code==='P0001');
 report.verified.partialSealReject=true;
 const attempt=await ctx.seedSealForInput(input),selection={shardId:input.shardId,kind:'seal',sealAttemptId:attempt.receipt.attempt.sealAttemptId};
 const {state,...badActor}=ctx.actor;void state;
 for(const selections of [[],[selection,selection],[{...selection,shardId:(input.shardId+1)%8}],[{...selection,extra:true}]])await assert.rejects(ctx.prepare(input,{expected:head,selections}),e=>e.code==='22023');
 await assert.rejects(ctx.head({...badActor,extra:true}),e=>e.code==='22023');
 const operationId=randomUUID(),prepared=await ctx.prepare(input,{operationId,expected:head,selections:[selection]});
 assert.deepEqual(await ctx.prepare(input,{operationId,expected:head,selections:[selection]}),prepared);
 await assert.rejects(ctx.prepare(input,{operationId,expected:{...head,visibilityEpoch:(BigInt(head.visibilityEpoch)+1n).toString()},selections:[selection]}),e=>e.code==='P0001');
 await assert.rejects(ctx.commit({...prepared,intentDigest:'sha256:'+'0'.repeat(64)},input),e=>e.code==='P0001');
 assert.equal(await ctx.readOperation(randomUUID()),null);
 report.verified.closedAndHistoricalIdentity=true;
 report.stage='gc-fence-and-event-revision';
 const resource=prepared.capturedShards[0].providers[0];
 await db.query('begin');await db.query("update publication_resources set state='gc_fenced',epoch=epoch+1 where id=$1",[resource.resourceReferenceId]);await assert.rejects(ctx.commit(prepared,input,db),e=>e.code==='P0001');await db.query('rollback');
 await db.query('begin');await db.query('update corpus_provider_operations set event_revision=event_revision+1 where operation_id=$1',[resource.operationId]);await assert.rejects(ctx.commit(prepared,input,db),e=>e.code==='P0001');await db.query('rollback');
 report.verified.gcFenceAndJournalRevisionReject=true;
 report.stage='late-unknown-seal';
 const event=(await db.query("select provider,sequence,event_digest from corpus_trusted_seal_events where seal_attempt_id=$1 and provider='milvus' order by sequence limit 1",[selection.sealAttemptId])).rows[0];
 await assert.rejects(ctx.action(input,attempt.secret,'unknown',{provider:event.provider,sequence:event.sequence,eventDigest:event.event_digest}),e=>e.code==='P0001');
 // 0042 stays immutable. A later 0041 dispatcher journal fact still invalidates it.
 await assert.rejects(db.query('update corpus_provider_steps set unknown_recorded=true where operation_id=$1 and sequence=1',[resource.operationId]),e=>e.code==='23514');
 await db.query("update corpus_provider_operations set state='unknown',event_revision=event_revision+1 where operation_id=$1",[resource.operationId]);
 await assert.rejects(ctx.commit(prepared,input),e=>e.code==='P0001');assert.equal((await ctx.readOperation(prepared.operationId)).state,'prepared');assert.equal((await ctx.head()).rootId,null);
 report.verified.lateUnknownNeverTrusted=true;
 report.stage='fresh-root-and-source-headers';
 const first=await ctx.seedPublishedRoot();const view=await ctx.view(),pin=await ctx.acquire(view);
 // A pin transaction and any GC fence use the exact same resource row locks.
 await ctx.sharedReader.query('begin');await ctx.acquire(view,{client:ctx.sharedReader});
 await db.query('begin');try{await assert.rejects(db.query('select id from publication_resources where id=$1 for update nowait',[view.root.shards[0].providers[0].resourceReferenceId]),e=>e.code==='55P03');}finally{await db.query('rollback');await ctx.sharedReader.query('rollback');}
 const protectedResources=(await db.query("select count(*)::integer n from publication_resource_pin_members m join publication_resource_pins p on p.pin_id=m.pin_id where m.pin_id=$1 and p.state='active'",[pin.pinId])).rows[0].n;assert.equal(protectedResources,view.root.shards.length*2);
 report.verified.pinGcResourceLockMutualExclusion=true;
 // Legacy writers hold a document/config/asset row before their AFTER trigger.
 // Their config fence try-lock must fail immediately while a root reader owns it.
 for(const mutation of[
  ['update document_publication_heads set revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[scope.tenantId,scope.corpusId,'bounded-feed-document']],
  ['update knowledge_base_config_heads set version=version+1 where(tenant_id,corpus_id)=($1,$2)',[scope.tenantId,scope.corpusId]],
  ["update document_assets set metadata=metadata||'{\"blockedRootWriter\":true}'::jsonb where(tenant_id,corpus_id,external_document_id)=($1,$2,$3)",[scope.tenantId,scope.corpusId,'bounded-feed-document']],
 ]){
  await ctx.publisher.query('begin');await ctx.head();const start=Date.now();try{await assert.rejects(db.query(...mutation),e=>['55P03','P0001'].includes(e.code));assert.ok(Date.now()-start<2000);}finally{await ctx.publisher.query('rollback');}
 }
 // The other direction also never waits: root admission uses SHARE NOWAIT headers.
 await db.query('begin');await db.query('select document_id from document_publication_heads where(tenant_id,corpus_id)=($1,$2) for update',[scope.tenantId,scope.corpusId]);
 try{const start=Date.now();await assert.rejects(ctx.readPin(pin,true),e=>e.code==='55P03');assert.ok(Date.now()-start<2000);}finally{await db.query('rollback');}
 assert.equal((await ctx.readPin(pin)).state,'active');assert.equal((await ctx.finish(pin)).state,'released');
 report.verified.documentConfigAssetLegacyNoReverseWait=true;
 // Reader admission invokes only bounded immutable headers, never full chunk snapshot.
 const definition=(await db.query("select pg_get_functiondef('public.rag_read_corpus_root_view(text,text,jsonb,text[])'::regprocedure) sql")).rows[0].sql;assert.match(definition,/rag_assert_corpus_root_sources\(r.request_id,p_tenant,p_corpus,false\)/);assert.doesNotMatch(definition,/rag_corpus_build_snapshot/);
 assert.equal(first.root.onlineActivationAllowed,false);report.verified.readerHeadersOnly=true;
}));





test('real PG partial owner restore cannot issue current root authority',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 const {db,report}=ctx;const first=await ctx.seedPublishedRoot();
 const view=await ctx.view(),pin=await ctx.acquire(view);
 for(const read of[()=>ctx.readPin(pin,true,db),()=>ctx.readPin(pin,false,db),()=>ctx.acquire(view,{pinId:pin.pinId,secret:pin.secret,client:db})]){
  await db.query('begin');try{await db.query('set local session_replication_role=replica');await db.query('delete from publication_resource_pin_members where pin_id=$1 and resource_id=(select resource_id from publication_resource_pin_members where pin_id=$1 limit 1)',[pin.pinId]);await db.query('set local session_replication_role=origin');await assert.rejects(read(),e=>e.code==='P0001');}finally{await db.query('rollback');}
 }
 assert.equal((await ctx.readPin(pin)).state,'active');await ctx.finish(pin);report.verified.partialPinRestoreFailClosed=true;
 const lease=await ctx.newLease(),reuse=first.root.shards.map(s=>({shardId:s.shardId,kind:'reuse',fromRootId:first.root.rootId}));
 await db.query('begin');try{await db.query('set local session_replication_role=replica');await db.query('delete from publication_resource_root_members where root_id=$1 and resource_id=(select resource_id from publication_resource_root_members where root_id=$1 limit 1)',[first.root.rootId]);await db.query('set local session_replication_role=origin');await assert.rejects(ctx.prepare(lease,{selections:reuse,client:db}),e=>e.code==='P0001');}finally{await db.query('rollback');}
 report.verified.reuseRequiresActiveParentProtection=true;
 for(const table of['corpus_publication_root_members','corpus_publication_root_shards']){
  await db.query('begin');try{
   await db.query('set local session_replication_role=replica');await db.query('delete from '+table+' where root_id=$1',[first.root.rootId]);await db.query('set local session_replication_role=origin');
   await assert.rejects(ctx.view(ctx.actor,['external'],db),e=>e.code==='P0001');
  }finally{await db.query('rollback');}
 }
 report.verified.partialRootRestoreFailClosed=true;
}));


test('real PG managed UUID reservation closes same and cross-scope legacy register races',{skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
 const {db,scope,report}=ctx;const first=await ctx.seedPublishedRoot();
 const resources=first.root.shards.flatMap(s=>s.providers.map(p=>({provider:p.provider,resourceId:p.resourceId,resourceName:p.resourceName})));
 const otherCorpus='root-race-other-'+randomUUID();await db.query("insert into corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'integration')",[scope.tenantId,otherCorpus]);
 for(const corpus of[scope.corpusId,otherCorpus]){
  const input=await ctx.newLease(),operationId=randomUUID(),selections=first.root.shards.map(s=>({shardId:s.shardId,kind:'reuse',fromRootId:first.root.rootId}));
  await ctx.publisher.query('begin');const expected=await ctx.head();
  let registering;
  try{
   if(corpus===scope.corpusId){
    registering=db.query('select rag_register_publication_resource_root($1,$2,$3,$4,$5,$6,$7,$8,$9)',[operationId,scope.tenantId,corpus,'corpus','legacy-corpus/race','99','sha256:'+'a'.repeat(64),JSON.stringify(resources),true]);void registering.catch(()=>{});
    await new Promise(resolve=>setTimeout(resolve,50));await ctx.prepare(input,{operationId,expected,selections});
   }else{
    await ctx.prepare(input,{operationId,expected,selections});
    registering=db.query('select rag_register_publication_resource_root($1,$2,$3,$4,$5,$6,$7,$8,$9)',[operationId,scope.tenantId,corpus,'corpus','legacy-corpus/cross-scope','99','sha256:'+'a'.repeat(64),JSON.stringify(resources),true]);void registering.catch(()=>{});
    await new Promise(resolve=>setTimeout(resolve,50));
   }
   await ctx.publisher.query('commit');await assert.rejects(registering,e=>e.code==='42501');
  }catch(error){await ctx.publisher.query('rollback').catch(()=>{});throw error;}
  assert.equal((await ctx.readOperation(operationId)).state,'prepared');assert.equal((await db.query('select count(*)::integer n from publication_resource_roots where id=$1',[operationId])).rows[0].n,0);
 }
 report.verified.sameAndCrossScopeManagedUuidGuardRace=true;
 const view=await ctx.view();await ctx.sharedReader.query('begin');const pending=await ctx.acquire(view);
 let finished=false;const legacyFinish=db.query('select rag_finish_publication_reader_pin($1,$2,$3,true)',[pending.pinId,scope.tenantId,scope.corpusId]);void legacyFinish.then(()=>{finished=true;},()=>{finished=true;});
 await new Promise(resolve=>setTimeout(resolve,50));assert.equal(finished,false);await ctx.sharedReader.query('commit');await assert.rejects(legacyFinish,e=>e.code==='42501');
 assert.equal((await ctx.readPin(pending)).state,'active');await ctx.finish(pending);report.verified.pendingAcquireLegacyFinishSerializes=true;
}));

