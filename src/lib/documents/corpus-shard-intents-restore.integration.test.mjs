import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {execFileSync} from 'node:child_process';
import {mkdir,writeFile,unlink,stat,open,readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import pg from 'pg';
import {runMigrationSession,grantCorpusBuildOperatorRole,grantCorpusFilteredReaderRole,grantCorpusQueryReaderRole,grantCorpusBackupRole} from '../../../scripts/migrate-postgres.mjs';
import {openBackupDatabase} from '../../../scripts/lib/rag-backup-postgres.mjs';
import {createPrivateDirectory} from '../../../scripts/lib/rag-backup-state.mjs';
import {seedCorpusBuildFixture} from './test-fixtures/corpus-build-fixture.mjs';
import {seedTrustedSealMetadata} from '../../../scripts/tests/corpus-trusted-seal-fixture.mjs';
import {CORPUS_TRUSTED_SEAL_FUNCTIONS,CORPUS_TRUSTED_SEAL_PRIVATE_HELPERS} from './corpus-trusted-seal-capability-sql.mjs';
import {createCorpusRootContext} from '../../../scripts/tests/corpus-root-fixture.mjs';
import {CORPUS_ROOT_PUBLISHER_FUNCTIONS,CORPUS_SHARED_READER_FUNCTIONS,CORPUS_ROOT_PRIVATE_HELPERS,CORPUS_ROOT_PRIVATE_TABLES} from './corpus-root-protocol-sql.mjs';
import {createCorpusCandidateContext} from '../../../scripts/tests/corpus-candidate-fixture.mjs';
import {CORPUS_CANDIDATE_READER_FUNCTIONS,CORPUS_CANDIDATE_PRIVATE_HELPERS,CORPUS_CANDIDATE_PRIVATE_TABLES} from './corpus-candidate-protocol-sql.mjs';
import {CORPUS_CANDIDATE_FILTER_FUNCTIONS} from './corpus-prefilter-protocol-sql.mjs';
import {CORPUS_QUERY_RESOURCE_FUNCTIONS} from './corpus-query-protocol-sql.mjs';
import {CORPUS_BACKUP_FUNCTIONS,CORPUS_BACKUP_PRIVATE_HELPERS,CORPUS_BACKUP_PRIVATE_TABLES} from './corpus-backup-protocol-sql.mjs';

registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);
  throw error;
}}});
const enabled=process.env.T08_SHARD_RESTORE_ALLOW_LOCAL_DRILL==='1';
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',windowsHide:true,timeout:30000}).trim();
const privateTables=['corpus_build_requests','corpus_build_members','corpus_shard_attempts','corpus_shard_intents',
  'corpus_provider_operations','corpus_provider_steps','corpus_provider_observations',
  'corpus_trusted_seal_attempts','corpus_provider_trusted_seals','corpus_trusted_seal_events',
  'corpus_publication_heads','corpus_publication_operations','corpus_publication_roots',
  'corpus_publication_root_members','corpus_publication_root_shards','corpus_publication_reader_pins',...CORPUS_CANDIDATE_PRIVATE_TABLES,...CORPUS_BACKUP_PRIVATE_TABLES];

function filterDigest(fields){
  const hash=createHash('sha256');
  for(const field of fields){
    const value=Buffer.from(String(field),'utf8'),length=Buffer.alloc(4);
    length.writeUInt32BE(value.length);hash.update(length).update(value);
  }
  return 'sha256:'+hash.digest('hex');
}

function assertCompleteFilterDocuments(snapshot,view,pin){
  assert.deepEqual(Object.keys(snapshot).sort(),['profile','pinId','rootId','headRevision','visibilityEpoch','viewDigest',
    'documentCount','documents','receiptDigest','onlineActivationAllowed','physicalDeletionAuthorized'].sort());
  assert.equal(snapshot.profile,'corpus-candidate-filter-documents/v1');
  assert.equal(snapshot.pinId,pin.pinId);assert.equal(snapshot.rootId,view.root.rootId);
  assert.equal(snapshot.headRevision,view.headRevision);assert.equal(snapshot.visibilityEpoch,view.visibilityEpoch);
  assert.equal(snapshot.viewDigest,view.viewDigest);assert.equal(snapshot.onlineActivationAllowed,false);
  assert.equal(snapshot.physicalDeletionAuthorized,false);
  assert.equal(snapshot.documentCount,view.allowedDocumentCount);assert.equal(snapshot.documents.length,view.allowedDocumentCount);
  const ids=snapshot.documents.map(row=>row.documentId);
  assert.deepEqual(ids,[...new Set(ids)].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))));
  for(const row of snapshot.documents){
    assert.deepEqual(Object.keys(row).sort(),['documentId','documentGeneration','shardId','contentVersion','manifestDigest',
      'sourceJson','sourceCreatedAt','projectionDigest'].sort());
    assert.equal(view.tombstones.includes(row.documentId),false);
    assert.deepEqual(Object.keys(JSON.parse(row.sourceJson)).sort(),['originalName','sourceKind','documentMetadata'].sort());
    assert.equal(row.projectionDigest,filterDigest(['corpus-candidate/filter-document/v1',view.viewDigest,pin.pinId,
      row.documentId,row.documentGeneration,row.shardId,row.contentVersion,row.manifestDigest,row.sourceJson,row.sourceCreatedAt]));
  }
  assert.equal(snapshot.receiptDigest,filterDigest(['corpus-candidate/filter-documents/v1',pin.pinId,view.root.rootId,
    view.headRevision,view.visibilityEpoch,view.viewDigest,snapshot.documentCount,...snapshot.documents.map(row=>row.projectionDigest)]));
}

async function cleanupRestoreFixture({containerId,containerName,envPath,dumpPath,reportPath,report,
  close=async()=>{},containerCommand=docker,primaryError}){
  const failures=[];let reportWritten=false;
  const record=(phase,error)=>{
    failures.push(error);report.status='failed';
    (report.cleanupErrors??=[]).push({phase,name:error.name,code:error.code});
  };
  try{
    try{await close();}catch(error){record('connections',error);}
    if(containerId){
      report.containerRemoved=false;
      try{
        const inspect=JSON.parse(containerCommand('inspect',containerId))[0];
        assert.equal(inspect.Id,containerId);assert.equal(inspect.Name,'/'+containerName);
        assert.equal(inspect.Config.Image,'postgres:17-bookworm');
        assert.deepEqual(inspect.HostConfig.Tmpfs,{'/var/lib/postgresql/data':'rw,size=512m'});
        assert.equal(inspect.Mounts.filter(mount=>mount.Type==='volume'||mount.Type==='bind').length,0);
        containerCommand('stop',containerId);report.containerRemoved=true;
      }catch(error){record('container',error);}
    }
  }finally{
    // Local secrets must be removed even if identity verification forbids stopping a container.
    for(const [file,flag] of [[envPath,'testCredentialsDestroyed'],[dumpPath,'plaintextDumpDestroyed']]){
      report[flag]=false;
      try{await unlink(file).catch(error=>{if(error.code!=='ENOENT')throw error;});report[flag]=true;}
      catch(error){record(flag,error);}
    }
    try{await writeFile(reportPath,JSON.stringify(report,null,2),{mode:0o600});reportWritten=true;}
    catch(error){record('report',error);}
  }
  // A finally rejection must not replace the original test error.
  if(failures.length&&!primaryError)throw failures.length===1?failures[0]:new AggregateError(failures,'Fixture cleanup failed.');
  return {cleanupFailed:failures.length>0,reportWritten};
}

test('container cleanup failures still destroy local secrets and preserve a failed report',async()=>{
  for(const phase of ['inspect','identity','stop']){
    const suffix=randomBytes(8).toString('hex'),containerId='a'.repeat(64),containerName='cleanup-'+suffix;
    const directory=path.resolve('.codex-tmp/t08-shard-restore-cleanup-'+suffix);
    await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
    const envPath=path.join(directory,'postgres.env'),dumpPath=path.join(directory,'metadata.dump'),reportPath=path.join(directory,'report.json');
    await writeFile(envPath,'test-only-secret',{mode:0o600});await writeFile(dumpPath,'test-only-dump',{mode:0o600});
    const report={status:'passed'},injected=Object.assign(new Error('Injected cleanup failure'),{code:'EIO'});let stops=0;
    const containerCommand=operation=>{
      if(operation==='inspect'){
        if(phase==='inspect')throw injected;
        return JSON.stringify([{Id:containerId,Name:phase==='identity'?'/unrelated':'/'+containerName,
          Config:{Image:'postgres:17-bookworm'},HostConfig:{Tmpfs:{'/var/lib/postgresql/data':'rw,size=512m'}},Mounts:[]}]);
      }
      stops++;if(phase==='stop')throw injected;
      throw new Error('Unverified containers must never be stopped.');
    };
    await assert.rejects(cleanupRestoreFixture({containerId,containerName,envPath,dumpPath,reportPath,report,containerCommand}));
    await assert.rejects(stat(envPath),error=>error.code==='ENOENT');
    await assert.rejects(stat(dumpPath),error=>error.code==='ENOENT');
    const saved=JSON.parse(await readFile(reportPath,'utf8'));
    assert.equal(saved.status,'failed');assert.equal(saved.testCredentialsDestroyed,true);assert.equal(saved.plaintextDumpDestroyed,true);
    assert.equal(saved.cleanupErrors.length,1);assert.equal(stops,phase==='stop'?1:0);
    assert.equal(JSON.stringify(saved).includes('test-only-secret'),false);
  }
});

test('cleanup failure does not replace the original fixture failure',async()=>{
  const suffix=randomBytes(8).toString('hex'),directory=path.resolve('.codex-tmp/t08-shard-restore-primary-'+suffix);
  await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
  const envPath=path.join(directory,'postgres.env'),dumpPath=path.join(directory,'metadata.dump'),reportPath=path.join(directory,'report.json');
  const report={status:'failed'},primary=Object.assign(new Error('Original fixture failure'),{code:'ENOSPC'});
  await writeFile(envPath,'test-only-secret',{mode:0o600});await writeFile(dumpPath,'test-only-dump',{mode:0o600});
  await assert.rejects((async()=>{
    try{throw primary;}
    finally{await cleanupRestoreFixture({containerId:'a'.repeat(64),containerName:'owned',envPath,dumpPath,reportPath,report,
      primaryError:primary,containerCommand:()=>{throw new Error('Secondary cleanup failure');}});}
  })(),error=>error===primary);
  await assert.rejects(stat(envPath),error=>error.code==='ENOENT');await assert.rejects(stat(dumpPath),error=>error.code==='ENOENT');
  assert.equal(JSON.parse(await readFile(reportPath,'utf8')).status,'failed');
});

test('an initial report ENOSPC still removes the secret created before it',async()=>{
  const suffix=randomBytes(8).toString('hex'),directory=path.resolve('.codex-tmp/t08-shard-restore-initial-'+suffix);
  await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
  const envPath=path.join(directory,'postgres.env'),dumpPath=path.join(directory,'metadata.dump'),reportPath=path.join(directory,'report.json');
  const report={status:'pending'},injected=Object.assign(new Error('Initial report failure with private detail'),{code:'ENOSPC'});
  let primaryError;
  await assert.rejects((async()=>{
    try{
      await writeFile(envPath,'test-only-secret',{mode:0o600});
      const initialReportWrite=async()=>{throw injected;};
      await initialReportWrite();
    }catch(error){primaryError=error;report.status='failed';report.error={name:error.name,code:error.code};throw error;}
    finally{await cleanupRestoreFixture({envPath,dumpPath,reportPath,report,primaryError});}
  })(),error=>error===injected);
  await assert.rejects(stat(envPath),error=>error.code==='ENOENT');
  const saved=JSON.parse(await readFile(reportPath,'utf8'));
  assert.equal(saved.status,'failed');assert.equal(saved.error.code,'ENOSPC');
  assert.equal(saved.testCredentialsDestroyed,true);assert.equal(saved.plaintextDumpDestroyed,true);
  assert.equal(JSON.stringify(saved).includes('private detail'),false);
});

test('sealed corpus snapshots, shard intents and dispatch history survive real owner-only metadata dump and restore',
  {skip:!enabled,timeout:180000},async()=>{
    const suffix=randomBytes(8).toString('hex'),containerName='rag-shard-restore-t08-'+suffix;
    const sourceName='rag_shard_restore_source_'+suffix,targetName='rag_restore_test_'+suffix;
    const owner='shard_restore_owner',password=randomBytes(32).toString('hex');
    const appRole='shard_restore_app_'+suffix,operatorRole='shard_restore_operator_'+suffix;
    const operatorPassword=randomBytes(32).toString('hex');
    const directory=path.resolve('.codex-tmp/t08-shard-restore-'+suffix);
    const envPath=path.join(directory,'postgres.env'),dumpPath=path.join(directory,'metadata.dump');
    const reportPath=path.resolve('.codex-tmp/t08-shard-restore-drill-'+suffix+'.json');
    const report={profile:'t08-shard-metadata-restore/v1',fixtureId:suffix,containerName,sourceDatabase:sourceName,
      targetDatabase:targetName,metadataOnly:true,syntheticSqlSeals:true,providerCalls:0,modelCalls:0,
      productionActivated:false,verified:{}};
    let containerId,source,operator,sourceBackup,targetBackup,primaryError;
    const sealClients=[];
    let dumpOutputFile,dumpOutput,dumpInputFile,dumpInput,dumpHeaderFile;
    try{
      await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
      await writeFile(envPath,`POSTGRES_USER=${owner}\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=${sourceName}\n`,{flag:'wx',mode:0o600});
      await writeFile(reportPath,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
      containerId=docker('run','--pull=never','--rm','-d','--name',containerName,'--env-file',envPath,
        '--publish','127.0.0.1:0:5432','--tmpfs','/var/lib/postgresql/data:rw,size=512m','postgres:17-bookworm');
      assert.match(containerId,/^[a-f0-9]{64}$/);report.containerId=containerId;
      const ports=JSON.parse(docker('inspect',containerId,'--format','{{json .NetworkSettings.Ports}}'))['5432/tcp'];
      assert.equal(ports.length,1);assert.equal(ports[0].HostIp,'127.0.0.1');
      const port=Number(ports[0].HostPort);
      const options={host:'127.0.0.1',port,database:sourceName,user:owner,password,
        connectionTimeoutMillis:1000,statement_timeout:30000};
      for(let attempt=0;attempt<60;attempt++){
        const candidate=new pg.Client(options);
        try{await candidate.connect();source=candidate;break;}catch{await candidate.end().catch(()=>{});await delay(200);}
      }
      assert.ok(source);report.stage='seed-real-sealed-metadata';
      await source.query(`create role "${appRole}" nosuperuser nocreatedb nocreaterole noinherit`);
      report.migrations=(await runMigrationSession(source,{appRole})).applied.length;assert.ok(report.migrations>=39);
      await source.query(`create role "${operatorRole}" login password '${operatorPassword}' nosuperuser nocreatedb nocreaterole noinherit`);
      await grantCorpusBuildOperatorRole(source,operatorRole);
      operator=new pg.Client({...options,user:operatorRole,password:operatorPassword});await operator.connect();
      const {PostgresCorpusBuildStore}=await import('./corpus-build-store.ts');
      const {assertCorpusBuildOperatorPostgresCapability}=await import('./corpus-build-capability.ts');
      await assertCorpusBuildOperatorPostgresCapability(operator);
      const scope={tenantId:'restore-t-'+suffix,corpusId:'restore-c-'+suffix};
      const fixture=await seedCorpusBuildFixture(source,{scope});
      const store=new PostgresCorpusBuildStore(operator,{env:fixture.env});
      const binding={scope,requestId:randomUUID()};
      const receipt=await store.request(binding),leased=await store.claim({...binding,expectedFence:'0',leaseSeconds:300});
      const input={...binding,token:leased.lease.token,fence:leased.lease.fence};
      const plan=await store.prepareShardIntents(input);
      assert.equal(receipt.documentCount,fixture.docs.length);assert.equal(plan.shards.length,8);
      assert.equal(plan.providerDispatchAllowed,false);assert.equal(plan.activeRootId,null);
      report.verified.realPreparedSealedSource=true;
      // These are explicit SQL fixture facts, not claims that an external
      // provider resource exists. The drill verifies durable metadata only.
      const provider='milvus',shardId=plan.shards.find(shard=>shard.chunkCount>0).shardId;
      const backend=(await source.query('select backend_id::text from public.publication_resource_backends where provider=$1',[provider])).rows[0];
      const backendIdentity='restore-fixture:'+suffix,ownerToken=randomUUID(),commandDigest='sha256:'+'a'.repeat(64);
      await source.query('select public.rag_attest_publication_reference_backend($1,$2::uuid,$3,$4)',
        [provider,backend.backend_id,backendIdentity,'sha256:'+'b'.repeat(64)]);
      const dispatch=async(action,body)=>(await operator.query(`select public.rag_corpus_provider_dispatch(
        $1::uuid,$2,$3,$4::uuid,$5::bigint,$6::integer,$7,$8::uuid,$9,$10::jsonb) result`,
        [input.requestId,scope.tenantId,scope.corpusId,input.token,input.fence,shardId,provider,ownerToken,action,JSON.stringify(body)])).rows[0].result;
      await dispatch('open',{backendId:backend.backend_id,backendIdentity});
      await dispatch('begin',{sequence:1,kind:'create',commandDigest,rowCount:0,encodedBytes:1024,first:null,last:null,sourceBatchDigest:null});
      await dispatch('ack',{sequence:1,commandDigest,resourceId:'900001',acknowledgementDigest:'sha256:'+'c'.repeat(64)});
      await dispatch('observe',{sequence:1,commandDigest,resourceId:'900001',observation:'matching',observationDigest:'sha256:'+'d'.repeat(64)});
      const readDispatchSql='select public.rag_read_corpus_provider_dispatch($1::uuid,$2,$3,$4::bigint,$5::integer,$6,0,100) result';
      const dispatchKey=[input.requestId,scope.tenantId,scope.corpusId,input.fence,shardId,provider];
      const dispatchBefore=(await operator.query(readDispatchSql,dispatchKey)).rows[0].result;
      assert.ok(dispatchBefore.operation.publisherPinId);assert.equal(dispatchBefore.steps.length,1);
      assert.equal(JSON.stringify(dispatchBefore).includes(ownerToken),false);
      report.verified.nonemptyDispatchHistoryAndPublisherPin=true;
      // A new request keeps the historical 0041 operation separate from the
      // native lineage required by 0042; restored facts never authorize RPCs.
      const trustedSeed=await seedTrustedSealMetadata({db:source,operator,options,scope,report,
        addClient:client=>sealClients.push(client),
        newLease:async()=>{
          const binding={scope,requestId:randomUUID()};await store.request(binding);
          const leased=await store.claim({...binding,expectedFence:'0',leaseSeconds:300});
          const input={...binding,token:leased.lease.token,fence:leased.lease.fence};
          const plan=await store.prepareShardIntents(input);
          return {...input,plan,shardId:plan.shards.find(shard=>shard.chunkCount>0).shardId};
        },
        action:async(input,provider,ownerToken,action,body,client=operator)=>(await client.query(`select public.rag_corpus_provider_dispatch(
          $1::uuid,$2,$3,$4::uuid,$5::bigint,$6::integer,$7,$8::uuid,$9,$10::jsonb) result`,
          [input.requestId,scope.tenantId,scope.corpusId,input.token,input.fence,input.shardId,provider,ownerToken,action,JSON.stringify(body)])).rows[0].result,
        attest:async(provider,identity)=>{
          const backend=(await source.query('select backend_id::text id from public.publication_resource_backends where provider=$1',[provider])).rows[0];
          await source.query('select public.rag_attest_publication_reference_backend($1,$2::uuid,$3,$4)',
            [provider,backend.id,identity,'sha256:'+'e'.repeat(64)]);
          return {backendId:backend.id,backendIdentity:identity};
        }});
      report.profile='t08-shard-metadata-restore/v2';
      const readTrustedSql='select public.rag_read_corpus_trusted_seal($1::uuid,$2,$3,$4::bigint,$5::integer) result';
      const readTrustedKey=Object.values(trustedSeed.readKey);
      const trustedBefore=(await trustedSeed.trusted.coordinator.query(readTrustedSql,readTrustedKey)).rows[0].result;
      assert.equal(trustedBefore.state,'sealed');assert.equal(trustedBefore.providers.length,2);
      assert.equal(JSON.stringify(trustedBefore).includes(trustedSeed.secret),false);
      report.verified.nonemptySyntheticTrustedDualSeal=true;
      const rootFixture=await createCorpusRootContext(trustedSeed.trusted);
      const firstRoot=await rootFixture.seedPublishedRoot();
      const nextRootInput=await rootFixture.newLease();
      const reusedSelections=nextRootInput.plan.shards.filter(s=>s.chunkCount>0).map(s=>({shardId:s.shardId,kind:'reuse',fromRootId:firstRoot.root.rootId}));
      const secondRoot=await rootFixture.seedPublishedRoot({input:nextRootInput,selections:reusedSelections});
      const pendingInput=await rootFixture.newLease();
      const pendingRoot=await rootFixture.prepare(pendingInput,{selections:pendingInput.plan.shards.filter(s=>s.chunkCount>0).map(s=>({shardId:s.shardId,kind:'reuse',fromRootId:secondRoot.root.rootId}))});
      let rootViewBefore=await rootFixture.view();
      const activeRootPin=await rootFixture.acquire(rootViewBefore),unknownRootPin=await rootFixture.acquire(rootViewBefore);
      await rootFixture.finish(unknownRootPin,false);
      const rootPinBefore=await rootFixture.readPin(activeRootPin,false),unknownPinBefore=await rootFixture.readPin(unknownRootPin,false);
      assert.equal(rootPinBefore.state,'active');assert.equal(unknownPinBefore.state,'unknown');
      assert.equal((await source.query('select state from publication_resource_roots where id=$1',[firstRoot.root.rootId])).rows[0].state,'retained');
      assert.equal(secondRoot.root.shards.every(s=>s.reusedFromRootId===firstRoot.root.rootId),true);
      assert.equal(pendingRoot.state,'prepared');
      const candidateFixture=await createCorpusCandidateContext(rootFixture);
      const withdrawnDocumentId=fixture.docs[0].documentId;
      // A current header change must remain visible in the retained pin's
      // tombstones after recovery, even when a later root no longer includes it.
      await source.query('update document_publication_heads set revoked=true,active_generation=null,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',
        [scope.tenantId,scope.corpusId,withdrawnDocumentId]);
      const tombstoneView=await candidateFixture.candidateView();
      assert.deepEqual(tombstoneView.tombstones,[withdrawnDocumentId]);
      assert.equal(tombstoneView.allowedDocumentCount,fixture.docs.length-1);
      const activeCandidatePin=await candidateFixture.acquireCandidatePin(tombstoneView);
      const unknownCandidatePin=await candidateFixture.acquireCandidatePin(tombstoneView);
      await candidateFixture.finishCandidatePin(unknownCandidatePin,false);
      const activeCandidateBefore=await candidateFixture.readCandidatePin(activeCandidatePin,false);
      const unknownCandidateBefore=await candidateFixture.readCandidatePin(unknownCandidatePin,false);
      assert.equal(activeCandidateBefore.state,'active');assert.equal(unknownCandidateBefore.state,'unknown');
      const candidateMetadataSql=`select pin_id::text,view_json,view_digest,resource_vector_digest
        from corpus_candidate_reader_pins order by pin_id`;
      const candidateMetadataBefore=(await source.query(candidateMetadataSql)).rows;
      assert.equal(candidateMetadataBefore.length,2);
      for(const row of candidateMetadataBefore)assert.deepEqual(row.view_json.tombstones,[withdrawnDocumentId]);
      // Keep a fresh root available for admission during the held backup
      // snapshot; the retained candidate pins still describe the withdrawn row.
      const thirdRoot=await rootFixture.seedPublishedRoot();
      assert.equal(thirdRoot.root.documentCount,fixture.docs.length-1);
      rootViewBefore=await rootFixture.view();
      const liveCandidateViewBefore=await candidateFixture.candidateView();
      assert.deepEqual(liveCandidateViewBefore.tombstones,[]);
      assert.equal(liveCandidateViewBefore.root.rootId,thirdRoot.root.rootId);
      const filteredRole='restore_filtered_'+suffix,filteredPassword=randomBytes(32).toString('hex');
      await source.query(`create role "${filteredRole}" login password '${filteredPassword}' nosuperuser nocreatedb nocreaterole noinherit`);
      await grantCorpusFilteredReaderRole(source,filteredRole);
      const filteredReader=new pg.Client({...options,user:filteredRole,password:filteredPassword});
      sealClients.push(filteredReader);await filteredReader.connect();
      const queryRole='restore_query_'+suffix,queryPassword=randomBytes(32).toString('hex');
      await source.query(`create role "${queryRole}" login password '${queryPassword}' nosuperuser nocreatedb nocreaterole noinherit`);
      await grantCorpusQueryReaderRole(source,queryRole);
      const queryReader=new pg.Client({...options,user:queryRole,password:queryPassword});
      sealClients.push(queryReader);await queryReader.connect();
      const backupRole='restore_backup_'+suffix,backupPassword=randomBytes(32).toString('hex');
      await source.query(`create role "${backupRole}" login password '${backupPassword}' nosuperuser nocreatedb nocreaterole noinherit`);
      await grantCorpusBackupRole(source,backupRole);
      const backupReader=new pg.Client({...options,user:backupRole,password:backupPassword});
      sealClients.push(backupReader);await backupReader.connect();
      const {PostgresCorpusBackupStore,createCorpusBackupPinIdentity}=await import('./corpus-backup-store.ts');
      const backupStore=new PostgresCorpusBackupStore(backupReader);
      const backupIdentities=[createCorpusBackupPinIdentity(scope),createCorpusBackupPinIdentity(scope),createCorpusBackupPinIdentity(scope)];
      for(const identity of backupIdentities)await backupStore.acquire(identity,rootFixture.actor);
      await backupStore.finish(backupIdentities[1],false);await backupStore.finish(backupIdentities[2],true);
      const backupBefore=[];for(const identity of backupIdentities)backupBefore.push(await backupStore.read(identity,false));
      assert.deepEqual(backupBefore.map(receipt=>receipt.state),['active','unknown','released']);
      assert.equal(backupBefore.every(receipt=>receipt.roots.length===3&&receipt.archiveComplete===false),true);
      report.profile='t08-shard-metadata-restore/v7';
      report.verified.nonemptyCurrentRetainedReusedRootAndUnknownPin=true;
      await source.query(`create database "${targetName}"`);
      const sourceUrl=`postgresql://${owner}:${password}@127.0.0.1:${port}/${sourceName}`;
      const targetUrl=`postgresql://${owner}:${password}@127.0.0.1:${port}/${targetName}`;
      sourceBackup=await openBackupDatabase({databaseUrl:sourceUrl,containerId,timeoutMs:30000});
      targetBackup=await openBackupDatabase({databaseUrl:targetUrl,containerId,timeoutMs:30000});

      report.stage='real-custom-dump';
      const snapshot=await sourceBackup.beginSnapshot();
      const before=await sourceBackup.inventory();
      // Operational pin identities are MVCC data, but must not take the SHARE
      // table lock that would block a new reader for the entire backup window.
      await rootFixture.peerReader.query("set statement_timeout='2500ms'");
      const admittedDuringSnapshot=await rootFixture.acquire(rootViewBefore,{client:rootFixture.peerReader});
      await rootFixture.readPin(admittedDuringSnapshot,true,rootFixture.peerReader);
      await rootFixture.finish(admittedDuringSnapshot,true,rootFixture.peerReader);
      await candidateFixture.peerCandidateReader.query("set statement_timeout='2500ms'");
      const admittedCandidate=await candidateFixture.acquireCandidatePin(liveCandidateViewBefore,{client:candidateFixture.peerCandidateReader});
      await candidateFixture.readCandidatePin(admittedCandidate,true,candidateFixture.peerCandidateReader);
      await candidateFixture.finishCandidatePin(admittedCandidate,true,candidateFixture.peerCandidateReader);
      await filteredReader.query("set statement_timeout='2500ms'");
      const admittedFiltered=await candidateFixture.acquireCandidatePin(liveCandidateViewBefore,{client:filteredReader});
      await candidateFixture.readCandidatePin(admittedFiltered,true,filteredReader);
      const filterDocuments=(await filteredReader.query('select public.rag_read_corpus_candidate_filter_documents($1,$2,$3,$4) result',
        [admittedFiltered.pinId,admittedFiltered.secret,scope.tenantId,scope.corpusId])).rows[0].result;
      assertCompleteFilterDocuments(filterDocuments,liveCandidateViewBefore,admittedFiltered);
      await candidateFixture.finishCandidatePin(admittedFiltered,true,filteredReader);
      assert.deepEqual(await sourceBackup.inventory(),before);
      report.verified.sharedPinWorksDuringFixedSnapshot=true;
      report.verified.candidatePinWorksDuringFixedSnapshot=true;
      report.verified.filteredReaderPinAndMetadataWorkDuringFixedSnapshot=true;
      report.verified.completeFilterDocumentHashesAndClosedProjection=true;
      report.filterDocumentCount=filterDocuments.documentCount;
      await queryReader.query("set statement_timeout='2500ms'");
      const admittedQuery=await candidateFixture.acquireCandidatePin(liveCandidateViewBefore,{client:queryReader});
      const resources=(await queryReader.query('select public.rag_read_corpus_query_resource_proofs($1,$2,$3,$4) result',
        [admittedQuery.pinId,admittedQuery.secret,scope.tenantId,scope.corpusId])).rows[0].result;
      const {parseCorpusQueryResourceProofs}=await import('./corpus-query-resources.ts');
      assert.equal(parseCorpusQueryResourceProofs(resources,liveCandidateViewBefore,admittedQuery.pinId).resources.length,thirdRoot.root.shards.length*2);
      await candidateFixture.finishCandidatePin(admittedQuery,true,queryReader);
      assert.deepEqual(await sourceBackup.inventory(),before);
      report.verified.queryReaderPinAndResourceProofsWorkDuringFixedSnapshot=true;
      await backupReader.query("set statement_timeout='2500ms'");
      const admittedBackup=createCorpusBackupPinIdentity(scope);
      await backupStore.acquire(admittedBackup,rootFixture.actor);
      assert.equal((await backupStore.read(admittedBackup,true)).roots.length,3);
      await backupStore.finish(admittedBackup,true);
      assert.deepEqual(await sourceBackup.inventory(),before);
      report.verified.managedBackupPinWorksDuringFixedSnapshot=true;
      const rootShardCount=firstRoot.root.shards.length,newRootShardCount=thirdRoot.root.shards.length;
      const expectedCounts={corpus_build_requests:6,corpus_build_members:fixture.docs.length*5+thirdRoot.root.documentCount,corpus_shard_attempts:6,corpus_shard_intents:48,
        corpus_provider_operations:3+2*rootShardCount+2*newRootShardCount,corpus_provider_observations:1,
        corpus_trusted_seal_attempts:1+rootShardCount+newRootShardCount,corpus_provider_trusted_seals:2+2*rootShardCount+2*newRootShardCount,
        corpus_publication_heads:1,corpus_publication_operations:4,corpus_publication_roots:3,corpus_publication_root_members:fixture.docs.length*2+thirdRoot.root.documentCount,
        corpus_publication_root_shards:rootShardCount*2+newRootShardCount,corpus_publication_reader_pins:2,corpus_candidate_reader_pins:2,corpus_backup_pins:3};
      for(const table of privateTables){
        const item=before.find(row=>row.tableName===table);
        assert.ok(item);if(expectedCounts[table]!==undefined)assert.equal(item.count,expectedCounts[table]);assert.ok(item.count>0,table+' must have durable fixture metadata');
      }
      dumpOutputFile=await open(dumpPath,'wx',0o600);dumpOutput=dumpOutputFile.createWriteStream();
      // The adapter awaits SQL before attaching pipeline; observe any earlier stream error immediately.
      dumpOutput.on('error',()=>{});
      await sourceBackup.dump(snapshot,dumpOutput);
      await sourceBackup.releaseSnapshot();
      report.dumpBytes=(await stat(dumpPath)).size;assert.ok(report.dumpBytes>0);
      dumpHeaderFile=await open(dumpPath,'r');
      const prefix=Buffer.alloc(5);await dumpHeaderFile.read(prefix,0,5,0);assert.equal(prefix.toString('ascii'),'PGDMP');
      await dumpHeaderFile.close();dumpHeaderFile=undefined;
      report.verified.realCustomPgDump=true;

      report.stage='real-isolated-pg-restore';
      dumpInputFile=await open(dumpPath,'r');dumpInput=dumpInputFile.createReadStream();
      dumpInput.on('error',()=>{});
      await targetBackup.restore(dumpInput);
      const after=await targetBackup.inventory();
      assert.deepEqual(after,before);
      report.inventory=after;
      report.verified.fullMetadataInventoryMatches=true;
      report.verified.fourNewTablesNonemptyAndPreserved=true;
      report.verified.sevenPrivateTablesNonemptyAndPreserved=true;
      report.verified.tenPrivateTablesNonemptyAndPreserved=true;
      report.verified.sixteenPrivateTablesNonemptyAndPreserved=true;
      report.verified.seventeenPrivateTablesNonemptyAndPreserved=true;
      report.verified.eighteenPrivateTablesNonemptyAndPreserved=true;
      const target=targetBackup.client;
      // Metadata quarantine must preserve the new private protocol and its live
      // header index even though no role may execute it in the restored database.
      const feedSignatures=['public.rag_read_corpus_prepared_feed(uuid,text,text,uuid,bigint,integer,integer,jsonb)',
        'public.rag_assert_corpus_feed_headers(public.corpus_build_requests)',
        'public.rag_corpus_provider_dispatch(uuid,text,text,uuid,bigint,integer,text,uuid,text,jsonb)',
        'public.rag_read_corpus_provider_dispatch(uuid,text,text,bigint,integer,text,integer,integer)',
        'public.rag_corpus_dispatch_operation_receipt(public.corpus_provider_operations)',
        'public.rag_corpus_dispatch_step_receipt(public.corpus_provider_steps)',
        'public.rag_corpus_dispatch_source_batch(uuid,integer,integer,jsonb,jsonb)',
        'public.rag_corpus_dispatch_owner_held(uuid)',
        'public.rag_keep_corpus_provider_operation()',
        'public.rag_keep_corpus_provider_step()',
        'public.rag_keep_corpus_provider_observation()',
        'public.rag_corpus_dispatch_pin(public.corpus_provider_operations,text)',
        'public.rag_publication_writer_fingerprint_before_corpus_dispatch(uuid)',
        'public.rag_publication_writer_fingerprint(uuid)',
        ...CORPUS_TRUSTED_SEAL_FUNCTIONS.map(signature=>'public.'+signature),
        ...CORPUS_TRUSTED_SEAL_PRIVATE_HELPERS.map(signature=>'public.'+signature),
        ...[...CORPUS_ROOT_PUBLISHER_FUNCTIONS,...CORPUS_SHARED_READER_FUNCTIONS,...CORPUS_ROOT_PRIVATE_HELPERS].map(signature=>'public.'+signature),
        ...[...CORPUS_CANDIDATE_READER_FUNCTIONS,...CORPUS_CANDIDATE_PRIVATE_HELPERS].map(signature=>'public.'+signature),
        ...CORPUS_CANDIDATE_FILTER_FUNCTIONS.map(signature=>'public.'+signature),
        ...CORPUS_QUERY_RESOURCE_FUNCTIONS.map(signature=>'public.'+signature),
        ...[...CORPUS_BACKUP_FUNCTIONS,...CORPUS_BACKUP_PRIVATE_HELPERS].map(signature=>'public.'+signature),
        ...CORPUS_ROOT_PRIVATE_HELPERS.filter(s=>s.includes('_before_corpus_root_guard')).map(s=>'public.'+s.replace('_before_corpus_root_guard',''))];
      const feedDefinitionSql=`select signature,p.prosecdef,p.provolatile,p.proconfig,pg_get_functiondef(p.oid) definition
        from unnest($1::text[]) signature join pg_proc p on p.oid=to_regprocedure(signature) order by signature collate "C"`;
      const sourceFeed=(await sourceBackup.client.query(feedDefinitionSql,[feedSignatures])).rows;
      const restoredFeed=(await target.query(feedDefinitionSql,[feedSignatures])).rows;
      assert.equal(sourceFeed.length,78);assert.deepEqual(restoredFeed,sourceFeed);
      report.protectedFunctionCount=sourceFeed.length;
      const backupReconcileSql="select pg_get_functiondef(to_regprocedure('public.rag_reconcile_publication_resource_pin(uuid,text)')) definition";
      const sourceReconcile=(await sourceBackup.client.query(backupReconcileSql)).rows;
      assert.ok(sourceReconcile[0]?.definition);assert.deepEqual((await target.query(backupReconcileSql)).rows,sourceReconcile);
      report.verified.publicBackupReconcileWrapperDefinitionPreserved=true;
      const feedIndexSql="select pg_get_indexdef(to_regclass('public.document_publication_heads_live_corpus_feed')) definition";
      const sourceFeedIndex=(await sourceBackup.client.query(feedIndexSql)).rows;
      assert.ok(sourceFeedIndex[0]?.definition);assert.deepEqual((await target.query(feedIndexSql)).rows,sourceFeedIndex);
      report.verified.feedProtocolFunctionsAndIndexPreserved=true;
      const dispatchIndexSql=`select c.relname,pg_get_indexdef(i.indexrelid) definition from pg_index i
        join pg_class c on c.oid=i.indexrelid join pg_class t on t.oid=i.indrelid
        where t.relnamespace='public'::regnamespace and t.relname=any($1::text[]) order by c.relname collate "C"`;
      const dispatchTables=['corpus_provider_operations','corpus_provider_steps','corpus_provider_observations',
        'publication_resources','corpus_build_members','document_publication_provider_seals',
        'corpus_trusted_seal_attempts','corpus_provider_trusted_seals','corpus_trusted_seal_events',...CORPUS_ROOT_PRIVATE_TABLES,...CORPUS_CANDIDATE_PRIVATE_TABLES,...CORPUS_BACKUP_PRIVATE_TABLES,
        'publication_resource_roots','publication_resource_root_members','publication_resource_pins','publication_resource_pin_members'];
      const dispatchIndexes=(await sourceBackup.client.query(dispatchIndexSql,[dispatchTables])).rows;
      assert.ok(dispatchIndexes.length>=3);assert.deepEqual((await target.query(dispatchIndexSql,[dispatchTables])).rows,dispatchIndexes);
      assert.deepEqual((await target.query(readDispatchSql,dispatchKey)).rows[0].result,dispatchBefore);
      report.verified.dispatchFunctionsIndexesHistoryAndPinPreserved=true;
      assert.deepEqual((await target.query(readTrustedSql,readTrustedKey)).rows[0].result,trustedBefore);
      report.verified.trustedSealFunctionsIndexesHistoryAndEpochPreserved=true;
      const readRoot='select public.rag_read_corpus_publication($1,$2,$3) result';
      for(const operation of [firstRoot.operation,secondRoot.operation,pendingRoot,thirdRoot.operation])assert.deepEqual((await target.query(readRoot,[operation.operationId,scope.tenantId,scope.corpusId])).rows[0].result,operation);
      const pinRead='select public.rag_read_corpus_reader_pin($1,$2,$3,$4,false) result';
      for(const [pin,beforePin] of [[activeRootPin,rootPinBefore],[unknownRootPin,unknownPinBefore]])assert.deepEqual((await target.query(pinRead,[pin.pinId,pin.secret,scope.tenantId,scope.corpusId])).rows[0].result,beforePin);
      report.verified.rootCasCurrentRetainedReuseAndPinsPreserved=true;
      const candidatePinRead='select public.rag_read_corpus_candidate_reader_pin($1,$2,$3,$4,false) result';
      for(const [pin,beforePin] of [[activeCandidatePin,activeCandidateBefore],[unknownCandidatePin,unknownCandidateBefore]])
        assert.deepEqual((await target.query(candidatePinRead,[pin.pinId,pin.secret,scope.tenantId,scope.corpusId])).rows[0].result,beforePin);
      assert.deepEqual((await target.query(candidateMetadataSql)).rows,candidateMetadataBefore);
      report.verified.candidateTombstonePinHistoryPreserved=true;
      let modelCalls=0;
      const historicalStore=new PostgresCorpusBuildStore(target,{
        resolveKnowledge:async()=>{modelCalls++;throw new Error('Historical reads must not resolve models.');},
        assertModelPolicy:()=>{modelCalls++;throw new Error('Historical reads must not inspect models.');},
      });
      assert.deepEqual(await historicalStore.readShardIntents(input),plan);assert.equal(modelCalls,0);
      const historicalLease=(await target.query(`select state,members_sealed,fence::text,
        lease_token=$4::uuid as token_preserved,lease_expires_at is not null as expiry_preserved
        from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=($1,$2,$3)`,
        [scope.tenantId,scope.corpusId,input.requestId,input.token])).rows[0];
      assert.deepEqual(historicalLease,{state:'building',members_sealed:true,fence:input.fence,token_preserved:true,expiry_preserved:true});
      assert.equal(JSON.stringify(await historicalStore.readShardIntents(input)).includes(input.token),false);
      for(const shard of plan.shards){
        for(const provider of ['milvus','elasticsearch'])if(shard[provider]){
          assert.equal(shard[provider].backendId,null);assert.equal(shard[provider].resourceId,null);
        }
      }
      report.verified.historicalLeaseAndPlanPreservedWithoutReauthorization=true;
      report.verified.readRequiresNoModelOrTokenDisclosure=true;
      report.verified.noActualBackendOrResourceBinding=true;

      report.stage='post-data-guards-restored';
      await assert.rejects(target.query("update public.corpus_build_members set member_json=member_json where request_id=$1",[input.requestId]),error=>error.code==='23514');
      await assert.rejects(target.query("update public.corpus_shard_attempts set plan_digest=$2 where request_id=$1",[input.requestId,'sha256:'+'0'.repeat(64)]),error=>error.code==='23514');
      await assert.rejects(target.query('delete from public.corpus_shard_intents where request_id=$1 and shard_id=0',[input.requestId]),error=>error.code==='23514');
      await assert.rejects(target.query("update public.corpus_provider_operations set backend_identity='tampered' where request_id=$1",[input.requestId]),error=>error.code==='23514');
      await assert.rejects(target.query("update public.corpus_provider_steps set command_digest=$1",['sha256:'+'f'.repeat(64)]),error=>error.code==='23514');
      await assert.rejects(target.query('delete from public.corpus_provider_observations'),error=>error.code==='23514');
      await assert.rejects(target.query('update public.corpus_trusted_seal_attempts set manifest_digest=$1',['sha256:'+'f'.repeat(64)]),error=>error.code==='23514');
      await assert.rejects(target.query("update public.corpus_provider_trusted_seals set verification_profile='tampered'"),error=>error.code==='23514');
      await assert.rejects(target.query('delete from public.corpus_trusted_seal_events'),error=>error.code==='23514');
      await assert.rejects(target.query('update public.corpus_publication_roots set root_digest=$1',['sha256:'+'f'.repeat(64)]),error=>error.code==='P0001');
      await assert.rejects(target.query('update public.corpus_publication_operations set intent_digest=$1',['sha256:'+'f'.repeat(64)]),error=>error.code==='P0001');
      await assert.rejects(target.query('delete from public.corpus_publication_root_shards'),error=>error.code==='P0001');
      await assert.rejects(target.query("update public.corpus_publication_reader_pins set secret_hash=decode(repeat('00',32),'hex')"),error=>error.code==='P0001');
      await assert.rejects(target.query('update public.corpus_candidate_reader_pins set view_digest=$1',['sha256:'+'f'.repeat(64)]),error=>error.code==='P0001');
      await assert.rejects(target.query("update public.corpus_backup_pins set secret_hash=decode(repeat('00',32),'hex')"),error=>error.code==='23514'&&/immutable/.test(error.message));
      for(let index=0;index<backupIdentities.length;index++){
        const identity=backupIdentities[index];
        const restored=(await target.query('select public.rag_read_corpus_backup_pin($1,$2,$3,$4,false) receipt',
          [identity.pinId,identity.secret,scope.tenantId,scope.corpusId])).rows[0].receipt;
        assert.deepEqual(restored,backupBefore[index]);
      }
      report.verified.managedBackupPinFrozenInventorySecretAndStatesPreserved=true;
      report.verified.managedBackupPinImmutableGuardRestored=true;
      await assert.rejects(target.query('select public.rag_reconcile_publication_resource_pin($1,$2)',
        [backupIdentities[1].pinId,'sha256:'+'d'.repeat(64)]),error=>error.code==='42501');
      await assert.rejects(target.query('select public.rag_finish_publication_backup_pin($1,true)',
        [backupIdentities[1].pinId]),error=>error.code==='42501');
      report.verified.restoredLegacyFinishAndReconcileCannotReleaseManagedBackup=true;
      report.verified.immutableTriggersRestored=true;
      report.verified.candidatePinImmutableGuardRestored=true;

      report.stage='owner-only-quarantine';
      const quarantinedRoles=[appRole,operatorRole,trustedSeed.trusted.coordinatorRole,rootFixture.publisherRole,rootFixture.sharedReaderRole,candidateFixture.candidateRole,filteredRole,queryRole,backupRole];
      for(const role of quarantinedRoles){
        const privileges=(await target.query(`select
          not has_database_privilege($1,current_database(),'CONNECT') as no_connect,
          not has_schema_privilege($1,'public','USAGE') as no_schema_usage,
          not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
            where n.nspname='public' and c.relname=any($2::text[]) and
              (has_table_privilege($1,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                or has_any_column_privilege($1,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))) as no_private_table_access,
          not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
            where n.nspname='public' and has_function_privilege($1,p.oid,'EXECUTE')) as no_function_execution`,
          [role,privateTables])).rows[0];
        assert.deepEqual(privileges,{no_connect:true,no_schema_usage:true,no_private_table_access:true,no_function_execution:true});
      }
      const publicPrivileges=(await target.query(`select not exists(select 1 from pg_proc p
        join pg_namespace n on n.oid=p.pronamespace
        cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        where n.nspname='public' and a.grantee=0 and a.privilege_type='EXECUTE') as no_execute`)).rows[0];
      assert.equal(publicPrivileges.no_execute,true);
      await assert.rejects(target.query('update public.corpus_shard_attempts set provider_dispatch_allowed=true where request_id=$1',[input.requestId]),error=>error.code==='23514');
      // INSERT bypasses the UPDATE-only immutable trigger and proves the hard CHECK was restored.
      await assert.rejects(target.query(`insert into public.corpus_shard_attempts(
        tenant_id,corpus_id,request_id,build_fence,attempt_id,config_head_version,config_revision,config_digest,
        index_fingerprint,member_digest,source_fingerprint,layout_digest,snapshot_digest,document_count,chunk_count,
        plan_digest,provider_dispatch_allowed)
        select tenant_id,corpus_id,request_id,99,gen_random_uuid(),config_head_version,config_revision,config_digest,
          index_fingerprint,member_digest,source_fingerprint,layout_digest,snapshot_digest,document_count,chunk_count,
          plan_digest,true from public.corpus_shard_attempts
        where(tenant_id,corpus_id,request_id)=($1,$2,$3)`,[scope.tenantId,scope.corpusId,input.requestId]),
        error=>error.code==='23514'&&error.constraint==='corpus_shard_attempts_provider_dispatch_allowed_check');
      assert.deepEqual(await targetBackup.inventory(),before);
      report.verified.appAndOperatorGrantsNotRestored=true;
      report.verified.trustedCoordinatorGrantsNotRestored=true;
      report.verified.rootPublisherSharedReaderGrantsNotRestored=true;
      report.verified.candidateRoleGrantsNotRestored=true;
      report.verified.filteredReaderGrantsNotRestored=true;
      report.verified.queryReaderGrantsNotRestored=true;
      report.verified.managedBackupRoleGrantsNotRestored=true;
      report.quarantinedRoleCount=quarantinedRoles.length;
      report.verified.publicFunctionExecutionRevoked=true;
      report.verified.dispatchRemainsForbidden=true;
      report.verified.hardDispatchCheckRestored=true;
      report.quarantined=true;report.status='passed';
    }catch(error){primaryError=error;report.status='failed';report.error={name:error.name,code:error.code};throw error;}
    finally{
      const cleanup=await cleanupRestoreFixture({containerId,containerName,envPath,dumpPath,reportPath,report,primaryError,
        close:async()=>{
          dumpOutput?.destroy();dumpInput?.destroy();
          const closed=await Promise.allSettled([dumpOutputFile?.close(),dumpInputFile?.close(),dumpHeaderFile?.close(),
            source?.end(),operator?.end(),sourceBackup?.close(),targetBackup?.close(),...sealClients.map(client=>client.end())]);
          const errors=closed.filter(result=>result.status==='rejected').map(result=>result.reason);
          if(errors.length)throw new AggregateError(errors,'Fixture connections failed to close.');
        }});
      process.stdout.write(JSON.stringify({shardMetadataRestore:report.status,reportPath,...cleanup})+'\n');
    }
  });
