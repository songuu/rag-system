import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {withCorpusTrustedSealFixture,trustedSealSha as sha,TRUSTED_SEAL_MUTATION,TRUSTED_SEAL_READ} from './corpus-trusted-seal-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const enabled=process.env.T08_TRUSTED_SEAL_ALLOW_LOCAL_DRILL==='1';

test('trusted native seal authority is once-only, quarantines uncertainty, and seals the pair atomically',
 {skip:!enabled,timeout:240000},async()=>withCorpusTrustedSealFixture(async ctx=>{
  const {db,scope,report,action,read,newAttempt,event,provision,completeWriter,drain,retire,sealBody}=ctx;
  report.stage='base32-actor-and-role-isolation';
  const operation='01234567-89ab-4cde-8f01-23456789abcd';
  function base32(id){const bytes=Buffer.from(id.replaceAll('-',''),'hex'),alphabet='abcdefghijklmnopqrstuvwxyz234567';let out='',value=0,bits=0;
   for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){out+=alphabet[(value>>>(bits-5))&31];bits-=5;}}if(bits)out+=alphabet[(value<<(5-bits))&31];return out;}
  for(const [kind,prefix]of [['writer_user','csw_'],['writer_role','cswr_'],['observer_user','cso_'],['observer_role','csor_']]){
   const actor=(await db.query('select rag_corpus_trusted_actor($1,$2) actor',[operation,kind])).rows[0].actor;
   assert.equal(actor,prefix+base32(operation));assert.ok(Buffer.byteLength(actor)<=32);
  }
  for(const role of [ctx.operator,ctx.peer])await assert.rejects(role.query('select public.rag_read_corpus_trusted_seal($1,$2,$3,$4,$5)',[randomUUID(),scope.tenantId,scope.corpusId,'1',0]),e=>e.code==='42501');
  await assert.rejects(ctx.coordinator.query('select * from public.corpus_trusted_seal_attempts'),e=>e.code==='42501');
  await assert.rejects(ctx.coordinator.query('select rag_corpus_trusted_actor($1,$2)',[operation,'writer_user']),e=>e.code==='42501');
  const rights=(await db.query(`select bool_and(not has_function_privilege($1,to_regprocedure('public.'||s),'EXECUTE')) app_denied,
   bool_and(not exists(select 1 from pg_proc p,lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where p.oid=to_regprocedure('public.'||s) and a.grantee=0 and a.privilege_type='EXECUTE')) public_denied
   from unnest($2::text[]) s`,[ctx.appRole,[TRUSTED_SEAL_MUTATION,TRUSTED_SEAL_READ]])).rows[0];
  assert.deepEqual(rights,{app_denied:true,public_denied:true});report.verified.coordinatorSeparateFromBuilderAndApp=true;
  report.stage='closed-inputs';
  const malformed=await ctx.newLease(),service=randomUUID();
  for(const body of [{...ctx.openBody,extra:true},{...ctx.openBody,providers:ctx.openBody.providers.toReversed()},{...ctx.openBody,providers:[ctx.openBody.providers[0]]}])
   await assert.rejects(action(malformed,service,'open',body),e=>e.code==='22023');
  assert.equal(await read(malformed),null);
  report.stage='native-lineage';let x=await newAttempt();
  assert.equal(x.receipt.attempt.state,'open');assert.equal(x.receipt.issued,false);assert.equal(JSON.stringify(x.receipt).includes(x.secret),false);
  assert.deepEqual(await action(x.input,x.secret,'open',ctx.openBody),x.receipt);
  await assert.rejects(action(x.input,x.secret,'open',ctx.openBody,ctx.peerCoordinator),e=>e.code==='P0001');
  await assert.rejects(action(x.input,randomUUID(),'open',ctx.openBody),e=>e.code==='P0001');
  const oldInput=await ctx.newLease();await ctx.dispatchAction(oldInput,'milvus',randomUUID(),'open',ctx.backends.milvus);
  await assert.rejects(action(oldInput,randomUUID(),'open',ctx.openBody),e=>e.code==='P0001');report.verified.existingWriterCannotAcquireTrustedLineage=true;
  report.stage='event-unknown-late-ack';
  const first={provider:'milvus',sequence:1,kind:'create_writer_role',eventDigest:sha('first')};
  assert.equal((await action(x.input,x.secret,'begin_event',first)).issued,true);
  assert.equal((await action(x.input,x.secret,'begin_event',first)).issued,false);
  await assert.rejects(action(x.input,x.secret,'begin_event',{...first,eventDigest:sha('changed')}),e=>e.code==='P0001');
  await assert.rejects(action(x.input,x.secret,'begin_event',{...first,sequence:2}),e=>e.code==='P0001');
  await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()-interval '1 second' where request_id=$1",[x.input.requestId]);
  const identity={provider:'milvus',sequence:1,eventDigest:first.eventDigest};
  assert.equal((await action(x.input,x.secret,'unknown',identity,ctx.peerCoordinator)).attempt.state,'unknown');
  assert.equal((await action(x.input,x.secret,'ack_event',{...identity,acknowledgementDigest:sha('late-ack')},ctx.peerCoordinator)).attempt.state,'unknown');
  const eventRow=(await db.query('select state,unknown_recorded from corpus_trusted_seal_events where seal_attempt_id=$1',[x.receipt.attempt.sealAttemptId])).rows[0];
  assert.deepEqual(eventRow,{state:'acknowledged',unknown_recorded:true});
  await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()+interval '300 seconds' where request_id=$1",[x.input.requestId]);
  await assert.rejects(action(x.input,x.secret,'begin_event',{...first,sequence:2}),e=>e.code==='P0001');
  assert.equal((await read(x.input,ctx.peerCoordinator)).state,'unknown');report.verified.unknownAndLateAckNeverReopen=true;
  report.stage='acknowledged-event-uncertainty';
  const acknowledged=await newAttempt();await event(acknowledged,'milvus','create_writer_role');
  const acknowledgedDigest=sha('milvus:1:create_writer_role');
  assert.equal((await action(acknowledged.input,acknowledged.secret,'unknown',{provider:'milvus',sequence:1,eventDigest:acknowledgedDigest})).attempt.state,'unknown');
  const preserved=(await db.query('select state,unknown_recorded from corpus_trusted_seal_events where seal_attempt_id=$1',[acknowledged.receipt.attempt.sealAttemptId])).rows[0];
  assert.deepEqual(preserved,{state:'acknowledged',unknown_recorded:true});
  report.verified.acknowledgedUncertaintyAlsoQuarantines=true;
  report.stage='bounded-event-journal';
  const bounded=await newAttempt();
  for(let sequence=1;sequence<=128;sequence++)await event(bounded,'milvus','grant_writer');
  await assert.rejects(action(bounded.input,bounded.secret,'begin_event',{provider:'milvus',sequence:129,kind:'grant_writer',eventDigest:sha('overflow')}),e=>e.code==='22023');
  assert.equal((await read(bounded.input)).providers[0].eventCount,128);report.verified.eventJournalBounded=true;
  report.stage='writer-journal-rechecked-before-drain';
  const changedWriter=await newAttempt();await provision(changedWriter,'milvus');const changedOperation=await completeWriter(changedWriter,'milvus');
  await db.query("update corpus_provider_operations set state='unknown',event_revision=event_revision+1 where operation_id=$1",[changedOperation.operationId]);
  await assert.rejects(action(changedWriter.input,changedWriter.secret,'written',{provider:'milvus',resourceId:changedOperation.resourceId}),e=>e.code==='P0001');
  await assert.rejects(drain(changedWriter,'milvus',changedOperation.resourceId),e=>e.code==='P0001');
  assert.equal((await read(changedWriter.input)).providers[0].state,'written');report.verified.writerJournalRecheckedBeforeDrainage=true;
  report.stage='fully-native-pair';x=await newAttempt();
  await assert.rejects(action(x.input,x.secret,'drained',{provider:'milvus',resourceId:'9200001',writerSettlementDigest:sha('s'),writerFenceDigest:sha('f'),isolationDigest:sha('i')}),e=>e.code==='P0001');
  for(const provider of ['milvus','elasticsearch']){await provision(x,provider);const op=await completeWriter(x,provider);await drain(x,provider,op.resourceId);}
  let body=await sealBody(x);await assert.rejects(action(x.input,x.secret,'seal',body),e=>e.code==='P0001');
  await retire(x,'milvus');await assert.rejects(action(x.input,x.secret,'seal',body),e=>e.code==='P0001');
  assert.deepEqual((await read(x.input)).providers.map(p=>p.state),['drained','drained']);
  await retire(x,'elasticsearch');const sealed=await action(x.input,x.secret,'seal',body);
  assert.equal(sealed.attempt.state,'sealed');assert.equal(sealed.attempt.rowCount,sealed.attempt.expectedRowCount);
  assert.deepEqual(sealed.attempt.providers.map(p=>p.verificationProfile),['milvus-corpus-auth-fenced-strong/v1','elasticsearch-corpus-auth-write-block-pit/v1']);
  assert.ok(sealed.attempt.providers.every(p=>/^sha256:[a-f0-9]{64}$/.test(p.sealDigest)));
  assert.equal(sealed.attempt.rootActivationAllowed,false);assert.equal(sealed.attempt.physicalDeletionAuthorized,false);
  assert.deepEqual(await action(x.input,x.secret,'seal',body),sealed);
  await assert.rejects(action(x.input,x.secret,'seal',{...body,manifestDigest:sha('changed')}),e=>e.code==='P0001');
  assert.deepEqual(await read(x.input,ctx.peerCoordinator),sealed.attempt);
  await assert.rejects(action(x.input,x.secret,'unknown',{provider:'milvus',sequence:1,eventDigest:sha('milvus:1:create_writer_role')}),e=>e.code==='P0001');
  assert.deepEqual(await read(x.input),sealed.attempt);
  const bindings=(await db.query(`select s.operation_event_revision=o.event_revision journal_bound,s.resource_epoch=r.epoch epoch_bound,s.resource_reference_id=r.id reference_bound
   from corpus_provider_trusted_seals s join corpus_provider_operations o on o.operation_id=s.operation_id join publication_resources r on r.id=s.resource_reference_id where s.seal_attempt_id=$1`,[sealed.attempt.sealAttemptId])).rows;
  assert.equal(bindings.length,2);assert.ok(bindings.every(row=>row.journal_bound&&row.epoch_bound&&row.reference_bound));
  const original=(await db.query('select sealed,root_activation_allowed,physical_deletion_authorized from corpus_provider_operations where request_id=$1',[x.input.requestId])).rows;
  assert.ok(original.every(row=>!row.sealed&&!row.root_activation_allowed&&!row.physical_deletion_authorized));
  await assert.rejects(db.query('delete from corpus_provider_trusted_seals where seal_attempt_id=$1',[sealed.attempt.sealAttemptId]),e=>e.code==='23514');
  await assert.rejects(db.query("update corpus_trusted_seal_attempts set state='open' where seal_attempt_id=$1",[sealed.attempt.sealAttemptId]),e=>e.code==='23514');
  await assert.rejects(db.query("update corpus_trusted_seal_events set event_digest=$1",[sha('changed')]),e=>e.code==='23514');
  const pins=(await db.query('select p.state from publication_resource_pins p join corpus_provider_operations o on o.publisher_pin_id=p.pin_id where o.request_id=$1',[x.input.requestId])).rows;
  assert.equal(pins.length,2);assert.ok(pins.every(pin=>pin.state==='active'));report.verified.nativePairAtomicSealAndImmutableHistory=true;
  report.verified.originalOperationsAndPinsRemainProtected=true;
  report.stage='writer-journal-rechecked-before-pair-seal';
  const changedPair=await newAttempt();
  for(const provider of ['milvus','elasticsearch']){await provision(changedPair,provider);const op=await completeWriter(changedPair,provider);await drain(changedPair,provider,op.resourceId);await retire(changedPair,provider);}
  const changedBody=await sealBody(changedPair),changedState=await read(changedPair.input);
  await db.query("update corpus_provider_operations set state='unknown',event_revision=event_revision+1 where operation_id=$1",[changedState.providers[1].operationId]);
  await assert.rejects(action(changedPair.input,changedPair.secret,'seal',changedBody),e=>e.code==='P0001');
  assert.deepEqual((await read(changedPair.input)).providers.map(p=>p.state),['drained','drained']);
  report.verified.writerJournalRecheckedBeforeSeal=true;
  report.stage='database-clock-source-freshness';x=await newAttempt();
  await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()+interval '1 second' where request_id=$1",[x.input.requestId]);
  await db.query('begin');await db.query('select rag_lock_knowledge_config($1,$2,false)',[scope.tenantId,scope.corpusId]);
  const blocked=action(x.input,x.secret,'begin_event',first);void blocked.catch(()=>{});await delay(1200);await db.query('commit');
  await assert.rejects(blocked,e=>e.code==='P0001');report.verified.databaseClockUnderLockRejected=true;
  x=await newAttempt();await db.query('update document_assets set metadata=metadata where tenant_id=$1 and corpus_id=$2',[scope.tenantId,scope.corpusId]);
  await assert.rejects(action(x.input,x.secret,'begin_event',first),e=>e.code==='P0038');report.verified.currentCanonicalSourceRequired=true;
  report.stage='complete';
 }));
