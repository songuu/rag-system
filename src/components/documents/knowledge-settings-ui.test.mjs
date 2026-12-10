import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire,registerHooks} from 'node:module';
import vm from 'node:vm';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import React,{act} from 'react';
import ts from 'typescript';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(error){if(error.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw error;}}});
const client=await import('./knowledge-settings-client.ts');
const form=await import('./knowledge-settings-form.ts');
const {createDefaultKnowledgeBaseConfig}=await import('../../lib/knowledge/config-schema.ts');
const {parseMetadataSchema}=await import('../../lib/documents/metadata-form-contract.ts');
const require=createRequire(import.meta.url),hash='sha256:'+'a'.repeat(64);
function config(){const c=createDefaultKnowledgeBaseConfig();c.ingestion.parserRevision=hash;c.embedding={provider:'ollama',model:'rag-publication-'+'b'.repeat(64)+':latest',revision:hash,dimension:768,indexSchema:'milvus-publication/v1'};return c;}
const revision=(n,configuration=config(),source='manual')=>({revision:n,configuration,configDigest:hash,indexFingerprint:hash,source});
const empty=()=>({version:'0',active:null,draft:null,indexChange:'unverified'});
const active=()=>({version:'1',active:revision('1'),draft:null,indexChange:'unchanged'});
function schema(corpusId='corpus',activeRevision=null){return parseMetadataSchema({success:true,enabled:true,scope:{tenantId:'tenant',corpusId},knowledgeConfig:{source:activeRevision===null?'legacy':'active',revision:activeRevision,configDigest:hash,indexFingerprint:hash},fields:[],defaultFilterCount:0});}
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
function fixture(state=active()){
  const f={state,mode:'success',requests:[],locks:[],resolved:[],navigation:[],permission:true};
  f.fetch=async(input,options={})=>{
    const url=new URL(String(input),'http://console.local');
    if(url.pathname.endsWith('/auth/session'))return Response.json({enabled:true,authenticated:true,csrfToken:'c'.repeat(43)});
    const method=options.method??'GET',body=options.body?JSON.parse(options.body):undefined;
    f.requests.push({url:url.pathname,method,body,signal:options.signal});
    if(method==='GET'){
      if(f.readGate){const gate=f.readGate;f.readGate=null;f.readEntered?.resolve();return gate.promise;}
      return f.permission?Response.json(f.state):Response.json({error:{code:'FORBIDDEN'}},{status:403});
    }
    if(f.writeGate){f.writeEntered?.resolve();return f.writeGate.promise;}
    if(f.mode==='conflict')return Response.json({error:{code:'KNOWLEDGE_CONFIG_CONFLICT'}},{status:409});
    if(f.mode==='unprepared')return Response.json({error:{code:'KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED'}},{status:409});
    if(f.mode==='lost')throw new TypeError('fixture transport lost');
    const next=String(BigInt(f.state.version)+1n);
    if(url.pathname.endsWith('/activate'))f.state={...f.state,version:next,active:f.state.draft,indexChange:'unchanged'};
    else {
      let configuration=body.configuration??structuredClone(f.state.draft?.configuration??config());
      const imported=url.pathname.endsWith('/import-legacy');
      if(imported){configuration={...configuration,embedding:{...configuration.embedding,revision:null}};}
      else if(method==='POST'){configuration={...configuration,embedding:config().embedding};}
      f.state={...f.state,version:next,draft:revision(next,configuration,imported?'legacy-import':'manual')};
    }
    return Response.json(f.state);
  };
  return f;
}
function component(){
  const compiledModule={exports:{}};
  const code=ts.transpileModule(readFileSync(new URL('./KnowledgeBaseSettings.tsx',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
  vm.runInNewContext(code,{module:compiledModule,exports:compiledModule.exports,console,AbortController,Error,BigInt,DOMException,setTimeout,clearTimeout,
    require(name){
      if(name==='react'||name==='react/jsx-runtime')return require(name);
      if(name==='./knowledge-settings-client')return client;
      if(name==='./knowledge-settings-form')return form;
      if(name.endsWith('.module.css'))return {__esModule:true,default:new Proxy({},{get:(_target,key)=>String(key)})};
      throw new Error('Unexpected UI dependency '+name);
    }},{filename:'KnowledgeBaseSettings.tsx'});
  return compiledModule.exports.default;
}
async function renderTest(f,run){
  const dom=new JSDOM('<div id="root"></div>',{url:'http://console.local'}),saved=new Map();
  for(const [key,value]of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true,fetch:f.fetch})){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
  }
  const {createRoot}=await import('react-dom/client');const container=dom.window.document.getElementById('root'),root=createRoot(container),Component=component();
  let props={schema:schema('corpus',f.state.active?.revision??null),onWritesLocked:operation=>f.locks.push(operation),onResolved:(message,refresh)=>f.resolved.push({message,refresh}),onNavigationBlocked:blocked=>f.navigation.push(blocked)};
  const ui={container,dom,
    render:async next=>{props={...props,...next};await act(async()=>root.render(React.createElement(Component,props)));},
    settle:()=>act(async()=>new Promise(resolve=>setImmediate(resolve))),
    button:text=>[...container.querySelectorAll('button')].find(button=>button.textContent===text),
    click:element=>{assert.ok(element,'expected an interactive element');return act(async()=>element.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true})));},
    input:async(label,value)=>{const element=[...container.querySelectorAll('input')].find(element=>element.getAttribute('aria-label')===label);assert.ok(element,'input '+label);await act(async()=>{
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value').set.call(element,value);element.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
    });},
    open:()=>act(async()=>{const details=container.querySelector('details');assert.ok(details,'settings disclosure');details.open=true;details.dispatchEvent(new dom.window.Event('toggle'));}),
  };
  try{await ui.render();await run(ui);}finally{await act(async()=>root.unmount());dom.window.close();for(const [key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}}
}
const writes=f=>f.requests.filter(request=>request.method!=='GET');
const settingsTest=(name,run)=>test(name,{timeout:10_000},run);
settingsTest('injected transport handles all configuration actions and unsaved input blocks navigation until readback',async()=>{
  const f=fixture(empty());await renderTest(f,async ui=>{
    const injected=[];const fetcher=(...args)=>{injected.push(args);return f.fetch(...args);};
    await ui.render({fetcher});await ui.open();assert.ok(injected.length>0,'initial read must use the injected transport');
    await ui.click(ui.button('导入实例现有配置'));
    await ui.click(ui.button('初始化配置草稿'));await ui.input('回答模型','scope-bound-model');
    assert.equal(f.navigation.at(-1),true);
    await ui.click(ui.button('读取最新状态'));assert.equal(f.navigation.at(-1),false);
    await ui.input('上下文预算（Token）','512');await ui.click(ui.button('保存配置草稿'));
    assert.equal(f.navigation.at(-1),false);await ui.click(ui.button('激活已保存配置'));assert.equal(f.navigation.at(-1),false);
    assert.equal(injected.filter(([,options])=>options.method&&options.method!=='GET').length,4);
    assert.equal(injected.length,f.requests.length,'no configuration request may bypass the injected transport');
  });
});
settingsTest('unknown configuration mutations keep navigation blocked on the same head without resending',async()=>{
  const f=fixture();f.mode='lost';await renderTest(f,async ui=>{
    await ui.open();await ui.input('回答模型','unknown-model');await ui.click(ui.button('保存配置草稿'));
    assert.equal(f.navigation.at(-1),true);await ui.click(ui.button('读取最新状态'));assert.equal(f.navigation.at(-1),true);
    f.state={...f.state,version:'2',draft:revision('2',writes(f)[0].body.configuration)};
    await ui.click(ui.button('读取最新状态'));assert.equal(f.navigation.at(-1),false);assert.equal(writes(f).length,1);
  });
});
settingsTest('initialization, draft save and activation are three explicit real React actions',async()=>{
  const f=fixture(empty());await renderTest(f,async ui=>{
    assert.equal(f.requests.length,0);await ui.open();assert.match(ui.container.textContent,/尚无配置草稿/);
    await ui.click(ui.button('初始化配置草稿'));assert.equal(writes(f).length,1);assert.equal(writes(f)[0].url,'/rag-api/knowledge-bases/corpus/config');assert.deepEqual(writes(f)[0].body,{expectedVersion:'0'});
    assert.equal(f.state.active,null);assert.match(ui.container.textContent,/尚未生效/);
    await ui.input('上下文预算（Token）','512');await ui.click(ui.button('保存配置草稿'));
    assert.equal(f.state.version,'2');assert.equal(f.state.active,null);assert.equal(f.state.draft.configuration.answer.contextTokenBudget,512);
    await ui.click(ui.button('激活已保存配置'));assert.equal(f.state.version,'3');assert.equal(f.state.active.revision,'2');
    assert.deepEqual(f.locks,['initialize','save','activate']);assert.deepEqual(f.resolved.map(item=>item.refresh),[false,false,true]);
    assert.equal(writes(f).length,3);
  });
});
settingsTest('query-only roles see no write form or initialization controls',async()=>{
  const f=fixture();f.permission=false;await renderTest(f,async ui=>{await ui.open();assert.match(ui.container.textContent,/仅知识库管理员/);assert.equal(ui.container.querySelectorAll('form').length,0);assert.equal(ui.button('初始化配置草稿'),undefined);assert.equal(writes(f).length,0);});
});
settingsTest('a definite CAS conflict retains local edits and needs an explicit fresh read',async()=>{
  const f=fixture();f.mode='conflict';await renderTest(f,async ui=>{
    await ui.open();await ui.input('回答模型','edited-model');await ui.click(ui.button('保存配置草稿'));
    assert.match(ui.container.textContent,/配置已被其他操作更新/);assert.equal(ui.container.querySelector('input[aria-label="回答模型"]').value,'edited-model');
    assert.equal(ui.button('保存配置草稿').disabled,true);assert.equal(writes(f).length,1);await ui.settle();assert.equal(writes(f).length,1);
    await ui.click(ui.button('读取最新状态'));assert.equal(ui.container.querySelector('input[aria-label="回答模型"]').value,'llama3.1');
  });
});
settingsTest('unknown saves remain locked on the same head and reconcile without resending',async()=>{
  const f=fixture();f.mode='lost';await renderTest(f,async ui=>{
    await ui.open();await ui.input('回答模型','edited-model');await ui.click(ui.button('保存配置草稿'));
    assert.equal(f.resolved.length,0);assert.equal(ui.button('保存配置草稿').disabled,true);
    await ui.click(ui.button('读取最新状态'));assert.match(ui.container.textContent,/当前版本尚未前进/);assert.equal(f.resolved.length,0);
    const configuration=writes(f)[0].body.configuration;f.state={...f.state,version:'2',draft:revision('2',configuration)};
    await ui.click(ui.button('读取最新状态'));assert.match(ui.container.textContent,/当前状态符合预期/);assert.equal(f.resolved.length,1);assert.equal(f.resolved[0].refresh,false);assert.equal(writes(f).length,1);
  });
});
settingsTest('unknown activation is only resolved by a later authority state',async()=>{
  const f=fixture({version:'2',active:revision('1'),draft:revision('2'),indexChange:'unchanged'});f.mode='lost';await renderTest(f,async ui=>{
    await ui.open();await ui.click(ui.button('激活已保存配置'));await ui.click(ui.button('读取最新状态'));assert.equal(f.resolved.length,0);
    f.state={...f.state,version:'3',active:f.state.draft};await ui.click(ui.button('读取最新状态'));
    assert.equal(f.resolved[0].refresh,true);assert.equal(writes(f).length,1);
  });
});
settingsTest('another settings change preserves dirty edits and marks the current head stale',async()=>{
  const f=fixture();await renderTest(f,async ui=>{
    await ui.open();await ui.input('回答模型','unsaved-model');const before=f.requests.length;
    await ui.render({refreshKey:1});assert.equal(ui.container.querySelector('input[aria-label="回答模型"]').value,'unsaved-model');
    assert.match(ui.container.textContent,/配置可能已更新/);assert.equal(ui.button('保存配置草稿').disabled,true);assert.equal(f.requests.length,before);
  });
});
settingsTest('a late read from a previous corpus cannot replace the newly selected corpus',async()=>{
  const f=fixture();f.readGate=deferred();f.readEntered=deferred();const old=f.readGate;
  await renderTest(f,async ui=>{
    await ui.open();await f.readEntered.promise;f.state.active.configuration.answer.model='new-corpus-model';
    await ui.render({schema:schema('second',f.state.active?.revision??null)});await ui.settle();assert.match(ui.container.textContent,/second/);
    await act(async()=>old.resolve(Response.json(active())));assert.equal(ui.container.querySelector('input[aria-label="回答模型"]').value,'new-corpus-model');
    assert.equal(f.resolved.length,0);
  });
});
settingsTest('old-scope write completion cannot unlock or announce a result in a new corpus',async()=>{
  const f=fixture();f.writeGate=deferred();f.writeEntered=deferred();await renderTest(f,async ui=>{
    await ui.open();await ui.input('回答模型','old-scope-model');await ui.click(ui.button('保存配置草稿'));await f.writeEntered.promise;
    await ui.render({schema:schema('second',f.state.active?.revision??null)});const configuration=writes(f)[0].body.configuration;
    await act(async()=>f.writeGate.resolve(Response.json({version:'2',active:revision('1'),draft:revision('2',configuration),indexChange:'unchanged'})));
    assert.equal(f.resolved.length,0);assert.doesNotMatch(ui.container.textContent,/old-scope-model/);
  });
});
settingsTest('an externally disabled panel and repeated disclosure toggles never submit writes',async()=>{
  const f=fixture();await renderTest(f,async ui=>{
    await ui.open();await ui.render({disabled:true});assert.equal(ui.button('激活已保存配置').disabled,true);assert.equal(ui.button('保存配置草稿').disabled,true);
    const count=f.requests.length;await act(async()=>{const details=ui.container.querySelector('details');details.open=false;details.dispatchEvent(new ui.dom.window.Event('toggle'));details.open=true;details.dispatchEvent(new ui.dom.window.Event('toggle'));});
    assert.equal(f.requests.length,count);assert.equal(writes(f).length,0);
  });
});
settingsTest('imported legacy stays a draft until its prepared identity is explicitly initialized',async()=>{
  const f=fixture(empty());await renderTest(f,async ui=>{
    await ui.open();await ui.click(ui.button('导入实例现有配置'));
    assert.equal(f.state.active,null);assert.equal(ui.button('激活已保存配置').disabled,true);assert.match(ui.container.textContent,/初始化配置草稿/);
    assert.equal(writes(f).length,1);assert.equal(writes(f)[0].url.endsWith('/import-legacy'),true);
    await ui.click(ui.button('初始化配置草稿'));assert.equal(f.state.draft.revision,'2');assert.equal(f.state.active,null);
    await ui.click(ui.button('激活已保存配置'));assert.equal(f.state.active.revision,'2');assert.equal(writes(f).length,3);
  });
});
settingsTest('unprepared model and rebuild-required states cannot silently activate or resend',async()=>{
  const f=fixture(empty());f.mode='unprepared';await renderTest(f,async ui=>{
    await ui.open();await ui.click(ui.button('初始化配置草稿'));assert.match(ui.container.textContent,/模型管理员/);
    await ui.settle();assert.equal(writes(f).length,1);assert.equal(f.state.active,null);
  });
  const rebuilt=fixture({version:'2',active:revision('1'),draft:revision('2'),indexChange:'rebuild-required'});
  await renderTest(rebuilt,async ui=>{await ui.open();assert.equal(ui.button('激活已保存配置').disabled,true);assert.match(ui.container.textContent,/重建/);assert.equal(writes(rebuilt).length,0);});
});
settingsTest('a refused shared write lock does not dispatch or resolve another panel lock',async()=>{
  const f=fixture();await renderTest(f,async ui=>{
    await ui.open();await ui.input('回答模型','edited-model');
    await ui.render({onWritesLocked:()=>{throw new Error('其他配置操作正在进行，请稍后重试。');}});
    await ui.click(ui.button('保存配置草稿'));assert.equal(writes(f).length,0);assert.equal(f.resolved.length,0);
    assert.match(ui.container.textContent,/其他配置操作正在进行/);
  });
});
settingsTest('reading a newly active revision refreshes the parent schema and preview identity',async()=>{
  const f=fixture();await renderTest(f,async ui=>{
    await ui.open();assert.equal(f.resolved.length,0);
    const configuration=config();configuration.answer.model='activated-elsewhere';
    f.state={version:'3',active:revision('2',configuration),draft:revision('2',configuration),indexChange:'unchanged'};
    await ui.click(ui.button('读取最新状态'));
    assert.equal(f.resolved.length,1);assert.equal(f.resolved[0].refresh,true);assert.match(f.resolved[0].message,/生效配置已更新/);
    assert.equal(ui.container.querySelector('input[aria-label="回答模型"]').value,'activated-elsewhere');assert.equal(writes(f).length,0);
  });
});
