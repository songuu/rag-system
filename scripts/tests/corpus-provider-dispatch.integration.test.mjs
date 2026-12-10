import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {withCorpusProviderDispatchFixture} from './corpus-provider-dispatch-fixture.mjs';
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;
}}});
const enabled=process.env.T08_PROVIDER_DISPATCH_ALLOW_LOCAL_DRILL==='1';
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const command=(sequence,kind,patch={})=>({sequence,kind,commandDigest:sha(kind+sequence),rowCount:0,encodedBytes:1024,first:null,last:null,sourceBatchDigest:null,...patch});
test('durable corpus dispatch owns each operation once, protects resources and records late facts without reopening',
  {skip:!enabled,timeout:240000},async()=>withCorpusProviderDispatchFixture(async ctx=>{
    const {db,operator,peer,scope,fixture,report,newLease,attest,action,read}=ctx;
    const {corpusBuildFrameHash}=await import('../../src/lib/documents/corpus-build-protocol.ts');
    const backendId=(await db.query("select backend_id::text id from publication_resource_backends where provider='milvus'")).rows[0].id;
    let input=await newLease(),owner=randomUUID();
    report.stage='unattested-backend';
    await assert.rejects(action(input,'milvus',owner,'open',{backendId,backendIdentity:'not-attested'}),error=>error.code==='42501');
    const backend=await attest('milvus','test-only-milvus:'+randomUUID());
    const esBackend=await attest('elasticsearch','test-only-elasticsearch:'+randomUUID());
    const sourceResource=(await db.query('select id::text from publication_resources order by id limit 1')).rows[0].id;
    assert.equal((await db.query('select rag_publication_writer_fingerprint($1) value',[sourceResource])).rows[0].value,
      (await db.query('select rag_publication_writer_fingerprint_before_corpus_dispatch($1) value',[sourceResource])).rows[0].value);
    let opened=await action(input,'milvus',owner,'open',backend),operation=opened.operation;
    assert.equal(opened.issued,false);assert.equal(opened.step,null);assert.equal(operation.state,'open');
    assert.equal(JSON.stringify(opened).includes(owner),false);assert.equal(JSON.stringify(opened).includes(input.token),false);
    assert.equal(operation.ownerMarker,corpusBuildFrameHash(['corpus-provider-owner/v1',scope.tenantId,scope.corpusId,input.requestId,input.fence,input.plan.attemptId,
      'milvus',operation.operationId,operation.physicalGeneration,input.plan.planDigest,backend.backendId,backend.backendIdentity]));
    assert.deepEqual(await action(input,'milvus',owner,'open',backend),opened);
    await assert.rejects(action(input,'milvus',randomUUID(),'open',backend),error=>error.code==='P0001');
    await assert.rejects(action(input,'milvus',owner,'open',backend,peer),error=>error.code==='P0001');
    assert.notEqual((await db.query('select rag_publication_writer_fingerprint($1) value',[sourceResource])).rows[0].value,
      (await db.query('select rag_publication_writer_fingerprint_before_corpus_dispatch($1) value',[sourceResource])).rows[0].value);
    report.verified.ownerAndBackendBinding=true;report.verified.oldSourceWriterFingerprintIncludesNewJournal=true;
    const begin=(body,client=operator)=>action(input,'milvus',owner,'begin',body,client);
    const ack=body=>action(input,'milvus',owner,'ack',body);
    const create=command(1,'create');let started=await begin(create);
    assert.equal(started.issued,true);assert.equal(started.step.state,'started');assert.equal((await begin(create)).issued,false);
    await assert.rejects(begin({...create,commandDigest:sha('different')}),error=>error.code==='P0001');
    await assert.rejects(begin(command(2,'index')),error=>error.code==='P0001');
    await assert.rejects(begin({...create,encodedBytes:1048577}),error=>error.code==='22023');
    assert.equal((await action(input,'milvus',owner,'check',{sequence:1,commandDigest:create.commandDigest})).issued,false);
    await assert.rejects(action(input,'milvus',owner,'check',{sequence:1,commandDigest:create.commandDigest},peer),error=>error.code==='P0001');
    let nextResource=9100000;const resourceId=String(++nextResource);
    let acknowledged=await ack({sequence:1,commandDigest:create.commandDigest,resourceId,acknowledgementDigest:sha('create-ack')});
    operation=acknowledged.operation;assert.equal(operation.resourceId,resourceId);assert.match(operation.publisherPinId,/^[a-f0-9-]{36}$/);
    assert.deepEqual(await ack({sequence:1,commandDigest:create.commandDigest,resourceId,acknowledgementDigest:sha('create-ack')}),acknowledged);
    await assert.rejects(ack({sequence:1,commandDigest:create.commandDigest,resourceId,acknowledgementDigest:sha('different-ack')}),error=>error.code==='P0001');
    assert.equal((await action(input,'milvus',owner,'unknown',{sequence:1,commandDigest:create.commandDigest})).step.state,'acknowledged');
    const pin=(await db.query('select kind,state,resource_count from publication_resource_pins where pin_id=$1',[operation.publisherPinId])).rows[0];
    assert.deepEqual(pin,{kind:'publisher',state:'active',resource_count:1});
    await assert.rejects(db.query('select rag_finish_publication_resource_pin($1,$2,null,null,true)',[operation.publisherPinId,'publisher']),error=>error.code==='23514');
    report.verified.durableOnceOnlyCommand=true;report.verified.actualIdentityAndRetainedPublisherPin=true;
    const index=command(2,'index');assert.equal((await begin(index)).issued,true);
    await ack({sequence:2,commandDigest:index.commandDigest,resourceId,acknowledgementDigest:sha('index-ack')});
    const feed=[];let cursor=null;do{const page=(await operator.query('select rag_read_corpus_prepared_feed($1,$2,$3,$4,$5,$6,64,$7) result',
      [input.requestId,scope.tenantId,scope.corpusId,input.token,input.fence,input.shardId,cursor])).rows[0].result;feed.push(...page.rows);cursor=page.nextCursor;}while(cursor);
    const batch=(sequence,rows)=>command(sequence,'insert',{rowCount:rows.length,encodedBytes:100000,
      first:{documentId:rows[0].member.documentId,chunkIndex:rows[0].payload.chunkIndex},last:{documentId:rows.at(-1).member.documentId,chunkIndex:rows.at(-1).payload.chunkIndex},
      sourceBatchDigest:corpusBuildFrameHash(['corpus-dispatch-source-batch/v1',operation.operationId,String(sequence),String(rows.length),
        ...rows.flatMap(row=>[row.member.documentId,row.member.documentGeneration,String(row.payload.chunkIndex),row.sourceDescriptorDigest])])});
    const firstBatch=batch(3,feed.slice(0,10));
    await assert.rejects(begin({...firstBatch,sourceBatchDigest:sha('forged-source')}),error=>error.code==='P0038');
    await assert.rejects(begin({...firstBatch,first:{...firstBatch.first,chunkIndex:1}}),error=>error.code==='P0038');
    assert.equal((await begin(firstBatch)).issued,true);
    await ack({sequence:3,commandDigest:firstBatch.commandDigest,resourceId,acknowledgementDigest:sha('batch1-ack')});
    await assert.rejects(begin(command(4,'flush')),error=>error.code==='P0001');
    const secondBatch=batch(4,feed.slice(10));assert.equal((await begin(secondBatch)).issued,true);
    await ack({sequence:4,commandDigest:secondBatch.commandDigest,resourceId,acknowledgementDigest:sha('batch2-ack')});
    for(const [sequence,kind] of [[5,'flush'],[6,'load']]){
      const body=command(sequence,kind);await begin(body);acknowledged=await ack({sequence,commandDigest:body.commandDigest,resourceId,acknowledgementDigest:sha(kind+'-ack')});
    }
    assert.equal(acknowledged.operation.state,'completed');assert.equal(acknowledged.operation.acknowledgedRows,24);
    assert.equal(acknowledged.operation.sealed,false);assert.equal(acknowledged.operation.rootActivationAllowed,false);assert.equal(acknowledged.operation.physicalDeletionAuthorized,false);
    const page1=await read(input,'milvus',0,2),page2=await read(input,'milvus',page1.nextAfterSequence,2),page3=await read(input,'milvus',page2.nextAfterSequence,2);
    assert.deepEqual([...page1.steps,...page2.steps,...page3.steps].map(step=>step.sequence),[1,2,3,4,5,6]);assert.equal(page3.nextAfterSequence,null);
    report.verified.realSourceBatchDigestAndContinuousRanges=true;report.verified.multiBatchStagesAndReadPagination=true;
    report.stage='real-node-owner-store-driver';
    const runtime=await import('../../src/lib/documents/corpus-provider-dispatch-runtime.ts');
    const nodeInput=await newLease();let mockCalls=0;const nodeResource=String(++nextResource);
    const port={provider:'milvus',backend,measure:draft=>Buffer.byteLength(JSON.stringify(draft),'utf8'),
      async execute(permit,body){await runtime.consumeCorpusProviderPermit(permit,body,{requirePostgresIssuer:true});mockCalls++;
        return {resourceId:nodeResource,acknowledgementDigest:sha('node-ack-'+body.commandDigest)};},
      async observe(){throw new Error('The clean driver must not reconcile.');}};
    const nodeResult=await runtime.runPostgresCorpusProviderDispatch({postgresConfig:ctx.operatorOptions,env:fixture.env,
      request:{scope:nodeInput.scope,requestId:nodeInput.requestId,token:nodeInput.token,fence:nodeInput.fence,shardId:nodeInput.shardId,ownerToken:randomUUID()},port});
    assert.equal(nodeResult.operation.state,'completed');assert.equal(nodeResult.manifest.rowCount,24);assert.ok(mockCalls>5);
    assert.equal(nodeResult.sealed,false);assert.equal(nodeResult.rootActivationAllowed,false);report.mockProviderCalls=mockCalls;
    report.verified.realNodeOwnerStoreAndOneUseDriver=true;
    report.stage='unknown-late-ack';input=await newLease();owner=randomUUID();opened=await action(input,'milvus',owner,'open',backend);
    const unknownCreate=command(1,'create');await begin(unknownCreate);
    let unknown=await action(input,'milvus',owner,'unknown',{sequence:1,commandDigest:unknownCreate.commandDigest});
    assert.equal(unknown.operation.state,'unknown');assert.equal(unknown.step.state,'unknown');assert.equal((await begin(unknownCreate)).issued,false);
    await assert.rejects(begin(command(2,'index')),error=>error.code==='P0001');
    await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()-interval '1 second' where request_id=$1",[input.requestId]);
    const lateResource=String(++nextResource);
    unknown=await action(input,'milvus',owner,'ack',{sequence:1,commandDigest:unknownCreate.commandDigest,resourceId:lateResource,acknowledgementDigest:sha('late')},peer);
    assert.equal(unknown.operation.state,'unknown');assert.equal(unknown.step.state,'acknowledged');
    assert.equal((await db.query('select state from publication_resource_pins where pin_id=$1',[unknown.operation.publisherPinId])).rows[0].state,'unknown');
    assert.equal((await db.query('select unknown_recorded from corpus_provider_steps where operation_id=$1 and sequence=1',[opened.operation.operationId])).rows[0].unknown_recorded,true);
    await assert.rejects(action(input,'milvus',owner,'begin',command(2,'index'),peer),error=>error.code==='P0001');
    report.verified.lateAckAfterExpiryDoesNotReopen=true;
    report.stage='historical-observation';input=await newLease();owner=randomUUID();opened=await action(input,'milvus',owner,'open',backend);await begin(create);
    const observedResource=String(++nextResource);
    let observed=await action(input,'milvus',null,'observe',{sequence:1,commandDigest:create.commandDigest,resourceId:observedResource,observation:'matching',observationDigest:sha('observed')},peer);
    assert.equal(observed.operation.state,'unknown');assert.equal(observed.operation.resourceId,observedResource);assert.equal(observed.operation.observationCount,1);
    assert.equal(observed.step.state,'unknown');assert.equal(observed.operation.latestObservation.observation,'matching');
    await assert.rejects(db.query('select rag_reconcile_publication_resource_pin($1,$2)',[observed.operation.publisherPinId,sha('false-drain')]),error=>error.code==='23514');
    for(let i=1;i<128;i++)observed=await action(input,'milvus',null,'observe',{sequence:1,commandDigest:create.commandDigest,resourceId:observedResource,observation:'matching',observationDigest:sha('observation'+i)},peer);
    assert.equal(observed.operation.observationCount,128);
    await assert.rejects(action(input,'milvus',null,'observe',{sequence:1,commandDigest:create.commandDigest,resourceId:observedResource,observation:'matching',observationDigest:sha('overflow')},peer),error=>error.code==='54000');
    report.verified.observationBindsUnknownResourceWithoutDispatch=true;report.verified.observationBudgetAndUnknownPinProtection=true;
    report.stage='elasticsearch-stage-chain';input=await newLease();owner=randomUUID();let es=await action(input,'elasticsearch',owner,'open',esBackend);
    const esCreate=command(1,'create');await action(input,'elasticsearch',owner,'begin',esCreate);
    const esId='test-index-'+randomUUID().replaceAll('-','');await action(input,'elasticsearch',owner,'ack',{sequence:1,commandDigest:esCreate.commandDigest,resourceId:esId,acknowledgementDigest:sha('es-create')});
    await assert.rejects(action(input,'elasticsearch',owner,'begin',command(2,'index')),error=>error.code==='P0001');
    const esRows=command(2,'insert',{rowCount:feed.length,encodedBytes:100000,first:{documentId:feed[0].member.documentId,chunkIndex:0},last:{documentId:feed.at(-1).member.documentId,chunkIndex:23},
      sourceBatchDigest:corpusBuildFrameHash(['corpus-dispatch-source-batch/v1',es.operation.operationId,'2','24',...feed.flatMap(row=>[row.member.documentId,row.member.documentGeneration,String(row.payload.chunkIndex),row.sourceDescriptorDigest])])});
    await action(input,'elasticsearch',owner,'begin',esRows);await action(input,'elasticsearch',owner,'ack',{sequence:2,commandDigest:esRows.commandDigest,resourceId:esId,acknowledgementDigest:sha('es-batch')});
    for(const [sequence,kind] of [[3,'refresh'],[4,'write_block']]){const body=command(sequence,kind);await action(input,'elasticsearch',owner,'begin',body);
      es=await action(input,'elasticsearch',owner,'ack',{sequence,commandDigest:body.commandDigest,resourceId:esId,acknowledgementDigest:sha(kind)});}
    assert.equal(es.operation.state,'completed');report.verified.elasticsearchDistinctStages=true;
    report.stage='admission-crosses-db-expiry';input=await newLease();owner=randomUUID();opened=await action(input,'milvus',owner,'open',backend);await begin(create);
    const lockedResource=String(++nextResource);await ack({sequence:1,commandDigest:create.commandDigest,resourceId:lockedResource,acknowledgementDigest:sha('lock-create')});
    await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()+interval '1 second' where request_id=$1",[input.requestId]);
    await db.query('begin');let waiting;
    try {
      await db.query('select id from publication_resources where provider=$1 and physical_id=$2 for update',['milvus',lockedResource]);
      waiting=begin(command(2,'index')).then(value=>({value}),error=>({error}));
      await delay(1300);
    }finally{await db.query('commit');}
    assert.equal((await waiting).error.code,'P0001');assert.equal((await read(input,'milvus')).operation.lastSequence,1);
    report.verified.databaseClockRecheckedAfterLockWait=true;
    report.stage='reclaim-keeps-old-operation';input=await newLease();owner=randomUUID();opened=await action(input,'milvus',owner,'open',backend);await begin(create);
    await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()-interval '1 second' where request_id=$1",[input.requestId]);
    const reclaimed=(await operator.query('select rag_claim_corpus_build($1,$2,$3,$4,300) result',[input.requestId,scope.tenantId,scope.corpusId,input.fence])).rows[0].result;
    const newPlan=(await operator.query('select rag_prepare_corpus_shard_intents($1,$2,$3,$4,$5) result',
      [input.requestId,scope.tenantId,scope.corpusId,reclaimed.lease.token,reclaimed.lease.fence])).rows[0].result;
    assert.notEqual(newPlan.shards[input.shardId].milvus.operationId,opened.operation.operationId);
    const afterReclaim=await action(input,'milvus',owner,'ack',{sequence:1,commandDigest:create.commandDigest,resourceId:String(++nextResource),acknowledgementDigest:sha('after-reclaim')},peer);
    assert.equal(afterReclaim.step.state,'acknowledged');assert.equal(afterReclaim.operation.buildFence,input.fence);
    await assert.rejects(begin(command(2,'index')),error=>error.code==='P0001');
    report.verified.oldOperationLateFactsSurviveReclaimWithoutReuse=true;
    report.stage='source-fence-and-lease-recheck';input=await newLease();owner=randomUUID();opened=await action(input,'milvus',owner,'open',backend);await begin(create);
    await db.query("update document_assets set metadata=metadata||'{\"changed\":true}'::jsonb where tenant_id=$1 and corpus_id=$2",[scope.tenantId,scope.corpusId]);
    await assert.rejects(action(input,'milvus',owner,'check',{sequence:1,commandDigest:create.commandDigest}),error=>error.code==='P0038');
    await action(input,'milvus',owner,'ack',{sequence:1,commandDigest:create.commandDigest,resourceId:String(++nextResource),acknowledgementDigest:sha('after-source-change')});
    report.verified.preRpcCheckRejectsOffPageSourceDrift=true;report.verified.historicalAckSurvivesSourceDrift=true;
    report.stage='private-access-and-immutability';
    for(const table of ['corpus_provider_operations','corpus_provider_steps','corpus_provider_observations'])await assert.rejects(operator.query('select * from '+table),error=>error.code==='42501');
    await db.query(`set role "${ctx.appRole}"`);try{
      await assert.rejects(read(input,'milvus',0,100,db),error=>error.code==='42501');
      for(const table of ['corpus_provider_operations','corpus_provider_steps','corpus_provider_observations'])await assert.rejects(db.query('select * from '+table),error=>error.code==='42501');
    }finally{await db.query('reset role');}
    const helperSignatures=['rag_corpus_dispatch_operation_receipt(public.corpus_provider_operations)','rag_corpus_dispatch_step_receipt(public.corpus_provider_steps)',
      'rag_corpus_dispatch_source_batch(uuid,integer,integer,jsonb,jsonb)','rag_corpus_dispatch_owner_held(uuid)','rag_keep_corpus_provider_operation()',
      'rag_keep_corpus_provider_step()','rag_keep_corpus_provider_observation()','rag_corpus_dispatch_pin(public.corpus_provider_operations,text)',
      'rag_publication_writer_fingerprint_before_corpus_dispatch(uuid)'];
    const denied=(await db.query(`select bool_and(not has_function_privilege($1,to_regprocedure('public.'||signature),'EXECUTE')) operator_denied,
      bool_and(not has_function_privilege($2,to_regprocedure('public.'||signature),'EXECUTE')) app_denied,
      bool_and(not exists(select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        where p.oid=to_regprocedure('public.'||signature) and a.grantee=0 and a.privilege_type='EXECUTE')) public_denied
      from unnest($3::text[]) signature`,[ctx.operatorRole,ctx.appRole,helperSignatures])).rows[0];
    assert.deepEqual(denied,{operator_denied:true,app_denied:true,public_denied:true});
    for(const sql of ["update corpus_provider_operations set sealed=true where operation_id=$1",
      "update corpus_provider_operations set owner_token_hash=sha256('changed'::bytea) where operation_id=$1",
      'delete from corpus_provider_steps where operation_id=$1'])
      await assert.rejects(db.query(sql,[opened.operation.operationId]),error=>error.code==='23514');
    await assert.rejects(db.query('delete from corpus_provider_observations where operation_id=$1',[observed.operation.operationId]),error=>error.code==='23514');
    report.verified.privateFunctionsTablesAndImmutableHistory=true;
    report.stage='bounded-historical-provenance';await db.query('begin');
    try {
      // Metadata-only historical requests exercise the negative lookup budget.
      // Keep all immutable member guards active; raw source/vector bytes are shared.
      const historical=(await db.query(`with copies as materialized(select jsonb_populate_record(null::public.corpus_build_requests,
        to_jsonb(h)||jsonb_build_object('request_id',gen_random_uuid(),'state','pending','fence',0,'lease_token',null,
          'lease_expires_at',null,'members_sealed',false)) value
        from public.corpus_build_requests h cross join generate_series(1,1001) i where h.request_id=$1)
        insert into public.corpus_build_requests select (value).* from copies returning request_id`,[input.requestId])).rows.map(row=>row.request_id);
      assert.equal(historical.length,1001);
      await db.query(`insert into public.corpus_build_members(tenant_id,corpus_id,request_id,document_id,member_json)
        select m.tenant_id,m.corpus_id,request_id_new,m.document_id,m.member_json
        from public.corpus_build_members m cross join unnest($2::uuid[]) request_id_new where m.request_id=$1`,[input.requestId,historical]);
      await assert.rejects(db.query('select rag_publication_writer_fingerprint($1)',[sourceResource]),error=>error.code==='54000');
    }finally{await db.query('rollback');}
    report.verified.explicitProvenanceHistoryBudget=true;
  }));
