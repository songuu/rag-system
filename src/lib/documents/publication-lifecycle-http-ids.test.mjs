import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){if(error?.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;}}});
const {lifecycleHttpRequestId,bindLifecycleHttpRequest,readLifecycleHttpRequestId}=await import('./publication-lifecycle-http-ids.ts');
const scope={tenantId:'tenant',corpusId:'corpus',documentId:'文档',enforceIsolation:true,allowedTrustLevels:['external']};
const publicId='11111111-1111-4111-8111-111111111111';
test('public UUID is deterministic, case invariant and scoped to each logical document',()=>{
 const id=lifecycleHttpRequestId(scope,publicId);assert.match(id,/^[a-f0-9-]{14}8[a-f0-9-]{21}$/);
 assert.equal(lifecycleHttpRequestId(scope,publicId.toUpperCase()),id);
 for(const key of ['tenantId','corpusId','documentId'])assert.notEqual(lifecycleHttpRequestId({...scope,[key]:scope[key]+'x'},publicId),id);
 assert.throws(()=>lifecycleHttpRequestId({...scope,documentId:'a\x1fb'},publicId));
});
test('SQL binding and reverse alias must match the scoped hash, never a returned foreign UUID',async()=>{
 const id=lifecycleHttpRequestId(scope,publicId);let calls=0;
 const client={async query(sql,args){calls++;return{rows:[{id:sql.includes('rag_bind_')?id:publicId}]};}};
 assert.equal(await bindLifecycleHttpRequest(client,scope,publicId),id);
 assert.equal(await readLifecycleHttpRequestId(client,scope,id),publicId);assert.equal(calls,2);
 await assert.rejects(bindLifecycleHttpRequest({async query(){return{rows:[{id:publicId}]};}},scope,publicId));
 await assert.rejects(readLifecycleHttpRequestId({async query(){return{rows:[{id:'22222222-2222-4222-8222-222222222222'}]};}},scope,id));
});

test('unavailable scoped documents map to 404 while transport failures remain unavailable',async()=>{
 for(const [code,status] of [['P0002',404],['22023',400]]){
  await assert.rejects(bindLifecycleHttpRequest({async query(){throw Object.assign(new Error('private database cause'),{code});}},scope,publicId),e=>e.status===status&&!e.message.includes('private'));
 }
 await assert.rejects(bindLifecycleHttpRequest({async query(){throw new Error('connection lost');}},scope,publicId));
});
