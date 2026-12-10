import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;
}}});
const {captureSearchDebugContext,projectSearchDebugSnapshot}=await import('./search-debug-state.ts');
const scope=()=>({mode:'oidc',principalId:'user-a',tenantId:'tenant',corpusId:'corpus-a'});
const configuration=(overrides={})=>({source:'active',revision:'1',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64),...overrides});
const context=(overrides={})=>captureSearchDebugContext({scope:scope(),sequence:1,configuration:configuration(),startedAt:'2026-11-30T00:00:00.000Z',...overrides});
const payload=(overrides={})=>({success:true,requestId:'trace-local:1',strategy:'hybrid',knowledgeConfig:configuration(),results:[],...overrides});
const project=(body=payload(),options={},captured=context())=>projectSearchDebugSnapshot(captured,body,{status:'success',httpStatus:200,finishedAt:'2026-11-30T00:00:01.000Z',...options});
const stage=(overrides={})=>({stage:'dense',status:'completed',scoreKind:'cosine',totalCount:2,retainedCount:1,omittedCount:0,candidates:[{documentId:'PRIVATE-DOC',chunkId:'PRIVATE-CHUNK',content:'PRIVATE-SNIPPET'}],...overrides});

test('context captures only immutable principal/corpus/configuration/sequence identity',()=>{
  const selected=scope(),identity=configuration();const captured=context({scope:selected,configuration:identity});selected.corpusId='changed';identity.revision='2';
  assert.equal(captured.scope.corpusId,'corpus-a');assert.equal(captured.configuration.revision,'1');
  for(const value of [captured,captured.scope,captured.configuration])assert.equal(Object.isFrozen(value),true);
  for(const input of [{sequence:0},{sequence:1.5},{startedAt:'invalid'},{startedAt:'Mon Nov 30 2026 00:00:00 GMT+0000 (PRIVATE)'},{startedAt:'2026-02-30T00:00:00.000Z'},{scope:{...scope(),mode:['oidc']}},{scope:{...scope(),principalId:null}},{configuration:configuration({source:['active']})},{configuration:configuration({revision:'01'})},{configuration:configuration({configDigest:'secret'})},{configuration:configuration({source:'legacy',revision:'1'})}])assert.throws(()=>context(input),/调试|快照|范围|配置/);
});

test('legacy contexts preserve unknown principal and configuration without fabricating proof',()=>{
  const captured=context({scope:{mode:'legacy',principalId:null,tenantId:null,corpusId:null},configuration:null});
  const observed=project({success:true,results:[]},{},captured);
  assert.equal(observed.context.scope.principalId,null);assert.equal(observed.configuration,null);assert.equal(observed.configurationMatches,null);assert.equal(observed.resultCount,0);
});

test('missing diagnostic and elapsed fields are unknown while an explicit zero is retained',()=>{
  const empty=project();assert.equal(empty.elapsedMs,null);assert.equal(empty.diagnostics.denseCandidateCount,null);assert.equal(empty.diagnostics.thresholdRejectedCount,null);
  const zero=project(payload({elapsedMs:0,diagnostics:{status:'published-view',mode:'unified',denseCandidateCount:0,lexicalCandidateCount:0,fusedCandidateCount:0,rerank:{threshold:{rejectedCount:0}}}}));
  assert.equal(zero.elapsedMs,0);assert.equal(zero.diagnostics.denseCandidateCount,0);assert.equal(zero.diagnostics.lexicalCandidateCount,0);assert.equal(zero.diagnostics.fusedCandidateCount,0);assert.equal(zero.diagnostics.thresholdRejectedCount,0);
});

test('canonical server request IDs are not restricted to UUIDs and unsafe values are discarded',()=>{
  assert.equal(project().requestId,'trace-local:1');
  for(const requestId of [['trace-local:1'],'x'.repeat(129),'bad\nvalue','<private>'])assert.equal(project(payload({requestId})).requestId,null);
});

test('successful responses must match the expected complete configuration identity',()=>{
  assert.equal(project().configurationMatches,true);
  for(const knowledgeConfig of [undefined,null,configuration({revision:'2'}),configuration({indexFingerprint:'sha256:'+'c'.repeat(64)}),configuration({source:'legacy',revision:null})]){
    const snapshot=project(payload({knowledgeConfig}));assert.equal(snapshot.configurationMatches,false);assert.equal(snapshot.status,'failed');assert.equal(snapshot.clientFailure,'configuration-mismatch');
  }
});

test('transport, cancellation and timeout do not invent a configuration mismatch without a response',()=>{
  for(const status of ['failed','cancelled','timeout']){
    const snapshot=project(null,{status,httpStatus:null,clientFailure:status==='failed'?'transport':null});
    assert.equal(snapshot.status,status);assert.equal(snapshot.configurationMatches,null);assert.equal(snapshot.requestId,null);assert.equal(snapshot.resultCount,null);assert.equal(snapshot.elapsedMs,null);
    assert.equal(snapshot.clientFailure,status==='failed'?'transport':null);
  }
});

test('server failure codes survive only the safe scalar projection and no raw error message is retained',()=>{
  const snapshot=project({success:false,requestId:'failure:1',error:{code:'SEARCH_UNAVAILABLE',message:'PRIVATE-ERROR'},diagnostics:{failureCode:'OTHER_SAFE_CODE'}},{status:'failed',httpStatus:503});
  assert.equal(snapshot.diagnostics.failureCode,'SEARCH_UNAVAILABLE');assert.equal(snapshot.httpStatus,503);assert.equal(snapshot.configurationMatches,null);assert.equal(snapshot.clientFailure,null);
  assert.equal(JSON.stringify(snapshot).includes('PRIVATE-ERROR'),false);
  for(const code of ['raw private message','X'.repeat(81),['SEARCH_UNAVAILABLE']])assert.equal(project({success:false,error:{code}},{status:'failed',httpStatus:503}).diagnostics.failureCode,null);
});

test('diagnostic enums and numeric bounds reject array coercion, infinity and numeric strings',()=>{
  const snapshot=project(payload({strategy:['hybrid'],elapsedMs:'0',diagnostics:{status:['published-view'],mode:['unified'],denseCandidateCount:'0',lexicalCandidateCount:-1,fusedCandidateCount:Infinity,policyDigest:'sha256:short',retrievalPolicy:{fusion:{mode:['rrf']},threshold:{stage:['dense'],value:0.2}}}}));
  assert.equal(snapshot.strategy,null);assert.equal(snapshot.elapsedMs,null);
  for(const field of ['status','mode','denseCandidateCount','lexicalCandidateCount','fusedCandidateCount','policyDigest','fusionMode','threshold'])assert.equal(snapshot.diagnostics[field],null,field);
  assert.equal(project(payload({diagnostics:{denseCandidateCount:1_000_001}})).diagnostics.denseCandidateCount,null);
});

test('real fusion/threshold fields retain their own score semantics',()=>{
  const observed=project(payload({elapsedMs:10.5,diagnostics:{status:'degraded',mode:'active',policyDigest:'sha256:'+'f'.repeat(64),failureCode:'LEXICAL_UNAVAILABLE',retrievalPolicy:{fusion:{mode:'weighted'},threshold:{stage:'dense',value:-0.5}},rerank:{threshold:{rejectedCount:2}}}}));
  assert.equal(observed.diagnostics.fusionMode,'weighted');assert.deepEqual(observed.diagnostics.threshold,{stage:'dense',value:-0.5});assert.equal(observed.diagnostics.failureCode,'LEXICAL_UNAVAILABLE');assert.equal(observed.elapsedMs,10.5);
  assert.deepEqual(project(payload({diagnostics:{retrievalPolicy:{threshold:{stage:'rerank',value:-9.25}}}})).diagnostics.threshold,{stage:'rerank',value:-9.25});
});

test('stage projection retains bounded summaries, never candidate identity or payload',()=>{
  const observed=project(payload({query:'PRIVATE-QUERY',authorization:'PRIVATE-CREDENTIAL',results:[{snippet:'PRIVATE-SNIPPET'}],diagnostics:{candidateStages:[stage()],providerBody:{secret:'PRIVATE-BODY'}}}));
  assert.equal(observed.resultCount,1);assert.equal(observed.stages.length,1);assert.equal(observed.stages[0].stage,'dense');assert.equal(observed.stages[0].retainedCount,1);
  const text=JSON.stringify(observed);for(const value of ['PRIVATE-QUERY','PRIVATE-CREDENTIAL','PRIVATE-SNIPPET','PRIVATE-DOC','PRIVATE-CHUNK','PRIVATE-BODY','candidates','providerBody','authorization'])assert.equal(text.includes(value),false,value);
  assert.ok(new TextEncoder().encode(text).byteLength<16*1024);
});

test('stage list bounds, uniqueness and canonical enum failures cannot manufacture a stage',()=>{
  for(const candidateStages of [[stage(),stage()],Array(7).fill(stage()),[stage({stage:['dense']})],[stage({status:['completed']})],[stage({scoreKind:['cosine']})]])assert.deepEqual(project(payload({diagnostics:{candidateStages}})).stages,[]);
  const count=project(payload({diagnostics:{candidateStages:[stage({totalCount:1,retainedCount:2,omittedCount:2})]}})).stages[0];
  assert.equal(count.totalCount,1);assert.equal(count.retainedCount,null);assert.equal(count.omittedCount,null);
});

test('stage and configuration projections are deeply frozen and not aliases of the input',()=>{
  const body=payload({diagnostics:{retrievalPolicy:{threshold:{stage:'dense',value:0.4}},candidateStages:[stage()]}});const observed=project(body);
  body.knowledgeConfig.revision='2';body.diagnostics.candidateStages[0].totalCount=99;body.diagnostics.retrievalPolicy.threshold.value=0.8;
  assert.equal(observed.configuration.revision,'1');assert.equal(observed.stages[0].totalCount,2);assert.equal(observed.diagnostics.threshold.value,0.4);
  for(const value of [observed,observed.configuration,observed.diagnostics,observed.diagnostics.threshold,observed.stages,observed.stages[0]])assert.equal(Object.isFrozen(value),true);
});

test('extra cyclic data and accessors are not walked or invoked by the safe projection',()=>{
  let reads=0;const body=payload();body.privateCycle=body;Object.defineProperty(body,'query',{get(){reads++;throw Error('PRIVATE');},enumerable:true});
  body.diagnostics={};Object.defineProperty(body.diagnostics,'denseCandidateCount',{get(){reads++;return 8;},enumerable:true});
  const observed=project(body);assert.equal(reads,0);assert.equal(observed.diagnostics.denseCandidateCount,null);assert.doesNotThrow(()=>JSON.stringify(observed));
  const selected=scope();Object.defineProperty(selected,'principalId',{get(){reads++;return 'user-a';},enumerable:true});assert.throws(()=>context({scope:selected}));assert.equal(reads,0);
});

test('invalid projection options fail with fixed context instead of leaking arbitrary data',()=>{
  for(const options of [{status:['success']},{httpStatus:0},{httpStatus:999},{finishedAt:'PRIVATE-ERROR'},{clientFailure:'PRIVATE-ERROR'}])assert.throws(()=>project(payload(),options),error=>!error.message.includes('PRIVATE-ERROR'));
});
