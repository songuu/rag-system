import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import path from 'node:path';
import test from 'node:test';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import ts from 'typescript';

const dependency=createRequire(import.meta.url);
const sourceRoot=path.resolve('src');
const session=(id='user-a',choices=[['tenant','a'],['tenant','b']])=>({enabled:true,authenticated:true,principal:{id},csrfToken:'A'.repeat(43),
  knowledgeBases:choices.map(([tenantId,corpusId])=>({tenantId,corpusId,role:'admin'}))});
async function fixture(run,{url='https://app.test/documents',initial=session(),component='probe',backend,metadataPayload,strictMode=false}={}){
  const dom=new JSDOM('<div id="root"></div>',{url}),saved=new Map(),cache=new Map();let answer=initial,reads=0;
  const calls=[];
  const fetcher=async(input,options={})=>{
    const request=input instanceof Request?input:null;
    const init=request?{...options,method:options.method??request.method,headers:options.headers??request.headers,signal:options.signal??request.signal,
      body:options.body??(!['GET','HEAD'].includes(request.method)?await request.text():undefined)}:options;
    const url=new URL(request?.url??String(input),'https://app.test');reads++;calls.push({url,init});
    if(url.pathname==='/rag-api/auth/session')return Response.json(typeof answer==='function'?await answer():answer);
    if(url.pathname==='/rag-api/documents/metadata-schema')return Response.json(metadataPayload?metadataPayload():{success:true,enabled:false});
    if(backend)return backend(url,init);
    throw Error('Unexpected request '+url.pathname);};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true})){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  }
  function load(filename){
    if(cache.has(filename))return cache.get(filename).exports;
    const compiledFixture={exports:{}};cache.set(filename,compiledFixture);
    const code=ts.transpileModule(readFileSync(filename,'utf8'),{fileName:filename,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
    runInNewContext(code,{module:compiledFixture,exports:compiledFixture.exports,window:dom.window,document:dom.window.document,fetch:fetcher,
      URL,URLSearchParams,Headers,Request,Response,AbortController,AbortSignal,DOMException,TextDecoder,TextEncoder,performance,console,File,Blob,FormData,crypto,
      require(name){
        if(name.endsWith('.css'))return {__esModule:true,default:new Proxy({},{get:(_t,k)=>String(k)})};
        if(name==='next/link')return {__esModule:true,default:({children,...props})=>React.createElement('a',props,children)};
        if(name==='next/dynamic')return {__esModule:true,default:loader=>{const Lazy=React.lazy(loader);return props=>React.createElement(React.Suspense,{fallback:null},React.createElement(Lazy,props));}};
        if(name.startsWith('.')||name.startsWith('@/')){
          const base=name.startsWith('@/')?path.join(sourceRoot,name.slice(2)):path.resolve(path.dirname(filename),name);
          const resolved=[base,base+'.ts',base+'.tsx'].find(existsSync);if(!resolved)throw Error('Missing local module '+base);return load(resolved);
        }
        return dependency(name);
      }},{filename});return compiledFixture.exports;
  }
  let root;
  try{
    const Shell=load(path.join(sourceRoot,'components/documents/KnowledgeWorkspaceShell.tsx')).default;
    const context=load(path.join(sourceRoot,'components/documents/knowledge-workspace-context.tsx'));
    let latestFetcher;
    function Probe(){const runtime=context.useKnowledgeWorkspace();latestFetcher=runtime.fetcher;const [value,setValue]=React.useState('');context.useKnowledgeNavigationBlocker(value==='dirty');
      return React.createElement('article',{'data-probe':runtime.selection.corpusId??'fixed'},
        React.createElement('span',{'data-principal':true},runtime.selection.principalId??'fixed'),
        React.createElement('input',{'aria-label':'probe draft',value,onChange:event=>setValue(event.target.value)}),
        React.createElement('a',{'data-link':true,href:runtime.href('/document-search?documentId=doc-a')},'search'),
        React.createElement('span',{'data-initial':true},String(runtime.allowInitialFilters)));
    }
    const {createRoot}=await import('react-dom/client');root=createRoot(dom.window.document.getElementById('root'));
    const Child=component==='search'?load(path.join(sourceRoot,'components/documents/DocumentSearchWorkspace.tsx')).default
      :component==='documents'?load(path.join(sourceRoot,'components/documents/DocumentManagementWorkspace.tsx')).default:Probe;
    const element=React.createElement(Shell,null,React.createElement(Child,{initialQuery:'old question',initialDocumentId:'doc-old'}));
    await act(async()=>{root.render(strictMode?React.createElement(React.StrictMode,null,element):element);await new Promise(resolve=>setImmediate(resolve));});
    await act(async()=>new Promise(resolve=>dom.window.setTimeout(resolve,0)));
    await act(async()=>new Promise(resolve=>dom.window.setTimeout(resolve,0)));
    const flush=async()=>act(async()=>new Promise(resolve=>setImmediate(resolve)));
    const select=async corpus=>act(async()=>{const el=dom.window.document.querySelector('select[aria-label="当前知识库"]');
      const option=[...el.options].find(o=>o.textContent.includes(corpus));assert.ok(option,'choice '+corpus);el.value=option.value;el.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    const input=async(value,label='probe draft')=>act(async()=>{const el=dom.window.document.querySelector(`input[aria-label="${label}"]`);
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value').set.call(el,value);el.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
    await run({dom,flush,select,input,calls,action:fn=>act(fn),setSession:value=>{answer=value;},get reads(){return reads;},get fetcher(){return latestFetcher;},focus:async()=>act(async()=>{dom.window.dispatchEvent(new dom.window.Event('focus'));await new Promise(resolve=>setImmediate(resolve));})});
  }finally{if(root)await act(async()=>root.unmount());dom.window.close();for(const [key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}}
}

test('two authorized choices require selection and switching remounts protected state with scoped links',()=>fixture(async f=>{
  assert.equal(f.dom.window.document.querySelector('[data-probe]'),null);
  await f.select('a');assert.equal(f.dom.window.document.querySelector('[data-probe]').dataset.probe,'a');
  const link=new URL(f.dom.window.document.querySelector('[data-link]').href);assert.equal(link.searchParams.get('workspaceId'),'tenant');assert.equal(link.searchParams.get('corpusId'),'a');
  await f.select('b');assert.equal(f.dom.window.document.querySelector('[data-probe]').dataset.probe,'b');assert.equal(f.dom.window.document.querySelector('input').value,'');
  assert.equal(new URL(f.dom.window.location.href).searchParams.get('corpusId'),'b');
}));
test('dirty child blocks user selection until the same owner becomes clean',()=>fixture(async f=>{
  await f.select('a');await f.input('dirty');assert.equal(f.dom.window.document.querySelector('select').disabled,true);
  await f.select('b');assert.equal(f.dom.window.document.querySelector('[data-probe]').dataset.probe,'a');
  await f.input('');assert.equal(f.dom.window.document.querySelector('select').disabled,false);await f.select('b');
  assert.equal(f.dom.window.document.querySelector('[data-probe]').dataset.probe,'b');
}));
test('focus revalidation preserves unchanged account edits but changed account clears all protected children',()=>fixture(async f=>{
  await f.select('a');await f.input('dirty');const old=f.dom.window.document.querySelector('[data-probe]');await f.focus();
  assert.equal(f.dom.window.document.querySelector('[data-probe]'),old);assert.equal(f.dom.window.document.querySelector('input').value,'dirty');
  f.setSession(session('user-b'));await f.focus();assert.equal(f.dom.window.document.querySelector('[data-probe]'),null);
  await f.select('b');assert.equal(f.dom.window.document.querySelector('[data-principal]').textContent,'user-b');
}));
test('only authorized URL scope may install initial search filters and manual switch clears that permission',()=>fixture(async f=>{
  assert.equal(f.dom.window.document.querySelector('[data-probe]').dataset.probe,'a');assert.equal(f.dom.window.document.querySelector('[data-initial]').textContent,'true');
  await f.select('b');assert.equal(f.dom.window.document.querySelector('[data-initial]').textContent,'false');
},{url:'https://app.test/document-search?workspaceId=tenant&corpusId=a&documentId=secret'}));
test('unavailable URL scope never falls back to another authorized library automatically',()=>fixture(async f=>{
  assert.equal(f.dom.window.document.querySelector('[data-probe]'),null);assert.match(f.dom.window.document.body.textContent,/知识库/);
},{url:'https://app.test/documents?workspaceId=tenant&corpusId=forbidden',initial:session('user-a',[['tenant','a']])}));
test('anonymous sessions do not mount protected workspaces',()=>fixture(async f=>{
  assert.equal(f.dom.window.document.querySelector('[data-probe]'),null);assert.match(f.dom.window.document.body.textContent,/登录/);
},{initial:{enabled:true,authenticated:false}}));

test('browser storage denial does not crash the selected workspace',()=>fixture(async f=>{
  Object.defineProperty(f.dom.window,'localStorage',{configurable:true,get(){throw Error('storage disabled');}});
  await f.select('a');assert.ok(f.dom.window.document.querySelector('[data-probe]'));
}));
test('failed focus identity revalidation clears the previous account directory as well as protected content',()=>fixture(async f=>{
  await f.select('a');f.setSession(()=>Promise.reject(Error('offline')));await f.focus();
  assert.equal(Boolean(f.dom.window.document.querySelector('[data-probe]')),false);assert.equal(Boolean(f.dom.window.document.querySelector('select[aria-label="当前知识库"]')),false);
}));
test('fixed-instance mode can recover after failed revalidation without restoring old initial filters',()=>fixture(async f=>{
  assert.ok(f.dom.window.document.querySelector('[data-probe]'));assert.equal(f.dom.window.document.querySelector('[data-initial]').textContent,'true');
  f.setSession(()=>Promise.reject(Error('offline')));await f.focus();
  assert.equal(Boolean(f.dom.window.document.querySelector('[data-probe]')),false);f.setSession({enabled:false,authenticated:false});
  await f.action(()=>[...f.dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='重新读取授权').click());await f.flush();
  assert.equal(Boolean(f.dom.window.document.querySelector('[data-probe]')),true);
  assert.equal(f.dom.window.document.querySelector('[data-initial]').textContent,'false');
},{initial:{enabled:false,authenticated:false}}));

const searchBackend=(url,init)=>{
  if(url.pathname==='/rag-api/documents')return Response.json({success:true,documents:[]});
  if(url.pathname==='/rag-api/document-search')return Response.json(init.method==='POST'?{success:true,results:[],diagnostics:{},elapsedMs:1}:{success:true,canTune:false});
  throw Error('Unexpected search endpoint');
};
test('real search requests bind the selected actor and corpus and switching removes old URL filters',()=>fixture(async f=>{
  await f.flush();await f.input('question a','文档搜索词');await f.action(()=>f.dom.window.document.querySelector('form').dispatchEvent(new f.dom.window.Event('submit',{bubbles:true,cancelable:true})));await f.flush();
  const resources=f.calls.filter(c=>!c.url.pathname.endsWith('/auth/session'));
  assert.ok(resources.some(c=>c.init.method==='POST'));
  assert.ok(resources.every(c=>new Headers(c.init.headers).get('x-rag-corpus-id')==='a'&&new Headers(c.init.headers).get('x-rag-expected-principal-id')==='user-a'));
  await f.select('b');assert.equal(f.dom.window.document.querySelector('input[aria-label="文档搜索词"]').value,'');
  assert.equal(f.dom.window.document.getElementById('document-scope').value,'');
},{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a&documentId=doc-old&q=old',backend:searchBackend}));

test('account change aborts an in-flight real search and its late response cannot affect the new workspace',async()=>{
  let finish,signal;
  await fixture(async f=>{
    await f.flush();await f.input('old question','文档搜索词');
    await f.action(()=>f.dom.window.document.querySelector('form').dispatchEvent(new f.dom.window.Event('submit',{bubbles:true,cancelable:true})));
    await f.flush();assert.equal(typeof finish,'function');f.setSession(session('user-b'));await f.focus();assert.equal(signal.aborted,true);
    await f.select('b');await f.action(async()=>{finish(Response.json({success:true,results:[{id:'old',documentId:'doc-old',title:'old private answer',snippet:'old private answer'}]}));await new Promise(resolve=>setImmediate(resolve));});
    assert.doesNotMatch(f.dom.window.document.body.textContent,/old private answer/);assert.ok(f.dom.window.document.querySelector('form'));
  },{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>{
    if(url.pathname==='/rag-api/document-search'&&init.method==='POST'){signal=init.signal;return new Promise(resolve=>{finish=resolve;});}
    return searchBackend(url,init);
  }});
});

test('active search configuration supplies visible authoritative settings and POST does not override them',()=>fixture(async f=>{
  await f.flush();await f.input('active query','文档搜索词');
  await f.action(()=>f.dom.window.document.querySelector('form').dispatchEvent(new f.dom.window.Event('submit',{bubbles:true,cancelable:true})));await f.flush();
  const request=f.calls.find(c=>c.url.pathname==='/rag-api/document-search'&&c.init.method==='POST');assert.ok(request);
  const body=JSON.parse(request.init.body);assert.equal('topK' in body,false);assert.equal('strategy' in body,false);assert.equal('retrieval' in body,false);
  const top=f.dom.window.document.getElementById('search-top-k');assert.equal(top.value,'3');assert.equal(top.disabled,true);
  const strategy=[...f.dom.window.document.querySelectorAll('button')].find(b=>b.textContent.includes('语义搜索'));assert.equal(strategy.disabled,true);assert.equal(strategy.getAttribute('aria-pressed'),'true');
},{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>{
  if(url.pathname==='/rag-api/document-search'&&init.method!=='POST')return Response.json({success:true,unified:true,canTune:false,topK:3,strategy:'semantic',knowledgeConfig:debugIdentity('1')});
  if(url.pathname==='/rag-api/document-search'&&init.method==='POST'){
    const body=JSON.parse(init.body);if('topK'in body||'strategy'in body||'retrieval'in body)return Response.json({success:false,error:{message:'Active config is authoritative'}},{status:422});
  }
  return searchBackend(url,init);
}}));

test('refreshing metadata revalidates active search settings against the new revision before allowing a query',async()=>{
  let revision='1',secondPolicy;
  await fixture(async f=>{
    await f.flush();assert.equal(f.dom.window.document.getElementById('search-top-k').value,'3');
    revision='2';await f.action(()=>[...f.dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='刷新字段').click());await f.flush();
    assert.equal(typeof secondPolicy,'function');await f.input('new revision','文档搜索词');
    assert.equal(f.dom.window.document.querySelector('button[type="submit"]').disabled,true);
    await f.action(async()=>{secondPolicy(Response.json({success:true,unified:true,canTune:false,topK:7,strategy:'keyword',knowledgeConfig:debugIdentity('2')}));await new Promise(resolve=>setImmediate(resolve));});
    assert.equal(f.dom.window.document.getElementById('search-top-k').value,'7');
    assert.equal(f.dom.window.document.querySelector('button[type="submit"]').disabled,false);
    const reads=f.calls.filter(c=>c.url.pathname==='/rag-api/document-search');assert.equal(new Headers(reads.at(-1).init.headers).get('x-rag-knowledge-config-revision'),'2');
  },{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',metadataPayload:()=>({success:true,enabled:true,
    scope:{tenantId:'tenant',corpusId:'a'},knowledgeConfig:{source:'active',revision,configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)},fields:[],defaultFilterCount:0}),
    backend:(url,init)=>{
      if(url.pathname==='/rag-api/document-search'&&init.method!=='POST'){
        if(revision==='2')return new Promise(resolve=>{secondPolicy=resolve;});
        return Response.json({success:true,unified:true,canTune:false,topK:3,strategy:'semantic',knowledgeConfig:debugIdentity('1')});
      }
      return searchBackend(url,init);
    }});
});

const submitSearch=async f=>{await f.action(()=>f.dom.window.document.querySelector('form').dispatchEvent(new f.dom.window.Event('submit',{bubbles:true,cancelable:true})));await f.flush();};
const debugPanel=f=>f.dom.window.document.querySelector('section[aria-label="本次检索调试"]');
function debugIdentity(revision){return {source:'active',revision,configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)};}

test('search debug keeps unknown timing separate from zero and does not persist query or response secrets',()=>fixture(async f=>{
 await f.flush();await f.input('private query text','文档搜索词');await submitSearch(f);
 const panel=debugPanel(f);assert.ok(panel,'current request needs a debug snapshot');assert.equal(panel.dataset.debugStatus,'success');
 assert.match(panel.textContent,/debug-first|user-a|tenant/);assert.match(panel.textContent,/未知/);assert.doesNotMatch(panel.textContent,/private query text|PRIVATE_RESPONSE|PRIVATE_HEADER/);
 assert.equal(f.dom.window.localStorage.length,0);
 assert.equal(f.dom.window.document.querySelector('.resultSummary')?.textContent.includes('0 ms'),false);
},{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>url.pathname==='/rag-api/document-search'&&init.method==='POST'
 ?Response.json({success:true,results:[],requestId:'debug-first',query:'PRIVATE_RESPONSE',headers:{authorization:'PRIVATE_HEADER'},diagnostics:{denseCandidateCount:0}}):searchBackend(url,init)}));

test('explicit cancel releases navigation and noncooperative old search cannot replace the cancelled snapshot',async()=>{
 let finish,signal;await fixture(async f=>{
  await f.flush();await f.input('cancel query','文档搜索词');await submitSearch(f);assert.equal(typeof finish,'function');
  const cancel=[...f.dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='取消搜索');assert.ok(cancel);
  await f.action(()=>cancel.click());await f.flush();assert.equal(signal.aborted,true);assert.equal(debugPanel(f).dataset.debugStatus,'cancelled');
  assert.equal(f.dom.window.document.querySelector('select[aria-label="当前知识库"]').disabled,false);
  await f.action(()=>finish(Response.json({success:true,results:[],requestId:'late-debug',elapsedMs:20})));await f.flush();
  assert.equal(debugPanel(f).dataset.debugStatus,'cancelled');assert.doesNotMatch(debugPanel(f).textContent,/late-debug/);
  await f.select('b');await f.flush();assert.equal(Boolean(debugPanel(f)?.textContent.includes('cancel query')),false);
 },{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>{
  if(url.pathname==='/rag-api/document-search'&&init.method==='POST'){signal=init.signal;return new Promise(resolve=>{finish=resolve;});}return searchBackend(url,init);
 }});
});

test('a new search immediately hides the previous snapshot and a safe failure retains no raw server message',async()=>{
 let posts=0,finish;await fixture(async f=>{
  await f.flush();await f.input('first','文档搜索词');await submitSearch(f);assert.match(debugPanel(f).textContent,/first-debug/);
  await f.input('second','文档搜索词');await submitSearch(f);assert.equal(debugPanel(f).dataset.debugStatus,'pending');assert.doesNotMatch(debugPanel(f).textContent,/first-debug/);
  await f.action(()=>finish(Response.json({success:false,requestId:'second-debug',error:{code:'SEARCH_UNAVAILABLE',message:'PRIVATE_FAILURE_BODY'}},{status:503})));await f.flush();
  assert.equal(debugPanel(f).dataset.debugStatus,'failed');assert.doesNotMatch(f.dom.window.document.body.textContent,/PRIVATE_FAILURE_BODY|first-debug/);
 },{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>{
  if(url.pathname==='/rag-api/document-search'&&init.method==='POST')return ++posts===1?Response.json({success:true,results:[],requestId:'first-debug',elapsedMs:0}):new Promise(resolve=>{finish=resolve;});return searchBackend(url,init);
 }});
});

test('search capability identity must agree with the verified metadata configuration before enabling queries',()=>fixture(async f=>{
 await f.flush();assert.equal(f.dom.window.document.querySelector('button[type="submit"]').disabled,true);
 assert.match(f.dom.window.document.body.textContent,/配置/);assert.equal(f.calls.some(call=>call.url.pathname==='/rag-api/document-search'&&call.init.method==='POST'),false);
},{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',metadataPayload:()=>({success:true,enabled:true,scope:{tenantId:'tenant',corpusId:'a'},knowledgeConfig:debugIdentity('1'),fields:[],defaultFilterCount:0}),backend:(url,init)=>url.pathname==='/rag-api/document-search'&&init.method!=='POST'
 ?Response.json({success:true,unified:true,canTune:false,topK:3,strategy:'semantic',knowledgeConfig:debugIdentity('2')}):searchBackend(url,init)}));

test('successful HTTP with a different result configuration is rejected and the two observed identities stay separate',()=>fixture(async f=>{
 await f.flush();await f.input('config test','文档搜索词');await submitSearch(f);
 assert.equal(debugPanel(f).dataset.debugStatus,'failed');assert.match(debugPanel(f).textContent,/1|2/);assert.match(f.dom.window.document.body.textContent,/配置/);
 assert.equal(Boolean(f.dom.window.document.querySelector('.resultSummary')),false);
},{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',metadataPayload:()=>({success:true,enabled:true,scope:{tenantId:'tenant',corpusId:'a'},knowledgeConfig:debugIdentity('1'),fields:[],defaultFilterCount:0}),backend:(url,init)=>{
 if(url.pathname==='/rag-api/document-search')return Response.json(init.method==='POST'?{success:true,requestId:'mismatched-config',results:[],knowledgeConfig:debugIdentity('2')}:{success:true,unified:true,canTune:false,topK:3,strategy:'semantic',knowledgeConfig:debugIdentity('1')});return searchBackend(url,init);
}}));

test('the request deadline becomes a timeout snapshot and releases the search navigation owner',()=>fixture(async f=>{
 await f.flush();await f.input('deadline query','文档搜索词');
 const original=Object.getOwnPropertyDescriptor(AbortSignal,'timeout');
 try{
  Object.defineProperty(AbortSignal,'timeout',{configurable:true,writable:true,value:milliseconds=>{
   if(milliseconds!==30_000)return original.value.call(AbortSignal,milliseconds);
   const controller=new AbortController();queueMicrotask(()=>controller.abort(new DOMException('local deadline','TimeoutError')));return controller.signal;
  }});
  await submitSearch(f);await f.flush();assert.equal(debugPanel(f).dataset.debugStatus,'timeout');
  assert.equal(f.dom.window.document.querySelector('select[aria-label="当前知识库"]').disabled,false);
  assert.equal(f.dom.window.document.querySelector('button[type="submit"]').disabled,false);
 }finally{Object.defineProperty(AbortSignal,'timeout',original);}
},{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:searchBackend}));

test('refreshing configuration clears the previous debug identity before the next capability observation',async()=>{
 let revision='1',finish;await fixture(async f=>{
  await f.flush();await f.input('completed query','文档搜索词');await submitSearch(f);assert.match(debugPanel(f).textContent,/completed-debug/);
  revision='2';await f.action(()=>[...f.dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='刷新字段').click());await f.flush();
  assert.equal(typeof finish,'function');assert.equal(Boolean(debugPanel(f)),false);assert.equal(f.dom.window.document.querySelector('button[type="submit"]').disabled,true);
  await f.action(()=>finish(Response.json({success:true,unified:true,canTune:false,topK:7,strategy:'keyword',knowledgeConfig:debugIdentity('2')})));await f.flush();
  assert.equal(f.dom.window.document.querySelector('button[type="submit"]').disabled,false);assert.equal(Boolean(debugPanel(f)),false);
 },{component:'search',url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',metadataPayload:()=>({success:true,enabled:true,scope:{tenantId:'tenant',corpusId:'a'},knowledgeConfig:debugIdentity(revision),fields:[],defaultFilterCount:0}),backend:(url,init)=>{
  if(url.pathname==='/rag-api/document-search'){
   if(init.method==='POST')return Response.json({success:true,results:[],requestId:'completed-debug',knowledgeConfig:debugIdentity('1')});
   if(revision==='2')return new Promise(resolve=>{finish=resolve;});
   return Response.json({success:true,unified:true,canTune:false,topK:3,strategy:'semantic',knowledgeConfig:debugIdentity('1')});
  }return searchBackend(url,init);
 }});
});

const historyActor='10000000-0000-4000-8000-000000000001';
const historyExecution='20000000-0000-4000-8000-000000000001';
const historyRecord=(extra={})=>({executionId:historyExecution,correlationRequestId:null,entrypoint:'search',actorId:historyActor,tenantId:'tenant',corpusId:'a',
 configSource:null,configRevision:null,configDigest:null,indexFingerprint:null,startedAt:'2026-12-01T00:00:00.000Z',endedAt:'2026-12-01T00:00:00.000Z',
 elapsedMs:0,terminal:'succeeded',code:'SEARCH_OK',resultCount:0,embeddingExecuted:null,stages:[],...extra});
const historyPage=(records=[],focus=null)=>Response.json({success:true,records,nextCursor:null,hasMore:false,focus});
const historyPanel=f=>f.dom.window.document.querySelector('section[aria-label="检索记录"]');

test('viewer search history uses the current scoped GET and never persists query, evidence or response secrets',()=>fixture(async f=>{
 await f.flush();assert.match(historyPanel(f).textContent,new RegExp(historyExecution));
 await f.input('PRIVATE_QUERY','文档搜索词');await submitSearch(f);await f.flush();
 assert.doesNotMatch(historyPanel(f).textContent,/PRIVATE_QUERY|PRIVATE_EVIDENCE|PRIVATE_TOKEN/);
 const reads=f.calls.filter(call=>call.url.pathname.endsWith('/retrieval-records'));assert.ok(reads.length>=1);
 assert.ok(reads.every(call=>call.init.method==='GET'&&call.init.body===undefined&&new Headers(call.init.headers).get('x-rag-expected-principal-id')===historyActor&&new Headers(call.init.headers).get('x-rag-corpus-id')==='a'));
 assert.equal(f.dom.window.localStorage.length,0);assert.equal(f.dom.window.sessionStorage.length,0);
},{component:'search',initial:{...session(historyActor),knowledgeBases:[{tenantId:'tenant',corpusId:'a',role:'viewer'}]},url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>{
 if(url.pathname.endsWith('/retrieval-records'))return historyPage([historyRecord()]);
 if(url.pathname==='/rag-api/document-search'&&init.method==='POST')return Response.json({success:true,results:[],requestId:'private-projection',query:'PRIVATE_QUERY',headers:{token:'PRIVATE_TOKEN'},diagnostics:{}});
 return searchBackend(url,init);
}}));

test('switching corpus aborts pending history and a late old library response cannot replace the new page',async()=>{
 let finish,signal;await fixture(async f=>{
  await f.flush();assert.equal(typeof finish,'function');await f.select('b');await f.flush();assert.equal(signal.aborted,true);
  const nextId='20000000-0000-4000-8000-000000000002';assert.match(historyPanel(f).textContent,new RegExp(nextId));
  await f.action(()=>finish(historyPage([historyRecord()])));await f.flush();assert.doesNotMatch(historyPanel(f).textContent,new RegExp(historyExecution));
 },{component:'search',initial:session(historyActor),url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>{
  if(url.pathname==='/rag-api/knowledge-bases/a/retrieval-records'){signal=init.signal;return new Promise(resolve=>{finish=resolve;});}
  if(url.pathname==='/rag-api/knowledge-bases/b/retrieval-records')return historyPage([historyRecord({corpusId:'b',executionId:'20000000-0000-4000-8000-000000000002'})]);
  return searchBackend(url,init);
 }});
});

test('role-only downgrade clears the history owner and viewer reads cannot inherit an old acknowledgement',async()=>{
 let finish,signal,reads=0;await fixture(async f=>{
  await f.flush();assert.equal(typeof finish,'function');const next={...session(historyActor),knowledgeBases:[{tenantId:'tenant',corpusId:'a',role:'viewer'}]};
  f.setSession(next);await f.focus();assert.equal(historyPanel(f),null);assert.equal(signal.aborted,true);
  await f.select('a');await f.flush();assert.match(historyPanel(f).textContent,/暂无检索记录/);
  await f.action(()=>finish(historyPage([historyRecord()])));await f.flush();assert.doesNotMatch(historyPanel(f).textContent,new RegExp(historyExecution));
 },{component:'search',initial:session(historyActor),url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>{
  if(url.pathname.endsWith('/retrieval-records')){if(++reads===1){signal=init.signal;return new Promise(resolve=>{finish=resolve;});}return historyPage();}
  return searchBackend(url,init);
 }});
});

test('scheduled search headers trigger GET-only focus reconciliation and never claim a saved record',()=>fixture(async f=>{
 await f.flush();await f.input('PRIVATE_FOCUS_QUERY','文档搜索词');await submitSearch(f);await f.flush();
 assert.match(historyPanel(f).textContent,/保存状态尚未确认/);assert.match(historyPanel(f).textContent,/可能暂不可用/);assert.doesNotMatch(historyPanel(f).textContent,/保存成功|已保存|PRIVATE_FOCUS_QUERY/);
 const focus=f.calls.filter(call=>call.url.searchParams.has('focusExecutionId'));assert.ok(focus.length>0);assert.ok(focus.every(call=>call.init.method==='GET'&&call.url.searchParams.get('focusExecutionId')===historyExecution));
 assert.equal(f.calls.filter(call=>call.url.pathname==='/rag-api/document-search'&&call.init.method==='POST').length,1);
 assert.equal(debugPanel(f).dataset.debugStatus,'success');
},{component:'search',initial:session(historyActor),url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>{
 if(url.pathname.endsWith('/retrieval-records')){const selected=url.searchParams.get('focusExecutionId');return historyPage([],selected?{executionId:selected,state:'not-observed'}:null);}
 if(url.pathname==='/rag-api/document-search'&&init.method==='POST')return Response.json({success:true,results:[],requestId:'scheduled-search'},
  {headers:{'x-rag-retrieval-record-state':'scheduled','x-rag-retrieval-execution-id':historyExecution}});
 return searchBackend(url,init);
}}));

test('StrictMode mount in legacy documents workspace completes initial load without aborting scoped fetches',()=>fixture(async f=>{
 await f.flush();
 await f.action(async()=>new Promise(resolve=>f.dom.window.setTimeout(resolve,0)));
 await f.flush();
 const text=f.dom.window.document.body.textContent??'';
 assert.doesNotMatch(text,/signal is aborted|不可用/);
 assert.match(text,/契丹史样本\.txt/);
 assert.match(text,/索引就绪/);
 assert.ok(f.calls.some(call=>call.url.pathname==='/rag-api/documents/publications'));
 assert.ok(f.calls.some(call=>call.url.pathname==='/rag-api/documents'));
 assert.ok(f.calls.some(call=>call.url.pathname==='/rag-api/health'));
 assert.ok(f.calls.some(call=>call.url.pathname==='/rag-api/milvus'));
 assert.ok(f.calls.some(call=>call.url.pathname==='/rag-api/pipeline'));
},{component:'documents',strictMode:true,initial:{enabled:false,authenticated:false},backend:url=>{
 if(url.pathname==='/rag-api/documents/publications')return Response.json({success:true,mode:'legacy',acceptsUploads:true,maxFileBytes:52428800,previewMaxBytes:2097152});
 if(url.pathname==='/rag-api/documents')return Response.json({
  success:true,summaryScope:'catalog',page:null,
  documents:[{id:'doc-1',documentId:'doc-1',name:'契丹史样本.txt',contentType:'text/plain',sourceKind:'text',byteSize:128,chunkCount:3,documentVersion:'sha256:abc',
   trustLevel:'external',createdAt:'2026-12-10T00:00:00.000Z',updatedAt:'2026-12-10T00:00:00.000Z',milvusStatus:'ready',elasticsearchStatus:'ready',enabled:true,lifecycle:'active'}],
  summary:{documentCount:1,enabledDocumentCount:1,disabledDocumentCount:0,chunkCount:3,searchableChunkCount:3,disabledChunkCount:0,byteSize:128,syncedCount:null,lexicalProjectedCount:1,elasticsearchMode:'active'},
 });
 if(url.pathname==='/rag-api/health')return Response.json({success:true,elasticsearch:{mode:'active',connected:true},modelConfig:{embedding:{model:'qwen3-embedding:latest'}}});
 if(url.pathname==='/rag-api/milvus')return Response.json({success:true,connected:true});
 if(url.pathname==='/rag-api/pipeline')return Response.json({success:true,pipeline:{config:{embeddingModel:'qwen3-embedding:latest'}}});
 throw Error('Unexpected document endpoint '+url.pathname);
}}));

test('StrictMode still aborts in-flight scoped fetches on account change and blocks late stale calls',async()=>{
 let finish,signal;
 await fixture(async f=>{
  await f.flush();await f.input('strict query','文档搜索词');
  await submitSearch(f);
  assert.equal(typeof finish,'function');
  assert.equal(signal.aborted,false);
  f.setSession(session('user-b'));await f.focus();
  assert.equal(signal.aborted,true);
  await f.select('b');
  await f.action(async()=>{finish(Response.json({success:true,results:[{id:'old',documentId:'doc-old',title:'stale strict result',snippet:'stale strict result'}]}));await new Promise(resolve=>setImmediate(resolve));});
  assert.doesNotMatch(f.dom.window.document.body.textContent,/stale strict result/);
 },{component:'search',strictMode:true,url:'https://app.test/document-search?workspaceId=tenant&corpusId=a',backend:(url,init)=>{
  if(url.pathname==='/rag-api/document-search'&&init.method==='POST'){signal=init.signal;return new Promise(resolve=>{finish=resolve;});}
  return searchBackend(url,init);
 }});
});

test('StrictMode unmounted workspace fetcher rejects without issuing network IO',()=>fixture(async f=>{
 await f.select('a');
 const staleFetcher=f.fetcher;
 assert.equal(typeof staleFetcher,'function');
 await staleFetcher('/rag-api/documents');
 assert.equal(f.calls.filter(c=>c.url.pathname==='/rag-api/documents').length,1);
 await f.select('b');
 const callsBefore=f.calls.length;
 await assert.rejects(staleFetcher('/rag-api/documents'),error=>error?.name==='AbortError');
 assert.equal(f.calls.length,callsBefore);
},{strictMode:true,backend:url=>{
 if(url.pathname==='/rag-api/documents')return Response.json({success:true,documents:[]});
 throw Error('Unexpected endpoint '+url.pathname);
}}));
