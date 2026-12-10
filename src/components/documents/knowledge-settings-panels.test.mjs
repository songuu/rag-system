import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
const require=createRequire(import.meta.url);
const code=ts.transpileModule(readFileSync(new URL('./KnowledgeSettingsPanels.tsx',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
async function fixture(run){
  const dom=new JSDOM('<div id="root"></div>'),saved=new Map(),children={},locks=[],resolved=[],navigation=[];
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true})){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  }
  const compiledFixture={exports:{}};
  runInNewContext(code,{module:compiledFixture,exports:compiledFixture.exports,Error,JSON,require(name){
    if(name==='react'||name==='react/jsx-runtime')return require(name);
    const kind=name==='./KnowledgeBaseSettings'?'configuration':name==='./KnowledgeMetadataSettings'?'metadata':null;
    if(!kind)throw Error('Unexpected import '+name);
    return {__esModule:true,default:props=>{children[kind]=props;return React.createElement('div',{'data-panel':kind});}};
  }});
  const {createRoot}=await import('react-dom/client');const root=createRoot(dom.window.document.getElementById('root'));
  const schema={enabled:true,key:'first',scope:{tenantId:'tenant',corpusId:'corpus'}};
  const props={schema,onWritesLocked:operation=>locks.push(operation),onResolved:(...args)=>resolved.push(args),onNavigationBlocked:blocked=>navigation.push(blocked)};
  const render=async changes=>{Object.assign(props,changes);await act(async()=>root.render(React.createElement(compiledFixture.exports.default,props)));};
  try{await render({});await run({children,locks,resolved,navigation,schema,render,action:async fn=>act(async()=>fn())});}
  finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}}
}
test('one settings owner locks the other panel and preserves its own reconciliation controls',async()=>fixture(async f=>{
  const stable=f.children.configuration.onResolved;
  await f.action(()=>f.children.configuration.onWritesLocked('save'));
  assert.equal(f.children.metadata.disabled,true);assert.equal(Boolean(f.children.configuration.disabled),false);
  assert.equal(f.children.configuration.onResolved,stable);
  assert.throws(()=>f.children.metadata.onWritesLocked('activate'));
  await f.action(()=>f.children.metadata.onResolved('wrong owner',true));assert.equal(f.resolved.length,0);
  await f.action(()=>f.children.configuration.onResolved('saved',false));
  assert.equal(Boolean(f.children.metadata.disabled),false);assert.equal(f.children.metadata.refreshKey,1);
  assert.equal(f.children.configuration.refreshKey,0);assert.deepEqual(f.locks,['save']);
}));
test('an active-schema refresh cannot remount an editor holding an unknown write',async()=>fixture(async f=>{
  await f.action(()=>f.children.configuration.onWritesLocked('activate'));
  await f.render({schema:{...f.schema,key:'new-active'}});
  assert.equal(f.children.configuration.schema.key,'first');
  await f.action(()=>f.children.configuration.onResolved('observed',true));
  assert.equal(f.children.configuration.schema.key,'new-active');
}));
test('old scope callbacks cannot release the new knowledge base writer',async()=>fixture(async f=>{
  const old=f.children.configuration.onResolved;
  await f.action(()=>f.children.configuration.onWritesLocked('save'));
  await f.render({schema:{...f.schema,key:'other',scope:{tenantId:'tenant',corpusId:'other'}}});
  await f.action(()=>f.children.metadata.onWritesLocked('save'));
  const count=f.resolved.length;await f.action(()=>old('stale result',true));
  assert.equal(f.resolved.length,count);assert.equal(f.children.configuration.disabled,true);
}));
test('a temporary null schema cannot discard the owner completion or keep the peer locked',async()=>fixture(async f=>{
  const finish=f.children.configuration.onResolved;
  await f.action(()=>f.children.configuration.onWritesLocked('save'));
  await f.render({schema:null});
  assert.equal(f.children.configuration.schema.key,'first');
  assert.equal(f.children.configuration.onResolved,finish);
  await f.action(()=>f.children.configuration.onResolved('saved during reload',false));
  await f.render({schema:f.schema});
  assert.equal(Boolean(f.children.metadata.disabled),false);
  assert.equal(f.resolved.at(-1)[0],'saved during reload');
}));

test('both editors receive the same injected scope transport and aggregate dirty guards by owner',async()=>fixture(async f=>{
  const fetcher=async()=>assert.fail('transport should only be forwarded');
  await f.render({fetcher});
  assert.equal(f.children.configuration.fetcher,fetcher);assert.equal(f.children.metadata.fetcher,fetcher);
  await f.action(()=>f.children.configuration.onNavigationBlocked(true));
  await f.action(()=>f.children.metadata.onNavigationBlocked(true));
  await f.action(()=>f.children.configuration.onNavigationBlocked(false));
  assert.equal(f.navigation.at(-1),true,'one clean editor must not clear its dirty peer');
  await f.action(()=>f.children.metadata.onNavigationBlocked(false));assert.equal(f.navigation.at(-1),false);
}));

test('begin blocks navigation synchronously and an unknown owner stays blocked through null schema and readback',async()=>fixture(async f=>{
  await f.action(()=>{
    f.children.configuration.onWritesLocked('initialize');
    assert.equal(f.navigation.at(-1),true,'selection must be fenced before returning from begin');
  });
  await f.render({schema:null});
  await f.action(()=>f.children.configuration.onNavigationBlocked(true));
  await f.action(()=>f.children.metadata.onNavigationBlocked(false));assert.equal(f.navigation.at(-1),true);
  await f.action(()=>f.children.configuration.onResolved('later head observed',false));
  assert.equal(f.navigation.at(-1),true,'unknown guard remains until the owner confirms clean state');
  await f.render({schema:f.schema});
  await f.action(()=>f.children.configuration.onNavigationBlocked(false));assert.equal(f.navigation.at(-1),false);
}));

test('an old scope guard callback cannot clear or add blockers for the new scope',async()=>fixture(async f=>{
  const old=f.children.configuration.onNavigationBlocked;
  await f.action(()=>old(true));
  await f.render({schema:{...f.schema,key:'second',scope:{tenantId:'tenant',corpusId:'second'}}});
  assert.equal(f.navigation.at(-1),false);
  await f.action(()=>f.children.metadata.onNavigationBlocked(true));
  await f.action(()=>old(false));assert.equal(f.navigation.at(-1),true);
  await f.action(()=>f.children.metadata.onNavigationBlocked(false));
  await f.action(()=>old(true));assert.equal(f.navigation.at(-1),false);
}));
