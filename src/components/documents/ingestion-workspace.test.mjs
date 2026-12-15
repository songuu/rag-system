import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import React from 'react';
import ts from 'typescript';

registerHooks({resolve(specifier,context,next){
  try{return next(specifier,context);}catch(error){
    if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);
    throw error;
  }
}});
const client=await import('./publication-client.ts');
const taskClient=await import('./ingestion-task-client.ts');
const lifecycleClient=await import('./lifecycle-client.ts');
const taskPanelMock=function IngestionTasksPanel(){return null;};
const lifecyclePanelMock=function DocumentLifecyclePanel(){return null;};
const catalogClient=await import('./catalog-client.ts');
const {createScopedPublicationStorage,publicationStorageEventMatches}=await import('./publication-storage.ts');
const metadataContract=await import('../../lib/documents/metadata-form-contract.ts');
const defaultSchema=metadataContract.parseMetadataSchema({success:true,enabled:true,scope:{tenantId:'test',corpusId:'test'},knowledgeConfig:{source:'active',revision:'1',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)},fields:[],defaultFilterCount:0});
const requireDependency=createRequire(import.meta.url);
const source=readFileSync(new URL('./DocumentManagementWorkspace.tsx',import.meta.url),'utf8');
const compiled=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;


const catalogDocument=(i,chunkCount=3)=>({id:'00000000-0000-4000-8000-'+String(i).padStart(12,'0'),documentId:'doc-'+i,name:'Document '+i,contentType:'text/plain',sourceKind:'text',byteSize:16,chunkCount,documentVersion:'sha256:'+'a'.repeat(64),trustLevel:'external',createdAt:'2026-11-10T00:00:00.000Z',updatedAt:'2026-11-10T00:00:00.000Z',milvusStatus:'ready',elasticsearchStatus:'ready',enabled:true,lifecycle:'active',headRevision:'2'});
function catalogPayload(documents=[],nextCursor=null){const chunks=documents.some(d=>d.chunkCount===null)?null:documents.reduce((n,d)=>n+d.chunkCount,0);return Response.json({success:true,documents,summaryScope:'page',page:{pageSize:50,hasMore:nextCursor!==null,nextCursor},summary:{documentCount:documents.length,enabledDocumentCount:documents.length,disabledDocumentCount:0,chunkCount:chunks,searchableChunkCount:chunks,disabledChunkCount:0,byteSize:documents.length*16,syncedCount:null,lexicalProjectedCount:documents.length,elasticsearchMode:'active'}});}

function fixture({schema=defaultSchema,catalog=()=>catalogPayload(),scoped=false,role='admin',unknownUpload=false,mode='unified',taskStatus}={}) {
  const slots=[],pendingEffects=[],cleanups=[],timers=[],calls=[],entries=new Map();let cursor=0,writes=0;const controllers=[];
  const localStorage={get length(){return entries.size;},key:index=>[...entries.keys()][index]??null,getItem:key=>entries.get(key)??null,
    setItem:(key,value)=>entries.set(key,String(value)),removeItem:key=>entries.delete(key)};
  const equal=(a,b)=>a&&b&&a.length===b.length&&a.every((value,index)=>Object.is(value,b[index]));
  function memo(factory,deps){const index=cursor++;if(!(index in slots)||!equal(slots[index].deps,deps))slots[index]={value:factory(),deps};return slots[index].value;}
  const hooks={...React,useState(initial){const index=cursor++;if(!(index in slots))slots[index]=typeof initial==='function'?initial():initial;
    return [slots[index],value=>{writes++;slots[index]=typeof value==='function'?value(slots[index]):value;}];},
  useRef(initial){const index=cursor++;return slots[index]??=( {current:initial} );},useMemo:memo,useCallback:(callback,deps)=>memo(()=>callback,deps),
  useEffect(effect,deps){const index=cursor++;if(!(index in slots)||!equal(slots[index],deps)){slots[index]=deps;pendingEffects.push(effect);}}};
  hooks.useLayoutEffect=hooks.useEffect;
  const fetcher=async(url,options={})=>{
    calls.push({url,options});
    if(url.endsWith('action=capabilities'))return Response.json({success:true,mode,acceptsUploads:role!=='viewer'});
    if(url.startsWith('/rag-api/documents/publications?')&&taskStatus)return taskStatus(url,options);
    if(url==='/rag-api/milvus?action=status')return Response.json({connected:true});
    if(url==='/rag-api/pipeline?action=info')return Response.json({pipeline:{config:{}}});
    if(url==='/rag-api/documents'||url.startsWith('/rag-api/documents?'))return catalog(url,options);
    if(url==='/rag-api/health')return Response.json({success:true});
    if(url.endsWith('/preview'))return Response.json({success:true,chunkHash:'sha256:'+'a'.repeat(64),configurationDigest:'sha256:'+'b'.repeat(64),
      chunks:[{content:'body',startOffset:0,endOffset:4}]});
    if(url==='/rag-api/documents/publications'){
      if(unknownUpload)return Response.json({success:false},{status:503});
      const requestId=new Headers(options.headers).get('x-rag-request-id');
      return Response.json({success:true,status:'accepted',requestId,documentId:'upload:'+requestId},{status:202});
    }
    throw new Error('Unexpected workspace backend request: '+url);
  };
  const testModule={exports:{}};
  const identity={principalId:'user-a',tenantId:'test',corpusId:'test'};
  const scopedStorage=createScopedPublicationStorage(localStorage,identity);
  let navigationBlocked=false;
  const workspace=scoped?{selection:{...identity,role,mode:'oidc'},storage:scopedStorage,storageEventMatches:key=>publicationStorageEventMatches(identity,key),href:value=>value,
    fetcher:(url,options={})=>{const headers=new Headers(options.headers);headers.set('x-rag-corpus-id','test');return fetcher(url,{...options,headers});}}:null;
  runInNewContext(compiled,{module:testModule,exports:testModule.exports,File,Blob,AbortController:class extends AbortController{constructor(){super();controllers.push(this);}},AbortSignal,DOMException,URLSearchParams,crypto,
    window:{localStorage,setTimeout:callback=>{timers.push(callback);return timers.length;},clearTimeout(){},setInterval(){return 1;},clearInterval(){},addEventListener(){},removeEventListener(){}},
    require(specifier){
      if(specifier==='react')return hooks;
      if(specifier==='react/jsx-runtime')return requireDependency(specifier);
      if(specifier==='./publication-client')return client;
      if(specifier==='./ingestion-task-client')return taskClient;
      if(specifier==='./IngestionTasksPanel')return {__esModule:true,default:taskPanelMock};
      if(specifier==='./lifecycle-client')return lifecycleClient;
      if(specifier==='./DocumentLifecyclePanel')return {__esModule:true,default:lifecyclePanelMock};
      if(specifier==='./catalog-client')return catalogClient;
      if(specifier==='./knowledge-workspace-context')return {useKnowledgeWorkspace:()=>workspace,useKnowledgeNavigationBlocker(value){navigationBlocked=value;}};
      if(specifier==='./KnowledgeSettingsPanels')return {__esModule:true,default:()=>null};
      if(specifier==='./useMetadataSchema')return {useMetadataSchema:()=>({schema,error:'',reload:async()=>{}})};
      if(specifier==='./DocumentMetadataFields')return {DocumentMetadataFields:'metadata-fields',MetadataSchemaStatus:'metadata-status'};
      if(specifier==='@/lib/documents/metadata-form-contract')return metadataContract;
      if(specifier==='@/lib/security/auth-client')return {ragAuthFetch:fetcher};
      if(specifier==='next/link')return {__esModule:true,default:()=>null};
      if(specifier==='next/dynamic')return {__esModule:true,default:()=>()=>null};
      if(specifier==='lucide-react')return new Proxy({},{get:()=>()=>null});
      if(specifier==='./KnowledgeWorkspace.module.css')return {__esModule:true,default:new Proxy({},{get:(_target,key)=>String(key)})};
      throw new Error('Unexpected workspace import: '+specifier);
    }},{filename:'DocumentManagementWorkspace.tsx'});
  const render=()=>{cursor=0;return testModule.exports.default();};
  return {render,calls,localStorage,get navigationBlocked(){return navigationBlocked;},abortInitial(){controllers[0].abort();},abortPolling(){controllers.at(-1).abort();},async activateEffects(){for(const effect of pendingEffects.splice(0)){const cleanup=effect();if(typeof cleanup==='function')cleanups.push(cleanup);}for(const callback of timers.splice(0))callback();await new Promise(resolve=>setImmediate(resolve));return render();},get writes(){return writes;},async flush(){await new Promise(resolve=>setImmediate(resolve));return render();},unmount(){for(const cleanup of cleanups.splice(0))cleanup();},async mount(){render();for(const effect of pendingEffects.splice(0)){const cleanup=effect();if(typeof cleanup==='function')cleanups.push(cleanup);}for(const callback of timers.splice(0))callback();
    await new Promise(resolve=>setImmediate(resolve));return render();}};
}
function elements(node,predicate,result=[]){if(Array.isArray(node)){for(const child of node)elements(child,predicate,result);return result;}
  if(!React.isValidElement(node))return result;if(predicate(node))result.push(node);elements(node.props.children,predicate,result);return result;}
function text(node){if(Array.isArray(node))return node.map(text).join('');return React.isValidElement(node)?text(node.props.children):typeof node==='string'||typeof node==='number'?String(node):'';}
const submit=tree=>elements(tree,element=>element.type==='button'&&element.props.type==='submit')[0];
const choose=(tree,file)=>elements(tree,element=>element.type==='input'&&element.props.type==='file')[0].props.onChange({target:{files:[file]}});
const send=tree=>elements(tree,element=>element.type==='form')[0].props.onSubmit({preventDefault(){}});

test('large source has an explicit asynchronous action and skips synchronous preview',async()=>{
  const page=fixture();let tree=await page.mount();
  const file=new File([new Uint8Array(client.PUBLICATION_PREVIEW_MAX_BYTES+1)],'资料.pdf',{type:'application/pdf'});
  Object.defineProperty(file,'arrayBuffer',{value:()=>assert.fail('large raw uploads must not read into JS memory')});
  choose(tree,file);tree=page.render();
  assert.equal(submit(tree).props.disabled,false);assert.match(text(submit(tree)),/异步入库/);
  await send(tree);tree=page.render();
  assert.equal(page.calls.filter(call=>call.url.endsWith('/preview')).length,0);
  const posts=page.calls.filter(call=>call.url==='/rag-api/documents/publications');assert.equal(posts.length,1);assert.equal(posts[0].options.body,file);
  assert.match(text(tree),/已受理/);assert.doesNotMatch(text(tree),/文档已发布，可在知识库中检索/);
  assert.equal(client.loadPublicationRecords(page.localStorage)[0].phase,'pending');
});

test('small source still previews and submits the exact bytes only after confirmation',async()=>{
  const page=fixture();let tree=await page.mount();const file=new File(['body'],'a.txt');
  choose(tree,file);tree=page.render();assert.match(text(submit(tree)),/生成分块预览/);
  await send(tree);tree=page.render();assert.match(text(submit(tree)),/确认预览/);
  assert.equal(page.calls.filter(call=>call.url==='/rag-api/documents/publications').length,0);
  await send(tree);const posts=page.calls.filter(call=>call.url==='/rag-api/documents/publications');
  assert.equal(posts.length,1);assert.equal(await posts[0].options.body.text(),'body');
  assert.equal(new Headers(posts[0].options.headers).get('x-rag-expected-chunk-hash'),'sha256:'+'a'.repeat(64));
});

test('source over the upload ceiling is rejected before any preview or upload',async()=>{
  const page=fixture();let tree=await page.mount();
  choose(tree,new File([new Uint8Array(client.PUBLICATION_MAX_BYTES+1)],'oversized.pdf'));tree=page.render();
  assert.equal(submit(tree).props.disabled,true);assert.match(text(tree),/50MiB/);
  await send(tree);assert.equal(page.calls.some(call=>call.options.method==='POST'),false);
});

test('unavailable metadata schema blocks a new upload instead of silently omitting fields',async()=>{
  const page=fixture({schema:null});let tree=await page.mount();
  choose(tree,new File(['body'],'a.txt'));tree=page.render();assert.equal(submit(tree).props.disabled,true);
  await send(tree);assert.equal(page.calls.some(call=>call.options.method==='POST'),false);
});

const button=(tree,label)=>elements(tree,e=>e.type==='button'&&text(e)===label)[0];
const displayedDocuments=tree=>elements(tree,e=>typeof e.type==='function'&&e.type.name==='DocumentRow').map(e=>e.props.document.documentId);

test('catalog navigation replaces each keyset page, labels page statistics and can return to its first cursor',async()=>{
 const page=fixture({catalog:url=>url.includes('cursor=cursor_page_2')?catalogPayload([catalogDocument(3,null)]):catalogPayload([catalogDocument(1),catalogDocument(2)],'cursor_page_2')});
 let tree=await page.mount();assert.deepEqual(displayedDocuments(tree),['doc-1','doc-2']);
 assert.equal(button(tree,'上一页').props.disabled,true);assert.equal(button(tree,'下一页').props.disabled,false);
 assert.equal(elements(tree,e=>e.type==='input'&&e.props['aria-label']==='筛选当前页文档').length,1);
 button(tree,'下一页').props.onClick();tree=await page.flush();
 assert.deepEqual(displayedDocuments(tree),['doc-3']);assert.equal(button(tree,'下一页').props.disabled,true);assert.equal(button(tree,'上一页').props.disabled,false);
 assert.match(text(tree),/第 2 页/);
 const chunkMetric=elements(tree,e=>typeof e.type==='function'&&e.type.name==='Metric'&&e.props.label==='当前页可检索块')[0];assert.equal(chunkMetric.props.value,'未知');
 button(tree,'上一页').props.onClick();tree=await page.flush();assert.deepEqual(displayedDocuments(tree),['doc-1','doc-2']);assert.match(text(tree),/第 1 页/);
 assert.deepEqual(page.calls.filter(c=>c.url.startsWith('/rag-api/documents?')).map(c=>c.url),['/rag-api/documents?pageSize=50&includeInactive=true','/rag-api/documents?pageSize=50&cursor=cursor_page_2&includeInactive=true','/rag-api/documents?pageSize=50&includeInactive=true']);page.unmount();
});

test('refresh follows a pending next-page target and a late revoked response cannot clear the newer page',async()=>{
 let secondRead=0,resolveOld,oldSignal;
 const page=fixture({catalog:(url,options)=>{
  if(!url.includes('cursor='))return catalogPayload([catalogDocument(1)],'cursor_page_2');
  if(++secondRead===1){oldSignal=options.signal;return new Promise(resolve=>{resolveOld=resolve;});}
  return catalogPayload([catalogDocument(2)]);
 }});
 let tree=await page.mount();const refresh=button(tree,'刷新');button(tree,'下一页').props.onClick();await page.flush();
 // A publication-completion refresh uses the same loader as this refresh action.
 refresh.props.onClick();tree=await page.flush();assert.equal(oldSignal.aborted,true);assert.deepEqual(displayedDocuments(tree),['doc-2']);
 resolveOld(Response.json({success:false,error:{message:'Old permission revoked'}},{status:403}));tree=await page.flush();
 assert.deepEqual(displayedDocuments(tree),['doc-2']);assert.doesNotMatch(text(tree),/Old permission revoked/);assert.equal(button(tree,'下一页').props.disabled,true);page.unmount();
});

test('a current authorization failure clears protected rows and unmount rejects a non-cooperative late page',async()=>{
 let fail=false;const page=fixture({catalog:()=>fail?Response.json({success:false,error:{message:'Access revoked'}},{status:403}):catalogPayload([catalogDocument(1)])});
 let tree=await page.mount();assert.deepEqual(displayedDocuments(tree),['doc-1']);fail=true;button(tree,'刷新').props.onClick();tree=await page.flush();
 assert.deepEqual(displayedDocuments(tree),[]);assert.match(text(tree),/Access revoked/);assert.equal(elements(tree,e=>e.type==='nav'&&e.props['aria-label']==='文档目录分页').length,0);page.unmount();
 let finish;const pending=fixture({catalog:()=>new Promise(resolve=>{finish=resolve;})});await pending.mount();pending.unmount();const writes=pending.writes;
 finish(catalogPayload([catalogDocument(9)]));await pending.flush();assert.equal(pending.writes,writes);
});

test('a current external abort unlocks refresh and later navigation without waiting for a late transport',async()=>{
 let read=0,finishOld;
 const page=fixture({catalog:url=>{
  if(++read===1)return new Promise(resolve=>{finishOld=resolve;});
  return url.includes('cursor=')?catalogPayload([catalogDocument(2)]):catalogPayload([catalogDocument(1)],'cursor_page_2');
 }});
 await page.mount();page.abortInitial();let tree=await page.flush();assert.equal(button(tree,'刷新').props.disabled,false);assert.match(text(tree),/读取已取消/);
 button(tree,'刷新').props.onClick();tree=await page.flush();assert.deepEqual(displayedDocuments(tree),['doc-1']);assert.equal(button(tree,'下一页').props.disabled,false);
 finishOld(catalogPayload([catalogDocument(9)]));tree=await page.flush();assert.deepEqual(displayedDocuments(tree),['doc-1']);
 button(tree,'下一页').props.onClick();tree=await page.flush();assert.deepEqual(displayedDocuments(tree),['doc-2']);assert.equal(button(tree,'下一页').props.disabled,true);page.unmount();
});

test('workspace requests and preview use the selected scope transport',async()=>{
  const page=fixture({scoped:true});let tree=await page.mount();choose(tree,new File(['body'],'scoped.txt'));tree=page.render();
  await send(tree);assert.ok(page.calls.length>2);
  assert.ok(page.calls.every(call=>new Headers(call.options.headers).get('x-rag-corpus-id')==='test'));
  page.unmount();
});

test('selected workspace never displays or polls old unowned task records',async()=>{
  const page=fixture({scoped:true});const requestId='00000000-0000-4000-8000-000000000091';
  page.localStorage.setItem(client.PUBLICATION_RECORD_PREFIX+requestId,JSON.stringify({requestId,documentId:'upload:'+requestId,name:'unowned-secret.txt',createdAt:'2026-11-30T00:00:00.000Z',phase:'unknown'}));
  const tree=await page.mount();assert.doesNotMatch(text(tree),/unowned-secret/);
  assert.ok(page.localStorage.getItem(client.PUBLICATION_RECORD_PREFIX+requestId));page.unmount();
});
test('an unknown upload keeps navigation blocked after the selected source is cleared',async()=>{
  const page=fixture({scoped:true,unknownUpload:true});let tree=await page.mount();
  choose(tree,new File([new Uint8Array(client.PUBLICATION_PREVIEW_MAX_BYTES+1)],'unknown.txt'));tree=page.render();await send(tree);tree=page.render();
  assert.equal(submit(tree).props.disabled,true);assert.equal(page.navigationBlocked,true);assert.match(text(tree),/受理结果尚未确认/);
  assert.equal(elements(tree,e=>e.type===taskPanelMock)[0].props.records[0].phase,'unknown');page.unmount();
});
test('a viewer receives the document directory without an upload form',async()=>{
  const page=fixture({scoped:true,role:'viewer',catalog:()=>catalogPayload([catalogDocument(1)])});const tree=await page.mount();
  assert.deepEqual(displayedDocuments(tree),['doc-1']);assert.equal(elements(tree,e=>e.type==='form').length,0);page.unmount();
});
test('a viewer cannot trigger old document mutations in compatible publication mode',async()=>{
  const page=fixture({scoped:true,role:'viewer',mode:'legacy',catalog:async()=>{const payload=await catalogPayload([catalogDocument(1)]).json();return Response.json({...payload,summaryScope:'catalog',page:null});}});
  const tree=await page.mount();const rows=elements(tree,e=>typeof e.type==='function'&&e.type.name==='DocumentRow');
  assert.equal(rows.length,1);assert.equal(rows[0].props.busy,true);page.unmount();
});

test('unified ingest roles retain inactive rows and open scoped lifecycle details without legacy mutations',async()=>{
 const page=fixture({scoped:true,role:'member',catalog:()=>catalogPayload([catalogDocument(1)])});let tree=await page.mount();
 assert.ok(page.calls.some(call=>call.url==='/rag-api/documents?pageSize=50&includeInactive=true'));
 const row=elements(tree,e=>typeof e.type==='function'&&e.type.name==='DocumentRow')[0];assert.equal(row.props.unified,true);assert.equal(typeof row.props.onLifecycle,'function');
 row.props.onLifecycle();tree=page.render();const panel=elements(tree,e=>e.type===lifecyclePanelMock)[0];assert.equal(panel.props.target.documentId,'doc-1');assert.equal(panel.props.target.name,'Document 1');
 panel.props.onNavigationBlocked(true);page.render();assert.equal(page.navigationBlocked,true);
 panel.props.onClose();tree=page.render();assert.equal(elements(tree,e=>e.type===lifecyclePanelMock)[0].props.target,null);assert.equal(page.navigationBlocked,true,'closing details cannot clear an unknown operation');
 assert.equal(page.calls.some(call=>['PATCH','DELETE'].includes(call.options.method)),false);page.unmount();
});

test('viewer and legacy directories omit the inactive query and lifecycle controls',async()=>{
 for(const options of [{scoped:true,role:'viewer'},{scoped:true,mode:'legacy'}]){
  const page=fixture(options),tree=await page.mount();assert.equal(page.calls.some(call=>call.url.includes('includeInactive')),false);
  const panels=elements(tree,e=>e.type===lifecyclePanelMock);
  if(options.role==='viewer')assert.equal(panels.length,0);else{assert.equal(panels.length,1);assert.equal(panels[0].props.disabled,true);assert.equal(panels[0].props.target,null);}
  page.unmount();
 }
});

test('unknown lifecycle protection remains mounted before capability resolution and after a directory failure',async()=>{
 let fail=false;const page=fixture({scoped:true,catalog:()=>fail?Response.json({success:false},{status:503}):catalogPayload([catalogDocument(1)])});
 let tree=page.render();let panel=elements(tree,e=>e.type===lifecyclePanelMock)[0];assert.ok(panel,'scope protection must exist before capabilities finish');
 tree=await page.mount();panel=elements(tree,e=>e.type===lifecyclePanelMock)[0];panel.props.onNavigationBlocked(true);page.render();
 fail=true;button(page.render(),'刷新').props.onClick();tree=await page.flush();panel=elements(tree,e=>e.type===lifecyclePanelMock)[0];
 assert.ok(panel,'a catalog read failure must not unmount unknown operation protection');assert.equal(panel.props.disabled,true);assert.equal(page.navigationBlocked,true);page.unmount();
});
test('removing a selected source clears the native file input so the same file can be selected again',async()=>{
  const page=fixture({scoped:true});let tree=await page.mount();const file=new File(['body'],'repeat.txt');
  const input=elements(tree,e=>e.type==='input'&&e.props.type==='file')[0];input.props.ref.current={value:'C:\\fakepath\\repeat.txt'};
  choose(tree,file);tree=page.render();elements(tree,e=>e.type==='button'&&e.props['aria-label']==='移除 repeat.txt')[0].props.onClick();
  assert.equal(input.props.ref.current.value,'');page.unmount();
});

test('accepted ingestion is delegated to the task detail panel with the original identity and navigation protection',async()=>{
  const page=fixture({scoped:true});let tree=await page.mount();
  choose(tree,new File([new Uint8Array(client.PUBLICATION_PREVIEW_MAX_BYTES+1)],'task.txt'));tree=page.render();await send(tree);tree=page.render();
  const panel=elements(tree,e=>e.type===taskPanelMock)[0];assert.ok(panel,'accepted jobs need a task detail panel');
  assert.equal(panel.props.records.length,1);assert.equal(panel.props.records[0].documentId,'upload:'+panel.props.records[0].requestId);
  panel.props.onNavigationBlocked(true);page.render();assert.equal(page.navigationBlocked,true);
  panel.props.onNavigationBlocked(false);page.render();assert.equal(page.navigationBlocked,false);page.unmount();
});

test('task refresh reads at most twenty original identities and explicitly reconciles terminal records',async()=>{
  const records=Array.from({length:22},(_,i)=>{const requestId='00000000-0000-4000-8000-'+String(i+1).padStart(12,'0');return {requestId,documentId:'upload:'+requestId,name:'task-'+i+'.txt',createdAt:'2026-11-30T00:00:00.000Z',phase:i===21?'failed':'pending'};});
  const page=fixture({scoped:true,taskStatus:url=>{const requestId=new URL(url,'http://local').searchParams.get('requestId');return Response.json({success:true,requestId,status:{ingestionState:'running',queueState:'queued',attemptState:'staging',currentlyActive:false,backendVerified:false}});}});
  const storage=createScopedPublicationStorage(page.localStorage,{principalId:'user-a',tenantId:'test',corpusId:'test'});client.savePublicationRecords(storage,records);
  let tree=await page.mount();elements(tree,e=>e.type===taskPanelMock)[0].props.onRefresh();tree=await page.flush();
  const reads=()=>page.calls.filter(call=>call.url.startsWith('/rag-api/documents/publications?requestId='));assert.equal(reads().length,20);
  const panel=elements(tree,e=>e.type===taskPanelMock)[0];assert.equal(Object.keys(panel.props.snapshots).length,20);
  panel.props.onRefresh(records[21]);tree=await page.flush();assert.equal(reads().length,21);
  const snapshot=elements(tree,e=>e.type===taskPanelMock)[0].props.snapshots[records[21].requestId];assert.equal(snapshot.stage,'running');
  assert.equal(snapshot.record.documentId,records[21].documentId);assert.equal(client.loadPublicationRecords(storage).find(item=>item.requestId===records[21].requestId).phase,'failed','legacy terminal phase remains monotone');page.unmount();
});

test('cancelling the last pending task releases polling loading after abort and permits explicit terminal reads',async()=>{
  let resolveOld,reads=0;const requestId='00000000-0000-4000-8000-000000000101';
  const record={requestId,documentId:'upload:'+requestId,name:'last.txt',createdAt:'2026-11-30T00:00:00.000Z',phase:'pending'};
  const cancelled={success:true,requestId,status:{ingestionState:'cancelled',attemptState:'failed',currentlyActive:false,backendVerified:false}};
  const page=fixture({scoped:true,taskStatus:()=>++reads===1?new Promise(resolve=>{resolveOld=resolve;}):Response.json(cancelled)});
  client.savePublicationRecords(createScopedPublicationStorage(page.localStorage,{principalId:'user-a',tenantId:'test',corpusId:'test'}),[record]);
  await page.mount();let tree=await page.activateEffects();const panel=elements(tree,e=>e.type===taskPanelMock)[0];assert.equal(panel.props.checking,true);
  panel.props.onSnapshot({record,requestId,sequence:999,ingestionState:'cancelled',stage:'cancelled',phase:'failed',canCancel:false,errorCode:null});page.render();
  page.abortPolling();tree=await page.flush();assert.equal(elements(tree,e=>e.type===taskPanelMock)[0].props.checking,false);
  resolveOld(Response.json({success:true,requestId,status:{ingestionState:'queued',queueState:'queued',attemptState:'queued',currentlyActive:false,backendVerified:false}}));tree=await page.flush();
  assert.equal(elements(tree,e=>e.type===taskPanelMock)[0].props.snapshots[requestId].stage,'cancelled');
  elements(tree,e=>e.type===taskPanelMock)[0].props.onRefresh(record);tree=await page.flush();assert.equal(reads,2);assert.equal(elements(tree,e=>e.type===taskPanelMock)[0].props.checking,false);page.unmount();
});
