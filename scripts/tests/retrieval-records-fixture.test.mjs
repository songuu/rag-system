import test from 'node:test';
import assert from 'node:assert/strict';
import {createTerminalDrain} from './retrieval-records-fixture.mjs';

test('fixture drain waits for an already shifted writer before cleanup and serializes subsequent callbacks',async()=>{
  let release;const pending=new Promise(resolve=>{release=resolve;});let calls=0;
  const queue=[async()=>{calls++;await pending;}],drain=createTerminalDrain(queue);
  const first=drain();let closed=false;const close=drain().then(()=>{closed=true;});
  await Promise.resolve();assert.equal(closed,false);assert.equal(calls,1);
  queue.push(async()=>{calls++;});release();await Promise.all([first,close]);assert.equal(closed,true);assert.equal(calls,2);
  await drain();assert.equal(calls,2);
});
