import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
const moduleOf=source=>({shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)});
registerHooks({resolve(s,c,next){
 if(s==='next/server')return moduleOf('export function after(){throw new Error("No Next request scope");}');
 if(s==='./postgres-retrieval-record-store')return moduleOf('export class PostgresRetrievalRecordStore{}');
 if(s==='./retrieval-record-database')return moduleOf('export function createRetrievalRecordTransactionRunner(){}');
 try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}
}});
const p=await import('./retrieval-record-execution-context.ts');
const {getRetrievalRecordRuntimeCounters}=await import('./retrieval-record-runtime.ts');
const authorization=Object.freeze({actorId:'11111111-1111-4111-8111-111111111111',tenantId:'tenant-a',corpusId:'corpus-a',role:'viewer',accessMode:'oidc',requestId:'PRIVATE-correlation'});
const config=Object.freeze({source:'active',revision:'7',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)});
const env={RAG_ACCESS_MODE:'oidc',RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_RETRIEVAL_RECORDS_PROFILE:'retrieval-records/v2'};
function fixture(extra={}){const tasks=[],writes=[];let clock=1_796_083_200_000;
 const lifecycle=p.createAskRetrievalRecordLifecycle({correlationRequestId:'PRIVATE-query',startedAt:clock},
 {env,now:()=>clock,elapsedNow:()=>clock,schedule:task=>tasks.push(task),write:async value=>writes.push(value),...extra});
 return{lifecycle,tasks,writes,tick(){clock+=20;},admit(auth=authorization){return p.admitCurrentAskRetrievalRecord({authorization:auth});}};
}
test('Ask pre-registers one safe after task before admission and releases unadmitted paths',async()=>{
 const f=fixture();assert.equal(f.tasks.length,1);let finished=false;const wait=f.tasks[0]().then(()=>{finished=true;});
 await Promise.resolve();assert.equal(finished,false);f.lifecycle.seal({terminal:'succeeded'});await wait;assert.deepEqual(f.writes,[]);
 assert.equal(f.lifecycle.run(()=>f.admit()),null);
});
test('old search profile, non-OIDC and unavailable host never admit Ask',()=>{
 for(const extra of [{env:{...env,RAG_RETRIEVAL_RECORDS_PROFILE:'search-records/v1'}},{env:{...env,RAG_ACCESS_MODE:'local-dev'}},
 {schedule(){throw new Error('PRIVATE-host');}}]){const f=fixture(extra);assert.equal(f.lifecycle.run(()=>f.admit()),null);f.lifecycle.seal({terminal:'failed'});}
});
test('failed host pre-registration increments only the fixed unavailable counter',()=>{
 const before=getRetrievalRecordRuntimeCounters();const f=fixture({schedule(){throw new Error('PRIVATE-host');}});
 assert.equal(f.lifecycle.run(()=>f.admit()),null);f.lifecycle.seal({terminal:'failed'});
 const after=getRetrievalRecordRuntimeCounters();assert.equal(after.unavailable,before.unavailable+1);
 assert.equal(after.scheduled,before.scheduled);assert.equal(after.writeFailed,before.writeFailed);
});
test('Ask has one immutable terminal, scalar observations, real zero/false and no raw fallback',async()=>{
 const f=fixture();let port;
 f.lifecycle.run(()=>{port=f.admit();assert.equal(f.admit(),port);port.setConfig(config);port.setResultCount(0);
 port.observe({kind:'embedding',executed:false});port.observe({kind:'stage',name:'context',state:'empty',elapsedMs:null,inputCount:0,outputCount:0});});
 f.tick();f.lifecycle.seal({terminal:'succeeded'});f.lifecycle.seal({terminal:'failed'});port.setResultCount(100);port.observe({kind:'embedding',executed:true});
 await f.tasks[0]();await f.tasks[0]();assert.equal(f.writes.length,1);const {record}=f.writes[0];
 assert.equal(record.entrypoint,'ask');assert.equal(record.code,'ASK_OK');assert.equal(record.resultCount,0);assert.equal(record.embeddingExecuted,false);
 assert.equal(record.elapsedMs,20);assert.equal(record.configRevision,'7');assert.equal(record.correlationRequestId,null);assert.equal(Object.isFrozen(record),true);
 assert.doesNotMatch(JSON.stringify(record),/PRIVATE|query|answer|evidence|credential|evalRunId/);
});
test('authoritative outer terminal overrides inner interruption and success requires a known context count',async()=>{
 for(const terminal of ['succeeded','failed','timed-out','cancelled']){
  const f=fixture();f.lifecycle.run(()=>{const port=f.admit();port.setResultCount(3);port.observe({kind:'interruption',reason:'timed-out'});});
  f.lifecycle.seal({terminal});await f.tasks[0]();assert.equal(f.writes[0].record.terminal,terminal);
  assert.equal(f.writes[0].record.resultCount,terminal==='succeeded'?3:null);
 }
 const unknown=fixture();unknown.lifecycle.run(()=>unknown.admit());unknown.lifecycle.seal({terminal:'succeeded'});await unknown.tasks[0]();assert.deepEqual(unknown.writes,[]);
});
test('late async admission after cancellation cannot create a row and write errors stay isolated',async()=>{
 const f=fixture({write:async()=>{throw new Error('PRIVATE-password');}});let late;
 f.lifecycle.run(()=>{const port=f.admit();port.setResultCount(1);late=()=>{assert.equal(f.admit(),null);port.setConfig(config);};});
 f.lifecycle.seal({terminal:'cancelled'});f.lifecycle.run(late);await f.tasks[0]();
 const absent=fixture();let resolve;const pending=absent.lifecycle.run(()=>new Promise(r=>{resolve=()=>r(absent.admit());}));
 absent.lifecycle.seal({terminal:'timed-out'});resolve();assert.equal(await pending,null);await absent.tasks[0]();assert.deepEqual(absent.writes,[]);
});
test('parallel Ask contexts and nested internal admission keep their original identity',async()=>{
 const a=fixture(),b=fixture();let release;const ready=new Promise(r=>{release=r;});
 const work=a.lifecycle.run(async()=>{await ready;const port=a.admit();port.setResultCount(1);assert.equal(a.admit({...authorization,corpusId:'other'}),null);});
 b.lifecycle.run(()=>{b.admit().setResultCount(0);});release();await work;
 a.lifecycle.seal({terminal:'succeeded'});b.lifecycle.seal({terminal:'succeeded'});await Promise.all([a.tasks[0](),b.tasks[0]()]);
 assert.notEqual(a.writes[0].record.executionId,b.writes[0].record.executionId);assert.equal(a.writes[0].record.resultCount,1);assert.equal(b.writes[0].record.resultCount,0);
});
test('server-owned eval run binds two actual Ask samples once each; copied run handles cannot forge authority',async()=>{
 const run=p.createEvalRetrievalRecordRun();assert.match(run.runId,/^[0-9a-f-]{36}$/);assert.equal(Object.isFrozen(run),true);
 assert.throws(()=>p.withEvalRetrievalRecordRun({...run},()=>assert.fail('forged run executed')));
 const facts=[];
 await p.withEvalRetrievalRecordRun(run,async()=>{
  for(let index=0;index<2;index++)await p.withAuthorizedEvalRetrievalRecordSample({authorization,knowledgeConfig:config},async()=>{
   const f=fixture();f.lifecycle.run(()=>{const port=f.admit();port.setConfig(config);port.setResultCount(index);});f.lifecycle.seal({terminal:'succeeded'});await f.tasks[0]();facts.push(f.writes[0].record);
  });
 });
 assert.deepEqual(facts.map(r=>r.entrypoint),['eval','eval']);assert.deepEqual(facts.map(r=>r.evalRunId),[run.runId,run.runId]);assert.notEqual(facts[0].executionId,facts[1].executionId);
 const ordinary=fixture();ordinary.lifecycle.run(()=>ordinary.admit().setResultCount(0));ordinary.lifecycle.seal({terminal:'succeeded'});await ordinary.tasks[0]();assert.equal(ordinary.writes[0].record.entrypoint,'ask');
});
test('eval admission checks the actual Ask principal, credential and pinned configuration',async()=>{
 for(const change of ['actor','credential','config']){
  const run=p.createEvalRetrievalRecordRun();await p.withAuthorizedEvalRetrievalRecordSample({authorization,knowledgeConfig:config,fallbackRun:run},async()=>{
   const f=fixture();f.lifecycle.run(()=>{const port=f.admit(change==='actor'?{...authorization,actorId:'22222222-2222-4222-8222-222222222222'}:
    change==='credential'?{...authorization,apiCredentialId:'22222222-2222-4222-8222-222222222222'}:authorization);
    if(change==='config'){assert.ok(port);port.setConfig({...config,revision:'8'});port.setResultCount(1);}else assert.equal(port,null);});
   f.lifecycle.seal({terminal:'succeeded'});await f.tasks[0]();assert.deepEqual(f.writes,[]);
  });
 }
});
test('eval post-validation failures never rewrite an already sealed sample',async()=>{
 const run=p.createEvalRetrievalRecordRun();let f;
 await assert.rejects(p.withAuthorizedEvalRetrievalRecordSample({authorization,knowledgeConfig:config,fallbackRun:run},async()=>{
  f=fixture();f.lifecycle.run(()=>{const port=f.admit();port.setConfig(config);port.setResultCount(1);});f.lifecycle.seal({terminal:'succeeded'});
  throw new Error('quality check failed');
 }));
 f.lifecycle.seal({terminal:'failed'});await f.tasks[0]();assert.equal(f.writes.length,1);assert.equal(f.writes[0].record.code,'EVAL_OK');
});
test('expired eval contexts cannot lend eval authority to escaped later tasks',async()=>{
 const run=p.createEvalRetrievalRecordRun();let late,release;const delayed=new Promise(r=>{release=r;});
 await p.withAuthorizedEvalRetrievalRecordSample({authorization,knowledgeConfig:config,fallbackRun:run},async()=>{
  late=delayed.then(async()=>{const f=fixture();f.lifecycle.run(()=>{const port=f.admit();port.setResultCount(0);});f.lifecycle.seal({terminal:'succeeded'});await f.tasks[0]();return f.writes[0].record;});
 });release();assert.equal((await late).entrypoint,'ask');
});
