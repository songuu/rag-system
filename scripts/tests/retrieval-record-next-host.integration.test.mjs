import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
const enabled=process.env.RAG_RETRIEVAL_RECORDS_NEXT_ALLOW_LOCAL_DRILL==='1';
test('actual Next host runs the pre-registered terminal after for JSON, SSE and disconnect',{
 skip:!enabled&&'Explicit isolated Next lifecycle drill required.',timeout:180_000,
},async()=>{
 await mkdir('.codex-tmp',{recursive:true});const directory=await mkdtemp(path.resolve('.codex-tmp/t10d2b-next-'));
 const report={profile:'t10d2b-next-after/v1',status:'running',checks:[],externalModelCalled:false,productionDatabaseUsed:false,
  boundary:'Isolated built Next production host, actual executor/context/runtime; fixed scalar authorization and file sink; native PG is a separate drill.'};
 let host,primary;
 try{
  const {startRetrievalRecordNextHost}=await import('./retrieval-record-next-host.mjs');host=await startRetrievalRecordNextHost({directory});
  const check=async(name,work)=>{await work();report.checks.push(name);};
  await check('JSON terminal writes once after response and caller fields cannot select eval',async()=>{
   const response=await host.ask('success',{headers:{'x-rag-entrypoint':'eval','x-rag-eval-run-id':'11111111-1111-4111-8111-111111111111'}});
   assert.equal(response.status,200);assert.equal((await response.json()).success,true);const facts=await host.waitForRows(1);
   assert.equal(facts.rows[0].entrypoint,'ask');assert.equal(facts.rows[0].code,'ASK_OK');assert.equal(facts.rows[0].resultCount,0);
  });
  await check('SSE terminal is selected after parsing; status does not create a row',async()=>{
   const response=await host.ask('delayed',{sse:true});const reader=response.body.getReader();const first=await reader.read();
   assert.match(new TextDecoder().decode(first.value),/event: status/);assert.equal((await host.facts()).rows.length,1);
   let text='';for(;;){const part=await reader.read();if(part.done)break;text+=new TextDecoder().decode(part.value);}reader.releaseLock();
   assert.match(text,/event: result/);const facts=await host.waitForRows(2);assert.equal(facts.rows[1].terminal,'succeeded');
  });
  await check('SSE parse failure records failed rather than internal success',async()=>{
   const response=await host.ask('invalid',{sse:true});assert.match(await response.text(),/ASK_RESPONSE_INVALID/);
   const facts=await host.waitForRows(3);assert.equal(facts.rows[2].code,'ASK_FAILED');assert.equal(facts.rows[2].resultCount,null);
  });
  await check('disconnect and late completion never produce a second or successful terminal',async()=>{
   const response=await host.ask('delayed',{sse:true}),reader=response.body.getReader();await reader.read();await reader.cancel();reader.releaseLock();
   const facts=await host.waitForRows(4);assert.equal(facts.rows[3].terminal,'cancelled');
   await new Promise(r=>setTimeout(r,400));assert.equal((await host.facts()).rows.length,4);
  });
  await check('total deadline records timeout while a late fixed executor cannot revise it',async()=>{
   const response=await host.ask('timeout',{sse:true});assert.match(await response.text(),/RAG_REQUEST_TIMEOUT/);
   const facts=await host.waitForRows(5);assert.equal(facts.rows[4].code,'ASK_TIMEOUT');await new Promise(r=>setTimeout(r,400));assert.equal((await host.facts()).rows.length,5);
  });
  await check('unadmitted direct paths release after and failed writes leave successful response unchanged',async()=>{
   const direct=await host.ask('direct');assert.equal(direct.status,200);await direct.json();
   const failed=await host.ask('writefail');assert.equal(failed.status,200);assert.equal((await failed.json()).success,true);
   const facts=await host.waitForCounter('writeFailed',1);assert.equal(facts.rows.length,5);assert.equal(facts.counters.writeSucceeded,5);
   assert.equal(new Set(facts.rows.map(r=>r.executionId)).size,5);assert.doesNotMatch(JSON.stringify(facts.rows),/PRIVATE|FIXED_ANSWER|evalRunId/);
   report.rows=facts.rows.map(({executionId,entrypoint,terminal,code})=>({executionId,entrypoint,terminal,code}));report.counters=facts.counters;
  });
  report.status='passed';
 }catch(error){primary=error;report.status='failed';report.failure=error.code??'ASSERTION_FAILED';}
 finally{try{report.cleanup=await host?.close();}catch(error){primary??=error;report.status='failed';}await writeFile(path.join(directory,'next-after-result.json'),JSON.stringify(report,null,2)+'\n');}
 if(primary)throw primary;
});
