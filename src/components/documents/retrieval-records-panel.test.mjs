import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import path from 'node:path';
import test from 'node:test';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import ts from 'typescript';

const dependency=createRequire(import.meta.url),filename=path.resolve('src/components/documents/RetrievalRecordsPanel.tsx');
const id='00000000-0000-4000-8000-000000000001';
const record=(extra={})=>({executionId:id,correlationRequestId:null,entrypoint:'search',actorId:'user-a',tenantId:'tenant',corpusId:'a',configSource:'active',configRevision:'1',
 configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64),startedAt:'2026-12-01T00:00:00.000Z',endedAt:'2026-12-01T00:00:00.001Z',
 elapsedMs:0,terminal:'succeeded',code:'SEARCH_OK',resultCount:0,embeddingExecuted:false,stages:[],...extra});
const page=(extra={})=>({records:[record()],hasMore:false,nextCursor:null,focus:null,...extra});
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
async function fixture(run,{client,props={}}={}){
 const dom=new JSDOM('<div id="root"></div>',{url:'https://app.test/document-search'}),saved=new Map(),calls=[],io=[];
 const current=client??{readPage:async(options,signal)=>{calls.push({options,signal});return page();}};
 for(const name of ['localStorage','sessionStorage','indexedDB'])Object.defineProperty(dom.window,name,{get(){io.push(name);throw Error('storage forbidden');}});
 for(const[key,value]of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true})){
  saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
 }
 let root,view={client:current,...props};
 try{
  const compiled={exports:{}},code=ts.transpileModule(readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
  runInNewContext(code,{module:compiled,exports:compiled.exports,AbortController,require(name){if(name.endsWith('.css'))return {__esModule:true,default:new Proxy({},{get:(_t,key)=>String(key)})};return dependency(name);}},{filename});
  const Panel=compiled.exports.default,{createRoot}=await import('react-dom/client');root=createRoot(dom.window.document.getElementById('root'));
  const render=()=>root.render(React.createElement(Panel,view));await act(async()=>render());
  const flush=async()=>act(async()=>new Promise(resolve=>setImmediate(resolve))),button=text=>[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent===text);
  await run({calls,io,dom,button,flush,action:fn=>act(fn),update:async next=>act(async()=>{view={...view,...next};render();}),unmount:async()=>act(async()=>{root.unmount();root=null;}),get text(){return dom.window.document.body.textContent;}});
 }finally{if(root)await act(async()=>root.unmount());dom.window.close();for(const[key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}}
}

test('independent page shows safe server facts, zero and unknown without browser storage or content',()=>fixture(async f=>{
 assert.match(f.text,/检索记录/);assert.match(f.text,/搜索成功/);assert.match(f.text,/0 ms/);assert.match(f.text,/未执行/);assert.match(f.text,/未知/);
 assert.match(f.text,new RegExp(id));assert.deepEqual(f.io,[]);assert.equal(f.calls.length,1);assert.equal(f.dom.window.document.querySelectorAll('a,input,textarea,form').length,0);
}));

test('Ask and eval records show their real entrypoint and server eval run without a search label',async()=>{
 for(const entrypoint of ['ask','eval'])await fixture(async f=>{
  assert.match(f.text,entrypoint==='ask'?/问答成功/:/评测成功/);assert.doesNotMatch(f.text,/搜索成功/);
  assert.match(f.text,entrypoint==='ask'?/入口问答/:/入口评测/);
  if(entrypoint==='eval')assert.match(f.text,/运行 ID.*00000000-0000-4000-8000-000000000009/);
 },{client:{readPage:async()=>page({records:[record({entrypoint,code:entrypoint==='ask'?'ASK_OK':'EVAL_OK',
  ...(entrypoint==='eval'?{evalRunId:'00000000-0000-4000-8000-000000000009'}:{})})]})}});
});

test('empty page and unavailable page use distinct states and fixed messages',async()=>{
 await fixture(async f=>{assert.match(f.text,/暂无检索记录/);assert.doesNotMatch(f.text,/记录暂不可用/);},{client:{readPage:async()=>page({records:[]})}});
 await fixture(async f=>{assert.match(f.text,/记录暂不可用/);assert.doesNotMatch(f.text,/暂无检索记录|PRIVATE/);},{client:{readPage:async()=>{throw Error('PRIVATE_PROVIDER');}}});
 await fixture(async f=>{assert.match(f.text,/记录暂不可用/);assert.equal(f.calls.length,0);},{props:{client:null}});
});

test('next page replaces the current page and refresh returns to first page',()=>fixture(async f=>{
 assert.match(f.text,/first-execution/);await f.action(()=>f.button('下一页').click());assert.doesNotMatch(f.text,/first-execution/);assert.match(f.text,/second-execution/);
 await f.action(()=>f.button('刷新记录').click());assert.match(f.text,/first-execution/);assert.doesNotMatch(f.text,/second-execution/);
},{client:{readPage:async options=>options.cursor?page({records:[record({executionId:'second-execution'})]}):page({records:[record({executionId:'first-execution'})],hasMore:true,nextCursor:'abc'})}}));

test('scheduled observation is never presented as saved when focus is not yet observed',()=>fixture(async f=>{
 assert.match(f.text,/保存状态尚未确认/);assert.match(f.text,/可能暂不可用/);assert.doesNotMatch(f.text,/保存成功|已保存/);
},{client:{readPage:async options=>page({records:[],focus:{executionId:options.focusExecutionId,state:'not-observed'}})},props:{observation:{executionId:id,state:'scheduled',epoch:1}}}));

test('manual refresh returns from a focused execution to full history without losing its safe observed fact',async()=>{
 const requests=[];await fixture(async f=>{
  assert.doesNotMatch(f.text,/保存状态尚未确认/);await f.action(()=>f.button('刷新记录').click());
  assert.equal(requests.at(-1).focusExecutionId,undefined);assert.equal(f.button('下一页').disabled,false);assert.doesNotMatch(f.text,/保存状态尚未确认/);
 },{client:{readPage:async options=>{requests.push(options);return options.focusExecutionId?page({focus:{executionId:id,state:'observed'}}):page({hasMore:true,nextCursor:'abc'});}},
  props:{observation:{executionId:id,state:'scheduled',epoch:1}}});
});

test('an unobserved scheduled execution cannot trap existing history or pagination behind focus reads',async()=>{
 const requests=[];await fixture(async f=>{
  assert.match(f.text,/保存状态尚未确认/);assert.match(f.text,/暂无检索记录/);
  await f.action(()=>f.button('刷新记录').click());
  assert.deepEqual(Object.keys(requests.at(-1)),[]);assert.match(f.text,/older-saved-execution/);assert.equal(f.button('下一页').disabled,false);
  assert.match(f.text,/保存状态尚未确认/);assert.match(f.text,/可能暂不可用/);
  await f.action(()=>f.button('下一页').click());assert.equal(requests.at(-1).cursor,'older-page');
  assert.match(f.text,/older-second-page/);assert.doesNotMatch(f.text,/older-saved-execution|保存成功|已保存/);
  assert.match(f.text,/保存状态尚未确认/);
 },{client:{readPage:async options=>{requests.push(options);return options.focusExecutionId?
   page({records:[],focus:{executionId:id,state:'not-observed'}}):options.cursor?
    page({records:[record({executionId:'older-second-page'})]}):
    page({records:[record({executionId:'older-saved-execution'})],hasMore:true,nextCursor:'older-page'});}},
  props:{observation:{executionId:id,state:'scheduled',epoch:1}}});
});

test('a late commit observed on a normal page confirms only the current execution and survives pagination',async()=>{
 const requests=[];await fixture(async f=>{
  assert.match(f.text,/保存状态尚未确认/);
  await f.action(()=>f.button('刷新记录').click());
  assert.deepEqual(Object.keys(requests.at(-1)),[]);assert.match(f.text,new RegExp(id));assert.doesNotMatch(f.text,/保存状态尚未确认/);
  await f.action(()=>f.button('下一页').click());assert.match(f.text,/older-history/);assert.doesNotMatch(f.text,/保存状态尚未确认/);
  await f.update({observation:{executionId:'00000000-0000-4000-8000-000000000002',state:'scheduled',epoch:2}});
  await f.flush();assert.match(f.text,/保存状态尚未确认/);
 },{client:{readPage:async options=>{requests.push(options);return options.focusExecutionId?
   page({records:[],focus:{executionId:options.focusExecutionId,state:'not-observed'}}):options.cursor?
    page({records:[record({executionId:'older-history'})]}):page({hasMore:true,nextCursor:'older-page'});}},
  props:{observation:{executionId:id,state:'scheduled',epoch:1}}});
});

test('client replacement clears old page immediately and old reply/error/finally cannot replace successor',async()=>{
 const old=deferred(),next=deferred();let oldSignal;
 await fixture(async f=>{
  const newClient={readPage:async()=>next.promise};await f.update({client:newClient});assert.equal(oldSignal.aborted,true);assert.doesNotMatch(f.text,/old-secret/);
  await f.action(()=>old.resolve(page({records:[record({executionId:'old-secret'})]})));await f.flush();assert.equal(f.dom.window.document.querySelector('section').getAttribute('aria-busy'),'true');
  await f.action(()=>next.resolve(page({records:[record({executionId:'new-execution'})]})));await f.flush();assert.match(f.text,/new-execution/);assert.doesNotMatch(f.text,/old-secret/);
 },{client:{readPage:async(_options,signal)=>{oldSignal=signal;return old.promise;}}});
});

test('a refresh hides the previous page, aborts its read and rejects late settlement after unmount',async()=>{
 const pending=deferred();let calls=0,signal;
 await fixture(async f=>{
  assert.match(f.text,new RegExp(id));await f.action(()=>f.button('刷新记录').click());assert.doesNotMatch(f.text,new RegExp(id));
  await f.unmount();assert.equal(signal.aborted,true);await f.action(()=>pending.reject(Error('PRIVATE_LATE')));await f.flush();
 },{client:{readPage:async(_options,readSignal)=>{if(++calls===1)return page();signal=readSignal;return pending.promise;}}});
});

test('query, snippets, candidates, headers and raw traces never enter record rendering',()=>fixture(async f=>{
 assert.doesNotMatch(f.text,/PRIVATE|trace-link/);assert.deepEqual(f.io,[]);
},{client:{readPage:async()=>page({query:'PRIVATE_QUERY',records:[record({snippet:'PRIVATE_SNIPPET',headers:{token:'PRIVATE_TOKEN'},stages:[{name:'dense',state:'completed',elapsedMs:null,inputCount:0,outputCount:null,candidates:[{id:'PRIVATE_CANDIDATE'}]}]})],traceUrl:'trace-link'})}}));
