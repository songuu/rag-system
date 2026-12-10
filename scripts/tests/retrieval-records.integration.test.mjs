import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {startKnowledgeRolePostgres} from './knowledge-role-postgres.mjs';
import {createRetrievalRecordsHarness} from './retrieval-records-fixture.mjs';

const enabled=process.env.RAG_RETRIEVAL_RECORDS_ALLOW_LOCAL_DRILL==='1';
const env={NODE_ENV:'test',RAG_ACCESS_MODE:'oidc',RAG_DEFAULT_TENANT_ID:'t10c2-browser-tenant',RAG_DEFAULT_CORPUS_ID:'corpus-a',
  RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true',RAG_RETRIEVAL_RECORDS_PROFILE:'search-records/v1',
  MODEL_PROVIDER:'ollama',OLLAMA_LLM_MODEL:'llama3.1',RAG_ALLOWED_LLM_MODELS:'llama3.1',
  EMBEDDING_PROVIDER:'ollama',OLLAMA_EMBEDDING_MODEL:'nomic-embed-text',RAG_ALLOWED_EMBEDDING_MODELS:'nomic-embed-text'};
const columns=['execution_id','correlation_request_id','entrypoint','actor_id','tenant_id','corpus_id','config_source','config_revision',
  'config_digest','index_fingerprint','started_at','ended_at','elapsed_ms','terminal','code','result_count','embedding_executed',
  'stage_names','stage_states','stage_elapsed_ms','stage_input_counts','stage_output_counts'];

test('safe retrieval records: restricted native PostgreSQL and actual search/read HTTP routes',{
  skip:!enabled&&'Explicit local tmpfs PostgreSQL drill required.',timeout:600_000,
},async t=>{
  assert.equal(process.env.RAG_RETRIEVAL_RECORDS_DATABASE_URL,undefined);
  assert.equal(process.env.RAG_RETRIEVAL_RECORDS_DSN,undefined);
  await mkdir('.codex-tmp',{recursive:true});
  const directory=await mkdtemp(path.resolve('.codex-tmp/t10c2-browser-retrieval-records-'));
  const report={profile:'t10d2a-native-records/v1',status:'running',checks:[],externalModelCalled:false,productionDatabaseUsed:false};
  let native,harness,baseRecord,primary,failed=0;
  const check=(name,work)=>t.test(name,async()=>{try{await work();report.checks.push(name);}catch(error){failed++;throw error;}});
  const append=record=>harness.store.appendTerminal({authorization:harness.identity(),record});
  const copy=async(count,{actorId,corpusId,expired=false,stageOverride}={})=>{
    const values=[baseRecord.executionId,actorId??baseRecord.actorId,corpusId??baseRecord.corpusId,count];
    const selected=columns.map(name=>name==='execution_id'?'gen_random_uuid()':name==='actor_id'?'$2':name==='corpus_id'?'$3':
      name==='stage_names'&&stageOverride?stageOverride:'r.'+name);
    return native.operatorClient.query(`insert into public.retrieval_records (${columns.join(',')},recorded_at)
      select ${selected.join(',')},clock_timestamp()${expired?"-interval '8 days'":''}
      from public.retrieval_records r cross join generate_series(1,$4::integer) n where r.execution_id=$1::uuid returning execution_id`,values);
  };
  try{
    native=await startKnowledgeRolePostgres({directory});
    const {PostgresKnowledgeConfigStore}=await import('../../src/lib/knowledge/postgres-config-store.ts');
    harness=await createRetrievalRecordsHarness({native,env,publicUrl:'http://127.0.0.1:54321',configStore:new PostgresKnowledgeConfigStore(native.appClient)});
    await check('57 exact migration files/ledger and closed metadata schema with restricted app role',async()=>{
      const facts=await native.facts();assert.equal(facts.migrationCount,57);assert.equal(facts.ledger.length,57);assert.equal(facts.ledger.at(-1).version,'0057');
      assert.equal(Object.keys(facts.migrationSha256).length,57);assert.equal(facts.credentialFilesRemaining,0);report.native=facts;
      const schema=(await native.operatorClient.query("select column_name,data_type from information_schema.columns where table_schema='public' and table_name='retrieval_records' order by ordinal_position")).rows;
      assert.ok(schema.length>20);assert.ok(schema.every(row=>!['json','jsonb','bytea'].includes(row.data_type)));
      const rights=(await native.appClient.query("select has_table_privilege(current_user,'public.retrieval_records','UPDATE') as update,has_table_privilege(current_user,'public.retrieval_records','TRUNCATE') as truncate")).rows[0];
      assert.deepEqual(rights,{update:false,truncate:false});
      await assert.rejects(native.appClient.query('update public.retrieval_records set elapsed_ms=0'),{code:'42501'});
      await assert.rejects(native.appClient.query('truncate public.retrieval_records'),{code:'42501'});
    });
    await check('viewer search HTTP success is scheduled, then real saved zero/false without private query retention',async()=>{
      const response=await harness.search({account:'viewer',extraHeaders:{'x-request-id':'PRIVATE_HEADER_NEVER_RETAINED'}});
      assert.equal(response.status,200);assert.equal(response.headers.get('x-rag-retrieval-record-state'),'scheduled');
      assert.equal((await response.json()).count,0);await harness.drain();
      const listed=await harness.read({account:'viewer'});assert.equal(listed.status,200);assert.equal(listed.headers.get('cache-control'),'no-store');
      const page=await listed.json();assert.equal(page.success,true);assert.equal(page.records.length,1);
      assert.equal(page.records[0].resultCount,0);assert.equal(page.records[0].embeddingExecuted,false);assert.equal(page.records[0].correlationRequestId,null);
      assert.equal(page.records[0].stages[0].inputCount,0);assert.equal(page.records[0].stages[0].elapsedMs,null);
      assert.equal(page.records[0].actorId,native.accounts.viewer.principalId);
      const raw=(await native.operatorClient.query('select row_to_json(r)::text as value from public.retrieval_records r')).rows.map(row=>row.value).join('');
      assert.ok(!raw.includes('PRIVATE_QUERY_NEVER_RETAINED'));assert.ok(!raw.includes('PRIVATE_HEADER_NEVER_RETAINED'));
    });
    await check('same correlation UUID creates independent executions; each success/failure/timeout/cancel has one immutable terminal',async()=>{
      const correlation=randomUUID(),ids=[];
      for(const mode of ['success','failed','timed-out','cancelled']){
        harness.setMode(mode);const response=await harness.search({extraHeaders:{'x-request-id':correlation}});
        assert.equal(response.status,mode==='success'?200:503);ids.push(response.headers.get('x-rag-retrieval-execution-id'));await harness.drain();
      }
      assert.equal(new Set(ids).size,4);const page=await (await harness.read()).json();assert.equal(page.records.length,4);
      assert.deepEqual(new Set(page.records.map(row=>row.terminal)),new Set(['succeeded','failed','timed-out','cancelled']));
      assert.ok(page.records.every(row=>row.correlationRequestId===correlation));baseRecord=page.records.find(row=>row.terminal==='succeeded');
      assert.equal((await append(baseRecord)).status,'replayed');
      await assert.rejects(append({...baseRecord,elapsedMs:baseRecord.elapsedMs+1}));
      const calls=harness.stats().retrievalCalls;await harness.drain();assert.equal(harness.stats().retrievalCalls,calls);
    });
    await check('own-only cursor pagination, foreign cursor refusal and exact focus read never disclose another actor',async()=>{
      const first=await (await harness.read({query:'?pageSize=2'})).json();assert.equal(first.records.length,2);assert.equal(first.hasMore,true);
      const second=await (await harness.read({query:'?pageSize=2&cursor='+first.nextCursor})).json();assert.equal(second.records.length,2);
      assert.ok(second.records.every(row=>!first.records.some(prior=>row.executionId===prior.executionId)));
      assert.equal((await harness.read({account:'bob',query:'?pageSize=2&cursor='+first.nextCursor})).status,400);
      assert.equal((await harness.read({corpusId:'corpus-b',query:'?pageSize=2&cursor='+first.nextCursor})).status,400);
      const hidden=await (await harness.read({account:'bob',query:'?focusExecutionId='+baseRecord.executionId})).json();
      assert.equal(hidden.focus.state,'not-observed');assert.deepEqual(hidden.records,[]);
      for(const query of ['?pageSize=101','?pageSize=20&pageSize=20','?query=private','?cursor=x&focusExecutionId='+baseRecord.executionId])
        assert.equal((await harness.read({query})).status,400);
    });
    await check('current revoke/disable denies stale read/write identities and HTTP does not schedule unauthorized records',async()=>{
      const stale=harness.identity('viewer');
      await native.changeAccess({account:'viewer',action:'revoke',corpusId:'corpus-a'});
      assert.ok([403,404].includes((await harness.read({account:'viewer'})).status));
      const queued=harness.stats().queued;assert.ok([403,404].includes((await harness.search({account:'viewer'})).status));assert.equal(harness.stats().queued,queued);
      await assert.rejects(harness.store.listOwn({authorization:stale}));
      await assert.rejects(harness.store.appendTerminal({authorization:stale,record:{...baseRecord,executionId:randomUUID(),actorId:stale.actorId}}));
      await native.changeAccess({account:'viewer',action:'grant',corpusId:'corpus-a',role:'viewer'});
      assert.equal((await harness.read({account:'viewer'})).status,200);
      await native.changeAccess({account:'viewer',action:'disable'});await assert.rejects(harness.store.listOwn({authorization:stale}));
      await native.changeAccess({account:'viewer',action:'enable'});
    });
    await check('native stage null/duplicates/dimensions reject; current 1000 cap remains bounded under concurrent append',async()=>{
      await assert.rejects(copy(1,{stageOverride:'array[null]::text[]'}));
      const actorId=native.accounts.bob.principalId,corpusId='corpus-b';await copy(999,{actorId,corpusId});
      const authorization=harness.identity('bob',corpusId);
      const outcomes=await Promise.allSettled([1,2].map(()=>harness.store.appendTerminal({authorization,record:{...baseRecord,executionId:randomUUID(),actorId,corpusId}})));
      assert.ok(outcomes.some(value=>value.status==='fulfilled'));
      const count=(await native.operatorClient.query('select count(*)::int as count from public.retrieval_records where actor_id=$1 and corpus_id=$2',[actorId,corpusId])).rows[0].count;
      assert.equal(count,1000);
    });
    await check('expired rows are immediately invisible before cleanup and metadata lock timeout has no late commit',async()=>{
      const inserted=await copy(2,{expired:true});
      for(const row of inserted.rows){const page=await harness.store.listOwn({authorization:harness.identity(),focusExecutionId:row.execution_id});assert.equal(page.focus.state,'not-observed');}
      let release,held;const ready=new Promise(resolve=>{held=resolve;});
      const blocker=native.operatorClient.withTransaction('owned metadata advisory contention',async tx=>{
        await tx.query("select pg_advisory_xact_lock(hashtextextended(jsonb_build_array('retrieval-records/v1',$1::text,$2::text,$3::text)::text,0))",[baseRecord.actorId,baseRecord.tenantId,baseRecord.corpusId]);
        held();await new Promise(resolve=>{release=resolve;});
      });
      await ready;const executionId=randomUUID(),started=performance.now();
      try{await assert.rejects(append({...baseRecord,executionId}));assert.ok(performance.now()-started<750);}
      finally{release();await blocker;}
      assert.equal((await native.operatorClient.query('select count(*)::int as count from public.retrieval_records where execution_id=$1',[executionId])).rows[0].count,0);
      let captured;const began=performance.now();
      await assert.rejects(harness.runner('write',async tx=>{captured=tx;await tx.query('select pg_sleep(1)');}));
      assert.ok(performance.now()-began<750);await assert.rejects(captured.query('select 1'));
    });
    await check('profile missing is explicit unavailable and cannot replay retrieval',async()=>{
      const before=harness.stats().retrievalCalls,profile=process.env.RAG_RETRIEVAL_RECORDS_PROFILE;
      try{delete process.env.RAG_RETRIEVAL_RECORDS_PROFILE;const response=await harness.read();assert.equal(response.status,503);
        const body=await response.json();assert.equal(body.error.code,'RETRIEVAL_RECORDS_UNAVAILABLE');assert.equal(body.records,undefined);}
      finally{process.env.RAG_RETRIEVAL_RECORDS_PROFILE=profile;}
      assert.equal(harness.stats().retrievalCalls,before);
    });
    await check('same-name WHEN(false) trigger is rejected as unavailable and exact restoration recovers',async()=>{
      const definition=(await native.operatorClient.query("select pg_get_triggerdef(oid,false) as definition from pg_trigger where tgrelid='public.retrieval_records'::regclass and tgname='retrieval_records_terminal_identity'")).rows[0].definition;
      try{
        await native.operatorClient.withTransaction('owned retrieval trigger predicate fault',async tx=>{
          await tx.query('drop trigger retrieval_records_terminal_identity on public.retrieval_records');
          await tx.query('create trigger retrieval_records_terminal_identity before insert or update on public.retrieval_records for each row when(false) execute function public.rag_keep_retrieval_record()');
        });
        assert.equal((await harness.read()).status,503);
      }finally{
        await native.operatorClient.withTransaction('restore owned retrieval trigger',async tx=>{
          await tx.query('drop trigger retrieval_records_terminal_identity on public.retrieval_records');await tx.query(definition);
        });
      }
      assert.equal((await harness.read()).status,200);
    });
    await check('cleaner native LOGIN has only id/expiry SELECT and DELETE; preview is read-only and execution bounded',async()=>{
      const {grantRetrievalRecordCleanerRole,RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL}=await import('../retrieval-record-cleaner-grants.mjs');
      const {cleanupRetrievalRecords}=await import('../cleanup-retrieval-records.mjs');
      const role='record_cleaner_'+randomBytes(6).toString('hex'),secret=randomBytes(32).toString('hex'),facts=await native.facts();
      await native.operatorClient.query(`create role "${role}" login nosuperuser nocreatedb nocreaterole noinherit password ${pg.escapeLiteral(secret)}`);
      await native.withOperatorConnection(client=>grantRetrievalRecordCleanerRole(client,role));
      const client=new pg.Client({host:'127.0.0.1',port:facts.port,database:facts.database,user:role,password:secret,connectionTimeoutMillis:1000});
      client.on('error',()=>{});
      try{
        await client.connect();assert.equal((await client.query(RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL,[null])).rows[0].ready,true);
        for(const sql of ['select actor_id from public.retrieval_records','select * from public.ingestion_jobs',
          'update public.retrieval_records set elapsed_ms=0','truncate public.retrieval_records'])await assert.rejects(client.query(sql),{code:'42501'});
        const before=(await native.operatorClient.query('select count(*)::int as count from public.retrieval_records')).rows[0].count;
        const preview=await cleanupRetrievalRecords(client,{batchSize:1});assert.equal(preview.preview,true);assert.equal(preview.candidateCount,1);
        assert.equal((await native.operatorClient.query('select count(*)::int as count from public.retrieval_records')).rows[0].count,before);
        const executed=await cleanupRetrievalRecords(client,{batchSize:1,execute:true});assert.equal(executed.deletedCount,1);
        assert.equal((await native.operatorClient.query('select count(*)::int as count from public.retrieval_records')).rows[0].count,before-1);
        await native.operatorClient.query(`grant select(actor_id) on public.retrieval_records to "${role}"`);
        assert.equal((await client.query(RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL,[null])).rows[0].ready,false);
        await assert.rejects(cleanupRetrievalRecords(client));
      }finally{await client.end();}
    });
    assert.equal(failed,0);report.status='passed';report.harness=harness.stats();
  }catch(error){primary=error;report.status='failed';report.errorCode=typeof error?.code==='string'?error.code:'ASSERTION_FAILED';}
  finally{
    try{await harness?.close();report.cleanup=await native?.close();if(native){assert.equal(report.cleanup.cleanupConfirmed,true);assert.equal(report.cleanup.containerRemoved,true);}}
    catch(error){primary??=error;report.status='failed';report.cleanupConfirmed=false;}
    await writeFile(path.join(directory,'retrieval-records-result.json'),JSON.stringify(report,null,2)+'\n');
  }
  if(primary)throw primary;
});
