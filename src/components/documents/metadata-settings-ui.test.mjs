import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createRequire,registerHooks} from 'node:module';
import {runInNewContext} from 'node:vm';
import React from 'react';
import {JSDOM} from 'jsdom';
import ts from 'typescript';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const client=await import('./metadata-settings-client.ts');
const {parseMetadataSchema}=await import('../../lib/documents/metadata-form-contract.ts');
const require=createRequire(import.meta.url),hash='sha256:'+'a'.repeat(64);
const fields=[{name:'approved',type:'boolean',required:false}];
const config=filter=>({schemaVersion:1,metadata:{fields,filter},answer:{model:'preserved'}});
const revision=(n,configuration=config([]))=>({revision:n,configuration,configDigest:hash,indexFingerprint:hash});
const initial=()=>({version:'1',active:revision('1'),draft:null,indexChange:'unchanged'});
const source=readFileSync(new URL('./KnowledgeMetadataSettings.tsx',import.meta.url),'utf8');
const compiled=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText+'\nexports.testEditor=MetadataSettingsEditor;';
function fixture(state=initial(),{legacy=false,forbidden=false}={}){
  let cursor=0,versionState=state,mode='lost',reads=0,locked=false;const slots=[],effects=[],writes=[],resolved=[],locks=[];
  const equal=(a,b)=>a&&b&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
  const memo=(factory,deps)=>{const i=cursor++;if(!(i in slots)||!equal(slots[i].deps,deps))slots[i]={deps,value:factory()};return slots[i].value;};
  const hooks={...React,useId:()=>':settings:',useState(initial){const i=cursor++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
    useRef(initial){const i=cursor++;return slots[i]??={current:initial};},useMemo:memo,useCallback:(callback,deps)=>memo(()=>callback,deps),
    useEffect(effect,deps){const i=cursor++;if(!(i in slots)||!equal(slots[i],deps)){slots[i]=deps;effects.push(effect);}},
    useLayoutEffect(effect,deps){const i=cursor++;if(!(i in slots)||!equal(slots[i],deps)){slots[i]=deps;effects.push(effect);}}};
  const fetcher=async(_url,options={})=>{
    if(!options.method){reads++;return forbidden?new Response(null,{status:403}):Response.json(versionState);}
    writes.push({method:options.method,body:JSON.parse(options.body)});
    if(mode==='conflict')return Response.json({error:{code:'KNOWLEDGE_CONFIG_CONFLICT'}},{status:409});
    throw new Error('transport lost');
  };
  const testModule={exports:{}};
  runInNewContext(compiled,{module:testModule,exports:testModule.exports,AbortController,BigInt,Error,
    require(name){
      if(name==='react')return hooks;if(name==='react/jsx-runtime')return require(name);
      if(name==='./metadata-settings-client')return {...client,loadMetadataSettings:(schema,_fetch,signal)=>client.loadMetadataSettings(schema,fetcher,signal)};
      if(name==='@/lib/security/auth-client')return {ragAuthFetch:fetcher};
      if(name==='@/lib/documents/metadata-filter-contract')return {BUILTIN_METADATA_TYPES:{filename:'string',page_number:'number'}};
      if(name.endsWith('.module.css'))return {__esModule:true,default:new Proxy({},{get:(_t,key)=>String(key)})};
      throw new Error('Unexpected import '+name);
    }},{filename:'KnowledgeMetadataSettings.tsx'});
  const schema=parseMetadataSchema({success:true,enabled:true,scope:{tenantId:'t',corpusId:'c'},knowledgeConfig:{source:legacy?'legacy':'active',revision:legacy?null:'1',configDigest:hash,indexFingerprint:hash},fields,defaultFilterCount:0});
  const props={schema,onWritesLocked:operation=>{locked=true;locks.push(operation);},onResolved:(message,refresh)=>{locked=false;resolved.push({message,refresh});}};
  const render=()=>{cursor=0;return testModule.exports.testEditor(props);};
  const flush=async()=>{for(const effect of effects.splice(0))effect();await new Promise(resolve=>setImmediate(resolve));return render();};
  return {render,flush,writes,resolved,locks,get reads(){return reads;},get locked(){return locked;},set state(value){versionState=value;},set mode(value){mode=value;},async mount(){render();return flush();}};
}
function elements(node,predicate,result=[]){if(Array.isArray(node)){for(const child of node)elements(child,predicate,result);return result;}if(!React.isValidElement(node))return result;if(predicate(node))result.push(node);elements(node.props.children,predicate,result);return result;}
function text(node){return Array.isArray(node)?node.map(text).join(''):React.isValidElement(node)?text(node.props.children):typeof node==='string'?node:'';}
const button=(tree,label)=>elements(tree,node=>node.type==='button'&&text(node)===label)[0];
const edit=tree=>elements(tree,node=>node.type==='input'&&node.props['aria-label']==='字段名称 1')[0].props.onChange({target:{value:'approved_next'}});
const save=tree=>elements(tree,node=>node.type==='form')[0].props.onSubmit({preventDefault(){}});
test('legacy with no active revision stays stable instead of forcing repeated schema reloads',async()=>{
  const page=fixture({version:'0',active:null,draft:null,indexChange:'unverified'},{legacy:true});
  let tree=await page.mount();for(let i=0;i<3;i++)tree=await page.flush();
  assert.equal(page.reads,1);assert.equal(page.resolved.length,0);assert.match(text(tree),/暂无可编辑配置/);
});
test('unknown save locks outer schema controls until a later head is observed, preserving edits on same-head reads',async()=>{
  const page=fixture();let tree=await page.mount();edit(tree);tree=page.render();save(tree);tree=await page.flush();
  assert.equal(page.locked,true);assert.deepEqual(page.locks,['save']);assert.equal(page.writes.length,1);assert.equal(button(tree,'保存元数据草稿').props.disabled,true);
  button(tree,'读取最新状态').props.onClick();tree=await page.flush();assert.equal(page.locked,true);assert.equal(page.resolved.length,0);
  assert.match(text(tree),/当前版本尚未前进/);assert.equal(page.writes.length,1);
  const configuration=page.writes[0].body.configuration;page.state={version:'2',active:revision('1'),draft:revision('2',configuration),indexChange:'rebuild-required'};
  button(tree,'读取最新状态').props.onClick();tree=await page.flush();assert.equal(page.locked,false);assert.equal(page.resolved[0].refresh,false);assert.equal(page.writes.length,1);
});
test('unknown activation stays locked on same head and releases only after an observed subsequent state',async()=>{
  const changed=config([{field:'approved',operator:'eq',value:false}]);
  const page=fixture({version:'2',active:revision('1'),draft:revision('2',changed),indexChange:'unchanged'});let tree=await page.mount();
  button(tree,'激活已保存草稿').props.onClick();tree=await page.flush();assert.equal(page.locked,true);assert.deepEqual(page.locks,['activate']);
  button(tree,'读取最新状态').props.onClick();tree=await page.flush();assert.equal(page.locked,true);assert.equal(page.resolved.length,0);
  page.state={version:'3',active:revision('2',changed),draft:revision('2',changed),indexChange:'unchanged'};
  button(tree,'读取最新状态').props.onClick();await page.flush();assert.equal(page.locked,false);assert.equal(page.resolved[0].refresh,true);assert.equal(page.writes.length,1);
});
test('definite CAS conflict preserves local input and requires an explicit read rather than an automatic resend',async()=>{
  const page=fixture();let tree=await page.mount();edit(tree);tree=page.render();page.mode='conflict';save(tree);tree=await page.flush();
  assert.equal(page.locked,false);assert.equal(button(tree,'保存元数据草稿').props.disabled,true);assert.match(text(tree),/配置已被其他操作更新/);assert.equal(page.writes.length,1);
  assert.equal(elements(tree,n=>n.type==='input'&&n.props['aria-label']==='字段名称 1')[0].props.value,'approved_next');
});
test('query-only users have no mutation form',async()=>{
  const page=fixture(initial(),{forbidden:true});const tree=await page.mount();assert.equal(elements(tree,n=>n.type==='form').length,0);assert.match(text(tree),/仅知识库管理员/);assert.equal(page.writes.length,0);
});

test('real metadata editor injects transport and keeps dirty or unknown state in its navigation guard',async()=>{
  const dom=new JSDOM('<div id="root"></div>',{url:'http://metadata.local'}),saved=new Map(),navigation=[],requests=[];
  for(const [key,value]of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true,fetch:async()=>assert.fail('metadata request bypassed its injected transport')})){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  }
  let state=initial(),lost=false;
  const fetcher=async(url,options={})=>{
    requests.push({url,method:options.method??'GET',body:options.body?JSON.parse(options.body):null});
    if(!options.method||options.method==='GET')return Response.json(state);
    if(lost)throw new TypeError('metadata acknowledgement lost');
    const configuration=JSON.parse(options.body).configuration;
    state={...state,version:String(BigInt(state.version)+1n),draft:revision(String(BigInt(state.version)+1n),configuration)};
    return Response.json(state);
  };
  const actual={exports:{}};
  runInNewContext(compiled,{module:actual,exports:actual.exports,AbortController,BigInt,Error,require(name){
    if(name==='react'||name==='react/jsx-runtime')return require(name);
    if(name==='./metadata-settings-client')return client;
    if(name==='@/lib/security/auth-client')return {ragAuthFetch:async()=>assert.fail('metadata request used the default transport')};
    if(name==='@/lib/documents/metadata-filter-contract')return {BUILTIN_METADATA_TYPES:{filename:'string',page_number:'number'}};
    if(name.endsWith('.module.css'))return {__esModule:true,default:new Proxy({},{get:(_t,key)=>String(key)})};
    throw new Error('Unexpected import '+name);
  }});
  const {createRoot}=await import('react-dom/client'),root=createRoot(dom.window.document.getElementById('root')),container=dom.window.document.getElementById('root');
  const props={schema:parseMetadataSchema({success:true,enabled:true,scope:{tenantId:'t',corpusId:'c'},knowledgeConfig:{source:'active',revision:'1',configDigest:hash,indexFingerprint:hash},fields,defaultFilterCount:0}),fetcher,
    onWritesLocked(){},onResolved(){},onNavigationBlocked:blocked=>navigation.push(blocked)};
  const click=async label=>{const element=[...container.querySelectorAll('button')].find(node=>node.textContent===label);assert.ok(element,label);await React.act(async()=>element.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true})));};
  const edit=async name=>{const input=container.querySelector('input[aria-label="字段名称 1"]');assert.ok(input,'metadata name input');await React.act(async()=>{
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value').set.call(input,name);input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  });};
  try{
    await React.act(async()=>root.render(React.createElement(actual.exports.default,props)));
    await React.act(async()=>{const details=container.querySelector('details');details.open=true;details.dispatchEvent(new dom.window.Event('toggle'));});
    assert.equal(requests.length,1,'metadata reads use the injected transport');
    await edit('scoped_approved');assert.equal(navigation.at(-1),true);
    await click('读取最新状态');assert.equal(navigation.at(-1),false);
    await edit('unknown_approved');lost=true;await click('保存元数据草稿');assert.equal(navigation.at(-1),true);
    await click('读取最新状态');assert.equal(navigation.at(-1),true,'same-head readback cannot release the unknown mutation');
    state={...state,version:'2',draft:revision('2',requests.find(row=>row.method==='PUT').body.configuration)};
    await click('读取最新状态');assert.equal(navigation.at(-1),false);
    assert.equal(requests.filter(row=>row.method==='PUT').length,1);
  }finally{
    await React.act(async()=>root.unmount());dom.window.close();for(const [key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}
  }
});
