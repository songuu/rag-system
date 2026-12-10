import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(s,c,next) { try { return next(s,c); } catch (error) {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s+'.ts',c);
  throw error;
} } });
const { prepareInitialKnowledgeConfig } = await import('./config-initialization.ts');
const { createLegacyKnowledgeConfig } = await import('./legacy-config.ts');
const env = { MODEL_PROVIDER:'ollama', OLLAMA_LLM_MODEL:'local-answer', EMBEDDING_PROVIDER:'ollama',
  OLLAMA_EMBEDDING_MODEL:'nomic-embed-text', RAG_ALLOWED_LLM_MODELS:'local-answer', RAG_ALLOWED_EMBEDDING_MODELS:'nomic-embed-text' };
const scope = { tenantId:'init-tenant', corpusId:'init-corpus' };
const identity = { model:'rag-publication-'+'a'.repeat(64)+':latest', revision:'sha256:'+'b'.repeat(64), dimension:768, indexSchema:'milvus-publication/v1' };
function fixture() {
  const base=createLegacyKnowledgeConfig(env);base.retrieval.topK=2;base.answer.contextTokenBudget=512;
  base.metadata.filter=[{field:'filename',operator:'eq',value:'policy.txt'}];
  const calls=[];
  return { base,calls, options:{env,resolveEmbedding:async input=>{calls.push(input);return {config:{...identity}};}} };
}
test('initialization observes a prepared identity twice without creating aliases or mutating the base',async()=>{
  const f=fixture(),before=structuredClone(f.base);
  const config=await prepareInitialKnowledgeConfig(f.base,scope,f.options);
  assert.deepEqual(f.base,before);assert.equal(config.embedding.provider,'ollama');
  assert.deepEqual(config.embedding,{provider:'ollama',...identity});
  assert.deepEqual(config.metadata,before.metadata);assert.deepEqual(config.retrieval,before.retrieval);
  assert.deepEqual(config.answer,before.answer);assert.equal(config.ingestion.parserRevision,before.ingestion.parserRevision);
  assert.equal(f.calls.length,2);
  for(const call of f.calls){assert.equal(call.allowAliasCreation,false);assert.equal(call.scope.enforceIsolation,true);assert.equal(call.scope.corpusId,scope.corpusId);assert.ok(call.signal instanceof AbortSignal);}
  assert.equal(f.calls[0].model,'nomic-embed-text');assert.equal(f.calls[1].authorizeConfiguredSource,true);
  assert.equal(f.calls[1].model,identity.model);assert.equal(f.calls[1].revision,identity.revision);
});
test('unprepared aliases return an explicit blocker and never trigger another attempt',async()=>{
  const f=fixture();f.options.resolveEmbedding=async input=>{f.calls.push(input);throw Object.assign(Error('PRIVATE_ENDPOINT api_key=secret'),{code:'PUBLICATION_EMBEDDING_ALIAS_UNAVAILABLE'});};
  await assert.rejects(prepareInitialKnowledgeConfig(f.base,scope,f.options),error=>error.code==='KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED'&&!/PRIVATE_|api_key/.test(error.message));
  assert.equal(f.calls.length,1);
});
test('pre-cancelled initialization and denied models cannot observe a provider',async()=>{
  const f=fixture(),cancel=new AbortController();cancel.abort();
  await assert.rejects(prepareInitialKnowledgeConfig(f.base,scope,{...f.options,signal:cancel.signal}));
  assert.equal(f.calls.length,0);
  await assert.rejects(prepareInitialKnowledgeConfig(f.base,scope,{...f.options,env:{...env,RAG_ALLOWED_LLM_MODELS:'different'}}));
  assert.equal(f.calls.length,0);
});
test('identity drift discards the candidate and invalid input cannot reach observation',async()=>{
  const f=fixture();f.options.resolveEmbedding=async input=>{f.calls.push(input);return {config:{...identity,revision:'sha256:'+(f.calls.length===1?'b':'c').repeat(64)}};};
  await assert.rejects(prepareInitialKnowledgeConfig(f.base,scope,f.options));assert.equal(f.calls.length,2);
  f.calls.length=0;await assert.rejects(prepareInitialKnowledgeConfig({...f.base,apiKey:'PRIVATE'},scope,f.options));assert.equal(f.calls.length,0);
});
test('a noncooperative observation is bounded and cannot start a late verification',async()=>{
  const f=fixture();let release;
  f.options.resolveEmbedding=async input=>{f.calls.push(input);return new Promise(resolve=>{release=resolve;});};
  await assert.rejects(prepareInitialKnowledgeConfig(f.base,scope,{...f.options,timeoutMs:20}));
  assert.equal(f.calls.length,1);release({config:{...identity}});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.length,1);
});
test('operator source changes during observation cannot be committed as the old candidate',async()=>{
  const f=fixture(),selected={...env};f.options.env=selected;
  f.options.resolveEmbedding=async input=>{f.calls.push(input);selected.OLLAMA_EMBEDDING_MODEL='changed-source';return {config:{...identity}};};
  await assert.rejects(prepareInitialKnowledgeConfig(f.base,scope,f.options));assert.equal(f.calls.length,1);
});
test('synchronous late observations cannot bypass the total deadline or begin a second verification',async()=>{
  const f=fixture();
  f.options.resolveEmbedding=async input=>{
    f.calls.push(input);const end=performance.now()+30;while(performance.now()<end){/* simulate a noncooperative synchronous port */}
    return {config:{...identity}};
  };
  await assert.rejects(prepareInitialKnowledgeConfig(f.base,scope,{...f.options,timeoutMs:5}));
  assert.ok(f.calls.length<=1,'no verification may start after the deadline');
});
