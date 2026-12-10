import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-provider-dispatch.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
function operation(){const plan=f.plan(),shard=plan.shards.find(x=>x.chunkCount);const value={profile:'corpus-provider-operation/v1',requestId:plan.requestId,tenantId:plan.tenantId,corpusId:plan.corpusId,
  buildFence:plan.buildFence,attemptId:plan.attemptId,shardId:shard.shardId,provider:'milvus',operationId:shard.milvus.operationId,physicalGeneration:shard.physicalGeneration,
  planDigest:plan.planDigest,snapshotDigest:plan.snapshotDigest,indexFingerprint:plan.indexFingerprint,reservedName:shard.milvus.reservedName,backendId:f.id(80),backendIdentity:'local-backend',
  resourceId:null,publisherPinId:null,state:'open',expectedRowCount:shard.chunkCount,acknowledgedRows:0,lastSequence:0,lastAcknowledgedSequence:0,lastPosition:null,
  observationCount:0,latestObservation:null,sealed:false,rootActivationAllowed:false,physicalDeletionAuthorized:false};return {...value,ownerMarker:p.corpusProviderOwnerMarker(value)};}
test('dispatch operation parser binds sealed plan and returns a detached token-free closed receipt',()=>{
  const value=operation(),parsed=p.parseCorpusProviderOperation(value,{scope:f.scope,requestId:f.requestId,fence:'1',shardId:value.shardId,provider:'milvus',plan:f.plan()});
  assert.deepEqual(parsed,value);assert.equal(Object.isFrozen(parsed),true);
  for(const patch of [{ownerToken:f.token},{state:'sealed'},{ownerMarker:f.sha('f')},{physicalDeletionAuthorized:true},{buildFence:'01'},{backendId:'bad'},{resourceId:'0'}])assert.throws(()=>p.parseCorpusProviderOperation({...value,...patch}));
});
test('step receipt enforces acknowledged fields and insert positions without coercion',()=>{
  const op=operation(),step={profile:'corpus-provider-step/v1',operationId:op.operationId,sequence:1,kind:'create',commandDigest:f.sha('a'),state:'started',rowCount:0,encodedBytes:300,first:null,last:null,sourceBatchDigest:null,resourceId:null,acknowledgementDigest:null};
  assert.deepEqual(p.parseCorpusProviderStep(step,op),step);
  for(const patch of [{kind:'delete'},{sequence:'1'},{encodedBytes:0},{encodedBytes:1048577},{first:{documentId:'x',chunkIndex:0}},{state:'acknowledged'},{state:['started']},{state:{toString:()=> 'started'}},{resourceId:'12'}])assert.throws(()=>p.parseCorpusProviderStep({...step,...patch},op));
});
test('strict safe data copy rejects accessors, proxies, sparse arrays and recursive objects before invoking them',()=>{
  let reads=0;const accessor={get secret(){reads++;return f.token;}};
  for(const value of [accessor,new Proxy({},{}),[,,],(()=>{const x={};x.self=x;return x;})()])assert.throws(()=>p.copyCorpusDispatchData(value));
  assert.equal(reads,0);assert.throws(()=>p.copyCorpusDispatchData({text:'x'.repeat(1048577)}));
});
test('command row cardinality fails before processing oversized or non-array rows',()=>{
  const binding=p.corpusProviderBinding(operation());
  for(const rows of [Array(65).fill({}),{},null,'rows'])assert.throws(()=>p.createCorpusProviderCommand({binding,sequence:1,kind:'insert',rows},50));
});
