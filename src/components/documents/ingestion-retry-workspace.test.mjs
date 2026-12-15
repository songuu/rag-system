import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire,registerHooks} from 'node:module';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import ts from 'typescript';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const publication=await import('./publication-client.ts'),catalog=await import('./catalog-client.ts');
const {createScopedPublicationStorage}=await import('./publication-storage.ts');
const metadata=await import('../../lib/documents/metadata-form-contract.ts');
const dependency=createRequire(import.meta.url);
const parent={requestId:'00000000-0000-4000-8000-000000000101',documentId:'upload:00000000-0000-4000-8000-000000000101',name:'恢复资料.txt',createdAt:'2026-12-01T00:00:00.000Z',phase:'failed'};
const child={...parent,requestId:'00000000-0000-4000-8000-000000000102',documentId:'upload:00000000-0000-4000-8000-000000000102',createdAt:'2026-12-01T01:23:45.000Z',phase:'pending'};
const schema=metadata.parseMetadataSchema({success:true,enabled:true,scope:{tenantId:'tenant',corpusId:'corpus'},knowledgeConfig:{source:'active',revision:'1',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)},fields:[],defaultFilterCount:0});
const emptyCatalog=()=>Response.json({success:true,documents:[],summaryScope:'page',page:{pageSize:50,hasMore:false,nextCursor:null},summary:{documentCount:0,enabledDocumentCount:0,disabledDocumentCount:0,chunkCount:0,searchableChunkCount:0,disabledChunkCount:0,byteSize:0,syncedCount:null,lexicalProjectedCount:0,elasticsearchMode:'active'}});

async function fixture(run){
  const dom=new JSDOM('<div id="root"></div>',{url:'https://app.test/documents'}),saved=new Map(),calls=[],constructed=[];
  const identity={principalId:'principal',tenantId:'tenant',corpusId:'corpus'};
  const scoped=createScopedPublicationStorage(dom.window.localStorage,identity);
  const storage={get length(){return scoped.length;},key:index=>scoped.key(index),getItem:key=>scoped.getItem(key),
    setItem:(key,value)=>scoped.setItem(key,value),removeItem:key=>scoped.removeItem(key),listKeys:()=>scoped.listKeys()};
  publication.savePublicationRecords(storage,[parent]);
  let panel,root,blocked=false,recovery={kind:'none',blocked:false,supported:true};
  const client={cancellation:()=>({kind:'none',blocked:false}),recovery:()=>recovery,read:async record=>({record,requestId:record.requestId,sequence:1,ingestionState:record.phase==='failed'?'failed':'queued',stage:record.phase==='failed'?'failed':'queued',phase:record.phase,canCancel:record.phase!=='failed',errorCode:null})};
  let currentClient=client,renderVersion=0;
  const fetcher=async(url,options={})=>{calls.push({url:String(url),options});
    if(String(url).endsWith('action=capabilities'))return Response.json({success:true,mode:'unified',acceptsUploads:true});
    if(String(url).startsWith('/rag-api/documents'))return emptyCatalog();
    if(String(url).endsWith('health'))return Response.json({success:true});
    throw Error('Unexpected workspace IO: '+String(url));};
  const runtime={selection:{...identity,mode:'oidc',role:'admin'},storage,fetcher,storageEventMatches:()=>true,href:x=>x};
  for(const[key,value]of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true})){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  }
  try{
    const result={exports:{}};
    const code=ts.transpileModule(readFileSync(new URL('./DocumentManagementWorkspace.tsx',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
    runInNewContext(code,{module:result,exports:result.exports,console,File,Blob,AbortController,AbortSignal,DOMException,URLSearchParams,crypto,window:dom.window,
      require(name){
        if(name==='react'||name==='react/jsx-runtime')return dependency(name);
        if(name==='./publication-client')return publication;if(name==='./catalog-client')return catalog;
        if(name==='./ingestion-task-client')return {createIngestionTaskClient:options=>{constructed.push(options);return currentClient;},IngestionTaskReadSupersededError:class extends Error{}};
        if(name==='./lifecycle-client')return {createLifecycleClient:()=>({})};
        if(name==='./IngestionTasksPanel')return {__esModule:true,default:props=>{panel=props;return React.createElement('section',{'data-test-task-panel':true});}};
        if(name==='./knowledge-workspace-context')return {useKnowledgeWorkspace:()=>runtime,useKnowledgeNavigationBlocker:value=>{blocked=value;}};
        if(name==='./useMetadataSchema')return {useMetadataSchema:()=>({schema,error:'',reload:async()=>{}})};
        if(name==='@/lib/documents/metadata-form-contract')return metadata;
        if(name==='@/lib/security/auth-client')return {ragAuthFetch:fetcher};
        if(name.endsWith('.css'))return {__esModule:true,default:new Proxy({},{get:(_t,k)=>String(k)})};
        if(name==='lucide-react')return new Proxy({},{get:()=>()=>null});
        if(['./KnowledgeSettingsPanels','./DocumentLifecyclePanel','next/link'].includes(name))return {__esModule:true,default:()=>null};
        if(name==='next/dynamic')return {__esModule:true,default:()=>()=>null};
        if(name==='./DocumentMetadataFields')return {DocumentMetadataFields:()=>null,MetadataSchemaStatus:()=>null};
        throw Error('Unexpected workspace dependency: '+name);
      }},{filename:'DocumentManagementWorkspace.tsx'});
    const {createRoot}=await import('react-dom/client');root=createRoot(dom.window.document.getElementById('root'));
    await act(async()=>{root.render(React.createElement(result.exports.default));await new Promise(resolve=>setTimeout(resolve,10));});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,10));});
    assert.ok(panel,'Parent tasks should load from the current scoped storage.');
    await run({dom,storage,client,calls,constructed,get panel(){return panel;},get blocked(){return blocked;},
      action:fn=>act(fn),setRecovery:value=>{recovery=value;},replaceClient:next=>act(async()=>{
        currentClient=next;runtime.fetcher=(...args)=>fetcher(...args);
        root.render(React.createElement(result.exports.default,{testEpoch:++renderVersion}));
      })});
  }finally{if(root)await act(async()=>root.unmount());dom.window.close();for(const[key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}}
}

test('workspace creates a role-independent recovery scope and appends the canonical child exactly once',()=>fixture(async f=>{
  assert.deepEqual({...f.constructed[0].recovery.scope},{mode:'oidc',principalId:'principal',tenantId:'tenant',corpusId:'corpus'});
  await f.action(()=>f.panel.onRecovered(parent,child));await f.action(()=>f.panel.onRecovered(parent,child));
  const records=publication.loadPublicationRecords(f.storage);assert.equal(records.length,2);
  assert.equal(records.find(item=>item.requestId===parent.requestId).phase,'failed');assert.deepEqual(records.find(item=>item.requestId===child.requestId),child);
  assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
}));

test('a read-only authorized relationship adds its server-timestamp child to existing polling',()=>fixture(async f=>{
  await f.action(()=>f.panel.onSnapshot({record:parent,requestId:parent.requestId,sequence:1,stage:'failed',ingestionState:'failed',phase:'failed',canCancel:false,errorCode:'INGESTION_FAILED',
    recovery:{success:true,parentRequestId:parent.requestId,backendVerified:false,eligibility:{allowed:false,reason:'ALREADY_RETRIED'},child:{retryRequestId:child.requestId,rootRequestId:parent.requestId,depth:1,ingestionState:'queued',createdAt:child.createdAt}}}));
  assert.ok(publication.loadPublicationRecords(f.storage).some(item=>item.requestId===child.requestId&&item.createdAt===child.createdAt));
  assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
}));

test('unknown recovery blocks new uploads and removing the parent even with a stale UI callback',()=>fixture(async f=>{
  f.setRecovery({kind:'unknown',blocked:true,supported:true,retryRequestId:child.requestId});
  await f.action(()=>f.panel.onNavigationBlocked(true));
  assert.equal(f.blocked,true);
  const input=f.dom.window.document.querySelector('input[type=file]');
  Object.defineProperty(input,'files',{value:[new File(['source'],'new.txt')],configurable:true});
  await f.action(()=>input.dispatchEvent(new f.dom.window.Event('change',{bubbles:true})));
  assert.equal(f.dom.window.document.querySelector('button[type=submit]').disabled,true);
  await f.action(()=>f.panel.onDismiss(parent.requestId));assert.ok(publication.loadPublicationRecords(f.storage).some(item=>item.requestId===parent.requestId));
}));

test('after server acceptance a failed list write preserves the parent and canonical journal child',()=>fixture(async f=>{
  f.setRecovery({kind:'accepted',blocked:false,supported:true,child});
  const setItem=f.storage.setItem;f.storage.setItem=()=>{throw Error('LOCAL_QUOTA');};
  try{await f.action(()=>f.panel.onRecovered(parent,child));await f.action(()=>f.panel.onDismiss(parent.requestId));}
  finally{f.storage.setItem=setItem;}
  const records=publication.loadPublicationRecords(f.storage);assert.equal(records.length,1);assert.equal(records[0].requestId,parent.requestId);assert.equal(f.client.recovery(parent).child.createdAt,child.createdAt);
}));

const failedSnapshot=(sequence,includeChild=false)=>({record:parent,requestId:parent.requestId,sequence,stage:'failed',ingestionState:'failed',phase:'failed',canCancel:false,errorCode:'INGESTION_FAILED',
  recovery:{success:true,parentRequestId:parent.requestId,backendVerified:false,eligibility:{allowed:!includeChild,reason:includeChild?'ALREADY_RETRIED':'AVAILABLE'},
    ...(includeChild?{child:{retryRequestId:child.requestId,rootRequestId:parent.requestId,depth:1,ingestionState:'queued',createdAt:child.createdAt}}:{})}});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

test('replacing the issued transport hides old snapshots and rejects its late child even when UUIDs are reused',()=>fixture(async f=>{
  await f.action(()=>f.panel.onSnapshot(failedSnapshot(9)));
  const oldCallback=f.panel.onSnapshot;
  await f.replaceClient({...f.client});
  const exposedOldSnapshot=Boolean(f.panel.snapshots[parent.requestId]);
  await f.action(()=>oldCallback(failedSnapshot(10,true)));
  const oldChildInstalled=publication.loadPublicationRecords(f.storage).some(item=>item.requestId===child.requestId);
  await f.action(()=>f.panel.onSnapshot(failedSnapshot(1)));
  assert.deepEqual({exposedOldSnapshot,oldChildInstalled,sequence:f.panel.snapshots[parent.requestId]?.sequence},
    {exposedOldSnapshot:false,oldChildInstalled:false,sequence:1});
}));

test('an older polling owner cannot release the current client read gate or leave its loading state stuck',()=>fixture(async f=>{
  const old=deferred(),next=deferred();f.client.read=()=>old.promise;
  await f.action(()=>f.panel.onRefresh(parent));
  await f.replaceClient({...f.client,read:()=>next.promise});
  const inheritedLoading=f.panel.checking;
  await f.action(()=>f.panel.onRefresh(parent));
  await f.action(()=>old.resolve(failedSnapshot(30)));
  const currentLoading=f.panel.checking;
  await f.action(()=>next.resolve(failedSnapshot(1)));
  assert.deepEqual({inheritedLoading,currentLoading,done:f.panel.checking,sequence:f.panel.snapshots[parent.requestId]?.sequence},
    {inheritedLoading:false,currentLoading:true,done:false,sequence:1});
}));
