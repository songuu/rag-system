import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startKnowledgeRoleBrowserFixture,isFixtureStopMessage,publicFixtureFailure} from './knowledge-role-browser-fixture.mjs';
import {createRetrievalRecordsHarness} from './retrieval-records-fixture.mjs';

const ACCOUNTS=['alice','bob','member','viewer'],CORPORA=['corpus-a','corpus-b'];
function plain(value){assert.ok(value&&typeof value==='object'&&!Array.isArray(value));assert.ok([Object.prototype,null].includes(Object.getPrototypeOf(value)));return value;}
function keys(value,allowed){
 const actual=Reflect.ownKeys(value);assert.ok(actual.every(key=>typeof key==='string'&&allowed.includes(key)));
 for(const name of actual){const descriptor=Object.getOwnPropertyDescriptor(value,name);assert.ok(descriptor&&'value' in descriptor);}
}
export function validateRetrievalRecordsBrowserOptions(value,env=process.env){
 const input=plain(value);keys(input,['runName']);assert.deepEqual(Object.keys(input),['runName']);
 assert.equal(env.RAG_RETRIEVAL_RECORDS_BROWSER_ALLOW_LOCAL_DRILL,'1');
 assert.equal(env.RAG_RETRIEVAL_RECORDS_BROWSER_DATABASE_URL,undefined);assert.equal(env.RAG_RETRIEVAL_RECORDS_BROWSER_DSN,undefined);
 assert.match(input.runName,/^t10c2-browser-t10d2[ab][a-z0-9]+$/);return {runName:input.runName};
}
export function parseRetrievalRecordsBrowserControl(value){
 const input=plain(value),allowed={mode:['action','mode'],drain:['action'],pause:['action','paused'],available:['action','available'],seed:['action','account','corpusId','count']};
 const action=Object.getOwnPropertyDescriptor(input,'action');assert.ok(action&&'value' in action&&typeof action.value==='string'&&Object.hasOwn(allowed,action.value));
 keys(input,allowed[action.value]);assert.deepEqual(Object.keys(input).sort(),[...allowed[action.value]].sort());
 if(input.action==='mode')assert.ok(['success','failed','timed-out','cancelled'].includes(input.mode));
 if(input.action==='pause')assert.equal(typeof input.paused,'boolean');if(input.action==='available')assert.equal(typeof input.available,'boolean');
 if(input.action==='seed'){assert.ok(ACCOUNTS.includes(input.account));assert.ok(CORPORA.includes(input.corpusId));assert.ok(Number.isSafeInteger(input.count)&&input.count>=1&&input.count<=30);}
 return structuredClone(input);
}

/** Real record HTTP/authorization/terminal/database composition, with fixed retrieval only. */
export async function createNativeRetrievalRecordsDelegate({native,configStore,env,publicUrl}){
 const harness=await createRetrievalRecordsHarness({native,configStore,env:{...env,RAG_RETRIEVAL_RECORDS_PROFILE:'retrieval-records/v2'},publicUrl});
 let paused=false,available=true,closed=false;
 const requests=[],controls=[];
 const profile=value=>{available=value;harness.env.RAG_RETRIEVAL_RECORDS_PROFILE=value?'retrieval-records/v2':'disabled-browser-fixture';process.env.RAG_RETRIEVAL_RECORDS_PROFILE=harness.env.RAG_RETRIEVAL_RECORDS_PROFILE;};
 async function handle(request){
  assert.ok(!closed);const response=await harness.handle(request);assert.ok(response instanceof Response);
  const url=new URL(request.url);assert.ok(requests.length<1000);
  requests.push({path:url.pathname,method:request.method,status:response.status,focus:url.searchParams.has('focusExecutionId'),
   cursor:url.searchParams.has('cursor'),executionId:response.headers.get('x-rag-retrieval-execution-id'),state:response.headers.get('x-rag-retrieval-record-state')});
  return response;
 }
 async function control(raw){
  const input=parseRetrievalRecordsBrowserControl(raw);controls.push(input.action);
  if(input.action==='mode')harness.setMode(input.mode);
  if(input.action==='pause')paused=input.paused;if(input.action==='available')profile(input.available);
  if(input.action==='drain')await harness.drain();
  if(input.action==='seed'){
   assert.equal(available,true);const knowledge=await harness.resolveKnowledge({tenantId:native.scope.tenantId,corpusId:input.corpusId});
   const ids=[],evalRunId=randomUUID();
   for(let index=0;index<input.count;index++){
    const executionId=randomUUID(),endedAt=new Date(Date.now()-1000-index).toISOString(),authorization=harness.identity(input.account,input.corpusId);
    const entrypoint=['search','ask','eval'][index%3];
    await harness.store.appendTerminal({authorization,record:{executionId,correlationRequestId:null,entrypoint,...(entrypoint==='eval'?{evalRunId}:{}),actorId:authorization.actorId,
     tenantId:authorization.tenantId,corpusId:authorization.corpusId,configSource:knowledge.source,configRevision:knowledge.revision,
     configDigest:knowledge.configDigest,indexFingerprint:knowledge.indexFingerprint,startedAt:endedAt,endedAt,elapsedMs:0,terminal:'succeeded',code:entrypoint==='search'?'SEARCH_OK':entrypoint==='ask'?'ASK_OK':'EVAL_OK',
     resultCount:0,embeddingExecuted:false,stages:[]}});ids.push(executionId);
   }
   return {updated:true,executionIds:ids};
  }
  return {updated:true};
 }
 async function stats(){
  const rows=(await native.operatorClient.query('select actor_id,tenant_id,corpus_id,count(*)::integer as count from public.retrieval_records group by actor_id,tenant_id,corpus_id order by actor_id,tenant_id,corpus_id limit 20')).rows;
  return {...harness.stats(),profile:'t10d2b-native-record-browser/v2',available,paused,requests:[...requests],controlActions:[...controls],counts:rows};
 }
 return {handle,control,stats,drain:async()=>{if(!paused)await harness.drain();},close:async()=>{if(!closed){await harness.close();closed=true;}}};
}

export async function startRetrievalRecordsBrowserFixture(options){
 const checked=validateRetrievalRecordsBrowserOptions(options);
 return startKnowledgeRoleBrowserFixture({...checked,createRetrievalRecords:createNativeRetrievalRecordsDelegate});
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 let fixture,stopRequested=false;
 const stop=()=>{stopRequested=true;if(fixture)void fixture.close().catch(()=>{process.exitCode=1;});};
 process.once('SIGTERM',stop);process.once('SIGINT',stop);process.once('disconnect',stop);
 process.on('message',message=>{if(process.connected===true&&typeof process.send==='function'&&isFixtureStopMessage(message))stop();});process.channel?.unref();
 try{fixture=await startRetrievalRecordsBrowserFixture({runName:process.argv[2]});if(stopRequested)await fixture.close();}
 catch{console.error(JSON.stringify(publicFixtureFailure().body));process.exitCode=1;}
}
