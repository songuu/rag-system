import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;}}});
const {PostgresRetrievalRecordStore,RETRIEVAL_RECORD_APP_CAPABILITY_SQL}=await import('./postgres-retrieval-record-store.ts');
const {encodeRetrievalRecordCursor}=await import('./retrieval-record.ts');
const env={NODE_ENV:'production',RAG_ACCESS_MODE:'oidc',RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_RETRIEVAL_RECORDS_PROFILE:'search-records/v1'};
const authorization={actorId:'11111111-1111-4111-8111-111111111111',tenantId:'tenant-a',corpusId:'corpus-a',role:'viewer',accessMode:'oidc',requestId:'request-1'};
function record(change={}){return{executionId:'22222222-2222-4222-8222-222222222222',correlationRequestId:null,entrypoint:'search',actorId:authorization.actorId,tenantId:'tenant-a',corpusId:'corpus-a',configSource:'active',configRevision:'1',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64),startedAt:'2026-12-01T00:00:00.000Z',endedAt:'2026-12-01T00:00:00.001Z',elapsedMs:1,terminal:'succeeded',code:'SEARCH_OK',resultCount:0,embeddingExecuted:false,stages:[{name:'dense',state:'empty',elapsedMs:0,inputCount:null,outputCount:0}],...change};}
function row(value){return{execution_id:value.executionId,correlation_request_id:value.correlationRequestId,entrypoint:value.entrypoint,eval_run_id:value.evalRunId??null,actor_id:value.actorId,tenant_id:value.tenantId,corpus_id:value.corpusId,config_source:value.configSource,config_revision:value.configRevision,config_digest:value.configDigest,index_fingerprint:value.indexFingerprint,started_at:new Date(value.startedAt),ended_at:new Date(value.endedAt),elapsed_ms:value.elapsedMs,terminal:value.terminal,code:value.code,result_count:value.resultCount,embedding_executed:value.embeddingExecuted,stage_names:value.stages.map(s=>s.name),stage_states:value.stages.map(s=>s.state),stage_elapsed_ms:value.stages.map(s=>s.elapsedMs),stage_input_counts:value.stages.map(s=>s.inputCount),stage_output_counts:value.stages.map(s=>s.outputCount)};}
function fixture(options={}){const calls=[];let existing=options.existing;const tx={async query(sql,values=[]){calls.push({sql,values});if(sql.includes('rag_lock_ingestion_authorization'))return{rows:options.deny?[]:[{workspace_role:'owner',knowledge_role:'viewer',credential_role:'owner'}]};if(sql.includes('as retrieval_records_ready'))return{rows:[{retrieval_records_ready:options.ready??true}]};if(sql.startsWith('select')&&sql.includes('offset 1000 limit 1'))return{rows:options.overflow?[{execution_id:record().executionId}]:[]};if(sql.startsWith('select')&&sql.includes('execution_id=$4'))return{rows:existing?[row(existing)]:[]};if(sql.startsWith('select')&&sql.includes('public.retrieval_records'))return{rows:(options.rows??[]).map(row)};if(sql.startsWith('insert')){existing=options.insertConflict??record();return{rows:options.insertConflict?[]:[{execution_id:existing.executionId}],rowCount:options.insertConflict?0:1};}return{rows:[],rowCount:0};}};const run=async(kind,work)=>{calls.push({sql:'BEGIN '+kind});try{const result=await work(tx);calls.push({sql:'COMMIT'});return result;}catch(error){calls.push({sql:'ROLLBACK'});throw error;}};return{calls,store:new PostgresRetrievalRecordStore(run,{env:options.env??env})};}
test('safe terminal append preserves null/zero, locks current query actor and bounds metadata pruning',async()=>{const f=fixture();assert.deepEqual(await f.store.appendTerminal({authorization,record:record()}),{status:'recorded',executionId:record().executionId});const auth=f.calls.findIndex(c=>c.sql.includes('rag_lock_ingestion_authorization')),lock=f.calls.findIndex(c=>c.sql.includes('pg_advisory_xact_lock')),insert=f.calls.findIndex(c=>c.sql.startsWith('insert'));assert.ok(auth<lock&&lock<insert);assert.ok(f.calls.filter(c=>c.sql.startsWith('delete')).every(c=>c.sql.includes('public.retrieval_records')&&/limit/i.test(c.sql)));const values=f.calls[insert].values;assert.ok(values.some(v=>Array.isArray(v)&&v.length===1&&v[0]===null));assert.ok(values.some(v=>Array.isArray(v)&&v.length===1&&v[0]===0));assert.equal(f.calls.at(-1).sql,'COMMIT');});
test('an exact execution replay is immutable and a conflicting terminal is rejected',async()=>{const same=record();const f=fixture({existing:same});assert.equal((await f.store.appendTerminal({authorization,record:same})).status,'replayed');assert.ok(!f.calls.some(c=>c.sql.startsWith('insert')));const changed=fixture({existing:same});await assert.rejects(changed.store.appendTerminal({authorization,record:record({elapsedMs:2})}));assert.ok(!changed.calls.some(c=>/^(insert|update)/.test(c.sql)));});
test('correlation UUID is not a deduplication key or persisted authorization secret',async()=>{const f=fixture();await f.store.appendTerminal({authorization:{...authorization,apiCredentialId:'33333333-3333-4333-8333-333333333333'},record:record({correlationRequestId:'44444444-4444-4444-8444-444444444444'})});const insert=f.calls.find(c=>c.sql.startsWith('insert'));assert.doesNotMatch(insert.sql,/credential|request_json|response_json|query|payload|token/i);assert.ok(!insert.values.includes('33333333-3333-4333-8333-333333333333'));assert.match(insert.sql,/on conflict \(execution_id\) do nothing/);});
test('raw fields, wrong owner and unsupported profiles fail before persistence',async()=>{for(const value of [record({query:'PRIVATE_QUERY'}),record({actorId:'55555555-5555-4555-8555-555555555555'}),record({correlationRequestId:'PRIVATE_HEADER'})]){const f=fixture();await assert.rejects(f.store.appendTerminal({authorization,record:value}));assert.equal(f.calls.length,0);}let touched=false;const store=new PostgresRetrievalRecordStore(async()=>{touched=true;},{env:{...env,RAG_RETRIEVAL_RECORDS_PROFILE:''}});await assert.rejects(store.listOwn({authorization}));assert.equal(touched,false);});
test('revoked ACL denies both reads and writes before touching record rows',async()=>{for(const method of ['read','write']){const f=fixture({deny:true});await assert.rejects(method==='read'?f.store.listOwn({authorization}):f.store.appendTerminal({authorization,record:record()}),error=>error.code==='RAG_CAPABILITY_FORBIDDEN');assert.ok(f.calls.every(c=>!c.sql.includes('public.retrieval_records')));}});
test('pagination filters expired rows in SQL and binds the owner with stable millisecond positions',async()=>{const a=record({executionId:'44444444-4444-4444-8444-444444444444'}),b=record();const f=fixture({rows:[a,b]});const page=await f.store.listOwn({authorization,pageSize:1});assert.equal(page.records[0].endedAt,a.endedAt);assert.equal(page.records[0].stages[0].inputCount,null);assert.equal(page.records[0].stages[0].outputCount,0);assert.equal(page.hasMore,true);assert.equal(page.nextCursor,encodeRetrievalRecordCursor(authorization,1,{endedAt:a.endedAt,executionId:a.executionId}));const query=f.calls.find(c=>c.sql.startsWith('select')&&c.sql.includes('public.retrieval_records'));assert.match(query.sql,/expires_at>clock_timestamp\(\)/);assert.deepEqual(query.values.slice(0,3),[authorization.actorId,'tenant-a','corpus-a']);assert.equal(query.values.at(-1),2);assert.doesNotMatch(query.sql,/select \*/);});
test('foreign or malformed database projection is unavailable instead of empty or leaked',async()=>{const f=fixture({rows:[record({corpusId:'corpus-b'})]});await assert.rejects(f.store.listOwn({authorization}),error=>error.code==='RETRIEVAL_RECORDS_UNAVAILABLE');const broken=fixture({rows:[record()]});broken.calls.length=0;await assert.rejects(broken.store.listOwn({authorization,cursor:encodeRetrievalRecordCursor({...authorization,tenantId:'other'},20,{endedAt:record().endedAt,executionId:record().executionId})}));assert.equal(broken.calls.length,0);});
test('focus verification remains own-scope and cannot be combined with a cursor',async()=>{const f=fixture({existing:record()});const page=await f.store.listOwn({authorization,focusExecutionId:record().executionId});assert.deepEqual(page.focus,{executionId:record().executionId,state:'observed'});assert.equal(f.calls.filter(c=>c.sql.startsWith('select')&&c.sql.includes(' from public.retrieval_records')).length,1);const missing=fixture();assert.equal((await missing.store.listOwn({authorization,focusExecutionId:record().executionId})).focus.state,'not-observed');await assert.rejects(f.store.listOwn({authorization,focusExecutionId:record().executionId,cursor:'anything'}));});
test('unavailable schema, trigger or append permissions cannot masquerade as an empty ready list',async()=>{for(const method of ['read','write']){const f=fixture({ready:false});await assert.rejects(method==='read'?f.store.listOwn({authorization}):f.store.appendTerminal({authorization,record:record()}),error=>error.code==='RETRIEVAL_RECORDS_UNAVAILABLE');assert.ok(!f.calls.some(c=>/^(insert|delete)/.test(c.sql)));assert.equal(f.calls.at(-1).sql,'ROLLBACK');}});
test('excess beyond the bounded repair batch rolls back every metadata change',async()=>{const f=fixture({overflow:true});await assert.rejects(f.store.appendTerminal({authorization,record:record()}),error=>error.code==='RETRIEVAL_RECORDS_UNAVAILABLE');assert.ok(f.calls.some(c=>c.sql.startsWith('delete')&&c.sql.includes('limit 1001')));assert.equal(f.calls.at(-1).sql,'ROLLBACK');assert.ok(!f.calls.some(c=>c.sql==='COMMIT'));});

test('search-only profile rejects Ask/eval appends before opening a transaction',async()=>{
 for(const entrypoint of ['ask','eval']){
  const f=fixture();
  await assert.rejects(f.store.appendTerminal({authorization,record:record({entrypoint,code:entrypoint.toUpperCase()+'_OK',
   ...(entrypoint==='eval'?{evalRunId:authorization.actorId}:{})})}),error=>error.code==='RETRIEVAL_RECORDS_UNAVAILABLE');
  assert.equal(f.calls.length,0);
 }
});

test('v2 persists only the nullable run UUID addition and deduplicates immutable eval terminals',async()=>{
 const expanded={...env,RAG_RETRIEVAL_RECORDS_PROFILE:'retrieval-records/v2'};
 const sample=record({entrypoint:'eval',code:'EVAL_OK',evalRunId:authorization.actorId});
 const f=fixture({env:expanded});
 assert.equal((await f.store.appendTerminal({authorization,record:sample})).status,'recorded');
 const insert=f.calls.find(c=>c.sql.startsWith('insert'));
 assert.match(insert.sql,/eval_run_id/); assert.equal(insert.values.at(-1),sample.evalRunId);
 assert.doesNotMatch(insert.sql,/case_id|query|prompt|model_output|answer|payload/i);
 const same=fixture({existing:sample,env:expanded});
 assert.equal((await same.store.appendTerminal({authorization,record:sample})).status,'replayed');
 const conflict=fixture({existing:sample,env:expanded});
 await assert.rejects(conflict.store.appendTerminal({authorization,record:{...sample,evalRunId:'33333333-3333-4333-8333-333333333333'}}));
 assert.ok(!conflict.calls.some(c=>c.sql.startsWith('insert')));
});

test('v1 reads upgraded own history but never synthesizes a run ID onto original search or Ask rows',async()=>{
 const samples=[record({entrypoint:'eval',code:'EVAL_OK',evalRunId:authorization.actorId,executionId:'44444444-4444-4444-8444-444444444444'}),
  record({entrypoint:'ask',code:'ASK_OK',executionId:'33333333-3333-4333-8333-333333333333'}),record()];
 const page=await fixture({rows:samples}).store.listOwn({authorization});
 assert.deepEqual(page.records.map(r=>r.entrypoint),['eval','ask','search']);
 assert.equal(page.records[0].evalRunId,authorization.actorId);
 assert.ok(page.records.slice(1).every(r=>!Object.hasOwn(r,'evalRunId')));
});

test('schema capability requires the exact upgraded projection and validated entrypoint/run constraints',()=>{
 assert.match(RETRIEVAL_RECORD_APP_CAPABILITY_SQL,/not a\.attisdropped\)=25/);
 assert.match(RETRIEVAL_RECORD_APP_CAPABILITY_SQL,/\('eval_run_id','uuid',true\)/);
 assert.match(RETRIEVAL_RECORD_APP_CAPABILITY_SQL,/retrieval_records_entrypoint/);
 assert.match(RETRIEVAL_RECORD_APP_CAPABILITY_SQL,/retrieval_records_eval_run/);
 assert.match(RETRIEVAL_RECORD_APP_CAPABILITY_SQL,/\)\)=5/);
});
