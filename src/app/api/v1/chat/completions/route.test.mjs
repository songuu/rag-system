import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks, createRequire} from 'node:module';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {closeLoopbackServer,listenOnFetchReadyLoopback} from '../../../../../../scripts/tests/fetch-ready-server.mjs';
const contextUrl=pathToFileURL(path.resolve('src/lib/security/request-context.ts')).href;
const mocks={
  '@/lib/security/request-context':`export {RagSecurityError} from '${contextUrl}';export async function resolveRagSecurityContext(request,options){return globalThis.compatAuthorize(request,options);}`,
  '@/app/api/ask/route':`export async function POST(request){return globalThis.compatAsk(request);}`,
};
registerHooks({resolve(s,c,n){if(mocks[s])return{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mocks[s])};if(s==='next/server')return n('next/server.js',c);if(s.startsWith('@/'))return n(pathToFileURL(path.resolve('src',s.slice(2)+'.ts')).href,c);try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {POST}=await import('./route.ts');
const {RagSecurityError}=await import(contextUrl);
const {resolvePrincipalKnowledgeContext}=await import('../../../../../lib/security/knowledge-access.ts');
const {createRagSecret,hashRagSecret}=await import('../../../../../lib/security/session.ts');
const body={model:'rag',messages:[{role:'user',content:'知识库如何发布？'}]};
function setup(){process.env.RAG_UNIFIED_PUBLICATION_MODE='active';globalThis.compatCalls=[];
  globalThis.compatAuthorize=async()=>({actorId:'actor',tenantId:'tenant',corpusId:'corpus',accessMode:'oidc',role:'viewer',requestId:'id',enforceIsolation:true});
  globalThis.compatAsk=async request=>{globalThis.compatCalls.push(request);return Response.json({success:true,answer:'知识库已发布。[1]',models:{llm:'private-model'},evidence:[{content:'private source'}]},{headers:{'x-rag-trace-id':'trace'}});};
}
const request=(value=body,headers={})=>new Request('http://localhost/rag-api/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer fixture', 'content-type':'application/json',...headers},body:JSON.stringify(value)});
test('requires credentials before reading malformed input and never calls Ask on denial',async()=>{
  setup();const result=await POST(new Request('http://localhost/api/v1/chat/completions',{method:'POST',body:'not-json'}));
  assert.equal(result.status,401);assert.equal(globalThis.compatCalls.length,0);assert.equal(result.headers.get('cache-control'),'no-store');
  globalThis.compatAuthorize=async()=>{throw new RagSecurityError({code:'RAG_CORPUS_FORBIDDEN',status:404,message:'private context',requestId:'id'});};
  const denied=await POST(request());assert.equal(denied.status,404);assert.equal(JSON.stringify(await denied.json()).includes('private context'),false);
});
test('uses server scope and fresh native authorization while projecting only completion fields',async()=>{
  setup();const result=await POST(request(body,{'cookie':'session=do-not-forward','accept':'text/event-stream','x-rag-conversation-partition':'forged'}));
  assert.equal(result.status,200);const completion=await result.json();assert.equal(completion.choices[0].message.content,'知识库已发布。[1]');
  assert.equal(completion.model,'rag');assert.equal(JSON.stringify(completion).includes('private'),false);assert.equal(completion.usage,undefined);
  const forwarded=globalThis.compatCalls[0];assert.equal(forwarded.headers.get('accept'),'application/json');assert.equal(forwarded.headers.get('cookie'),null);
  assert.equal(forwarded.headers.get('x-rag-conversation-partition'),null);assert.equal(forwarded.headers.get('x-rag-workspace-id'),'tenant');
  const input=await forwarded.json();assert.equal(input.corpusId,'corpus');assert.equal(input.question,body.messages[0].content);assert.equal(input.llmModel,undefined);
});
test('rejects unsupported settings and legacy modes without providers',async()=>{
  setup();assert.equal((await POST(request({...body,stream:'true'}))).status,422);assert.equal(globalThis.compatCalls.length,0);
  process.env.RAG_UNIFIED_PUBLICATION_MODE='off';assert.equal((await POST(request())).status,503);assert.equal(globalThis.compatCalls.length,0);
});

test('streaming begins only with a final native answer and projects bounded completion chunks',async()=>{
  setup();let finish,entered,settled=false;const started=new Promise(resolve=>{entered=resolve;});
  globalThis.compatAsk=async incoming=>{globalThis.compatCalls.push(incoming);entered();return new Promise(resolve=>{finish=resolve;});};
  const pending=POST(request({...body,stream:true})).then(response=>{settled=true;return response;});
  await started;assert.equal(settled,false);
  finish(Response.json({success:true,answer:'依据🙂\n\ndata: [DONE]\n结论。[1]',evidence:[{content:'PRIVATE_SOURCE'}],models:{llm:'PRIVATE_MODEL'}}));
  const response=await pending;assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/^text\/event-stream/);
  const wire=await response.text();assert.equal(wire.includes('PRIVATE'),false);assert.equal(response.headers.get('cache-control'),'no-store');
  const frames=wire.trim().split('\n\n');assert.equal(frames.at(-1),'data: [DONE]');
  const events=frames.slice(0,-1).map(frame=>JSON.parse(frame.slice(6)));
  assert.equal(events[0].choices[0].delta.role,'assistant');assert.equal(events.at(-1).choices[0].finish_reason,'stop');
  assert.equal(events.map(event=>event.choices[0].delta.content??'').join(''),'依据🙂\n\ndata: [DONE]\n结论。[1]');
  assert.ok(events.every(event=>event.id==='chatcmpl-'+response.headers.get('x-request-id')&&event.model==='rag'&&event.usage===undefined));
  const forwarded=await globalThis.compatCalls[0].json();assert.equal(forwarded.executionMode,'sync');assert.equal(forwarded.stream,undefined);
});

test('native errors and oversized final answers never become successful SSE',async()=>{
  for(const status of [403,409,429,503]){
    setup();globalThis.compatAsk=async()=>Response.json({error:'PRIVATE'},{status});
    const response=await POST(request({...body,stream:true}));assert.equal(response.status,status);assert.match(response.headers.get('content-type'),/application\/json/);
    assert.equal((await response.text()).includes('PRIVATE'),false);
  }
  setup();globalThis.compatAsk=async()=>Response.json({success:true,answer:'x'.repeat(256*1024+1)});
  const response=await POST(request({...body,stream:true}));assert.equal(response.status,502);assert.match(response.headers.get('content-type'),/application\/json/);
});
test('maps native failures without returning private messages and preserves cancellation',async()=>{
  for(const status of [401,403,404,409,429,503]){
    setup();globalThis.compatAsk=async()=>Response.json({success:false,error:'PRIVATE_BACKEND_DETAIL',code:'PRIVATE_CODE'},{status,headers:{'retry-after':'3'}});
    const result=await POST(request());assert.equal(result.status,status);assert.equal(JSON.stringify(await result.json()).includes('PRIVATE'),false);
    if(status===429)assert.equal(result.headers.get('retry-after'),'3');
  }
  setup();globalThis.compatAsk=async()=>Response.json({success:true,answer:123});assert.equal((await POST(request())).status,502);
  setup();const controller=new AbortController();controller.abort();const aborted=request();
  assert.equal((await POST(new Request(aborted,{signal:controller.signal}))).status,499);assert.equal(globalThis.compatCalls.length,0);
});

function configureScopedCredential() {
  setup();
  const token = createRagSecret('api');
  const state = {
    principal: { id: 'principal-a', issuer: 'https://idp.example', subject: 'subject-a', disabled: false, systemAdministrator: false },
    credential: { id: 'credential-a', principalId: 'principal-a', tenantId: 'tenant-a', corpusId: 'corpus-a', role: 'viewer',
      createdAt: '2026-11-09T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z', revokedAt: null },
    access: { tenantId: 'tenant-a', corpusId: 'corpus-a', workspaceRole: 'admin', knowledgeRole: 'member' },
    executions: 0, credentialReads: 0,
  };
  const store = {
    async findSession() { throw new Error('API authentication must never fall back to a browser session.'); },
    async findApiCredential(hash) {
      state.credentialReads++;
      return hash === hashRagSecret('api', token) ? { principal: state.principal, credential: state.credential } : null;
    },
    async getKnowledgeAccess(principalId, tenantId, corpusId) {
      assert.equal(principalId, state.principal.id);
      return state.access?.tenantId === tenantId && state.access?.corpusId === corpusId ? state.access : null;
    },
  };
  globalThis.compatAuthorize = async (incoming, options) => resolvePrincipalKnowledgeContext(incoming, store, {
    env: {}, publicUrl: 'https://rag.example', requestId: 'auth-fixture', requestedCorpusId: options.requestedCorpusId,
  });
  globalThis.compatAsk = async incoming => {
    const input = await incoming.json();
    try {
      await globalThis.compatAuthorize(incoming, { requestedCorpusId: input.corpusId });
      state.executions++;
      return Response.json({ success: true, answer: '授权知识库的回答。' });
    } catch (error) {
      return Response.json({ success: false, error: error.message }, { status: error.status });
    }
  };
  return { token, state, request: headers => request(body, { authorization: `Bearer ${token}`, ...headers }) };
}

test('real API credential authentication checks scope, expiry, revocation and current membership', async () => {
  const valid = configureScopedCredential();
  assert.equal((await POST(valid.request())).status, 200);
  assert.equal(valid.state.credentialReads, 2);
  assert.equal(valid.state.executions, 1);
  for (const headers of [{ 'x-rag-workspace-id': 'tenant-b' }, { 'x-rag-corpus-id': 'corpus-b' }]) {
    const fixture = configureScopedCredential();
    assert.equal((await POST(fixture.request(headers))).status, 404);
    assert.equal(fixture.state.executions, 0);
  }
  for (const invalidate of [
    state => { state.credential.revokedAt = '2026-11-09T00:00:00Z'; },
    state => { state.credential.expiresAt = '2000-01-01T00:00:00Z'; },
    state => { state.principal.disabled = true; },
  ]) {
    const fixture = configureScopedCredential(); invalidate(fixture.state);
    assert.equal((await POST(fixture.request())).status, 401);
    assert.equal(fixture.state.executions, 0);
  }
  const removed = configureScopedCredential(); removed.state.access = null;
  assert.equal((await POST(removed.request())).status, 404);
  assert.equal(removed.state.executions, 0);
  const invalid = configureScopedCredential();
  assert.equal((await POST(invalid.request({ authorization: 'Bearer fixture', cookie: 'rag-session=ignored' }))).status, 401);
  assert.equal(invalid.state.executions, 0);
});

test('revocation between adapter authorization and native execution prevents provider work', async () => {
  const fixture = configureScopedCredential();
  const authorize = globalThis.compatAuthorize;
  globalThis.compatAuthorize = async (...args) => {
    const context = await authorize(...args);
    fixture.state.credential.revokedAt = '2026-11-09T00:00:00Z';
    return context;
  };
  assert.equal((await POST(fixture.request())).status, 401);
  assert.equal(fixture.state.credentialReads, 2);
  assert.equal(fixture.state.executions, 0);
});

test('streaming rechecks credential membership after native generation, before exposing any event',async()=>{
  const fixture=configureScopedCredential(),native=globalThis.compatAsk;
  globalThis.compatAsk=async incoming=>{const answer=await native(incoming);fixture.state.credential.revokedAt='2026-11-10T00:00:00Z';return answer;};
  const response=await POST(request({...body,stream:true},{authorization:`Bearer ${fixture.token}`}));
  assert.equal(response.status,401);assert.match(response.headers.get('content-type'),/application\/json/);assert.equal(fixture.state.executions,1);
  assert.equal((await response.text()).includes('授权知识库的回答'),false);
});

test('stream delivery cannot switch authorized scope or actor after native completion',async()=>{
  for(const change of [{tenantId:'different'},{corpusId:'different'},{actorId:'different'}]){
    setup();const authorize=globalThis.compatAuthorize;let reads=0;
    globalThis.compatAuthorize=async()=>({...await authorize(),...(++reads===2?change:{})});
    const response=await POST(request({...body,stream:true}));assert.equal(response.status,404);assert.match(response.headers.get('content-type'),/application\/json/);
  }
  setup();const native=globalThis.compatAsk;
  globalThis.compatAsk=async incoming=>{const response=await native(incoming);process.env.RAG_UNIFIED_PUBLICATION_MODE='off';return response;};
  assert.equal((await POST(request({...body,stream:true}))).status,503);
});

test('a cancelled SSE body errors without sending a successful terminal',async()=>{
  setup();const controller=new AbortController();
  const response=await POST(new Request(request({...body,stream:true}),{signal:controller.signal}));
  const reader=response.body.getReader();await reader.read();controller.abort();await assert.rejects(reader.read());
});

test('bounds JSON before execution, fails closed outside OIDC and hides unexpected failures', async () => {
  setup();
  assert.equal((await POST(new Request('http://localhost/api/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer fixture' }, body: 'invalid',
  }))).status, 400);
  assert.equal((await POST(request({ ...body, padding: 'x'.repeat(65536) }))).status, 413);
  assert.equal(globalThis.compatCalls.length, 0);
  globalThis.compatAuthorize = async () => ({ accessMode: 'local-dev' });
  assert.equal((await POST(request())).status, 503);
  setup(); globalThis.compatAsk = async () => { throw new Error('PRIVATE_INTERNAL_ERROR'); };
  const result = await POST(request());
  assert.equal(result.status, 502);
  assert.equal(JSON.stringify(await result.json()).includes('PRIVATE'), false);
  setup(); globalThis.compatAsk = async () => new Response('invalid JSON');
  assert.equal((await POST(request())).status, 502);
  setup(); globalThis.compatAsk = async () => Response.json({}, { status: 500 });
  assert.equal((await POST(request())).status, 502);
});

test('propagates a cancellation received while native Ask is running', async () => {
  setup();
  const controller = new AbortController();
  globalThis.compatAsk = async incoming => {
    controller.abort();
    assert.equal(incoming.signal.aborted, true);
    return Response.json({ success: true, answer: 'discard cancelled answer' });
  };
  const result = await POST(new Request(request(), { signal: controller.signal }));
  assert.equal(result.status, 499);
});

function compatHttpServer(){
  return createServer(async (incoming, outgoing) => {
    const controller=new AbortController();outgoing.once('close',()=>controller.abort());
    try {
      assert.equal(incoming.url, '/rag-api/v1/chat/completions');
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const headers = new Headers();
      for (const [name, values] of Object.entries(incoming.headers)) {
        for (const value of Array.isArray(values) ? values : values ? [values] : []) headers.append(name, value);
      }
      const result = await POST(new Request('http://127.0.0.1' + incoming.url, {
        method: 'POST', headers, body: Buffer.concat(chunks),signal:controller.signal,
      }));
      if(outgoing.destroyed){await result.body?.cancel();return;}
      outgoing.writeHead(result.status, Object.fromEntries(result.headers));
      if(result.body)for await(const chunk of result.body){
        if(outgoing.destroyed)break;
        if(!outgoing.write(chunk))await new Promise(resolve=>{
          const done=()=>{outgoing.off('drain',done);outgoing.off('close',done);resolve();};outgoing.once('drain',done);outgoing.once('close',done);
        });
      }
      outgoing.end();
    } catch {
      if(outgoing.destroyed)return;
      if(outgoing.headersSent)outgoing.destroy();else {outgoing.writeHead(500);outgoing.end();}
    }
  });
}
const require=createRequire(import.meta.url),OpenAI=createRequire(require.resolve('@langchain/openai'))('openai').default;
let lastClosedSdkPort;
const sdkFailureFacts=error=>({name:error?.name,code:error?.code,causeName:error?.cause?.name,causeCode:error?.cause?.code,
  causeReason:[error?.cause?.message,error?.cause?.cause?.message].includes('bad port')?'bad port':undefined,innerCode:error?.cause?.cause?.code});
async function closeCompatHttpServer(server){
  if(!server.listening)return;
  lastClosedSdkPort=server.address().port;
  await closeLoopbackServer(server);
}
async function listenFetchReady(server,probe=fetch){
  await listenOnFetchReadyLoopback(server,async(origin,signal)=>{
    const response=await probe(origin+'/rag-api/v1/chat/completions',{
      method:'POST',headers:{'content-type':'application/json',connection:'close'},body:'{}',signal,
    });
    try{assert.equal(response.status,401,'SDK fixture readiness must reject missing credentials before native execution.');await response.arrayBuffer();}
    finally{if(!response.bodyUsed)await response.body?.cancel();}
  });
}
async function withinSdkBarrier(operation,phase,timeoutMs=5000){
  let timer;
  try{return await Promise.race([operation,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`SDK fixture ${phase} did not settle within ${timeoutMs}ms.`)),timeoutMs);})]);}
  finally{clearTimeout(timer);}
}
async function awaitNativeSdkStart(running,outcome,port){
  await withinSdkBarrier(Promise.race([running,outcome.then(result=>{
    const facts=result.kind==='rejected'?sdkFailureFacts(result.error):{kind:result.kind};
    throw new Error('SDK request ended before native generation: '+JSON.stringify({port,previousPort:lastClosedSdkPort,...facts}));
  })]),'native-generation startup');
}

test('a transport rejection before native generation fails promptly with safe fixture context',async()=>{
  const failure=Object.assign(new Error('PRIVATE_TRANSPORT_DETAIL'),{cause:new TypeError('bad port')});
  await assert.rejects(awaitNativeSdkStart(new Promise(()=>{}),Promise.resolve({kind:'rejected',error:failure}),10080),error=>{
    assert.match(error.message,/before native generation/);assert.match(error.message,/bad port/);assert.equal(error.message.includes('PRIVATE_TRANSPORT_DETAIL'),false);return true;
  });
});

test('fetch readiness returns the exact owned HTTP origin after consuming a real response',async()=>{
  const payload={models:[{name:'owned-fixture-model'}]};
  const server=createServer((request,response)=>{response.setHeader('content-type','application/json');response.end(JSON.stringify(payload));});
  let probedOrigin;
  try{
    const origin=await listenOnFetchReadyLoopback(server,async(base,signal)=>{
      probedOrigin=base;const response=await fetch(base+'/api/tags',{signal});
      assert.equal(response.status,200);assert.deepEqual(await response.json(),payload);
    });
    assert.equal(origin,`http://127.0.0.1:${server.address().port}`);
    assert.equal(origin,probedOrigin);
  }finally{await closeLoopbackServer(server);}
});

test('SDK HTTP fixtures rebind only a fetch-disallowed port before any native request',async()=>{
  setup();const server=compatHttpServer();let probes=0;
  try{
    await listenFetchReady(server,async(input,init)=>{
      probes++;
      // A throwing dispatcher also prevents contact with an unrelated service
      // if fetch ever changes its forbidden-port policy.
      if(probes===1){const disallowed=new URL(input);disallowed.port='10080';return fetch(disallowed,{...init,dispatcher:{dispatch(){throw new Error('Forbidden-port probe must never reach network dispatch.');}}});}
      return fetch(input,init);
    });
    assert.ok(probes>=2&&probes<=3);assert.equal(globalThis.compatCalls.length,0);assert.equal(server.listening,true);
  }finally{await closeCompatHttpServer(server);}
});

test('fetch readiness closes the fixture after three forbidden-port allocations',async()=>{
  setup();const server=compatHttpServer();let probes=0;
  await assert.rejects(listenFetchReady(server,async(input,init)=>{
    probes++;const disallowed=new URL(input);disallowed.port='10080';
    return fetch(disallowed,{...init,dispatcher:{dispatch(){throw new Error('Forbidden-port probe must never reach network dispatch.');}}});
  }),error=>error instanceof TypeError&&error.message==='fetch failed'&&error.cause?.message==='bad port');
  assert.equal(probes,3);assert.equal(server.listening,false);assert.equal(globalThis.compatCalls.length,0);
});

test('SDK fixture readiness never retries other connection or HTTP failures',async()=>{
  for(const failure of [Object.assign(new TypeError('fetch failed'),{cause:Object.assign(new Error('synthetic disconnect'),{code:'ECONNRESET'})}),new Response(null,{status:503})]){
    setup();const server=compatHttpServer();let probes=0;
    await assert.rejects(listenFetchReady(server,async()=>{probes++;if(failure instanceof Response)return failure;throw failure;}));
    assert.equal(probes,1);assert.equal(server.listening,false);assert.equal(globalThis.compatCalls.length,0);
  }
});
test('installed OpenAI SDK consumes completions and errors over a real loopback HTTP connection', { timeout: 15000 }, async () => {
  const fixture = configureScopedCredential();
  // Reuse the already installed SDK and exercise streaming HTTP, not a concatenated JSON mock.
  const server=compatHttpServer();
  await listenFetchReady(server);
  try {
    const client = new OpenAI({ baseURL: `http://127.0.0.1:${server.address().port}/rag-api/v1`, apiKey: fixture.token, maxRetries: 0 });
    const completion = await client.chat.completions.create({ ...body, stream: false, n: 1 });
    assert.equal(completion.object, 'chat.completion');
    assert.equal(completion.choices[0].message.content, '授权知识库的回答。');
    assert.equal(completion.usage, undefined);
    const streaming=await client.chat.completions.create({...body,stream:true});const streamed=[];
    for await(const chunk of streaming)streamed.push(chunk);
    assert.equal(streamed[0].choices[0].delta.role,'assistant');assert.equal(streamed.at(-1).choices[0].finish_reason,'stop');
    assert.equal(streamed.map(chunk=>chunk.choices[0]?.delta.content??'').join(''),'授权知识库的回答。');
    assert.ok(streamed.every(chunk=>chunk.usage===undefined&&chunk.id===streamed[0].id&&chunk.object==='chat.completion.chunk'));
    await assert.rejects(client.chat.completions.create({ ...body, stream: true,stream_options:{include_usage:true} }), error => error.status === 422);
    const wrongScope = new OpenAI({ baseURL: client.baseURL, apiKey: fixture.token, maxRetries: 0, defaultHeaders: { 'x-rag-corpus-id': 'corpus-b' } });
    await assert.rejects(wrongScope.chat.completions.create(body), error => error.status === 404);
    fixture.state.credential.revokedAt = '2026-11-09T00:00:00Z';
    await assert.rejects(client.chat.completions.create(body), error => error.status === 401);
    assert.equal(fixture.state.executions, 2);
  } finally {
    await closeCompatHttpServer(server);
  }
});

test('SDK cancellation during native generation reaches the native signal without exposing an answer', {timeout:15000},async()=>{
  const fixture=configureScopedCredential();let started,stopped;
  const running=new Promise(resolve=>{started=resolve;}),cancelled=new Promise(resolve=>{stopped=resolve;});
  globalThis.compatAsk=async incoming=>{
    const input=await incoming.json();await globalThis.compatAuthorize(incoming,{requestedCorpusId:input.corpusId});fixture.state.executions++;started();
    return new Promise(resolve=>{
      const stop=()=>{stopped();resolve(Response.json({success:true,answer:'PRIVATE_CANCELLED_FINAL'}));};
      if(incoming.signal.aborted)stop();else incoming.signal.addEventListener('abort',stop,{once:true});
    });
  };
  const server=compatHttpServer();await listenFetchReady(server);
  const controller=new AbortController();let outcome;
  try{
    const client=new OpenAI({baseURL:`http://127.0.0.1:${server.address().port}/rag-api/v1`,apiKey:fixture.token,maxRetries:0});
    const pending=client.chat.completions.create({...body,stream:true},{signal:controller.signal});
    // Observe rejection immediately: an early transport failure must not leave
    // the native-start barrier waiting or produce an unhandled assertion.
    outcome=Promise.resolve(pending).then(value=>({kind:'fulfilled',value}),error=>({kind:'rejected',error}));
    await awaitNativeSdkStart(running,outcome,server.address().port);controller.abort();
    await assert.rejects(pending,/abort|cancel/i);await withinSdkBarrier(cancelled,'native cancellation');
    assert.equal(fixture.state.executions,1);
  }finally{controller.abort();await outcome;await closeCompatHttpServer(server);}
});
