import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const state=await import('./ingestion-retry-state.ts');
const parent={requestId:'1fdfd827-b0da-4fd1-a99b-2f434e7f473b',documentId:'upload:1fdfd827-b0da-4fd1-a99b-2f434e7f473b',name:'a.txt',createdAt:'2026-11-30T00:00:00.000Z',phase:'failed'};
const id=n=>`2fdfd827-b0da-4fd1-a99b-${String(n).padStart(12,'0')}`;
const now='2026-12-01T00:00:00.000Z';
const child=(n=1)=>({...parent,requestId:id(n),documentId:'upload:'+id(n),createdAt:'2026-12-01T00:01:00.000Z',phase:'pending'});
function storage(){const entries=new Map();return{entries,get length(){return entries.size;},key:i=>[...entries.keys()][i]??null,listKeys:()=>[...entries.keys()],getItem:k=>entries.get(k)??null,setItem:(k,v)=>entries.set(k,String(v)),removeItem:k=>entries.delete(k)};}
test('retry intent is immutable and unresolved identity cannot be replaced, even after reload or phase changes',()=>{
 const s=storage();assert.equal(state.readRetryJournal(s,parent).state.kind,'none');
 state.beginRetryIntent(s,parent,id(1),now);const saved=[...s.entries];
 const observed=state.readRetryJournal(s,{...parent,phase:'published'});assert.equal(observed.state.kind,'unknown');assert.equal(observed.state.blocked,true);assert.equal(observed.intent.retryRequestId,id(1));
 assert.throws(()=>state.beginRetryIntent(s,parent,id(2),now));assert.deepEqual([...s.entries],saved);
 assert.equal(state.readRetryJournal(s,{...parent,name:'different.txt'}).state.kind,'corrupt');
});
test('confirmed child identity persists canonically and terminal parent is untouched',()=>{
 const s=storage();state.beginRetryIntent(s,parent,id(1),now);
 state.acceptRetryIntent(s,parent,id(1),child());
 const accepted=state.readRetryJournal(s,parent);assert.equal(accepted.state.kind,'accepted');assert.equal(accepted.state.blocked,false);assert.deepEqual(accepted.state.child,child());
 assert.throws(()=>state.beginRetryIntent(s,parent,id(2),now));assert.equal(parent.phase,'failed');
 assert.doesNotMatch(JSON.stringify([...s.entries]),/knowledge|credential|sourceSha|token|role/);
});
test('known rejection preserves history and permits bounded subsequent manual intent',()=>{
 const s=storage();for(let n=1;n<=16;n++){state.beginRetryIntent(s,parent,id(n),now);state.rejectRetryIntent(s,parent,id(n),'INGESTION_RETRY_NOT_ELIGIBLE');}
 assert.equal(state.readRetryJournal(s,parent).attempts,16);assert.equal(state.readRetryJournal(s,parent).state.kind,'rejected');
 assert.throws(()=>state.beginRetryIntent(s,parent,id(17),now));assert.equal([...s.entries.keys()].filter(k=>k.endsWith(':intent')).length,16);
});
test('missing pointers, orphan unknown attempts, malformed and contradictory outcomes remain blocked',()=>{
 for(const corrupt of [s=>s.entries.delete([...s.entries.keys()].find(k=>k.endsWith(':current'))),s=>s.entries.set([...s.entries.keys()].find(k=>k.endsWith(':intent')),'broken'),s=>s.entries.set('rag.ingestion-retry.v1:'+parent.requestId+':unknown','forged')]){
  const s=storage();state.beginRetryIntent(s,parent,id(1),now);corrupt(s);const j=state.readRetryJournal(s,parent);assert.equal(j.state.kind,'corrupt');assert.equal(j.state.blocked,true);assert.throws(()=>state.beginRetryIntent(s,parent,id(2),now));
 }
});
test('failed pointer persistence retains the orphan fence and never clears it automatically',()=>{
 const s=storage(),write=s.setItem;s.setItem=(k,v)=>{if(k.endsWith(':current'))throw Error('quota');write(k,v);};
 assert.throws(()=>state.beginRetryIntent(s,parent,id(1),now));assert.equal(state.readRetryJournal(s,parent).state.blocked,true);
});
