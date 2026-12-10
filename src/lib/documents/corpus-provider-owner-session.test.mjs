import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {CorpusProviderOwnerSession}=await import('./corpus-provider-owner-session.ts');
const {CORPUS_PROVIDER_DISPATCH_SQL}=await import('./corpus-provider-dispatch-store.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
function setup(){const listeners={},queries=[];let ended=0,held=true,connectionLost=false;
 const client={on(event,fn){listeners[event]=fn;return this;},async connect(){},async query(sql,values){queries.push({sql,values});if(connectionLost)throw Object.assign(new Error('connection unavailable'),{code:'08006'});return{rows:sql.includes('as held')?[{held}]:[{result:true}],rowCount:1};},async end(){ended++;listeners.end?.();}};
 const owner=new CorpusProviderOwnerSession({database:'test'},50,{createClient:()=>client});
 return{owner,queries,get ended(){return ended;},loseLock(){held=false;},loseConnection(){connectionLost=true;listeners.error?.();}};}
const values=action=>[f.requestId,f.scope.tenantId,f.scope.corpusId,f.token,'1',0,'milvus',f.id(99),action,'{}'];

test('physical owner rejects arbitrary SQL and cannot restart or change operation',async()=>{
 const x=setup();await x.owner.start();await x.owner.bindOperation(f.id(30));
 await assert.rejects(x.owner.query('select 1'),e=>e.code==='CORPUS_DISPATCH_FORBIDDEN');
 await assert.rejects(x.owner.bindOperation(f.id(31)),e=>e.code==='CORPUS_DISPATCH_CONFLICT');
 await x.owner.close();await assert.rejects(x.owner.start());assert.equal(x.ended,1);
});
test('timeout poisons begin/check while retaining lock for late historical ACK and unknown facts',async()=>{
 const x=setup();await x.owner.start();await x.owner.bindOperation(f.id(30));let completeRemote;
 const remote=new Promise(resolve=>{completeRemote=resolve;});
 const running=x.owner.execute(async()=>{await remote;await x.owner.query(CORPUS_PROVIDER_DISPATCH_SQL,values('ack'));return 'late';});
 await assert.rejects(running,e=>e.code==='CORPUS_DISPATCH_UNKNOWN');assert.equal(x.owner.signal.aborted,true);assert.equal(x.ended,0);
 await assert.rejects(x.owner.query(CORPUS_PROVIDER_DISPATCH_SQL,values('begin')),e=>e.code==='CORPUS_DISPATCH_FORBIDDEN');
 await assert.rejects(x.owner.query(CORPUS_PROVIDER_DISPATCH_SQL,values('check')),e=>e.code==='CORPUS_DISPATCH_FORBIDDEN');
 await x.owner.query(CORPUS_PROVIDER_DISPATCH_SQL,values('unknown'));assert.equal(x.ended,0);
 completeRemote();await delay(10);assert.ok(x.queries.some(q=>q.values?.[8]==='ack'));assert.equal(x.ended,1);
});
test('explicit close timeout keeps connection until callback and late fact settle',async()=>{
 const x=setup();await x.owner.start();await x.owner.bindOperation(f.id(30));let completeRemote;const remote=new Promise(resolve=>{completeRemote=resolve;});
 const running=x.owner.execute(async()=>{await remote;await x.owner.query(CORPUS_PROVIDER_DISPATCH_SQL,values('ack'));});
 const rejection=assert.rejects(running);await delay(1);await x.owner.close();await rejection;assert.equal(x.ended,0);
 completeRemote();await delay(10);assert.equal(x.ended,1);
});
test('actual PG connection loss prevents a late ACK from pretending to protect a resource',async()=>{
 const x=setup();await x.owner.start();await x.owner.bindOperation(f.id(30));x.loseConnection();
 await assert.rejects(x.owner.query(CORPUS_PROVIDER_DISPATCH_SQL,values('ack')),e=>e.code==='08006');await assert.rejects(x.owner.assertOwner());await x.owner.close();
});
