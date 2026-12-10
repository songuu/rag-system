import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {PostgresCorpusBackupStore,createCorpusBackupPinIdentity,withCorpusBackupPin}=await import('./corpus-backup-store.ts');
const {createCorpusBackupReceipt}=await import('./test-fixtures/corpus-backup-fixture.mjs');
const actor={actorId:randomUUID(),accessMode:'oidc',role:'owner',apiCredentialId:null};
function fixture(){
 const identity=createCorpusBackupPinIdentity({tenantId:'tenant',corpusId:'corpus'}),events=[];
 let receipt=createCorpusBackupReceipt(identity),lostAcquire=false,readChanged=false;
 const client={async query(sql,values){
  if(sql.includes('with backup_admission'))return {rows:[{ready:true}]};
  if(sql.includes('rag_acquire_corpus_backup_pin(')){events.push('acquire');if(lostAcquire)throw new Error('PRIVATE_ACK_'+identity.secret);}
  else if(sql.includes('rag_read_corpus_backup_pin(')){events.push(values[4]?'read-current':'read-history');if(readChanged)return {rows:[{receipt:createCorpusBackupReceipt({...identity,pinId:randomUUID()})}]};}
  else if(sql.includes('rag_finish_corpus_backup_pin(')){events.push(values[4]?'release':'unknown');receipt={...receipt,state:values[4]?'released':'unknown'};}
  else throw new Error('Unexpected fixture SQL');
  assert.equal(values[0],identity.pinId);assert.equal(values[1],identity.secret);
  return {rows:[{receipt:structuredClone(receipt)}]};
 }};
 return {identity,events,store:new PostgresCorpusBackupStore(client),get state(){return receipt.state;},loseAcquire(){lostAcquire=true;},changeRead(){readChanged=true;}};
}
test('backup lifetime drains detached tracked work before final current check and release',async()=>{
 const f=fixture();let finish;const pending=new Promise(resolve=>{finish=resolve;});
 const running=withCorpusBackupPin({store:f.store,identity:f.identity,actor},async work=>{
  assert.equal(work.inventory.resources.length,2);
  work.track(async()=>{await pending;f.events.push('rpc-drained');});return 'durable';
 });
 const outcome=running.then(value=>({value}),error=>({error}));
 await new Promise(resolve=>setImmediate(resolve));assert.equal(f.events.includes('release'),false);
 finish();const result=await outcome;assert.ifError(result.error);assert.equal(result.value,'durable');assert.equal(f.state,'released');
 assert.ok(f.events.indexOf('rpc-drained')<f.events.indexOf('release'));
 assert.deepEqual(f.events,['acquire','read-current','rpc-drained','read-current','release']);
});
test('an unawaited tracked rejection cannot produce a successful backup lifetime',async()=>{
 const f=fixture();await assert.rejects(withCorpusBackupPin({store:f.store,identity:f.identity,actor},async work=>{
  work.track(async()=>{throw new Error('PRIVATE_PROVIDER_'+f.identity.secret);});return 'not-complete';
 }),error=>{assert.equal(error.pinId,f.identity.pinId);assert.equal(JSON.stringify(error).includes(f.identity.secret),false);assert.equal(error.message.includes('PRIVATE_PROVIDER'),false);return true;});
 assert.equal(f.state,'unknown');assert.equal(f.events.includes('release'),false);
});
test('primary failure still waits for all work before marking unknown',async()=>{
 const f=fixture();let finish;const pending=new Promise(resolve=>{finish=resolve;});
 const running=withCorpusBackupPin({store:f.store,identity:f.identity,actor},async work=>{work.track(async()=>{await pending;f.events.push('drained');});throw new Error('private');});
 const rejection=assert.rejects(running);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(f.events.includes('unknown'),false);
 finish();await rejection;assert.ok(f.events.indexOf('drained')<f.events.indexOf('unknown'));
});
test('lost acquire ACK preserves the original identity for secret recovery without provider work',async()=>{
 const f=fixture();f.loseAcquire();let called=false;
 await assert.rejects(withCorpusBackupPin({store:f.store,identity:f.identity,actor},async()=>{called=true;}),error=>error.pinId===f.identity.pinId&&!JSON.stringify(error).includes(f.identity.secret));
 assert.equal(called,false);assert.equal(f.state,'unknown');
 const recovered=await f.store.read(f.identity,false);assert.equal(recovered.pinId,f.identity.pinId);assert.equal(recovered.state,'unknown');
 assert.equal(f.events.filter(e=>e==='acquire').length,1);
});
test('current proof mismatch fails closed and does not call the work callback',async()=>{
 const f=fixture();f.changeRead();let called=false;
 await assert.rejects(withCorpusBackupPin({store:f.store,identity:f.identity,actor},async()=>{called=true;}));
 assert.equal(called,false);assert.equal(f.state,'unknown');assert.equal(f.events.includes('release'),false);
});
test('cancelled tracked work drains and retains unknown rather than releasing',async()=>{
 const f=fixture(),controller=new AbortController();
 await assert.rejects(withCorpusBackupPin({store:f.store,identity:f.identity,actor,signal:controller.signal},async work=>{
  await work.track(async()=>{controller.abort(new Error('PRIVATE_CANCEL'));});return 'not-complete';
 }));assert.equal(f.state,'unknown');assert.equal(f.events.includes('release'),false);
});
test('closed lifetime cannot dispatch additional tracked work',async()=>{
 const f=fixture();let boundary;await withCorpusBackupPin({store:f.store,identity:f.identity,actor},async work=>{boundary=work;});
 let called=false;assert.throws(()=>boundary.track(()=>{called=true;}));assert.equal(called,false);
});
test('malformed identity and accessor inputs fail before SQL or user accessors',async()=>{
 const f=fixture();let accessed=false;
 const identity={...f.identity};Object.defineProperty(identity,'secret',{get(){accessed=true;return f.identity.secret;},enumerable:true});
 await assert.rejects(f.store.read(identity,false));assert.equal(accessed,false);assert.deepEqual(f.events,[]);
 await assert.rejects(withCorpusBackupPin({store:f.store,identity:f.identity,actor:{...actor,role:'viewer'}},async()=>{}));assert.deepEqual(f.events,[]);
 const controller=new AbortController();controller.abort();await assert.rejects(withCorpusBackupPin({store:f.store,identity:f.identity,actor,signal:controller.signal},async()=>{}));assert.deepEqual(f.events,[]);
});
