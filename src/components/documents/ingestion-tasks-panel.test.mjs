import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import path from 'node:path';
import test from 'node:test';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import ts from 'typescript';

const dependency=createRequire(import.meta.url);
const filename=path.resolve('src/components/documents/IngestionTasksPanel.tsx');
const record=(index=1,phase='pending')=>({requestId:`00000000-0000-4000-8000-${String(index).padStart(12,'0')}`,documentId:`upload:00000000-0000-4000-8000-${String(index).padStart(12,'0')}`,name:`task-${index}.txt`,createdAt:'2026-11-30T00:00:00.000Z',phase});
const snapshot=(item,stage,sequence=1)=>({record:item,requestId:item.requestId,sequence,stage,ingestionState:['queued','running','prepared','failed','cancelled'].includes(stage)?stage:null,phase:['published','superseded','revoked'].includes(stage)?stage:['failed','cancelled'].includes(stage)?'failed':stage==='unknown'?'unknown':'pending',canCancel:['queued','running'].includes(stage),errorCode:stage==='failed'?'INGESTION_FAILED':null});
const none=()=>({kind:'none',blocked:false});
const unknown=()=>({kind:'unknown',blocked:true});
async function fixture(run,options={}){
  const dom=new JSDOM('<div id="root"></div>',{url:'https://app.test/documents'}),saved=new Map();
  const journal=new Map(),calls=[],observed=[],blocks=[],refreshes=[],dismissed=[];
  let root,props;
  const item=options.record??record();
  const client=options.client??{read:async()=>{throw Error('Panel must not read automatically');},cancellation:value=>journal.get(value.requestId)??none(),cancel:async value=>{calls.push(value);journal.set(value.requestId,{kind:'cancelled',blocked:false});return {outcome:'cancelled',snapshot:snapshot(value.record,'cancelled',value.sequence+1)};}};
  for(const [key,value]of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true})){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  }
  try{
    const compiled={exports:{}};
    const code=ts.transpileModule(readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
    runInNewContext(code,{module:compiled,exports:compiled.exports,console,AbortController,AbortSignal,window:dom.window,
      require(name){if(name.endsWith('.css'))return {__esModule:true,default:new Proxy({},{get:(_t,k)=>String(k)})};return dependency(name);}},{filename});
    const Panel=compiled.exports.default;
    const {createRoot}=await import('react-dom/client');root=createRoot(dom.window.document.getElementById('root'));
    const render=()=>root.render(React.createElement(Panel,props));
    props={records:[item],snapshots:{[item.requestId]:snapshot(item,'queued')},client,checking:false,
      onRefresh:value=>refreshes.push(value),onDismiss:value=>dismissed.push(value),onNavigationBlocked:value=>blocks.push(value),
      onSnapshot:value=>{observed.push(value);props={...props,snapshots:{...props.snapshots,[value.requestId]:value}};render();},...options.props};
    await act(async()=>render());
    const action=async fn=>act(fn);
    const flush=async()=>act(async()=>new Promise(resolve=>setImmediate(resolve)));
    const button=label=>[...dom.window.document.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')===label||el.textContent===label);
    await run({dom,item,client,journal,calls,observed,blocks,refreshes,dismissed,button,action,flush,
      update:async next=>act(async()=>{props={...props,...next};render();}),
      unmount:async()=>act(async()=>{root.unmount();root=null;}),
      get text(){return dom.window.document.body.textContent;}});
  }finally{if(root)await act(async()=>root.unmount());dom.window.close();for(const[key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}}
}

test('task details distinguish observed ingestion stages and never invent percentages',async()=>{
  for(const [stage,label]of [['queued','排队中'],['running','处理中'],['prepared','已交接发布'],['failed','入库失败'],['cancelled','已取消'],['published','已发布'],['superseded','已被新版本替代'],['revoked','已撤回'],['unknown','状态待核对']]){
    const item=record();await fixture(async f=>{
      assert.match(f.text,new RegExp(label));assert.match(f.text,new RegExp(item.requestId));assert.match(f.text,new RegExp(item.documentId));assert.doesNotMatch(f.text,/\d+%/);
      assert.equal(Boolean(f.button(`取消 ${item.name} 的入库任务`)),['queued','running'].includes(stage));
    },{record:item,props:{snapshots:{[item.requestId]:snapshot(item,stage)}}});
  }
});
test('refresh controls use explicit callbacks and the panel starts no own reads',()=>fixture(async f=>{
  await f.action(()=>f.button('查询状态').click());await f.action(()=>f.button(`核对 ${f.item.name} 的任务状态`).click());
  assert.equal(f.refreshes.length,2);assert.equal(f.refreshes[0],undefined);assert.equal(f.refreshes[1].requestId,f.item.requestId);
}));

test('background checking disables cancellation until the latest observation is installed',()=>fixture(async f=>{
  await f.update({checking:true});const cancel=f.button(`取消 ${f.item.name} 的入库任务`);assert.equal(cancel.disabled,true);
  await f.action(()=>cancel.click());assert.equal(f.calls.length,0);
  await f.update({checking:false});assert.equal(f.button(`取消 ${f.item.name} 的入库任务`).disabled,false);
}));
test('double click sends one cancellation and only observed cancelled becomes cancelled',async()=>{
  let finish,signal;const journal=new Map(),calls=[];const item=record();
  const client={read:async()=>{},cancellation:value=>journal.get(value.requestId)??none(),cancel:(value,callerSignal)=>{calls.push(value);signal=callerSignal;journal.set(value.requestId,unknown());return new Promise(resolve=>{finish=resolve;});}};
  await fixture(async f=>{
    const cancel=f.button(`取消 ${item.name} 的入库任务`);
    await f.action(()=>{cancel.click();cancel.click();});assert.equal(calls.length,1);assert.equal(f.blocks.at(-1),true);assert.match(f.text,/正在取消/);assert.doesNotMatch(f.text,/已取消/);
    await f.action(async()=>{journal.set(item.requestId,{kind:'cancelled',blocked:false});finish({outcome:'cancelled',snapshot:snapshot(item,'cancelled',2)});await new Promise(resolve=>setImmediate(resolve));});
    assert.match(f.text,/已取消/);assert.equal(f.blocks.at(-1),false);assert.equal(signal.aborted,false);
  },{record:item,client});
});
test('HTTP 200 with a failed task is shown as failure rather than cancelled',async()=>{
  const item=record();const client={read:async()=>{},cancellation:()=>({kind:'not-cancelled',blocked:false}),cancel:async()=>({outcome:'not-cancelled',snapshot:snapshot(item,'failed',2)})};
  // The journal starts absent, then becomes a terminal non-cancelled result.
  let state=none();client.cancellation=()=>state;client.cancel=async()=>{state={kind:'not-cancelled',blocked:false};return {outcome:'not-cancelled',snapshot:snapshot(item,'failed',2)};};
  await fixture(async f=>{await f.action(()=>f.button(`取消 ${item.name} 的入库任务`).click());await f.flush();assert.match(f.text,/入库失败/);assert.match(f.text,/INGESTION_FAILED/);assert.doesNotMatch(f.text,/已取消/);assert.equal(f.blocks.at(-1),false);},{record:item,client});
});
test('handoff refusal exposes prepared state without offering another cancellation',async()=>{
  const item=record();let state=none();const client={read:async()=>{},cancellation:()=>state,cancel:async()=>{state={kind:'not-cancelled',blocked:false};return {outcome:'not-cancelled',snapshot:snapshot(item,'prepared',2)};}};
  await fixture(async f=>{await f.action(()=>f.button(`取消 ${item.name} 的入库任务`).click());await f.flush();assert.match(f.text,/已交接发布/);assert.match(f.text,/不能取消/);assert.doesNotMatch(f.text,/已取消/);assert.equal(Boolean(f.button(`取消 ${item.name} 的入库任务`)),false);},{record:item,client});
});
test('unknown cancellation keeps navigation and repeat cancel locked despite queued readback',async()=>{
  const item=record();let state=none(),calls=0;const client={read:async()=>{},cancellation:()=>state,cancel:async()=>{calls++;state=unknown();return {outcome:'unknown',snapshot:snapshot(item,'queued',2)};}};
  await fixture(async f=>{await f.action(()=>f.button(`取消 ${item.name} 的入库任务`).click());await f.flush();assert.match(f.text,/取消结果尚未确认/);assert.equal(f.blocks.at(-1),true);const cancel=f.button(`取消 ${item.name} 的入库任务`);assert.equal(cancel.disabled,true);await f.action(()=>cancel.click());assert.equal(calls,1);await f.action(()=>f.button(`核对 ${item.name} 的任务状态`).click());assert.equal(f.refreshes.length,1);},{record:item,client});
});
test('reload preserves unknown cancellation even behind a terminal publication phase',async()=>{
  const item=record(1,'failed');const client={read:async()=>{},cancellation:unknown,cancel:async()=>{throw Error('Must not resend');}};
  await fixture(async f=>{assert.equal(f.blocks.at(-1),true);assert.match(f.text,/取消结果尚未确认/);assert.equal(Boolean(f.button(`移除 ${item.name} 的发布记录`)),false);assert.equal(Boolean(f.button(`取消 ${item.name} 的入库任务`)),false);},{record:item,client,props:{snapshots:{[item.requestId]:snapshot(item,'failed')}}});
});
test('unmount aborts cancellation and ignores a non-cooperative late result',async()=>{
  const item=record();let finish,signal;const client={read:async()=>{},cancellation:none,cancel:(_value,value)=>{signal=value;return new Promise(resolve=>{finish=resolve;});}};
  await fixture(async f=>{await f.action(()=>f.button(`取消 ${item.name} 的入库任务`).click());await f.unmount();assert.equal(signal.aborted,true);await f.action(async()=>{finish({outcome:'cancelled',snapshot:snapshot(item,'cancelled',2)});await new Promise(resolve=>setImmediate(resolve));});assert.equal(f.observed.length,0);},{record:item,client});
});
test('changing the scope client aborts and fences the previous cancellation',async()=>{
  const item=record();let finish,signal;const client={read:async()=>{},cancellation:none,cancel:(_value,value)=>{signal=value;return new Promise(resolve=>{finish=resolve;});}};
  const next={read:async()=>{},cancellation:none,cancel:async()=>({outcome:'unknown'})};
  await fixture(async f=>{await f.action(()=>f.button(`取消 ${item.name} 的入库任务`).click());await f.update({client:next});assert.equal(signal.aborted,true);await f.action(async()=>{finish({outcome:'cancelled',snapshot:snapshot(item,'cancelled',2)});await new Promise(resolve=>setImmediate(resolve));});assert.equal(f.observed.length,0);assert.doesNotMatch(f.text,/已取消/);assert.equal(f.blocks.at(-1),false);},{record:item,client});
});
test('disabled panel does not invoke cancellation, readback, or dismiss callbacks',()=>fixture(async f=>{
  const cancel=f.button(`取消 ${f.item.name} 的入库任务`);assert.equal(cancel.disabled,true);await f.action(()=>cancel.click());await f.action(()=>f.button('查询状态').click());assert.equal(f.calls.length,0);assert.equal(f.refreshes.length,0);
},{props:{disabled:true}}));
test('storage failure is fail closed and never exposes underlying storage messages',async()=>{
  const item=record(1,'failed');const client={read:async()=>{},cancellation:()=>{throw Error('secret raw storage path');},cancel:async()=>{throw Error('must not cancel');}};
  await fixture(async f=>{assert.equal(f.blocks.at(-1),true);assert.match(f.text,/本地取消记录/);assert.doesNotMatch(f.text,/secret raw storage path/);assert.equal(Boolean(f.button(`移除 ${item.name} 的发布记录`)),false);},{record:item,client,props:{snapshots:{[item.requestId]:snapshot(item,'failed')}}});
});
test('terminal record dismissal remains explicit and excludes pending records',async()=>{
  const item=record(1,'published');await fixture(async f=>{await f.action(()=>f.button(`移除 ${item.name} 的发布记录`).click());assert.deepEqual(f.dismissed,[item.requestId]);},{record:item,props:{snapshots:{}}});
});

test('a local cancellation keeps navigation blocked even when its visible record list changes',async()=>{
  const item=record();let finish;const client={read:async()=>{},cancellation:none,cancel:()=>new Promise(resolve=>{finish=resolve;})};
  await fixture(async f=>{await f.action(()=>f.button(`取消 ${item.name} 的入库任务`).click());await f.update({records:[]});assert.equal(f.blocks.at(-1),true);await f.action(async()=>{finish({outcome:'unknown'});await new Promise(resolve=>setImmediate(resolve));});assert.equal(f.blocks.at(-1),false);},{record:item,client});
});
