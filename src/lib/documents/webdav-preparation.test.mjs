import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {resolveWebDavConnector,observeWebDavCollection,readWebDavObservedFile,WEBDAV_DOCUMENT_LIMITS}=await import('./webdav-connector.ts');
const {prepareWebDavDocument,prepareWebDavBatch,WEBDAV_BATCH_LIMITS}=await import('./webdav-preparation.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {preparePublicationDocument}=await import('./publication-preparation.ts');
const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const sourceText='WebDAV source 中文😀 evidence.\n'.repeat(60);
async function fixture({name='one.txt',bodyText=sourceText,length=Buffer.byteLength(bodyText),etag='"v1"',extra=''}={}){
  const config=resolveWebDavConnector({RAG_WEBDAV_ORIGIN:'https://dav.example.test',RAG_WEBDAV_COLLECTION_PATH:'/kb/',RAG_WEBDAV_CONNECTOR_ID:'reader',RAG_WEBDAV_READER_ID:'v1',RAG_TENANT_ID:'t',RAG_CORPUS_ID:'c',WEBDAV_USERNAME:'fixture',WEBDAV_PASSWORD:'PRIVATE_TOKEN'});
  const href='/kb/'+name,xml=`<d:multistatus xmlns:d="DAV:"><d:response><d:href>/kb/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>${etag}</d:getetag><d:getcontentlength>${length}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>${extra}</d:multistatus>`;
  const observation=await observeWebDavCollection(config,{fetch:async()=>new Response(xml,{status:207,headers:{'content-type':'application/xml'}})});
  return {config,observation,href,bytes:Buffer.from(bodyText)};
}
const headers=bytes=>({'content-type':'text/plain; charset=utf-8',etag:'"v1"','content-length':String(bytes.length)});
const keys=['RAG_DOCUMENT_PARSER','RAG_CHUNK_PROFILE','RAG_PUBLICATION_LEXICAL_PROFILE','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'];
async function builtin(work){const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_LEXICAL_PROFILE:'cjk',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});try{return await work();}finally{for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}}}

test('conditional WebDAV GET binds exact bytes to observation and uses real deterministic TXT preparation',async()=>builtin(async()=>{
  const f=await fixture(),saved=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{throw new Error('UNEXPECTED_PROVIDER');};
  const fetcher=async(url,init)=>{calls++;assert.equal(String(url),'https://dav.example.test/kb/one.txt');assert.equal(init.method,'GET');assert.equal(init.headers['If-Match'],'"v1"');assert.equal(init.redirect,'error');return new Response(f.bytes,{headers:headers(f.bytes)});};
  try{
    const a=await prepareWebDavDocument(f.config,f.observation,f.href,{fetch:fetcher}),b=await prepareWebDavDocument(f.config,f.observation,f.href,{fetch:fetcher});
    const direct=await preparePublicationDocument(f.bytes,'one.txt',{},new AbortController().signal);
    assert.equal(calls,2);assert.equal(a.receipt.chunkHash,direct.chunkHash);assert.equal(a.receipt.chunkHash,b.receipt.chunkHash);
    assert.equal(a.receipt.sourceByteHash,hash(f.bytes));assert.equal(a.receipt.sourceBytes,f.bytes.length);assert.equal(a.receipt.etagMatched,true);assert.equal(a.receipt.byteLengthMatched,true);
    assert.equal(a.receipt.observationDigest,f.observation.digest);assert.equal(a.receipt.permissionMapping,'unverified');assert.equal(a.receipt.knowledgeRevisionVerified,false);
    for(const key of ['queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(a.receipt[key],false);
    assert.ok(!JSON.stringify(a.receipt).includes('WebDAV source'));assert.ok(!JSON.stringify(a.receipt).includes('PRIVATE_TOKEN'));
    for(const chunk of a.prepared.chunks)assert.equal(a.prepared.document.content.slice(chunk.metadata.startOffset,chunk.metadata.endOffset),chunk.content);
    assert.equal(f.observation.contentVerification,'not-read');
  }finally{globalThis.fetch=saved;}
}));

test('unobserved/foreign files, collections, unsupported formats and oversized sources cannot trigger GET',async()=>builtin(async()=>{
  const f=await fixture();let calls=0;const options={fetch:async()=>{calls++;throw new Error('UNEXPECTED');}};
  for(const href of ['/kb/missing.txt','/kb/','/elsewhere/one.txt','https://evil.example/one.txt'])
    await assert.rejects(prepareWebDavDocument(f.config,f.observation,href,options));
  const changed=structuredClone(f.observation);changed.entries[0].etag='"PRIVATE_CHANGE"';
  await assert.rejects(prepareWebDavDocument(f.config,changed,f.href,options));
  const foreign=structuredClone(f.config);foreign.source.readerId='other';await assert.rejects(prepareWebDavDocument(foreign,f.observation,f.href,options));
  const unsupported=await fixture({name:'one.html'});await assert.rejects(prepareWebDavDocument(unsupported.config,unsupported.observation,unsupported.href,options),e=>e.code==='WEBDAV_DOCUMENT_UNSUPPORTED');
  const large=await fixture({length:WEBDAV_DOCUMENT_LIMITS.bytes+1});await assert.rejects(prepareWebDavDocument(large.config,large.observation,large.href,options),e=>e.code==='WEBDAV_LIMIT');
  process.env.RAG_DOCUMENT_PARSER='docling';await assert.rejects(prepareWebDavDocument(f.config,f.observation,f.href,options),e=>e.code==='WEBDAV_PREPARATION_UNAVAILABLE');assert.equal(calls,0);
}));

test('stale/partial/error responses, mismatched validators and byte counts never yield preparation',async()=>builtin(async()=>{
  const f=await fixture();
  for(const [status,code] of [[206,'WEBDAV_UNAVAILABLE'],[301,'WEBDAV_UNAVAILABLE'],[304,'WEBDAV_UNAVAILABLE'],[401,'WEBDAV_UNAUTHORIZED'],[403,'WEBDAV_FORBIDDEN'],[404,'WEBDAV_DOCUMENT_CHANGED'],[412,'WEBDAV_DOCUMENT_CHANGED'],[429,'WEBDAV_RATE_LIMITED'],[500,'WEBDAV_UNAVAILABLE']]){
    let cancelled=false;const body=[304].includes(status)?null:new ReadableStream({cancel(){cancelled=true;}});
    await assert.rejects(prepareWebDavDocument(f.config,f.observation,f.href,{fetch:async()=>new Response(body,{status,headers:headers(f.bytes)})}),e=>e.code===code);if(body)assert.equal(cancelled,true);
  }
  for(const patch of [{etag:'"v2"'},{etag:'W/"v1"'},{etag:''},{'content-length':'1'},{'content-type':'text/html'},{'content-encoding':'gzip'}])
    await assert.rejects(prepareWebDavDocument(f.config,f.observation,f.href,{fetch:async()=>new Response(f.bytes,{headers:{...headers(f.bytes),...patch}})}));
  for(const bytes of [f.bytes.subarray(0,10),Buffer.concat([f.bytes,Buffer.from('EXTRA')]),Buffer.alloc(f.bytes.length,0xff)])
    await assert.rejects(prepareWebDavDocument(f.config,f.observation,f.href,{fetch:async()=>new Response(bytes,{headers:headers(f.bytes)})}));
}));

test('WebDAV Markdown may use a headerless chunked response, preserving actual raw-byte hash',async()=>builtin(async()=>{
  const f=await fixture({name:'one.md'}),h=headers(f.bytes);delete h['content-length'];h['content-type']='text/markdown';
  const result=await prepareWebDavDocument(f.config,f.observation,f.href,{fetch:async()=>new Response(f.bytes,{headers:h})});
  assert.equal(result.receipt.sourceByteHash,hash(f.bytes));assert.equal(result.prepared.document.metadata.type,'markdown');assert.equal(result.receipt.filename,'one.md');
}));

test('conditional reader owns file/config/transport inputs and discards cancelled late bodies',async()=>builtin(async()=>{
  const f=await fixture(),options={fetch:async()=>new Response(f.bytes,{headers:headers(f.bytes)})};
  const pending=prepareWebDavDocument(f.config,f.observation,f.href,options);f.config.source.origin='https://evil.example';f.observation.entries[0].etag='"PRIVATE_CHANGE"';options.fetch=async()=>{throw new Error('MUTATION');};
  const result=await pending;assert.equal(result.receipt.etag,'"v1"');assert.equal(result.receipt.sourceByteHash,hash(f.bytes));
  const g=await fixture(),controller=new AbortController();let finish,cancelled=false;
  const late=prepareWebDavDocument(g.config,g.observation,g.href,{signal:controller.signal,fetch:()=>new Promise(resolve=>finish=resolve)});controller.abort('PRIVATE_ABORT');
  await assert.rejects(late,e=>!e.message.includes('PRIVATE_ABORT'));
  finish(new Response(new ReadableStream({cancel(){cancelled=true;}}),{headers:headers(g.bytes)}));await new Promise(resolve=>setImmediate(resolve));assert.equal(cancelled,true);
}));

test('configuration changes after admission fail rather than silently preparing under another recipe',async()=>builtin(async()=>{
  const f=await fixture(),pending=prepareWebDavDocument(f.config,f.observation,f.href,{fetch:async()=>new Response(f.bytes,{headers:headers(f.bytes)})});
  process.env.RAG_CHUNK_PROFILE='one';await assert.rejects(pending,e=>e.code==='WEBDAV_PREPARATION_SETTINGS_CHANGED');
}));

test('reader cancellation/deadline and stream fragment budgets are enforced before a success',async(t)=>builtin(async()=>{
  const f=await fixture(),controller=new AbortController();controller.abort('PRIVATE_ABORT');let calls=0;
  await assert.rejects(readWebDavObservedFile(f.config,f.observation,f.href,{signal:controller.signal,fetch:async()=>{calls++;return new Response(f.bytes,{headers:headers(f.bytes)});}}));assert.equal(calls,0);
  let now=0;t.mock.method(performance,'now',()=>now);
  try{await assert.rejects(readWebDavObservedFile(f.config,f.observation,f.href,{fetch:async()=>{now=9000;return new Response(f.bytes,{headers:headers(f.bytes)});}}),e=>e.code==='WEBDAV_TIMEOUT');}finally{t.mock.restoreAll();}
  const g=await fixture({length:10000});let count=0,cancelled=false;
  await assert.rejects(readWebDavObservedFile(g.config,g.observation,g.href,{fetch:async()=>new Response(new ReadableStream({pull(c){if(count++<5000)c.enqueue(Uint8Array.of(97));},cancel(){cancelled=true;}}),{headers:{...headers(g.bytes),'content-length':'10000'}})}),e=>e.code==='WEBDAV_LIMIT');assert.equal(cancelled,true);
}));

test('real loopback GET sends If-Match/Basic, performs one request and prepares the received bytes',async()=>builtin(async()=>{
  const f=await fixture();let calls=0;const server=createServer((req,res)=>{
    calls++;assert.equal(req.method,'GET');assert.equal(req.url,f.href);assert.equal(req.headers['if-match'],'"v1"');assert.equal(req.headers.authorization,'Basic '+Buffer.from('fixture:PRIVATE_TOKEN').toString('base64'));
    res.writeHead(200,headers(f.bytes));res.end(f.bytes);
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{const result=await prepareWebDavDocument(f.config,f.observation,f.href,{fetch:(url,init)=>fetch('http://127.0.0.1:'+server.address().port+new URL(url).pathname,init)});
    assert.equal(calls,1);assert.equal(result.receipt.sourceByteHash,hash(f.bytes));
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}));

test('byte provenance binds validator/source while unrelated observations retain the per-file preparation identity',async()=>builtin(async()=>{
  const extra='<d:response><d:href>/kb/other/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
  const a=await fixture(),b=await fixture({extra}),c=await fixture({etag:'"v2"'});
  const prepare=f=>prepareWebDavDocument(f.config,f.observation,f.href,{fetch:async()=>new Response(f.bytes,{headers:{...headers(f.bytes),etag:f.observation.entries.find(e=>e.kind==='file').etag}})});
  const x=await prepare(a),y=await prepare(b),z=await prepare(c);
  assert.notEqual(x.receipt.observationDigest,y.receipt.observationDigest);assert.equal(x.receipt.sourceBindingDigest,y.receipt.sourceBindingDigest);
  assert.equal(x.receipt.chunkHash,y.receipt.chunkHash);assert.notEqual(x.receipt.sourceBindingDigest,z.receipt.sourceBindingDigest);
  assert.equal(x.receipt.sourceByteHash,z.receipt.sourceByteHash);assert.equal(x.receipt.documentVersion,z.receipt.documentVersion);
  const bom=await fixture({name:'one.md',bodyText:'\ufeff# 标题\r\n中文😀\r\n'}),p=await prepare(bom);
  assert.equal(p.receipt.sourceByteHash,hash(bom.bytes));assert.notEqual(p.receipt.sourceByteHash,p.receipt.sourceTextHash);
}));

test('the overall preparation deadline rejects a synchronous result beyond its budget',async(t)=>builtin(async()=>{
  const f=await fixture();let now=0;t.mock.method(performance,'now',()=>now);
  try{await assert.rejects(prepareWebDavDocument(f.config,f.observation,f.href,{fetch:async()=>{now=30001;return new Response(f.bytes,{headers:headers(f.bytes)});}}),e=>e.code==='WEBDAV_PREPARATION_TIMEOUT');}
  finally{t.mock.restoreAll();}
}));

async function batchFixture(files,directories=['/kb/sub/']){
  const f=await fixture(),bodies=new Map(),calls=[];
  const rows=files.map((file,index)=>{
    const href='/kb/'+(file.name??`file-${index}.txt`),bytes=Buffer.from(file.text??'Batch source evidence.');bodies.set(href,bytes);
    return `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>"v1"</d:getetag><d:getcontentlength>${file.length??bytes.length}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  });
  const collection=path=>`<d:response><d:href>${path}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const xml=`<d:multistatus xmlns:d="DAV:">${collection('/kb/')}${rows.join('')}${directories.map(collection).join('')}</d:multistatus>`;
  const observation=await observeWebDavCollection(f.config,{fetch:async()=>new Response(xml,{status:207,headers:{'content-type':'application/xml'}})});
  const fetcher=async(url,init)=>{const href=new URL(url).pathname,bytes=bodies.get(href);calls.push(href);assert.ok(bytes);assert.equal(init.method,'GET');
    assert.equal(init.headers.Authorization,'Basic '+Buffer.from('fixture:PRIVATE_TOKEN').toString('base64'));return new Response(bytes,{headers:headers(bytes)});};
  return {...f,observation,bodies,calls,fetcher};
}

test('batch reads every observed text file exactly once and preserves mixed-format real per-file recipes',async()=>builtin(async()=>{
  const f=await batchFixture([{name:'z.md'},{name:'a.txt'}]);
  const result=await prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher});
  assert.equal(result.schemaVersion,'webdav-batch-preparation/v1');assert.equal(result.fileCount,2);assert.equal(result.observedEntryCount,3);
  assert.deepEqual(f.calls,['/kb/a.txt','/kb/z.md']);assert.deepEqual(result.files.map(x=>x.href),f.calls);assert.deepEqual(result.unreadCollectionHrefs,['/kb/sub/']);
  assert.notEqual(result.files[0].configurationDigest,result.files[1].configurationDigest);assert.ok(!('configurationDigest' in result));
  assert.match(result.preparationRecipeDigest,/^sha256:[a-f0-9]{64}$/);assert.equal(result.contentVerification,'files-read-and-hashed');
  assert.equal(result.sourceBytes,[...f.bodies.values()].reduce((sum,bytes)=>sum+bytes.length,0));assert.equal(result.chunkCount,result.files.reduce((sum,x)=>sum+x.chunkCount,0));
  for(const key of ['knowledgeRevisionVerified','queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(result[key],false);
  assert.equal(result.permissionMapping,'unverified');assert.ok(Object.isFrozen(result.files));assert.ok(!JSON.stringify(result).includes('Batch source evidence'));assert.ok(!JSON.stringify(result).includes('PRIVATE_TOKEN'));
  const {manifestDigest,...base}=result;assert.equal(manifestDigest,hash(canonicalJson(base)));
  const again=await prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher});assert.equal(result.manifestDigest,again.manifestDigest);
  for(const receipt of result.files){const one=await prepareWebDavDocument(f.config,f.observation,receipt.href,{fetch:f.fetcher});assert.equal(receipt.chunkHash,one.receipt.chunkHash);}
}));

test('batch validates every format and declared byte/file budget before the first GET',async()=>builtin(async()=>{
  for(const files of [[{name:'a.txt'},{name:'z.html'}],[{}, {length:WEBDAV_DOCUMENT_LIMITS.bytes+1}],Array.from({length:WEBDAV_BATCH_LIMITS.files+1},()=>({})),Array.from({length:5},()=>({length:WEBDAV_DOCUMENT_LIMITS.bytes}))]){
    const f=await batchFixture(files);await assert.rejects(prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher}));assert.equal(f.calls.length,0);
  }
}));

test('batch owns all selected source metadata and credentials before yielding',async()=>builtin(async()=>{
  const f=await batchFixture([{name:'a.txt'},{name:'b.txt'}]),options={fetch:f.fetcher};
  const pending=prepareWebDavBatch(f.config,f.observation,options);f.config.password='PRIVATE_MUTATION';f.config.source.origin='https://evil.example';
  f.observation.entries[1].etag='"MUTATED"';f.observation.entries.reverse();options.fetch=async()=>{throw new Error('MUTATED_TRANSPORT');};
  const result=await pending;assert.equal(result.fileCount,2);assert.deepEqual(result.files.map(x=>x.etag),['"v1"','"v1"']);
}));

test('a stale later file, config drift or cancellation yields no successful partial manifest',async()=>builtin(async()=>{
  const f=await batchFixture([{},{}]);let calls=0;
  await assert.rejects(prepareWebDavBatch(f.config,f.observation,{fetch:async(...args)=>++calls===2?new Response('PRIVATE_STALE',{status:412}):f.fetcher(...args)}),e=>e.code==='WEBDAV_DOCUMENT_CHANGED'&&!e.message.includes('PRIVATE_STALE'));assert.equal(calls,2);
  const controller=new AbortController(),pending=prepareWebDavBatch(f.config,f.observation,{signal:controller.signal,fetch:f.fetcher});controller.abort('PRIVATE_ABORT');
  await assert.rejects(pending,e=>e.code==='WEBDAV_BATCH_CANCELLED'&&!e.message.includes('PRIVATE_ABORT'));
  const changed=prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher});process.env.RAG_CHUNK_PROFILE='one';await assert.rejects(changed,e=>['WEBDAV_PREPARATION_SETTINGS_CHANGED','WEBDAV_BATCH_SETTINGS_CHANGED'].includes(e.code));
}));

test('batch collection-only snapshots explicitly record no file preparation',async()=>builtin(async()=>{
  const f=await batchFixture([]),result=await prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher});
  assert.equal(result.fileCount,0);assert.equal(result.chunkCount,0);assert.equal(result.sourceBytes,0);assert.equal(result.contentVerification,'no-files');assert.equal(f.calls.length,0);
  assert.deepEqual(result.unreadCollectionHrefs,['/kb/sub/']);assert.deepEqual(result.files,[]);
}));

test('batch total deadline rejects a late result and cumulative actual chunk quota stops further files',async(t)=>builtin(async()=>{
  const f=await batchFixture([{}]);let now=0;t.mock.method(performance,'now',()=>now);
  try{await assert.rejects(prepareWebDavBatch(f.config,f.observation,{fetch:async(...args)=>{now=WEBDAV_BATCH_LIMITS.timeoutMs+1;return f.fetcher(...args);}}),e=>e.code==='WEBDAV_BATCH_TIMEOUT');}finally{t.mock.restoreAll();}
  const many=await batchFixture(Array.from({length:32},()=>({text:'x'.repeat(240000)})));
  assert.ok([...many.bodies.values()].reduce((sum,x)=>sum+x.length,0)<WEBDAV_BATCH_LIMITS.bytes);
  const one=await prepareWebDavDocument(many.config,many.observation,'/kb/file-0.txt',{fetch:many.fetcher});assert.ok(one.receipt.chunkCount*32>WEBDAV_BATCH_LIMITS.chunks);many.calls.length=0;
  const start=performance.now();await assert.rejects(prepareWebDavBatch(many.config,many.observation,{fetch:many.fetcher}),e=>e.code==='WEBDAV_BATCH_LIMIT');
  assert.ok(performance.now()-start<WEBDAV_BATCH_LIMITS.timeoutMs,'chunk quota must fail before timeout');
  assert.equal(many.calls.length,Math.floor(WEBDAV_BATCH_LIMITS.chunks/one.receipt.chunkCount)+1);
}));

test('maximum file count plus long-path collection members fit the canonical manifest budget',async()=>builtin(async()=>{
  const files=Array.from({length:WEBDAV_BATCH_LIMITS.files},(_,i)=>({name:String(i).padStart(3,'0')+'-'+'x'.repeat(480)+'.txt',text:'x'}));
  const directories=Array.from({length:200-files.length},(_,i)=>'/kb/'+i+'-'+'y'.repeat(480)+'/');
  const f=await batchFixture(files,directories),result=await prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher});
  assert.equal(result.fileCount,WEBDAV_BATCH_LIMITS.files);assert.equal(result.observedEntryCount,200);assert.equal(result.unreadCollectionHrefs.length,directories.length);
  assert.ok(Buffer.byteLength(canonicalJson(result))<256*1024);assert.equal(f.calls.length,WEBDAV_BATCH_LIMITS.files);
}));
