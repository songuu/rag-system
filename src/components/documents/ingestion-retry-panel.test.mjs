import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import ts from 'typescript';

const dependency=createRequire(import.meta.url),filename=path.resolve('src/components/documents/IngestionTasksPanel.tsx');
const parent={requestId:'00000000-0000-4000-8000-000000000001',documentId:'upload:00000000-0000-4000-8000-000000000001',name:'原始资料.txt',createdAt:'2026-12-01T00:00:00.000Z',phase:'failed'};
const child={...parent,requestId:'00000000-0000-4000-8000-000000000002',documentId:'upload:00000000-0000-4000-8000-000000000002',createdAt:'2026-12-01T01:23:45.000Z',phase:'pending'};
const none=()=>({kind:'none',blocked:false,supported:true});
const snapshot=(record=parent,stage='failed',reason='AVAILABLE')=>({record,requestId:record.requestId,sequence:1,stage,ingestionState:stage,phase:record.phase,canCancel:false,errorCode:'INGESTION_FAILED',
  recovery:{success:true,parentRequestId:record.requestId,backendVerified:false,eligibility:{allowed:reason==='AVAILABLE',reason}}});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

async function fixture(run,options={}){
  const dom=new JSDOM('<div id="root"></div>',{url:'https://app.test/documents'}),saved=new Map();
  const state=new Map(),calls=[],blocks=[],recovered=[],refreshes=[],dismissed=[];
  const client={cancellation:()=>({kind:'none',blocked:false}),recovery:record=>state.get(record.requestId)??none(),
    recover:async(value,signal)=>{calls.push({value,signal});state.set(value.requestId,{kind:'accepted',blocked:false,supported:true,child});return {outcome:'accepted',child};},...options.client};
  let root,props;
  for(const[key,value]of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true})){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  }
  try{
    const compiled={exports:{}};
    const code=ts.transpileModule(readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
    runInNewContext(code,{module:compiled,exports:compiled.exports,console,AbortController,AbortSignal,window:dom.window,
      require(name){if(name.endsWith('.css'))return {__esModule:true,default:new Proxy({},{get:(_t,k)=>String(k)})};return dependency(name);}},{filename});
    const {createRoot}=await import('react-dom/client');root=createRoot(dom.window.document.getElementById('root'));
    const render=()=>root.render(React.createElement(compiled.exports.default,props));
    props={records:[parent],snapshots:{[parent.requestId]:snapshot()},client,checking:false,onSnapshot:()=>{},
      onNavigationBlocked:value=>blocks.push(value),onRefresh:value=>refreshes.push(value),onDismiss:value=>dismissed.push(value),
      onRecovered:(original,accepted)=>{recovered.push({original,accepted});props={...props,records:[parent,accepted]};render();},...options.props};
    await act(async()=>render());
    const button=label=>[...dom.window.document.querySelectorAll('button')].find(element=>element.textContent===label||element.getAttribute('aria-label')===label);
    await run({dom,client,state,calls,blocks,recovered,refreshes,dismissed,button,
      action:callback=>act(callback),update:next=>act(async()=>{props={...props,...next};render();}),
      get text(){return dom.window.document.body.textContent;}});
  }finally{if(root)await act(async()=>root.unmount());dom.window.close();for(const[key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}}
}

test('only an observed failed task with current AVAILABLE qualification and supported lock shows recovery',async()=>{
  await fixture(async f=>{assert.ok(f.button('重试（创建新任务）'));assert.match(f.text,/原失败记录/);assert.match(f.text,/INGESTION_FAILED/);});
  for(const stage of ['queued','running','prepared','cancelled','unknown'])await fixture(async f=>{assert.equal(f.button('重试（创建新任务）'),undefined);},{props:{snapshots:{[parent.requestId]:snapshot(parent,stage)}}});
  await fixture(async f=>{assert.equal(f.button('重试（创建新任务）'),undefined);assert.match(f.text,/原文件/);},{props:{snapshots:{[parent.requestId]:snapshot(parent,'failed','SOURCE_UNAVAILABLE')}}});
  await fixture(async f=>{assert.equal(f.button('重试（创建新任务）'),undefined);assert.match(f.text,/浏览器.*支持/);},{client:{recovery:()=>({...none(),supported:false})}});
});

test('one recovery action blocks navigation synchronously and reports the separate canonical child without rewriting the failed parent',async()=>{
  const pending=deferred();
  await fixture(async f=>{
    f.client.recover=async(value,signal)=>{f.calls.push({value,signal});f.state.set(parent.requestId,{kind:'unknown',blocked:true,supported:true});return pending.promise;};
    const action=f.button('重试（创建新任务）');
    await f.action(()=>{action.click();action.click();});
    assert.equal(f.calls.length,1);assert.equal(f.blocks.at(-1),true);assert.match(f.text,/正在.*恢复/);
    await f.action(()=>{f.state.set(parent.requestId,{kind:'accepted',blocked:false,supported:true,child});pending.resolve({outcome:'accepted',child});});
    assert.equal(f.recovered.length,1);assert.equal(f.recovered[0].original.requestId,parent.requestId);assert.equal(f.recovered[0].accepted.createdAt,child.createdAt);
    assert.match(f.text,/入库失败/);assert.match(f.text,/INGESTION_FAILED/);assert.ok(f.text.includes(child.requestId));assert.equal(f.blocks.at(-1),false);
    assert.equal(f.button('重试（创建新任务）'),undefined);
  });
});

test('unknown and corrupt journals keep the original read control, navigation fence and parent record',async()=>{
  for(const kind of ['unknown','corrupt'])await fixture(async f=>{
    assert.equal(f.blocks.at(-1),true);assert.equal(f.button('重试（创建新任务）'),undefined);
    assert.equal(f.button(`移除 ${parent.name} 的发布记录`),undefined);
    await f.action(()=>f.button(`核对 ${parent.name} 的任务状态`).click());
    assert.equal(f.refreshes.length,1);assert.equal(f.calls.length,0);assert.match(f.text,/恢复.*(未确认|待核对)|存储/);
  },{client:{recovery:()=>({kind,blocked:true,supported:true,retryRequestId:child.requestId})}});
});

test('accepted child remains visible and parent cannot be dismissed before its child joins the existing list',()=>fixture(async f=>{
  assert.ok(f.text.includes(child.requestId));assert.equal(f.button('重试（创建新任务）'),undefined);assert.equal(f.button(`移除 ${parent.name} 的发布记录`),undefined);
  await f.update({records:[parent,child]});assert.ok(f.button(`移除 ${parent.name} 的发布记录`));
},{client:{recovery:()=>({kind:'accepted',blocked:false,supported:true,child})}}));

test('a cached acceptance is labeled last-known and fixed instances remain read-only',async()=>{
  await fixture(async f=>{assert.match(f.text,/上次记录的恢复关联/);assert.equal(f.button('重试（创建新任务）'),undefined);},
    {client:{recovery:()=>({kind:'accepted',blocked:false,supported:true,child})}});
  await fixture(async f=>{assert.match(f.text,/账号身份.*仅可查询/);assert.equal(f.button('重试（创建新任务）'),undefined);},
    {client:{recovery:()=>({kind:'none',blocked:false,supported:false,reason:'IDENTITY_REQUIRED'})}});
});

test('client replacement aborts a pending recovery and ignores its late child and errors',async()=>{
  const pending=deferred();
  await fixture(async f=>{
    f.client.recover=async(value,signal)=>{f.calls.push({value,signal});return pending.promise;};
    await f.action(()=>f.button('重试（创建新任务）').click());
    const nextClient={...f.client,recovery:()=>none()};await f.update({client:nextClient});
    assert.equal(f.calls[0].signal.aborted,true);
    await f.action(()=>pending.resolve({outcome:'accepted',child}));
    assert.equal(f.recovered.length,0);assert.equal(f.blocks.at(-1),false);assert.ok(f.button('重试（创建新任务）'));
  });
});
