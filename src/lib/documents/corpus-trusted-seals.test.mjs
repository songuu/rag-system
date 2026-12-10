import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const s=await import('./corpus-trusted-seals.ts');
test('actor identity encodes the complete operation UUID without truncation',()=>{
 const a='11111111-1111-4111-8111-111111111111',b='11111111-1111-4111-8111-111111111112';
 for(const kind of ['writer_user','writer_role','observer_user','observer_role']){
  assert.notEqual(s.corpusTrustedActor(a,kind),s.corpusTrustedActor(b,kind));assert.ok(s.corpusTrustedActor(a,kind).length<=32);
 }
 assert.throws(()=>s.corpusTrustedActor('bad','writer_user'));assert.throws(()=>s.corpusTrustedActor(a,'admin'));
});
test('invalid coordinator envelopes fail before SQL and do not expose the service token',async()=>{
 let calls=0;const store=new s.PostgresCorpusTrustedSealStore({async query(){calls++;throw new Error('must not query');}});
 const token='11111111-1111-4111-8111-111111111111';
 await assert.rejects(store.action({scope:{tenantId:'bad tenant',corpusId:'c'},requestId:token,token,fence:'1',shardId:0,serviceToken:token},'open',{}),e=>e.code==='CORPUS_SEAL_INVALID'&&!e.message.includes(token));
 assert.equal(calls,0);
});

test('coordinator rejects accessor envelopes without executing caller getters',async()=>{
 let read=0,queries=0;const store=new s.PostgresCorpusTrustedSealStore({async query(){queries++;}});
 const value={get scope(){read++;return {tenantId:'t',corpusId:'c'};},requestId:'11111111-1111-4111-8111-111111111111',token:'11111111-1111-4111-8111-111111111111',serviceToken:'11111111-1111-4111-8111-111111111111',fence:'1',shardId:0};
 await assert.rejects(store.action(value,'open',{}));assert.equal(read,0);assert.equal(queries,0);
});

test('missing scope identifiers reject before PostgreSQL instead of regex coercion',async()=>{
 let queries=0;const store=new s.PostgresCorpusTrustedSealStore({async query(){queries++;throw new Error('must not query');}}),uuid='11111111-1111-4111-8111-111111111111';
 for(const scope of [{corpusId:'c'},{tenantId:'t'},{tenantId:123,corpusId:'c'}])await assert.rejects(store.action({scope,requestId:uuid,token:uuid,serviceToken:uuid,fence:'1',shardId:0},'open',{}),e=>e.code==='CORPUS_SEAL_INVALID');
 assert.equal(queries,0);
});
