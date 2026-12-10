import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const api = await import('./publication-rerank-identity.ts');
const {createRerankDeployment,observeRerankDeployment,withVerifiedRerankExecution,
  resolveVerifiedPublicationReranker,recordVerifiedRerankEmpty,readVerifiedRerankExecution}=api;
const sha = n => 'sha256:'+n.repeat(64);
const identity = () => ({profile:'publication-rerank-identity/v1',provider:'cohere',model:'trusted-model',revision:sha('a'),deploymentDigest:sha('b')});
const binding = () => ({query:'question',tenantId:'tenant-1',corpusId:'corpus-1',knowledgeConfig:{source:'active',revision:'1',configDigest:sha('c'),indexFingerprint:sha('d')},viewDigest:sha('e')});
const config = {enabled:true,provider:'cohere',model:'trusted-model'};
const docs = () => [{id:'candidate-0',content:'private body 0'},{id:'candidate-1',content:'private body 1'}];
const payload = b => ({success:true,question:b.query,knowledgeConfig:{...b.knowledgeConfig},publicationViewDigest:b.viewDigest});
function fixture({observe,rerank}={}) {
  const log=[];
  const port={observe:async signal=>{log.push('observe');return observe?observe(signal,log):identity();},
    rerank:async request=>{log.push('rerank');return rerank?rerank(request,log):{identity:identity(),invocationId:request.invocationId,requestDigest:request.requestDigest,ranking:request.documents.map((_,index)=>({index,score:index/2}))};}};
  return {port,log,handle:createRerankDeployment(identity(),port)};
}
async function execute(f,b=binding(),operation,options) {
  return withVerifiedRerankExecution(f.handle,b,async()=>{
    const provider=resolveVerifiedPublicationReranker(config);
    if(operation)return operation(provider,b);
    await provider.rerank(b.query,docs(),2);
    return Response.json(payload(b));
  },options);
}

test('creation is no observation and an actual successful complete permutation mints a same-Response receipt',async()=>{
  const f=fixture();assert.deepEqual(f.log,[]);
  assert.deepEqual(await observeRerankDeployment(f.handle,new AbortController().signal),identity());
  const response=await execute(f);const receipt=readVerifiedRerankExecution(response);
  assert.equal(receipt.status,'completed');assert.equal(receipt.actualInvocation,true);assert.equal(receipt.candidateCount,2);
  assert.deepEqual(f.log,['observe','observe','rerank','observe']);
  assert.equal(receipt.identity.revision,identity().revision);assert.match(receipt.queryDigest,/^sha256:[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(receipt).includes('private body'),false);
  assert.equal(readVerifiedRerankExecution(response.clone()),undefined);
  assert.equal(readVerifiedRerankExecution(Response.json({...payload(binding()),...receipt})),undefined);
});

test('pin is closed canonical data; forged handles and malformed or drifting observations fail',async()=>{
  const f=fixture();
  for(const forged of [{},structuredClone(f.handle),{...f.handle}])await assert.rejects(observeRerankDeployment(forged,new AbortController().signal));
  for(const change of [p=>({...p,extra:true}),p=>({...p,provider:'unknown'}),p=>({...p,revision:'none'}),p=>({...p,deploymentDigest:'b'.repeat(64)}),p=>({...p,model:' '}),p=>new Proxy(p,{}),p=>Object.assign(Object.create({}),p)])assert.throws(()=>createRerankDeployment(change(identity()),f.port));
  for(const key of ['provider','model','revision','deploymentDigest']) {
    const drift={...identity(),[key]:key==='provider'?'voyage':key==='model'?'other':sha('f')};
    await assert.rejects(observeRerankDeployment(fixture({observe:()=>drift}).handle,new AbortController().signal));
  }
});

test('wrong response identity, nonce, digest and incomplete permutations cannot mint receipts',async()=>{
  for(const change of [r=>({...r,identity:{...r.identity,revision:sha('f')}}),r=>({...r,invocationId:'foreign'}),r=>({...r,requestDigest:sha('f')}),r=>({...r,ranking:r.ranking.slice(1)}),r=>({...r,ranking:[r.ranking[0],r.ranking[0]]}),r=>({...r,ranking:[{index:8,score:.5},r.ranking[1]]}),r=>({...r,ranking:[{index:0,score:Infinity},r.ranking[1]]}),r=>({...r,extra:'private'})]) {
    const f=fixture({rerank:r=>change({identity:identity(),invocationId:r.invocationId,requestDigest:r.requestDigest,ranking:[{index:0,score:1},{index:1,score:.5}]})});
    await assert.rejects(execute(f));assert.equal(f.log.filter(x=>x==='rerank').length,1);
  }
});

test('explicit empty performs a real observation without an invocation and cannot be inferred from JSON',async()=>{
  const f=fixture();const response=await execute(f,binding(),async(p,b)=>{recordVerifiedRerankEmpty(p,b.query);return Response.json(payload(b));});
  const receipt=readVerifiedRerankExecution(response);
  assert.equal(receipt.status,'empty');assert.equal(receipt.actualInvocation,false);assert.equal(receipt.candidateCount,0);assert.deepEqual(f.log,['observe']);
  await assert.rejects(withVerifiedRerankExecution(f.handle,binding(),async()=>Response.json(payload(binding()))));
  recordVerifiedRerankEmpty({name:'legacy'},'outside');
});

test('active scope enforces exact config/query/provider and rejects caught failures or double invocation',async()=>{
  assert.equal(resolveVerifiedPublicationReranker(config),undefined);
  for(const changed of [{...config,enabled:false},{...config,provider:'voyage'},{...config,model:'other'}])await assert.rejects(execute(fixture(),binding(),async()=>{assert.throws(()=>resolveVerifiedPublicationReranker(changed));return Response.json(payload(binding()));}));
  await assert.rejects(execute(fixture(),binding(),async(p,b)=>{await assert.rejects(p.rerank('other',docs(),2));return Response.json(payload(b));}));
  await assert.rejects(execute(fixture(),binding(),async(p,b)=>{await p.rerank(b.query,docs(),2);await assert.rejects(p.rerank(b.query,docs(),2));return Response.json(payload(b));}));
  await assert.rejects(execute(fixture(),binding(),async(p,b)=>{assert.throws(()=>recordVerifiedRerankEmpty({...p},b.query));return Response.json(payload(b));}));
});

const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}

test('candidate arrays are ordinary dense closed data and never execute accessors',async()=>{
  let reads=0;
  const accessor=docs();Object.defineProperty(accessor,'0',{enumerable:true,get(){reads++;return docs()[0];}});
  const extra=docs();extra.secret='hidden';const sparse=new Array(2);sparse[1]=docs()[1];
  const inherited=docs();Object.setPrototypeOf(inherited,Object.create(Array.prototype));
  for(const input of [accessor,extra,sparse,inherited,new Proxy(docs(),{})]){
    const f=fixture();await assert.rejects(execute(f,binding(),async(p,b)=>{await p.rerank(b.query,input,input.length);return Response.json(payload(b));}));assert.deepEqual(f.log,[]);
  }
  assert.equal(reads,0);
});

test('scope bindings require closed active revisioned prefixed hashes and bounded identifiers',async()=>{
  const f=fixture();
  for(const change of [b=>({...b,tenantId:'tenant/foreign'}),b=>({...b,corpusId:' '}),b=>({...b,viewDigest:'e'.repeat(64)}),b=>({...b,extra:true}),b=>({...b,knowledgeConfig:{...b.knowledgeConfig,source:'legacy'}}),b=>({...b,knowledgeConfig:{...b.knowledgeConfig,revision:'0'}}),b=>({...b,knowledgeConfig:{...b.knowledgeConfig,indexFingerprint:'none'}})]){
    let entered=false;await assert.rejects(withVerifiedRerankExecution(f.handle,change(binding()),async()=>{entered=true;return Response.json({});}));assert.equal(entered,false);
  }
});

test('callbacks, pins, bindings, candidate bodies and returned facts are immutable snapshots',async()=>{
  const pin=identity(),b=binding(),expected=binding(),input=docs(),entered=deferred(),release=deferred();let captured;
  const port={observe:async()=>{entered.resolve();await release.promise;return identity();},rerank:async r=>{
    captured=r;return {identity:identity(),invocationId:r.invocationId,requestDigest:r.requestDigest,ranking:[{index:1,score:.8},{index:0,score:.3}]};}};
  const handle=createRerankDeployment(pin,port);pin.model='mutated';port.rerank=async()=>{throw new Error('wrong callback');};
  const pending=withVerifiedRerankExecution(handle,b,async()=>{
    const p=resolveVerifiedPublicationReranker(config);const rows=await p.rerank(expected.query,input,2);
    assert.equal(rows[1].content,'private body 0');return Response.json(payload(expected));
  });
  await entered.promise;b.query='mutated';b.knowledgeConfig.revision='99';input[0].content='injected';release.resolve();
  const response=await pending,receipt=readVerifiedRerankExecution(response);
  assert.equal(captured.documents[0].content,'private body 0');assert.ok(Object.isFrozen(captured.documents));assert.ok(Object.isFrozen(captured.documents[0]));
  assert.equal(receipt.knowledgeConfig.revision,'1');assert.ok(Object.isFrozen(receipt));assert.ok(Object.isFrozen(receipt.identity));assert.ok(Object.isFrozen(receipt.knowledgeConfig));
  assert.throws(()=>{receipt.identity.model='forged';});
});

test('per-request digests bind exact query bytes and ordered ids/body bytes with fresh nonces',async()=>{
  const captured=[];
  for(const input of [docs(),docs().reverse(),[{id:'candidate-0',content:'changed'},docs()[1]]]){
    const f=fixture({rerank:r=>{captured.push(r);return {identity:identity(),invocationId:r.invocationId,requestDigest:r.requestDigest,ranking:r.documents.map((_,index)=>({index,score:1}))};}});
    await execute(f,binding(),async(p,b)=>{await p.rerank(b.query,input,2);return Response.json(payload(b));});
  }
  assert.equal(new Set(captured.map(r=>r.requestDigest)).size,3);assert.equal(new Set(captured.map(r=>r.invocationId)).size,3);
  for(const r of captured)assert.match(r.requestDigest,/^sha256:[a-f0-9]{64}$/);
});

test('limits reject before observing and include UTF-8 sizes, count, duplicates and partial topN',async()=>{
  for(const [query,input,topN] of [['q'.repeat(8001),docs(),2],['question',[{id:'x',content:'x'.repeat(32769)}],1],
    ['question',Array.from({length:9},(_,i)=>({id:String(i),content:'x'.repeat(32768)})),9],
    ['question',Array.from({length:51},(_,i)=>({id:String(i),content:'x'})),51],['question',[docs()[0],docs()[0]],2],
    ['question',docs(),1],['question',[{id:'x',content:'😀'.repeat(8193)}],1]]){
    const f=fixture();await assert.rejects(execute(f,binding(),async(p,b)=>{await p.rerank(query,input,topN);return Response.json(payload(b));}));assert.deepEqual(f.log,[]);
  }
  const input=Array.from({length:8},(_,i)=>({id:String(i),content:'\\'.repeat(32768)}));
  const response=await execute(fixture(),binding(),async(p,b)=>{await p.rerank(b.query,input,8);return Response.json(payload(b));});
  assert.equal(readVerifiedRerankExecution(response).candidateCount,8);
});

test('a drift in either before or after observation rejects with no retry',async()=>{
  for(const stage of [1,2]){
    let observed=0;const f=fixture({observe:()=>({...identity(),revision:++observed===stage?sha('f'):sha('a')})});
    await assert.rejects(execute(f));assert.equal(f.log.filter(x=>x==='rerank').length,stage===1?0:1);
    assert.equal(f.log.filter(x=>x==='observe').length,stage);
  }
});

test('concurrent scopes isolate queries and expired provider closures cannot invoke again',async()=>{
  let saved;
  const a=fixture(),b=fixture();const first=binding(),second={...binding(),query:'other question',tenantId:'tenant-2'};
  const results=await Promise.all([execute(a,first,async(p,x)=>{saved=p;await delay(5);await p.rerank(x.query,docs(),2);return Response.json(payload(x));}),execute(b,second)]);
  assert.equal(readVerifiedRerankExecution(results[0]).tenantId,'tenant-1');assert.equal(readVerifiedRerankExecution(results[1]).tenantId,'tenant-2');
  await assert.rejects(saved.rerank(first.query,docs(),2));assert.equal(a.log.filter(x=>x==='rerank').length,1);
});

test('same-scope concurrent calls reserve one attempt and caught conflict poisons the entire result',async()=>{
  const f=fixture({observe:async()=>{await delay(5);return identity();}});
  await assert.rejects(execute(f,binding(),async(p,b)=>{const calls=await Promise.allSettled([p.rerank(b.query,docs(),2),p.rerank(b.query,docs(),2)]);assert.equal(calls.filter(x=>x.status==='rejected').length,2);return Response.json(payload(b));}));
  assert.equal(f.log.filter(x=>x==='rerank').length,0);
});

test('a short invocation deadline covers all three phases while the whole Ask may take longer',async()=>{
  const f=fixture();
  const response=await execute(f,binding(),async(p,b)=>{await delay(25);await p.rerank(b.query,docs(),2);await delay(25);return Response.json(payload(b));},{timeoutMs:15});
  assert.equal(readVerifiedRerankExecution(response).actualInvocation,true);
  const busy=()=>{const until=performance.now()+15;while(performance.now()<until){}};
  const slow=fixture({observe:async()=>{busy();return identity();},rerank:async r=>{busy();return {identity:identity(),invocationId:r.invocationId,requestDigest:r.requestDigest,ranking:[{index:0,score:1},{index:1,score:.5}]};}});
  await assert.rejects(execute(slow,binding(),undefined,{timeoutMs:25}));await delay(20);assert.deepEqual(slow.log,['observe','rerank']);
  for(const timeoutMs of [0,8001,Infinity,1.5]){const invalid=fixture();await assert.rejects(execute(invalid,binding(),undefined,{timeoutMs}));assert.deepEqual(invalid.log,[]);}
});

test('cancellation before or during observation prevents any invocation even after late completion',async()=>{
  const pre=new AbortController();pre.abort('secret cancellation');const stopped=fixture();await assert.rejects(execute(stopped,binding(),undefined,{signal:pre.signal}));assert.deepEqual(stopped.log,[]);
  const entered=deferred(),release=deferred(),abort=new AbortController();let signal;
  const f=fixture({observe:async s=>{signal=s;entered.resolve();await release.promise;return identity();}});
  const pending=execute(f,binding(),undefined,{signal:abort.signal});await entered.promise;abort.abort('secret cancellation');await assert.rejects(pending);
  assert.equal(signal.aborted,true);release.resolve();await delay(2);assert.deepEqual(f.log,['observe']);
});

test('cancellation and synchronous late output cannot accept ranking or start after-observe',async()=>{
  const entered=deferred(),release=deferred(),abort=new AbortController();let signal;
  const f=fixture({rerank:async r=>{signal=r.signal;entered.resolve();await release.promise;return {identity:identity(),invocationId:r.invocationId,requestDigest:r.requestDigest,ranking:[{index:0,score:1},{index:1,score:.5}]};}});
  const pending=execute(f,binding(),undefined,{signal:abort.signal});await entered.promise;abort.abort();await assert.rejects(pending);assert.equal(signal.aborted,true);release.resolve();await delay(2);assert.deepEqual(f.log,['observe','rerank']);
  const blocking=fixture({observe:()=>{const until=performance.now()+15;while(performance.now()<until){}return identity();}});
  await assert.rejects(execute(blocking,binding(),undefined,{timeoutMs:5}));assert.deepEqual(blocking.log,['observe']);
});

test('final Response binds success, exact question, active knowledge identity and publication view',async()=>{
  for(const change of [p=>({...p,success:false}),p=>({...p,question:'other'}),p=>({...p,publicationViewDigest:sha('f')}),p=>({...p,knowledgeConfig:{...p.knowledgeConfig,revision:'2'}}),p=>({...p,knowledgeConfig:{...p.knowledgeConfig,extra:true}})]){
    const f=fixture();let response;
    await assert.rejects(execute(f,binding(),async(p,b)=>{await p.rerank(b.query,docs(),2);response=Response.json(change(payload(b)));return response;}));assert.equal(readVerifiedRerankExecution(response),undefined);
  }
  await assert.rejects(execute(fixture(),binding(),async(p,b)=>{await p.rerank(b.query,docs(),2);return Response.json(payload(b),{status:500});}));
});

test('response clone reads have a 16 MiB byte cap and abort cancels pending reads',async()=>{
  let oversized;const large=fixture();
  await assert.rejects(execute(large,binding(),async(p,b)=>{await p.rerank(b.query,docs(),2);oversized=Response.json({...payload(b),answer:'x'.repeat(16*1024*1024)});return oversized;}));
  assert.equal(readVerifiedRerankExecution(oversized),undefined);assert.equal(oversized.bodyUsed,false);void oversized.body.cancel();
  const abort=new AbortController(),entered=deferred();let pendingResponse;
  const f=fixture();const pending=execute(f,binding(),async(p,b)=>{await p.rerank(b.query,docs(),2);pendingResponse=new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('{'));entered.resolve();}}));return pendingResponse;},{signal:abort.signal});
  await entered.promise;await delay(2);abort.abort();await assert.rejects(pending);assert.equal(readVerifiedRerankExecution(pendingResponse),undefined);void pendingResponse.body.cancel();
});

test('safe fixed failures never expose callback messages, body bytes, query or cancellation secrets',async()=>{
  for(const stage of ['observe','rerank']){
    const f=fixture({[stage]:()=>{throw new Error('TOP_SECRET private body question endpoint=private');}});
    await assert.rejects(execute(f),e=>e.message==='[publication-rerank identity] operation-failed' && !JSON.stringify(e).includes('TOP_SECRET'));
  }
  const source=identity();Object.defineProperty(source,'model',{enumerable:true,get(){throw new Error('TOP_SECRET');}});
  assert.throws(()=>createRerankDeployment(source,fixture().port),e=>!e.message.includes('TOP_SECRET'));
});

test('separately loaded route chunks share opaque handles, active scopes and Response receipts',async()=>{
  const other=await import('./publication-rerank-identity.ts?route-chunk');const f=fixture(),b=binding();
  const response=await withVerifiedRerankExecution(f.handle,b,async()=>{const p=other.resolveVerifiedPublicationReranker(config);await p.rerank(b.query,docs(),2);return Response.json(payload(b));});
  assert.equal(other.readVerifiedRerankExecution(response),readVerifiedRerankExecution(response));
  assert.deepEqual(await other.observeRerankDeployment(f.handle,new AbortController().signal),identity());
});

test('empty must observe the pinned deployment and duplicate empty/invoke attempts are rejected',async()=>{
  const drift=fixture({observe:()=>({...identity(),deploymentDigest:sha('f')})});let failedResponse;
  await assert.rejects(execute(drift,binding(),async(p,b)=>{recordVerifiedRerankEmpty(p,b.query);failedResponse=Response.json(payload(b));return failedResponse;}));
  assert.deepEqual(drift.log,['observe']);assert.equal(readVerifiedRerankExecution(failedResponse),undefined);
  for(const attempt of [(p,b)=>recordVerifiedRerankEmpty(p,b.query),(p,b)=>p.rerank(b.query,docs(),2)]){
    const f=fixture();await assert.rejects(execute(f,binding(),async(p,b)=>{recordVerifiedRerankEmpty(p,b.query);try{await attempt(p,b);}catch{}return Response.json(payload(b));}));assert.deepEqual(f.log,[]);
  }
});

test('real publication thresholds may reject every row while retaining completed invocation proof',async()=>{
  const {rerankPublicationEvidence}=await import('./publication-rerank.ts');
  const input=docs().map((d,index)=>({...d,tenantId:'tenant-1',corpusId:'corpus-1',documentId:'document-'+index,documentVersion:'v1',trustLevel:'external',laneId:'document-search',retrievalScore:.5}));
  const f=fixture();const response=await execute(f,binding(),async(p,b)=>{
    const result=await rerankPublicationEvidence(input,b.query,1,p,{minimumScore:2});
    assert.deepEqual(result.evidence,[]);assert.equal(result.diagnostics.status,'completed');assert.equal(result.diagnostics.threshold.rejectedCount,2);
    return Response.json(payload(b));
  });
  assert.equal(readVerifiedRerankExecution(response).status,'completed');assert.equal(readVerifiedRerankExecution(response).actualInvocation,true);assert.deepEqual(f.log,['observe','rerank','observe']);
});

test('an operation that abandons a pending call expires its child scope before any later invocation',async()=>{
  const entered=deferred(),release=deferred();const f=fixture({observe:async()=>{entered.resolve();await release.promise;return identity();}});let child;
  await assert.rejects(execute(f,binding(),async(p,b)=>{child=p.rerank(b.query,docs(),2);void child.catch(()=>{});await entered.promise;return Response.json(payload(b));}));
  release.resolve();await assert.rejects(child);assert.deepEqual(f.log,['observe']);
});

test('a direct provider call from another scope cannot borrow a resolved capability',async()=>{
  const first=fixture(),second=fixture();let foreign;
  await execute(first,binding(),async(p,b)=>{foreign=p;await p.rerank(b.query,docs(),2);return Response.json(payload(b));});
  const b={...binding(),tenantId:'tenant-2'};await assert.rejects(execute(second,b,async(p,x)=>{await foreign.rerank(x.query,docs(),2);return Response.json(payload(x));}));
  assert.deepEqual(second.log,[]);assert.deepEqual(first.log,['observe','rerank','observe']);
});

test('identities and port ranking payloads reject getters, hidden fields, sparse arrays and JSON lookalikes',async()=>{
  let reads=0;const secretIdentity=identity();Object.defineProperty(secretIdentity,'model',{get(){reads++;return 'trusted-model';},enumerable:true});
  const hidden=identity();Object.defineProperty(hidden,'secret',{value:'hidden'});
  const symbol=identity();symbol[Symbol('secret')]=true;
  for(const pin of [secretIdentity,hidden,symbol,{...identity(),model:'\ud800'}])assert.throws(()=>createRerankDeployment(pin,fixture().port));
  assert.equal(reads,0);
  for(const make of [r=>({...r,identity:JSON.stringify(identity())}),r=>({...r,ranking:[{index:0,score:1}]}),r=>({...r,ranking:[{index:0,score:.5,content:'injected'},{index:1,score:1}]}),r=>{const a=[];a[1]={index:1,score:.5};return {...r,ranking:a};}]){
    const f=fixture({rerank:q=>make({identity:identity(),invocationId:q.invocationId,requestDigest:q.requestDigest,ranking:[{index:0,score:1},{index:1,score:.5}]})});await assert.rejects(execute(f));
  }
});

test('synchronous over-budget callbacks revoke their port signal even before the timer can run',async()=>{
  let capturedSignal;const f=fixture({rerank:r=>{capturedSignal=r.signal;const until=performance.now()+30;while(performance.now()<until){}return {identity:identity(),invocationId:r.invocationId,requestDigest:r.requestDigest,ranking:[{index:0,score:1},{index:1,score:.5}]};}});
  await assert.rejects(execute(f,binding(),undefined,{timeoutMs:15}));assert.equal(capturedSignal.aborted,true);assert.deepEqual(f.log,['observe','rerank']);
});

test('an already-expired initial budget rejects before IO without any unhandled rejection',async()=>{
  // Isolate the clock and rejection event so this boundary cannot alter other
  // tests or hide an unhandled rejection in the node:test process itself.
  const {spawnSync}=await import('node:child_process');
  const child=spawnSync(process.execPath,['--input-type=module','--eval',`
    import assert from 'node:assert/strict';
    import {registerHooks} from 'node:module';
    registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
    const {createRerankDeployment,observeRerankDeployment}=await import(${JSON.stringify(new URL('./publication-rerank-identity.ts',import.meta.url).href)});
    const identity=${JSON.stringify(identity())};let calls=0;const unhandled=[];
    process.on('unhandledRejection',reason=>unhandled.push(reason.message));
    const handle=createRerankDeployment(identity,{observe:async()=>{calls++;return identity;},rerank:async()=>{calls++;return {};}});
    let clockReads=0;Object.defineProperty(performance,'now',{configurable:true,value:()=>clockReads++===0?0:8000});
    await assert.rejects(observeRerankDeployment(handle,new AbortController().signal));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls,0);assert.deepEqual(unhandled,[]);
  `],{encoding:'utf8',timeout:10000});
  assert.equal(child.status,0,child.stderr||child.error?.message||child.stdout);
});

test('each observation rejects historical same-Response receipts, including previously observed receipts',async()=>{
  const f=fixture();const historical=await execute(f);const calls=f.log.length;
  await assert.rejects(api.withVerifiedRerankObservation(async()=>historical));assert.equal(f.log.length,calls);
  const fresh=await api.withVerifiedRerankObservation(()=>execute(fixture()));
  assert.equal(readVerifiedRerankExecution(fresh).actualInvocation,true);
  await assert.rejects(api.withVerifiedRerankObservation(async()=>fresh));
});

test('concurrent observation tokens reject swapped Responses even with identical query and identity',async()=>{
  const firstReady=deferred(),secondReady=deferred();const a=fixture(),b=fixture();
  const first=api.withVerifiedRerankObservation(async()=>{const response=await execute(a);firstReady.resolve(response);return secondReady.promise;});
  const second=api.withVerifiedRerankObservation(async()=>{const response=await execute(b);secondReady.resolve(response);return firstReady.promise;});
  const outcomes=await Promise.allSettled([first,second]);assert.deepEqual(outcomes.map(x=>x.status),['rejected','rejected']);
  assert.deepEqual(a.log,['observe','rerank','observe']);assert.deepEqual(b.log,['observe','rerank','observe']);
});

test('one Response can receive a receipt only once, even after a new legitimate invocation',async()=>{
  const historical=await execute(fixture());const proof=readVerifiedRerankExecution(historical);const f=fixture();
  await assert.rejects(execute(f,binding(),async(p,b)=>{await p.rerank(b.query,docs(),2);return historical;}));
  assert.deepEqual(f.log,['observe','rerank','observe']);assert.equal(readVerifiedRerankExecution(historical),proof);
});

test('observation authority is captured when execution starts, not when its Response finishes',async()=>{
  const entered=deferred(),release=deferred();const f=fixture({observe:async()=>{entered.resolve();await release.promise;return identity();}});
  const outside=execute(f);await entered.promise;
  await assert.rejects(api.withVerifiedRerankObservation(async()=>{release.resolve();return outside;}));
});

test('fresh observations isolate concurrent honest calls and keep tokens out of receipt facts',async()=>{
  const responses=await Promise.all([api.withVerifiedRerankObservation(()=>execute(fixture())),api.withVerifiedRerankObservation(()=>execute(fixture()))]);
  for(const response of responses){const receipt=readVerifiedRerankExecution(response);assert.equal(receipt.actualInvocation,true);assert.deepEqual(Object.keys(receipt).sort(),['actualInvocation','candidateCount','corpusId','identity','invocationId','knowledgeConfig','queryDigest','requestDigest','status','tenantId','viewDigest']);}
});

test('legitimate escaped Ask evidence above 2 MiB stays within the existing 16 MiB response budget',async()=>{
  const {rerankPublicationEvidence}=await import('./publication-rerank.ts');
  const input=Array.from({length:8},(_,i)=>({id:'c'+i,content:'\u0001'.repeat(16384)+'x'.repeat(16384),tenantId:'tenant-1',corpusId:'corpus-1',documentId:'document-'+i,documentVersion:'v1',trustLevel:'external',laneId:'document-search',retrievalScore:.5}));
  let responseBytes;const response=await api.withVerifiedRerankObservation(()=>execute(fixture(),binding(),async(p,b)=>{
    const result=await rerankPublicationEvidence(input,b.query,8,p);
    const body={...payload(b),evidence:result.evidence,retrievalDetails:{searchResults:result.evidence.map(document=>({document}))},context:result.evidence.map(x=>x.content).join('\n')};
    responseBytes=Buffer.byteLength(JSON.stringify(body));return Response.json(body);
  }));
  assert.ok(responseBytes>2*1024*1024);assert.ok(responseBytes<=16*1024*1024);
  assert.equal(readVerifiedRerankExecution(response).candidateCount,8);assert.equal(readVerifiedRerankExecution(response).actualInvocation,true);
});

test('observation token authority crosses separately loaded chunks and admits observed empty results',async()=>{
  const other=await import('./publication-rerank-identity.ts?observation-chunk');const f=fixture();
  const response=await other.withVerifiedRerankObservation(()=>execute(f));assert.equal(other.readVerifiedRerankExecution(response),readVerifiedRerankExecution(response));
  const empty=fixture();const emptyResponse=await api.withVerifiedRerankObservation(()=>execute(empty,binding(),async(p,b)=>{recordVerifiedRerankEmpty(p,b.query);return Response.json(payload(b));}));
  assert.equal(readVerifiedRerankExecution(emptyResponse).status,'empty');assert.deepEqual(empty.log,['observe']);
});

test('simultaneous fresh invocations cannot both issue a receipt for the same Response',async()=>{
  const shared=Response.json(payload(binding()));
  const operations=[fixture(),fixture()].map(f=>execute(f,binding(),async(p,b)=>{await p.rerank(b.query,docs(),2);return shared;}));
  const results=await Promise.allSettled(operations);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(results.filter(x=>x.status==='rejected').length,1);assert.ok(readVerifiedRerankExecution(shared));
});

test('adding observation authority preserves a registry created by previously loaded route chunks',async()=>{
  const {spawnSync}=await import('node:child_process');
  const child=spawnSync(process.execPath,['--input-type=module','--eval',`
    import assert from 'node:assert/strict';
    import {AsyncLocalStorage} from 'node:async_hooks';
    import {registerHooks} from 'node:module';
    registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
    const registry={deployments:new WeakMap(),scopes:new AsyncLocalStorage(),responses:new WeakMap()};
    globalThis.__ragVerifiedPublicationRerankV1=registry;
    const oldResponse=Response.json({success:true});const oldFacts=Object.freeze({legacy:true});registry.responses.set(oldResponse,oldFacts);
    const api=await import(${JSON.stringify(new URL('./publication-rerank-identity.ts',import.meta.url).href)});
    assert.equal(globalThis.__ragVerifiedPublicationRerankV1,registry);assert.equal(api.readVerifiedRerankExecution(oldResponse),oldFacts);
    await assert.rejects(api.withVerifiedRerankObservation(async()=>oldResponse));
    const identity=${JSON.stringify(identity())},binding=${JSON.stringify(binding())};
    const handle=api.createRerankDeployment(identity,{observe:async()=>identity,rerank:async r=>({identity,invocationId:r.invocationId,requestDigest:r.requestDigest,ranking:[{index:0,score:1}]})});
    const response=await api.withVerifiedRerankObservation(()=>api.withVerifiedRerankExecution(handle,binding,async()=>{
      const provider=api.resolveVerifiedPublicationReranker(${JSON.stringify(config)});await provider.rerank(binding.query,[{id:'candidate-0',content:'body'}],1);
      return Response.json({success:true,question:binding.query,knowledgeConfig:binding.knowledgeConfig,publicationViewDigest:binding.viewDigest});
    }));assert.equal(api.readVerifiedRerankExecution(response).actualInvocation,true);
  `],{encoding:'utf8',timeout:10000});
  assert.equal(child.status,0,child.stderr||child.error?.message||child.stdout);
});

test('children inheriting a completed observation cannot start a later execution or perform port IO',async()=>{
  const release=deferred(),lateFixture=fixture();let late;
  const response=await api.withVerifiedRerankObservation(async()=>{
    late=(async()=>{await release.promise;return execute(lateFixture);})();void late.catch(()=>{});
    return execute(fixture());
  });
  assert.ok(readVerifiedRerankExecution(response));release.resolve();await assert.rejects(late);assert.deepEqual(lateFixture.log,[]);
});
