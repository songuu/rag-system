import test from 'node:test';
import assert from 'node:assert/strict';
import {startCorpusTrustedSealChild} from './test-fixtures/corpus-trusted-seal-child-process.mjs';

test('fault child receives config only after its SDK listener is ready and reports service time separately', {timeout:150000},async()=>{
 const spawned=startCorpusTrustedSealChild({enabled:false},{});
 try{
  await spawned.ready;const result=await spawned.done;
  assert.equal(result.code,0);assert.equal(result.unhandled,false);assert.equal(result.result.code,'CORPUS_SEAL_INVALID');
  assert.ok(Number.isFinite(result.result.serviceElapsedMs));assert.ok(result.result.serviceElapsedMs<10000);
 }finally{if(spawned.child.exitCode===null)spawned.child.kill();}
});

test('child startup has its own deadline and cleans up before credentials can be sent', {timeout:30000},async()=>{
 const spawned=startCorpusTrustedSealChild({enabled:false},{},{startupTimeoutMs:1});
 await assert.rejects(spawned.ready,/ready/);await spawned.done;assert.equal(spawned.child.exitCode===null&&spawned.child.signalCode===null,false);
});
