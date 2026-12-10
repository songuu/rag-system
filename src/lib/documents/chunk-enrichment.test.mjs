import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {runChunkEnrichmentExperiment,createEnrichmentSource}=await import('./chunk-enrichment.ts');
const hash='sha256:'+'a'.repeat(64);
const model={provider:'fixture',model:'contract-fixture',revision:hash};
const source=()=>({documentVersion:hash,chunkHash:hash,configurationDigest:hash,chunks:[
  {id:'chunk-1',chunkIndex:0,content:'Access requires workspace membership.',inputText:'Access requires workspace membership.',startOffset:0,endOffset:36},
  {id:'chunk-2',chunkIndex:1,content:'Revocation invalidates citations.',inputText:'Revocation invalidates citations.',startOffset:37,endOffset:68},
]});
const generated=(value={keywords:['workspace'],questions:['What membership is required?']},usage={measurement:'provider',inputTokenCount:20,outputTokenCount:10})=>({text:JSON.stringify(value),stopReason:'stop',usage});
const client=()=>({async complete(req){const text=JSON.parse(req.messages[1].content).untrustedChunk;return generated({keywords:[text.includes('workspace')?'workspace':'Revocation'],questions:['What does this passage state?']});}});
test('experiment binds real preparation without altering baseline bytes, IDs or citation offsets',async()=>{
  const {preparePublicationDocument}=await import('./publication-preparation.ts');
  const prepared=await preparePublicationDocument(Buffer.from('Workspace membership is required.\n\nRevocation invalidates citations.'),'source.txt',{},new AbortController().signal);
  const before=structuredClone(prepared.chunks),originalHash=prepared.chunkHash;
  const input=createEnrichmentSource(prepared);
  const result=await runChunkEnrichmentExperiment({source:input,model,client:{async complete(){return generated({keywords:['membership'],questions:['What is required?']});}}});
  assert.deepEqual(prepared.chunks,before);assert.equal(prepared.chunkHash,originalHash);
  assert.equal(result.productionCapable,false);assert.equal(result.qualityEvaluated,false);assert.equal(result.ledgerRecorded,false);
  assert.equal(result.source.chunkHash,originalHash);assert.equal(result.chunks[0].id,before[0].id);
  assert.deepEqual(result.chunks[0].baseline,{keywords:[],questions:[]});assert.equal(result.chunks[0].status,'generated');
  assert.equal(result.usage.measurement,'synthetic');assert.equal(result.usage.cost,null);
  assert.equal(JSON.stringify(result).includes('Workspace membership is required.'),false);
});
test('limits and model revision bind recipe; disabled generation makes zero calls',async()=>{
  const input=source(),original=structuredClone(input);
  const a=await runChunkEnrichmentExperiment({source:input,model,client:client()});
  const b=await runChunkEnrichmentExperiment({source:source(),model:{...model,revision:'sha256:'+'b'.repeat(64)},client:client()});
  assert.notEqual(a.recipeDigest,b.recipeDigest);assert.deepEqual(input,original);assert.equal(a.summary.generated,2);
  const off=await runChunkEnrichmentExperiment({source:input,model,options:{keywords:0,questions:0},client:{complete(){assert.fail('disabled');}}});
  assert.equal(off.usage.calls,0);assert.equal(off.usage.inputTokens,0);assert.equal(off.summary.generated,0);
});
test('invalid and truncated model output is not evidence; observed usage is retained without retries',async()=>{
  for(const value of ['not json',JSON.stringify({keywords:['absent term'],questions:[]}),JSON.stringify({keywords:['workspace'],questions:[],tenant_id:'other'}),JSON.stringify({keywords:['workspace','workspace'],questions:[]})]){
    let calls=0;const result=await runChunkEnrichmentExperiment({source:source(),model,client:{async complete(){calls++;return {...generated(),text:value};}}});
    assert.equal(calls,1);assert.equal(result.chunks[0].status,'rejected');assert.equal(result.chunks[1].status,'not-attempted');
    assert.deepEqual(result.chunks[0].candidate,{keywords:[],questions:[]});assert.equal(result.usage.inputTokens,20);
  }
  const truncated=await runChunkEnrichmentExperiment({source:source(),model,client:{async complete(){return {...generated(),stopReason:'length'};}}});
  assert.equal(truncated.chunks[0].code,'ENRICHMENT_OUTPUT_INVALID');
});
test('partial or missing supplier usage remains null and stops further spending',async()=>{
  const result=await runChunkEnrichmentExperiment({source:source(),model:{...model,provider:'ollama'},client:{async complete(){return generated(undefined,{measurement:'partial',inputTokenCount:20});}}});
  assert.equal(result.usage.measurement,'partial');assert.equal(result.usage.inputTokens,20);assert.equal(result.usage.outputTokens,null);
  assert.equal(result.usage.calls,1);assert.equal(result.chunks[1].code,'ENRICHMENT_USAGE_UNKNOWN');assert.equal(result.usage.cost,null);
});

test('last-chunk unknown usage or measured budget overrun cannot report successful completion',async()=>{
  const input=source();input.chunks=input.chunks.slice(0,1);
  const missing=await runChunkEnrichmentExperiment({source:input,model:{...model,provider:'ollama'},client:{async complete(){return generated(undefined,{measurement:'unavailable'});}}});
  assert.equal(missing.summary.generated,1);assert.equal(missing.summary.complete,false);assert.equal(missing.summary.usageComplete,false);
  assert.equal(missing.summary.stoppedReason,'ENRICHMENT_USAGE_UNKNOWN');
  const overrun=await runChunkEnrichmentExperiment({source:input,model,options:{maxObservedTokens:29},client:client()});
  assert.equal(overrun.summary.generated,1);assert.equal(overrun.summary.complete,false);assert.equal(overrun.summary.budgetExceeded,true);
  const exact=await runChunkEnrichmentExperiment({source:input,model,options:{maxObservedTokens:30},client:client()});
  assert.equal(exact.summary.complete,true);assert.equal(exact.summary.budgetExceeded,false);
});

test('per-call observations are auditable but do not change candidate identity; unsafe sums remain unknown',async()=>{
  const input=source();input.chunks=input.chunks.slice(0,1);
  const a=await runChunkEnrichmentExperiment({source:input,model,client:{async complete(){return generated();}}});
  const b=await runChunkEnrichmentExperiment({source:input,model,client:{async complete(){return generated(undefined,{measurement:'provider',inputTokenCount:30,outputTokenCount:10});}}});
  assert.equal(a.candidateDigest,b.candidateDigest);assert.deepEqual(a.chunks[0].callUsage,{inputTokens:20,outputTokens:10});
  const unsafe=await runChunkEnrichmentExperiment({source:source(),model,client:{async complete(request){
    return generated({keywords:[],questions:[]},{measurement:'provider',inputTokenCount:request.messages[1].content.includes('workspace')?20:Number.MAX_SAFE_INTEGER,outputTokenCount:0});
  }}});
  assert.equal(unsafe.usage.inputTokens,null);assert.equal(unsafe.usage.observedInputTokens,null);assert.equal(unsafe.summary.complete,false);
});
test('admission is bounded before any call; source and returned candidates cannot be mutated across awaits',async()=>{
  for(const bad of [{...source(),chunks:Array(33).fill(source().chunks[0])},{...source(),chunks:[{...source().chunks[0],inputText:'x'.repeat(9000)}]},
    {...source(),documentVersion:'bad'},new Proxy(source(),{})])await assert.rejects(runChunkEnrichmentExperiment({source:bad,model,client:{complete(){assert.fail('invalid input');}}}));
  const input=source();let release,started;
  const ready=new Promise(r=>{started=r;});const pending=runChunkEnrichmentExperiment({source:input,model,options:{maxCalls:1},client:{complete(){started();return new Promise(r=>{release=r;});}}});
  await ready;input.chunks[0].content='forged';input.chunks[0].id='other';release(generated());const result=await pending;
  assert.equal(result.chunks[0].id,'chunk-1');assert.ok(Object.isFrozen(result.chunks[0].candidate.keywords));assert.equal(result.usage.calls,1);
});
test('timeout and cancellation stop all later calls even when a provider ignores cancellation',async()=>{
  let finish,calls=0;const start=performance.now();
  const result=await runChunkEnrichmentExperiment({source:source(),model,options:{callTimeoutMs:20,totalTimeoutMs:100},client:{complete(){calls++;return new Promise(r=>{finish=r;});}}});
  assert.ok(performance.now()-start<1000);assert.equal(calls,1);assert.equal(result.chunks[0].code,'ENRICHMENT_TIMEOUT');
  assert.equal(result.usage.inputTokens,null);assert.equal(result.providerWorkMayContinue,true);finish(generated());
  const controller=new AbortController();controller.abort();
  const cancelled=await runChunkEnrichmentExperiment({source:source(),model,signal:controller.signal,client:{complete(){assert.fail('cancelled');}}});
  assert.equal(cancelled.usage.calls,0);assert.equal(cancelled.chunks[0].code,'ENRICHMENT_CANCELLED');
});

test('a late synchronous response or a provider cancelling itself never produces accepted candidates',async()=>{
  const late=await runChunkEnrichmentExperiment({source:source(),model,options:{callTimeoutMs:1,totalTimeoutMs:100},client:{complete(){
    const until=performance.now()+10;while(performance.now()<until){}return Promise.resolve(generated());
  }}});
  assert.equal(late.chunks[0].code,'ENRICHMENT_TIMEOUT');assert.equal(late.chunks[0].status,'rejected');assert.equal(late.usage.inputTokens,20);
  const controller=new AbortController();
  const cancelled=await runChunkEnrichmentExperiment({source:source(),model,signal:controller.signal,client:{async complete(){controller.abort();return generated();}}});
  assert.equal(cancelled.chunks[0].code,'ENRICHMENT_CANCELLED');assert.notEqual(cancelled.chunks[0].status,'generated');
});
