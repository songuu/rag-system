import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {observeConfluenceSpace,planConfluenceSync,resolveConfluenceConnector,CONFLUENCE_LIMITS}=await import('./confluence-connector.ts');
const env={RAG_CONFLUENCE_ORIGIN:'https://demo.atlassian.net',RAG_CONFLUENCE_SPACE_ID:'123',RAG_CONFLUENCE_CONNECTOR_ID:'docs-reader',RAG_CONFLUENCE_READER_ID:'reader-v1',RAG_TENANT_ID:'tenant',RAG_CORPUS_ID:'corpus',CONFLUENCE_EMAIL:'reader@example.test',CONFLUENCE_API_TOKEN:'PRIVATE_TOKEN'};
const config=()=>resolveConfluenceConnector(env);
const page=(id,version=1,text='text')=>({id:String(id),spaceId:'123',status:'current',title:'Page '+id,version:{number:version},body:{atlas_doc_format:{representation:'atlas_doc_format',value:JSON.stringify({version:1,type:'doc',content:[{type:'paragraph',content:[{type:'text',text}]}]})}}});
function fixture(pages=[page(1),page(2)]){
  const calls=[];const fetcher=async(url,init)=>{
    calls.push({url:String(url),init});const u=new URL(url);const offset=Number(u.searchParams.get('cursor')??0);
    return Response.json({results:pages.slice(offset,offset+1),_links:offset+1<pages.length?{next:`/wiki/api/v2/spaces/123/pages?cursor=${offset+1}`}:{}});
  };return {calls,fetcher};
}
test('two complete equal listings produce a bounded credential-free observation, never a publication grant',async()=>{
  const f=fixture();const result=await observeConfluenceSpace(config(),{fetch:f.fetcher});
  assert.equal(f.calls.length,4);assert.equal(result.pages.length,2);assert.match(result.digest,/^sha256:[a-f0-9]{64}$/);
  assert.equal(result.permissionMapping,'unverified');assert.equal(result.queueDispatched,false);assert.equal(result.productionCapable,false);
  const serialized=JSON.stringify(result);assert.ok(!serialized.includes('PRIVATE_TOKEN'));assert.ok(!serialized.includes('reader@example.test'));assert.ok(!serialized.includes('"text"'));
  assert.ok(f.calls.every(c=>c.init.method==='GET'&&c.init.redirect==='error'&&c.init.headers.Authorization.startsWith('Basic ')));
});
test('config pins a cloud origin, a space and a target binding before requests',()=>{
  for(const origin of ['http://demo.atlassian.net','https://127.0.0.1','https://demo.atlassian.net.evil.test','https://user:pass@demo.atlassian.net','https://demo.atlassian.net/wiki'])assert.throws(()=>resolveConfluenceConnector({...env,RAG_CONFLUENCE_ORIGIN:origin}));
  assert.throws(()=>resolveConfluenceConnector({...env,CONFLUENCE_API_TOKEN:''}));
});
test('pagination cannot redirect credentials or change space/selection and loops fail closed',async()=>{
  for(const next of ['https://evil.test/wiki/api/v2/spaces/123/pages?cursor=x','/wiki/api/v2/spaces/999/pages?cursor=x','/wiki/api/v2/spaces/123/pages?cursor=x&status=deleted','/wiki/api/v2/spaces/123/pages?cursor=x&cursor=y']){
    let calls=0;await assert.rejects(observeConfluenceSpace(config(),{fetch:async()=>{calls++;return Response.json({results:[page(1)],_links:{next}});}}));assert.equal(calls,1);
  }
  await assert.rejects(observeConfluenceSpace(config(),{fetch:async()=>Response.json({results:[],_links:{next:'/wiki/api/v2/spaces/123/pages?cursor=x'}})}));
});
test('HTTP errors, foreign pages and observed drift never become an empty successful snapshot',async()=>{
  for(const status of [401,403,404,429,500])await assert.rejects(observeConfluenceSpace(config(),{fetch:async()=>new Response('PRIVATE_REMOTE_BODY',{status})}),e=>!e.message.includes('PRIVATE_REMOTE_BODY'));
  await assert.rejects(observeConfluenceSpace(config(),{fetch:async()=>Response.json({results:[{...page(1),spaceId:'other'}]})}));
  let pass=0;await assert.rejects(observeConfluenceSpace(config(),{fetch:async()=>Response.json({results:[page(1,++pass)]})}),e=>e.code==='CONFLUENCE_OBSERVATION_CHANGED');
});
test('plans compare observations without committing checkpoints or claiming definite deletion',async()=>{
  const before=await observeConfluenceSpace(config(),{fetch:fixture([page(1),page(2)]).fetcher});
  const current=await observeConfluenceSpace(config(),{fetch:fixture([page(1,2),page(3)]).fetcher});
  const plan=planConfluenceSync(current,before);
  assert.deepEqual(plan.added.map(p=>p.pageId),['3']);assert.deepEqual(plan.changed.map(p=>p.pageId),['1']);
  assert.deepEqual(plan.noLongerVisible.map(p=>p.pageId),['2']);assert.equal(plan.dispatchAllowed,false);assert.equal(plan.checkpointAdvanced,false);
  assert.deepEqual(planConfluenceSync(current,current).unchanged,['1','3']);
  const wrong=structuredClone(before);wrong.source.scope.corpusId='other';await assert.rejects(async()=>planConfluenceSync(current,wrong));
});
test('snapshots cannot be tampered with and older source versions cannot silently roll back a plan',async()=>{
  const before=await observeConfluenceSpace(config(),{fetch:fixture([page(1,2)]).fetcher});
  const older=await observeConfluenceSpace(config(),{fetch:fixture([page(1,1)]).fetcher});
  assert.throws(()=>planConfluenceSync(older,before));
  const changed=structuredClone(before);changed.pages[0].title='forged';assert.throws(()=>planConfluenceSync(changed));
});

test('early header rejection and over-budget reads cancel the real response body before releasing its lock',async()=>{
  for(const kind of ['content-type','content-length','oversize']){
    let cancelled=false,calls=0;const body=new ReadableStream({start(c){c.enqueue(new Uint8Array(kind==='oversize'?CONFLUENCE_LIMITS.responseBytes+1:1));},cancel(){cancelled=true;}});
    const headers={'content-type':kind==='content-type'?'text/plain':'application/json'};
    if(kind==='content-length')headers['content-length']=String(CONFLUENCE_LIMITS.responseBytes+1);
    await assert.rejects(observeConfluenceSpace(config(),{fetch:async()=>{calls++;return new Response(body,{headers});}}));
    assert.equal(cancelled,true,kind);assert.equal(body.locked,false,kind);assert.equal(calls,1);
  }
});
test('request timeout rejects a noncooperative fetch and cancels a later response without reading it',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let release,entered;
  const started=new Promise(resolve=>{entered=resolve;});
  const pending=observeConfluenceSpace(config(),{fetch:async()=>{entered();return new Promise(resolve=>{release=resolve;});}});
  await started;t.mock.timers.tick(CONFLUENCE_LIMITS.requestTimeoutMs);
  await assert.rejects(pending,e=>e.code==='CONFLUENCE_TIMEOUT');
  let cancelled=false,pulls=0;
  const body=new ReadableStream({start(c){c.enqueue(new Uint8Array([1]));},pull(){pulls++;},cancel(){cancelled=true;}});
  release(new Response(body,{headers:{'content-type':'application/json'}}));
  await new Promise(setImmediate);assert.equal(cancelled,true);assert.equal(pulls,0);assert.equal(body.locked,false);
});
test('request cancellation aborts pending reads and never starts another page',async()=>{
  const controller=new AbortController();let entered,calls=0,cancelled=false;
  const started=new Promise(resolve=>{entered=resolve;});
  const body=new ReadableStream({cancel(){cancelled=true;}});
  const pending=observeConfluenceSpace(config(),{signal:controller.signal,fetch:async()=>{calls++;entered();return new Response(body,{headers:{'content-type':'application/json'}});}});
  await started;controller.abort();await assert.rejects(pending,e=>e.code==='CONFLUENCE_CANCELLED');
  await new Promise(setImmediate);assert.equal(cancelled,true);assert.equal(calls,1);assert.equal(body.locked,false);
});
test('Link-only opaque pagination is pinned and conflicting continuation hints are rejected',async()=>{
  let calls=0;const result=await observeConfluenceSpace(config(),{fetch:async url=>{
    calls++;const cursor=new URL(url).searchParams.get('cursor');
    if(cursor===null)return Response.json({results:[page(1)]},{headers:{link:'</wiki/api/v2/spaces/123/pages?cursor=a%2Bb%3D>; rel="next", <https://demo.atlassian.net/wiki>; rel="base"'}});
    assert.equal(cursor,'a+b=');return Response.json({results:[page(2)]});
  }});assert.equal(result.pages.length,2);assert.equal(calls,4);
  await assert.rejects(observeConfluenceSpace(config(),{fetch:async()=>Response.json({results:[],_links:{next:'/wiki/api/v2/spaces/123/pages?cursor=a'}},{headers:{link:'</wiki/api/v2/spaces/123/pages?cursor=b>; rel="next"'}})}));
});
test('same-version content changes are visible in plans, not silently treated as already imported',async()=>{
  const before=await observeConfluenceSpace(config(),{fetch:fixture([page(1,1,'old')]).fetcher});
  const after=await observeConfluenceSpace(config(),{fetch:fixture([page(1,1,'new')]).fetcher});
  assert.equal(planConfluenceSync(after,before).changed[0].unversionedChange,true);
});

test('native HTTP pagination carries only scoped GET requests and refuses redirects',async()=>{
  const requests=[];let redirect=false;
  const server=createServer((request,response)=>{
    requests.push({method:request.method,url:request.url,authorization:request.headers.authorization});
    if(redirect){response.writeHead(307,{location:'/credential-sink'});response.end();return;}
    const u=new URL(request.url,'http://fixture');const cursor=u.searchParams.get('cursor');
    assert.equal(u.pathname,'/wiki/api/v2/spaces/123/pages');assert.equal(u.searchParams.get('depth'),'all');
    assert.equal(u.searchParams.get('status'),'current');assert.equal(u.searchParams.get('body-format'),'atlas_doc_format');
    response.setHeader('content-type','application/json');response.end(JSON.stringify({results:[page(cursor===null?1:2)],_links:cursor===null?{next:'/wiki/api/v2/spaces/123/pages?cursor=second'}:{}}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  // Trusted process-local seam rewrites only the transport for this fixture; production origin admission remains HTTPS-only.
  const fetcher=(url,init)=>{const u=new URL(url);return fetch(base+u.pathname+u.search,init);};
  try{
    const observed=await observeConfluenceSpace(config(),{fetch:fetcher});assert.equal(observed.pages.length,2);assert.equal(requests.length,4);
    const expected='Basic '+Buffer.from(env.CONFLUENCE_EMAIL+':'+env.CONFLUENCE_API_TOKEN).toString('base64');
    assert.ok(requests.every(r=>r.method==='GET'&&r.authorization===expected));
    redirect=true;requests.length=0;await assert.rejects(observeConfluenceSpace(config(),{fetch:fetcher}),e=>e.code==='CONFLUENCE_UNAVAILABLE');
    assert.equal(requests.length,1);assert.ok(!requests.some(r=>r.url==='/credential-sink'));
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
test('entry/response limits and malformed bodies fail instead of returning a partial deletion plan',async()=>{
  await assert.rejects(observeConfluenceSpace(config(),{fetch:async()=>Response.json({results:Array.from({length:CONFLUENCE_LIMITS.pageSize+1},(_,i)=>page(i+1))})}));
  await assert.rejects(observeConfluenceSpace(config(),{fetch:fixture([page(1),page(1)]).fetcher}));
  await assert.rejects(observeConfluenceSpace(config(),{fetch:async()=>Response.json({results:[{...page(1),body:{atlas_doc_format:{representation:'atlas_doc_format',value:'PRIVATE_BAD_JSON'}}}]})}),e=>!e.message.includes('PRIVATE_BAD_JSON'));
  let calls=0;const cancelled=new AbortController();cancelled.abort();
  await assert.rejects(observeConfluenceSpace(config(),{signal:cancelled.signal,fetch:async()=>{calls++;throw new Error('should not fetch');}}),e=>e.code==='CONFLUENCE_CANCELLED');assert.equal(calls,0);
});
