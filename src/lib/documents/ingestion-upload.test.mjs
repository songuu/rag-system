import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
const { receiveIngestionUpload, ingestionSource } = await import('./ingestion-upload.ts');
const id='a390e1e5-b263-4f4f-8d83-9f1a3a62d906';
const context={actorId:'owner',tenantId:'tenant',corpusId:'corpus',role:'owner',accessMode:'local-dev'};
const knowledge={scope:{tenantId:'tenant',corpusId:'corpus'},source:'legacy',revision:null};
function fixture() {
  const seen={sizes:[],total:0,accepted:0};
  return {seen,dependencies:{resolveKnowledge:async()=>knowledge,store:{async accept(input){
    seen.input=input;for await(const chunk of input.source){seen.sizes.push(chunk.length);seen.total+=chunk.length;}
    seen.accepted++;return {job:{requestId:input.requestId,documentId:'upload:'+input.requestId,state:'queued'},replayed:false};
  }}}};
}
function request(body,headers={},signal){return new Request('http://localhost/api/documents/publications',{
  method:'POST',body,duplex:'half',signal,headers:{'content-type':'application/octet-stream','x-rag-request-id':id,'x-rag-filename':encodeURIComponent('中文资料.txt'),...headers},
});}
test('raw upload streams exact bytes and Unicode metadata without JSON or parser work',async()=>{
  const f=fixture();const req=request(new Uint8Array([1,2,3]));
  req.json=()=>assert.fail('raw data must not enter JSON');req.arrayBuffer=()=>assert.fail('raw data must not be buffered');
  const result=await receiveIngestionUpload(req,context,f.dependencies);
  assert.equal(f.seen.total,3);assert.equal(f.seen.input.filename,'中文资料.txt');assert.equal(f.seen.input.requestId,id);
  assert.equal(f.seen.input.knowledge,knowledge);assert.equal(result.job.state,'queued');
});
test('raw metadata uses a bounded dedicated header and cannot forge scope',async()=>{
  const f=fixture();
  await receiveIngestionUpload(request(new Uint8Array([1]),{'x-rag-document-metadata':encodeURIComponent(JSON.stringify({department:'研发',approved:false}))}),context,f.dependencies);
  assert.deepEqual(f.seen.input.documentMetadata,{department:'研发',approved:false});
  for(const header of ['%invalid',encodeURIComponent('{"tenant_id":"other"}'),'x'.repeat(12289)]){
    const denied=fixture();await assert.rejects(receiveIngestionUpload(request(new Uint8Array([1]),{'x-rag-document-metadata':header}),context,denied.dependencies));
    assert.equal(denied.seen.accepted,0);
  }
});

test('revision precondition reaches the store so existing replay can precede a current-schema check',async()=>{
  const f=fixture();
  await receiveIngestionUpload(request('source',{'x-rag-knowledge-config-revision':'12'}),context,f.dependencies);
  assert.equal(f.seen.input.expectedKnowledgeRevision,'12');assert.equal(f.seen.input.knowledge,knowledge);
});
test('50 MiB source uses bounded chunks; one extra byte is rejected from actual bytes',async()=>{
  const max=50*1024*1024;
  for(const extra of [0,1]){
    const f=fixture();let remaining=max+extra;
    const body=new ReadableStream({pull(controller){if(!remaining)return controller.close();const n=Math.min(remaining,65536);remaining-=n;controller.enqueue(new Uint8Array(n));}});
    const operation=receiveIngestionUpload(request(body),context,f.dependencies);
    if(extra)await assert.rejects(operation,e=>e.code==='INGESTION_TOO_LARGE'&&e.status===413);
    else{await operation;assert.equal(f.seen.total,max);assert.ok(Math.max(...f.seen.sizes)<=256*1024);}
    assert.equal(f.seen.accepted,extra?0:1);
  }
});
test('declared oversize and invalid metadata reject before the body is read',async()=>{
  for(const headers of [{'content-length':String(50*1024*1024+1)},{'x-rag-filename':'%ZZ'},{'x-rag-request-id':'invalid'},{'x-rag-filename':'..%2Fsecret.txt'}]){
    const f=fixture();const req=request('source',headers);Object.defineProperty(req,'body',{get(){assert.fail('metadata must be rejected before reading');}});
    await assert.rejects(receiveIngestionUpload(req,context,f.dependencies));assert.equal(f.seen.accepted,0);
  }
});
test('missing length is supported; empty, short and overlong bodies do not accept jobs',async()=>{
  for(const [body,length]of [['',undefined],['abc','4'],['abc','2']]){
    const f=fixture();await assert.rejects(receiveIngestionUpload(request(body,length?{'content-length':length}:{}),context,f.dependencies),e=>e.code==='INGESTION_INVALID');
    assert.equal(f.seen.accepted,0);
  }
});
test('legacy JSON enters the same asynchronous store without losing preview identity',async()=>{
  const f=fixture();const expected='sha256:'+'a'.repeat(64);
  const req=new Request('http://localhost/api/documents/publications',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestId:id,filename:'a.txt',contentType:'text/plain',contentBase64:'YWJj',expectedChunkHash:expected})});
  await receiveIngestionUpload(req,context,f.dependencies);assert.equal(f.seen.total,3);assert.equal(f.seen.input.expectedChunkHash,expected);
});
test('raw JSON files use headers to distinguish source bytes from the legacy envelope',async()=>{
  const f=fixture();await receiveIngestionUpload(request('{"source":true}',{'content-type':'application/json','x-rag-filename':'a.json'}),context,f.dependencies);
  assert.equal(f.seen.total,15);assert.equal(f.seen.input.filename,'a.json');
});
test('UUID header casing normalizes to the same canonical request identity',async()=>{
  const f=fixture();await receiveIngestionUpload(request('abc',{'x-rag-request-id':id.toUpperCase()}),context,f.dependencies);
  assert.equal(f.seen.input.requestId,id);assert.equal(f.seen.input.documentId,'upload:'+id);
});
test('aborted and stalled body reads stop with a bounded safe error',async()=>{
  const aborted=new AbortController();aborted.abort();
  await assert.rejects(async()=>{for await(const ignored of ingestionSource(request('abc',{},aborted.signal),100))void ignored;},e=>e.code==='INGESTION_INVALID');
  let cancelled=0;const stalled=request(new ReadableStream({cancel(){cancelled++;}}));
  await assert.rejects(async()=>{for await(const ignored of ingestionSource(stalled,100,{idleTimeoutMs:5,totalTimeoutMs:50}))void ignored;},e=>e.code==='INGESTION_INVALID');
  assert.equal(cancelled,1);
});
