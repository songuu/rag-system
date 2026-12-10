import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

registerHooks({ resolve(specifier, context, nextResolve) {
  try { return nextResolve(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !specifier.endsWith('.ts')) {
      return nextResolve(specifier + '.ts', context);
    }
    throw error;
  }
} });
const { dismissPublicationRecord, isPublicationPending, loadPublicationRecords, parsePublicationCapability, parsePublicationRecords,
  publicationPhase, PublicationRequestRejectedError, savePublicationRecords, submitPublicationFile, submitStoredPublicationFile,
  PUBLICATION_STORAGE_KEY, PUBLICATION_MAX_BYTES, PUBLICATION_PREVIEW_MAX_BYTES, validatePublicationFile, fetchDocumentWorkspace } = await import('./publication-client.ts');
const {previewPublicationFile,submitPreviewedPublicationFile}=await import('./publication-client.ts');

const requestId = '1fdfd827-b0da-4fd1-a99b-2f434e7f473b';
const record = { requestId, documentId: `upload:${requestId}`, name: 'a.txt', createdAt: new Date().toISOString(), phase: 'unknown' };
function memoryStorage() {
  const entries = new Map();
  return { get length() { return entries.size; }, key(index) { return [...entries.keys()][index] ?? null; },
    getItem(key) { return entries.get(key) ?? null; }, setItem(key, value) { entries.set(key, String(value)); }, removeItem(key) { entries.delete(key); } };
}
function nextRecord() { const requestId = randomUUID(); return { ...record, requestId, documentId: `upload:${requestId}` }; }
const previewBody={success:true,chunkHash:'sha256:'+'a'.repeat(64),configurationDigest:'sha256:'+'b'.repeat(64),
  splitter:{name:'recursive-character',revision:'pipeline/v1',chunkSize:500,chunkOverlap:50},chunks:[{content:'body',startOffset:0,endOffset:4}]};

test('metadata values and scope freeze before reads, bind preview and raw confirmation without durable values',async()=>{
  const schema={enabled:true,scope:{tenantId:'t',corpusId:'c'},knowledgeConfig:{source:'active',revision:'1',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)},fields:[{name:'approved',type:'boolean',required:true}],defaultFilterCount:0};
  const options={schema,values:{approved:false}},storage=memoryStorage(),item=nextRecord();let finish;
  const file=new File(['body'],'a.txt');Object.defineProperty(file,'arrayBuffer',{value:()=>new Promise(resolve=>{finish=()=>resolve(new TextEncoder().encode('body').buffer);})});
  const pending=previewPublicationFile(file,item,async(_url,opts)=>{
    assert.deepEqual(JSON.parse(opts.body).documentMetadata,{approved:false});assert.equal(opts.headers['x-rag-corpus-id'],'c');
    return Response.json({...previewBody,documentMetadata:{approved:false}});
  },undefined,options);
  options.values.approved=true;schema.scope.corpusId='different';schema.knowledgeConfig.revision='2';finish();
  const snapshot=await pending;
  const result=await submitPreviewedPublicationFile(snapshot,storage,async(_url,opts)=>{
    assert.deepEqual(JSON.parse(decodeURIComponent(opts.headers.get('x-rag-document-metadata'))),{approved:false});
    assert.equal(opts.headers.get('x-rag-knowledge-config-revision'),'1');assert.equal(opts.headers.get('x-rag-corpus-id'),'c');
    return Response.json({success:true,status:'accepted',requestId:item.requestId,documentId:item.documentId},{status:202});
  });assert.equal(result.phase,'pending');assert.equal(JSON.stringify(Array.from({length:storage.length},(_,i)=>storage.getItem(storage.key(i)))).includes('approved'),false);
});
test('metadata response must echo the requested values; known configuration drift is a definite rejection',async()=>{
  const schema={enabled:true,scope:{tenantId:'t',corpusId:'c'},knowledgeConfig:{source:'active',revision:'1',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)},fields:[{name:'approved',type:'boolean',required:true}],defaultFilterCount:0};
  await assert.rejects(previewPublicationFile(new File(['body'],'a.txt'),nextRecord(),async()=>Response.json(previewBody),undefined,{schema,values:{approved:false}}));
  const storage=memoryStorage(),item=nextRecord();
  await assert.rejects(submitStoredPublicationFile(new File(['body'],'a.txt'),item,storage,async(_url,opts)=>{
    assert.equal(opts.headers.get('x-rag-knowledge-config-revision'),'1');
    return Response.json({error:{code:'KNOWLEDGE_CONFIG_CHANGED'}},{status:409});
  },undefined,{schema,values:{approved:false}}),e=>e instanceof PublicationRequestRejectedError);
  assert.equal(loadPublicationRecords(storage)[0].phase,'failed');
});
test('preview retains the exact payload, stays outside durable storage and submits its hash once',async()=>{
  const storage=memoryStorage();let reads=0,previewRequest,submitted;
  const file=new File(['body'],'a.txt');Object.defineProperty(file,'arrayBuffer',{value:async()=>{reads++;return new TextEncoder().encode(reads===1?'body':'changed').buffer;}});
  const prepared=await previewPublicationFile(file,record,async(url,opts)=>{assert.match(url,/\/preview$/);previewRequest=JSON.parse(opts.body);return Response.json(previewBody);});
  assert.equal(storage.length,0);
  const result=await submitPreviewedPublicationFile(prepared,storage,async(_url,opts)=>{
    submitted=opts;assert.equal(loadPublicationRecords(storage).length,1);
    return Response.json({success:true,status:'accepted',requestId:record.requestId,documentId:record.documentId},{status:202});
  });
  assert.equal(result.phase,'pending');assert.equal(reads,1);
  assert.equal(Buffer.from(await submitted.body.arrayBuffer()).toString('base64'),previewRequest.contentBase64);
  assert.equal(new Headers(submitted.headers).get('x-rag-expected-chunk-hash'),previewBody.chunkHash);
  await assert.rejects(submitPreviewedPublicationFile(prepared,storage,async()=>{throw new Error('must not dispatch');}));
});
test('malformed preview and known preview drift fail without unresolved requests',async()=>{
  for(const body of [{...previewBody,chunkHash:'bad'},{...previewBody,chunks:[{content:'body',startOffset:0,endOffset:99}]},
    {...previewBody,chunks:[]},{...previewBody,chunks:[{content:'body',startOffset:0,endOffset:4,pageNumber:'bad'}]}]) {
    await assert.rejects(previewPublicationFile(new File(['body'],'a.txt'),nextRecord(),async()=>Response.json(body)));
  }
  const storage=memoryStorage(),item=nextRecord();
  const prepared=await previewPublicationFile(new File(['body'],'a.txt'),item,async()=>Response.json(previewBody));
  await assert.rejects(submitPreviewedPublicationFile(prepared,storage,async()=>Response.json({error:{code:'PUBLICATION_PREVIEW_CHANGED'}},{status:409})),e=>e instanceof PublicationRequestRejectedError);
  assert.equal(loadPublicationRecords(storage)[0].phase,'failed');
  assert.equal(loadPublicationRecords(storage).filter(isPublicationPending).length,0);
});
test('request identity is frozen before file read or preview awaits',async()=>{
  const mutable=nextRecord(),original={...mutable};let finish,started;
  const dispatched=new Promise(resolve=>{started=resolve;});
  const pending=previewPublicationFile(new File(['body'],'a.txt'),mutable,async()=>{started();return new Promise(resolve=>{finish=resolve;});});
  await dispatched;const replacement=nextRecord();Object.assign(mutable,replacement);
  finish(Response.json(previewBody));const snapshot=await pending;
  assert.equal(snapshot.record.requestId,original.requestId);
  const storage=memoryStorage();
  await submitPreviewedPublicationFile(snapshot,storage,async(_url,options)=>{
    assert.equal(new Headers(options.headers).get('x-rag-request-id'),original.requestId);
    return Response.json({success:true,status:'accepted',requestId:original.requestId,documentId:original.documentId},{status:202});
  });
  assert.equal(loadPublicationRecords(storage)[0].requestId,original.requestId);
});
test('capability must be explicit and unknown configuration cannot select a legacy write', () => {
  assert.deepEqual(parsePublicationCapability({ success: true, mode: 'unified', acceptsUploads: false }), { mode: 'unified', acceptsUploads: false });
  assert.throws(() => parsePublicationCapability({ success: false }));
  assert.throws(() => parsePublicationCapability({ success: true, mode: 'off', acceptsUploads: true }));
});

test('unified workspace never probes legacy Milvus or pipeline status',async()=>{
  const paths=[];
  const result=await fetchDocumentWorkspace(async path=>{paths.push(path);
    return Response.json(path.includes('capabilities')?{success:true,mode:'unified',acceptsUploads:true}:{success:true});
  });
  assert.equal(result.capability.mode,'unified');assert.equal(result.milvus,null);
  assert.ok(!paths.some(path=>path.includes('/milvus')||path.includes('/pipeline')));
  let unknownCalls=0;
  await assert.rejects(fetchDocumentWorkspace(async()=>{unknownCalls++;return Response.json({success:false},{status:503});}));
  assert.equal(unknownCalls,1);
});
test('restored identities are tied to their original document ID', () => {
  assert.deepEqual(parsePublicationRecords(JSON.stringify([record, { ...record, documentId: 'wrong' }])), [record]);
  assert.deepEqual(parsePublicationRecords('invalid'), []);
});
test('only the matching current published head is displayed as published', () => {
  assert.equal(publicationPhase({ success: true, requestId, status: { attemptState: 'published', currentlyActive: true } }, requestId), 'published');
  assert.equal(publicationPhase({ success: true, requestId, status: { attemptState: 'published', currentlyActive: false } }, requestId), 'unknown');
  assert.equal(publicationPhase({ success: true, requestId: 'wrong', status: { currentlyActive: true, attemptState: 'published' } }, requestId), 'unknown');
  assert.equal(publicationPhase({ success: true, requestId, status: { queueState: 'queued' } }, requestId), 'pending');
  assert.equal(publicationPhase({ success: true, requestId, status: { ingestionState: 'running', queueState: 'queued' } }, requestId), 'pending');
  assert.equal(publicationPhase({ success: true, requestId, status: { ingestionState: 'prepared', currentlyActive: false } }, requestId), 'unknown');
  assert.equal(publicationPhase({ success: true, requestId, status: { ingestionState: 'cancelled', attemptState: 'failed' } }, requestId), 'failed');
});
test('upload reports accepted and unknown without sending a second request', async () => {
  const file = new File(['原文'], 'a.txt', { type: 'text/plain' }); let calls = 0;
  assert.equal(await submitPublicationFile(file, record, async (_url, options) => {
    calls++; assert.equal(new Headers(options.headers).get('x-rag-request-id'), requestId);
    assert.equal(options.body,file);
    assert.equal(await options.body.text(), '原文');
    return Response.json({ success: true, status: 'accepted', requestId, documentId: record.documentId }, { status: 202 });
  }), 'pending');
  assert.equal(calls, 1);
  assert.equal(await submitPublicationFile(file, record, async () => { calls++; throw new TypeError('network'); }), 'unknown');
  assert.equal(calls, 2);
  assert.equal(await submitPublicationFile(file, record, async () => Response.json({ status: 'unknown' }, { status: 503 })), 'unknown');
  assert.equal(await submitPublicationFile(file, record, async () => Response.json({ error: 'conflict' }, { status: 409 })), 'unknown');
});
test('invalid files and cancelled preparation cannot dispatch a request', async () => {
  let calls = 0; const fetcher = async () => { calls++; return Response.json({}); };
  await assert.rejects(submitPublicationFile(new File(['x'], 'source.exe'), record, fetcher));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(submitPublicationFile(new File(['x'], 'source.txt'), record, fetcher, controller.signal));
  assert.equal(calls, 0);
});
test('stale tabs writing distinct requests cannot overwrite each other or regress confirmed results', () => {
  const storage = memoryStorage(); const first = nextRecord(); const second = nextRecord();
  savePublicationRecords(storage, [first]);
  // A second tab still has its original empty snapshot, then writes its own ID.
  savePublicationRecords(storage, [second]);
  assert.deepEqual(new Set(loadPublicationRecords(storage).map(item => item.requestId)), new Set([first.requestId, second.requestId]));
  savePublicationRecords(storage, [{ ...first, phase: 'published' }]);
  savePublicationRecords(storage, [first, { ...second, phase: 'pending' }]);
  assert.equal(loadPublicationRecords(storage).find(item => item.requestId === first.requestId).phase, 'published');
  assert.equal(loadPublicationRecords(storage).find(item => item.requestId === second.requestId).phase, 'pending');
  // Simulate another tab committing a terminal result between this tab's
  // identity read and its subsequent stale phase write.
  const third = nextRecord(); savePublicationRecords(storage, [third]);
  let interleave = true;
  const racing = { ...storage, get length() { return storage.length; }, getItem(key) {
    const stale = storage.getItem(key);
    if (interleave && key.endsWith(third.requestId)) {
      interleave = false;
      savePublicationRecords(storage, [{ ...third, phase: 'published' }]);
    }
    return stale;
  } };
  savePublicationRecords(racing, [{ ...third, phase: 'pending' }]);
  assert.equal(loadPublicationRecords(storage).find(item => item.requestId === third.requestId).phase, 'published');
});
test('legacy aggregate migration keeps every identity and only completed records may be dismissed', () => {
  const storage = memoryStorage(); const first = nextRecord(); const second = nextRecord();
  storage.setItem(PUBLICATION_STORAGE_KEY, JSON.stringify([first, second]));
  savePublicationRecords(storage, [{ ...first, phase: 'failed' }]);
  assert.equal(storage.getItem(PUBLICATION_STORAGE_KEY), null);
  assert.equal(loadPublicationRecords(storage).length, 2);
  assert.throws(() => dismissPublicationRecord(storage, second.requestId));
  assert.deepEqual(dismissPublicationRecord(storage, first.requestId).map(item => item.requestId), [second.requestId]);
  savePublicationRecords(storage, [{ ...first, phase: 'published' }]);
  assert.deepEqual(loadPublicationRecords(storage).map(item => item.requestId), [second.requestId]);
});
test('definite HTTP refusals become failed and cannot fill the unresolved request limit', async () => {
  const storage = memoryStorage(); const file = new File(['body'], 'a.txt'); let calls = 0;
  for (let index = 0; index < 22; index++) {
    const item = nextRecord();
    await assert.rejects(submitStoredPublicationFile(file, item, storage, async () => {
      calls++; assert.ok(loadPublicationRecords(storage).some(saved => saved.requestId === item.requestId));
      return Response.json({ error: { message: 'not permitted' } }, { status: 403 });
    }), error => error instanceof PublicationRequestRejectedError && error.requestId === item.requestId);
  }
  assert.equal(calls, 22);
  assert.equal(loadPublicationRecords(storage).filter(isPublicationPending).length, 0);
  assert.equal(loadPublicationRecords(storage).filter(item => item.phase === 'failed').length, 22);
  const accepted = nextRecord();
  assert.equal((await submitStoredPublicationFile(file, accepted, storage, async () => Response.json({ success: true,
    status: 'accepted', requestId: accepted.requestId, documentId: accepted.documentId }, { status: 202 }))).phase, 'pending');
});
test('server failures, duplicate IDs and lost transport remain unresolved and never resend', async () => {
  const storage = memoryStorage(); const file = new File(['body'], 'a.txt'); let calls = 0;
  for (const status of [409, 500, 503]) {
    const item = nextRecord();
    assert.equal((await submitStoredPublicationFile(file, item, storage, async () => { calls++; return Response.json({}, { status }); })).phase, 'unknown');
  }
  const lost = nextRecord();
  assert.equal((await submitStoredPublicationFile(file, lost, storage, async () => { calls++; throw new Error('connection reset'); })).phase, 'unknown');
  assert.equal(calls, 4);
  assert.equal(loadPublicationRecords(storage).filter(isPublicationPending).length, 4);
});
test('pre-dispatch cancellation does not consume unresolved capacity', async () => {
  const storage = memoryStorage(); let sent = 0;
  const file = new File(['body'], 'a.txt');const controller=new AbortController();controller.abort();
  for (let index = 0; index < 22; index++) {
    const item = nextRecord();
    await assert.rejects(submitStoredPublicationFile(file, item, storage, async () => { sent++; return Response.json({}); },controller.signal));
  }
  assert.equal(sent, 0);
  assert.equal(loadPublicationRecords(storage).filter(isPublicationPending).length, 0);
});
test('cancellation during a delayed preview read cannot dispatch or create an unresolved identity', async () => {
  const storage = memoryStorage(); const item = nextRecord(); const controller = new AbortController(); let sent = 0;
  let finishRead;
  const file = new File(['body'], 'a.txt');
  Object.defineProperty(file, 'arrayBuffer', { value: () => new Promise(resolve => { finishRead = resolve; }) });
  const upload = previewPublicationFile(file, item, async () => { sent++; return Response.json({}); }, controller.signal);
  controller.abort();
  await assert.rejects(upload);
  finishRead(new TextEncoder().encode('body').buffer);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(sent, 0);
  assert.equal(loadPublicationRecords(storage).length,0);
});

test('raw upload keeps Chinese metadata in headers and never eagerly reads the file', async () => {
  const file=new File(['source'],'采购流程.txt',{type:'text/plain'});let reads=0;
  Object.defineProperty(file,'arrayBuffer',{value:async()=>{reads++;throw new Error('raw uploads must not read eagerly');}});
  const item=nextRecord();
  assert.equal(await submitPublicationFile(file,item,async(url,options)=>{
    assert.equal(url,'/rag-api/documents/publications');assert.equal(options.body,file);
    const headers=new Headers(options.headers);
    assert.equal(headers.get('x-rag-filename'),encodeURIComponent('采购流程.txt'));
    assert.equal(headers.get('content-type'),'text/plain');assert.equal(headers.get('x-rag-request-id'),item.requestId);
    return Response.json({success:true,status:'accepted',requestId:item.requestId,documentId:item.documentId},{status:202});
  }),'pending');
  assert.equal(reads,0);
});

test('raw transport accepts exactly 50 MiB and rejects one extra byte before dispatch',async()=>{
  assert.equal(PUBLICATION_MAX_BYTES,50*1024*1024);assert.equal(PUBLICATION_PREVIEW_MAX_BYTES,2*1024*1024);
  const file=new File([new Uint8Array(PUBLICATION_MAX_BYTES)],'source.pdf');let calls=0;
  assert.doesNotThrow(()=>validatePublicationFile(file));
  await submitPublicationFile(file,nextRecord(),async(_url,options)=>{calls++;assert.equal(options.body,file);return Response.json({},{status:503});});
  const oversized=new File([file,'x'],'source.pdf');
  await assert.rejects(submitPublicationFile(oversized,nextRecord(),async()=>{calls++;return Response.json({});}));
  await assert.rejects(previewPublicationFile(file,nextRecord(),async()=>{calls++;return Response.json({});}));
  assert.equal(calls,1);
});

test('raw stored upload freezes its original request identity across the network await',async()=>{
  const mutable=nextRecord(),original={...mutable},storage=memoryStorage();let resolve;
  const response=new Promise(finish=>{resolve=finish;});
  const pending=submitStoredPublicationFile(new File(['source'],'a.txt'),mutable,storage,async()=>response);
  Object.assign(mutable,nextRecord());
  resolve(Response.json({success:true,status:'accepted',requestId:original.requestId,documentId:original.documentId},{status:202}));
  assert.equal((await pending).phase,'pending');
  assert.equal(loadPublicationRecords(storage)[0].requestId,original.requestId);
});

test('failed preview read does not send bytes or retain a preview',async()=>{
  const file=new File(['source'],'a.txt');let calls=0;
  Object.defineProperty(file,'arrayBuffer',{value:async()=>{throw new Error('read failure');}});
  await assert.rejects(previewPublicationFile(file,nextRecord(),async()=>{calls++;return Response.json(previewBody);}));
  assert.equal(calls,0);
});
test('cancellation after dispatch remains unknown', async () => {
  const storage = memoryStorage(); const item = nextRecord(); const controller = new AbortController(); let sent = 0; let started;
  const dispatched = new Promise(resolve => { started = resolve; });
  const upload = submitStoredPublicationFile(new File(['body'], 'a.txt'), item, storage, async (_url, options) => {
    sent++; started();
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true }));
  }, controller.signal);
  await dispatched; controller.abort();
  assert.equal((await upload).phase, 'unknown');
  assert.equal(sent, 1);
  assert.equal(loadPublicationRecords(storage).find(saved => saved.requestId === item.requestId).phase, 'unknown');
});

function mappedPreview() {
  const sourceTextHash = 'sha256:' + 'c'.repeat(64), processedTextHash = 'sha256:' + 'd'.repeat(64);
  return { ...previewBody, sourceTextHash, processedTextHash, rawSourceTextHash: 'sha256:' + 'e'.repeat(64), ocrState: 'not-applicable',
    chunks: [{ content: 'A B', startOffset: 0, endOffset: 4, processedStartOffset: 0, processedEndOffset: 3,
      sourceMap: { version: 'source-map/v1', flags: { normalizeWhitespace: true, removeUrls: false, removeEmails: false },
        recipeDigest: 'sha256:' + 'f'.repeat(64), originalTextHash: sourceTextHash, processedTextHash,
        originalTextLength: 4, processedTextLength: 3, processedStartOffset: 0, processedEndOffset: 3,
        sourceStartOffset: 0, sourceEndOffset: 4,
        spans: [{ outputStart: 0, outputEnd: 1, sourceStart: 0, sourceEnd: 1, kind: 'copy' },
          { outputStart: 1, outputEnd: 2, sourceStart: 1, sourceEnd: 3, kind: 'replacement' },
          { outputStart: 2, outputEnd: 3, sourceStart: 3, sourceEnd: 4, kind: 'copy' }] } }] };
}
function parentPreview(mapped = true) {
  const body = mapped ? mappedPreview() : { ...previewBody, chunks: [{ content: 'A B', startOffset: 0, endOffset: 3 }] };
  body.parentChild = { childSizeChars: 16, childOverlapChars: 4 };
  Object.assign(body.chunks[0], { parentId: 'parent-' + '1'.repeat(64), childIndex: 0, childContent: 'B',
    childStartOffset: mapped ? 3 : 2, childEndOffset: mapped ? 4 : 3,
    processedStartOffset: 0, processedEndOffset: 3, processedChildStartOffset: 2, processedChildEndOffset: 3 });
  return body;
}
async function previewResponse(body) {
  return previewPublicationFile(new File(['A  B'], 'a.txt'), nextRecord(), async () => Response.json(body));
}

test('cleaned previews preserve immutable source maps and distinct raw/processed coordinates', async () => {
  const body = mappedPreview(), { preview } = await previewResponse(body);
  const chunk = preview.chunks[0];
  assert.equal(chunk.content, 'A B'); assert.equal(chunk.endOffset, 4);
  assert.equal(chunk.processedStartOffset, 0); assert.equal(chunk.processedEndOffset, 3);
  assert.deepEqual(chunk.sourceMap, body.chunks[0].sourceMap);
  for (const key of ['sourceTextHash', 'processedTextHash', 'rawSourceTextHash', 'ocrState']) assert.equal(preview[key], body[key]);
  for (const item of [preview, preview.chunks, chunk, chunk.sourceMap, chunk.sourceMap.flags, chunk.sourceMap.spans, ...chunk.sourceMap.spans]) {
    assert.ok(Object.isFrozen(item));
  }
});

test('parent-child previews preserve the child slice in processed parent content with bounded raw children', async () => {
  for (const mapped of [true, false]) {
    const body = parentPreview(mapped), { preview } = await previewResponse(body), chunk = preview.chunks[0];
    for (const key of ['parentId', 'childIndex', 'childContent', 'childStartOffset', 'childEndOffset',
      'processedStartOffset', 'processedEndOffset', 'processedChildStartOffset', 'processedChildEndOffset']) assert.equal(chunk[key], body.chunks[0][key]);
    assert.deepEqual(preview.parentChild, body.parentChild); assert.ok(Object.isFrozen(preview.parentChild));
    assert.equal(chunk.childContent, chunk.content.slice(chunk.processedChildStartOffset - chunk.processedStartOffset,
      chunk.processedChildEndOffset - chunk.processedStartOffset));
  }
});

test('source maps must agree with content length, raw bounds, parent coordinates and response hashes', async () => {
  const mutations = [
    body => { body.chunks[0].endOffset = 3; },
    body => { body.chunks[0].content = 'AB'; },
    body => { body.chunks[0].sourceMap.spans[1].outputStart = 0; },
    body => { body.chunks[0].sourceMap.untrusted = true; },
    body => { body.sourceTextHash = 'sha256:' + '0'.repeat(64); },
    body => { body.processedTextHash = 'sha256:' + '0'.repeat(64); },
    body => { body.chunks[0].processedStartOffset = 1; },
    body => { delete body.chunks[0].processedEndOffset; },
    body => { body.chunks[0].sourceMap = null; },
    body => { delete body.chunks[0].sourceMap; },
  ];
  for (const mutate of mutations) {
    const body = mappedPreview(); mutate(body);
    await assert.rejects(previewResponse(body), /分块预览无效/, mutate.toString());
  }
  // A source-map response may omit the convenience coordinate fields and top-level hashes.
  const body = mappedPreview(); delete body.chunks[0].processedStartOffset; delete body.chunks[0].processedEndOffset;
  delete body.sourceTextHash; delete body.processedTextHash;
  assert.ok((await previewResponse(body)).preview.chunks[0].sourceMap);
});

test('parent-child metadata rejects forged text, partial children and invalid processed or raw ranges', async () => {
  const mutations = [
    chunk => { chunk.childContent = 'A'; }, chunk => { chunk.childStartOffset = -1; },
    chunk => { chunk.childEndOffset = 5; }, chunk => { chunk.processedChildStartOffset = 3; },
    chunk => { chunk.processedChildEndOffset = 4; }, chunk => { chunk.childIndex = -1; },
    chunk => { chunk.parentId = ''; }, chunk => { delete chunk.childContent; },
    chunk => { delete chunk.processedChildStartOffset; }, chunk => { delete chunk.childEndOffset; },
  ];
  for (const mapped of [true, false]) for (const mutate of mutations) {
    const body = parentPreview(mapped); mutate(body.chunks[0]);
    await assert.rejects(previewResponse(body), /分块预览无效/, `${mapped}: ${mutate.toString()}`);
  }
});

test('legacy previews keep strict raw-slice checks and enhanced optional envelope fields are validated', async () => {
  assert.equal((await previewResponse(previewBody)).preview.chunks[0].content, 'body');
  await assert.rejects(previewResponse({ ...previewBody, chunks: [{ content: 'A B', startOffset: 0, endOffset: 4 }] }), /分块预览无效/);
  for (const update of [{ sourceTextHash: 'bad' }, { processedTextHash: 1 }, { rawSourceTextHash: null },
    { ocrState: 'complete' }, { parentChild: { childSizeChars: 16, childOverlapChars: 9 } }]) {
    await assert.rejects(previewResponse({ ...previewBody, ...update }), /分块预览无效/);
  }
});


test('preview accepts all server-supported 4096-character heading labels and rejects longer labels',async()=>{
  for(const length of [2001,4096]){
    const result=await previewResponse({...previewBody,chunks:[{...previewBody.chunks[0],headingPath:['H'.repeat(length)]}]});
    assert.equal(result.preview.chunks[0].headingPath[0].length,length);
  }
  await assert.rejects(previewResponse({...previewBody,chunks:[{...previewBody.chunks[0],headingPath:['H'.repeat(4097)]}]}),/分块预览无效/);
});

test('unified workspace fetches one keyset page and propagates cancellation before follow-up reads',async()=>{
 const paths=[];await fetchDocumentWorkspace(async path=>{paths.push(path);return Response.json(path.includes('capabilities')?{success:true,mode:'unified',acceptsUploads:true}:{success:true});},undefined,{pageSize:2,cursor:'cursor_page_2'});
 assert.ok(paths.includes('/rag-api/documents?pageSize=2&cursor=cursor_page_2'));
 const controller=new AbortController();let calls=0;
 await assert.rejects(fetchDocumentWorkspace(async()=>{calls++;controller.abort();return Response.json({success:true,mode:'unified',acceptsUploads:true});},controller.signal));assert.equal(calls,1);
 const legacy=[];await fetchDocumentWorkspace(async path=>{legacy.push(path);return Response.json(path.includes('capabilities')?{success:true,mode:'legacy',acceptsUploads:true}:{success:true});},undefined,{pageSize:2,cursor:'cursor_page_2'});
 assert.ok(legacy.includes('/rag-api/documents'));assert.equal(legacy.some(path=>path.includes('pageSize')),false);
});
