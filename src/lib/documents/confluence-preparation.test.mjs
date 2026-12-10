import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {prepareConfluencePage,prepareConfluenceBatch,prepareConfluenceDelta,CONFLUENCE_BATCH_LIMITS}=await import('./confluence-preparation.ts');
const {observeConfluenceSpace,resolveConfluenceConnector}=await import('./confluence-connector.ts');
const {projectConfluencePage}=await import('./confluence-content.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
async function fixture(version=1){
  const page={id:'1',spaceId:'123',status:'current',title:'Preparation fixture',version:{number:version},body:{atlas_doc_format:{representation:'atlas_doc_format',value:JSON.stringify({type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'中文😀 source alignment evidence. '.repeat(120)}]}]})}}};
  const config=resolveConfluenceConnector({RAG_CONFLUENCE_ORIGIN:'https://fixture.atlassian.net',RAG_CONFLUENCE_SPACE_ID:'123',RAG_CONFLUENCE_CONNECTOR_ID:'reader',RAG_CONFLUENCE_READER_ID:'r1',RAG_TENANT_ID:'t',RAG_CORPUS_ID:'c',CONFLUENCE_EMAIL:'fixture@example.test',CONFLUENCE_API_TOKEN:'fixture-token'});
  const observation=await observeConfluenceSpace(config,{fetch:async()=>Response.json({results:[page]})});return {page,observation,config};
}
const keys=['RAG_DOCUMENT_PARSER','RAG_CHUNK_PROFILE','RAG_PUBLICATION_LEXICAL_PROFILE','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'];
async function builtin(work){const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_LEXICAL_PROFILE:'cjk',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});try{return await work();}finally{for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}}}
test('verified page uses real preparation and preserves deterministic hashes, text offsets and no provider IO',async()=>builtin(async()=>{
  const f=await fixture(),saved=globalThis.fetch;let calls=0;
  globalThis.fetch=async()=>{calls++;throw new Error('UNEXPECTED_PROVIDER_IO');};
  try{
    const a=await prepareConfluencePage(f.observation,f.page),b=await prepareConfluencePage(f.observation,f.page);
    assert.equal(a.receipt.chunkHash,b.receipt.chunkHash);assert.equal(a.receipt.documentVersion,b.receipt.documentVersion);
    assert.equal(a.receipt.projectionDigest,projectConfluencePage(f.observation,f.page).projectionDigest);
    assert.ok(a.prepared.chunks.length>1);assert.equal(a.receipt.chunkCount,a.prepared.chunks.length);
    for(const chunk of a.prepared.chunks)assert.equal(a.prepared.document.content.slice(chunk.metadata.startOffset,chunk.metadata.endOffset),chunk.content);
    assert.equal(a.receipt.permissionMapping,'unverified');assert.equal(a.receipt.knowledgeRevisionVerified,false);assert.equal(a.receipt.queueDispatched,false);assert.equal(a.receipt.productionCapable,false);assert.equal(calls,0);
    assert.ok(!JSON.stringify(a.receipt).includes('source alignment evidence'));
  }finally{globalThis.fetch=saved;}
}));
test('input mutations after call cannot change prepared content; source version changes bind a new hash',async()=>builtin(async()=>{
  const f=await fixture(),original=projectConfluencePage(f.observation,f.page);const pending=prepareConfluencePage(f.observation,f.page);
  f.page.body.atlas_doc_format.value='PRIVATE_MUTATION';f.observation.pages[0].title='changed';
  const result=await pending;assert.equal(result.receipt.projectionDigest,original.projectionDigest);assert.ok(!result.prepared.document.content.includes('PRIVATE_MUTATION'));
  const later=await fixture(2),other=await prepareConfluencePage(later.observation,later.page);assert.notEqual(other.receipt.chunkHash,result.receipt.chunkHash);
}));
test('Docling settings and cancelled calls never silently become local or remote preparation',async()=>builtin(async()=>{
  const f=await fixture();process.env.RAG_DOCUMENT_PARSER='docling';
  await assert.rejects(prepareConfluencePage(f.observation,f.page),e=>e.code==='CONFLUENCE_PREPARATION_UNAVAILABLE');
  process.env.RAG_DOCUMENT_PARSER='builtin';const controller=new AbortController();controller.abort('PRIVATE_ABORT_REASON');
  await assert.rejects(prepareConfluencePage(f.observation,f.page,{signal:controller.signal}),e=>e.code==='CONFLUENCE_PREPARATION_CANCELLED'&&!e.message.includes('PRIVATE_ABORT_REASON'));
}));

async function batchFixture(){
  const first=await fixture(),second=structuredClone(first.page);second.id='2';second.title='Second fixture';
  const pages=[first.page,second],observation=await observeConfluenceSpace(first.config,{fetch:async()=>Response.json({results:pages})});
  return {...first,pages,observation};
}

// Locally checksummed snapshots are untrusted inputs, not remote observation or ACL evidence.
function localSnapshot(template,pages){
  const hash=value=>'sha256:'+createHash('sha256').update(canonicalJson(value)).digest('hex');
  const {digest:ignored,...base}=template;void ignored;
  base.pages=pages.map(page=>{const adf=JSON.parse(page.body.atlas_doc_format.value);
    return {pageId:page.id,title:page.title,version:page.version.number,bodyDigest:hash(adf),bodyBytes:Buffer.byteLength(canonicalJson(adf))};
  }).sort((a,b)=>a.pageId.length-b.pageId.length||a.pageId.localeCompare(b.pageId));
  return {...base,digest:hash(base)};
}
function repeatedPages(template,count,content){
  const value=JSON.stringify({type:'doc',version:1,content});
  return Array.from({length:count},(_,i)=>({...template,id:String(i+1),body:{atlas_doc_format:{representation:'atlas_doc_format',value}}}));
}

test('batch rejects aggregate source bytes before trying to project oversized local snapshots',async()=>builtin(async()=>{
  const f=await fixture(),pages=repeatedPages(f.page,80,[{type:'paragraph',content:[{type:'text',text:'x'.repeat(240000)}]}]);
  const snapshot=localSnapshot(f.observation,pages);
  assert.ok(snapshot.pages.reduce((sum,p)=>sum+p.bodyBytes,0)>CONFLUENCE_BATCH_LIMITS.sourceBytes);
  await assert.rejects(prepareConfluenceBatch(snapshot,pages),e=>e.code==='CONFLUENCE_BATCH_LIMIT');
}));

test('table escaping cannot exceed the aggregate projected text budget',async()=>builtin(async()=>{
  const f=await fixture(),pages=repeatedPages(f.page,100,[{type:'table',content:[{type:'tableRow',content:[{type:'tableCell',content:[{type:'paragraph',content:[{type:'text',text:'|'.repeat(90000)}]}]}]}]}]);
  const snapshot=localSnapshot(f.observation,pages);
  assert.ok(snapshot.pages.reduce((sum,p)=>sum+p.bodyBytes,0)<CONFLUENCE_BATCH_LIMITS.sourceBytes);
  assert.ok(Buffer.byteLength(projectConfluencePage(snapshot,pages[0]).text)*pages.length>CONFLUENCE_BATCH_LIMITS.projectionBytes);
  await assert.rejects(prepareConfluenceBatch(snapshot,pages),e=>e.code==='CONFLUENCE_BATCH_LIMIT');
}));

test('real chunk preparation enforces the aggregate chunk budget',async()=>builtin(async()=>{
  const f=await fixture(),pages=repeatedPages(f.page,101,[{type:'paragraph',content:[{type:'text',text:'x'.repeat(50000)}]}]);
  const snapshot=localSnapshot(f.observation,pages),projection=projectConfluencePage(snapshot,pages[0]);
  assert.ok(snapshot.pages.reduce((sum,p)=>sum+p.bodyBytes,0)<CONFLUENCE_BATCH_LIMITS.sourceBytes);
  assert.ok(Buffer.byteLength(projection.text)*pages.length<CONFLUENCE_BATCH_LIMITS.projectionBytes);
  const single=await prepareConfluencePage(snapshot,pages[0]);assert.ok(single.receipt.chunkCount*pages.length>CONFLUENCE_BATCH_LIMITS.chunks);
  const started=performance.now();
  await assert.rejects(prepareConfluenceBatch(snapshot,pages),e=>e.code==='CONFLUENCE_BATCH_LIMIT');
  assert.ok(performance.now()-started<CONFLUENCE_BATCH_LIMITS.timeoutMs,'chunk quota must fail before the elapsed-time limit');
}));

test('elapsed deadline after the first await rejects a completed page instead of returning a manifest',async(t)=>builtin(async()=>{
  const f=await batchFixture();let now=0;t.mock.method(performance,'now',()=>now);
  try{const pending=prepareConfluenceBatch(f.observation,f.pages);now=CONFLUENCE_BATCH_LIMITS.timeoutMs+1;
    await assert.rejects(pending,e=>e.code==='CONFLUENCE_BATCH_LIMIT');
  }finally{t.mock.restoreAll();}
}));

test('batch prepares exact snapshot once per page, sorts deterministically and uses actual single-page hashes',async()=>builtin(async()=>{
  const f=await batchFixture(),saved=globalThis.fetch;globalThis.fetch=async()=>{throw new Error('UNEXPECTED_NETWORK');};
  try{
    const a=await prepareConfluenceBatch(f.observation,f.pages),b=await prepareConfluenceBatch(f.observation,[...f.pages].reverse());
    assert.equal(a.manifestDigest,b.manifestDigest);assert.equal(a.pageCount,2);assert.deepEqual(a.pages.map(p=>p.pageId),['1','2']);
    assert.ok(Object.isFrozen(a));assert.ok(Object.isFrozen(a.pages));
    let count=0;for(const page of f.pages){const one=await prepareConfluencePage(f.observation,page);count+=one.receipt.chunkCount;
      assert.equal(a.pages.find(item=>item.pageId===page.id).chunkHash,one.receipt.chunkHash);}
    assert.equal(a.chunkCount,count);assert.equal(a.queueDispatched,false);assert.equal(a.checkpointAdvanced,false);
    assert.equal(a.permissionMapping,'unverified');assert.equal(a.knowledgeRevisionVerified,false);assert.equal(a.productionCapable,false);
    assert.ok(!JSON.stringify(a).includes('source alignment evidence'));
  }finally{globalThis.fetch=saved;}
}));

test('batch rejects missing, duplicate and excessive pages rather than returning partial success',async()=>builtin(async()=>{
  const f=await batchFixture();
  for(const pages of [[f.pages[0]],[f.pages[0],f.pages[0]]])
    await assert.rejects(prepareConfluenceBatch(f.observation,pages),e=>e.code==='CONFLUENCE_BATCH_INVALID');
  await assert.rejects(prepareConfluenceBatch(f.observation,Array(CONFLUENCE_BATCH_LIMITS.pages+1).fill(f.pages[0])),e=>e.code==='CONFLUENCE_BATCH_LIMIT');
}));

test('batch owns all verified projections before its first await',async()=>builtin(async()=>{
  const f=await batchFixture(),original=projectConfluencePage(f.observation,f.pages[1]);
  const pending=prepareConfluenceBatch(f.observation,f.pages);
  f.pages[1].body.atlas_doc_format.value='PRIVATE_MUTATION';f.observation.pages[1].title='changed';f.pages.reverse();
  const result=await pending;assert.equal(result.pages[1].projectionDigest,original.projectionDigest);
}));

test('batch refuses a preparation recipe change across awaits',async()=>builtin(async()=>{
  const f=await batchFixture(),pending=prepareConfluenceBatch(f.observation,f.pages);process.env.RAG_CHUNK_PROFILE='one';
  await assert.rejects(pending,e=>e.code==='CONFLUENCE_BATCH_SETTINGS_CHANGED');
}));

test('batch cancellation never exposes the abort reason or a partial manifest',async()=>builtin(async()=>{
  const f=await batchFixture();
  for(const before of [true,false]){
    const controller=new AbortController();if(before)controller.abort('PRIVATE_ABORT');
    const pending=prepareConfluenceBatch(f.observation,f.pages,{signal:controller.signal});if(!before)controller.abort('PRIVATE_ABORT');
    await assert.rejects(pending,e=>e.code==='CONFLUENCE_BATCH_CANCELLED'&&!e.message.includes('PRIVATE_ABORT'));
  }
}));

test('unsupported later page fails the whole batch and empty snapshots remain explicit',async()=>builtin(async()=>{
  const f=await batchFixture();f.pages[1].body.atlas_doc_format.value=JSON.stringify({type:'doc',version:1,content:[{type:'extension',attrs:{text:'PRIVATE_CONTENT'}}]});
  const changed=await observeConfluenceSpace(f.config,{fetch:async()=>Response.json({results:f.pages})});
  await assert.rejects(prepareConfluenceBatch(changed,f.pages),e=>e.code==='CONFLUENCE_ADF_UNSUPPORTED'&&!e.message.includes('PRIVATE_CONTENT'));
  const empty=await observeConfluenceSpace(f.config,{fetch:async()=>Response.json({results:[]})});
  const manifest=await prepareConfluenceBatch(empty,[]);assert.equal(manifest.pageCount,0);assert.equal(manifest.chunkCount,0);
  assert.equal(manifest.configurationDigest,null);assert.equal(manifest.checkpointAdvanced,false);
}));

async function deltaFixture(){
  const f=await fixture(),page=id=>({...structuredClone(f.page),id,title:'Delta page '+id});
  const before=[page('1'),page('2'),page('4')],pages=[page('1'),page('2'),page('3')];pages[1].version.number=2;
  const observe=items=>observeConfluenceSpace(f.config,{fetch:async()=>Response.json({results:items})});
  return {...f,pages,previous:await observe(before),current:await observe(pages),observe};
}

test('delta prepares only added/changed pages and leaves unchanged/missing pages without reuse or deletion authority',async()=>builtin(async()=>{
  const f=await deltaFixture(),selected=f.pages.slice(1),saved=globalThis.fetch;
  globalThis.fetch=async()=>{throw new Error('UNEXPECTED_NETWORK');};
  try{
    const a=await prepareConfluenceDelta(f.current,f.previous,selected),b=await prepareConfluenceDelta(f.current,f.previous,[...selected].reverse());
    assert.equal(a.schemaVersion,'confluence-delta-preparation/v1');assert.equal(a.manifestDigest,b.manifestDigest);
    assert.equal(a.baselineDigest,f.previous.digest);assert.equal(a.observationDigest,f.current.digest);
    assert.equal(a.pageCount,2);assert.equal(a.observedPageCount,3);assert.deepEqual(a.pages.map(p=>p.pageId),['2','3']);
    assert.deepEqual(a.addedPageIds,['3']);assert.deepEqual(a.changedPages,[{pageId:'2',beforeVersion:1,afterVersion:2,unversionedChange:false}]);
    assert.deepEqual(a.unchangedPageIds,['1']);assert.equal(a.unchangedDisposition,'not-prepared-or-reused');
    assert.deepEqual(a.noLongerVisible,[{pageId:'4',reason:'not-visible-in-current-observation'}]);
    assert.equal(a.baselinePreparationVerified,false);assert.equal(a.knowledgeRevisionVerified,false);assert.equal(a.permissionMapping,'unverified');
    assert.equal(a.queueDispatched,false);assert.equal(a.checkpointAdvanced,false);assert.equal(a.productionCapable,false);
    assert.ok(Object.isFrozen(a.changedPages));assert.ok(Object.isFrozen(a.changedPages[0]));assert.ok(Object.isFrozen(a.noLongerVisible[0]));
    assert.ok(!JSON.stringify(a).includes('source alignment evidence'));
    for(const payload of selected){const one=await prepareConfluencePage(f.current,payload);assert.equal(a.pages.find(p=>p.pageId===payload.id).chunkHash,one.receipt.chunkHash);}
  }finally{globalThis.fetch=saved;}
}));

test('delta requires exactly the changed payload set and an intact same-source baseline',async()=>builtin(async()=>{
  const f=await deltaFixture();
  for(const payloads of [[],f.pages,[f.pages[1],f.pages[1]],[f.pages[0],f.pages[2]]])
    await assert.rejects(prepareConfluenceDelta(f.current,f.previous,payloads));
  await assert.rejects(prepareConfluenceDelta(f.current,undefined,f.pages.slice(1)),e=>e.code==='CONFLUENCE_BATCH_INVALID');
  const forged=structuredClone(f.previous);forged.pages[0].title='PRIVATE_FORGERY';
  await assert.rejects(prepareConfluenceDelta(f.current,forged,f.pages.slice(1)),e=>e.code==='CONFLUENCE_INVALID_SNAPSHOT'&&!e.message.includes('PRIVATE_FORGERY'));
  const other=structuredClone(f.previous);other.source.readerId='other-reader';
  const {digest:ignored,...base}=other;void ignored;other.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');
  await assert.rejects(prepareConfluenceDelta(f.current,other,f.pages.slice(1)),e=>e.code==='CONFLUENCE_INVALID_SNAPSHOT');
  await assert.rejects(prepareConfluenceDelta(f.previous,f.current,[]),e=>e.code==='CONFLUENCE_OBSERVATION_CHANGED');
}));

test('delta owns both observations and all projections before its first await',async()=>builtin(async()=>{
  const f=await deltaFixture(),expected=projectConfluencePage(f.current,f.pages[2]),baselineDigest=f.previous.digest;
  const selected=f.pages.slice(1),pending=prepareConfluenceDelta(f.current,f.previous,selected);
  f.previous.pages.length=0;f.current.pages[0].title='PRIVATE_MUTATION';selected[1].body.atlas_doc_format.value='PRIVATE_MUTATION';selected.reverse();
  const result=await pending;assert.equal(result.baselineDigest,baselineDigest);assert.deepEqual(result.unchangedPageIds,['1']);
  assert.equal(result.pages[1].projectionDigest,expected.projectionDigest);
}));

test('delta no-op and only-no-longer-visible observations never claim prepared or committed unchanged pages',async()=>builtin(async()=>{
  const f=await deltaFixture();
  const same=await prepareConfluenceDelta(f.previous,f.previous,[]);
  assert.equal(same.pageCount,0);assert.equal(same.chunkCount,0);assert.equal(same.configurationDigest,null);assert.equal(same.observedPageCount,3);
  assert.deepEqual(same.unchangedPageIds,['1','2','4']);assert.equal(same.baselinePreparationVerified,false);
  const empty=await f.observe([]),missing=await prepareConfluenceDelta(empty,f.previous,[]);
  assert.equal(missing.pageCount,0);assert.equal(missing.observedPageCount,0);assert.equal(missing.noLongerVisible.length,3);assert.equal(missing.checkpointAdvanced,false);
}));

test('same-version changes are prepared and delta cancellation/configuration drift reject the whole result',async()=>builtin(async()=>{
  const f=await deltaFixture();f.pages[1].version.number=1;f.pages[1].title='Same version edited';
  const current=await f.observe(f.pages),result=await prepareConfluenceDelta(current,f.previous,f.pages.slice(1));
  assert.equal(result.changedPages[0].unversionedChange,true);
  const controller=new AbortController(),cancelled=prepareConfluenceDelta(current,f.previous,f.pages.slice(1),{signal:controller.signal});controller.abort('PRIVATE_ABORT');
  await assert.rejects(cancelled,e=>e.code==='CONFLUENCE_BATCH_CANCELLED'&&!e.message.includes('PRIVATE_ABORT'));
  const changed=prepareConfluenceDelta(current,f.previous,f.pages.slice(1));process.env.RAG_CHUNK_PROFILE='one';
  await assert.rejects(changed,e=>e.code==='CONFLUENCE_BATCH_SETTINGS_CHANGED');
}));
