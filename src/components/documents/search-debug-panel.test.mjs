import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import path from 'node:path';
import test from 'node:test';
import React,{act} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {JSDOM} from 'jsdom';
import ts from 'typescript';

const dependency=createRequire(import.meta.url),filename=path.resolve('src/components/documents/SearchDebugPanel.tsx');
const configuration=(revision='7')=>({source:'active',revision,configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)});
function snapshot(extra={}){
 return {context:{scope:{mode:'oidc',principalId:'user-a',tenantId:'tenant-a',corpusId:'corpus-a'},sequence:3,configuration:configuration(),startedAt:'2026-11-30T01:00:00.000Z'},
  status:'success',requestId:'search-request-3',finishedAt:'2026-11-30T01:00:00.012Z',httpStatus:200,configuration:configuration(),configurationMatches:true,
  strategy:'hybrid',resultCount:2,elapsedMs:12,diagnostics:{status:'success',mode:'active',denseCandidateCount:4,lexicalCandidateCount:5,fusedCandidateCount:6,
   failureCode:null,policyDigest:'sha256:'+'c'.repeat(64),fusionMode:'rrf',threshold:{stage:'dense',value:.2},thresholdRejectedCount:0},
  stages:[{stage:'dense',status:'completed',scoreKind:'cosine',totalCount:4,retainedCount:3,omittedCount:0}],clientFailure:null,...extra};
}
function loadPanel(window){
 const compiled={exports:{}};
 const code=ts.transpileModule(readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
 runInNewContext(code,{module:compiled,exports:compiled.exports,window,require(name){
  if(name.endsWith('.css'))return {__esModule:true,default:new Proxy({},{get:(_target,key)=>String(key)})};
  if(name==='./search-debug-state')assert.fail('The panel must not import runtime snapshot parsing.');
  return dependency(name);
 }},{filename});return compiled.exports.default;
}
async function fixture(run,initial={}){
 const dom=new JSDOM('<div id="root"></div>',{url:'https://app.test/document-search'}),saved=new Map(),io=[];
 Object.defineProperty(dom.window,'localStorage',{get(){io.push('localStorage');throw Error('Panel storage forbidden');}});
 Object.defineProperty(dom.window,'sessionStorage',{get(){io.push('sessionStorage');throw Error('Panel storage forbidden');}});
 for(const[key,value]of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true,fetch:()=>{io.push('fetch');throw Error('Panel network forbidden');}})){
  saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
 }
 let root,props={snapshot:snapshot(),...initial};
 try{
  const Panel=loadPanel(dom.window),{createRoot}=await import('react-dom/client');root=createRoot(dom.window.document.getElementById('root'));
  const render=()=>root.render(React.createElement(React.StrictMode,null,React.createElement(Panel,props)));
  await act(async()=>render());
  await run({dom,io,update:async next=>act(async()=>{props={...props,...next};render();}),get text(){return dom.window.document.body.textContent;},
   fact(label,scope=dom.window.document){const dt=[...scope.querySelectorAll('dt')].find(item=>item.textContent===label);return dt?.nextElementSibling?.textContent;}});
 }finally{if(root)await act(async()=>root.unmount());dom.window.close();for(const[key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}}
}

test('completed snapshot separates server request identity, local sequence and current scope',()=>fixture(async f=>{
 assert.match(f.text,/本次检索调试/);assert.match(f.text,/搜索成功/);
 assert.equal(f.fact('服务端请求 ID'),'search-request-3');assert.equal(f.fact('本地请求序号'),'3');
 assert.equal(f.fact('当前主体'),'user-a');assert.equal(f.fact('工作区'),'tenant-a');assert.equal(f.fact('知识库'),'corpus-a');
 assert.equal(f.fact('返回证据数'),'2');assert.equal(f.fact('服务端耗时'),'12 ms');assert.equal(f.fact('配置一致性'),'一致');
 assert.equal(f.dom.window.document.querySelector('section[aria-label="本次检索调试"]').dataset.debugStatus,'success');
 assert.equal(f.dom.window.document.querySelector('[data-debug-request-id]').dataset.debugRequestId,'search-request-3');
}));

test('unknown statistics remain unknown and explicit zero remains a measured zero',()=>fixture(async f=>{
 const base=snapshot();await f.update({snapshot:snapshot({requestId:null,httpStatus:null,resultCount:0,elapsedMs:0,
  diagnostics:{...base.diagnostics,status:null,mode:null,denseCandidateCount:null,lexicalCandidateCount:0,fusedCandidateCount:null,fusionMode:null,threshold:null,thresholdRejectedCount:0,policyDigest:null}})});
 assert.equal(f.fact('服务端请求 ID'),'未知');assert.equal(f.fact('HTTP 状态'),'未知');assert.equal(f.fact('返回证据数'),'0');assert.equal(f.fact('服务端耗时'),'0 ms');
 assert.equal(f.fact('语义候选'),'未知');assert.equal(f.fact('关键词候选'),'0');assert.equal(f.fact('融合候选'),'未知');assert.equal(f.fact('阈值剔除'),'0');
}));

test('expected and observed configuration identities are displayed in separate sections',()=>fixture(async f=>{
 await f.update({snapshot:snapshot({configuration:configuration('8'),configurationMatches:false,status:'failed',clientFailure:'configuration-mismatch'})});
 const expected=f.dom.window.document.querySelector('[aria-label="请求时配置"]'),observed=f.dom.window.document.querySelector('[aria-label="响应配置"]');
 assert.equal(f.fact('修订',expected),'7');assert.equal(f.fact('修订',observed),'8');assert.equal(f.fact('配置一致性'),'不一致');
 assert.match(f.text,/配置身份不一致/);assert.match(f.text,/搜索失败/);
}));

test('fixed instances do not fabricate principal or configuration identity',()=>fixture(async f=>{
 const base=snapshot();await f.update({snapshot:snapshot({context:{...base.context,scope:{mode:'legacy',principalId:null,tenantId:null,corpusId:null},configuration:null},configuration:null,configurationMatches:null})});
 assert.equal(f.fact('实例模式'),'固定实例');assert.equal(f.fact('当前主体'),'未知');assert.equal(f.fact('工作区'),'未知');assert.equal(f.fact('知识库'),'未知');assert.equal(f.fact('配置一致性'),'未知');
 assert.doesNotMatch(f.text,/user-a|tenant-a|corpus-a/);
 for(const label of ['请求时配置','响应配置']){
  const region=f.dom.window.document.querySelector(`[aria-label="${label}"]`);
  for(const field of ['来源','修订','配置指纹','索引指纹'])assert.equal(f.fact(field,region),'未知');
 }
}));

test('failed, cancelled and timed out observations have distinct labels and no rollback claims',()=>fixture(async f=>{
 for(const[status,label]of [['failed','搜索失败'],['cancelled','读取已取消'],['timeout','读取已超时']]){
  await f.update({snapshot:snapshot({status,httpStatus:null,requestId:null})});assert.match(f.text,new RegExp(label));
 }
 assert.doesNotMatch(f.text,/已回滚|服务端任务已停止|三库已核验|模型质量已通过/);
}));

test('pending presentation removes every scalar from an earlier completed snapshot',()=>fixture(async f=>{
 await f.update({pending:true});assert.match(f.text,/本次检索中/);assert.doesNotMatch(f.text,/search-request-3|user-a|tenant-a|corpus-a|sha256:|12 ms/);
 assert.equal(f.dom.window.document.querySelector('section[aria-label="本次检索调试"]').dataset.debugStatus,'pending');
 assert.equal(f.dom.window.document.querySelectorAll('details').length,0);
 await f.update({pending:false,snapshot:snapshot({requestId:'new-request'})});assert.match(f.text,/new-request/);
}));

test('a new scope replaces old data without a component-local history or cache',()=>fixture(async f=>{
 const base=snapshot();await f.update({snapshot:snapshot({context:{...base.context,scope:{mode:'oidc',principalId:'user-b',tenantId:'tenant-b',corpusId:'corpus-b'},sequence:1},requestId:'second-scope'})});
 assert.match(f.text,/user-b|tenant-b|corpus-b|second-scope/);assert.doesNotMatch(f.text,/user-a|tenant-a|corpus-a|search-request-3/);assert.deepEqual(f.io,[]);
 await f.update({snapshot:null});assert.equal(f.dom.window.document.querySelectorAll('section').length,0);
}));

test('stage summaries retain counts and score semantics without candidate identities or content',()=>fixture(async f=>{
 const base=snapshot();await f.update({snapshot:snapshot({diagnostics:{...base.diagnostics,threshold:{stage:'rerank',value:3.5}},stages:[
  {stage:'rerank',status:'completed',scoreKind:'provider-relevance',totalCount:6,retainedCount:2,omittedCount:0,candidates:[{documentId:'private-document',chunkId:'private-chunk',content:'private-content'}]},
  {stage:'context',status:'disabled',scoreKind:'context-selection',totalCount:null,retainedCount:null,omittedCount:null}]} )});
 assert.match(f.text,/模型重排/);assert.match(f.text,/模型相关分/);assert.match(f.text,/重排相关分阈值/);assert.match(f.text,/3.5/);assert.match(f.text,/未知/);assert.match(f.text,/未启用/);
 assert.doesNotMatch(f.text,/private-document|private-chunk|private-content|\d+%|概率/);
}));

test('only safe failure codes and fixed client failure messages are displayed',()=>fixture(async f=>{
 const base=snapshot();await f.update({snapshot:snapshot({status:'failed',clientFailure:'transport',diagnostics:{...base.diagnostics,failureCode:'RAG_CORPUS_FORBIDDEN'},error:{message:'private provider stack'}})});
 assert.match(f.text,/RAG_CORPUS_FORBIDDEN/);assert.doesNotMatch(f.text,/private provider stack/);
 await f.update({snapshot:snapshot({diagnostics:{...base.diagnostics,failureCode:'<script>private-token</script>'}})});assert.doesNotMatch(f.text,/private-token/);
}));

test('unrelated query, snippets, cookies and provider payload fields are never projected into the panel',()=>fixture(async f=>{
 await f.update({snapshot:{...snapshot(),query:'private-query',results:[{snippet:'private-snippet'}],headers:{cookie:'private-cookie'},providerResponse:'private-provider'}});
 assert.doesNotMatch(f.text,/private-query|private-snippet|private-cookie|private-provider/);
 assert.equal(f.dom.window.document.querySelectorAll('button,form,input,textarea').length,0);assert.deepEqual(f.io,[]);
}));

test('all displayed identifiers render as escaped text in a native keyboard-accessible disclosure',()=>fixture(async f=>{
 const base=snapshot();await f.update({snapshot:snapshot({requestId:'<img src=x onerror="alert(1)">',context:{...base.context,scope:{...base.context.scope,principalId:'<script>alert(2)</script>'}}})});
 assert.equal(f.dom.window.document.querySelectorAll('img,script').length,0);assert.match(f.text,/<script>alert\(2\)<\/script>/);
 const summary=f.dom.window.document.querySelector('details > summary');assert.ok(summary);summary.focus();assert.equal(f.dom.window.document.activeElement,summary);assert.equal(summary.textContent,'查看调试快照');
 assert.deepEqual(f.io,[]);
}));

test('empty or pending panels can server-render without browser globals or runtime parser imports',()=>{
 const Panel=loadPanel(undefined);assert.equal(renderToStaticMarkup(React.createElement(Panel,{snapshot:null})), '');
 const html=renderToStaticMarkup(React.createElement(Panel,{snapshot:null,pending:true}));assert.match(html,/本次检索中/);assert.doesNotMatch(html,/sha256:|user-a/);
 const completed=renderToStaticMarkup(React.createElement(Panel,{snapshot:snapshot()}));assert.match(completed,/search-request-3/);assert.match(completed,/data-debug-status="success"/);
});

test('long request and digest values have bounded responsive layout styles and no animations',()=>{
 const css=readFileSync(new URL('./SearchDebugPanel.module.css',import.meta.url),'utf8');
 assert.match(css,/overflow-wrap:\s*anywhere/);assert.match(css,/min-width:\s*0/);assert.match(css,/@media\s*\(max-width:\s*520px\)/);assert.match(css,/@media\s*\(prefers-reduced-motion:\s*reduce\)/);assert.doesNotMatch(css,/animation:\s*(?!none)[a-zA-Z]/);
});
