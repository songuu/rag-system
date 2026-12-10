import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;}}});
const {readPublicationCatalogPage,summarizePublicationCatalog}=await import('./publication-catalog.ts');
const scope={tenantId:'tenant',corpusId:'corpus',enforceIsolation:true,allowedTrustLevels:['external','trusted']};
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const row=(n=1,extra={})=>({id:id(n),document_id:'doc-'+n,name:'name-'+n+'.txt',content_type:'text/plain',source_kind:'text',byte_size:'40',chunk_count:'3',document_version:'sha256:'+'a'.repeat(64),trust_level:'external',created_at:'2026-11-10T00:00:00Z',updated_at:'2026-11-10T00:01:00Z',milvus_status:'ready',elasticsearch_status:'ready',enabled:true,lifecycle:'active',head_revision:'2',...extra});
function database(rows){const calls=[];return{calls,client:{async query(sql,args){calls.push({sql,args});return{rows:typeof rows==='function'?await rows(args):rows};}}};}

test('keyset requests one bounded page and an extra sentinel, with no view or chunk query',async()=>{
 const f=database([row(1),row(2),row(3)]);const page=await readPublicationCatalogPage(f.client,{scope,pageSize:2});
 assert.equal(page.documents.length,2);assert.deepEqual(page.documents.map(x=>x.id),[id(1),id(2)]);assert.equal(page.page.hasMore,true);assert.equal(page.page.pageSize,2);assert.match(page.page.nextCursor,/^[A-Za-z0-9_-]+$/);
 assert.equal(f.calls.length,1);assert.match(f.calls[0].sql,/rag_read_publication_catalog_page/);assert.doesNotMatch(f.calls[0].sql,/read_publication_view|asset_chunks|source_bytes/);assert.deepEqual(f.calls[0].args,['tenant','corpus',['external','trusted'],2,null,false]);
 const next=database([row(3)]);const last=await readPublicationCatalogPage(next.client,{scope,pageSize:2,cursor:page.page.nextCursor});assert.equal(next.calls[0].args[4],id(2));assert.deepEqual(last.page,{pageSize:2,hasMore:false,nextCursor:null});
 assert.equal(Object.hasOwn(page.documents[0],'raw_metadata'),false);assert.equal(page.documents[0].chunkCount,3);assert.equal(page.documents[0].headRevision,'2');
});
test('cursor binds scope, trust set, visibility and page size, never granting authorization',async()=>{
 const page=await readPublicationCatalogPage(database([row(1),row(2)]).client,{scope,pageSize:1});
 for(const change of [{scope:{...scope,tenantId:'other'}},{scope:{...scope,corpusId:'other'}},{scope:{...scope,allowedTrustLevels:['trusted']}},{includeInactive:true},{pageSize:2}]){
  const f=database([]);await assert.rejects(readPublicationCatalogPage(f.client,{scope,pageSize:1,cursor:page.page.nextCursor,...change}),e=>e.status===400);assert.equal(f.calls.length,0);
 }
 const reordered=await readPublicationCatalogPage(database([]).client,{scope:{...scope,allowedTrustLevels:['trusted','external']},pageSize:1,cursor:page.page.nextCursor});assert.equal(reordered.documents.length,0);
 for(const cursor of ['=', 'a'.repeat(513),Buffer.from('{"version":1}').toString('base64url')])await assert.rejects(readPublicationCatalogPage(database([]).client,{scope,cursor}),e=>e.status===400);
});
test('invalid input fails before SQL and cancellation cannot return late rows',async()=>{
 for(const input of [{scope:{...scope,enforceIsolation:false}},{scope:{...scope,allowedTrustLevels:['external','external']}},{pageSize:0},{pageSize:201},{pageSize:1.5},{includeInactive:'true'}]){
  const f=database([]);await assert.rejects(readPublicationCatalogPage(f.client,{scope,...input}),e=>e.status===400);assert.equal(f.calls.length,0);
 }
 const c=new AbortController(),f=database([]);c.abort(new Error('catalog cancelled'));await assert.rejects(readPublicationCatalogPage(f.client,{scope,signal:c.signal}),/cancelled/);assert.equal(f.calls.length,0);
 let release;const pending=database(()=>new Promise(resolve=>{release=resolve;})),late=new AbortController();const read=readPublicationCatalogPage(pending.client,{scope,signal:late.signal});await new Promise(resolve=>setImmediate(resolve));late.abort(new Error('catalog cancelled'));release([row()]);await assert.rejects(read,/cancelled/);
});
test('closed SQL projection rejects malformed, duplicate, unordered and oversized pages',async()=>{
 for(const rows of [[row(1,{raw_metadata:{secret:'hidden'}})],[row(1,{chunk_count:'-1'})],[row(1,{byte_size:'9007199254740992'})],[row(1,{head_revision:'-1'})],[row(1,{trust_level:'quarantined'})],[row(1),row(1)],[row(2),row(1)],[row(1),row(2),row(3)]]){
  await assert.rejects(readPublicationCatalogPage(database(rows).client,{scope,pageSize:1}),e=>e.status===503);
 }
 const empty=await readPublicationCatalogPage(database([]).client,{scope});assert.deepEqual(empty,{documents:[],page:{pageSize:50,hasMore:false,nextCursor:null}});
});
test('missing prepared counts stay unknown in the relevant page summary totals',async()=>{
 const f=database([row(1,{chunk_count:null}),row(2,{chunk_count:'2',enabled:false,milvus_status:'disabled',elasticsearch_status:'disabled'})]);
 const page=await readPublicationCatalogPage(f.client,{scope,includeInactive:true});assert.equal(page.documents[0].chunkCount,null);
 const summary=summarizePublicationCatalog(page.documents,'active');assert.equal(summary.documentCount,2);assert.equal(summary.chunkCount,null);assert.equal(summary.searchableChunkCount,null);assert.equal(summary.disabledChunkCount,2);assert.equal(summary.byteSize,80);assert.equal(summary.syncedCount,null);
 assert.deepEqual(summarizePublicationCatalog([],'off'),{documentCount:0,enabledDocumentCount:0,disabledDocumentCount:0,chunkCount:0,searchableChunkCount:0,disabledChunkCount:0,byteSize:0,syncedCount:null,lexicalProjectedCount:0,elasticsearchMode:'off'});
});
