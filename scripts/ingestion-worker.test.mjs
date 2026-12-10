import assert from 'node:assert/strict';
import test from 'node:test';
import { main, watchIngestion } from './ingestion-worker.mjs';

test('CLI rejects disabled, malformed and unconfigured invocations before opening a database',async()=>{
  await assert.rejects(main(['--unknown'],{}),/arguments/);
  await assert.rejects(main(['--once'],{}),/disabled/);
  await assert.rejects(main(['--once'],{RAG_INGESTION_WORKER_ENABLED:'true',RAG_UNIFIED_PUBLICATION_MODE:'active'}),/DATABASE_URL/);
});
test('watch is a single cooperative consumer and reports only settled outcomes',async()=>{
  const controller=new AbortController(),events=[];let active=0,maximum=0,calls=0;
  await watchIngestion({async run(){active++;maximum=Math.max(maximum,active);calls++;await Promise.resolve();active--;if(calls===3)controller.abort();return {state:calls===1?'idle':'prepared'};},report:value=>events.push(value.state),wait:async()=>{}},controller.signal);
  assert.equal(maximum,1);assert.deepEqual(events,['idle','prepared','prepared']);assert.equal(calls,3);
});
test('an unknown claim or handoff stops watch without a second attempt',async()=>{
  let calls=0;
  await assert.rejects(watchIngestion({async run(){calls++;throw Object.assign(new Error('unknown'),{code:'INGESTION_UNKNOWN'});},report:()=>assert.fail('no success report'),wait:async()=>{}},new AbortController().signal),/unknown/);
  assert.equal(calls,1);
});
