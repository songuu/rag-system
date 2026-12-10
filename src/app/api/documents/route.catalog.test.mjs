import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const moduleText=source=>({shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)});
registerHooks({resolve(specifier,context,next){
 if(specifier==='@/lib/documents/document-catalog')return moduleText(`
  export class DocumentCatalogUnavailableError extends Error {code='DOCUMENT_CATALOG_REQUIRES_POSTGRES';status=503;}
  export const listDocumentCatalog=(...args)=>globalThis.catalogLegacy(...args);
  export const listDocumentCatalogPage=(...args)=>globalThis.catalogPage(...args);
  export const summarizeDocumentCatalog=()=>({legacy:true});
 `);
 if(specifier==='@/lib/documents/publication-catalog')return moduleText(`
  export class PublicationCatalogError extends Error {constructor(code,status){super('Catalog pagination is unavailable.');this.code=code;this.status=status;}}
  export const summarizePublicationCatalog=(...args)=>globalThis.catalogSummary(...args);
 `);
 if(specifier==='next/server')return next('next/server.js',context);
 if(specifier.startsWith('@/'))return next(pathToFileURL(path.resolve('src',specifier.slice(2)+'.ts')).href,context);
 if(specifier.startsWith('.')){const file=new URL(specifier,context.parentURL);if(!existsSync(file)&&existsSync(new URL(file.href+'.ts')))return next(file.href+'.ts',context);}
 return next(specifier,context);
}});
const {GET}=await import('./route.ts');
const {PublicationCatalogError}=await import('@/lib/documents/publication-catalog');
const token='catalog-contract-fixture-token';
const headers={authorization:'Bearer '+token};
const item={id:'00000000-0000-4000-8000-000000000001',documentId:'doc-1',name:'one.txt',contentType:'text/plain',sourceKind:'text',byteSize:4,
 chunkCount:2,documentVersion:'sha256:'+'a'.repeat(64),trustLevel:'external',createdAt:'2026-11-10T00:00:00.000Z',updatedAt:'2026-11-10T00:00:01.000Z',
 milvusStatus:'ready',elasticsearchStatus:'ready',enabled:true,lifecycle:'active',headRevision:'2'};
const summary={documentCount:1,enabledDocumentCount:1,disabledDocumentCount:0,chunkCount:2,searchableChunkCount:2,disabledChunkCount:0,byteSize:4,syncedCount:null,lexicalProjectedCount:1,elasticsearchMode:'active'};
async function fixture(run,options={}){
 const env={NODE_ENV:'production',RAG_ACCESS_MODE:'single-tenant-token',RAG_SINGLE_TENANT_TOKEN:token,RAG_SINGLE_TENANT_ROLE:options.role??'viewer',
 RAG_DEFAULT_TENANT_ID:'catalog-tenant',RAG_DEFAULT_CORPUS_ID:'catalog-corpus',RAG_UNIFIED_PUBLICATION_MODE:options.mode??'active'};
 const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);const calls=[];
 globalThis.catalogPage=async input=>{calls.push(['page',input]);return {documents:[item],page:{pageSize:input.pageSize,hasMore:false,nextCursor:null},privateTopLevel:'must-not-be-public'};};
 globalThis.catalogLegacy=async input=>{calls.push(['legacy',input]);return [item];};globalThis.catalogSummary=(docs,mode)=>{calls.push(['summary',docs,mode]);return summary;};
 try{await run(calls);}finally{for(const [k,v]of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
}
const request=(query='',auth=headers)=>new Request('https://catalog.invalid/api/documents'+(query?'?'+query:''),{headers:auth});

test('active default catalog is a single page under server scope and private no-store headers',()=>fixture(async calls=>{
 const response=await GET(request());assert.equal(response.status,200);const body=await response.json();
 assert.equal(body.summaryScope,'page');assert.deepEqual(body.page,{pageSize:50,hasMore:false,nextCursor:null});assert.deepEqual(body.documents,[item]);assert.deepEqual(body.summary,summary);
 assert.equal(body.privateTopLevel,undefined);assert.match(response.headers.get('cache-control'),/private/);assert.match(response.headers.get('cache-control'),/no-store/);
 assert.match(response.headers.get('vary').toLowerCase(),/authorization/);assert.match(response.headers.get('vary').toLowerCase(),/cookie/);
 assert.deepEqual(calls[0][1].scope,{tenantId:'catalog-tenant',corpusId:'catalog-corpus',enforceIsolation:true,allowedTrustLevels:['trusted','reviewed','external']});
 assert.equal(calls[0][1].includeInactive,false);assert.equal(calls.some(c=>c[0]==='legacy'),false);
}));

test('authentication precedes query validation and store calls',()=>fixture(async calls=>{
 assert.equal((await GET(request('unknown=1',{}))).status,401);assert.equal(calls.length,0);
}));

test('strict pagination query rejects malformed, repeated and unknown parameters without store I/O',()=>fixture(async calls=>{
 for(const q of ['pageSize=0','pageSize=201','pageSize=1.5','pageSize=01','pageSize=','pageSize=10&pageSize=10','cursor=','cursor=a%2Fb','cursor=aa%3D%3D','cursor='+('a'.repeat(513)),
 'includeInactive=1','includeInactive=','includeInactive=true&includeInactive=false','corpusId=','corpusId=catalog-corpus&corpusId=catalog-corpus','tenantId=other','trust=quarantined']){
  const r=await GET(request(q));assert.equal(r.status,400,q);
 }
 assert.equal(calls.length,0);
}));

test('viewers cannot opt into inactive management, while members retain server-derived scope',async()=>{
 await fixture(async calls=>{assert.equal((await GET(request('includeInactive=true'))).status,403);assert.equal(calls.length,0);});
 await fixture(async calls=>{assert.equal((await GET(request('pageSize=200&cursor=YWJj&includeInactive=true'))).status,200);const input=calls[0][1];assert.equal(input.cursor,'YWJj');assert.equal(input.pageSize,200);assert.equal(input.includeInactive,true);},{role:'member'});
});

test('legacy catalog stays explicit and never pretends to support pagination',()=>fixture(async calls=>{
 const response=await GET(request());assert.equal(response.status,200);const body=await response.json();assert.equal(body.page,null);assert.equal(body.summaryScope,'catalog');assert.deepEqual(body.summary,{legacy:true});
 for(const q of ['cursor=YWJj','pageSize=51','includeInactive=false','includeInactive=true'])assert.equal((await GET(request(q))).status,422,q);
 assert.equal(calls.filter(c=>c[0]==='legacy').length,1);assert.equal(calls.some(c=>c[0]==='page'),false);
},{mode:'off',role:'member'}));

test('invalid publication mode is unavailable rather than a fallback to a broader catalog',()=>fixture(async calls=>{
 assert.equal((await GET(request())).status,503);assert.equal(calls.length,0);
},{mode:'shadow'}));

test('domain errors preserve safe status; unexpected causes are not returned to clients',()=>fixture(async()=>{
 for(const [error,status]of [[new PublicationCatalogError('DOCUMENT_CATALOG_INVALID',400),400],[new Error('secret-source-metadata'),503]]){
  globalThis.catalogPage=async()=>{throw error;};const response=await GET(request());assert.equal(response.status,status);assert.ok(!JSON.stringify(await response.json()).includes('secret-source-metadata'));
 }
}));

test('null prepared chunk summaries remain unknown in the paged projection',()=>fixture(async()=>{
 globalThis.catalogPage=async()=>({documents:[{...item,chunkCount:null}],page:{pageSize:50,hasMore:false,nextCursor:null}});
 globalThis.catalogSummary=()=>({...summary,chunkCount:null,searchableChunkCount:null});const response=await GET(request());assert.equal(response.status,200);const body=await response.json();assert.equal(body.documents[0].chunkCount,null);assert.equal(body.summary.chunkCount,null);
}));
