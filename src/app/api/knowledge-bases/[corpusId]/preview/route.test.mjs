import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){
  if(s==='@/lib/documents/publication-preview-http')return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(`export async function handlePublicationPreview(request,corpusId){globalThis.knowledgePreviewCalls.push({request,corpusId});return Response.json({scope:corpusId});}`)};
  return n(s,c);
}});
const {POST,runtime,dynamic}=await import('./route.ts');
test('knowledge-base preview awaits the installed Next params contract and delegates the exact Request',async()=>{
  globalThis.knowledgePreviewCalls=[];let release;
  const params=new Promise(resolve=>{release=resolve;});
  const request=new Request('http://localhost/api/knowledge-bases/selected/preview',{method:'POST'});
  Object.defineProperty(request,'body',{get(){assert.fail('Wrapper must not read source content.');}});
  const pending=POST(request,{params});assert.equal(globalThis.knowledgePreviewCalls.length,0);
  release({corpusId:'selected'});const response=await pending;
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{scope:'selected'});
  assert.equal(globalThis.knowledgePreviewCalls.length,1);assert.equal(globalThis.knowledgePreviewCalls[0].request,request);
  assert.equal(globalThis.knowledgePreviewCalls[0].corpusId,'selected');assert.equal(runtime,'nodejs');assert.equal(dynamic,'force-dynamic');
});
