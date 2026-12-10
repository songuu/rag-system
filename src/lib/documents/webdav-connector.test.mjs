import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {resolveWebDavConnector,observeWebDavCollection,planWebDavSync,WEBDAV_LIMITS}=await import('./webdav-connector.ts');
const env={RAG_WEBDAV_ORIGIN:'https://dav.example.test',RAG_WEBDAV_COLLECTION_PATH:'/kb/',RAG_WEBDAV_CONNECTOR_ID:'reader',RAG_WEBDAV_READER_ID:'v1',RAG_TENANT_ID:'t',RAG_CORPUS_ID:'c',WEBDAV_USERNAME:'fixture-user',WEBDAV_PASSWORD:'PRIVATE_TOKEN'};
const config=()=>resolveWebDavConnector(env);
const escape=value=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
const row=(href,collection=false,etag='"v1"',size='12')=>`<d:response><d:href>${escape(href)}</d:href><d:propstat><d:prop><d:resourcetype>${collection?'<d:collection/>':''}</d:resourcetype>${collection?'':`<d:getetag>${escape(etag)}</d:getetag><d:getcontentlength>${size}</d:getcontentlength>`}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const xml=(rows=[row('/kb/one.txt'),row('/kb/sub/',true)])=>`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${row('/kb/',true)}${rows.join('')}</d:multistatus>`;
const response=body=>new Response(body,{status:207,headers:{'content-type':'application/xml; charset=utf-8'}});
const observe=body=>observeWebDavCollection(config(),{fetch:async()=>response(body)});

test('WebDAV fixes Depth 1 PROPFIND target and creates sorted metadata-only two-pass observations',async()=>{
  let calls=0;const result=await observeWebDavCollection(config(),{fetch:async(url,init)=>{
    calls++;assert.equal(String(url),'https://dav.example.test/kb/');assert.equal(init.method,'PROPFIND');assert.equal(init.headers.Depth,'1');
    assert.equal(init.redirect,'error');assert.equal(init.headers.Authorization,'Basic '+Buffer.from('fixture-user:PRIVATE_TOKEN').toString('base64'));
    assert.match(init.body,/getetag/);return response(xml());
  }});
  assert.equal(calls,2);assert.deepEqual(result.entries,[{href:'/kb/one.txt',kind:'file',etag:'"v1"',contentLength:12},{href:'/kb/sub/',kind:'collection'}]);
  assert.equal(result.scopeMode,'direct-children');assert.equal(result.contentVerification,'not-read');assert.equal(result.permissionMapping,'unverified');
  for(const key of ['queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(result[key],false);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_TOKEN'));assert.ok(!JSON.stringify(result).includes('fixture-user'));
  assert.equal(result.digest,(await observe(xml([row('/kb/sub/',true),row('/kb/one.txt')]))).digest);
});

test('WebDAV XML namespaces, predefined entities and collection property 404s are handled explicitly',async()=>{
  const content=xml([row('/kb/a&b.txt')]).replaceAll('d:','x:').replace('xmlns:d','xmlns:x');
  assert.equal((await observe(content)).entries[0].href,'/kb/a%26b.txt');
  const root=row('/kb/',true).replace('</d:response>','<d:propstat><d:prop><d:getetag/><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>');
  assert.equal((await observe(xml([]).replace(row('/kb/',true),root))).entries.length,0);
});

test('WebDAV rejects unsafe config, external/traversal/ambiguous hrefs and incomplete membership',async()=>{
  for(const patch of [{RAG_WEBDAV_ORIGIN:'http://dav.example.test'},{RAG_WEBDAV_ORIGIN:'https://user:secret@dav.example.test'},
    {RAG_WEBDAV_COLLECTION_PATH:'/kb/../'},{RAG_WEBDAV_COLLECTION_PATH:'/kb/%252e/'},{WEBDAV_USERNAME:'a:b'},{WEBDAV_PASSWORD:'x\ny'}])
    assert.throws(()=>resolveWebDavConnector({...env,...patch}));
  for(const href of ['https://evil.example/kb/a','//evil.example/kb/a','../a','/other/a','/kb/sub/a','/kb/%2e%2e/a','/kb/a%2fb','/kb/%252e','/kb/a?x=1','/kb/a#x','/kb/a%5cb'])
    await assert.rejects(observe(xml([row(href)])),e=>e.code==='WEBDAV_INVALID_RESPONSE');
  for(const body of [xml().replace(row('/kb/',true),''),xml([row('/kb/a'),row('/kb/%61')]),xml([row('/kb/a/',false)]),xml([row('/kb/a',true)])])
    await assert.rejects(observe(body));
});

test('WebDAV refuses malformed/hostile XML, ambiguous properties and non-strong file validators',async()=>{
  for(const body of [xml().replace('DAV:','urn:other'),xml().slice(0,-5),
    '<!DOCTYPE x [<!ENTITY leak SYSTEM "file:///PRIVATE_SECRET">]>'+xml(),
    xml([row('/kb/a','', 'W/"v1"')]),xml([row('/kb/a',false,'"v1"','-1')]),xml([row('/kb/a',false,'"v1"','9007199254740992')]),
    xml([row('/kb/a')]).replace('<d:getetag>','<d:getetag>"duplicate"</d:getetag><d:getetag>'),
    xml().replace('HTTP/1.1 200 OK','HTTP/1.1 403 Forbidden'),xml().replace('<d:resourcetype>','<d:unknown/> <d:resourcetype>')])
    await assert.rejects(observe(body),e=>e.code==='WEBDAV_INVALID_RESPONSE'&&!e.message.includes('PRIVATE_SECRET'));
});

test('WebDAV observation drift fails and plans compare metadata without claiming content equality or deletion',async()=>{
  const first=await observe(xml()),second=await observe(xml([row('/kb/new.txt'),row('/kb/one.txt',false,'"v2"','13')]));
  const plan=planWebDavSync(second,first);assert.deepEqual(plan.added.map(x=>x.href),['/kb/new.txt']);assert.deepEqual(plan.changed.map(x=>x.after.href),['/kb/one.txt']);
  assert.deepEqual(plan.noLongerVisible,[{href:'/kb/sub/',reason:'not-visible-in-current-observation'}]);assert.equal(plan.dispatchAllowed,false);assert.equal(plan.checkpointAdvanced,false);
  assert.deepEqual(planWebDavSync(first,first).unchangedMetadata,['/kb/one.txt','/kb/sub/']);
  const bad=structuredClone(first);bad.entries[0].etag='"PRIVATE_MUTATION"';assert.throws(()=>planWebDavSync(second,bad));
  let count=0;await assert.rejects(observeWebDavCollection(config(),{fetch:async()=>response(count++?xml([]):xml())}),e=>e.code==='WEBDAV_OBSERVATION_CHANGED');
});

test('WebDAV owns source, credentials and transport before the first await',async()=>{
  const input=config(),calls=[],options={fetch:async(url,init)=>{calls.push([String(url),init.headers.Authorization]);return response(xml());}};
  const pending=observeWebDavCollection(input,options);input.source.origin='https://evil.example';input.password='PRIVATE_CHANGED';options.fetch=async()=>{throw new Error('MUTATED');};
  const result=await pending;assert.equal(calls.length,2);assert.equal(calls[1][0],'https://dav.example.test/kb/');assert.equal(result.source.origin,'https://dav.example.test');
  assert.ok(!calls[1][1].includes('PRIVATE_CHANGED'));
});

test('canonical path byte limits remain stable after percent encoding',async()=>{
  assert.throws(()=>resolveWebDavConnector({...env,RAG_WEBDAV_COLLECTION_PATH:'/'+'&'.repeat(200)+'/'}));
  await assert.rejects(observe(xml([row('/kb/'+'&'.repeat(200))])),e=>e.code==='WEBDAV_INVALID_RESPONSE');
});

test('WebDAV body budgets, statuses, cancellations and late responses fail closed and clean resources',async()=>{
  for(const status of [200,301,401,403,429,500]){
    let cancelled=false;const body=new ReadableStream({cancel(){cancelled=true;}});
    await assert.rejects(observeWebDavCollection(config(),{fetch:async()=>new Response(body,{status})}));assert.equal(cancelled,true);
  }
  let cancelled=false;
  await assert.rejects(observeWebDavCollection(config(),{fetch:async()=>new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array(WEBDAV_LIMITS.responseBytes+1));},cancel(){cancelled=true;}}),{status:207,headers:{'content-type':'application/xml'}})}),e=>e.code==='WEBDAV_LIMIT');
  assert.equal(cancelled,true);
  const controller=new AbortController();let finish;cancelled=false;
  const pending=observeWebDavCollection(config(),{signal:controller.signal,fetch:()=>new Promise(resolve=>finish=resolve)});controller.abort('PRIVATE_ABORT');
  await assert.rejects(pending,e=>e.code==='WEBDAV_CANCELLED'&&!e.message.includes('PRIVATE_ABORT'));
  finish(new Response(new ReadableStream({cancel(){cancelled=true;}}),{status:207}));await new Promise(resolve=>setImmediate(resolve));assert.equal(cancelled,true);
});

test('real loopback HTTP verifies PROPFIND/Basic and refuses redirects without another request',async()=>{
  let requests=0,redirect=false;const server=createServer(async(req,res)=>{
    requests++;assert.equal(req.method,'PROPFIND');assert.equal(req.url,'/kb/');assert.equal(req.headers.depth,'1');
    assert.equal(req.headers.authorization,'Basic '+Buffer.from('fixture-user:PRIVATE_TOKEN').toString('base64'));
    for await(const ignored of req)void ignored;
    res.writeHead(redirect?302:207,{'content-type':'application/xml',location:'/elsewhere'});res.end(xml());
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  const transport=(url,init)=>fetch('http://127.0.0.1:'+server.address().port+new URL(url).pathname,init);
  try{assert.equal((await observeWebDavCollection(config(),{fetch:transport})).entries.length,2);assert.equal(requests,2);
    redirect=true;await assert.rejects(observeWebDavCollection(config(),{fetch:transport}));assert.equal(requests,3);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('WebDAV enforces XML depth/node and response-fragment budgets without partial observations',async()=>{
  const deep='<d:x>'.repeat(WEBDAV_LIMITS.xmlDepth+1)+'</d:x>'.repeat(WEBDAV_LIMITS.xmlDepth+1);
  await assert.rejects(observe(xml().replace('</d:multistatus>',deep+'</d:multistatus>')),e=>e.code==='WEBDAV_LIMIT');
  const wide='<d:x/>'.repeat(WEBDAV_LIMITS.xmlNodes+1);
  await assert.rejects(observe(xml().replace('</d:multistatus>',wide+'</d:multistatus>')),e=>e.code==='WEBDAV_LIMIT');
  let sent=0,cancelled=false;
  await assert.rejects(observeWebDavCollection(config(),{fetch:async()=>new Response(new ReadableStream({pull(c){if(sent++<=WEBDAV_LIMITS.chunks)c.enqueue(Uint8Array.of(32));},cancel(){cancelled=true;}}),{status:207,headers:{'content-type':'application/xml'}})}),e=>e.code==='WEBDAV_LIMIT');
  assert.equal(cancelled,true);
});

test('WebDAV checks cancellation before IO and monotonic request deadline after a synchronous late result',async(t)=>{
  const controller=new AbortController();controller.abort('PRIVATE_ABORT');let calls=0;
  await assert.rejects(observeWebDavCollection(config(),{signal:controller.signal,fetch:async()=>{calls++;return response(xml());}}),e=>e.code==='WEBDAV_CANCELLED');assert.equal(calls,0);
  let now=0;t.mock.method(performance,'now',()=>now);
  try{await assert.rejects(observeWebDavCollection(config(),{fetch:async()=>{now=WEBDAV_LIMITS.requestTimeoutMs+1;return response(xml());}}),e=>e.code==='WEBDAV_TIMEOUT');}
  finally{t.mock.restoreAll();}
});

test('WebDAV requires valid charset/encoding, safe strong validators and a same-source validated baseline',async()=>{
  for(const headers of [{'content-type':'text/html'},{'content-type':'application/xml; charset=iso-8859-1'},{'content-type':'application/xml','content-encoding':'gzip'}])
    await assert.rejects(observeWebDavCollection(config(),{fetch:async()=>new Response(xml(),{status:207,headers})}),e=>e.code==='WEBDAV_INVALID_RESPONSE');
  await assert.rejects(observe(xml([row('/kb/a')]).replace('utf-8','iso-8859-1')),e=>e.code==='WEBDAV_INVALID_RESPONSE');
  const a=await observe(xml()),other=resolveWebDavConnector({...env,RAG_WEBDAV_READER_ID:'different'});
  const b=await observeWebDavCollection(other,{fetch:async()=>response(xml())});
  assert.throws(()=>planWebDavSync(a,b),e=>e.code==='WEBDAV_INVALID_SNAPSHOT');
});
