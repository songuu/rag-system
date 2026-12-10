import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){
  if(s==='./publication-embedding'&&c.parentURL?.endsWith('/ingestion-worker.ts'))return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(`export async function resolvePublicationEmbedding(){return {config:{model:'rag-publication-'+'a'.repeat(64)+':latest',revision:'sha256:'+'b'.repeat(64),dimension:globalThis.ingestionTestDimension??2,indexSchema:'milvus-publication/v1'},async embedDocuments(texts){globalThis.ingestionPreparedBatches=(globalThis.ingestionPreparedBatches??0)+1;globalThis.ingestionEmbeddedTexts=(globalThis.ingestionEmbeddedTexts??[]).concat(texts);return texts.map(()=>[1,0]);}};}`)};
  try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}
}});
const { runIngestionOnce, prepareIngestionPublication, IngestionPreparationError }=await import('./ingestion-worker.ts');
const { IngestionError }=await import('./ingestion-job-store.ts');
const { createDefaultKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint }=await import('../knowledge/config-schema.ts');
const scope={tenantId:'tenant',corpusId:'corpus'};
function fixture(){
  const config=createDefaultKnowledgeBaseConfig();
  const knowledge={scope,headVersion:'0',source:'legacy',revision:null,config,configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config)};
  const job={...scope,id:'77539e82-2f60-464e-84c7-ddbdd7f5cd40',requestId:'0cf8563a-d5cd-48ed-b8b5-073ad9fbc83d',documentId:'upload:0cf8563a-d5cd-48ed-b8b5-073ad9fbc83d',filename:'a.txt',contentType:'text/plain',actorId:'actor',accessMode:'local-dev',role:'owner',expectedChunkHash:null,knowledge,sourceBytes:3,sourceChunks:1,sourceSha256:'sha256:'+createHash('sha256').update('abc').digest('hex'),state:'running',attempts:1,maxAttempts:3,errorCode:null};
  const calls=[];const lease={...scope,jobId:job.id,token:'token',generation:'1'};const tx={marker:'transaction'};
  const store={async claim(){calls.push('claim');return {job,lease};},async heartbeat(){calls.push('heartbeat');return true;},async *readSource(){calls.push('source');yield Buffer.from('abc');},async retry(_lease,input){calls.push(['retry',input]);return true;},async handoff(_lease,work){calls.push('handoff');await work(tx,job);return {...job,state:'prepared'};}};
  const dependencies={store,client:{},env:{RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true'},resolveKnowledge:async()=>knowledge,
    authorize:async(_job,client,options)=>{calls.push(options?.lock?'authorization-lock':'authorization');if(options?.lock)assert.equal(client,tx);},
    prepare:async(_job,bytes,signal)=>{signal.throwIfAborted();assert.equal(bytes.toString(),'abc');calls.push('prepare');return {immutable:'asset'};},
    enqueue:async(requestId,asset,client)=>{assert.equal(requestId,job.id);assert.equal(client,tx);assert.deepEqual(asset,{immutable:'asset'});calls.push('enqueue');}};
  return {job,lease,calls,store,dependencies};
}
test('worker prepares after a claim and hands off only through the fenced transaction',async()=>{
  const f=fixture();const result=await runIngestionOnce(f.dependencies);
  assert.equal(result.state,'prepared');assert.equal(result.requestId,f.job.requestId);
  assert.ok(f.calls.indexOf('authorization')<f.calls.indexOf('source'));
  assert.ok(f.calls.indexOf('source')<f.calls.indexOf('prepare'));
  assert.ok(f.calls.indexOf('handoff')<f.calls.indexOf('authorization-lock'));
  assert.equal(f.calls.filter(c=>c==='authorization-lock').length,2);assert.equal(f.calls.filter(c=>c==='enqueue').length,1);
});
test('idle workers do no source, provider or publication work',async()=>{
  const f=fixture();f.store.claim=async()=>null;
  assert.equal((await runIngestionOnce(f.dependencies)).state,'idle');assert.deepEqual(f.calls,[]);
});
test('current authorization or changed configuration fails before preparing',async()=>{
  for(const failure of ['authorization','configuration']){
    const f=fixture();
    if(failure==='authorization')f.dependencies.authorize=async()=>{throw new IngestionPreparationError('INGESTION_AUTHORIZATION_REVOKED',false);};
    else f.dependencies.resolveKnowledge=async()=>({...f.job.knowledge,configDigest:'sha256:'+'f'.repeat(64)});
    assert.equal((await runIngestionOnce(f.dependencies)).state,'failed');
    assert.equal(f.calls.includes('prepare'),false);assert.equal(f.calls.includes('enqueue'),false);
    assert.equal(f.calls.find(c=>Array.isArray(c)&&c[0]==='retry')[1].retryable,false);
  }
});
test('a transient preparation failure schedules a bounded retry without enqueue',async()=>{
  const f=fixture();f.dependencies.prepare=async()=>{throw new IngestionPreparationError('INGESTION_PROVIDER_UNAVAILABLE',true);};
  assert.equal((await runIngestionOnce(f.dependencies)).state,'retrying');
  const retry=f.calls.find(c=>Array.isArray(c)&&c[0]==='retry')[1];assert.equal(retry.retryable,true);assert.ok(retry.delaySeconds<=300);
  assert.equal(f.calls.includes('enqueue'),false);
});
test('source corruption never enters parser or embedding',async()=>{
  const f=fixture();f.store.readSource=async function*(){yield Buffer.from('xyz');};
  assert.equal((await runIngestionOnce(f.dependencies)).state,'failed');assert.equal(f.calls.includes('prepare'),false);
});
test('lost heartbeats abort preparation and stale work cannot hand off',async()=>{
  const f=fixture();let beats=0;f.store.heartbeat=async()=>++beats===1;
  f.dependencies.prepare=async(_job,_bytes,signal)=>new Promise((_,reject)=>{signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
  assert.equal((await runIngestionOnce(f.dependencies,{heartbeatIntervalMs:5})).state,'lease-lost');
  assert.equal(f.calls.includes('handoff'),false);assert.equal(f.calls.some(c=>Array.isArray(c)&&c[0]==='retry'),false);
});
test('unknown handoff or claim results stop instead of retrying or claiming again',async()=>{
  for(const method of ['claim','handoff']){
    const f=fixture();f.store[method]=async()=>{throw new IngestionError('INGESTION_UNKNOWN',{requestId:f.job.requestId});};
    await assert.rejects(runIngestionOnce(f.dependencies),e=>e.code==='INGESTION_UNKNOWN');
    assert.equal(f.calls.some(c=>Array.isArray(c)&&c[0]==='retry'),false);
  }
});
test('shutdown before dispatch leaves the lease for recovery and does not claim again',async()=>{
  const f=fixture(),controller=new AbortController();controller.abort();
  assert.equal((await runIngestionOnce(f.dependencies,{signal:controller.signal})).state,'interrupted');assert.deepEqual(f.calls,[]);
});
test('default preparation uses the real TXT engine, source alignment and immutable asset validation',async()=>{
  const f=fixture();globalThis.ingestionPreparedBatches=0;let checks=0;
  const asset=await prepareIngestionPublication(f.job,Buffer.from('abc'),new AbortController().signal,async()=>{checks++;});
  assert.equal(asset.sourceBytes.toString(),'abc');assert.equal(asset.sourceIdentityBytes.toString(),'abc');
  assert.equal(asset.documentId,f.job.documentId);assert.equal(asset.contentVersion,f.job.sourceSha256);
  assert.equal(globalThis.ingestionPreparedBatches,1);assert.ok(checks>=4);
  globalThis.ingestionPreparedBatches=0;
  await assert.rejects(prepareIngestionPublication({...f.job,expectedChunkHash:'sha256:'+'f'.repeat(64)},Buffer.from('abc'),new AbortController().signal,async()=>{}),e=>e.code==='PUBLICATION_PREVIEW_CHANGED');
  assert.equal(globalThis.ingestionPreparedBatches,0);
});
test('predictable publication capacity failure rejects before embedding batches',async()=>{
  const f=fixture();globalThis.ingestionTestDimension=65536;globalThis.ingestionPreparedBatches=0;
  try{
    await assert.rejects(prepareIngestionPublication(f.job,Buffer.from('evidence '.repeat(2400)),new AbortController().signal,async()=>{}),e=>e.code==='INGESTION_PREPARATION_LIMIT');
    assert.equal(globalThis.ingestionPreparedBatches,0);
  }finally{delete globalThis.ingestionTestDimension;}
});
test('legacy policy tightened after preparation cannot reach the publication transaction',async()=>{
  const f=fixture();f.dependencies.env.RAG_ALLOWED_EMBEDDING_MODELS='nomic-embed-text';
  f.dependencies.prepare=async()=>{f.dependencies.env.RAG_ALLOWED_EMBEDDING_MODELS='approved-other';return {immutable:'asset'};};
  assert.equal((await runIngestionOnce(f.dependencies)).state,'failed');assert.equal(f.calls.includes('enqueue'),false);
  assert.equal(f.calls.find(c=>Array.isArray(c)&&c[0]==='retry')[1].retryable,false);
});


test('T06 active parent-child preview and real worker asset bind the same cleaned chunks',async()=>{
  const f=fixture();const {resolvePublicationPreparationSettings}=await import('./preparation-settings.ts');
  const {previewUploadedPublication}=await import('./publication-upload.ts');
  const settings=resolvePublicationPreparationSettings(),config=f.job.knowledge.config;
  config.ingestion.parserRevision=settings.builtinRevision;config.ingestion.pdfProvider=settings.pdfProvider;
  config.ingestion.chunking.mode='parent-child';config.ingestion.chunking.sizeChars=300;config.ingestion.chunking.overlapChars=30;
  config.ingestion.chunking.parentChild={childSizeChars:80,childOverlapChars:10};config.ingestion.preprocessing.removeEmails=true;
  config.embedding.model='rag-publication-'+'a'.repeat(64)+':latest';config.embedding.revision='sha256:'+'b'.repeat(64);config.embedding.dimension=2;
  f.job.knowledge={...f.job.knowledge,source:'active',headVersion:'1',revision:'1',configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config)};
  const bytes=Buffer.from(('联系 user@example.test。中文 evidence。\n').repeat(40));
  const preview=await previewUploadedPublication({requestId:f.job.requestId,filename:f.job.filename,contentType:'text/plain',contentBase64:bytes.toString('base64')},new AbortController().signal,30000,f.job.knowledge);
  f.job.expectedChunkHash=preview.chunkHash;globalThis.ingestionEmbeddedTexts=[];
  const asset=await prepareIngestionPublication(f.job,bytes,new AbortController().signal,async()=>{});
  const chunks=JSON.parse(asset.chunksJson),metadata=chunks.map(c=>JSON.parse(c.metadataJson));
  assert.deepEqual(chunks.map(c=>c.content),preview.chunks.map(c=>c.content));
  assert.deepEqual(globalThis.ingestionEmbeddedTexts,preview.chunks.map(c=>c.childContent));
  assert.deepEqual(metadata.map(c=>c.sourceMap),preview.chunks.map(c=>c.sourceMap));
  assert.ok(metadata.every(c=>c.preparationHash===preview.chunkHash));
  assert.equal(asset.sourceBytes.equals(bytes),true);assert.match(asset.sourceIdentityBytes.toString(),/user@example/);
  assert.doesNotMatch(asset.chunksJson,/user@example/);assert.equal(preview.ocrState,'not-applicable');
});

test('typed parser and projection failures are permanent; parser unavailability may retry',async()=>{
  const {DocumentPreparationError}=await import('./document-preparation-error.ts');
  const {SourcePreprocessingError}=await import('./source-preprocessing.ts');
  for(const [error,retryable] of [[new DocumentPreparationError('DOCUMENT_OCR_REQUIRED'),false],
    [new DocumentPreparationError('DOCUMENT_SOURCE_INVALID'),false],[new SourcePreprocessingError('SOURCE_PROJECTION_INVALID'),false],
    [new DocumentPreparationError('DOCUMENT_PARSER_UNAVAILABLE'),true]]){
    const f=fixture();f.dependencies.prepare=async()=>{throw error;};
    assert.equal((await runIngestionOnce(f.dependencies)).state,retryable?'retrying':'failed');
    assert.deepEqual(f.calls.find(c=>Array.isArray(c)&&c[0]==='retry')[1].errorCode,error.code);
    assert.equal(f.calls.find(c=>Array.isArray(c)&&c[0]==='retry')[1].retryable,retryable);
  }
});

test('source-map amplification is rejected before any embedding call',async()=>{
  const f=fixture();const {resolvePublicationPreparationSettings}=await import('./preparation-settings.ts');
  const settings=resolvePublicationPreparationSettings(),config=f.job.knowledge.config;
  config.ingestion.parserRevision=settings.builtinRevision;config.ingestion.pdfProvider=settings.pdfProvider;
  config.ingestion.chunking.mode='parent-child';config.ingestion.chunking.sizeChars=4000;config.ingestion.chunking.overlapChars=0;
  config.ingestion.chunking.parentChild={childSizeChars:80,childOverlapChars:0};config.ingestion.preprocessing.normalizeWhitespace=true;
  config.embedding.model='rag-publication-'+'a'.repeat(64)+':latest';config.embedding.revision='sha256:'+'b'.repeat(64);config.embedding.dimension=2;
  f.job.knowledge={...f.job.knowledge,source:'active',revision:'1'};globalThis.ingestionPreparedBatches=0;
  await assert.rejects(prepareIngestionPublication(f.job,Buffer.from('e   '.repeat(2000)),new AbortController().signal,async()=>{}),e=>e.code==='DOCUMENT_BUDGET_EXCEEDED');
  assert.equal(globalThis.ingestionPreparedBatches,0);
});
