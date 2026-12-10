import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {coordinatePdfFixture,scanPdfFixture} from '../rag/citations/fixtures/coordinate-pdf.mjs';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {resolveWebDavConnector,observeWebDavCollection}=await import('./webdav-connector.ts');
const {prepareWebDavDocument,prepareWebDavBatch,prepareWebDavDelta,WEBDAV_BATCH_LIMITS}=await import('./webdav-preparation.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const hash=x=>'sha256:'+createHash('sha256').update(x).digest('hex');
const keys=['RAG_DOCUMENT_PARSER','RAG_CHUNK_PROFILE','RAG_PUBLICATION_LEXICAL_PROFILE','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'];
async function builtin(work){const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_LEXICAL_PROFILE:'cjk',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});try{return await work();}finally{for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}}}
async function fixture(items){
  const config=resolveWebDavConnector({RAG_WEBDAV_ORIGIN:'https://delta.example.test',RAG_WEBDAV_COLLECTION_PATH:'/kb/',RAG_WEBDAV_CONNECTOR_ID:'reader',RAG_WEBDAV_READER_ID:'v1',RAG_TENANT_ID:'t',RAG_CORPUS_ID:'c',WEBDAV_USERNAME:'fixture',WEBDAV_PASSWORD:'PRIVATE_TOKEN'});
  const files=items.map(x=>({...x,bytes:x.bytes??Buffer.from('Synthetic delta evidence.')}));
  const row=(name,collection,etag,length)=>`<d:response><d:href>/kb/${name}</d:href><d:propstat><d:prop><d:resourcetype>${collection?'<d:collection/>':''}</d:resourcetype>${collection?'':`<d:getetag>${etag}</d:getetag><d:getcontentlength>${length}</d:getcontentlength>`}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const xml='<d:multistatus xmlns:d="DAV:">'+row('',true)+files.map(x=>row(x.name,x.name.endsWith('/'),x.etag??'"v1"',x.length??x.bytes.length)).join('')+'</d:multistatus>';
  const observation=await observeWebDavCollection(config,{fetch:async()=>new Response(xml,{status:207,headers:{'content-type':'application/xml'}})}),calls=[];
  const fetcher=async(url,init)=>{assert.equal(new URL(url).origin,config.source.origin);const file=files.find(x=>'/kb/'+x.name===new URL(url).pathname);assert.ok(file);calls.push('/kb/'+file.name);
    assert.equal(init.headers.Authorization,'Basic '+Buffer.from('fixture:PRIVATE_TOKEN').toString('base64'));assert.equal(init.headers['If-Match'],file.etag??'"v1"');
    return new Response(file.bytes,{headers:{'content-type':file.type??'text/plain; charset=utf-8',etag:file.etag??'"v1"','content-length':String(file.bytes.length)}});};
  return {config,observation,calls,fetcher};
}

test('delta prepares only added/changed files in href order and never reuses metadata-only unchanged evidence',async()=>builtin(async()=>{
  const old=await fixture([{name:'a.txt'},{name:'same.txt'},{name:'gone.txt'},{name:'old/'}]);
  const f=await fixture([{name:'a.txt',etag:'"v2"'},{name:'new.md'},{name:'same.txt'},{name:'new/'}]);
  const result=await prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:f.fetcher});
  assert.equal(result.schemaVersion,'webdav-delta-preparation/v1');assert.equal(result.observedEntryCount,4);assert.equal(result.fileCount,2);
  assert.deepEqual(f.calls,['/kb/a.txt','/kb/new.md']);assert.deepEqual(result.files.map(x=>x.href),f.calls);
  assert.deepEqual(result.addedHrefs,['/kb/new.md','/kb/new/']);assert.deepEqual(result.changedHrefs,['/kb/a.txt']);
  assert.deepEqual(result.unchangedMetadataHrefs,['/kb/same.txt']);assert.equal(result.unchangedDisposition,'not-prepared-or-reused');
  assert.deepEqual(result.unreadCollectionHrefs,['/kb/new/']);assert.deepEqual(result.noLongerVisible,[{href:'/kb/gone.txt',reason:'not-visible-in-current-observation'},{href:'/kb/old/',reason:'not-visible-in-current-observation'}]);
  assert.equal(result.baselineDigest,old.observation.digest);assert.equal(result.baselinePreparationVerified,false);assert.equal(result.contentVerification,'selected-files-read-and-hashed');
  assert.equal(result.chunkCount,result.files.reduce((n,x)=>n+x.chunkCount,0));
  for(const key of ['knowledgeRevisionVerified','queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(result[key],false);
  assert.equal(result.permissionMapping,'unverified');assert.equal(f.observation.contentVerification,'not-read');assert.ok(!JSON.stringify(result).includes('Synthetic delta evidence'));assert.ok(!JSON.stringify(result).includes('PRIVATE_TOKEN'));
  const {manifestDigest,...base}=result;assert.equal(manifestDigest,hash(canonicalJson(base)));assert.ok(Object.isFrozen(result.unchangedMetadataHrefs));assert.ok(Object.isFrozen(result.noLongerVisible[0]));
  const again=await prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:f.fetcher});assert.equal(again.manifestDigest,manifestDigest);
  for(const receipt of result.files){const one=await prepareWebDavDocument(f.config,f.observation,receipt.href,{fetch:f.fetcher});assert.deepEqual(receipt,one.receipt);}
}));

test('empty delta skips unchanged unsupported/oversized files and records no content reuse or verification',async()=>builtin(async()=>{
  const f=await fixture([{name:'unchanged.html',length:4*1024*1024},{name:'scan.pdf',bytes:scanPdfFixture(20)},{name:'sub/'}]);
  process.env.PDF_PARSE_OCR_ENABLED='true';
  const result=await prepareWebDavDelta(f.config,f.observation,structuredClone(f.observation),{fetch:f.fetcher});
  assert.equal(f.calls.length,0);assert.equal(result.fileCount,0);assert.equal(result.sourceBytes,0);assert.equal(result.chunkCount,0);assert.deepEqual(result.files,[]);
  assert.equal(result.contentVerification,'no-selected-files');assert.equal(result.unchangedMetadataHrefs.length,3);assert.equal(result.baselinePreparationVerified,false);
  assert.deepEqual(result.unreadCollectionHrefs,['/kb/sub/']);
  await assert.rejects(prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher}));assert.equal(f.calls.length,0);
}));

test('delta rejects missing/corrupt/foreign baselines, current observations and empty-selection source mismatches before GET',async()=>builtin(async()=>{
  const f=await fixture([{name:'a.txt'}]),tampered=structuredClone(f.observation);tampered.entries[0].etag='"PRIVATE_TAMPER"';
  const foreign=await fixture([{name:'a.txt'}]);foreign.observation.source.readerId='other';
  const {digest:ignored,...base}=foreign.observation;void ignored;foreign.observation.digest=hash(canonicalJson(base));
  for(const previous of [undefined,null,tampered,foreign.observation])await assert.rejects(prepareWebDavDelta(f.config,f.observation,previous,{fetch:f.fetcher}),e=>['WEBDAV_BATCH_INVALID','WEBDAV_INVALID_SNAPSHOT'].includes(e.code)&&!e.message.includes('PRIVATE_'));
  await assert.rejects(prepareWebDavDelta(f.config,tampered,f.observation,{fetch:f.fetcher}),e=>e.code==='WEBDAV_INVALID_SNAPSHOT');
  const other=structuredClone(f.config);other.source.readerId='other';await assert.rejects(prepareWebDavDelta(other,f.observation,f.observation,{fetch:f.fetcher}),e=>e.code==='WEBDAV_INVALID_SNAPSHOT');
  assert.equal(f.calls.length,0);
}));

test('delta validates the whole selected set and its aggregate budgets before any GET',async()=>builtin(async()=>{
  const old=await fixture([]);
  for(const items of [[{name:'a.txt'},{name:'z.html'}],Array.from({length:65},(_,i)=>({name:i+'.txt'})),Array.from({length:5},(_,i)=>({name:i+'.txt',length:2*1024*1024}))]){
    const f=await fixture(items);await assert.rejects(prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:f.fetcher}),e=>['WEBDAV_DOCUMENT_UNSUPPORTED','WEBDAV_BATCH_LIMIT'].includes(e.code));assert.equal(f.calls.length,0);
  }
}));

test('delta owns both observations, source credentials and transport before yielding',async()=>builtin(async()=>{
  const old=await fixture([{name:'a.txt'}]),f=await fixture([{name:'a.txt',etag:'"v2"'},{name:'b.txt'}]),baseline=old.observation.digest;
  const expected=structuredClone(f.observation),options={fetch:f.fetcher};
  const pending=prepareWebDavDelta(f.config,f.observation,old.observation,options);
  f.config.password='PRIVATE_MUTATED';old.observation.entries.length=0;old.observation.digest='bad';f.observation.entries.length=0;options.fetch=async()=>{throw new Error('PRIVATE_FETCH');};
  const result=await pending;assert.equal(result.baselineDigest,baseline);assert.equal(result.observationDigest,expected.digest);assert.equal(result.fileCount,2);
  assert.deepEqual(result.files.map(x=>x.etag),['"v2"','"v1"']);
}));

test('delta fails without partial success on a stale later file, settings drift or cancellation',async()=>builtin(async()=>{
  const old=await fixture([]),f=await fixture([{name:'a.txt'},{name:'b.txt'}]);let calls=0;
  await assert.rejects(prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:async(...args)=>++calls===2?new Response('PRIVATE_STALE',{status:412}):f.fetcher(...args)}),e=>e.code==='WEBDAV_DOCUMENT_CHANGED'&&!e.message.includes('PRIVATE_'));assert.equal(calls,2);
  const controller=new AbortController(),pending=prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:f.fetcher,signal:controller.signal});controller.abort('PRIVATE_CANCEL');
  await assert.rejects(pending,e=>e.code==='WEBDAV_BATCH_CANCELLED'&&!e.message.includes('PRIVATE_'));
  const changed=prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:f.fetcher});process.env.RAG_CHUNK_PROFILE='one';
  await assert.rejects(changed,e=>['WEBDAV_PREPARATION_SETTINGS_CHANGED','WEBDAV_BATCH_SETTINGS_CHANGED'].includes(e.code));
}));

test('delta selected PDFs use real preparation and scan classification with no OCR fallback',async()=>builtin(async()=>{
  const scan={name:'scan.pdf',type:'application/pdf',bytes:scanPdfFixture(20)},old=await fixture([scan]);
  const f=await fixture([scan,{name:'native.pdf',type:'application/pdf',bytes:coordinatePdfFixture()}]);
  const result=await prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:f.fetcher});assert.deepEqual(f.calls,['/kb/native.pdf']);assert.equal(result.files[0].ocrState,'not-needed');
  assert.deepEqual(result.unchangedMetadataHrefs,['/kb/scan.pdf']);
  const empty=await fixture([]);await assert.rejects(prepareWebDavDelta(f.config,f.observation,empty.observation,{fetch:f.fetcher}),e=>e.code==='WEBDAV_PREPARATION_OCR_REQUIRED');
}));

test('delta keeps the shared monotonic deadline and pre-aborted calls perform no GET',async(t)=>builtin(async()=>{
  const old=await fixture([]),f=await fixture([{name:'a.txt'}]);const controller=new AbortController();controller.abort('PRIVATE_CANCEL');
  await assert.rejects(prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:f.fetcher,signal:controller.signal}),e=>e.code==='WEBDAV_BATCH_CANCELLED');assert.equal(f.calls.length,0);
  let now=0;t.mock.method(performance,'now',()=>now);
  try{await assert.rejects(prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:async(...args)=>{now=WEBDAV_BATCH_LIMITS.timeoutMs+1;return f.fetcher(...args);}}),e=>e.code==='WEBDAV_BATCH_TIMEOUT');}finally{t.mock.restoreAll();}
}));

test('delta detects length-only changes and an empty baseline retains full-batch file identities',async()=>builtin(async()=>{
  const old=await fixture([{name:'a.txt',length:1}]),f=await fixture([{name:'a.txt'},{name:'sub/'}]);
  const changed=await prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:f.fetcher});assert.deepEqual(changed.changedHrefs,['/kb/a.txt']);assert.equal(f.calls.length,1);
  const empty=await fixture([]),delta=await prepareWebDavDelta(f.config,f.observation,empty.observation,{fetch:f.fetcher}),full=await prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher});
  assert.deepEqual(delta.files,full.files);assert.equal(delta.preparationRecipeDigest,full.preparationRecipeDigest);assert.equal(delta.chunkCount,full.chunkCount);
}));

test('delta bounds the combined manifest even when each maximum-size observation is valid',async()=>builtin(async()=>{
  const entries=prefix=>Array.from({length:200},(_,i)=>({name:prefix+i+'-'+'x'.repeat(485)+'/'}));
  const old=await fixture(entries('old-')),f=await fixture(entries('new-'));
  await assert.rejects(prepareWebDavDelta(f.config,f.observation,old.observation,{fetch:f.fetcher}),e=>e.code==='WEBDAV_BATCH_LIMIT');assert.equal(f.calls.length,0);
  const full=await prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher});assert.equal(full.observedEntryCount,200);assert.equal(full.fileCount,0);
}));
