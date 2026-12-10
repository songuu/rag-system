import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
const realConfigResolver=new URL('../../../../../lib/knowledge/config-resolver.ts',import.meta.url).href;
const realPreviewHandler=new URL('../../../../../lib/documents/publication-preview-http.ts',import.meta.url).href;
const helperMocks={
  '../security/request-context':'@/lib/security/request-context',
  '../security/request-validation':'@/lib/security/request-validation',
  './publication-upload':'@/lib/documents/publication-upload',
  '../security/error-redaction':'@/lib/security/error-redaction',
  '../knowledge/config-resolver':'@/lib/knowledge/config-resolver',
};
const mocks={
  '@/lib/security/request-context':`export class RagSecurityError extends Error{status=403;toResponseBody(){return {error:{code:'FORBIDDEN'}};}} export async function resolveRagSecurityContext(r,o){globalThis.previewCalls.push(['auth',o]);if(globalThis.previewDenied)throw new RagSecurityError();return {tenantId:'preview-tenant',corpusId:'preview-corpus'};}`,
  '@/lib/security/request-validation':`export class RequestValidationError extends Error{} export async function readJsonObjectWithLimit(r,n){globalThis.previewCalls.push(['body',n]);return r.json();}`,
  '@/lib/documents/publication-upload':`export async function previewUploadedPublication(input,signal,timeout,knowledge){globalThis.previewCalls.push(['preview',input,signal.aborted,timeout,knowledge.source]);return {chunkHash:'hash',chunks:[]};}`,
  '@/lib/security/error-redaction':`export function createStableErrorLog(){return {};}`,
  '@/lib/knowledge/config-resolver':`import { resolveKnowledgeConfig as resolve } from ${JSON.stringify(realConfigResolver)};
    export { assertKnowledgeConfigPrecondition } from ${JSON.stringify(realConfigResolver)};
    export async function resolveKnowledgeConfig(scope){globalThis.previewCalls.push(['configuration',scope]);
      return resolve(scope,{store:{getState:async()=>{if(globalThis.previewConfigurationUnavailable)throw new Error('Private database failure');return {version:'0',draft:null,active:null};}},env:{}});}`,
};
registerHooks({resolve(s,c,n){
  if(s==='@/lib/documents/publication-preview-http')return n(realPreviewHandler,c);
  if(c.parentURL===realPreviewHandler&&helperMocks[s])return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mocks[helperMocks[s]])};
  if(mocks[s])return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mocks[s])};
  try{return n(s==='next/server'?'next/server.js':s,c);}catch(error){if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(s))return n(s+'.ts',c);throw error;}}});
const {POST}=await import('./route.ts');
const request=()=>new Request('http://localhost/api/documents/publications/preview',{method:'POST',body:JSON.stringify({filename:'a.txt'})});
test('preview requires ingest before reading content and never caches source text',async()=>{
  globalThis.previewDenied=false;globalThis.previewConfigurationUnavailable=false;globalThis.previewCalls=[];
  const result=await POST(request());assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store');
  assert.equal(globalThis.previewCalls[0][1].capability,'ingest');assert.equal(globalThis.previewCalls[1][0],'configuration');
  assert.deepEqual(globalThis.previewCalls[1][1],{tenantId:'preview-tenant',corpusId:'preview-corpus'});
  assert.equal(globalThis.previewCalls[2][0],'body');assert.equal(globalThis.previewCalls[3][4],'legacy');
  assert.equal((await result.json()).chunkHash,'hash');
});

test('unavailable configuration fails before parsing the source or invoking preview',async()=>{
  globalThis.previewDenied=false;globalThis.previewConfigurationUnavailable=true;globalThis.previewCalls=[];
  const result=await POST(request());assert.equal(result.status,503);
  assert.deepEqual(globalThis.previewCalls.map(call=>call[0]),['auth','configuration']);
  assert.doesNotMatch(await result.text(),/Private database/);
  globalThis.previewConfigurationUnavailable=false;
});
test('denied preview never parses a body or invokes a provider',async()=>{
  globalThis.previewDenied=true;globalThis.previewCalls=[];
  assert.equal((await POST(request())).status,403);assert.equal(globalThis.previewCalls.length,1);
});
