import assert from 'node:assert/strict';
import test from 'node:test';
import {parseRetryBrowserControl,validateRetryBrowserOptions} from './ingestion-retry-browser-fixture.mjs';

test('retry browser fixture is opt-in, locally named and never accepts a caller connection',()=>{
  const env={RAG_INGESTION_RETRY_BROWSER_ALLOW_LOCAL_DRILL:'1'};
  assert.deepEqual(validateRetryBrowserOptions({runName:'t10c2-browser-t10d1bunit'},env),{runName:'t10c2-browser-t10d1bunit'});
  for(const options of [undefined,null,{}, {runName:'t10c2-browser-other'}, {runName:'t10c2-browser-t10d1bunit',databaseUrl:'postgresql://unavailable.invalid/x'},
    {runName:'t10c2-browser-t10d1bunit',url:'https://unavailable.invalid'}])assert.throws(()=>validateRetryBrowserOptions(options,env));
  assert.throws(()=>validateRetryBrowserOptions({runName:'t10c2-browser-t10d1bunit'},{}));
  assert.throws(()=>validateRetryBrowserOptions({runName:'t10c2-browser-t10d1bunit'},{...env,RAG_INGESTION_RETRY_BROWSER_DSN:'postgresql://unavailable.invalid/x'}));
});

test('retry fixture controls are fixed operations, not arbitrary SQL, source, URL or authority',()=>{
  const id='00000000-0000-4000-8000-000000000001';
  for(const value of [{action:'seed',account:'alice',corpusId:'corpus-a',mode:'failed',label:'success'},
    {action:'fail',account:'member',corpusId:'corpus-b',requestId:id},
    {action:'drain'}, {action:'fault',loseAck:true,hideReceipt:true}, {action:'fault',revealReceipts:true},
    {action:'fault',delayEligibility:true}])assert.deepEqual(parseRetryBrowserControl(value),value);
  for(const value of [null,[],{}, {action:'seed',account:'root',corpusId:'corpus-a',mode:'failed',label:'x'},
    {action:'seed',account:'alice',corpusId:'foreign',mode:'failed',label:'x'},
    {action:'seed',account:'alice',corpusId:'corpus-a',mode:'sql',label:'x'},
    {action:'seed',account:'alice',corpusId:'corpus-a',mode:'failed',label:'x',sql:'drop table x'},
    {action:'fail',account:'alice',corpusId:'corpus-a',requestId:'invalid'},
    {action:'fault',loseAck:'true'}, {action:'fault',url:'https://unavailable.invalid'}])assert.throws(()=>parseRetryBrowserControl(value));
});
