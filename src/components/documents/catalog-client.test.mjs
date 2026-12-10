import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {catalogPageUrl,parseCatalogResponse,createCatalogRequestGate,catalogReadWithin}=await import('./catalog-client.ts');
const document=(i=1)=>({id:'00000000-0000-4000-8000-'+String(i).padStart(12,'0'),documentId:'doc-'+i,name:'Document '+i,contentType:'text/plain',sourceKind:'text',byteSize:16,chunkCount:3,documentVersion:'sha256:'+'a'.repeat(64),trustLevel:'external',createdAt:'2026-11-10T00:00:00.000Z',updatedAt:'2026-11-10T00:00:00.000Z',milvusStatus:'ready',elasticsearchStatus:'ready',enabled:true,lifecycle:'active',headRevision:'2'});
const payload=(docs=[document()])=>({success:true,documents:docs,summaryScope:'page',page:{pageSize:50,hasMore:false,nextCursor:null},summary:{documentCount:docs.length,enabledDocumentCount:docs.length,disabledDocumentCount:0,chunkCount:docs.some(d=>d.chunkCount===null)?null:docs.reduce((n,d)=>n+d.chunkCount,0),searchableChunkCount:docs.some(d=>d.chunkCount===null)?null:docs.reduce((n,d)=>n+d.chunkCount,0),disabledChunkCount:0,byteSize:docs.length*16,syncedCount:null,lexicalProjectedCount:docs.length,elasticsearchMode:'active'}});

test('catalog requests encode one bounded opaque cursor and page size without scope overrides',()=>{
 assert.equal(catalogPageUrl(),'/rag-api/documents?pageSize=50');
 assert.equal(catalogPageUrl({pageSize:200,cursor:'cursor_page_2'}),'/rag-api/documents?pageSize=200&cursor=cursor_page_2');
 for(const options of [{pageSize:0},{pageSize:201},{pageSize:1.5},{cursor:''},{cursor:'x'.repeat(513)},{cursor:'other?tenantId=forged'}])assert.throws(()=>catalogPageUrl(options));
});

test('inactive document pages use one explicit boolean without changing cursor authority',()=>{
 assert.equal(catalogPageUrl({includeInactive:true,cursor:'page_2'}),'/rag-api/documents?pageSize=50&cursor=page_2&includeInactive=true');
 assert.equal(catalogPageUrl({includeInactive:false}),'/rag-api/documents?pageSize=50');
 for(const includeInactive of ['true',1,null])assert.throws(()=>catalogPageUrl({includeInactive}));
});

test('page contract preserves unknown chunk summaries and never carries private payloads into UI state',()=>{
 const body=payload([{...document(),chunkCount:null,metadata:{private:'do not display'}}]);body.internalOperationId='hidden';
 const parsed=parseCatalogResponse(body,'unified');
 assert.equal(parsed.documents[0].chunkCount,null);assert.equal(parsed.summary.chunkCount,null);assert.equal(parsed.summaryScope,'page');
 assert.equal('metadata' in parsed.documents[0],false);assert.equal('internalOperationId' in parsed,false);
});

test('malformed or mismatched page, ordering and summary contracts fail closed',()=>{
 for(const alter of [b=>{b.summaryScope='catalog';},b=>{b.page.hasMore=true;},b=>{b.page.nextCursor='next';},b=>{b.page.pageSize=201;},b=>{b.documents=[document(2),document(1)];},b=>{b.documents.push(document());},b=>{b.summary.documentCount=9;},b=>{b.documents[0].chunkCount=null;},b=>{b.summary.syncedCount=1;}]){
  const body=payload();alter(body);assert.throws(()=>parseCatalogResponse(body,'unified'));
 }
 const overflow=payload(Array.from({length:201},(_,i)=>document(i+1)));assert.throws(()=>parseCatalogResponse(overflow,'unified'));
 const empty=payload([]);assert.deepEqual(parseCatalogResponse(empty,'unified').documents,[]);
});

test('legacy catalog explicitly remains unpaged with catalogue summaries',()=>{
 const body={...payload(),summaryScope:'catalog',page:null};
 const parsed=parseCatalogResponse(body,'legacy');assert.equal(parsed.page,null);assert.equal(parsed.summaryScope,'catalog');
 assert.throws(()=>parseCatalogResponse(body,'unified'));
});

test('a non-cooperative old request cannot commit over a newer page or clear its loading state',async()=>{
 const gate=createCatalogRequestGate(),committed=[];let finish;
 const first=gate.begin();const old=(async()=>{await new Promise(r=>{finish=r;});if(first.current())committed.push('old');})();
 const next=gate.begin();assert.equal(first.signal.aborted,true);if(next.current())committed.push('new');finish();await old;
 assert.deepEqual(committed,['new']);assert.equal(first.current(),false);assert.equal(next.current(),true);
 gate.cancel();assert.equal(next.current(),false);assert.equal(next.signal.aborted,true);
});

test('external cancellation and Strict Mode effect cleanup reject late results while allowing a fresh request',()=>{
 const gate=createCatalogRequestGate(),abort=new AbortController(),first=gate.begin(abort.signal);abort.abort();assert.equal(first.current(),false);
 gate.cancel();const mountedAgain=gate.begin();assert.equal(mountedAgain.current(),true);gate.cancel();assert.equal(mountedAgain.current(),false);
});

test('an already cancelled background refresh cannot abort a live navigation request',()=>{
 const gate=createCatalogRequestGate(),live=gate.begin(),oldPoll=new AbortController();oldPoll.abort();
 const rejected=gate.begin(oldPoll.signal);assert.equal(rejected.current(),false);assert.equal(live.current(),true);assert.equal(live.signal.aborted,false);gate.cancel();
});

test('current external abort releases request ownership before a non-cooperative transport returns',async()=>{
 const gate=createCatalogRequestGate(),controller=new AbortController(),lease=gate.begin(controller.signal);let finish;
 const pending=catalogReadWithin(()=>new Promise(resolve=>{finish=resolve;}),lease.signal);await new Promise(resolve=>setImmediate(resolve));
 controller.abort(new DOMException('Cancelled','AbortError'));await assert.rejects(pending,e=>e.name==='AbortError');
 assert.equal(lease.current(),false);assert.equal(lease.latest(),true);finish('late');
 const newer=gate.begin();assert.equal(lease.latest(),false);assert.equal(newer.current(),true);gate.cancel();
});
