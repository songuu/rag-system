import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {zipSync,strToU8} from 'fflate';
import {coordinatePdfFixture,scanPdfFixture} from '../rag/citations/fixtures/coordinate-pdf.mjs';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {createS3Fixture}=await import('../../../scripts/plan-s3-sync.mjs');
const {observeS3Prefix,captureS3ObjectSelections}=await import('./s3-connector.ts');
const {prepareS3Batch,prepareS3Document,S3_BATCH_LIMITS}=await import('./s3-preparation.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const hash=x=>'sha256:'+createHash('sha256').update(x).digest('hex');
const keys=['RAG_DOCUMENT_PARSER','RAG_CHUNK_PROFILE','RAG_PUBLICATION_LEXICAL_PROFILE','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'];
async function builtin(work){const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_LEXICAL_PROFILE:'cjk',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});try{return await work();}finally{for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}}}
const docx=()=>Buffer.from(zipSync(Object.fromEntries(Object.entries({
  '[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  '_rels/.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  'word/document.xml':'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>S3 batch 中文证据。</w:t></w:r></w:p></w:body></w:document>'
}).map(([k,v])=>[k,strToU8(v)]))));
async function fixture(files=[],prefixes=['kb/sub/'],marker=false){
  const {config}=createS3Fixture(),origin=config.source.origin,filesByKey=new Map(files.map((file,i)=>{const key='kb/'+(file.name??'file-'+String(i).padStart(3,'0')+'.txt');return [key,{...file,key,body:file.body??Buffer.from('Batch S3 evidence.') }];}));
  const items=[...filesByKey.values()].map(file=>`<Contents><Key>${encodeURIComponent(file.key)}</Key><LastModified>2026-11-22T00:00:00.000Z</LastModified><ETag>${file.etag??'"v1"'}</ETag><Size>${file.size??file.body.length}</Size></Contents>`);
  items.push(...prefixes.map(key=>'<CommonPrefixes><Prefix>'+encodeURIComponent(key)+'</Prefix></CommonPrefixes>'));
  if(marker)items.push('<Contents><Key>kb%2F</Key><LastModified>2026-11-22T00:00:00.000Z</LastModified><ETag>"marker"</ETag><Size>0</Size></Contents>');
  const observation=await observeS3Prefix(config,{fetch:async(url)=>{const token=new URL(url).searchParams.get('continuation-token'),start=token===null?0:Number(token),page=items.slice(start,start+20),next=start+20<items.length?start+20:null;
    return new Response('<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>fixture-bucket</Name><Prefix>kb%2F</Prefix><Delimiter>%2F</Delimiter><EncodingType>url</EncodingType><MaxKeys>20</MaxKeys><KeyCount>'+page.length+'</KeyCount><IsTruncated>'+(next!==null)+'</IsTruncated>'+page.join('')+(token===null?'':'<ContinuationToken>'+token+'</ContinuationToken>')+(next===null?'':'<NextContinuationToken>'+next+'</NextContinuationToken>')+'</ListBucketResult>',{headers:{'content-type':'application/xml'}});
  }}),calls=[];
  const fetcher=async(url,init)=>{const u=new URL(url);assert.equal(u.origin,origin);const key=decodeURIComponent(u.pathname.slice(1)),file=filesByKey.get(key);assert.ok(file);calls.push(key);assert.equal(init.headers['if-match'],file.etag??'"v1"');assert.equal(init.headers['x-amz-expected-bucket-owner'],'123456789012');assert.equal(init.headers['x-amz-checksum-mode'],undefined);
    return new Response(file.body,{headers:{etag:file.etag??'"v1"','content-type':file.type??(file.key.endsWith('.md')?'text/markdown':'text/plain'),'content-length':String(file.body.length)}});};
  return {config,observation,calls,fetcher,filesByKey};
}

test('S3 batch prepares all objects in key order with real per-format receipts, deterministic manifest and explicit unread prefixes/marker',async()=>builtin(async()=>{
  const f=await fixture([{name:'z.txt'},{name:'a.md'},{name:'b.pdf',body:coordinatePdfFixture(),type:'application/pdf'},{name:'c.docx',body:docx(),type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'}],['kb/sub/'],true);
  const result=await prepareS3Batch(f.config,f.observation,{fetch:f.fetcher});assert.equal(result.schemaVersion,'s3-batch-preparation/v1');assert.equal(result.objectCount,4);assert.equal(result.observedEntryCount,5);
  assert.deepEqual(f.calls,['kb/a.md','kb/b.pdf','kb/c.docx','kb/z.txt']);assert.deepEqual(result.objects.map(x=>x.key),f.calls);assert.deepEqual(result.unreadPrefixKeys,['kb/sub/']);assert.equal(result.unreadPrefixMarkerKey,'kb/');
  assert.equal(result.contentVerification,'objects-read-and-hashed');assert.equal(result.chunkCount,result.objects.reduce((n,x)=>n+x.chunkCount,0));assert.equal(result.sourceBytes,[...f.filesByKey.values()].reduce((n,x)=>n+x.body.length,0));
  assert.ok(new Set(result.objects.map(x=>x.configurationDigest)).size>1);assert.ok(!('configurationDigest' in result));assert.match(result.preparationRecipeDigest,/^sha256:[a-f0-9]{64}$/);
  for(const k of ['knowledgeRevisionVerified','queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(result[k],false);assert.equal(result.permissionMapping,'unverified');assert.equal(f.observation.contentVerification,'not-read');
  assert.ok(Object.isFrozen(result.objects));assert.ok(!JSON.stringify(result).includes('Batch S3 evidence'));assert.ok(!JSON.stringify(result).includes('fixture-only-secret'));
  const {manifestDigest,...base}=result;assert.equal(manifestDigest,hash(canonicalJson(base)));assert.equal((await prepareS3Batch(f.config,f.observation,{fetch:f.fetcher})).manifestDigest,manifestDigest);
  for(const receipt of result.objects)assert.deepEqual(receipt,(await prepareS3Document(f.config,f.observation,receipt.key,{fetch:f.fetcher})).receipt);
}));

test('all selected formats, source, size, aggregate bytes and OCR policy are checked before first GET',async()=>builtin(async()=>{
  for(const files of [[{name:'a.txt'},{name:'z.html'}],[{size:2*1024*1024+1}],Array.from({length:65},()=>({})),Array.from({length:5},()=>({size:2*1024*1024}))]){
    const f=await fixture(files);await assert.rejects(prepareS3Batch(f.config,f.observation,{fetch:f.fetcher}));assert.equal(f.calls.length,0);
  }
  const f=await fixture([{name:'a.txt'},{name:'z.pdf',body:coordinatePdfFixture(),type:'application/pdf'}]);process.env.PDF_PARSE_OCR_ENABLED='true';await assert.rejects(prepareS3Batch(f.config,f.observation,{fetch:f.fetcher}),e=>e.code==='S3_PREPARATION_OCR_UNSUPPORTED');assert.equal(f.calls.length,0);
}));

test('batch owns entire observation, credentials, source and fetch before first await',async()=>builtin(async()=>{
  const f=await fixture([{},{}]),options={fetch:f.fetcher},pending=prepareS3Batch(f.config,f.observation,options),digest=f.observation.digest;
  f.config.secretAccessKey='PRIVATE_CHANGED';f.config.source.bucket='other-bucket';f.config.source.origin='https://evil.example';f.observation.entries.length=0;f.observation.digest='bad';options.fetch=async()=>{throw new Error('PRIVATE_FETCH');};
  const result=await pending;assert.equal(result.objectCount,2);assert.equal(result.observationDigest,digest);assert.equal(f.calls.length,2);
}));

test('late object changes, scan OCR requirement, settings drift and cancellation produce no successful partial manifest',async()=>builtin(async()=>{
  const f=await fixture([{},{}]);let calls=0;await assert.rejects(prepareS3Batch(f.config,f.observation,{fetch:async(...args)=>++calls===2?new Response('PRIVATE_STALE',{status:412}):f.fetcher(...args)}),e=>e.code==='S3_DOCUMENT_CHANGED'&&!e.message.includes('PRIVATE_'));assert.equal(calls,2);
  const scan=await fixture([{name:'a.txt'},{name:'z.pdf',body:scanPdfFixture(20),type:'application/pdf'}]);await assert.rejects(prepareS3Batch(scan.config,scan.observation,{fetch:scan.fetcher}),e=>e.code==='S3_PREPARATION_OCR_REQUIRED');assert.equal(scan.calls.length,2);
  const controller=new AbortController(),pending=prepareS3Batch(f.config,f.observation,{signal:controller.signal,fetch:f.fetcher});controller.abort('PRIVATE_CANCEL');await assert.rejects(pending,e=>e.code==='S3_BATCH_CANCELLED'&&!e.message.includes('PRIVATE_'));
  const drift=prepareS3Batch(f.config,f.observation,{fetch:f.fetcher});process.env.RAG_CHUNK_PROFILE='one';await assert.rejects(drift,e=>['S3_PREPARATION_SETTINGS_CHANGED','S3_BATCH_SETTINGS_CHANGED'].includes(e.code));
}));

test('empty object set keeps all prefixes/marker unread and still validates source and builtin recipe',async()=>builtin(async()=>{
  const f=await fixture([],['kb/sub/'],true),result=await prepareS3Batch(f.config,f.observation,{fetch:f.fetcher});assert.equal(result.objectCount,0);assert.equal(result.sourceBytes,0);assert.equal(result.chunkCount,0);assert.deepEqual(result.objects,[]);assert.equal(result.contentVerification,'no-objects');assert.equal(result.unreadPrefixMarkerKey,'kb/');assert.deepEqual(result.unreadPrefixKeys,['kb/sub/']);assert.equal(f.calls.length,0);
  const foreign=structuredClone(f.config);foreign.source.readerId='other';await assert.rejects(prepareS3Batch(foreign,f.observation,{fetch:f.fetcher}),e=>e.code==='S3_INVALID_SNAPSHOT');
  process.env.RAG_DOCUMENT_PARSER='docling';await assert.rejects(prepareS3Batch(f.config,f.observation,{fetch:f.fetcher}),e=>e.code==='S3_PREPARATION_UNAVAILABLE');assert.equal(f.calls.length,0);
}));

test('selection rejects duplicate keys and invalid observations before any read',async()=>builtin(async()=>{
  const f=await fixture([{}]);assert.throws(()=>captureS3ObjectSelections(f.config,f.observation,['kb/file-000.txt','kb/file-000.txt']),e=>e.code==='S3_INVALID_RESPONSE');
  const corrupt=structuredClone(f.observation);corrupt.entries[0].etag='"bad"';await assert.rejects(prepareS3Batch(f.config,corrupt,{fetch:f.fetcher}),e=>e.code==='S3_INVALID_SNAPSHOT');assert.equal(f.calls.length,0);
}));

test('batch deadline and pre-cancellation retain exact outer failure codes',async(t)=>builtin(async()=>{
  const f=await fixture([{}]),controller=new AbortController();controller.abort('PRIVATE_CANCEL');await assert.rejects(prepareS3Batch(f.config,f.observation,{fetch:f.fetcher,signal:controller.signal}),e=>e.code==='S3_BATCH_CANCELLED');assert.equal(f.calls.length,0);
  let now=0;t.mock.method(performance,'now',()=>now);try{await assert.rejects(prepareS3Batch(f.config,f.observation,{fetch:async(...args)=>{now=S3_BATCH_LIMITS.timeoutMs+1;return f.fetcher(...args);}}),e=>e.code==='S3_BATCH_TIMEOUT');}finally{t.mock.restoreAll();}
}));

test('actual cumulative chunk quota stops later GETs while raw bytes and elapsed time remain under batch limits',async()=>builtin(async()=>{
  const body=Buffer.from('x'.repeat(240000)),f=await fixture(Array.from({length:32},()=>({body})));assert.ok(32*body.length<S3_BATCH_LIMITS.bytes);
  const one=await prepareS3Document(f.config,f.observation,'kb/file-000.txt',{fetch:f.fetcher});assert.ok(one.receipt.chunkCount*32>S3_BATCH_LIMITS.chunks);f.calls.length=0;const start=performance.now();
  await assert.rejects(prepareS3Batch(f.config,f.observation,{fetch:f.fetcher}),e=>e.code==='S3_BATCH_LIMIT');assert.ok(performance.now()-start<S3_BATCH_LIMITS.timeoutMs);assert.equal(f.calls.length,Math.floor(S3_BATCH_LIMITS.chunks/one.receipt.chunkCount)+1);
}));

test('maximum object count with long-key prefixes fits the canonical manifest budget',async()=>builtin(async()=>{
  const files=Array.from({length:64},(_,i)=>({name:String(i).padStart(3,'0')+'-'+'x'.repeat(480)+'.txt',body:Buffer.from('x')})),prefixes=Array.from({length:136},(_,i)=>'kb/'+i+'-'+'y'.repeat(480)+'/');
  const f=await fixture(files,prefixes,true),result=await prepareS3Batch(f.config,f.observation,{fetch:f.fetcher});assert.equal(result.observedEntryCount,200);assert.equal(result.objectCount,64);assert.equal(result.unreadPrefixKeys.length,136);assert.equal(result.unreadPrefixMarkerKey,'kb/');assert.equal(f.calls.length,64);assert.ok(Buffer.byteLength(canonicalJson(result))<256*1024);
}));

test('valid observations with JSON-expanding keys cannot exceed the canonical output budget or yield a partial manifest',async()=>builtin(async()=>{
  const files=Array.from({length:64},(_,i)=>({name:String(i).padStart(3,'0')+'-'+'"'.repeat(480)+'.txt',body:Buffer.from('x')})),prefixes=Array.from({length:136},(_,i)=>'kb/'+i+'-'+'"'.repeat(480)+'/');
  const f=await fixture(files,prefixes);assert.ok(Buffer.byteLength(canonicalJson(f.observation))<256*1024);
  await assert.rejects(prepareS3Batch(f.config,f.observation,{fetch:f.fetcher}),e=>e.code==='S3_BATCH_LIMIT');assert.equal(f.calls.length,64);
}));
