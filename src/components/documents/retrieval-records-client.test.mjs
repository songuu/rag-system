import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);
  throw error;
}}});
const {createRetrievalRecordsClient,RetrievalRecordsUnavailableError}=await import('./retrieval-records-client.ts');
const {encodeRetrievalRecordCursor}=await import('../../lib/documents/retrieval-record.ts');
const executionId='00000000-0000-4000-8000-000000000001';
const actorId='10000000-0000-4000-8000-000000000001';
const selection=(extra={})=>({mode:'oidc',principalId:actorId,tenantId:'tenant-a',corpusId:'corpus-a',role:'viewer',key:'viewer-a',...extra});
const record=(extra={})=>({executionId,correlationRequestId:null,entrypoint:'search',actorId,tenantId:'tenant-a',corpusId:'corpus-a',
 configSource:'active',configRevision:'1',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64),
 startedAt:'2026-12-01T00:00:00.000Z',endedAt:'2026-12-01T00:00:00.000Z',elapsedMs:0,terminal:'succeeded',code:'SEARCH_OK',
 resultCount:0,embeddingExecuted:false,stages:[],...extra});
const page=(extra={})=>({success:true,records:[record()],nextCursor:null,hasMore:false,focus:null,...extra});
const failure=promise=>assert.rejects(promise,error=>{assert.ok(error instanceof RetrievalRecordsUnavailableError);assert.doesNotMatch(error.message,/PRIVATE|SECRET|provider/);return true;});

test('client construction is lazy and snapshots only attributable OIDC scope including viewer',async()=>{
 let calls=0;const scope=selection(),client=createRetrievalRecordsClient({selection:scope,fetcher:async()=>{calls++;return Response.json(page());}});
 scope.corpusId='changed';assert.equal(calls,0);assert.ok(Object.isFrozen(client));
 const result=await client.readPage();assert.equal(result.records[0].corpusId,'corpus-a');assert.equal(calls,1);
 for(const invalid of [selection({mode:'legacy'}),selection({principalId:null}),selection({role:null}),selection({corpusId:'../other'})])assert.throws(()=>createRetrievalRecordsClient({selection:invalid,fetcher:fetch}));
});

test('page read sends one GET with no body, token, query or caller auth headers',async()=>{
 const calls=[],client=createRetrievalRecordsClient({selection:selection(),fetcher:async(url,init)=>{calls.push({url,init});return Response.json(page());}});
 const result=await client.readPage();assert.equal(calls.length,1);assert.equal(calls[0].url,'/rag-api/knowledge-bases/corpus-a/retrieval-records?pageSize=20');
 assert.equal(calls[0].init.method,'GET');assert.equal(calls[0].init.cache,'no-store');assert.equal(calls[0].init.body,undefined);
 assert.equal(calls[0].init.headers,undefined);assert.equal(result.records[0].resultCount,0);assert.equal(result.records[0].elapsedMs,0);
 assert.equal(result.records[0].embeddingExecuted,false);assert.ok(Object.isFrozen(result)&&Object.isFrozen(result.records));
});

test('bounded page and focus options fail before transport and never accept unknown query parameters',async()=>{
 let calls=0;const client=createRetrievalRecordsClient({selection:selection(),fetcher:async()=>{calls++;return Response.json(page());}});
 for(const options of [{pageSize:0},{pageSize:101},{cursor:'not valid'},{cursor:'x',focusExecutionId:executionId},{focusExecutionId:'private'},{query:'PRIVATE_QUERY'}])await failure(client.readPage(options));
 assert.equal(calls,0);
});

test('cursor binds actor, tenant, corpus and page size; a valid next page remains one GET',async()=>{
 const scope={actorId,tenantId:'tenant-a',corpusId:'corpus-a'},cursor=encodeRetrievalRecordCursor(scope,20,{executionId,endedAt:record().endedAt});
 let calls=0,url;const client=createRetrievalRecordsClient({selection:selection(),fetcher:async input=>{calls++;url=input;return Response.json(page({records:[]}));}});
 await client.readPage({cursor});assert.equal(calls,1);assert.equal(new URL(url,'https://app.test').searchParams.get('cursor'),cursor);
 for(const options of [{cursor,pageSize:10},{cursor:encodeRetrievalRecordCursor({...scope,corpusId:'other'},20,{executionId,endedAt:record().endedAt})},
  {cursor:encodeRetrievalRecordCursor({...scope,tenantId:'other'},20,{executionId,endedAt:record().endedAt})},
  {cursor:encodeRetrievalRecordCursor({...scope,actorId:'10000000-0000-4000-8000-000000000002'},20,{executionId,endedAt:record().endedAt})}])await failure(client.readPage(options));
 assert.equal(calls,1);
});

test('focus observation is separate from a saved claim and must match the requested execution',async()=>{
 let captured;const client=createRetrievalRecordsClient({selection:selection(),fetcher:async(url)=>{captured=url;return Response.json(page({records:[],focus:{executionId,state:'not-observed'}}));}});
 const result=await client.readPage({focusExecutionId:executionId});assert.match(captured,/focusExecutionId=/);assert.equal(result.focus.state,'not-observed');
 const bad=createRetrievalRecordsClient({selection:selection(),fetcher:async()=>Response.json(page({focus:{executionId:'00000000-0000-4000-8000-000000000002',state:'observed'}}))});
 await failure(bad.readPage({focusExecutionId:executionId}));
});

test('foreign scope, duplicate rows, malformed pagination and excess page rows are rejected',async()=>{
 for(const payload of [page({records:[record({actorId:'other'})]}),page({records:[record({tenantId:'other'})]}),page({records:[record({corpusId:'other'})]}),
  page({records:[record(),record()]}),page({hasMore:true,nextCursor:null}),page({records:[],hasMore:true,nextCursor:'abc'}),page({records:Array.from({length:21},()=>record())})]){
  const client=createRetrievalRecordsClient({selection:selection(),fetcher:async()=>Response.json(payload)});await failure(client.readPage());
 }
});

test('empty page is available while HTTP unavailable and private transport/JSON errors remain fixed failures',async()=>{
 const client=createRetrievalRecordsClient({selection:selection(),fetcher:async()=>Response.json(page({records:[]}))});assert.equal((await client.readPage()).records.length,0);
 for(const fetcher of [async()=>Response.json({success:false,error:{code:'RETRIEVAL_RECORDS_UNAVAILABLE',message:'PRIVATE_PROVIDER'}},{status:503}),async()=>new Response('PRIVATE_JSON'),async()=>{throw Error('SECRET_PROVIDER');}]){
  await failure(createRetrievalRecordsClient({selection:selection(),fetcher}).readPage());
 }
});

test('whole streamed and declared page bytes are bounded at two MiB and invalid UTF8 is unavailable',async()=>{
 for(const response of [new Response('{}',{headers:{'content-length':String(2*1024*1024+1)}}),new Response('x'.repeat(2*1024*1024+1)),new Response(new Uint8Array([0xff]))]){
  await failure(createRetrievalRecordsClient({selection:selection(),fetcher:async()=>response}).readPage());
 }
});

test('closed safe page rejects content, candidate and trace fallback fields rather than storing them',async()=>{
 for(const payload of [page({query:'PRIVATE_QUERY'}),page({records:[record({snippet:'PRIVATE_SNIPPET'})]}),page({records:[record({stages:[{name:'dense',state:'completed',elapsedMs:0,inputCount:0,outputCount:0,candidates:[{id:'PRIVATE_CANDIDATE'}]}]})]}),page({trace:'PRIVATE_TRACE'})]){
  await failure(createRetrievalRecordsClient({selection:selection(),fetcher:async()=>Response.json(payload)}).readPage());
 }
});

test('one overall thirty-second deadline also covers a noncooperative fetch without retry',async t=>{
 const original=AbortSignal.timeout.bind(AbortSignal),budgets=[];t.mock.method(AbortSignal,'timeout',milliseconds=>{budgets.push(milliseconds);return original(5);});
 let calls=0;const client=createRetrievalRecordsClient({selection:selection(),fetcher:async()=>{calls++;return new Promise(()=>{});}}),keepAlive=setTimeout(()=>{},100);
 try{await assert.rejects(client.readPage(),error=>error.name==='TimeoutError');assert.deepEqual(budgets,[30_000]);assert.equal(calls,1);}finally{clearTimeout(keepAlive);}
});

test('cancelled reads stop waiting for noncooperative transport and discard late response without replay',async()=>{
 let finish,calls=0,cancelled=0;const controller=new AbortController();
 const client=createRetrievalRecordsClient({selection:selection(),fetcher:async()=>{calls++;return new Promise(resolve=>{finish=resolve;});}});
 const running=client.readPage({},controller.signal);await new Promise(resolve=>setImmediate(resolve));controller.abort();await assert.rejects(running,error=>error.name==='AbortError');
 finish(new Response(new ReadableStream({cancel(){cancelled++;}})));await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);assert.equal(cancelled,1);
});

test('cancellation stops a stalled response body and a pre-cancelled call sends no GET',async()=>{
 let calls=0,cancelled=0;const controller=new AbortController();
 const client=createRetrievalRecordsClient({selection:selection(),fetcher:async()=>{calls++;return new Response(new ReadableStream({cancel(){cancelled++;return new Promise(()=>{});}}));}});
 const running=client.readPage({},controller.signal);await new Promise(resolve=>setImmediate(resolve));controller.abort();await assert.rejects(running,error=>error.name==='AbortError');
 await assert.rejects(client.readPage({},controller.signal),error=>error.name==='AbortError');assert.equal(calls,1);assert.equal(cancelled,1);
});
