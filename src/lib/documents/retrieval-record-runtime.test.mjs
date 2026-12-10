import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
const asModule=source=>({shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)});
registerHooks({resolve(s,c,next){
  if(s==='next/server')return asModule('export function after(){throw new Error("No Next request scope");}');
  if(s==='./postgres-retrieval-record-store')return asModule('export class PostgresRetrievalRecordStore{}');
  if(s==='./retrieval-record-database')return asModule('export function createRetrievalRecordTransactionRunner(){}');
  try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}
}});
const p=await import('./retrieval-record-runtime.ts');
const authorization={actorId:'11111111-1111-4111-8111-111111111111',tenantId:'tenant-a',corpusId:'corpus-a',role:'viewer',accessMode:'oidc',requestId:'ignored',apiCredentialId:'22222222-2222-4222-8222-222222222222'};
const env={RAG_ACCESS_MODE:'oidc',RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_RETRIEVAL_RECORDS_PROFILE:'search-records/v1'};
function fixture(extra={}){const scheduled=[],writes=[];let now=1_796_083_200_000;
 const execution=p.admitSearchRetrievalRecord({authorization,correlationRequestId:'arbitrary-PRIVATE-query',startedAt:now},{env,now:()=>now,elapsedNow:()=>now,schedule:callback=>scheduled.push(callback),write:async input=>writes.push(input),...extra});
 return{execution,scheduled,writes,tick(){now+=15;}};
}
test('admission requires the explicit production profile and OIDC principal',()=>{
 assert.equal(fixture({env:{...env,RAG_RETRIEVAL_RECORDS_PROFILE:''}}).execution,null);
 assert.equal(p.admitSearchRetrievalRecord({authorization:{...authorization,accessMode:'local-dev'},startedAt:Date.now()},{env}),null);
});
test('terminal is sealed once and after receives only a closed immutable DTO and transient authorization',async()=>{
 const f=fixture();f.execution.observe({kind:'embedding',executed:false});f.execution.observe({kind:'stage',name:'dense',state:'empty',elapsedMs:null,inputCount:0,outputCount:0});f.tick();
 const status=f.execution.seal({succeeded:true,resultCount:0,failureCode:'SEARCH_FAILED'});
 assert.equal(status.state,'scheduled');assert.match(status.executionId,/^[a-f0-9-]{36}$/);assert.equal(f.writes.length,0);assert.equal(f.scheduled.length,1);
 f.execution.observe({kind:'embedding',executed:true});assert.deepEqual(f.execution.seal({succeeded:false,resultCount:null,failureCode:'SEARCH_FAILED'}),status);
 await f.scheduled[0]();await f.scheduled[0]();assert.equal(f.writes.length,1);
 const {record,authorization:auth}=f.writes[0];assert.equal(record.correlationRequestId,null);assert.equal(record.terminal,'succeeded');assert.equal(record.resultCount,0);assert.equal(record.embeddingExecuted,false);assert.equal(record.elapsedMs,15);
 assert.deepEqual(record.stages,[{name:'dense',state:'empty',elapsedMs:null,inputCount:0,outputCount:0}]);
 assert.equal('role'in record,false);assert.equal('apiCredentialId'in record,false);assert.equal(auth.apiCredentialId,authorization.apiCredentialId);
 assert.doesNotMatch(JSON.stringify(record),/PRIVATE|query|token|credential|requestId/);assert.equal(Object.isFrozen(record),true);
});
test('first interruption wins over a late successful search and failed writes do not reject after',async()=>{
 const f=fixture({write:async()=>{throw new Error('PRIVATE_DSN');}});f.execution.observe({kind:'interruption',reason:'timed-out'});f.execution.observe({kind:'interruption',reason:'cancelled'});
 assert.equal(f.execution.seal({succeeded:true,resultCount:5,failureCode:'SEARCH_FAILED'}).state,'scheduled');
 await f.scheduled[0]();assert.equal(p.getRetrievalRecordRuntimeCounters().writeFailed>=1,true);
});
test('an unavailable after scheduler never reports committed or delays retrieval',()=>{
 const f=fixture({schedule(){throw new Error('PRIVATE_HOST');}});
 assert.equal(f.execution.seal({succeeded:false,resultCount:null,failureCode:'SEARCH_CONFIGURATION_UNAVAILABLE'}).state,'unavailable');
 assert.equal(f.writes.length,0);
});
test('wall-clock jumps do not become elapsed duration and backwards timestamps fail closed',async()=>{
 let elapsed=10,clock=1_796_083_200_000;const writes=[],scheduled=[];
 const make=()=>p.admitSearchRetrievalRecord({authorization,startedAt:clock},{env,now:()=>clock,elapsedNow:()=>elapsed,schedule:callback=>scheduled.push(callback),write:async input=>writes.push(input)});
 const forward=make();clock+=900_000;elapsed+=25;
 assert.equal(forward.seal({succeeded:true,resultCount:0,failureCode:'SEARCH_FAILED'}).state,'scheduled');await scheduled[0]();
 assert.equal(writes[0].record.elapsedMs,25);assert.equal(Date.parse(writes[0].record.endedAt)-Date.parse(writes[0].record.startedAt),900_000);
 const backwards=make();clock-=100;elapsed+=2;
 assert.equal(backwards.seal({succeeded:true,resultCount:0,failureCode:'SEARCH_FAILED'}).state,'unavailable');assert.equal(scheduled.length,1);
});
