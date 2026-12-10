import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay,setImmediate as yieldToIO} from 'node:timers/promises';
import {createCorpusQueryModelOracle} from './test-fixtures/corpus-query-sdk-drill.mjs';

const evidence='资料提供了 corpus 的检索说明。[1]';
function assertChat(value,model){
 assert.equal(value.model,model);assert.deepEqual(value.message,{role:'assistant',content:evidence});
 assert.equal(new Date(value.created_at).toISOString(),value.created_at);assert.equal(value.done,true);assert.equal(value.done_reason,'stop');
 assert.equal(value.prompt_eval_count,12);assert.equal(value.eval_count,8);assert.equal(value.total_duration,1);
}
const chatBody=stream=>JSON.stringify({model:'llama3.1',messages:[{role:'user',content:'本地固定 oracle 协议验收'}],stream});

test('local corpus model oracle preserves metadata and both fixed chat response formats',{timeout:20000},async()=>{
 const local=await createCorpusQueryModelOracle();
 try{
  const tags=await fetch(local.base+'/api/tags',{signal:AbortSignal.timeout(5000)});assert.equal(tags.status,200);
  assert.deepEqual(await tags.json(),{models:[{name:'llama3.1:latest',digest:'a'.repeat(64)},{name:local.embeddingName,digest:'b'.repeat(64)}]});
  const version=await fetch(local.base+'/api/version',{signal:AbortSignal.timeout(5000)});assert.equal(version.status,200);assert.deepEqual(await version.json(),{version:'0.15.1'});assert.equal(local.version,'0.15.1');
  const show=await fetch(local.base+'/api/show',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'llama3.1'}),signal:AbortSignal.timeout(5000)});
  assert.equal(show.status,200);assert.deepEqual(await show.json(),{capabilities:['completion'],details:{family:'llama'}});
  const chat=await fetch(local.base+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:chatBody(false),signal:AbortSignal.timeout(5000)});
  assert.equal(chat.status,200);assert.match(chat.headers.get('content-type'),/^application\/json/);assertChat(await chat.json(),'llama3.1');
  const streamed=await fetch(local.base+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:chatBody(true),signal:AbortSignal.timeout(5000)});
  assert.equal(streamed.status,200);assert.match(streamed.headers.get('content-type'),/^application\/x-ndjson/);
  const text=await streamed.text();assert.ok(text.endsWith('\n'));const lines=text.trimEnd().split('\n');assert.equal(lines.length,1);assertChat(JSON.parse(lines[0]),'llama3.1');
  assert.equal(local.counts.chat,2);assert.equal(local.counts.embedding,0);
 }finally{await local.close();}
});

test('first corpus oracle chat survives the pooled connection idle timer boundary',{timeout:20000},async t=>{
 const defaults=createServer(),idleMs=defaults.keepAliveTimeout,bufferMs=defaults.keepAliveTimeoutBuffer??0;
 const blockedMs=Math.max(7100,idleMs+bufferMs+1100);assert.ok(blockedMs<15000,'The controlled idle boundary must fit the local test budget.');
 const local=await createCorpusQueryModelOracle();let attempts=0;
 try{
  // The helper consumes its own readiness metadata response through EOF.
  assert.ok(local.counts.metadata>=1);assert.equal(local.counts.chat,0);assert.equal(local.counts.embedding,0);
  await delay(100);
  // Reproduce delayed idle callbacks after long fixture work without busy-waiting.
  assert.equal(Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,blockedMs),'timed-out');await yieldToIO();
  attempts++;
  const response=await fetch(local.base+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:chatBody(false),signal:AbortSignal.timeout(5000)});
  assert.equal(response.status,200);assertChat(await response.json(),'llama3.1');assert.equal(attempts,1);assert.equal(local.counts.chat,1);assert.equal(local.counts.embedding,0);
 }catch(error){
  const code=error?.cause?.code??error?.code;
  t.diagnostic(JSON.stringify({localControlledOracle:true,idleMs,bufferMs,blockedMs,attempts,counts:{...local.counts},causeCode:['ECONNRESET','UND_ERR_SOCKET','ETIMEDOUT','ABORT_ERR'].includes(code)?code:null}));throw error;
 }finally{await local.close();}
});
