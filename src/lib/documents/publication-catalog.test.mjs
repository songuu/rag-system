import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
const moduleText=source=>({shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)});
registerHooks({resolve(specifier,context,next){
  if(specifier==='../postgres/client')return moduleText('export const getPostgresClient=()=>({});export const queryPostgres=()=>{throw new Error("Legacy catalog was accessed");};');
  if(specifier==='../postgres/env')return moduleText('export const getPostgresRuntimeConfig=()=>({});export const shouldUsePostgresPersistence=()=>true;export const assertPostgresPersistenceConfigured=()=>{};');
  if(specifier==='./publication-reader-capability')return moduleText('export const assertPublicationCatalogPostgresCapability=(...args)=>globalThis.catalogCapability(...args);');
  if(specifier==='./publication-catalog')return moduleText('export const readPublicationCatalogPage=(...args)=>globalThis.catalogPage(...args);');
  if(specifier==='./publication-view')return moduleText('export const readPublicationView=()=>{throw new Error("Full publication view was accessed");};');
  try{return next(specifier,context);}catch(error){if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;}
}});
const {listDocumentCatalog,listDocumentCatalogPage}=await import('./document-catalog.ts');
const scope={tenantId:'t',corpusId:'c',enforceIsolation:true,allowedTrustLevels:['external']};
const page=(documents=[],cursor=null)=>({documents,page:{pageSize:50,hasMore:cursor!==null,nextCursor:cursor}});
async function active(run){const previous=process.env.RAG_UNIFIED_PUBLICATION_MODE;process.env.RAG_UNIFIED_PUBLICATION_MODE='active';
  try{await run();}finally{if(previous===undefined)delete process.env.RAG_UNIFIED_PUBLICATION_MODE;else process.env.RAG_UNIFIED_PUBLICATION_MODE=previous;}}

test('active directory dispatches a scoped bounded page without the full publication view',()=>active(async()=>{
 let calls=0;globalThis.catalogCapability=async()=>{calls++;};globalThis.catalogPage=async(_client,input)=>{assert.deepEqual(input.scope,scope);assert.equal(input.pageSize,50);assert.equal(input.includeInactive,false);return page();};
 assert.deepEqual(await listDocumentCatalogPage({scope:{...scope,enforceIsolation:false}}),page());assert.equal(calls,1);
}));

test('compatibility callers walk bounded pages and stop at the explicit document limit',()=>active(async()=>{
 let calls=0;globalThis.catalogCapability=async()=>{};
 globalThis.catalogPage=async(_client,input)=>{assert.equal(input.pageSize,200);assert.equal(input.cursor,calls===0?undefined:'next');const start=calls++*200;return {documents:Array.from({length:200},(_,i)=>({id:String(start+i),chunkCount:1})),page:{pageSize:200,hasMore:calls===1,nextCursor:calls===1?'next':null}};};
 const docs=await listDocumentCatalog({scope,limit:250});assert.equal(docs.length,250);assert.equal(calls,2);assert.equal(docs.at(-1).id,'249');
}));

test('cancelled capability observation cannot dispatch a late page query',()=>active(async()=>{
 const controller=new AbortController();let complete;let pageCalls=0;
 globalThis.catalogCapability=()=>new Promise(resolve=>{complete=resolve;});globalThis.catalogPage=async()=>{pageCalls++;return page();};
 const pending=listDocumentCatalogPage({scope,signal:controller.signal});await new Promise(resolve=>setImmediate(resolve));
 controller.abort(new Error('Catalog cancelled'));await assert.rejects(pending,/cancelled/);complete();await new Promise(resolve=>setImmediate(resolve));assert.equal(pageCalls,0);
}));

test('cancelled page observation never returns late data',()=>active(async()=>{
 const controller=new AbortController();let complete;
 globalThis.catalogCapability=async()=>{};globalThis.catalogPage=()=>new Promise(resolve=>{complete=resolve;});
 const pending=listDocumentCatalogPage({scope,signal:controller.signal});await new Promise(resolve=>setImmediate(resolve));
 controller.abort(new Error('Catalog cancelled'));await assert.rejects(pending,/cancelled/);complete(page());
}));

test('numeric-only compatibility consumers fail explicitly on unknown summaries',()=>active(async()=>{
 globalThis.catalogCapability=async()=>{};globalThis.catalogPage=async()=>page([{id:'a',chunkCount:null}]);
 await assert.rejects(listDocumentCatalog({scope}),/chunk summaries are unavailable/);
}));
