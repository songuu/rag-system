import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {createServer} from 'node:http';
import test from 'node:test';
import {listenOnSafeLoopbackPort} from '../../../scripts/tests/safe-loopback-port.mjs';

registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);
  throw error;
}}});
const {createSearchDebugClient,SearchDebugRequestError}=await import('./search-debug-client.ts');
const scope={mode:'oidc',principalId:'user-a',tenantId:'tenant-a',corpusId:'corpus-a'};
const configuration={source:'active',revision:'3',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)};
const date='2026-11-30T00:00:00.000Z';
const item=()=>({id:'chunk-a',documentId:'doc-a',documentVersion:'sha256:'+'c'.repeat(64),title:'private title',snippet:'private snippet',score:0.8,trustLevel:'external',match:'hybrid'});
const response=(overrides={})=>({success:true,requestId:'search_request-1',strategy:'hybrid',knowledgeConfig:{...configuration},results:[item()],count:1,elapsedMs:0,
  diagnostics:{status:'published-view',mode:'unified',denseCandidateCount:0,lexicalCandidateCount:1,fusedCandidateCount:1},...overrides});
const options=(fetcher,extra={})=>({fetcher,scope,now:()=>date,...extra});
const prepare=(client,extra={})=>client.prepare({sequence:1,body:{query:'private query'},configuration,...extra});
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
const failed=async(promise,check)=>assert.rejects(promise,error=>{assert.ok(error instanceof SearchDebugRequestError);assert.doesNotMatch(error.message,/private|SECRET|provider body/);check?.(error);return true;});

test('constructor is browser/storage lazy and freezes only safe request context',()=>{
  const source={...scope};let calls=0;const client=createSearchDebugClient(options(async()=>{calls++;throw Error('unused');},{scope:source}));
  source.principalId='changed';const ticket=prepare(client);assert.equal(calls,0);assert.equal(ticket.context.scope.principalId,'user-a');
  assert.ok(Object.isFrozen(ticket)&&Object.isFrozen(ticket.context));assert.deepEqual(Object.keys(ticket),['context']);
  assert.doesNotMatch(JSON.stringify(ticket),/private query|authorization|csrf/i);
});

test('prepare snapshots mutable JSON and headers without injecting active configuration overrides',async()=>{
  let captured;const client=createSearchDebugClient(options(async(url,init)=>{captured={url,init};return Response.json(response());}));
  const body={query:'private query',metadataFilter:[{field:'department',operator:'eq',value:'support'}]},headers=new Headers({'x-rag-knowledge-config-revision':'3','authorization':'Bearer SECRET'});
  const ticket=prepare(client,{body,headers});body.query='changed';body.metadataFilter[0].value='changed';headers.set('authorization','changed');
  const completed=await client.run(ticket);assert.equal(captured.url,'/rag-api/document-search');assert.equal(captured.init.method,'POST');assert.equal(captured.init.cache,'no-store');
  assert.deepEqual(JSON.parse(captured.init.body),{query:'private query',metadataFilter:[{field:'department',operator:'eq',value:'support'}]});
  assert.equal(new Headers(captured.init.headers).get('authorization'),'Bearer SECRET');assert.equal(new Headers(captured.init.headers).get('content-type'),'application/json');
  assert.equal(completed.snapshot.configurationMatches,true);assert.equal(completed.snapshot.elapsedMs,0);assert.equal(completed.payload.results[0].snippet,'private snippet');
  assert.doesNotMatch(JSON.stringify(completed.snapshot),/private query|private snippet|private title|SECRET|authorization/i);
});

test('invalid requests fail before issuance and cannot execute accessors',()=>{
  let calls=0,getters=0;const client=createSearchDebugClient(options(async()=>{calls++;throw Error('unused');}));
  const cyclic={query:'ok'};cyclic.self=cyclic;
  const accessor={};Object.defineProperty(accessor,'query',{enumerable:true,get(){getters++;return 'private';}});
  for(const body of [{query:''},{query:'x'.repeat(2001)},{query:'bad\u0000query'},{query:'ok',topK:0},{query:'ok',strategy:['hybrid']},{query:'ok',corpusId:'other'},
    {query:'ok',metadataFilter:[{field:'large',operator:'eq',value:'x'.repeat(65536)}]},cyclic,accessor])assert.throws(()=>prepare(client,{body}),/检索请求/);
  assert.equal(getters,0);assert.equal(calls,0);
});

test('inherited toJSON hooks are not invoked while snapshotting ordinary request data',async()=>{
  let hooks=0,body;const inherited={toJSON(){hooks++;return {query:'changed by inherited hook'};}};
  const input=Object.assign(Object.create(inherited),{query:'original query'});
  const client=createSearchDebugClient(options(async(_url,init)=>{body=JSON.parse(init.body);return Response.json(response());}));
  await client.run(prepare(client,{body:input}));assert.equal(hooks,0);assert.deepEqual(body,{query:'original query'});
});

test('foreign, forged and consumed tickets cannot produce another POST',async()=>{
  let posts=0;const fetcher=async()=>{posts++;return Response.json(response());};const first=createSearchDebugClient(options(fetcher)),second=createSearchDebugClient(options(fetcher));
  const ticket=prepare(first);await assert.rejects(second.run(ticket));await assert.rejects(first.run({...ticket}));assert.equal(posts,0);
  await first.run(ticket);await assert.rejects(first.run(ticket));assert.equal(posts,1);
});

test('missing diagnostics and elapsed time stay unknown while an explicit empty result is zero',async()=>{
  const client=createSearchDebugClient(options(async()=>Response.json(response({results:[],count:0,diagnostics:undefined,elapsedMs:undefined}))));
  const {payload,snapshot}=await client.run(prepare(client));assert.equal(payload.elapsedMs,null);assert.equal(snapshot.elapsedMs,null);assert.equal(snapshot.resultCount,0);
  assert.equal(snapshot.diagnostics.denseCandidateCount,null);assert.equal(payload.diagnostics.denseCandidateCount,undefined);
});

test('missing or different authoritative response configuration refuses otherwise successful results',async()=>{
  for(const knowledgeConfig of [undefined,{...configuration,revision:'4'},{...configuration,indexFingerprint:'sha256:'+'d'.repeat(64)}]){
    const client=createSearchDebugClient(options(async()=>Response.json(response({knowledgeConfig}))));
    await failed(client.run(prepare(client)),error=>{assert.equal(error.snapshot.status,'failed');assert.equal(error.snapshot.configurationMatches,false);assert.equal(error.snapshot.clientFailure,'configuration-mismatch');});
  }
});

test('legacy responses may omit configuration without claiming a match',async()=>{
  const client=createSearchDebugClient(options(async()=>Response.json(response({knowledgeConfig:undefined})),{scope:{mode:'legacy',principalId:null,tenantId:null,corpusId:null}}));
  const {snapshot}=await client.run(prepare(client,{configuration:null}));assert.equal(snapshot.configurationMatches,null);assert.equal(snapshot.configuration,null);assert.equal(snapshot.status,'success');
});

test('HTTP409 and body failures expose only fixed messages and safe observed error codes',async()=>{
  for(const status of [409,503,200]){
    const client=createSearchDebugClient(options(async()=>Response.json({success:false,requestId:'safe-request',error:{code:'KNOWLEDGE_CONFIG_CHANGED',message:'private provider body'}},{status})));
    await failed(client.run(prepare(client)),error=>{assert.equal(error.snapshot.status,'failed');assert.equal(error.snapshot.httpStatus,status);assert.equal(error.snapshot.diagnostics.failureCode,'KNOWLEDGE_CONFIG_CHANGED');assert.doesNotMatch(JSON.stringify(error.snapshot),/private|provider body/);});
  }
});

test('invalid JSON is not reflected in request errors or debug snapshots',async()=>{
  const client=createSearchDebugClient(options(async()=>new Response('private SECRET invalid JSON')));
  await failed(client.run(prepare(client)),error=>{assert.equal(error.snapshot.clientFailure,'invalid-response');assert.doesNotMatch(JSON.stringify(error.snapshot),/private|SECRET/);});
});

test('declared and streamed response bodies stay within one MiB and malformed UTF8 is rejected',async()=>{
  for(const value of [()=>new Response('tiny',{headers:{'content-length':String(1024*1024+1)}}),()=>new Response(new Uint8Array(1024*1024+1)),()=>new Response(new Uint8Array([0xc3,0x28]))]){
    const client=createSearchDebugClient(options(async()=>value()));await failed(client.run(prepare(client)),error=>assert.equal(error.snapshot.clientFailure,'invalid-response'));
  }
});

test('caller abort stops waiting on a noncooperative transport and discards its late response',async()=>{
  const pending=deferred(),controller=new AbortController();let cancelled=0,posts=0;
  const client=createSearchDebugClient(options(async()=>{posts++;return pending.promise;}));const running=client.run(prepare(client),controller.signal);controller.abort();
  await failed(running,error=>assert.equal(error.snapshot.status,'cancelled'));assert.equal(posts,1);
  pending.resolve(new Response(new ReadableStream({cancel(){cancelled++;}})));await new Promise(resolve=>setImmediate(resolve));assert.equal(cancelled,1);
});

test('caller abort stops a stalled body even when stream cancellation never settles',async()=>{
  const controller=new AbortController();let cancelled=0;
  const client=createSearchDebugClient(options(async()=>new Response(new ReadableStream({pull(){return new Promise(()=>{});},cancel(){cancelled++;return new Promise(()=>{});}}))));
  const running=client.run(prepare(client),controller.signal);await new Promise(resolve=>setImmediate(resolve));controller.abort();
  await failed(running,error=>assert.equal(error.snapshot.status,'cancelled'));assert.equal(cancelled,1);
});

test('caller timeout retains timeout status without inventing a failed configuration observation',async()=>{
  const client=createSearchDebugClient(options(async()=>new Promise(()=>{})));
  const running=client.run(prepare(client),AbortSignal.timeout(5));const keepAlive=setTimeout(()=>{},100);
  try{await failed(running,error=>{assert.equal(error.snapshot.status,'timeout');assert.equal(error.snapshot.configurationMatches,null);});}finally{clearTimeout(keepAlive);}
});

test('the client supplies one thirty-second overall deadline without retrying the request',async t=>{
  const timeout=AbortSignal.timeout.bind(AbortSignal),budgets=[];t.mock.method(AbortSignal,'timeout',milliseconds=>{budgets.push(milliseconds);return timeout(5);});
  let posts=0;const client=createSearchDebugClient(options(async()=>{posts++;return new Promise(()=>{});}));const keepAlive=setTimeout(()=>{},100);
  try{await failed(client.run(prepare(client)),error=>assert.equal(error.snapshot.status,'timeout'));assert.deepEqual(budgets,[30_000]);assert.equal(posts,1);}finally{clearTimeout(keepAlive);}
});

test('a transport that synchronously aborts and rejects never leaves an unhandled rejection',async()=>{
  const controller=new AbortController(),client=createSearchDebugClient(options(()=>{controller.abort();return Promise.reject(Error('private rejected transport'));}));
  await failed(client.run(prepare(client),controller.signal),error=>assert.equal(error.snapshot.status,'cancelled'));
});

test('already-aborted tickets issue no POST and remain single-use',async()=>{
  let posts=0;const client=createSearchDebugClient(options(async()=>{posts++;return Response.json(response());})),ticket=prepare(client),controller=new AbortController();controller.abort();
  await failed(client.run(ticket,controller.signal),error=>assert.equal(error.snapshot.status,'cancelled'));await assert.rejects(client.run(ticket));assert.equal(posts,0);
});

test('malformed result rows and excess counts never enter the result view',async()=>{
  for(const body of [response({results:[{...item(),score:'0.8'}]}),response({results:[{...item(),trustLevel:['external']}]}),response({results:Array(101).fill(item()),count:101}),response({count:2}),response({results:{}})]){
    const client=createSearchDebugClient(options(async()=>Response.json(body)));await failed(client.run(prepare(client)),error=>assert.equal(error.snapshot.clientFailure,'invalid-response'));
  }
});

test('candidate tables remain bounded and scalar-only while snapshots retain no candidate identities',async()=>{
  const row={documentId:'private-candidate-doc',documentVersion:null,generation:null,chunkId:'private-candidate-chunk',score:0.8,decision:'retained',position:1,providerBody:'SECRET'};
  const stage={stage:'dense',status:'completed',scoreKind:'cosine',totalCount:1,retainedCount:1,omittedCount:0,candidates:[row]};
  const client=createSearchDebugClient(options(async()=>Response.json(response({diagnostics:{status:'published-view',mode:'unified',candidateStages:[stage]}}))));
  const {payload,snapshot}=await client.run(prepare(client));assert.equal(payload.diagnostics.candidateStages[0].candidates[0].documentId,'private-candidate-doc');
  assert.equal('providerBody' in payload.diagnostics.candidateStages[0].candidates[0],false);assert.equal(snapshot.stages[0].totalCount,1);
  assert.doesNotMatch(JSON.stringify(snapshot),/private-candidate|SECRET|candidates/);
});

test('invalid candidate enum arrays and incomplete policies are omitted rather than given defaults',async()=>{
  const client=createSearchDebugClient(options(async()=>Response.json(response({diagnostics:{retrievalPolicy:{fusion:{mode:'rrf'}},candidateStages:[{stage:['dense'],status:'completed',scoreKind:'cosine',totalCount:0,retainedCount:0,omittedCount:0,candidates:[]}]}}))));
  const {payload}=await client.run(prepare(client));assert.equal(payload.diagnostics.retrievalPolicy,undefined);assert.equal(payload.diagnostics.candidateStages,undefined);
});

test('negative finite retrieval scores and declared zero latency preserve actual values',async()=>{
  const client=createSearchDebugClient(options(async()=>Response.json(response({results:[{...item(),score:-0.25,rerankScore:-2}],elapsedMs:0}))));
  const result=await client.run(prepare(client));assert.equal(result.payload.results[0].score,-0.25);assert.equal(result.payload.results[0].rerankScore,-2);assert.equal(result.snapshot.elapsedMs,0);
});

test('real loopback HTTP preserves request body and scoped headers with no POST replay',async()=>{
  let posts=0,captured;const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);posts++;captured={path:req.url,body:JSON.parse(Buffer.concat(chunks).toString('utf8')),scope:req.headers['x-rag-corpus-id']};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(response()));
  });
  // This host's low OS dynamic range includes ports rejected by Fetch before HTTP.
  await listenOnSafeLoopbackPort(server);const address=server.address();
  try{
    assert.ok(address.port>=49152&&address.port<=65535,'HTTP fixture must stay outside the OS low dynamic range containing Fetch-restricted ports');
    const client=createSearchDebugClient(options((url,init)=>fetch('http://127.0.0.1:'+address.port+url,init)));
    const ticket=prepare(client,{headers:{'x-rag-corpus-id':'corpus-a'}});const result=await client.run(ticket);assert.equal(result.snapshot.status,'success');assert.equal(posts,1);
    assert.deepEqual(captured,{path:'/rag-api/document-search',body:{query:'private query'},scope:'corpus-a'});await assert.rejects(client.run(ticket));assert.equal(posts,1);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
