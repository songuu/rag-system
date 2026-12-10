import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID,randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {registerHooks} from 'node:module';
import pg from 'pg';
import {withCorpusProviderDispatchFixture} from './corpus-provider-dispatch-fixture.mjs';
import {createS3Fixture} from '../plan-s3-sync.mjs';
import {createWebDavFixture} from '../plan-webdav-sync.mjs';
import {createConfluenceFixture} from '../plan-confluence-sync.mjs';
import {loadMigrations,runMigrationSession} from '../migrate-postgres.mjs';
import {stageConnectorPublication} from './connector-withdrawal-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(error){if(error.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw error;}}});
const {createPostgresConnectorBindingPreflight}=await import('../../src/lib/documents/connector-ingestion-binding.ts');
const {PostgresIngestionJobStore}=await import('../../src/lib/documents/postgres-ingestion-job-store.ts');
const {PostgresKnowledgeConfigStore}=await import('../../src/lib/knowledge/postgres-config-store.ts');
const {resolveKnowledgeConfig}=await import('../../src/lib/knowledge/config-resolver.ts');
const {assertExecutableKnowledgeConfig,knowledgeIndexCompatible}=await import('../../src/lib/knowledge/config-schema.ts');
const {observeS3Prefix}=await import('../../src/lib/documents/s3-connector.ts');
const {PostgresQueryError}=await import('../../src/lib/postgres/client.ts');
const {PostgresConnectorBindingStore}=await import('../../src/lib/documents/postgres-connector-binding-store.ts');
const {resolvePublicationPreparationSettings}=await import('../../src/lib/documents/preparation-settings.ts');

test('real restricted PostgreSQL records bindings with replay, conflicts, current authorization and commit reconciliation',{
  skip:process.env.RAG_CONNECTOR_BINDING_ALLOW_LOCAL_DRILL!=='1'&&'Requires explicit opt-in for a temporary no-volume PostgreSQL container.',timeout:120000,
},async()=>{
 const keys=['RAG_ACCESS_MODE','RAG_ALLOWED_LLM_MODELS','RAG_ALLOWED_EMBEDDING_MODELS','OLLAMA_EMBEDDING_MODEL','EMBEDDING_PROVIDER','RAG_UNIFIED_PUBLICATION_MODE','RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS','RAG_DOCUMENT_PARSER','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'];
 const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
 try{
  Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});
  await withCorpusProviderDispatchFixture(async ctx=>{
   const {db,scope,appRole}=ctx;assert.match(appRole,/^dispatch_app_[a-f0-9]+$/);
   Object.assign(process.env,{RAG_ACCESS_MODE:'oidc',RAG_ALLOWED_LLM_MODELS:ctx.fixture.knowledge.config.answer.model,
    EMBEDDING_PROVIDER:'ollama',OLLAMA_EMBEDDING_MODEL:'nomic-embed-text',RAG_ALLOWED_EMBEDDING_MODELS:'nomic-embed-text'});
   // The production capability fence requires a real restricted LOGIN, not an
   // owner's SET ROLE session. This credential lives only in the temporary DB.
   const appPassword=randomBytes(32).toString('hex');await db.query(`alter role "${appRole}" login password '${appPassword}'`);
   const appOptions={...ctx.options,user:appRole,password:appPassword};
   const connection=new pg.Client(appOptions);ctx.addClient(connection);await connection.connect();
   assert.equal((await connection.query('select current_user as role')).rows[0].role,appRole);
   assert.equal((await connection.query('select session_user as role')).rows[0].role,appRole);
   assert.match((await connection.query('select current_database() as name')).rows[0].name,/^rag_dispatch_test_[a-f0-9]+$/);
   const transactionClient=connection=>({query:(sql,args)=>connection.query(sql,args),async withTransaction(_label,work){await connection.query('begin');try{const result=await work({query:(sql,args)=>connection.query(sql,args)});await connection.query('commit');return result;}catch(error){await connection.query('rollback');throw new PostgresQueryError('connector fixture transaction',error);}}});
   const client=transactionClient(connection);
   const actorId=randomUUID();await db.query('insert into rag_auth_principals(id,issuer,subject) values($1,$2,$3)',[actorId,'https://connector-fixture.invalid',actorId]);
   await db.query("insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'owner')",[actorId,scope.tenantId]);
   await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')",[actorId,scope.tenantId,scope.corpusId]);
   const knowledge=await resolveKnowledgeConfig(scope,{client}),store=new PostgresIngestionJobStore(client),preflight=createPostgresConnectorBindingPreflight(client);
   const f=createS3Fixture();f.config.source.scope={...scope};const observation=await observeS3Prefix(f.config,{fetch:f.fetcher});
   const bytes=Buffer.from('accepted connector original'.padEnd(42,'x')),requestId=randomUUID();
   const submission={scope,requestId,actorId,accessMode:'oidc',role:'owner',filename:'example.txt',contentType:'text/plain',knowledge,source:(async function*(){yield bytes;})()};
   const accepted=await store.accept(submission);assert.equal(accepted.replayed,false);
   const replay=await store.accept({...submission,source:(async function*(){yield bytes;})()});assert.equal(replay.replayed,true);assert.equal(replay.job.id,accepted.job.id);
   const input={observation,sourceKey:'kb/example.txt',requestId,sourceBytes:bytes},context={...scope,actorId,accessMode:'oidc',role:'owner',enforceIsolation:true,requestId:'connector-pg-fixture'};
   await assert.rejects(connection.query('select * from connector_document_bindings'),error=>error.code==='42501');
   for(const table of ['connector_document_binding_versions','connector_document_binding_heads'])await assert.rejects(connection.query('select * from '+table),error=>error.code==='42501');
   await db.query(`grant select,insert on public.connector_document_bindings,public.connector_document_binding_versions,public.connector_document_binding_heads to "${appRole}"`);
   await db.query(`grant update(request_id,binding_digest,revision) on public.connector_document_binding_heads to "${appRole}"`);
   const bindings=new PostgresConnectorBindingStore(client);
   const facts=async()=> (await db.query(`select (select count(*) from ingestion_jobs where tenant_id=$1 and corpus_id=$2)::int jobs,
    (select count(*) from ingestion_uploads where tenant_id=$1 and corpus_id=$2)::int uploads,
    (select count(*) from publication_requests where tenant_id=$1 and corpus_id=$2)::int publications,
    (select row_to_json(j) from ingestion_jobs j where id=$3::uuid) job`,[scope.tenantId,scope.corpusId,accepted.job.id])).rows[0];
   const before=await facts(),candidate=await preflight(input,context);assert.equal(candidate.documentId,accepted.job.documentId);assert.equal(candidate.mappingStatus,'candidate');assert.equal(candidate.persistenceVerified,false);assert.equal(candidate.transactionRecheckRequired,true);
   assert.deepEqual(await preflight(input,context),candidate);assert.deepEqual(await facts(),before);
   const first=await bindings.bind(input,context);assert.equal(first.replayed,false);assert.equal(first.mappingStatus,'recorded');assert.equal(first.queueDispatched,false);
   assert.equal(first.bindingRevision,'1');assert.equal(first.predecessor,null);
   // Upgrade a second database inside this disposable container from populated
   // 0049. No source migration or existing ledger checksum is rewritten.
   const upgradeName='rag_connector_upgrade_'+ctx.report.fixtureId;assert.match(upgradeName,/^rag_connector_upgrade_[a-f0-9]+$/);
   await db.query(`create database "${upgradeName}"`);const upgrade=new pg.Client({...ctx.options,database:upgradeName});ctx.addClient(upgrade);await upgrade.connect();
   const migrations=await loadMigrations();await runMigrationSession(upgrade,{migrations:migrations.filter(row=>row.version<='0049')});
   const jobRow=(await db.query('select row_to_json(j) row from ingestion_jobs j where id=$1::uuid',[accepted.job.id])).rows[0].row;
   const tenantRow=(await db.query('select row_to_json(t) row from tenants t where id=$1',[scope.tenantId])).rows[0].row;
   const corpusRow=(await db.query('select row_to_json(c) row from corpora c where tenant_id=$1 and id=$2',[scope.tenantId,scope.corpusId])).rows[0].row;
   const uploadRow=(await db.query('select row_to_json(u) row from ingestion_uploads u where upload_id=$1::uuid',[jobRow.upload_id])).rows[0].row;
   const chunkRows=(await db.query('select row_to_json(c) row from ingestion_upload_chunks c where upload_id=$1::uuid order by chunk_index',[jobRow.upload_id])).rows.map(row=>row.row);
   const bindingRow=(await db.query('select row_to_json(b) row from connector_document_bindings b where request_id=$1::uuid',[requestId])).rows[0].row;
   for(const [table,row] of [['tenants',tenantRow],['corpora',corpusRow],['ingestion_uploads',uploadRow],...chunkRows.map(row=>['ingestion_upload_chunks',row]),['ingestion_jobs',jobRow],['connector_document_bindings',bindingRow]])await upgrade.query(`insert into public.${table} select * from json_populate_record(null::public.${table},$1::json)`,[JSON.stringify(row)]);
   const ledgerBefore=(await upgrade.query('select version,checksum from rag_schema_migrations order by version')).rows;
   const upgraded=await runMigrationSession(upgrade,{migrations:migrations.filter(row=>row.version<='0050')});assert.deepEqual(upgraded.applied,['0050']);
   assert.deepEqual((await upgrade.query("select version,checksum from rag_schema_migrations where version<='0049' order by version")).rows,ledgerBefore);
   assert.deepEqual((await upgrade.query('select request_id::text,binding_digest,revision::text from connector_document_binding_heads')).rows,[{request_id:requestId,binding_digest:first.bindingDigest,revision:'1'}]);
   assert.equal((await upgrade.query('select binding_json from connector_document_binding_versions')).rows[0].binding_json,bindingRow.binding_json);
   assert.deepEqual((await runMigrationSession(upgrade,{migrations})).applied,migrations.filter(row=>row.version>'0050').map(row=>row.version));
   assert.equal((await runMigrationSession(upgrade,{migrations})).applied.length,0);
   const malformedId=randomUUID();await store.accept({...submission,requestId:malformedId,source:(async function*(){yield bytes;})()});
   for(const payload of [{},{schemaVersion:null,scope:null},{schemaVersion:'connector-document-binding/v1',scope:{tenantId:scope.tenantId},requestId:malformedId}]){
    const text=JSON.stringify(payload);
    await assert.rejects(connection.query(`insert into connector_document_bindings(tenant_id,corpus_id,logical_document_id,request_id,binding_digest,binding_json)
      values($1,$2,$3,$4::uuid,'sha256:'||encode(sha256(convert_to($5,'UTF8')),'hex'),$5)`,[scope.tenantId,scope.corpusId,'connector:'+'f'.repeat(64),malformedId,text]),error=>error.code==='23514');
   }
   assert.equal((await bindings.bind(input,context)).replayed,true);assert.deepEqual((await bindings.get(requestId,context)).binding,first.binding);
   await assert.rejects(connection.query('update connector_document_bindings set binding_digest=binding_digest'),error=>error.code==='42501');
   await assert.rejects(connection.query('update connector_document_binding_versions set binding_digest=binding_digest'),error=>error.code==='42501');
   await assert.rejects(connection.query('delete from connector_document_binding_heads'),error=>error.code==='42501');
   const secondId=randomUUID();await store.accept({...submission,requestId:secondId,source:(async function*(){yield bytes;})()});
   await assert.rejects(bindings.bind({...input,requestId:secondId},context),error=>error.code==='CONNECTOR_MAPPING_CONFLICT');
   const lostId=randomUUID(),other=structuredClone(observation);other.entries.find(row=>row.kind==='object').key='kb/other.txt';
   const {canonicalJson}=await import('../../src/lib/rag/eval/canonical-json.ts');const {createHash}=await import('node:crypto');
   const {digest:ignored,...base}=other;void ignored;other.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');
   await store.accept({...submission,requestId:lostId,source:(async function*(){yield bytes;})()});
   const lostInput={...input,observation:other,sourceKey:'kb/other.txt',requestId:lostId};
   const uncertain=new PostgresConnectorBindingStore({...client,async withTransaction(label,work){await client.withTransaction(label,work);throw Error('PRIVATE_ACK_LOST');}});
   await assert.rejects(uncertain.bind(lostInput,context),error=>error.code==='CONNECTOR_MAPPING_UNKNOWN'&&error.requestId===lostId&&!error.message.includes('PRIVATE'));
   assert.equal((await bindings.get(lostId,context)).binding.requestId,lostId);assert.equal((await bindings.bind(lostInput,context)).replayed,true);
   const concurrentConnection=new pg.Client(appOptions);ctx.addClient(concurrentConnection);await concurrentConnection.connect();
   const concurrentBindings=new PostgresConnectorBindingStore(transactionClient(concurrentConnection));
   const raceId=randomUUID(),raceObservation=structuredClone(other);raceObservation.entries.find(row=>row.kind==='object').key='kb/race.txt';
   const {digest:raceIgnored,...raceBase}=raceObservation;void raceIgnored;raceObservation.digest='sha256:'+createHash('sha256').update(canonicalJson(raceBase)).digest('hex');
   await store.accept({...submission,requestId:raceId,source:(async function*(){yield bytes;})()});
   const raceInput={...input,observation:raceObservation,sourceKey:'kb/race.txt',requestId:raceId};
   const parallel=await Promise.all([bindings.bind(raceInput,context),concurrentBindings.bind(raceInput,context)]);
   assert.deepEqual(parallel.map(row=>row.replayed).sort(),[false,true]);assert.deepEqual(parallel[0].binding,parallel[1].binding);
   assert.equal((await db.query('select count(*)::int n from connector_document_bindings where tenant_id=$1 and corpus_id=$2 and request_id=$3::uuid',[scope.tenantId,scope.corpusId,raceId])).rows[0].n,1);
   Object.assign(process.env,{RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true'});
   const upload={filename:'atomic.txt',contentType:'text/plain',expectedKnowledgeRevision:knowledge.revision??'legacy'};
   const intakeInput=key=>{const next=structuredClone(other);next.entries.find(row=>row.kind==='object').key=key;const {digest:unused,...base}=next;void unused;
    next.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');return {...input,observation:next,sourceKey:key,requestId:randomUUID()};};
   const totals=async()=> (await db.query(`select (select count(*) from ingestion_jobs)::int jobs,(select count(*) from ingestion_uploads)::int uploads,
    (select count(*) from ingestion_upload_chunks)::int chunks,(select count(*) from connector_document_bindings)::int bindings,
    (select count(*) from connector_document_binding_versions)::int versions,(select count(*) from connector_document_binding_heads)::int heads,(select count(*) from publication_requests)::int publications,
    (select count(*) from document_publication_withdrawals)::int withdrawals`)).rows[0];
   const beforePrivileged=await totals();
   await assert.rejects(new PostgresConnectorBindingStore(transactionClient(db)).acceptAndBind(intakeInput('kb/owner-rejected.txt'),context,upload),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE');assert.deepEqual(await totals(),beforePrivileged);
   const impersonated=new pg.Client(ctx.options);ctx.addClient(impersonated);await impersonated.connect();await impersonated.query(`set role "${appRole}"`);
   await assert.rejects(new PostgresConnectorBindingStore(transactionClient(impersonated)).acceptAndBind(intakeInput('kb/set-role-rejected.txt'),context,upload),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE');assert.deepEqual(await totals(),beforePrivileged);
   const atomicInput=intakeInput('kb/atomic.txt'),beforeAtomic=await totals(),atomic=await bindings.acceptAndBind(atomicInput,context,upload);
   assert.equal(atomic.handoffStatus,'accepted');assert.equal(atomic.ingestion.state,'queued');assert.equal(atomic.ingestion.replayed,false);
   assert.equal(atomic.binding.binding.requestId,atomicInput.requestId);assert.equal(atomic.publicationVerified,false);
   const afterAtomic=await totals();assert.deepEqual(afterAtomic,{...beforeAtomic,jobs:beforeAtomic.jobs+1,uploads:beforeAtomic.uploads+1,chunks:beforeAtomic.chunks+1,bindings:beforeAtomic.bindings+1,versions:beforeAtomic.versions+1,heads:beforeAtomic.heads+1});
   const atomicReplay=await bindings.acceptAndBind(atomicInput,context,upload);assert.equal(atomicReplay.ingestion.replayed,true);assert.equal(atomicReplay.binding.replayed,true);assert.deepEqual(await totals(),afterAtomic);
   const concurrentIntake=intakeInput('kb/concurrent-intake.txt'),concurrentBefore=await totals();
   const intakePair=await Promise.all([bindings.acceptAndBind(concurrentIntake,context,upload),concurrentBindings.acceptAndBind(concurrentIntake,context,upload)]);
   assert.deepEqual(intakePair.map(row=>row.ingestion.replayed).sort(),[false,true]);assert.deepEqual(intakePair.map(row=>row.binding.replayed).sort(),[false,true]);
   assert.deepEqual(await totals(),{...concurrentBefore,jobs:concurrentBefore.jobs+1,uploads:concurrentBefore.uploads+1,chunks:concurrentBefore.chunks+1,bindings:concurrentBefore.bindings+1,versions:concurrentBefore.versions+1,heads:concurrentBefore.heads+1});
   const beforeFailure=await totals(),conflictInput={...input,requestId:randomUUID()};
   await assert.rejects(bindings.acceptAndBind(conflictInput,context,upload),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');assert.deepEqual(await totals(),beforeFailure);assert.equal(await store.get(scope,conflictInput.requestId),null);
   const badBytes=intakeInput('kb/bad-length.txt');badBytes.sourceBytes=Buffer.from('short');
   await assert.rejects(bindings.acceptAndBind(badBytes,context,upload),e=>e.code==='CONNECTOR_BINDING_SOURCE_MISMATCH');assert.deepEqual(await totals(),beforeFailure);
   await assert.rejects(bindings.acceptAndBind(intakeInput('kb/stale.txt'),context,{...upload,expectedKnowledgeRevision:'999999'}),e=>e.code==='CONNECTOR_BINDING_CONFIG_CHANGED');assert.deepEqual(await totals(),beforeFailure);
   const changedBytes=Buffer.from(bytes);changedBytes[0]^=1;
   await assert.rejects(bindings.acceptAndBind({...atomicInput,sourceBytes:changedBytes},context,upload),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');assert.deepEqual(await totals(),beforeFailure);
   const intercept=afterInsert=>new PostgresConnectorBindingStore({...client,withTransaction:(label,work)=>client.withTransaction(label,tx=>work({query:async(sql,args)=>{
    const result=await tx.query(sql,args);if(sql.startsWith('insert into public.connector_document_bindings'))await afterInsert();return result;
   }}))});
   await assert.rejects(intercept(()=>{throw Error('PRIVATE_BIND_INSERT');}).acceptAndBind(intakeInput('kb/rollback.txt'),context,upload),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));assert.deepEqual(await totals(),beforeFailure);
   const lateAbort=new AbortController();await assert.rejects(intercept(()=>lateAbort.abort('PRIVATE_ABORT')).acceptAndBind(intakeInput('kb/abort.txt'),context,upload,{signal:lateAbort.signal}),e=>e.code==='CONNECTOR_BINDING_CANCELLED');assert.deepEqual(await totals(),beforeFailure);
   await assert.rejects(intercept(()=>{process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='false';}).acceptAndBind(intakeInput('kb/paused.txt'),context,upload),e=>e.code==='CONNECTOR_MAPPING_INTAKE_PAUSED');
   process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='true';assert.deepEqual(await totals(),beforeFailure);
   const uncertainIntake=intakeInput('kb/ack-lost-intake.txt');
   await assert.rejects(uncertain.acceptAndBind(uncertainIntake,context,upload),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN'&&e.requestId===uncertainIntake.requestId);
   assert.equal((await bindings.get(uncertainIntake.requestId,context)).binding.requestId,uncertainIntake.requestId);assert.equal((await bindings.acceptAndBind(uncertainIntake,context,upload)).ingestion.replayed,true);
   // Only this fixture's synthetic job is made eligible for the real T05 lease.
   await db.query("update ingestion_jobs set next_attempt_at=clock_timestamp()+interval '1 hour' where request_id<>$1::uuid",[atomicInput.requestId]);
   const claimed=await store.claim({leaseSeconds:60});assert.equal(claimed.job.requestId,atomicInput.requestId);
   const chunks=[];for await(const chunk of store.readSource(claimed.lease))chunks.push(chunk);assert.deepEqual(Buffer.concat(chunks),bytes);
   assert.equal((await bindings.acceptAndBind(atomicInput,context,upload)).ingestion.state,'running');
   const predecessor=receipt=>({requestId:receipt.binding.requestId,bindingDigest:receipt.bindingDigest,bindingRevision:receipt.bindingRevision});
   const nextInput=(base,n)=>{const next={...base,requestId:randomUUID(),sourceBytes:Buffer.from(bytes)};next.sourceBytes[0]^=n;return next;};
   const secondInput=nextInput(atomicInput,1),expectedFirst=predecessor(atomic.binding),beforeReplacement=await totals();
   const secondVersion=await bindings.acceptReplacement(secondInput,context,upload,expectedFirst);
   assert.equal(secondVersion.binding.bindingRevision,'2');assert.deepEqual(secondVersion.binding.predecessor,expectedFirst);
   assert.equal((await store.get(scope,atomicInput.requestId)).state,'cancelled');assert.equal(await store.heartbeat(claimed.lease,60),false);
   await assert.rejects(store.handoff(claimed.lease,async()=>assert.fail('stale worker must not hand off')),e=>e.code==='INGESTION_LEASE_LOST');
   assert.equal((await bindings.get(atomicInput.requestId,context)).bindingDigest,atomic.binding.bindingDigest);
   const afterReplacement=await totals();assert.deepEqual(afterReplacement,{...beforeReplacement,jobs:beforeReplacement.jobs+1,uploads:beforeReplacement.uploads+1,chunks:beforeReplacement.chunks+1,versions:beforeReplacement.versions+1});
   const replacedReplay=await bindings.acceptReplacement(secondInput,context,upload,expectedFirst);assert.equal(replacedReplay.binding.replayed,true);assert.equal(replacedReplay.ingestion.replayed,true);assert.deepEqual(await totals(),afterReplacement);
   for(const expected of [expectedFirst,{...predecessor(secondVersion.binding),bindingDigest:'sha256:'+'0'.repeat(64)}]){
    await assert.rejects(bindings.acceptReplacement(nextInput(atomicInput,2),context,upload,expected),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');assert.deepEqual(await totals(),afterReplacement);
   }
   await assert.rejects(bindings.acceptAndBind(nextInput(atomicInput,2),context,upload),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');assert.deepEqual(await totals(),afterReplacement);
   const contenders=[nextInput(atomicInput,3),nextInput(atomicInput,4)],expectedSecond=predecessor(secondVersion.binding);
   const competition=await Promise.allSettled([bindings.acceptReplacement(contenders[0],context,upload,expectedSecond),concurrentBindings.acceptReplacement(contenders[1],context,upload,expectedSecond)]);
   const winners=competition.filter(row=>row.status==='fulfilled'),losers=competition.filter(row=>row.status==='rejected');assert.equal(winners.length,1);assert.equal(losers.length,1);assert.equal(losers[0].reason.code,'CONNECTOR_MAPPING_CONFLICT');
   const thirdVersion=winners[0].value;assert.equal(thirdVersion.binding.bindingRevision,'3');assert.deepEqual(thirdVersion.binding.predecessor,expectedSecond);
   const losingInput=contenders.find(row=>row.requestId!==thirdVersion.ingestion.requestId);assert.equal(await store.get(scope,losingInput.requestId),null);
   assert.deepEqual(await totals(),{...afterReplacement,jobs:afterReplacement.jobs+1,uploads:afterReplacement.uploads+1,chunks:afterReplacement.chunks+1,versions:afterReplacement.versions+1});
   const fourthInput=nextInput(atomicInput,5),expectedThird=predecessor(thirdVersion.binding);
   await assert.rejects(uncertain.acceptReplacement(fourthInput,context,upload,expectedThird),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN'&&e.requestId===fourthInput.requestId);
   const fourthVersion=await bindings.get(fourthInput.requestId,context);assert.equal(fourthVersion.bindingRevision,'4');assert.equal((await bindings.acceptReplacement(fourthInput,context,upload,expectedThird)).binding.replayed,true);
   const expectedFourth=predecessor(fourthVersion),beforeReplacementFailure=await totals();
   const replacementIntercept=afterUpdate=>new PostgresConnectorBindingStore({...client,withTransaction:(label,work)=>client.withTransaction(label,tx=>work({query:async(sql,args)=>{
    const result=await tx.query(sql,args);if(sql.startsWith('update public.connector_document_binding_heads'))await afterUpdate();return result;
   }}))});
   const assertReplacementUnchanged=async()=>{assert.deepEqual(await totals(),beforeReplacementFailure);assert.equal((await store.get(scope,fourthInput.requestId)).state,'queued');assert.equal((await db.query('select request_id::text from connector_document_binding_heads where tenant_id=$1 and corpus_id=$2 and logical_document_id=$3',[scope.tenantId,scope.corpusId,fourthVersion.binding.logicalDocumentId])).rows[0].request_id,fourthInput.requestId);};
   await assert.rejects(replacementIntercept(()=>{throw Error('PRIVATE_HEAD_UPDATE');}).acceptReplacement(nextInput(atomicInput,6),context,upload,expectedFourth),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));await assertReplacementUnchanged();
   const replacementAbort=new AbortController();await assert.rejects(replacementIntercept(()=>replacementAbort.abort()).acceptReplacement(nextInput(atomicInput,6),context,upload,expectedFourth,{signal:replacementAbort.signal}),e=>e.code==='CONNECTOR_BINDING_CANCELLED');await assertReplacementUnchanged();
   await assert.rejects(replacementIntercept(()=>{process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='false';}).acceptReplacement(nextInput(atomicInput,6),context,upload,expectedFourth),e=>e.code==='CONNECTOR_MAPPING_INTAKE_PAUSED');process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='true';await assertReplacementUnchanged();
   const otherActor=randomUUID();await db.query('insert into rag_auth_principals(id,issuer,subject) values($1,$2,$3)',[otherActor,'https://connector-fixture.invalid',otherActor]);
   await db.query("insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'owner')",[otherActor,scope.tenantId]);await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')",[otherActor,scope.tenantId,scope.corpusId]);
   await assert.rejects(bindings.acceptReplacement(nextInput(atomicInput,6),{...context,actorId:otherActor},upload,expectedFourth),e=>e.code==='CONNECTOR_BINDING_FORBIDDEN');await assertReplacementUnchanged();
   // A synthetic prepared header verifies the boundary without preparing an
   // asset or invoking publication providers. Terminal states stay immutable.
   await db.query("update ingestion_jobs set status='prepared' where request_id=$1::uuid",[fourthInput.requestId]);
   await assert.rejects(bindings.acceptReplacement(nextInput(atomicInput,6),context,upload,expectedFourth),e=>e.code==='CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED');assert.deepEqual(await totals(),beforeReplacementFailure);
   const {PublicationRequestQueue}=await import('../../src/lib/documents/publication-request-queue.ts');
   const {PostgresPublicationLifecycleStore}=await import('../../src/lib/documents/publication-lifecycle.ts');
   const {readPublicationView,assertPublicationViewCurrent,readPublicationChunk}=await import('../../src/lib/documents/publication-view.ts');
   const viewScope={...scope,enforceIsolation:true,allowedTrustLevels:['external']};
   const published=await stageConnectorPublication(db,viewScope,fourthVersion.binding.documentId,fourthInput.sourceBytes,knowledge.config.embedding);
   const oldJob=await store.get(scope,fourthInput.requestId);await new PublicationRequestQueue(client).enqueue(oldJob.id,published.asset);
   const oldView=await readPublicationView(viewScope,client);assert.ok(oldView.documents.some(row=>row.documentId===oldJob.documentId));
   const publicationRevision=(await db.query('select revision::text from document_publication_heads where tenant_id=$1 and corpus_id=$2 and document_id=$3',[scope.tenantId,scope.corpusId,oldJob.documentId])).rows[0].revision;
   const withdrawInput=nextInput(atomicInput,7),withdrawal={requestId:randomUUID(),expectedRevision:publicationRevision},beforeWithdrawal=await totals();
   const unchangedPublished=async()=>{assert.deepEqual(await totals(),beforeWithdrawal);await assertPublicationViewCurrent(oldView,viewScope,client);assert.equal(await new PublicationRequestQueue(client).state(oldJob.id,{...scope,documentId:oldJob.documentId}),'queued');};
   await assert.rejects(bindings.acceptReplacementWithWithdrawal(withdrawInput,context,upload,expectedFourth,{...withdrawal,expectedRevision:'99999'}),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');await unchangedPublished();
   await assert.rejects(replacementIntercept(()=>{throw Error('PRIVATE_WITHDRAW_ROLLBACK');}).acceptReplacementWithWithdrawal(withdrawInput,context,upload,expectedFourth,withdrawal),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE');await unchangedPublished();
   const withdrawalAbort=new AbortController();await assert.rejects(replacementIntercept(()=>withdrawalAbort.abort()).acceptReplacementWithWithdrawal(withdrawInput,context,upload,expectedFourth,withdrawal,{signal:withdrawalAbort.signal}),e=>e.code==='CONNECTOR_BINDING_CANCELLED');await unchangedPublished();
   const withdrawn=await bindings.acceptReplacementWithWithdrawal(withdrawInput,context,upload,expectedFourth,withdrawal);
   assert.equal(withdrawn.binding.bindingRevision,'5');assert.deepEqual(withdrawn.binding.withdrawal,{...withdrawal,documentId:oldJob.documentId,withdrawalRevision:(BigInt(publicationRevision)+1n).toString(),action:'revoke',physicalDeletionAuthorized:false});
   assert.equal(await new PublicationRequestQueue(client).state(oldJob.id,{...scope,documentId:oldJob.documentId}),'cancelled');
   await assert.rejects(assertPublicationViewCurrent(oldView,viewScope,client));await assert.rejects(readPublicationChunk(oldView,oldJob.documentId,0,viewScope,client));
   assert.ok(!(await readPublicationView(viewScope,client)).documents.some(row=>row.documentId===oldJob.documentId));
   assert.deepEqual((await bindings.get(withdrawInput.requestId,context)).withdrawal,withdrawn.binding.withdrawal);
   const afterWithdrawal=await totals();assert.equal(afterWithdrawal.withdrawals,beforeWithdrawal.withdrawals+1);assert.equal((await bindings.acceptReplacementWithWithdrawal(withdrawInput,context,upload,expectedFourth,withdrawal)).binding.replayed,true);assert.deepEqual(await totals(),afterWithdrawal);
   await assert.rejects(bindings.acceptReplacementWithWithdrawal(withdrawInput,context,upload,expectedFourth,{...withdrawal,requestId:randomUUID()}),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');assert.deepEqual(await totals(),afterWithdrawal);
   const lifecycle=new PostgresPublicationLifecycleStore(client),withdrawalScope={...viewScope,documentId:oldJob.documentId};
   assert.equal((await lifecycle.readRequest({scope:withdrawalScope,requestId:withdrawal.requestId})).withdrawalRevision,withdrawn.binding.withdrawal.withdrawalRevision);
   assert.equal((await db.query('select count(*)::int n from document_publication_assets where tenant_id=$1 and corpus_id=$2 and document_id=$3',[scope.tenantId,scope.corpusId,oldJob.documentId])).rows[0].n,1);
   await assert.rejects(connection.query('select * from document_publication_withdrawals'),e=>e.code==='42501');
   await assert.rejects(connection.query('select rag_request_publication_withdrawal_before_runtime($1,$2,$3,$4,$5,$6,$7,$8)',[randomUUID(),scope.tenantId,scope.corpusId,oldJob.documentId,publicationRevision,actorId,'revoke',['external']]),e=>e.code==='42501');
   // Simulate an independently authorized restore with the SQL owner fixture;
   // the stale receipt must not stand in for a fresh visibility fence.
   const staleInput=intakeInput('kb/receipt-reuse.txt'),staleAccepted=await bindings.acceptAndBind(staleInput,context,upload);
   await db.query("update ingestion_jobs set status='prepared' where request_id=$1::uuid",[staleInput.requestId]);
   const stalePublished=await stageConnectorPublication(db,viewScope,staleAccepted.ingestion.documentId,bytes,knowledge.config.embedding);
   const staleCommand={requestId:randomUUID(),expectedRevision:stalePublished.headRevision},staleScope={...viewScope,documentId:staleAccepted.ingestion.documentId};
   const staleReceipt=await lifecycle.requestWithdrawal({scope:staleScope,...staleCommand,actorId,action:'revoke'});
   await db.query("update document_assets set metadata=metadata||'{\"retrieval_enabled\":true}'::jsonb where tenant_id=$1 and corpus_id=$2 and external_document_id=$3",[scope.tenantId,scope.corpusId,staleScope.documentId]);
   await stalePublished.control.restore({...staleScope,expectedRevision:staleReceipt.withdrawalRevision});
   const restored=await stageConnectorPublication(db,viewScope,staleScope.documentId,bytes,knowledge.config.embedding),restoredView=await readPublicationView(viewScope,client);
   assert.ok(restoredView.documents.some(row=>row.documentId===staleScope.documentId));const beforeStaleReplay=await totals();
   const restoredNext=nextInput(staleInput,8),staleExpected=predecessor(staleAccepted.binding);
   await assert.rejects(bindings.acceptReplacementWithWithdrawal(restoredNext,context,upload,staleExpected,staleCommand),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');assert.deepEqual(await totals(),beforeStaleReplay);await assertPublicationViewCurrent(restoredView,viewScope,client);
   const freshCommand={requestId:randomUUID(),expectedRevision:restored.headRevision};
   await assert.rejects(uncertain.acceptReplacementWithWithdrawal(restoredNext,context,upload,staleExpected,freshCommand),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN'&&e.requestId===restoredNext.requestId);
   assert.equal((await bindings.get(restoredNext.requestId,context)).withdrawal.requestId,freshCommand.requestId);
   const committedWithdrawalCount=(await totals()).withdrawals;assert.equal((await bindings.acceptReplacementWithWithdrawal(restoredNext,context,upload,staleExpected,freshCommand)).binding.replayed,true);assert.equal((await totals()).withdrawals,committedWithdrawalCount);
   await assert.rejects(assertPublicationViewCurrent(restoredView,viewScope,client));
   // Ordinary withdrawal and replacement share the existing exclusive config
   // fence. Verify serialization and CAS without weakening that protocol.
   const pendingInput=intakeInput('kb/pending-revoke.txt');pendingInput.sourceBytes=Buffer.from(bytes);pendingInput.sourceBytes[0]^=10;
   const pendingAccepted=await bindings.acceptAndBind(pendingInput,context,upload);
   await db.query("update ingestion_jobs set status='prepared' where request_id=$1::uuid",[pendingInput.requestId]);
   const pending=await stageConnectorPublication(db,viewScope,pendingAccepted.ingestion.documentId,pendingInput.sourceBytes,knowledge.config.embedding,{published:false});
   await new PublicationRequestQueue(client).enqueue(pendingAccepted.ingestion.jobId,pending.asset);
   const locked=Promise.withResolvers(),release=Promise.withResolvers();let paused=false;
   const gated=new PostgresConnectorBindingStore({...client,withTransaction:(label,work)=>client.withTransaction(label,tx=>work({query:async(sql,args)=>{
    const result=await tx.query(sql,args);if(!paused&&sql.startsWith('select id from public.ingestion_jobs')&&args[2]===pendingInput.requestId){paused=true;locked.resolve();await release.promise;}return result;
   }}))});
   const pendingNext=nextInput(pendingInput,9),pendingCommand={requestId:randomUUID(),expectedRevision:pending.headRevision};
   const peerPid=(await concurrentConnection.query('select pg_backend_pid() pid')).rows[0].pid;
   const replacementPid=(await connection.query('select pg_backend_pid() pid')).rows[0].pid;
   const replacementRace=gated.acceptReplacementWithWithdrawal(pendingNext,context,upload,predecessor(pendingAccepted.binding),pendingCommand).then(value=>({value}),error=>({error}));
   await Promise.race([locked.promise,replacementRace.then(row=>{throw row.error??Error('Replacement bypassed the expected job fence');})]);
   const ordinary=transactionClient(concurrentConnection).withTransaction('concurrent ordinary withdrawal',tx=>new PostgresPublicationLifecycleStore(tx).requestWithdrawal({scope:{...viewScope,documentId:pendingAccepted.ingestion.documentId},requestId:randomUUID(),expectedRevision:pending.headRevision,actorId,action:'revoke'})).then(value=>({value}),error=>({error}));
   let waiting=false;try{for(let i=0;i<80;i++){waiting=(await db.query("select $2=any(pg_blocking_pids($1)) and exists(select 1 from pg_locks where pid=$1 and locktype='advisory' and not granted) waiting",[peerPid,replacementPid])).rows[0]?.waiting===true;if(waiting)break;await delay(25);}assert.equal(waiting,true);}finally{release.resolve();}
   const won=await replacementRace,ordinaryResult=await ordinary;assert.equal(won.error,undefined);assert.equal(won.value.binding.withdrawal.requestId,pendingCommand.requestId);assert.equal(ordinaryResult.error?.code,'PUBLICATION_LIFECYCLE_CONFLICT');
   await assert.rejects(pending.control.renew(pending.attempt));assert.equal(await new PublicationRequestQueue(client).state(pendingAccepted.ingestion.jobId,{...scope,documentId:pendingAccepted.ingestion.documentId}),'cancelled');
   const {createPostgresS3Ingestion}=await import('../../src/lib/documents/s3-ingestion.ts');
   const {preparePublicationDocument}=await import('../../src/lib/documents/publication-preparation.ts');
   const {createRetrievalScope,stampDocumentScope}=await import('../../src/lib/security/retrieval-scope.ts');
   const {knowledgeConfigIdentity}=await import('../../src/lib/knowledge/config-resolver.ts');
   const bridge=createPostgresS3Ingestion(client),sourceBody=Buffer.from('S3 conditional source text'.padEnd(42,'x'));let sourceCalls=0;
   const bridgeInput=key=>{const selected=intakeInput(key);return {observation:selected.observation,sourceKey:key,requestId:selected.requestId,expectedKnowledgeRevision:upload.expectedKnowledgeRevision};};
   const conditionalFetch=async(_url,init)=>{sourceCalls++;assert.equal(init.headers['if-match'],'"fixture-v1"');assert.equal(init.headers['x-amz-expected-bucket-owner'],f.config.source.expectedBucketOwner);
    return new Response(sourceBody,{headers:{etag:'"fixture-v1"','content-type':'text/plain','content-length':'42'}});};
   const s3Input=bridgeInput('kb/conditional-intake.txt'),beforeBridge=await totals();
   const fromS3=await bridge(s3Input,context,f.config,{fetch:conditionalFetch});assert.equal(fromS3.status,'accepted');assert.equal(fromS3.ingestion.state,'queued');
   const s3Job=await store.get(scope,s3Input.requestId);assert.equal(s3Job.expectedChunkHash,fromS3.preparation.chunkHash);assert.equal(s3Job.sourceSha256,fromS3.sourceEvidence.sourceByteHash);
   assert.equal(fromS3.preparation.knowledgeSnapshotDigest,(await bindings.get(s3Input.requestId,context)).binding.knowledgeSnapshotDigest);
   const afterBridge=await totals();assert.deepEqual(afterBridge,{...beforeBridge,jobs:beforeBridge.jobs+1,uploads:beforeBridge.uploads+1,chunks:beforeBridge.chunks+1,bindings:beforeBridge.bindings+1,versions:beforeBridge.versions+1,heads:beforeBridge.heads+1});
   assert.equal((await bridge(s3Input,context,f.config,{fetch:conditionalFetch})).ingestion.replayed,true);assert.deepEqual(await totals(),afterBridge);
   const changedInput=bridgeInput('kb/changed-source.txt');await assert.rejects(bridge(changedInput,context,f.config,{fetch:async()=>{sourceCalls++;return new Response(null,{status:412});}}),e=>e.code==='S3_INGESTION_SOURCE_CHANGED');assert.deepEqual(await totals(),afterBridge);assert.equal(await store.get(scope,changedInput.requestId),null);
   const drift=intakeInput('kb/snapshot-drift.txt');await assert.rejects(bindings.acceptAndBind(drift,context,{...upload,expectedKnowledgeSnapshotDigest:'sha256:'+'0'.repeat(64)}),e=>e.code==='CONNECTOR_BINDING_CONFIG_CHANGED');assert.deepEqual(await totals(),afterBridge);
   const uncertainBridge=createPostgresS3Ingestion({...client,async withTransaction(label,work){const result=await client.withTransaction(label,work);if(label==='record connector document binding')throw Error('PRIVATE_S3_ACK_LOST');return result;}});
   const s3Unknown=bridgeInput('kb/conditional-ack.txt');await assert.rejects(uncertainBridge(s3Unknown,context,f.config,{fetch:conditionalFetch}),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN'&&e.requestId===s3Unknown.requestId);
   assert.equal((await bindings.get(s3Unknown.requestId,context)).binding.sourceSha256,fromS3.sourceEvidence.sourceByteHash);assert.equal((await bridge(s3Unknown,context,f.config,{fetch:conditionalFetch})).ingestion.replayed,true);
   const beforeS3Revocation=await totals();try{
    await assert.rejects(bridge(bridgeInput('kb/conditional-revoked.txt'),context,f.config,{fetch:async(...args)=>{await db.query('delete from rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3',[actorId,scope.tenantId,scope.corpusId]);return conditionalFetch(...args);}}),e=>e.code==='S3_INGESTION_FORBIDDEN');assert.deepEqual(await totals(),beforeS3Revocation);
   }finally{await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner') on conflict do nothing",[actorId,scope.tenantId,scope.corpusId]);}
   const beforeDeadline=await totals(),previousClock=Object.getOwnPropertyDescriptor(performance,'now');let monotonicNow=performance.now();const deadlineAt=monotonicNow+10000;
   Object.defineProperty(performance,'now',{configurable:true,value:()=>monotonicNow});
   try{await assert.rejects(intercept(()=>{monotonicNow=deadlineAt+1;}).acceptAndBind(intakeInput('kb/deadline.txt'),context,upload,{deadlineAt}),e=>e.code==='CONNECTOR_MAPPING_TIMEOUT');}
   finally{if(previousClock)Object.defineProperty(performance,'now',previousClock);else delete performance.now;}
   assert.deepEqual(await totals(),beforeDeadline);
   await db.query("update ingestion_jobs set next_attempt_at=clock_timestamp()+interval '1 hour' where status='queued' and request_id<>$1::uuid",[s3Input.requestId]);
   const s3Claim=await store.claim({leaseSeconds:60});assert.equal(s3Claim.job.requestId,s3Input.requestId);const s3Chunks=[];for await(const chunk of store.readSource(s3Claim.lease))s3Chunks.push(chunk);const s3Bytes=Buffer.concat(s3Chunks);assert.deepEqual(s3Bytes,sourceBody);
   const workerMetadata=stampDocumentScope({documentId:s3Job.documentId,document_id:s3Job.documentId,knowledgeConfig:knowledgeConfigIdentity(s3Job.knowledge)},createRetrievalScope({...scope,enforceIsolation:true}),'external');
   const rePrepared=await preparePublicationDocument(s3Bytes,s3Job.filename,workerMetadata,new AbortController().signal,s3Job.knowledge.config,s3Job.documentMetadata);assert.equal(rePrepared.chunkHash,s3Job.expectedChunkHash);
   const {createPostgresWebDavIngestion}=await import('../../src/lib/documents/webdav-ingestion.ts'),{observeWebDavCollection}=await import('../../src/lib/documents/webdav-connector.ts');
   const dav=createWebDavFixture();dav.config.source.scope={...scope};const davObservation=await observeWebDavCollection(dav.config,{fetch:dav.fetcher});
   const davInput=href=>{const observation=structuredClone(davObservation);observation.entries.find(row=>row.kind==='file').href=href;const {digest:unused,...base}=observation;void unused;
    observation.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');return {observation,sourceKey:href,requestId:randomUUID(),expectedKnowledgeRevision:upload.expectedKnowledgeRevision};};
   const receiveDav=createPostgresWebDavIngestion(client),davBytes=Buffer.from('WebDAV conditional source'.padEnd(42,'y'));let davCalls=0;
   const davFetch=async(url,init)=>{davCalls++;assert.equal(new URL(url).origin,dav.config.source.origin);assert.match(new URL(url).pathname,/^\/kb\/dav-/);
    const headers=new Headers(init.headers);assert.equal(headers.get('if-match'),'"fixture-v1"');assert.equal(headers.get('authorization'),'Basic '+Buffer.from(dav.config.username+':'+dav.config.password).toString('base64'));assert.equal(headers.has('range'),false);assert.equal(init.redirect,'error');
    return new Response(davBytes,{headers:{etag:'"fixture-v1"','content-type':'text/plain','content-length':'42'}});};
   const davRequest=davInput('/kb/dav-intake.txt'),beforeDav=await totals(),fromDav=await receiveDav(davRequest,context,dav.config,{fetch:davFetch});
   assert.equal(fromDav.schemaVersion,'webdav-ingestion/v1');const davJob=await store.get(scope,davRequest.requestId);assert.equal(davJob.expectedChunkHash,fromDav.preparation.chunkHash);assert.equal(davJob.sourceSha256,fromDav.sourceEvidence.sourceByteHash);
   assert.equal(fromDav.preparation.knowledgeSnapshotDigest,(await bindings.get(davRequest.requestId,context)).binding.knowledgeSnapshotDigest);
   const afterDav=await totals();assert.deepEqual(afterDav,{...beforeDav,jobs:beforeDav.jobs+1,uploads:beforeDav.uploads+1,chunks:beforeDav.chunks+1,bindings:beforeDav.bindings+1,versions:beforeDav.versions+1,heads:beforeDav.heads+1});
   assert.equal((await receiveDav(davRequest,context,dav.config,{fetch:davFetch})).ingestion.replayed,true);assert.deepEqual(await totals(),afterDav);
   await assert.rejects(receiveDav(davInput('/kb/dav-changed.txt'),context,dav.config,{fetch:async()=>{davCalls++;return new Response(null,{status:412});}}),e=>e.code==='WEBDAV_INGESTION_SOURCE_CHANGED');assert.deepEqual(await totals(),afterDav);
   const uncertainDav=createPostgresWebDavIngestion({...client,async withTransaction(label,work){const result=await client.withTransaction(label,work);if(label==='record connector document binding')throw Error('PRIVATE_DAV_ACK_LOST');return result;}});
   const davUnknown=davInput('/kb/dav-ack.txt');await assert.rejects(uncertainDav(davUnknown,context,dav.config,{fetch:davFetch}),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN'&&e.requestId===davUnknown.requestId);
   assert.equal((await bindings.get(davUnknown.requestId,context)).binding.sourceSha256,fromDav.sourceEvidence.sourceByteHash);assert.equal((await receiveDav(davUnknown,context,dav.config,{fetch:davFetch})).ingestion.replayed,true);
   const beforeDavRevocation=await totals();try{
    await assert.rejects(receiveDav(davInput('/kb/dav-revoked.txt'),context,dav.config,{fetch:async(...args)=>{await db.query('delete from rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3',[actorId,scope.tenantId,scope.corpusId]);return davFetch(...args);}}),e=>e.code==='WEBDAV_INGESTION_FORBIDDEN');assert.deepEqual(await totals(),beforeDavRevocation);
   }finally{await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner') on conflict do nothing",[actorId,scope.tenantId,scope.corpusId]);}
   await db.query("update ingestion_jobs set next_attempt_at=clock_timestamp()+interval '1 hour' where status='queued' and request_id<>$1::uuid",[davRequest.requestId]);
   const davClaim=await store.claim({leaseSeconds:60});assert.equal(davClaim.job.requestId,davRequest.requestId);const davParts=[];for await(const chunk of store.readSource(davClaim.lease))davParts.push(chunk);assert.deepEqual(Buffer.concat(davParts),davBytes);
   const davMetadata=stampDocumentScope({documentId:davJob.documentId,document_id:davJob.documentId,knowledgeConfig:knowledgeConfigIdentity(davJob.knowledge)},createRetrievalScope({...scope,enforceIsolation:true}),'external');
   const davPrepared=await preparePublicationDocument(Buffer.concat(davParts),davJob.filename,davMetadata,new AbortController().signal,davJob.knowledge.config,davJob.documentMetadata);assert.equal(davPrepared.chunkHash,davJob.expectedChunkHash);
   const davReport=JSON.stringify(fromDav);for(const secret of [dav.config.username,dav.config.password,Buffer.from(dav.config.username+':'+dav.config.password).toString('base64')])assert.equal(davReport.includes(secret),false);
   const {createPostgresConfluenceIngestion}=await import('../../src/lib/documents/confluence-ingestion.ts'),{observeConfluenceSpace}=await import('../../src/lib/documents/confluence-connector.ts');
   const {projectConfluencePage}=await import('../../src/lib/documents/confluence-content.ts');
   const confluence=createConfluenceFixture();confluence.config.source.scope={...scope};
   const confluenceObservation=await observeConfluenceSpace(confluence.config,{fetch:confluence.fetcher});
   const confluenceInput=pageId=>({observation:confluenceObservation,sourceKey:pageId,requestId:randomUUID(),expectedKnowledgeRevision:upload.expectedKnowledgeRevision});
   const receiveConfluence=createPostgresConfluenceIngestion(client);let confluenceCalls=0;
   const confluenceFetch=async(url,init)=>{confluenceCalls++;const target=new URL(url);assert.equal(target.origin,confluence.config.source.origin);assert.match(target.pathname,/^\/wiki\/api\/v2\/pages\/[12]$/);
    assert.deepEqual([...target.searchParams],[['body-format','atlas_doc_format'],['status','current']]);assert.equal(init.redirect,'error');const headers=new Headers(init.headers);
    assert.equal(headers.get('authorization'),'Basic '+Buffer.from(confluence.config.email+':'+confluence.config.apiToken).toString('base64'));assert.equal(headers.has('if-match'),false);
    return Response.json(confluence.pages.find(page=>target.pathname.endsWith('/'+page.id)));};
   const confluenceRequest=confluenceInput('1'),projection=projectConfluencePage(confluenceObservation,confluence.pages[0]),beforeConfluence=await totals();
   const fromConfluence=await receiveConfluence(confluenceRequest,context,confluence.config,{fetch:confluenceFetch}),confluenceJob=await store.get(scope,confluenceRequest.requestId);
   assert.equal(confluenceJob.expectedChunkHash,fromConfluence.preparation.chunkHash);assert.equal(confluenceJob.sourceSha256,projection.textDigest);assert.equal(confluenceJob.filename,projection.filename);
   assert.equal((await bindings.get(confluenceRequest.requestId,context)).binding.sourceSha256,projection.textDigest);
   assert.equal(fromConfluence.sourceEvidence.originalBodyDigest,projection.originalBodyDigest);assert.equal(fromConfluence.sourceEvidence.originalBodyRetained,false);assert.equal(fromConfluence.sourceEvidence.uploadedSource,'generated-adf-projection');assert.equal('etagMatched' in fromConfluence.sourceEvidence,false);
   const afterConfluence=await totals();assert.deepEqual(afterConfluence,{...beforeConfluence,jobs:beforeConfluence.jobs+1,uploads:beforeConfluence.uploads+1,chunks:beforeConfluence.chunks+1,bindings:beforeConfluence.bindings+1,versions:beforeConfluence.versions+1,heads:beforeConfluence.heads+1});
   assert.equal((await receiveConfluence(confluenceRequest,context,confluence.config,{fetch:confluenceFetch})).ingestion.replayed,true);assert.deepEqual(await totals(),afterConfluence);
   for(const change of [page=>page.version.number++,page=>page.body.atlas_doc_format.value=page.body.atlas_doc_format.value.replace('validation','CHANGED')]){
    const stale=structuredClone(confluence.pages[0]);change(stale);await assert.rejects(receiveConfluence(confluenceInput('1'),context,confluence.config,{fetch:async()=>{confluenceCalls++;return Response.json(stale);}}),e=>e.code==='CONFLUENCE_INGESTION_SOURCE_CHANGED');assert.deepEqual(await totals(),afterConfluence);
   }
   const unsupported=structuredClone(confluence.pages[0]);unsupported.body.atlas_doc_format.value=JSON.stringify({type:'doc',version:1,content:[{type:'extension',attrs:{url:'https://private.invalid'}}]});
   const unsupportedObservation=await observeConfluenceSpace(confluence.config,{fetch:async()=>Response.json({results:[unsupported]})});
   await assert.rejects(receiveConfluence({...confluenceInput('1'),observation:unsupportedObservation},context,confluence.config,{fetch:async()=>{confluenceCalls++;return Response.json(unsupported);}}),e=>e.code==='CONFLUENCE_INGESTION_UNAVAILABLE');assert.deepEqual(await totals(),afterConfluence);
   const uncertainConfluence=createPostgresConfluenceIngestion({...client,async withTransaction(label,work){const result=await client.withTransaction(label,work);if(label==='record connector document binding')throw Error('PRIVATE_CONFLUENCE_ACK_LOST');return result;}});
   const confluenceUnknown=confluenceInput('2');await assert.rejects(uncertainConfluence(confluenceUnknown,context,confluence.config,{fetch:confluenceFetch}),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN'&&e.requestId===confluenceUnknown.requestId);
   assert.equal((await bindings.get(confluenceUnknown.requestId,context)).binding.sourceSha256,projectConfluencePage(confluenceObservation,confluence.pages[1]).textDigest);assert.equal((await receiveConfluence(confluenceUnknown,context,confluence.config,{fetch:confluenceFetch})).ingestion.replayed,true);
   const beforeConfluenceRevocation=await totals();try{
    await assert.rejects(receiveConfluence(confluenceInput('1'),context,confluence.config,{fetch:async(...args)=>{await db.query('delete from rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3',[actorId,scope.tenantId,scope.corpusId]);return confluenceFetch(...args);}}),e=>e.code==='CONFLUENCE_INGESTION_FORBIDDEN');assert.deepEqual(await totals(),beforeConfluenceRevocation);
   }finally{await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner') on conflict do nothing",[actorId,scope.tenantId,scope.corpusId]);}
   await db.query("update ingestion_jobs set next_attempt_at=clock_timestamp()+interval '1 hour' where status='queued' and request_id<>$1::uuid",[confluenceRequest.requestId]);
   const confluenceClaim=await store.claim({leaseSeconds:60});assert.equal(confluenceClaim.job.requestId,confluenceRequest.requestId);const confluenceParts=[];for await(const chunk of store.readSource(confluenceClaim.lease))confluenceParts.push(chunk);const projectionBytes=Buffer.concat(confluenceParts);assert.equal(projectionBytes.toString(),projection.text);
   const confluenceMetadata=stampDocumentScope({documentId:confluenceJob.documentId,document_id:confluenceJob.documentId,knowledgeConfig:knowledgeConfigIdentity(confluenceJob.knowledge)},createRetrievalScope({...scope,enforceIsolation:true}),'external');
   const confluencePrepared=await preparePublicationDocument(projectionBytes,confluenceJob.filename,confluenceMetadata,new AbortController().signal,confluenceJob.knowledge.config,confluenceJob.documentMetadata);assert.equal(confluencePrepared.chunkHash,confluenceJob.expectedChunkHash);
   const confluenceReport=JSON.stringify(fromConfluence);for(const secret of [confluence.config.email,confluence.config.apiToken,Buffer.from(confluence.config.email+':'+confluence.config.apiToken).toString('base64'),projection.text,confluence.pages[0].body.atlas_doc_format.value])assert.equal(confluenceReport.includes(secret),false);
   const {createPostgresS3Replacement,createPostgresS3WithdrawalReplacement}=await import('../../src/lib/documents/s3-ingestion.ts'),{createPostgresWebDavReplacement,createPostgresWebDavWithdrawalReplacement}=await import('../../src/lib/documents/webdav-ingestion.ts'),{createPostgresConfluenceReplacement,createPostgresConfluenceWithdrawalReplacement}=await import('../../src/lib/documents/confluence-ingestion.ts');
   const changedObservation=(original,change)=>{const next=structuredClone(original);change(next);const {digest:unused,...base}=next;void unused;next.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');return next;};
   const updatedAdf=structuredClone(confluence.pages[0]);updatedAdf.version.number++;updatedAdf.body.atlas_doc_format.value=updatedAdf.body.atlas_doc_format.value.replace('validation','updated validation');
   const replacementObservation=changedObservation(confluenceObservation,next=>{const page=next.pages.find(row=>row.pageId==='1'),adf=canonicalJson(JSON.parse(updatedAdf.body.atlas_doc_format.value));page.version=updatedAdf.version.number;page.bodyDigest='sha256:'+createHash('sha256').update(adf).digest('hex');page.bodyBytes=Buffer.byteLength(adf);});
   const replacementCases=[
    {name:'S3',factory:createPostgresS3Replacement,config:f.config,original:s3Input,receipt:fromS3.binding,lease:s3Claim.lease,
     observation:changedObservation(s3Input.observation,next=>{next.entries.find(row=>row.key===s3Input.sourceKey).etag='"fixture-v2"';}),bytes:Buffer.from('Updated S3 source'.padEnd(42,'s'))},
    {name:'WEBDAV',factory:createPostgresWebDavReplacement,config:dav.config,original:davRequest,receipt:fromDav.binding,lease:davClaim.lease,
     observation:changedObservation(davRequest.observation,next=>{next.entries.find(row=>row.href===davRequest.sourceKey).etag='"fixture-v2"';}),bytes:Buffer.from('Updated WebDAV source'.padEnd(42,'w'))},
    {name:'CONFLUENCE',factory:createPostgresConfluenceReplacement,config:confluence.config,original:confluenceRequest,receipt:fromConfluence.binding,lease:confluenceClaim.lease,
     observation:replacementObservation,bytes:Buffer.from(projectConfluencePage(replacementObservation,updatedAdf).text)},
   ];
   const replacementCalls={S3:0,WEBDAV:0,CONFLUENCE:0};
   const withdrawalFactories={S3:createPostgresS3WithdrawalReplacement,WEBDAV:createPostgresWebDavWithdrawalReplacement,CONFLUENCE:createPostgresConfluenceWithdrawalReplacement},conditionalWithdrawalCalls={S3:0,WEBDAV:0,CONFLUENCE:0};
   for(const source of replacementCases){
    const receive=source.factory(client),nextInput=expected=>({...source.original,observation:source.observation,requestId:randomUUID(),expected}),expected=predecessor(source.receipt);
    const fetchUpdated=async(url,init)=>{replacementCalls[source.name]++;assert.equal(init.redirect,'error');
     if(source.name==='CONFLUENCE'){const target=new URL(url);assert.equal(target.pathname,'/wiki/api/v2/pages/1');assert.deepEqual([...target.searchParams],[['body-format','atlas_doc_format'],['status','current']]);return Response.json(updatedAdf);}
     assert.equal(new Headers(init.headers).get('if-match'),'"fixture-v2"');return new Response(source.bytes,{headers:{etag:'"fixture-v2"','content-type':'text/plain','content-length':'42'}});};
    const before=await totals(),unchanged=async()=>{assert.deepEqual(await totals(),before);assert.equal((await store.get(scope,source.original.requestId)).state,'running');
     assert.equal((await db.query('select request_id::text from connector_document_binding_heads where tenant_id=$1 and corpus_id=$2 and logical_document_id=$3',[scope.tenantId,scope.corpusId,source.receipt.binding.logicalDocumentId])).rows[0].request_id,source.original.requestId);};
    await assert.rejects(receive(nextInput(expected),context,source.config,{fetch:async()=>{replacementCalls[source.name]++;return new Response(null,{status:412});}}),e=>e.code===source.name+'_INGESTION_SOURCE_CHANGED');await unchanged();
    try{await assert.rejects(receive(nextInput(expected),context,source.config,{fetch:async(...args)=>{const response=await fetchUpdated(...args);await db.query('delete from rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3',[actorId,scope.tenantId,scope.corpusId]);return response;}}),e=>e.code===source.name+'_INGESTION_FORBIDDEN');assert.deepEqual(await totals(),before);}
    finally{await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner') on conflict do nothing",[actorId,scope.tenantId,scope.corpusId]);}await unchanged();
    const faultClient=afterUpdate=>({...client,withTransaction:(label,work)=>client.withTransaction(label,tx=>work({query:async(sql,args)=>{const result=await tx.query(sql,args);if(sql.startsWith('update public.connector_document_binding_heads'))await afterUpdate();return result;}}))});
    await assert.rejects(source.factory(faultClient(()=>{throw Error('PRIVATE_CONDITIONAL_REPLACEMENT');}))(nextInput(expected),context,source.config,{fetch:fetchUpdated}),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));await unchanged();
    const abort=new AbortController();await assert.rejects(source.factory(faultClient(()=>abort.abort()))(nextInput(expected),context,source.config,{fetch:fetchUpdated,signal:abort.signal}),e=>e.code==='CONNECTOR_BINDING_CANCELLED');await unchanged();
    const clock=Object.getOwnPropertyDescriptor(performance,'now');let now=performance.now();Object.defineProperty(performance,'now',{configurable:true,value:()=>now});
    try{await assert.rejects(source.factory(faultClient(()=>{now+=31000;}))(nextInput(expected),context,source.config,{fetch:fetchUpdated}),e=>e.code==='CONNECTOR_MAPPING_TIMEOUT');}
    finally{if(clock)Object.defineProperty(performance,'now',clock);else delete performance.now;}await unchanged();
    const replacement=nextInput(expected),second=await receive(replacement,context,source.config,{fetch:fetchUpdated});assert.equal(second.operation,'replace-before-publication');assert.equal(second.binding.bindingRevision,'2');assert.deepEqual(second.binding.predecessor,expected);
    const secondJob=await store.get(scope,replacement.requestId);assert.equal(secondJob.expectedChunkHash,second.preparation.chunkHash);assert.equal(secondJob.sourceSha256,second.sourceEvidence.sourceByteHash);assert.equal(secondJob.knowledge.revision,upload.expectedKnowledgeRevision);assert.equal((await store.get(scope,source.original.requestId)).state,'cancelled');assert.equal(await store.heartbeat(source.lease,60),false);
    await assert.rejects(store.handoff(source.lease,async()=>assert.fail('superseded source must not hand off')),e=>e.code==='INGESTION_LEASE_LOST');
    const after=await totals();assert.deepEqual(after,{...before,jobs:before.jobs+1,uploads:before.uploads+1,chunks:before.chunks+1,versions:before.versions+1});assert.equal((await receive(replacement,context,source.config,{fetch:fetchUpdated})).ingestion.replayed,true);assert.deepEqual(await totals(),after);
    await assert.rejects(receive(nextInput(expected),context,source.config,{fetch:fetchUpdated}),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');assert.deepEqual(await totals(),after);
    await db.query("update ingestion_jobs set next_attempt_at=clock_timestamp()+interval '1 hour' where status='queued' and request_id<>$1::uuid",[replacement.requestId]);
    const claim=await store.claim({leaseSeconds:60});assert.equal(claim.job.requestId,replacement.requestId);const parts=[];for await(const part of store.readSource(claim.lease))parts.push(part);const read=Buffer.concat(parts);assert.deepEqual(read,source.bytes);
    const metadata=stampDocumentScope({documentId:secondJob.documentId,document_id:secondJob.documentId,knowledgeConfig:knowledgeConfigIdentity(secondJob.knowledge)},createRetrievalScope({...scope,enforceIsolation:true}),'external');
    const prepared=await preparePublicationDocument(read,secondJob.filename,metadata,new AbortController().signal,secondJob.knowledge.config,secondJob.documentMetadata);assert.equal(prepared.chunkHash,secondJob.expectedChunkHash);
    const expectedSecond=predecessor(second.binding),competition=await Promise.allSettled([receive(nextInput(expectedSecond),context,source.config,{fetch:fetchUpdated}),source.factory(transactionClient(concurrentConnection))(nextInput(expectedSecond),context,source.config,{fetch:fetchUpdated})]);
    const winners=competition.filter(row=>row.status==='fulfilled'),losers=competition.filter(row=>row.status==='rejected');assert.equal(winners.length,1);assert.equal(losers.length,1);assert.equal(losers[0].reason.code,'CONNECTOR_MAPPING_CONFLICT');const third=winners[0].value;assert.equal(third.binding.bindingRevision,'3');assert.equal(await store.heartbeat(claim.lease,60),false);
    const expectedThird=predecessor(third.binding),unknownInput=nextInput(expectedThird),unknown=source.factory({...client,async withTransaction(label,work){const result=await client.withTransaction(label,work);if(label==='record connector document binding')throw Error('PRIVATE_REPLACEMENT_ACK_LOST');return result;}});
    await assert.rejects(unknown(unknownInput,context,source.config,{fetch:fetchUpdated}),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN'&&e.requestId===unknownInput.requestId);assert.equal((await bindings.get(unknownInput.requestId,context)).bindingRevision,'4');assert.equal((await receive(unknownInput,context,source.config,{fetch:fetchUpdated})).ingestion.replayed,true);
    // SQL-only prepared state tests the boundary; no provider publication is claimed.
    await db.query("update ingestion_jobs set status='prepared' where request_id=$1::uuid",[unknownInput.requestId]);const beforePrepared=await totals(),fourth=await bindings.get(unknownInput.requestId,context);
    await assert.rejects(receive(nextInput(predecessor(fourth)),context,source.config,{fetch:fetchUpdated}),e=>e.code==='CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED');assert.deepEqual(await totals(),beforePrepared);
    const factory=withdrawalFactories[source.name],receiveWithdrawal=factory(client),oldPublishedJob=await store.get(scope,unknownInput.requestId);
    const published=await stageConnectorPublication(db,viewScope,oldPublishedJob.documentId,source.bytes,oldPublishedJob.knowledge.config.embedding);
    await new PublicationRequestQueue(client).enqueue(oldPublishedJob.id,published.asset);
    const visible=await readPublicationView(viewScope,client);assert.ok(visible.documents.some(row=>row.documentId===oldPublishedJob.documentId));
    const currentAdf=structuredClone(updatedAdf);currentAdf.version.number++;currentAdf.body.atlas_doc_format.value=currentAdf.body.atlas_doc_format.value.replace('updated validation','withdrawal update');
    let currentEtag='"fixture-v3"';
    const observationForCurrent=()=>changedObservation(source.observation,next=>{
     if(source.name==='S3')next.entries.find(row=>row.key===source.original.sourceKey).etag=currentEtag;
     else if(source.name==='WEBDAV')next.entries.find(row=>row.href===source.original.sourceKey).etag=currentEtag;
     else{const page=next.pages.find(row=>row.pageId==='1'),adf=canonicalJson(JSON.parse(currentAdf.body.atlas_doc_format.value));page.version=currentAdf.version.number;page.bodyDigest='sha256:'+createHash('sha256').update(adf).digest('hex');page.bodyBytes=Buffer.byteLength(adf);}
    });
    let currentObservation=observationForCurrent(),currentBytes=source.name==='CONFLUENCE'?Buffer.from(projectConfluencePage(currentObservation,currentAdf).text):Buffer.from(('Withdraw update '+source.name).padEnd(42,'u'));
    const fetchCurrent=async(url,init)=>{conditionalWithdrawalCalls[source.name]++;assert.equal(init.redirect,'error');assert.equal(new URL(url).origin,source.config.source.origin);
     if(source.name==='CONFLUENCE'){assert.equal(new URL(url).pathname,'/wiki/api/v2/pages/1');assert.deepEqual([...new URL(url).searchParams],[['body-format','atlas_doc_format'],['status','current']]);return Response.json(currentAdf);}
     assert.equal(new Headers(init.headers).get('if-match'),currentEtag);return new Response(currentBytes,{headers:{etag:currentEtag,'content-type':'text/plain','content-length':'42'}});};
    const withdrawalInput=()=>({...source.original,observation:currentObservation,requestId:randomUUID(),expected:predecessor(fourth),withdrawal:{requestId:randomUUID(),expectedRevision:published.headRevision}});
    const beforeWithdraw=await totals(),unchangedVisible=async()=>{assert.deepEqual(await totals(),beforeWithdraw);await assertPublicationViewCurrent(visible,viewScope,client);
     assert.equal(await new PublicationRequestQueue(client).state(oldPublishedJob.id,{...scope,documentId:oldPublishedJob.documentId}),'queued');assert.equal((await bindings.get(unknownInput.requestId,context)).bindingRevision,'4');
     assert.equal((await db.query('select request_id::text from connector_document_binding_heads where tenant_id=$1 and corpus_id=$2 and logical_document_id=$3',[scope.tenantId,scope.corpusId,fourth.binding.logicalDocumentId])).rows[0].request_id,unknownInput.requestId);};
    await assert.rejects(receiveWithdrawal(withdrawalInput(),context,source.config,{fetch:async()=>{conditionalWithdrawalCalls[source.name]++;return new Response(null,{status:412});}}),e=>e.code===source.name+'_INGESTION_SOURCE_CHANGED');await unchangedVisible();
    try{await assert.rejects(receiveWithdrawal(withdrawalInput(),context,source.config,{fetch:async(...args)=>{const response=await fetchCurrent(...args);await db.query('delete from rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3',[actorId,scope.tenantId,scope.corpusId]);return response;}}),e=>e.code===source.name+'_INGESTION_FORBIDDEN');assert.deepEqual(await totals(),beforeWithdraw);}
    finally{await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner') on conflict do nothing",[actorId,scope.tenantId,scope.corpusId]);}await unchangedVisible();
    const wrongPublication=withdrawalInput();wrongPublication.withdrawal.expectedRevision='999999';await assert.rejects(receiveWithdrawal(wrongPublication,context,source.config,{fetch:fetchCurrent}),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');await unchangedVisible();
    const wrongBinding=withdrawalInput();wrongBinding.expected.bindingRevision='3';await assert.rejects(receiveWithdrawal(wrongBinding,context,source.config,{fetch:fetchCurrent}),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');await unchangedVisible();
    await assert.rejects(receiveWithdrawal(withdrawalInput(),{...context,actorId:otherActor},source.config,{fetch:fetchCurrent}),e=>e.code==='CONNECTOR_BINDING_FORBIDDEN');await unchangedVisible();
    await assert.rejects(factory(faultClient(()=>{throw Error('PRIVATE_AFTER_WITHDRAWAL');}))(withdrawalInput(),context,source.config,{fetch:fetchCurrent}),e=>e.code==='CONNECTOR_MAPPING_UNAVAILABLE'&&!e.message.includes('PRIVATE'));await unchangedVisible();
    const cancelWithdrawal=new AbortController();await assert.rejects(factory(faultClient(()=>cancelWithdrawal.abort()))(withdrawalInput(),context,source.config,{fetch:fetchCurrent,signal:cancelWithdrawal.signal}),e=>e.code==='CONNECTOR_BINDING_CANCELLED');await unchangedVisible();
    const previousClock=Object.getOwnPropertyDescriptor(performance,'now');let withdrawalNow=performance.now();Object.defineProperty(performance,'now',{configurable:true,value:()=>withdrawalNow});
    try{await assert.rejects(factory(faultClient(()=>{withdrawalNow+=31000;}))(withdrawalInput(),context,source.config,{fetch:fetchCurrent}),e=>e.code==='CONNECTOR_MAPPING_TIMEOUT');}
    finally{if(previousClock)Object.defineProperty(performance,'now',previousClock);else delete performance.now;}await unchangedVisible();
    try{await assert.rejects(factory(faultClient(()=>{process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='false';}))(withdrawalInput(),context,source.config,{fetch:fetchCurrent}),e=>e.code==='CONNECTOR_MAPPING_INTAKE_PAUSED');}
    finally{process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='true';}await unchangedVisible();
    const commands=[withdrawalInput(),withdrawalInput()],raced=await Promise.allSettled([receiveWithdrawal(commands[0],context,source.config,{fetch:fetchCurrent}),factory(transactionClient(concurrentConnection))(commands[1],context,source.config,{fetch:fetchCurrent})]);
    const committed=raced.filter(row=>row.status==='fulfilled'),conflicted=raced.filter(row=>row.status==='rejected');assert.equal(committed.length,1);assert.equal(conflicted.length,1);assert.equal(conflicted[0].reason.code,'CONNECTOR_MAPPING_CONFLICT');
    const fifth=committed[0].value,command=commands.find(row=>row.requestId===fifth.ingestion.requestId);assert.equal(fifth.operation,'replace-with-withdrawal');assert.equal(fifth.binding.bindingRevision,'5');
    assert.deepEqual(fifth.binding.withdrawal,{...command.withdrawal,documentId:oldPublishedJob.documentId,withdrawalRevision:(BigInt(published.headRevision)+1n).toString(),action:'revoke',physicalDeletionAuthorized:false});
    const afterWithdraw=await totals();assert.deepEqual(afterWithdraw,{...beforeWithdraw,jobs:beforeWithdraw.jobs+1,uploads:beforeWithdraw.uploads+1,chunks:beforeWithdraw.chunks+1,versions:beforeWithdraw.versions+1,withdrawals:beforeWithdraw.withdrawals+1});
    assert.equal(await new PublicationRequestQueue(client).state(oldPublishedJob.id,{...scope,documentId:oldPublishedJob.documentId}),'cancelled');await assert.rejects(assertPublicationViewCurrent(visible,viewScope,client));await assert.rejects(readPublicationChunk(visible,oldPublishedJob.documentId,0,viewScope,client));assert.ok(!(await readPublicationView(viewScope,client)).documents.some(row=>row.documentId===oldPublishedJob.documentId));
    assert.equal((await receiveWithdrawal(command,context,source.config,{fetch:fetchCurrent})).ingestion.replayed,true);assert.deepEqual(await totals(),afterWithdraw);
    await assert.rejects(receiveWithdrawal({...command,withdrawal:{...command.withdrawal,requestId:randomUUID()}},context,source.config,{fetch:fetchCurrent}),e=>e.code==='CONNECTOR_MAPPING_CONFLICT');assert.deepEqual(await totals(),afterWithdraw);
    // A second SQL publication exercises UNKNOWN on the full withdrawal path.
    const fifthJob=await store.get(scope,command.requestId);await db.query("update ingestion_jobs set status='prepared' where request_id=$1::uuid",[command.requestId]);
    const nextPublished=await stageConnectorPublication(db,viewScope,fifthJob.documentId,currentBytes,fifthJob.knowledge.config.embedding);await new PublicationRequestQueue(client).enqueue(fifthJob.id,nextPublished.asset);
    currentEtag='"fixture-v4"';currentAdf.version.number++;currentAdf.body.atlas_doc_format.value=currentAdf.body.atlas_doc_format.value.replace('withdrawal update','second withdrawal update');
    currentObservation=observationForCurrent();currentBytes=source.name==='CONFLUENCE'?Buffer.from(projectConfluencePage(currentObservation,currentAdf).text):Buffer.from(('Second withdraw update '+source.name).padEnd(42,'v'));
    const nextVisible=await readPublicationView(viewScope,client),unknownWithdrawal={...command,observation:currentObservation,requestId:randomUUID(),expected:predecessor(fifth.binding),withdrawal:{requestId:randomUUID(),expectedRevision:nextPublished.headRevision}},beforeUnknown=await totals();
    const uncertainWithdrawal=factory({...client,async withTransaction(label,work){const result=await client.withTransaction(label,work);if(label==='record connector document binding')throw Error('PRIVATE_WITHDRAWAL_ACK_LOST');return result;}});
    await assert.rejects(uncertainWithdrawal(unknownWithdrawal,context,source.config,{fetch:fetchCurrent}),e=>e.code==='CONNECTOR_MAPPING_UNKNOWN'&&e.requestId===unknownWithdrawal.requestId);
    const sixth=await bindings.get(unknownWithdrawal.requestId,context);assert.equal(sixth.bindingRevision,'6');assert.equal(sixth.withdrawal.requestId,unknownWithdrawal.withdrawal.requestId);await assert.rejects(assertPublicationViewCurrent(nextVisible,viewScope,client));assert.equal(await new PublicationRequestQueue(client).state(fifthJob.id,{...scope,documentId:fifthJob.documentId}),'cancelled');
    const afterUnknown=await totals();assert.deepEqual(afterUnknown,{...beforeUnknown,jobs:beforeUnknown.jobs+1,uploads:beforeUnknown.uploads+1,chunks:beforeUnknown.chunks+1,versions:beforeUnknown.versions+1,withdrawals:beforeUnknown.withdrawals+1});assert.equal((await receiveWithdrawal(unknownWithdrawal,context,source.config,{fetch:fetchCurrent})).ingestion.replayed,true);assert.deepEqual(await totals(),afterUnknown);
    const sixthJob=await store.get(scope,unknownWithdrawal.requestId);assert.equal(sixthJob.expectedChunkHash,(await receiveWithdrawal(unknownWithdrawal,context,source.config,{fetch:fetchCurrent})).preparation.chunkHash);
    await db.query("update ingestion_jobs set next_attempt_at=clock_timestamp()+interval '1 hour' where status='queued' and request_id<>$1::uuid",[unknownWithdrawal.requestId]);const sixthClaim=await store.claim({leaseSeconds:60});assert.equal(sixthClaim.job.requestId,unknownWithdrawal.requestId);const sixthParts=[];for await(const part of store.readSource(sixthClaim.lease))sixthParts.push(part);const sixthBytes=Buffer.concat(sixthParts);assert.deepEqual(sixthBytes,currentBytes);
    const sixthMetadata=stampDocumentScope({documentId:sixthJob.documentId,document_id:sixthJob.documentId,knowledgeConfig:knowledgeConfigIdentity(sixthJob.knowledge)},createRetrievalScope({...scope,enforceIsolation:true}),'external');const sixthPrepared=await preparePublicationDocument(sixthBytes,sixthJob.filename,sixthMetadata,new AbortController().signal,sixthJob.knowledge.config,sixthJob.documentMetadata);assert.equal(sixthPrepared.chunkHash,sixthJob.expectedChunkHash);
    // This owner-only SQL fixture ends the lease along with its synthetic prepared state.
    await db.query("update ingestion_jobs set status='prepared',lease_token=null,lease_expires_at=null where request_id=$1::uuid",[unknownWithdrawal.requestId]);const lastPublished=await stageConnectorPublication(db,viewScope,sixthJob.documentId,currentBytes,sixthJob.knowledge.config.embedding);await new PublicationRequestQueue(client).enqueue(sixthJob.id,lastPublished.asset);const lastVisible=await readPublicationView(viewScope,client),beforeReuse=await totals();
    // A UUID belonging to another document cannot supply this document's withdrawal proof.
    await assert.rejects(receiveWithdrawal({...unknownWithdrawal,requestId:randomUUID(),expected:predecessor(sixth),withdrawal:{requestId:command.withdrawal.requestId,expectedRevision:lastPublished.headRevision}},context,source.config,{fetch:fetchCurrent}),e=>e.code==='CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED');assert.deepEqual(await totals(),beforeReuse);await assertPublicationViewCurrent(lastVisible,viewScope,client);
    for(const retained of [oldPublishedJob.documentId,fifthJob.documentId,sixthJob.documentId])assert.equal((await db.query('select count(*)::int n from document_publication_assets where tenant_id=$1 and corpus_id=$2 and document_id=$3',[scope.tenantId,scope.corpusId,retained])).rows[0].n,1);
   }
   const corrupt=Buffer.from(bytes);corrupt[0]^=1;await assert.rejects(preflight({...input,sourceBytes:corrupt},context),e=>e.code==='CONNECTOR_BINDING_SOURCE_MISMATCH');
   await assert.rejects(preflight(input,{...context,actorId:randomUUID()}),e=>e.code==='CONNECTOR_BINDING_FORBIDDEN');
   await db.query('delete from rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3',[actorId,scope.tenantId,scope.corpusId]);
   await assert.rejects(preflight(input,context),e=>e.code==='CONNECTOR_BINDING_FORBIDDEN');
   await assert.rejects(bindings.get(requestId,context),e=>e.code==='CONNECTOR_BINDING_FORBIDDEN');
   await assert.rejects(bindings.bind(input,context),e=>e.code==='CONNECTOR_BINDING_FORBIDDEN');
   const beforeRevoked=await totals();await assert.rejects(bindings.acceptAndBind(intakeInput('kb/revoked.txt'),context,upload),e=>e.code==='CONNECTOR_BINDING_FORBIDDEN');assert.deepEqual(await totals(),beforeRevoked);
   await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')",[actorId,scope.tenantId,scope.corpusId]);
   assert.equal((await preflight(input,context)).candidateDigest,candidate.candidateDigest);
   const cancelledId=randomUUID();await store.accept({...submission,requestId:cancelledId,source:(async function*(){yield bytes;})()});await store.cancel(scope,cancelledId);
   await assert.rejects(preflight({...input,requestId:cancelledId},context),e=>e.code==='CONNECTOR_BINDING_JOB_INVALID');
   await assert.rejects(bindings.bind({...intakeInput('kb/cancelled.txt'),requestId:cancelledId},context),e=>e.code==='CONNECTOR_BINDING_JOB_INVALID');
   const configs=new PostgresKnowledgeConfigStore(client),state=await configs.getState(scope),next=structuredClone(knowledge.config);next.answer.contextTokenBudget=next.answer.contextTokenBudget===4000?4001:4000;
   assertExecutableKnowledgeConfig(next);assert.equal(knowledgeIndexCompatible(knowledge.config,next),true);
   const draft=await configs.saveDraft(scope,{expectedVersion:state.version,config:next,actorId,source:'manual'});
   assert.notEqual(draft.draft.configDigest,knowledge.configDigest);
   await configs.activate(scope,{expectedVersion:draft.version,draftRevision:draft.draft.revision,actorId});
   await assert.rejects(preflight(input,context),e=>e.code==='CONNECTOR_BINDING_CONFIG_CHANGED');
   await assert.rejects(bindings.bind(input,context),e=>e.code==='CONNECTOR_BINDING_CONFIG_CHANGED');
   assert.equal((await bindings.get(requestId,context)).binding.documentId,first.binding.documentId);
   ctx.report.profile='connector-binding-pg/v1';ctx.report.verified={restrictedApplicationRole:true,acceptedUploadAndReplay:true,candidateDeterministic:true,
    preflightWritesZero:true,byteMismatchRejected:true,foreignActorRejected:true,membershipRevocationRejected:true,cancelledJobRejected:true,activeConfigurationDriftRejected:true,
    persistentBindingAndReplay:true,concurrentReplaySingleReceipt:true,malformedReceiptsRejected:true,conflictingBindingRejected:true,unknownCommitReconciled:true,readReauthorized:true,applicationGrantOptIn:true,applicationUpdateDenied:true,
    atomicIntakeAndReplay:true,atomicConcurrentReplay:true,atomicFailureRollback:true,intakePauseAndCancellationRollback:true,unknownIntakeReconciled:true,realT05ClaimAndSourceRead:true,restrictedLoginCapabilityFence:true,
    populated0049Upgrade:true,replacementHistoryAndReplay:true,replacementCasSingleWinner:true,oldLeaseFenced:true,replacementFailureRollback:true,unknownReplacementReconciled:true,preparedReplacementBlocked:true,crossActorReplacementRejected:true,
    formalWithdrawalReplacement:true,withdrawalRollbackRestoresVisibility:true,stalePublicationViewRejected:true,withdrawalEvidenceReplayed:true,withdrawalPrivateBypassDenied:true,
    restoredOldReceiptRejected:true,unknownWithdrawalReplacementReconciled:true,ordinaryWithdrawalSerialization:true,stagingLeaseRevoked:true,
    s3ConditionalT05Intake:true,s3PreviewHashPersisted:true,s3ConditionFailureWritesZero:true,s3MidReadRevocationRejected:true,s3SnapshotDigestFence:true,s3UnknownCommitReconciled:true,s3LeasedSourceT06HashMatched:true,mutationMonotonicDeadlineRollback:true,
    webdavConditionalT05Intake:true,webdavPreviewHashPersisted:true,webdavConditionFailureWritesZero:true,webdavMidReadRevocationRejected:true,webdavUnknownCommitReconciled:true,webdavLeasedSourceT06HashMatched:true,webdavCredentialsExcluded:true,
    confluenceCurrentAdfT05Intake:true,confluenceProjectionSourceLabelled:true,confluenceChangedPageWritesZero:true,confluenceUnsupportedAdfWritesZero:true,confluenceMidReadRevocationRejected:true,confluenceUnknownCommitReconciled:true,confluenceLeasedProjectionT06HashMatched:true,confluenceCredentialsAndBodyExcluded:true,
    conditionalReplacementAllProviders:true,conditionalReplacementSourceAndRevocationWritesZero:true,conditionalReplacementFaultCancelDeadlineRollback:true,conditionalReplacementVersionHistoryAndReplay:true,conditionalReplacementOldLeaseFenced:true,conditionalReplacementCasSingleWinner:true,conditionalReplacementUnknownCommitReconciled:true,conditionalReplacementLeasedSourceT06HashMatched:true,conditionalReplacementPreparedRequiresWithdrawal:true,
    conditionalWithdrawalAllProviders:true,conditionalWithdrawalPreconditionsPreserveVisibility:true,conditionalWithdrawalRollbackRestoresVisibility:true,conditionalWithdrawalCasSingleWinner:true,conditionalWithdrawalOldViewAndCitationInvalidated:true,conditionalWithdrawalReplayExactIdentity:true,conditionalWithdrawalUnknownCommitReconciled:true,conditionalWithdrawalLeasedT06HashMatched:true,conditionalWithdrawalConsumedUuidRejected:true,conditionalWithdrawalAssetsRetained:true};
   ctx.report.sourceFixtureCalls=sourceCalls;
   ctx.report.webdavFixtureCalls=davCalls;
   ctx.report.confluenceFixtureCalls=confluenceCalls;
   ctx.report.conditionalReplacementCalls=replacementCalls;
   ctx.report.conditionalWithdrawalCalls=conditionalWithdrawalCalls;
  },{chunks:1,metadataFields:[],preparationSettings:resolvePublicationPreparationSettings()});
 }finally{for(const key of keys){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}}
});
