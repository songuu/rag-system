import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
const {createPublicationPreviewHandler}=await import('./publication-preview-http.ts');
const {resolvePrincipalKnowledgeContext}=await import('../security/knowledge-access.ts');
const {assertCapability}=await import('../security/request-context.ts');
const {deriveRagCsrfToken,hashRagSecret}=await import('../security/session.ts');
const {resolveKnowledgeConfig}=await import('../knowledge/config-resolver.ts');
const {KnowledgeConfigError}=await import('../knowledge/config-store.ts');
const {DocumentPreparationError}=await import('./document-preparation-error.ts');
const {SourcePreprocessingError}=await import('./source-preprocessing.ts');
const {RequestValidationError}=await import('../security/request-validation.ts');
const base='http://127.0.0.1:3000',token='rgs_'+'a'.repeat(43);
const env={RAG_DEFAULT_TENANT_ID:'preview-tenant',RAG_DEFAULT_CORPUS_ID:'preview-corpus'};
function fixture(role='owner'){
  const calls=[];
  const repository={async findSession(hash){return hash===hashRagSecret('session',token)?{
    principal:{id:'principal-a',disabled:false,systemAdministrator:false},expiresAt:'2030-01-01T00:00:00.000Z',
  }:null;},async findApiCredential(){return null;},async getKnowledgeAccess(_actor,tenantId,corpusId){
    return tenantId==='preview-tenant'&&corpusId==='preview-corpus'?{tenantId,corpusId,workspaceRole:role,knowledgeRole:role}:null;
  }};
  const dependencies={
    async authenticate(request,options){
      calls.push(['auth',options]);
      const security=await resolvePrincipalKnowledgeContext(request,repository,{...options,env,publicUrl:base,
        requestId:options.requestIdFactory(),now:new Date('2026-11-10T00:00:00.000Z')});
      assertCapability(security,options.capability);return security;
    },
    async resolveKnowledge(scope){calls.push(['configuration',scope]);return resolveKnowledgeConfig(scope,{store:{getState:async()=>({version:'0',draft:null,active:null})},env:{}});},
    async preview(input,signal,timeout,knowledge){calls.push(['preview',input,signal,timeout,knowledge]);return {
      chunkHash:'sha256:'+'b'.repeat(64),sourceTextHash:'sha256:'+'c'.repeat(64),ocrState:'not-needed',chunks:[{content:'clean evidence'}],
    };},
  };
  return {calls,dependencies,handle:(request,corpusId)=>createPublicationPreviewHandler(dependencies)(request,corpusId)};
}
function request(body={filename:'a.txt'},headers={},query=''){
  return new Request(base+'/api/documents/publications/preview'+query,{method:'POST',headers:{
    cookie:'rag-session='+token,origin:base,'x-rag-csrf-token':deriveRagCsrfToken(token),'content-type':'application/json',...headers,
  },body:typeof body==='string'?body:JSON.stringify(body)});
}
function forbidBody(req){Object.defineProperty(req,'body',{get(){assert.fail('Authorization/configuration must finish before the body is read.');}});return req;}

test('legacy preview keeps authenticated scope, one frozen configuration and enhanced preparation output',async()=>{
  const f=fixture(),req=request();
  const result=await f.handle(req);assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store');
  assert.deepEqual(f.calls.map(c=>c[0]),['auth','configuration','preview']);
  assert.equal(f.calls[0][1].capability,'ingest');assert.deepEqual(f.calls[1][1],{tenantId:'preview-tenant',corpusId:'preview-corpus'});
  assert.equal(f.calls[2][2].aborted,false);assert.ok(f.calls[2][3]>0&&f.calls[2][3]<=30000);assert.equal(f.calls[2][4].source,'legacy');
  const body=await result.json();assert.equal(body.success,true);assert.equal(body.ocrState,'not-needed');assert.equal(body.chunks[0].content,'clean evidence');
});

test('a stale revision rejects before reading bytes or preparing a preview',async()=>{
  const f=fixture();
  const result=await f.handle(forbidBody(request({}, {'x-rag-knowledge-config-revision':'999'})));
  assert.equal(result.status,409);assert.equal((await result.json()).error.code,'KNOWLEDGE_CONFIG_CHANGED');
  assert.deepEqual(f.calls.map(call=>call[0]),['auth','configuration']);
});
test('anonymous, viewer and missing-CSRF requests reject before configuration or source IO',async()=>{
  for(const [role,headers,status]of [['owner',{cookie:''},401],['viewer',{},403],['owner',{'x-rag-csrf-token':''},403]]){
    const f=fixture(role);assert.equal((await f.handle(forbidBody(request({},headers)))).status,status);assert.deepEqual(f.calls.map(c=>c[0]),['auth']);
  }
});
test('configuration failure stays unavailable before reading a body and does not become legacy success',async()=>{
  const f=fixture();f.dependencies.resolveKnowledge=async()=>{f.calls.push(['configuration']);throw new Error('PRIVATE_DATABASE_URL');};
  const result=await f.handle(forbidBody(request()));assert.equal(result.status,503);assert.deepEqual(f.calls.map(c=>c[0]),['auth','configuration']);
  assert.doesNotMatch(await result.text(),/PRIVATE_DATABASE_URL/);
});
test('knowledge-base path selects the exact authorized corpus and refuses header or query conflicts',async()=>{
  const f=fixture();assert.equal((await f.handle(request(),'preview-corpus')).status,200);
  assert.equal(f.calls[0][1].requestedCorpusId,'preview-corpus');
  for(const [corpus,headers,query,status]of [
    ['missing-corpus',{},'',404],['preview-corpus',{'x-rag-corpus-id':'other'},'',400],
    ['preview-corpus',{},'?corpusId=other',400],['preview-corpus',{},'?corpusId=preview-corpus&corpusId=preview-corpus',400],
    ['preview-corpus',{'x-rag-workspace-id':'foreign'},'',404],
  ]){
    const denied=fixture();const result=await denied.handle(forbidBody(request({},headers,query)),corpus);
    assert.equal(result.status,status);assert.deepEqual(denied.calls.map(c=>c[0]),['auth']);
  }
});
test('scope conflict validation does not precede authentication',async()=>{
  const f=fixture();const response=await f.handle(forbidBody(request({},{cookie:''},'?corpusId=foreign')),'preview-corpus');
  assert.equal(response.status,401);assert.deepEqual(f.calls.map(c=>c[0]),['auth']);
});
test('real JSON admission refuses malformed, oversized and non-object input without invoking preparation',async()=>{
  for(const [body,headers,status,code]of [
    ['{',{},400,'INVALID_JSON'],['[]',{},400,'INVALID_JSON_OBJECT'],
    ['{}',{'content-length':'2850001'},413,'REQUEST_BODY_TOO_LARGE'],
    ['{"source":"'+'x'.repeat(2850000)+'"}',{},413,'REQUEST_BODY_TOO_LARGE'],
  ]){
    const f=fixture();const result=await f.handle(request(body,headers));assert.equal(result.status,status);
    assert.equal((await result.json()).error.code,code);assert.equal(f.calls.some(c=>c[0]==='preview'),false);
  }
});
test('typed parsing, projection, configuration and validation failures keep safe code/status and OCR state',async()=>{
  const failures=[
    new DocumentPreparationError('DOCUMENT_OCR_REQUIRED',new Error('PRIVATE_SOURCE_CONTENT')),
    new DocumentPreparationError('DOCUMENT_OCR_UNSUPPORTED',new Error('https://private.example')),
    new DocumentPreparationError('DOCUMENT_PARSER_UNAVAILABLE',new Error('PRIVATE_PARSER_ENDPOINT')),
    new SourcePreprocessingError('SOURCE_PREPROCESSING_EMPTY'),
    new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED',new Error('PRIVATE_CONFIGURATION')),
    new RequestValidationError('MODEL_NOT_ALLOWED','This model is not allowed.',403),
  ];
  for(const failure of failures){
    const f=fixture();f.dependencies.preview=async()=>{throw failure;};const result=await f.handle(request());
    assert.equal(result.status,failure.status);const body=await result.json();assert.equal(body.error.code,failure.code);
    if(failure.ocrState)assert.equal(body.error.ocrState,failure.ocrState);
    assert.doesNotMatch(JSON.stringify(body),/PRIVATE_|private\.example/);assert.match(body.error.requestId,/^[a-f0-9-]{36}$/);
  }
});
test('unknown parser errors cannot choose a response status or disclose source text',async()=>{
  const f=fixture();f.dependencies.preview=async()=>{throw Object.assign(new Error('PRIVATE_SOURCE https://private.example'),{status:418});};
  const result=await f.handle(request());assert.equal(result.status,503);const body=await result.json();
  assert.equal(body.error.code,'PUBLICATION_PREVIEW_UNAVAILABLE');assert.doesNotMatch(JSON.stringify(body),/PRIVATE_SOURCE|private\.example/);
});

function streamedRequest(body,signal,query=''){
  return new Request(base+'/api/documents/publications/preview'+query,{method:'POST',headers:{
    cookie:'rag-session='+token,origin:base,'x-rag-csrf-token':deriveRagCsrfToken(token),'content-type':'application/json',
  },body,signal,duplex:'half'});
}
async function boundedResult(pending){
  let timer;
  try{return await Promise.race([pending,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Preview response hung.')),400);})]);}
  finally{clearTimeout(timer);}
}
test('body admission races request abort and never awaits an uncooperative stream cancellation',async()=>{
  const f=fixture(),controller=new AbortController();let cancelled=0,started;
  const reading=new Promise(resolve=>{started=resolve;});
  const stream=new ReadableStream({pull(){started();},cancel(){cancelled++;return new Promise(()=>{});}},{highWaterMark:0});
  const pending=createPublicationPreviewHandler({...f.dependencies,budget:{totalTimeoutMs:100,idleTimeoutMs:80}})(streamedRequest(stream,controller.signal));
  await reading;controller.abort(new Error('PRIVATE_ABORT_REASON https://private.example'));
  const result=await boundedResult(pending);assert.equal(result.status,400);const body=await result.json();
  assert.equal(body.error.code,'PUBLICATION_PREVIEW_CANCELLED');assert.equal(body.error.message,'分块预览已取消。');
  assert.match(body.error.requestId,/^[a-f0-9-]{36}$/);assert.doesNotMatch(JSON.stringify(body),/PRIVATE_|private\.example/);
  assert.equal(cancelled,1);assert.deepEqual(f.calls.map(c=>c[0]),['auth','configuration']);
});
test('idle body timeout cancels a stalled stream without parsing or previewing it later',async()=>{
  const f=fixture();let cancelled=0,source;
  const stream=new ReadableStream({start(controller){source=controller;controller.enqueue(new TextEncoder().encode('{'));},
    cancel(){cancelled++;return new Promise(()=>{});}});
  const result=await boundedResult(createPublicationPreviewHandler({...f.dependencies,budget:{totalTimeoutMs:100,idleTimeoutMs:10}})(streamedRequest(stream)));
  assert.equal(result.status,408);const body=await result.json();assert.equal(body.error.code,'PUBLICATION_PREVIEW_TIMEOUT');
  assert.equal(body.error.message,'分块预览已超时，请稍后重试。');assert.equal(cancelled,1);
  assert.throws(()=>source.enqueue(new TextEncoder().encode('}')));
  await new Promise(resolve=>setTimeout(resolve,15));assert.deepEqual(f.calls.map(c=>c[0]),['auth','configuration']);
});
test('total body deadline stops a continuously trickling stream and ignores caller-supplied timeout parameters',async()=>{
  const f=fixture();let cancelled=0,interval;
  const stream=new ReadableStream({start(controller){interval=setInterval(()=>controller.enqueue(new TextEncoder().encode(' ')),4);},
    cancel(){cancelled++;clearInterval(interval);return new Promise(()=>{});}});
  try{
    const result=await boundedResult(createPublicationPreviewHandler({...f.dependencies,budget:{totalTimeoutMs:30,idleTimeoutMs:20}})
      (streamedRequest(stream,undefined,'?totalTimeoutMs=999999&idleTimeoutMs=999999')));
    assert.equal(result.status,408);assert.equal((await result.json()).error.code,'PUBLICATION_PREVIEW_TIMEOUT');
    assert.equal(cancelled,1);assert.deepEqual(f.calls.map(c=>c[0]),['auth','configuration']);
  }finally{clearInterval(interval);}
});
test('byte-limit rejection also cannot await an uncooperative cancel',async()=>{
  const f=fixture();let cancelled=0;
  const stream=new ReadableStream({start(controller){controller.enqueue(new Uint8Array(2850001));},
    cancel(){cancelled++;return new Promise(()=>{});}});
  const result=await boundedResult(createPublicationPreviewHandler({...f.dependencies,budget:{totalTimeoutMs:100,idleTimeoutMs:80}})(streamedRequest(stream)));
  assert.equal(result.status,413);assert.equal((await result.json()).error.code,'REQUEST_BODY_TOO_LARGE');assert.equal(cancelled,1);
  assert.equal(f.calls.some(c=>c[0]==='preview'),false);
});
test('body and preparation share one deadline and cancellation signal',async()=>{
  const f=fixture();let source,resolveLate,preparationSignal,preparationTimeout;
  const stream=new ReadableStream({start(controller){source=controller;}});
  f.dependencies.preview=async(_input,signal,timeout)=>{
    f.calls.push(['preview']);preparationSignal=signal;preparationTimeout=timeout;
    return new Promise(resolve=>{resolveLate=resolve;});
  };
  const pending=createPublicationPreviewHandler({...f.dependencies,budget:{totalTimeoutMs:90,idleTimeoutMs:80}})(streamedRequest(stream));
  await new Promise(resolve=>setTimeout(resolve,20));source.enqueue(new TextEncoder().encode('{}'));source.close();
  const result=await boundedResult(pending);assert.equal(result.status,408);assert.equal((await result.json()).error.code,'PUBLICATION_PREVIEW_TIMEOUT');
  assert.ok(preparationTimeout>0&&preparationTimeout<90);assert.equal(preparationSignal.aborted,true);
  resolveLate({chunks:[{content:'PRIVATE_LATE_CONTENT'}]});await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(f.calls.map(c=>c[0]),['auth','configuration','preview']);
});
test('already aborted requests cannot read a body or start preparation after configuration',async()=>{
  const f=fixture(),controller=new AbortController();controller.abort(new Error('PRIVATE_REASON'));
  const req=streamedRequest(new ReadableStream({}),controller.signal);
  const result=await boundedResult(createPublicationPreviewHandler(f.dependencies)(forbidBody(req)));
  assert.equal(result.status,400);assert.equal((await result.json()).error.code,'PUBLICATION_PREVIEW_CANCELLED');
  assert.deepEqual(f.calls.map(c=>c[0]),['auth','configuration']);
});
test('factory timing injection is server-only and strictly bounded',()=>{
  for(const budget of [null,{totalTimeoutMs:null},{totalTimeoutMs:0},{totalTimeoutMs:30001},{totalTimeoutMs:Infinity},{totalTimeoutMs:1.5},
    {idleTimeoutMs:null},{idleTimeoutMs:0},{idleTimeoutMs:5001},{idleTimeoutMs:'10'},{idleTimeoutMs:NaN},{extra:1}]){
    assert.throws(()=>createPublicationPreviewHandler({budget}),/Invalid publication preview budget/);
  }
});
test('bounded body reading retains the legacy busy response',async()=>{
  const f=fixture();f.dependencies.preview=async()=>{throw Object.assign(new Error('Publication preparation is busy.'),{status:429});};
  const result=await f.handle(request());assert.equal(result.status,429);assert.equal((await result.json()).error.code,'PUBLICATION_PREVIEW_BUSY');
});
test('failed source streams retain a fixed unavailable response without private details',async()=>{
  const f=fixture();const stream=new ReadableStream({start(controller){controller.error(new Error('PRIVATE_STREAM https://private.example'));}});
  const result=await boundedResult(f.handle(streamedRequest(stream)));assert.equal(result.status,503);
  const body=await result.json();assert.equal(body.error.code,'PUBLICATION_PREVIEW_UNAVAILABLE');
  assert.equal(body.error.message,'无法生成分块预览。');assert.doesNotMatch(JSON.stringify(body),/PRIVATE_|private\.example/);
  assert.deepEqual(f.calls.map(c=>c[0]),['auth','configuration']);
});
test('synchronous preparation cancellation cannot escape the abort race or leak its thrown error',async()=>{
  const f=fixture(),controller=new AbortController();
  f.dependencies.preview=()=>{controller.abort(new Error('PRIVATE_ABORT'));throw new Error('PRIVATE_SYNC_FAILURE');};
  const result=await boundedResult(createPublicationPreviewHandler(f.dependencies)(streamedRequest(new ReadableStream({
    start(source){source.enqueue(new TextEncoder().encode('{}'));source.close();},
  }),controller.signal)));
  assert.equal(result.status,400);const body=await result.json();assert.equal(body.error.code,'PUBLICATION_PREVIEW_CANCELLED');
  assert.doesNotMatch(JSON.stringify(body),/PRIVATE_/);
});
