import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';

globalThis.runtimeSecurityCalls = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  globalThis.runtimeSecurityCalls.push('network');
  return Response.json({ models: [] });
};
const modelStub = 'data:text/javascript,' + encodeURIComponent(`
const record = name => globalThis.runtimeSecurityCalls.push(name);
export function getConfigSummary() { record('summary'); return {provider:'openai',llmModel:'test',reasoningModel:'test',reasoningBaseUrl:'https://private.example/v1',fastLlmModel:'test',rerankerModel:'test',baseUrl:'https://private.example/v1',hasApiKey:true,requestPolicy:{timeoutMs:1},reasoningRequestPolicy:{timeoutMs:1}}; }
export function getModelFactory() { record('factory'); return {validateConfig:()=>({valid:true,errors:[]}),getRegisteredModels:()=>[{name:'private-dynamic-model'}],registerModel:()=>record('register'),reloadConfig:()=>record('reload'),clearCache:()=>record('clear-cache')}; }
export function validateModelConfig() { return {valid:true,errors:[]}; }
export function getRegisteredModels() { return [{name:'private-dynamic-model'}]; }
export function registerModel() { record('register'); }
export function reloadModelConfig() { record('reload'); }
export function clearModelFactoryCache() { record('clear-cache'); }
export function getCurrentProvider() { return 'openai'; }
export function getReasoningProvider() { return 'openai'; }
export function createModelRequestTimeoutFetch() { record('transport'); return async()=>{record('network');return Response.json({models:[]});}; }
`);
const embeddingStub = 'data:text/javascript,' + encodeURIComponent(`
const record = name => globalThis.runtimeSecurityCalls.push(name);
export function getEmbeddingConfigSummary(){record('embedding-summary');return {provider:'openai',model:'test',dimension:3,baseUrl:'https://private.example/embedding',hasApiKey:true};}
export function validateEmbeddingConfig(){return {valid:true,errors:[]};}
export function reloadEmbeddingConfig(){record('embedding-reload');}
export function createEmbeddingModel(){record('embedding-model');return {embedQuery:async()=>[1,2,3],embedDocuments:async()=>[[1,2,3]]};}
export function getEmbeddingDimension(){return 3;}
export function getEmbeddingProvider(){return 'openai';}
export function getAvailableEmbeddingModels(){return [];}
export function resolveEmbeddingModelDimension(){return 3;}
export function getEmbeddingFactory(){record('embedding-factory');return {getProvider:()=>'openai',getAvailableModels:()=>[]};}
export const SILICONFLOW_MODELS={}, OLLAMA_EMBEDDING_MODELS={}, OPENAI_EMBEDDING_MODELS={};
`);
const oidcRuntimeStub = 'data:text/javascript,' + encodeURIComponent(`
export async function resolveOidcRagContext(_request, options) { return {...globalThis.oidcManagementContext,requestId:options.requestId}; }
`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './auth-runtime' && context.parentURL?.endsWith('/security/request-context.ts')) return {url:oidcRuntimeStub,shortCircuit:true};
    if (specifier === '@/lib/model-config' || specifier === '@/lib/model-config-env') return {url:modelStub,shortCircuit:true};
    if (specifier === '@/lib/embedding-config' || specifier === '@/lib/embedding-config-env') return {url:embeddingStub,shortCircuit:true};
    if (specifier === 'next/server') return nextResolve('next/server.js', context);
    if (specifier.startsWith('@/')) return nextResolve(pathToFileURL(path.resolve('src', specifier.slice(2)+'.ts')).href, context);
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const target = new URL(specifier+'.ts', context.parentURL);
      if (existsSync(target)) return nextResolve(target.href,context);
    }
    return nextResolve(specifier, context);
  },
});
const routes = [
  ['model-config', await import('./model-config/route.ts'), ['register','unregister','reload','clear-cache']],
  ['embedding-config', await import('./embedding-config/route.ts'), ['reload','test','batch-test']],
  ['ollama/models', await import('./ollama/models/route.ts'), ['pull','delete','validate']],
];
const originalEnv = {...process.env};
after(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env,originalEnv);
});
function configure(role) {
  Object.assign(process.env,{NODE_ENV:'production',RAG_ACCESS_MODE:'single-tenant-token',
    RAG_SINGLE_TENANT_TOKEN:'fixture-management-secret',RAG_DEFAULT_TENANT_ID:'fixture-tenant',
    RAG_DEFAULT_CORPUS_ID:'fixture-corpus',RAG_SINGLE_TENANT_ROLE:role});
  globalThis.runtimeSecurityCalls.length=0;
}
function request(route, token, body) {
  const headers = new Headers({'x-request-id':'management-fixture'});
  if (token) headers.set('authorization','Bearer '+token);
  let bodyReads=0;
  return {url:'http://localhost/api/'+route,headers,
    json:async()=>{bodyReads++;return body;},get bodyReads(){return bodyReads;}};
}
for (const [route, handlers, actions] of routes) {
  for (const role of ['viewer','member']) for (const action of actions) {
    test(route+' denies '+role+' '+action+' before body or provider work', async()=>{
      configure(role);
      const req=request(route,'fixture-management-secret',{action,modelName:'test'});
      const response=await handlers.POST(req);
      assert.equal(response.status,403);
      assert.equal((await response.json()).error.code,'RAG_CAPABILITY_FORBIDDEN');
      assert.equal(req.bodyReads,0);
      assert.deepEqual(globalThis.runtimeSecurityCalls,[]);
      assert.equal(response.headers.get('cache-control'),'no-store');
    });
  }
  for (const [token,status] of [[undefined,401],['invalid',401]]) {
    test(route+' rejects missing/invalid credential '+String(token), async()=>{
      configure('owner');
      const req=request(route,token,{action:actions[0]});
      const response=await handlers.POST(req);
      assert.equal(response.status,status);
      assert.equal(req.bodyReads,0);
      assert.deepEqual(globalThis.runtimeSecurityCalls,[]);
    });
    test(route+' authenticates read access '+String(token), async()=>{
      configure('owner');
      const response=await handlers.GET(request(route,token));
      assert.equal(response.status,status);
      assert.deepEqual(globalThis.runtimeSecurityCalls,[]);
    });
  }
  test(route+' fails closed in production local-dev mode', async()=>{
    configure('owner');process.env.RAG_ACCESS_MODE='local-dev';
    const req=request(route,undefined,{action:actions[0]});
    assert.equal((await handlers.POST(req)).status,503);
    assert.equal(req.bodyReads,0);
    assert.deepEqual(globalThis.runtimeSecurityCalls,[]);
  });
  test(route+' viewer can read safe model selection data', async()=>{
    configure('viewer');
    const response=await handlers.GET(request(route,'fixture-management-secret'));
    assert.equal(response.status,200);
    const serialized=JSON.stringify(await response.json());
    assert.ok(!serialized.includes('private.example'),serialized);
    assert.ok(!serialized.includes('fixture-management-secret'));
    assert.equal(response.headers.get('cache-control'),'no-store');
  });
  for (const role of ['admin', 'owner']) test(route+' OIDC '+role+' cannot read runtime details without instance privilege', async()=>{
    configure(role);
    process.env.RAG_ACCESS_MODE='oidc';
    globalThis.oidcManagementContext={actorId:'principal-a',tenantId:'fixture-tenant',corpusId:'fixture-corpus',role,accessMode:'oidc',enforceIsolation:true,runtimeAdministrator:false};
    const response=await handlers.GET(request(route));
    assert.equal(response.status,200);
    const serialized=JSON.stringify(await response.json());
    assert.equal(serialized.includes('private.example'),false,serialized);
    assert.equal(serialized.includes('private-dynamic-model'),false,serialized);
  });
}
for (const role of ['owner','admin']) test(role+' retains authorized runtime management',async()=>{
  configure(role);
  const response=await routes[0][1].POST(request('model-config','fixture-management-secret',{action:'clear-cache'}));
  assert.equal(response.status,200);
  assert.ok(globalThis.runtimeSecurityCalls.includes('clear-cache'));
  const embedded=await routes[1][1].POST(request('embedding-config','fixture-management-secret',{action:'test',text:'fixture'}));
  assert.equal(embedded.status,200);
  assert.ok(globalThis.runtimeSecurityCalls.includes('embedding-model'));
});
