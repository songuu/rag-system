import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import path from 'node:path';
import test from 'node:test';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import ts from 'typescript';

const dependency=createRequire(import.meta.url),filename=path.resolve('src/components/documents/DocumentLifecyclePanel.tsx');
const target={documentId:'doc-a',name:'资料 A'};
const uuid='00000000-0000-4000-8000-000000000001';
const operation=(extra={})=>({version:1,requestId:uuid,documentId:target.documentId,name:target.name,action:'revoke',expectedRevision:'2',createdAt:'2026-11-30T00:00:00.000Z',...extra});
const state=(extra={})=>({documentId:target.documentId,headRevision:'2',revoked:false,enabled:true,lifecycle:'active',reenableRequestId:null,reenableState:null,...extra});
const receipt=(extra={})=>({requestId:uuid,documentId:target.documentId,action:'revoke',expectedRevision:'2',revision:'3',state:'revoked',enabled:false,cleanupState:'blocked',physicalDeletionAuthorized:false,...extra});
const view=(status='unknown',extra={})=>({operation:operation(),status,receipt:status==='unknown'?null:receipt(),errorCode:null,...extra});
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
async function fixture(run,options={}){
 const dom=new JSDOM('<div id="root"></div>',{url:'https://app.test/documents'}),saved=new Map();
 const rows=options.rows??[],writes=[],reads=[],reconciles=[],proofReads=[],blocks=[],resolved=[],closed=[],intervals=[];
 let root,props,seq=0;
 const client=options.client??{
  operations:()=>rows,
  readState:async(document,signal)=>{reads.push({document,signal});return {document,state:state(),sequence:++seq};},
  mutate:async(snapshot,action,signal)=>{writes.push({snapshot,action,signal});const result=view('resolved');rows.push(result);return result;},
  reconcile:async(op,signal)=>{reconciles.push({op,signal});return rows.find(row=>row.operation.requestId===op.requestId);},
  readProof:async(document,id,signal)=>{proofReads.push({document,id,signal});return null;},
 };
 for(const[key,value]of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true})){
  saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
 }
 if(options.fakeIntervals){dom.window.setInterval=callback=>{intervals.push({callback,cleared:false});return intervals.length;};dom.window.clearInterval=id=>{if(intervals[id-1])intervals[id-1].cleared=true;};}
 try{
  const compiled={exports:{}};const code=ts.transpileModule(readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
  runInNewContext(code,{module:compiled,exports:compiled.exports,console,AbortController,AbortSignal,window:dom.window,require(name){if(name.endsWith('.css'))return {__esModule:true,default:new Proxy({},{get:(_t,k)=>String(k)})};return dependency(name);}},{filename});
  const Panel=compiled.exports.default,{createRoot}=await import('react-dom/client');root=createRoot(dom.window.document.getElementById('root'));
  const render=()=>root.render(options.strict?React.createElement(React.StrictMode,null,React.createElement(Panel,props)):React.createElement(Panel,props));props={target,client,onClose:()=>closed.push(true),onResolved:()=>resolved.push(true),onNavigationBlocked:value=>blocks.push(value),...options.props};
  await act(async()=>render());
  const action=async fn=>act(fn),flush=async()=>act(async()=>new Promise(done=>setImmediate(done)));
  const button=label=>[...dom.window.document.querySelectorAll('button')].find(el=>el.textContent===label||el.getAttribute('aria-label')===label);
  await run({dom,client,rows,writes,reads,reconciles,proofReads,blocks,resolved,closed,intervals,button,action,flush,
   update:async next=>act(async()=>{props={...props,...next};render();}),
   unmount:async()=>act(async()=>{root.unmount();root=null;}),
   get text(){return dom.window.document.body.textContent;}});
 }finally{if(root)await act(async()=>root.unmount());dom.window.close();for(const[key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}}
}

test('current state is read before revoke and a separate confirmation is required',()=>fixture(async f=>{
 assert.match(f.text,/当前已启用/);assert.equal(f.reads.length,1);
 await f.action(()=>f.button('撤回文档').click());assert.equal(f.writes.length,0);assert.equal(f.blocks.at(-1),true);
 await f.action(()=>f.button('取消撤回').click());assert.equal(f.blocks.at(-1),false);
 await f.action(()=>f.button('撤回文档').click());await f.action(()=>f.button('确认撤回').click());await f.flush();
 assert.equal(f.writes.length,1);assert.equal(f.writes[0].action,'revoke');assert.equal(f.resolved.length,1);assert.match(f.text,/撤回操作已确认/);
}));

test('double confirmation invokes one mutation and retains unknown navigation protection',async()=>{
 const pending=deferred(),rows=[];let writes=0;const client={operations:()=>rows,readState:async document=>({document,state:state(),sequence:1}),mutate:()=>{writes++;rows.push(view());return pending.promise;}};
 await fixture(async f=>{await f.action(()=>f.button('撤回文档').click());await f.action(()=>{f.button('确认撤回').click();f.button('确认撤回')?.click();});assert.equal(writes,1);assert.equal(f.blocks.at(-1),true);
  await f.action(async()=>{pending.resolve(rows[0]);await new Promise(done=>setImmediate(done));});assert.match(f.text,/操作结果尚未确认/);assert.equal(f.blocks.at(-1),true);assert.equal(f.button('撤回文档').disabled,true);
 },{client});
});

test('unknown operations survive closed details and are never automatically resubmitted',()=>fixture(async f=>{
 assert.match(f.text,/操作结果尚未确认/);assert.match(f.text,new RegExp(uuid));assert.equal(f.blocks.at(-1),true);
 assert.equal(f.reads.length,0);assert.equal(f.reconciles.length,0);assert.equal(f.writes.length,0);
 await f.action(()=>f.button('核对原操作').click());await f.flush();assert.equal(f.reconciles.length,1);assert.equal(f.blocks.at(-1),true);
},{rows:[view()],props:{target:null},fakeIntervals:true}));

test('a queued enable receipt stays accepted and can leave while mutations for that document remain locked',async()=>{
 const pending=view('pending',{operation:operation({action:'enable'}),receipt:receipt({action:'enable',state:'queued'})});
 await fixture(async f=>{assert.match(f.text,/重新启用已受理/);assert.doesNotMatch(f.text,/重新启用操作已确认/);assert.equal(f.blocks.at(-1),false);assert.equal(f.button('撤回文档').disabled,true);},{rows:[pending],fakeIntervals:true});
});

test('pending polling is a single bounded loop and unknown operations are not polled',async()=>{
 const rows=[view('pending',{operation:operation({action:'enable'}),receipt:receipt({action:'enable',state:'queued'})}),view('unknown',{operation:operation({requestId:'00000000-0000-4000-8000-000000000002'})})];
 await fixture(async f=>{
  assert.equal(f.intervals.length,1);for(let n=0;n<43;n++){await f.action(async()=>{await f.intervals[0].callback();});await f.flush();}
  assert.equal(f.reconciles.length,40);assert.ok(f.reconciles.every(row=>row.op.requestId===uuid));assert.equal(f.intervals[0].cleared,true);
 },{rows,props:{target:null},fakeIntervals:true});
});

test('confirmed pending completion refreshes the directory once and does not drive current buttons from history',async()=>{
 const rows=[view('pending',{operation:operation({action:'enable'}),receipt:receipt({action:'enable',state:'queued'})})];let reads=0;
 const client={operations:()=>rows,readState:async document=>({document,state:state({enabled:false,revoked:true,headRevision:'5'}),sequence:++reads}),reconcile:async()=>{rows[0]=view('resolved',{operation:operation({action:'enable'}),receipt:receipt({action:'enable',state:'published',enabled:true})});return rows[0];}};
 await fixture(async f=>{await f.action(async()=>{await f.intervals[0].callback();});await f.flush();assert.equal(f.resolved.length,1);assert.match(f.text,/当前已撤回/);assert.equal(Boolean(f.button('重新启用')),true);
  await f.action(()=>f.button('核对原操作').click());await f.flush();assert.equal(f.resolved.length,1);
 },{client,rows,fakeIntervals:true});
});

test('a definite conflict is displayed as rejection and requires a fresh current state',async()=>{
 const rows=[];const client={operations:()=>rows,readState:async document=>({document,state:state(),sequence:1}),mutate:async()=>{const result=view('rejected',{receipt:null,errorCode:'PUBLICATION_LIFECYCLE_CONFLICT'});rows.push(result);return result;}};
 await fixture(async f=>{await f.action(()=>f.button('撤回文档').click());await f.action(()=>f.button('确认撤回').click());await f.flush();assert.match(f.text,/操作被拒绝/);assert.match(f.text,/PUBLICATION_LIFECYCLE_CONFLICT/);assert.doesNotMatch(f.text,/撤回操作已确认/);assert.equal(f.blocks.at(-1),false);},{client});
});

test('corrupt or unreadable operation storage fails closed even without a selected document',async()=>{
 const client={operations(){throw Error('private storage details');}};
 await fixture(async f=>{assert.equal(f.blocks.at(-1),true);assert.match(f.text,/无法读取本地生命周期记录/);assert.doesNotMatch(f.text,/private storage details/);},{client,props:{target:null}});
});

test('closing an unknown detail keeps the original operation protected',()=>fixture(async f=>{
 await f.action(()=>f.button('关闭详情').click());assert.equal(f.closed.length,1);await f.update({target:null});assert.equal(f.blocks.at(-1),true);assert.match(f.text,/核对原操作/);
},{rows:[view()]}));

test('unmount aborts a mutation and rejects a non-cooperative late callback',async()=>{
 let signal;const pending=deferred(),rows=[];const client={operations:()=>rows,readState:async document=>({document,state:state(),sequence:1}),mutate:(_snapshot,_action,value)=>{signal=value;rows.push(view());return pending.promise;}};
 await fixture(async f=>{await f.action(()=>f.button('撤回文档').click());await f.action(()=>f.button('确认撤回').click());await f.unmount();assert.equal(signal.aborted,true);await f.action(async()=>{pending.resolve(view('resolved'));await new Promise(done=>setImmediate(done));});assert.equal(f.resolved.length,0);},{client});
});

test('scope change clears previous state and late results cannot unlock the new unknown operation',async()=>{
 const pending=deferred();let signal;const old={operations:()=>[],readState:(_document,value)=>{signal=value;return pending.promise;}};
 const next={operations:()=>[view()],readState:async document=>({document,state:state({enabled:false,revoked:true}),sequence:1})};
 await fixture(async f=>{await f.update({client:next});assert.equal(signal.aborted,true);assert.equal(f.blocks.at(-1),true);await f.action(async()=>{pending.resolve({document:target,state:state(),sequence:1});await new Promise(done=>setImmediate(done));});assert.match(f.text,/当前已撤回/);assert.equal(f.blocks.at(-1),true);},{client:old});
});

test('proof is read only and empty blockers never grant physical cleanup',async()=>{
 const client={operations:()=>[],readState:async document=>({document,state:state(),sequence:1}),readProof:async()=>({requestId:uuid,documentId:target.documentId,coverage:'index-resources',physicalDeletionAuthorized:false,blockers:[],resources:[{provider:'milvus',resourceId:'r1',resourceName:'safe_resource',state:'retained',blockers:['retained_root'],activeRoots:1,retainedRoots:2,pins:3,unknownWriters:4}]})};
 await fixture(async f=>{const input=f.dom.window.document.querySelector('input[aria-label="已有清理请求 ID"]');await f.action(()=>{const setter=Object.getOwnPropertyDescriptor(f.dom.window.HTMLInputElement.prototype,'value').set;setter.call(input,uuid);input.dispatchEvent(new f.dom.window.Event('input',{bubbles:true}));});await f.action(()=>f.button('查询清理证明').click());await f.flush();assert.match(f.text,/仅覆盖索引资源/);assert.match(f.text,/不授予物理删除权限/);assert.match(f.text,/retained_root/);assert.match(f.text,/未知写入者/);assert.doesNotMatch(f.text,/已物理清理|清理完成/);assert.equal(Boolean(f.button('删除文档')),false);},{client});
});

test('disabled mode exposes no mutation or proof requests',()=>fixture(async f=>{
 const revoke=f.button('撤回文档');if(revoke){assert.equal(revoke.disabled,true);await f.action(()=>revoke.click());}assert.equal(f.writes.length,0);assert.equal(f.proofReads.length,0);
},{props:{disabled:true}}));

test('enable sends one explicit action and a queued receipt never becomes published UI',async()=>{
 const rows=[],writes=[];const client={operations:()=>rows,readState:async document=>({document,state:state({enabled:false,revoked:true}),sequence:1}),mutate:async(_snapshot,action)=>{writes.push(action);const result=view('pending',{operation:operation({action:'enable'}),receipt:receipt({action:'enable',state:'queued'})});rows.push(result);return result;}};
 await fixture(async f=>{await f.action(()=>f.button('重新启用').click());await f.flush();assert.deepEqual(writes,['enable']);assert.match(f.text,/重新启用已受理/);assert.doesNotMatch(f.text,/重新启用操作已确认/);assert.equal(f.blocks.at(-1),false);assert.equal(f.button('重新启用').disabled,true);},{client,fakeIntervals:true});
});

test('permission failure during original receipt GET leaves unknown protected',async()=>{
 const rows=[view()],client={operations:()=>rows,readState:async document=>({document,state:state(),sequence:1}),reconcile:async()=>{throw Error('403 secret upstream');}};
 await fixture(async f=>{await f.action(()=>f.button('核对原操作').click());await f.flush();assert.equal(f.blocks.at(-1),true);assert.match(f.text,/操作结果尚未确认/);assert.match(f.text,/无法核对原操作/);assert.doesNotMatch(f.text,/403 secret upstream/);},{client,rows,props:{target:null}});
});

test('matching storage events discover another tab unknown operation without reading other scopes',()=>fixture(async f=>{
 f.rows.push(view());await f.action(()=>f.dom.window.dispatchEvent(new f.dom.window.StorageEvent('storage',{key:'other-scope'})));assert.equal(f.blocks.at(-1),false);
 await f.action(()=>f.dom.window.dispatchEvent(new f.dom.window.StorageEvent('storage',{key:'our-scope'})));assert.equal(f.blocks.at(-1),true);assert.match(f.text,/操作结果尚未确认/);
},{props:{storageEventMatches:key=>key==='our-scope'}}));

test('pending batches have twenty requests and overlapping ticks cannot start a second batch',async()=>{
 const rows=Array.from({length:21},(_,i)=>view('pending',{operation:operation({requestId:'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'),action:'enable'}),receipt:receipt({action:'enable',state:'queued'})}));
 const pending=deferred(),calls=[];const client={operations:()=>rows,reconcile:async op=>{calls.push(op.requestId);if(calls.length===1)await pending.promise;return rows.find(item=>item.operation.requestId===op.requestId);}};
 await fixture(async f=>{let batch;await f.action(()=>{batch=f.intervals[0].callback();});await f.action(async()=>{await f.intervals[0].callback();});assert.equal(calls.length,1);
  await f.action(async()=>{pending.resolve();await batch;});assert.equal(calls.length,20);assert.equal(calls.includes(rows[20].operation.requestId),false);
 },{client,rows,props:{target:null},fakeIntervals:true});
});

test('switching document on the same client aborts the old state and hides its late result',async()=>{
 const pending=deferred();let oldSignal;const nextTarget={documentId:'doc-b',name:'资料 B'};
 const client={operations:()=>[],readState:async(document,signal)=>{if(document.documentId===target.documentId){oldSignal=signal;return pending.promise;}return {document,state:state({documentId:nextTarget.documentId,enabled:false,revoked:true}),sequence:2};}};
 await fixture(async f=>{await f.update({target:nextTarget});assert.equal(oldSignal.aborted,true);assert.match(f.text,/当前已撤回/);assert.match(f.text,/资料 B/);
  await f.action(async()=>{pending.resolve({document:target,state:state(),sequence:1});await new Promise(done=>setImmediate(done));});assert.match(f.text,/当前已撤回/);assert.doesNotMatch(f.text,/当前已启用/);
 },{client});
});

test('current state failures expose no action and no private error',async()=>{
 const client={operations:()=>[],readState:async()=>{throw Error('private state response');}};
 await fixture(async f=>{assert.match(f.text,/无法读取文档当前状态/);assert.doesNotMatch(f.text,/private state response/);assert.equal(Boolean(f.button('撤回文档')),false);assert.equal(Boolean(f.button('重新启用')),false);assert.equal(f.blocks.at(-1),false);},{client});
});

test('StrictMode initialization retains unknown protection and starts no unknown polling',()=>fixture(async f=>{
 assert.equal(f.blocks.at(-1),true);assert.match(f.text,/操作结果尚未确认/);assert.equal(f.intervals.length,0);assert.equal(f.reconciles.length,0);
},{rows:[view()],props:{target:null},strict:true,fakeIntervals:true}));

test('server rendering does not access browser storage or issue a status request',async()=>{
 let accesses=0;const client={operations(){accesses++;throw Error('SSR storage access');},readState(){accesses++;throw Error('SSR request');}};
 const compiled={exports:{}};const code=ts.transpileModule(readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
 runInNewContext(code,{module:compiled,exports:compiled.exports,console,AbortController,AbortSignal,require(name){if(name.endsWith('.css'))return {__esModule:true,default:new Proxy({},{get:(_t,k)=>String(k)})};return dependency(name);}},{filename});
 const {renderToString}=await import('react-dom/server');const markup=renderToString(React.createElement(compiled.exports.default,{target,client,onClose(){},onResolved(){},onNavigationBlocked(){}}));
 assert.equal(accesses,0);assert.match(markup,/文档生命周期/);assert.doesNotMatch(markup,/撤回文档/);
});
