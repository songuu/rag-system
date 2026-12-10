import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {flushCorpusMilvusOnce,loadCorpusMilvusOnce}=await import('./corpus-provider-milvus-completion.ts');
const ok={status:{error_code:'Success'}};
test('flush retains exact collection authorization and int64 segment IDs without mutation replay',async()=>{
 let flushes=0,checks=0,current=0;
 const client={async flush(input){flushes++;assert.deepEqual(input.collection_names,['rag_corpus_test']);return {...ok,coll_segIDs:{rag_corpus_test:{data:['9223372036854775806']}}};},
  async getFlushState(input){checks++;assert.equal(input.collection_name,'rag_corpus_test');assert.equal(input.db_name,'default');
   assert.deepEqual(input.segmentIDs,['9223372036854775806']);assert.ok(input.timeout>0&&input.timeout<=1000);return {...ok,flushed:checks===2};}};
 await flushCorpusMilvusOnce({client,collectionName:'rag_corpus_test',signal:new AbortController().signal,timeoutMs:1000,assertCurrent:async()=>{current++;}});
 assert.equal(flushes,1);assert.equal(checks,2);assert.ok(current>=3);
});
test('flush rejects non-success, malformed or foreign acknowledgements before polling',async()=>{
 for(const response of [{status:{error_code:'PermissionDenied'}},{status:{error_code:'Success',code:1},coll_segIDs:{rag_corpus_test:{data:['1']}}},{...ok,coll_segIDs:{foreign:{data:['1']}}},{...ok,coll_segIDs:{rag_corpus_test:{data:[9007199254740992]}}}]){
  let checks=0,flushes=0;
  await assert.rejects(flushCorpusMilvusOnce({client:{async flush(){flushes++;return response;},async getFlushState(){checks++;}},collectionName:'rag_corpus_test',signal:new AbortController().signal,timeoutMs:1000}));
  assert.equal(flushes,1);assert.equal(checks,0);
 }
});
test('flush stops on denied or malformed progress and bounds stalled RPCs without replay',async()=>{
 for(const mode of ['denied','malformed','stalled','aborted']){
  const abort=new AbortController();let flushes=0,checks=0;
  const client={async flush(){flushes++;return {...ok,coll_segIDs:{rag_corpus_test:{data:['1']}}};},async getFlushState(){checks++;
   if(mode==='stalled')return new Promise(()=>{});
   if(mode==='aborted'){abort.abort();return {...ok,flushed:true};}
   return mode==='denied'?{status:{error_code:'PermissionDenied'},flushed:true}:{...ok,flushed:'true'};}};
  await assert.rejects(flushCorpusMilvusOnce({client,collectionName:'rag_corpus_test',signal:abort.signal,timeoutMs:35}));
  assert.equal(flushes,1);assert.equal(checks,1);
 }
});

test('load polls exact collection to completion after one mutation and rejects failed, stalled or aborted progress',async()=>{
 for(const mode of ['success','denied','stalled','aborted']){
  const abort=new AbortController();let loads=0,checks=0;
  const client={async loadCollectionAsync(input){loads++;assert.equal(input.collection_name,'rag_corpus_test');return {error_code:'Success'};},
   async getLoadingProgress(input){checks++;assert.equal(input.collection_name,'rag_corpus_test');assert.equal(input.db_name,'default');
    if(mode==='stalled')return new Promise(()=>{});
    if(mode==='aborted')abort.abort();
    return mode==='denied'?{status:{error_code:'PermissionDenied'},progress:'100'}:{...ok,progress:checks===1?'50':'100'};}};
  const pending=loadCorpusMilvusOnce({client,collectionName:'rag_corpus_test',signal:abort.signal,timeoutMs:mode==='success'?1000:35});
  if(mode==='success'){await pending;assert.equal(checks,2);}else await assert.rejects(pending);
  assert.equal(loads,1);
 }
});
