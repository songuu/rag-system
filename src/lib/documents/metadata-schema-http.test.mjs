import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {createMetadataSchemaHandler}=await import('./metadata-schema-http.ts');
const {RagSecurityError}=await import('../security/request-context.ts');
test('schema GET authenticates first and exposes only authorized metadata projection',async()=>{
  const calls=[];
  const handler=createMetadataSchemaHandler({enabled:()=>true,authenticate:async(req,options)=>{calls.push(options.capability);return {tenantId:'allowed',corpusId:'only'};},resolveKnowledge:async scope=>{calls.push(scope);return {scope,source:'active',revision:'2',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64),config:{metadata:{fields:[{name:'department',type:'string',required:true}],filter:[{field:'approved',operator:'eq',value:true}]},answer:{secret:'must not leak'}}};}});
  const response=await handler(new Request('http://local/api/documents/metadata-schema'));
  const body=await response.json();assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(calls,['query',{tenantId:'allowed',corpusId:'only'}]);assert.equal(body.defaultFilterCount,1);assert.equal(body.fields[0].name,'department');
  assert.equal(JSON.stringify(body).includes('must not leak'),false);assert.equal(JSON.stringify(body).includes('approved'),false);
  assert.equal((await handler(new Request('http://local/api/documents/metadata-schema?corpusId=other'))).status,400);
});
test('schema GET fails closed and legacy mode never reads configuration',async()=>{
  let reads=0;
  const deps={authenticate:async()=>({tenantId:'t',corpusId:'c'}),resolveKnowledge:async()=>{reads++;throw new Error('private database error');}};
  const unavailable=await createMetadataSchemaHandler({...deps,enabled:()=>true})(new Request('http://local'));
  assert.equal(unavailable.status,503);assert.equal((await unavailable.text()).includes('private database'),false);
  assert.deepEqual(await (await createMetadataSchemaHandler({...deps,enabled:()=>false})(new Request('http://local'))).json(),{success:true,enabled:false});assert.equal(reads,1);
  const denied=await createMetadataSchemaHandler({...deps,enabled:()=>true,authenticate:async()=>{throw new RagSecurityError({code:'RAG_CORPUS_FORBIDDEN',status:404,message:'unavailable',requestId:'test'});}})(new Request('http://local'));
  assert.equal(denied.status,404);assert.equal(reads,1);
});
