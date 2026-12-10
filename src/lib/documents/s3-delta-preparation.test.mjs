import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {coordinatePdfFixture,scanPdfFixture} from '../rag/citations/fixtures/coordinate-pdf.mjs';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {createS3Fixture}=await import('../../../scripts/plan-s3-sync.mjs');
const {observeS3Prefix}=await import('./s3-connector.ts');
const {prepareS3Delta,prepareS3Batch,prepareS3Document,S3_BATCH_LIMITS}=await import('./s3-preparation.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const hash=x=>'sha256:'+createHash('sha256').update(x).digest('hex');
const envKeys=['RAG_DOCUMENT_PARSER','RAG_CHUNK_PROFILE','RAG_PUBLICATION_LEXICAL_PROFILE','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'];
async function builtin(work){const saved=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_LEXICAL_PROFILE:'cjk',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});try{return await work();}finally{for(const k of envKeys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}}}
async function fixture(files=[],prefixes=[],marker){
  const {config}=createS3Fixture(),origin=config.source.origin,byKey=new Map(files.map(file=>['kb/'+file.name,{...file,body:file.body??Buffer.from('S3 delta evidence.')}]));
  const row=(key,file)=>'<Contents><Key>'+encodeURIComponent(key)+'</Key><LastModified>'+(file.modified??'2026-11-22T00:00:00.000Z')+'</LastModified><ETag>'+(file.etag??'"v1"')+'</ETag><Size>'+(file.size??file.body.length)+'</Size></Contents>';
  const items=[...byKey].map(([key,file])=>row(key,file));items.push(...prefixes.map(key=>'<CommonPrefixes><Prefix>'+encodeURIComponent(key)+'</Prefix></CommonPrefixes>'));if(marker)items.push(row('kb/',{body:Buffer.alloc(0),etag:marker}));
  const observation=await observeS3Prefix(config,{fetch:async(url)=>{const token=new URL(url).searchParams.get('continuation-token'),start=token===null?0:Number(token),page=items.slice(start,start+20),next=start+20<items.length?start+20:undefined;
    return new Response('<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>fixture-bucket</Name><Prefix>kb%2F</Prefix><Delimiter>%2F</Delimiter><EncodingType>url</EncodingType><MaxKeys>20</MaxKeys><KeyCount>'+page.length+'</KeyCount><IsTruncated>'+(next!==undefined)+'</IsTruncated>'+page.join('')+(token===null?'':'<ContinuationToken>'+token+'</ContinuationToken>')+(next===undefined?'':'<NextContinuationToken>'+next+'</NextContinuationToken>')+'</ListBucketResult>',{headers:{'content-type':'application/xml'}});
  }}),calls=[];
  const fetcher=async(url,init)=>{const u=new URL(url);assert.equal(u.origin,origin);const key=decodeURIComponent(u.pathname.slice(1)),file=byKey.get(key);assert.ok(file);calls.push(key);assert.equal(init.headers['if-match'],file.etag??'"v1"');assert.equal(init.headers['x-amz-expected-bucket-owner'],'123456789012');assert.equal(init.headers['x-amz-checksum-mode'],undefined);
    return new Response(file.body,{headers:{etag:file.etag??'"v1"','content-type':file.type??(key.endsWith('.md')?'text/markdown':'text/plain'),'content-length':String(file.body.length)}});};
  return {config,observation,calls,fetcher};
}

test('S3 delta prepares exactly added/changed objects and binds metadata-only unchanged/invisible/marker facts honestly',async()=>builtin(async()=>{
  const old=await fixture([{name:'a.txt'},{name:'same.txt'},{name:'gone.txt'}],['kb/old/'],'"marker-v1"'),f=await fixture([{name:'a.txt',etag:'"v2"'},{name:'new.md'},{name:'same.txt'}],['kb/new/'],'"marker-v2"');
  const result=await prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher});assert.equal(result.schemaVersion,'s3-delta-preparation/v1');assert.equal(result.observedEntryCount,4);assert.equal(result.objectCount,2);assert.deepEqual(f.calls,['kb/a.txt','kb/new.md']);
  assert.deepEqual(result.addedKeys,['kb/new.md','kb/new/']);assert.deepEqual(result.changedKeys,['kb/a.txt']);assert.deepEqual(result.unchangedMetadataKeys,['kb/same.txt']);assert.equal(result.unchangedDisposition,'not-prepared-or-reused');assert.equal(result.baselinePreparationVerified,false);assert.equal(result.baselineDigest,old.observation.digest);
  assert.deepEqual(result.noLongerVisible,[{key:'kb/gone.txt',reason:'not-visible-in-current-observation'},{key:'kb/old/',reason:'not-visible-in-current-observation'}]);assert.equal(result.prefixMarkerChanged,true);assert.deepEqual(result.unreadPrefixKeys,['kb/new/']);assert.equal(result.unreadPrefixMarkerKey,'kb/');assert.equal(result.contentVerification,'selected-objects-read-and-hashed');
  for(const key of ['knowledgeRevisionVerified','queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(result[key],false);assert.equal(result.permissionMapping,'unverified');assert.equal(f.observation.contentVerification,'not-read');
  assert.ok(Object.isFrozen(result.noLongerVisible[0]));assert.ok(Object.isFrozen(result.unchangedMetadataKeys));assert.ok(!JSON.stringify(result).includes('S3 delta evidence'));assert.ok(!JSON.stringify(result).includes('fixture-only-secret'));
  const {manifestDigest,...base}=result;assert.equal(manifestDigest,hash(canonicalJson(base)));assert.equal((await prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher})).manifestDigest,manifestDigest);
  for(const receipt of result.objects)assert.deepEqual(receipt,(await prepareS3Document(f.config,f.observation,receipt.key,{fetch:f.fetcher})).receipt);
}));

test('empty delta does not fetch, validate formats or reuse unprepared oversized/unsupported/scan objects',async()=>builtin(async()=>{
  const f=await fixture([{name:'large.html',size:4*1024*1024},{name:'scan.pdf',body:scanPdfFixture(20)}],['kb/sub/'],'"marker"');process.env.PDF_PARSE_OCR_ENABLED='true';
  const result=await prepareS3Delta(f.config,f.observation,structuredClone(f.observation),{fetch:f.fetcher});assert.equal(result.objectCount,0);assert.equal(result.sourceBytes,0);assert.equal(result.chunkCount,0);assert.deepEqual(result.objects,[]);assert.equal(result.contentVerification,'no-selected-objects');assert.equal(result.unchangedMetadataKeys.length,3);assert.equal(result.prefixMarkerChanged,false);assert.equal(f.calls.length,0);
  await assert.rejects(prepareS3Batch(f.config,f.observation,{fetch:f.fetcher}));assert.equal(f.calls.length,0);
}));

test('delta rejects absent/corrupt/foreign baselines and validates config even when no objects are selected',async()=>builtin(async()=>{
  const f=await fixture([{name:'a.txt'}]),tampered=structuredClone(f.observation);tampered.entries[0].size++;
  const foreign=structuredClone(f.observation);foreign.source.readerId='other';const {digest:ignored,...base}=foreign;void ignored;foreign.digest=hash(canonicalJson(base));
  for(const old of [undefined,null,tampered,foreign])await assert.rejects(prepareS3Delta(f.config,f.observation,old,{fetch:f.fetcher}),e=>['S3_BATCH_INVALID','S3_INVALID_SNAPSHOT'].includes(e.code));
  await assert.rejects(prepareS3Delta(f.config,tampered,f.observation,{fetch:f.fetcher}),e=>e.code==='S3_INVALID_SNAPSHOT');
  const other=structuredClone(f.config);other.source.readerId='other';await assert.rejects(prepareS3Delta(other,f.observation,f.observation,{fetch:f.fetcher}),e=>e.code==='S3_INVALID_SNAPSHOT');assert.equal(f.calls.length,0);
}));

test('delta validates all selected object formats, bytes/count and OCR before any GET',async()=>builtin(async()=>{
  const old=await fixture([]);
  for(const files of [[{name:'a.txt'},{name:'z.html'}],Array.from({length:65},(_,i)=>({name:i+'.txt'})),Array.from({length:5},(_,i)=>({name:i+'.txt',size:2*1024*1024}))]){
    const f=await fixture(files);await assert.rejects(prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher}),e=>['S3_DOCUMENT_UNSUPPORTED','S3_BATCH_LIMIT'].includes(e.code));assert.equal(f.calls.length,0);
  }
  const f=await fixture([{name:'a.txt'},{name:'z.pdf',body:coordinatePdfFixture(),type:'application/pdf'}]);process.env.PDF_PARSE_OCR_ENABLED='true';await assert.rejects(prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher}),e=>e.code==='S3_PREPARATION_OCR_UNSUPPORTED');assert.equal(f.calls.length,0);
}));

test('delta owns both observations, selected credentials/source and fetch before yielding',async()=>builtin(async()=>{
  const old=await fixture([{name:'a.txt'}]),f=await fixture([{name:'a.txt',etag:'"v2"'},{name:'b.txt'}]),baseline=old.observation.digest,current=f.observation.digest,options={fetch:f.fetcher};
  const pending=prepareS3Delta(f.config,f.observation,old.observation,options);old.observation.entries.length=0;old.observation.digest='bad';f.observation.entries.length=0;f.observation.digest='bad';f.config.secretAccessKey='PRIVATE_CHANGED';f.config.source.origin='https://evil.example';options.fetch=async()=>{throw new Error('PRIVATE_FETCH');};
  const result=await pending;assert.equal(result.baselineDigest,baseline);assert.equal(result.observationDigest,current);assert.equal(result.objectCount,2);assert.deepEqual(result.objects.map(x=>x.etag),['"v2"','"v1"']);
}));

test('delta yields no successful partial manifest on a stale later source, cancellation or settings drift',async()=>builtin(async()=>{
  const old=await fixture([]),f=await fixture([{name:'a.txt'},{name:'b.txt'}]);let calls=0;
  await assert.rejects(prepareS3Delta(f.config,f.observation,old.observation,{fetch:async(...args)=>++calls===2?new Response('PRIVATE_STALE',{status:412}):f.fetcher(...args)}),e=>e.code==='S3_DOCUMENT_CHANGED'&&!e.message.includes('PRIVATE_'));assert.equal(calls,2);
  const controller=new AbortController(),pending=prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher,signal:controller.signal});controller.abort('PRIVATE_CANCEL');await assert.rejects(pending,e=>e.code==='S3_BATCH_CANCELLED'&&!e.message.includes('PRIVATE_'));
  const drift=prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher});process.env.RAG_CHUNK_PROFILE='one';await assert.rejects(drift,e=>['S3_BATCH_SETTINGS_CHANGED','S3_PREPARATION_SETTINGS_CHANGED'].includes(e.code));
}));

test('selected PDFs use real T06 while unchanged scans are skipped and later selected scans fail explicitly',async()=>builtin(async()=>{
  const scan={name:'scan.pdf',body:scanPdfFixture(20),type:'application/pdf'},old=await fixture([scan]),f=await fixture([scan,{name:'native.pdf',body:coordinatePdfFixture(),type:'application/pdf'}]);
  const result=await prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher});assert.deepEqual(f.calls,['kb/native.pdf']);assert.equal(result.objects[0].ocrState,'not-needed');assert.deepEqual(result.unchangedMetadataKeys,['kb/scan.pdf']);
  const empty=await fixture([]);await assert.rejects(prepareS3Delta(f.config,f.observation,empty.observation,{fetch:f.fetcher}),e=>e.code==='S3_PREPARATION_OCR_REQUIRED');
}));

test('length and lastModified changes select objects even with equal ETags; empty baseline retains full-batch identities',async()=>builtin(async()=>{
  const old=await fixture([{name:'a.txt',size:1},{name:'b.txt',modified:'2026-11-21T00:00:00.000Z'}]),f=await fixture([{name:'a.txt'},{name:'b.txt'}]);
  const delta=await prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher});assert.deepEqual(delta.changedKeys,['kb/a.txt','kb/b.txt']);assert.equal(f.calls.length,2);
  const empty=await fixture([]),all=await prepareS3Delta(f.config,f.observation,empty.observation,{fetch:f.fetcher}),full=await prepareS3Batch(f.config,f.observation,{fetch:f.fetcher});assert.deepEqual(all.objects,full.objects);assert.equal(all.preparationRecipeDigest,full.preparationRecipeDigest);
}));

test('pre-cancelled delta never GETs and the outer monotonic deadline remains enforced',async(t)=>builtin(async()=>{
  const old=await fixture([]),f=await fixture([{name:'a.txt'}]),controller=new AbortController();controller.abort('PRIVATE_CANCEL');await assert.rejects(prepareS3Delta(f.config,f.observation,old.observation,{signal:controller.signal,fetch:f.fetcher}),e=>e.code==='S3_BATCH_CANCELLED');assert.equal(f.calls.length,0);
  let now=0;t.mock.method(performance,'now',()=>now);try{await assert.rejects(prepareS3Delta(f.config,f.observation,old.observation,{fetch:async(...args)=>{now=S3_BATCH_LIMITS.timeoutMs+1;return f.fetcher(...args);}}),e=>e.code==='S3_BATCH_TIMEOUT');}finally{t.mock.restoreAll();}
}));

test('two separately valid maximum observations cannot exceed the combined canonical manifest limit',async()=>builtin(async()=>{
  const names=prefix=>Array.from({length:200},(_,i)=>'kb/'+prefix+i+'-'+'x'.repeat(480)+'/'),old=await fixture([],names('old-')),f=await fixture([],names('new-'));
  await assert.rejects(prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher}),e=>e.code==='S3_BATCH_LIMIT');assert.equal(f.calls.length,0);assert.equal((await prepareS3Batch(f.config,f.observation,{fetch:f.fetcher})).objectCount,0);
}));

test('only invisible objects and a removed root marker still yield an explicit zero-work non-deletion manifest',async()=>builtin(async()=>{
  const old=await fixture([{name:'gone.txt'}],['kb/gone/'],'"old-marker"'),f=await fixture([]),result=await prepareS3Delta(f.config,f.observation,old.observation,{fetch:f.fetcher});
  assert.equal(result.objectCount,0);assert.equal(result.prefixMarkerChanged,true);assert.equal(result.unreadPrefixMarkerKey,null);assert.equal(result.noLongerVisible.length,2);assert.equal(result.checkpointAdvanced,false);assert.equal(result.baselinePreparationVerified,false);assert.equal(result.contentVerification,'no-selected-objects');assert.equal(f.calls.length,0);
}));
