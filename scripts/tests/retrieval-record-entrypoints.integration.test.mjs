import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {startKnowledgeRolePostgres} from './knowledge-role-postgres.mjs';
import {createRetrievalRecordsHarness} from './retrieval-records-fixture.mjs';

const enabled=process.env.RAG_RETRIEVAL_RECORDS_ALLOW_LOCAL_DRILL==='1';
const env={NODE_ENV:'test',RAG_ACCESS_MODE:'oidc',RAG_DEFAULT_TENANT_ID:'t10c2-browser-tenant',RAG_DEFAULT_CORPUS_ID:'corpus-a',
  RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true',RAG_RETRIEVAL_RECORDS_PROFILE:'retrieval-records/v2',
  MODEL_PROVIDER:'ollama',OLLAMA_LLM_MODEL:'llama3.1',RAG_ALLOWED_LLM_MODELS:'llama3.1',
  EMBEDDING_PROVIDER:'ollama',OLLAMA_EMBEDDING_MODEL:'nomic-embed-text',RAG_ALLOWED_EMBEDDING_MODELS:'nomic-embed-text',RAG_SEMANTIC_ROUTER:'off'};
async function fixtureBarrier(promise,label){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Native fixture barrier exceeded: '+label)),5000);})]);}
  finally{clearTimeout(timer);}
}

test('three entrypoint records: real restricted PostgreSQL, loopback HTTP and in-process publication eval',{
  skip:!enabled&&'Explicit local tmpfs PostgreSQL drill required.',timeout:600_000,
},async t=>{
  assert.equal(process.env.RAG_RETRIEVAL_RECORDS_DATABASE_URL,undefined);
  assert.equal(process.env.RAG_RETRIEVAL_RECORDS_DSN,undefined);
  await mkdir('.codex-tmp',{recursive:true});
  const directory=await mkdtemp(path.resolve('.codex-tmp/t10c2-browser-entrypoints-'));
  const report={profile:'t10d2b-native-entrypoints/v1',status:'running',checks:[],externalModelCalled:false,productionDatabaseUsed:false};
  let native,fixture,failed=0;
  const check=(name,work)=>t.test(name,async()=>{try{await work();report.checks.push(name);}catch(error){failed++;throw error;}});
  try{
    native=await startKnowledgeRolePostgres({directory});
    const {PostgresKnowledgeConfigStore}=await import('../../src/lib/knowledge/postgres-config-store.ts');
    const configStore=new PostgresKnowledgeConfigStore(native.appClient);
    const {createRetrievalRecordEntrypointsFixture,seedEntrypointKnowledgeConfiguration}=await import('./retrieval-record-entrypoints-fixture.mjs');
    await seedEntrypointKnowledgeConfiguration({native,configStore});
    await check('the existing harness retains explicit v2 while its default remains v1',async()=>{
      const harness=await createRetrievalRecordsHarness({native,env,publicUrl:'http://127.0.0.1:54321',configStore});
      try{assert.equal(harness.env.RAG_RETRIEVAL_RECORDS_PROFILE,'retrieval-records/v2');}
      finally{await harness.close();}
      const defaultEnv={...env};delete defaultEnv.RAG_RETRIEVAL_RECORDS_PROFILE;
      const defaultHarness=await createRetrievalRecordsHarness({native,env:defaultEnv,publicUrl:'http://127.0.0.1:54321',configStore});
      try{assert.equal(defaultHarness.env.RAG_RETRIEVAL_RECORDS_PROFILE,'search-records/v1');}
      finally{await defaultHarness.close();}
    });
    if(failed)throw new Error('Entrypoint harness profile prerequisite failed.');
    fixture=await createRetrievalRecordEntrypointsFixture({native,env,configStore});
    await check('57 immutable migrations and real app column privileges include only the new eval run field',async()=>{
      const facts=await native.facts();assert.equal(facts.migrationCount,57);assert.equal(facts.ledger.at(-1).version,'0057');
      assert.equal(facts.credentialFilesRemaining,0);report.native=facts;
      const row=(await native.appClient.query("select has_column_privilege(current_user,'public.retrieval_records','eval_run_id','SELECT') as read,has_column_privilege(current_user,'public.retrieval_records','eval_run_id','INSERT') as insert,has_table_privilege(current_user,'public.retrieval_records','UPDATE') as update,has_table_privilege(current_user,'public.retrieval_records','TRUNCATE') as truncate")).rows[0];
      assert.deepEqual(row,{read:true,insert:true,update:false,truncate:false});
    });
    let askBase;
    const identity=row=>({source:row.configSource,revision:row.configRevision,configDigest:row.configDigest,indexFingerprint:row.indexFingerprint});
    const since=(rows,before)=>rows.filter(row=>!before.some(old=>old.executionId===row.executionId));
    await check('real loopback search and Ask JSON/SSE preserve one execution each and one pinned configuration',async()=>{
      const search=await fixture.search();assert.equal(search.status,200);assert.equal((await search.json()).count,0);
      let rows=await fixture.records();assert.equal(rows.length,1);assert.equal(rows[0].entrypoint,'search');
      const json=await fixture.ask();assert.equal(json.status,200);const body=await json.json();assert.equal(body.evidence.length,1);
      rows=await fixture.records();assert.equal(rows.length,2);askBase=rows.find(row=>row.entrypoint==='ask');
      assert.equal(askBase.resultCount,1);assert.equal(askBase.embeddingExecuted,false);assert.equal(askBase.code,'ASK_OK');
      assert.deepEqual(identity(askBase),body.knowledgeConfig);assert.deepEqual(identity(rows.find(row=>row.entrypoint==='search')),body.knowledgeConfig);
      const stream=await fixture.ask({streaming:true});assert.equal(stream.status,200);
      const text=await stream.text();assert.equal((text.match(/event: result\n/g)||[]).length,1);assert.doesNotMatch(text,/event: error/);
      rows=await fixture.records();assert.equal(rows.length,3);assert.equal(rows.filter(row=>row.entrypoint==='ask').length,2);
      assert.equal(new Set(rows.map(row=>row.executionId)).size,3);assert.ok(rows.every(row=>!Object.hasOwn(row,'evalRunId')));
      report.configIdentity=body.knowledgeConfig;
    });
    await check('runtime/model observation probes write no record; real live runner samples share an owned run and never the caller label',async()=>{
      const before=await fixture.records(),stats=fixture.stats();
      const configuration=await fixture.runtime.observeRuntime();await fixture.runtime.observeRuntime();
      assert.equal((await fixture.records()).length,before.length);assert.equal(fixture.stats().modelCalls,stats.modelCalls);assert.equal(fixture.stats().evalPostCalls,0);
      const {createLiveAskEvalTarget}=await import('../../src/lib/rag/eval/live-ask-target.ts');
      const {createExperimentContract}=await import('../../src/lib/rag/eval/experiment-contract.ts');
      const {runRagEval}=await import('../../src/lib/rag/eval/runner.ts');
      const experiment=createExperimentContract(fixture.dataset,{review:{reviewer:'synthetic-protocol-only',reviewedAt:'2026-01-01T00:00:00Z'},configuration});
      const target=createLiveAskEvalTarget({dataset:fixture.dataset,experiment,observeRuntime:fixture.runtime.observeRuntime,invokeAsk:fixture.runtime.invokeAsk});
      const evaluation=await runRagEval(fixture.dataset,target,{topK:2,experiment,runId:'PRIVATE_CALLER_RUN_LABEL',stopOnFailure:true});
      assert.deepEqual(evaluation.cases.map(row=>row.status),['completed','completed']);assert.equal(evaluation.runId,'PRIVATE_CALLER_RUN_LABEL');
      const added=since(await fixture.waitForRecords(before.length+2),before);assert.equal(added.length,2);
      assert.ok(added.every(row=>row.entrypoint==='eval'&&row.code==='EVAL_OK'&&row.resultCount===1));
      assert.equal(new Set(added.map(row=>row.evalRunId)).size,1);assert.match(added[0].evalRunId,/^[0-9a-f-]{36}$/);
      assert.ok(added.every(row=>row.evalRunId!=='PRIVATE_CALLER_RUN_LABEL'&&row.executionId!==row.evalRunId));
      assert.ok(added.every(row=>JSON.stringify(identity(row))===JSON.stringify(report.configIdentity)));
      assert.equal(fixture.stats().evalPostCalls,2);assert.equal(fixture.stats().retrievalCalls-stats.retrievalCalls,2);
      report.evalRunId=added[0].evalRunId;
    });
    await check('an eval post-observation failure halts later samples without rewriting the already successful Ask terminal',async()=>{
      const before=await fixture.records(),posts=fixture.stats().evalPostCalls;
      const {createLiveAskEvalTarget}=await import('../../src/lib/rag/eval/live-ask-target.ts');
      const {createExperimentContract}=await import('../../src/lib/rag/eval/experiment-contract.ts');
      const configuration=await fixture.runtime.observeRuntime();let observations=0;
      const experiment=createExperimentContract(fixture.dataset,{review:{reviewer:'synthetic-protocol-only',reviewedAt:'2026-01-01T00:00:00Z'},configuration});
      const target=createLiveAskEvalTarget({dataset:fixture.dataset,experiment,invokeAsk:fixture.runtime.invokeAsk,observeRuntime:async()=>{
        const value=await fixture.runtime.observeRuntime();return ++observations===2?{...value,implementationSha256:'f'.repeat(64)}:value;
      }});
      const input={evalCase:fixture.dataset.cases[0],corpus:fixture.dataset.corpus,topK:2};
      await assert.rejects(target.run(input),/observed runtime configuration changed/);await assert.rejects(target.run(input),/halted/);
      const added=since(await fixture.waitForRecords(before.length+1),before);assert.equal(added.length,1);
      assert.equal(added[0].entrypoint,'eval');assert.equal(added[0].terminal,'succeeded');assert.equal(added[0].code,'EVAL_OK');
      assert.equal(fixture.stats().evalPostCalls,posts+1);
    });
    await check('client eval headers cannot upgrade Ask, unauthenticated/direct paths do not record and history remains own-only',async()=>{
      let before=await fixture.records();const forgedRun=randomUUID();
      const response=await fixture.ask({extraHeaders:{'x-rag-eval-run-id':forgedRun,'x-rag-execution-entrypoint':'eval'}});assert.equal(response.status,200);await response.text();
      let added=since(await fixture.records(),before);assert.equal(added.length,1);assert.equal(added[0].entrypoint,'ask');assert.equal(Object.hasOwn(added[0],'evalRunId'),false);
      before=await fixture.records();const calls=fixture.stats().retrievalCalls;
      const direct=await fixture.ask({question:'现在几点'});assert.equal((await direct.json()).conversationMode,'direct');
      const denied=await fixture.ask({extraHeaders:{cookie:''}});assert.equal(denied.status,401);await denied.text();
      assert.equal((await fixture.records()).length,before.length);assert.equal(fixture.stats().retrievalCalls,calls);
      const viewer=await fixture.http('/api/knowledge-bases/corpus-a/retrieval-records',{account:'viewer'});assert.deepEqual((await viewer.json()).records,[]);
      fixture.setProfile('search-records/v1');
      try{const v1=await fixture.ask();assert.equal(v1.status,200);await v1.text();assert.equal((await fixture.records()).length,before.length);}
      finally{fixture.setProfile('retrieval-records/v2');}
    });
    await check('JSON disconnect, SSE disconnect and deadline each seal exactly once while late retrieval cannot retry or succeed',async()=>{
      for(const mode of ['json-cancel','sse-cancel','deadline']){
        const before=await fixture.records(),calls=fixture.stats().retrievalCalls,controller=new AbortController(),hold=fixture.holdRetrieval();
        fixture.setBudgetMs(mode==='deadline'?500:undefined);
        try{
          const pending=fixture.ask({streaming:mode==='sse-cancel',signal:controller.signal});
          if(mode==='sse-cancel'){
            const response=await pending;const reader=response.body.getReader();const first=await reader.read();assert.match(new TextDecoder().decode(first.value),/event: status/);
            await fixtureBarrier(hold.started,'SSE retrieval admitted');await reader.cancel();await fixtureBarrier(hold.disconnected,'SSE server observed disconnect');
          }else{
            await fixtureBarrier(hold.started,'JSON retrieval admitted');
            if(mode==='json-cancel'){controller.abort();await assert.rejects(pending,error=>error.name==='AbortError');await fixtureBarrier(hold.disconnected,'JSON server observed disconnect');}
            else{const response=await pending;assert.equal(response.status,504);assert.equal((await response.json()).code,'RAG_REQUEST_TIMEOUT');}
          }
          hold.release();
          const added=since(await fixture.waitForRecords(before.length+1),before);assert.equal(added.length,1);
          assert.equal(added[0].entrypoint,'ask');assert.equal(added[0].terminal,mode==='deadline'?'timed-out':'cancelled');assert.equal(added[0].resultCount,null);
          await fixture.drain();assert.equal((await fixture.records()).length,before.length+1);assert.equal(fixture.stats().retrievalCalls,calls+1);
        }finally{hold.release();fixture.setMode('success');fixture.setBudgetMs(undefined);}
      }
    });
    const clone=async(source,changes)=>{
      const columns=(await native.operatorClient.query("select column_name from information_schema.columns where table_schema='public' and table_name='retrieval_records' order by ordinal_position")).rows.map(row=>row.column_name);
      assert.ok(columns.every(name=>/^[a-z_]+$/.test(name)));
      const overrides={execution_id:randomUUID(),...changes},values=[source],selected=columns.map(name=>{
        if(!Object.hasOwn(overrides,name))return'r.'+name;values.push(overrides[name]);return'$'+values.length;
      });
      return native.operatorClient.query('insert into public.retrieval_records ('+columns.join(',')+') select '+selected.join(',')+' from public.retrieval_records r where execution_id=$1::uuid returning execution_id',values);
    };
    await check('native constraints reject forged run and mismatched entrypoint/terminal combinations; replay stays immutable',async()=>{
      for(const changes of [
        {entrypoint:'eval',code:'EVAL_OK',eval_run_id:null},
        {entrypoint:'ask',code:'ASK_OK',eval_run_id:randomUUID()},
        {entrypoint:'eval',code:'ASK_OK',eval_run_id:randomUUID()},
        {entrypoint:'eval',code:'EVAL_OK',eval_run_id:'00000000-0000-0000-0000-000000000000'},
        {entrypoint:'eval',terminal:'failed',code:'EVAL_OK',result_count:null,eval_run_id:randomUUID()},
      ])await assert.rejects(clone(askBase.executionId,changes),{code:'23514'});
      const before=await fixture.records();const row=before.find(item=>item.entrypoint==='eval');
      assert.equal((await fixture.harness.store.appendTerminal({authorization:fixture.harness.identity(),record:row})).status,'replayed');
      await assert.rejects(fixture.harness.store.appendTerminal({authorization:fixture.harness.identity(),record:{...row,elapsedMs:row.elapsedMs+1}}));
      assert.equal((await fixture.records()).length,before.length);
    });
    await check('store and expiry-cleanup failures leave the original Ask successful and never replay its provider',async()=>{
      let before=await fixture.records(),calls=fixture.stats().retrievalCalls;
      await native.operatorClient.query('alter table public.retrieval_records disable trigger retrieval_records_terminal_identity');
      try{const response=await fixture.ask();assert.equal(response.status,200);await response.text();await fixture.drain();}
      finally{await native.operatorClient.query('alter table public.retrieval_records enable trigger retrieval_records_terminal_identity');}
      assert.equal((await fixture.records()).length,before.length);assert.equal(fixture.stats().retrievalCalls,calls+1);
      const expired=(await clone(askBase.executionId,{recorded_at:new Date(Date.now()-8*86400000).toISOString()})).rows[0].execution_id;
      await native.operatorClient.query("create function public.t10d2b_fail_record_cleanup() returns trigger language plpgsql as $$ begin raise exception 'fixed metadata cleanup failure'; end; $$");
      await native.operatorClient.query('create trigger t10d2b_fail_record_cleanup before delete on public.retrieval_records for each row execute function public.t10d2b_fail_record_cleanup()');
      before=await fixture.records();calls=fixture.stats().retrievalCalls;
      try{const response=await fixture.ask();assert.equal(response.status,200);await response.text();await fixture.drain();}
      finally{await native.operatorClient.query('drop trigger t10d2b_fail_record_cleanup on public.retrieval_records');await native.operatorClient.query('drop function public.t10d2b_fail_record_cleanup()');}
      assert.equal((await fixture.records()).length,before.length);assert.equal(fixture.stats().retrievalCalls,calls+1);
      await native.operatorClient.query('delete from public.retrieval_records where execution_id=$1::uuid',[expired]);
    });
    await check('persisted rows contain closed metadata only and all real resources are owned by this drill',async()=>{
      const rows=await fixture.records(),raw=(await native.operatorClient.query('select row_to_json(r)::text as value from public.retrieval_records r')).rows.map(row=>row.value).join('');
      assert.doesNotMatch(raw,/PRIVATE_CALLER_RUN_LABEL|Describe the published|Validate the deployment|The deployment follows|rag-api|PRIVATE_FIXED/);
      assert.equal(new Set(rows.map(row=>row.executionId)).size,rows.length);assert.ok(rows.every(row=>row.actorId===native.accounts.alice.principalId));
      report.stats=fixture.stats();report.persistedRows=rows.length;report.entrypoints=[...new Set(rows.map(row=>row.entrypoint))].sort();
      assert.deepEqual(report.entrypoints,['ask','eval','search']);assert.equal(report.stats.externalModelCalled,false);assert.deepEqual(report.stats.httpErrors,[]);
      await native.facts();
    });
  }catch(error){failed++;throw error;}finally{
    try{if(fixture){report.fixtureCleanup=await fixture.close();assert.deepEqual(report.fixtureCleanup,{httpClosed:true,pendingHttp:0,pendingHostTasks:0});assert.equal(await fixture.close(),report.fixtureCleanup);}}
    catch(error){failed++;throw error;}finally{
      try{if(native){report.cleanup=await native.close();assert.equal(report.cleanup.cleanupConfirmed,true);assert.equal(report.cleanup.credentialFilesRemaining,0);}}
      catch(error){failed++;throw error;}finally{
        report.status=failed?'failed':'passed';
        await writeFile(path.join(directory,'entrypoints-result.json'),JSON.stringify(report,null,2));
        await writeFile('.codex-tmp/t10d2b-entrypoints-native-current.json',JSON.stringify({directory,report:path.join(directory,'entrypoints-result.json'),...report},null,2));
      }
    }
  }
});
