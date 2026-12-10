import assert from 'node:assert/strict';
import test from 'node:test';
import {createConnectorWorkerEmbeddingFixture} from './connector-worker-embedding-fixture.mjs';

test('worker oracle is loopback-only and implements immutable identity plus bounded fixed vectors',async()=>{
 const f=await createConnectorWorkerEmbeddingFixture();
 try{
  assert.equal(new URL(f.baseUrl).hostname,'127.0.0.1');
  const tags=await (await fetch(f.baseUrl+'/api/tags')).json();assert.equal(tags.models.find(row=>row.name===f.embedding.model).digest,'b'.repeat(64));
  assert.equal((await (await fetch(f.baseUrl+'/api/version')).json()).version,'0.13.0');
  const response=await fetch(f.baseUrl+'/api/embed',{method:'POST',body:JSON.stringify({model:f.embedding.model,input:['Synthetic worker evidence'],truncate:false,options:{num_ctx:8192}})});
  const body=await response.json();assert.equal(body.model,f.embedding.model);assert.equal(body.embeddings.length,1);assert.equal(body.embeddings[0].length,768);assert.ok(body.embeddings[0].every(Number.isFinite));
  assert.deepEqual(f.counts(),{tags:1,version:1,embed:1,unexpected:0});assert.equal(JSON.stringify(f.counts()).includes('Synthetic worker evidence'),false);
  assert.equal((await fetch(f.baseUrl+'/api/copy',{method:'POST'})).status,404);
  assert.equal((await fetch(f.baseUrl+'/api/embed',{method:'POST',body:JSON.stringify({model:'other',input:['x']})})).status,400);
 }finally{await f.close();}
});
test('worker oracle exposes deliberate identity, provider and dimension failures without running a model',async()=>{
 const f=await createConnectorWorkerEmbeddingFixture();
 try{
  f.mode='identity-changed';assert.equal((await (await fetch(f.baseUrl+'/api/tags')).json()).models.find(row=>row.name===f.embedding.model).digest,'d'.repeat(64));
  const request=()=>fetch(f.baseUrl+'/api/embed',{method:'POST',body:JSON.stringify({model:f.embedding.model,input:['fixture'],truncate:false,options:{num_ctx:8192}})});
  f.mode='dimension-mismatch';assert.equal((await (await request()).json()).embeddings[0].length,767);
  f.mode='provider-error';assert.equal((await request()).status,503);
 }finally{await f.close();}
});
