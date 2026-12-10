import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-query-resources.ts');
const f=await import('./test-fixtures/corpus-candidate-client-fixture.mjs');
const {corpusBuildFrameHash:frame}=await import('./corpus-build-protocol.ts');
function fixture(){
 const {view}=f.candidateFixture(),pinId=f.id(60);
 const resources=view.root.shards.flatMap(shard=>shard.providers.map(provider=>{
  const binding={requestId:view.root.requestId,tenantId:view.tenantId,corpusId:view.corpusId,buildFence:'1',attemptId:f.id(70),shardId:shard.shardId,provider:provider.provider,operationId:provider.operationId,physicalGeneration:shard.physicalGeneration,planDigest:view.root.planDigest,snapshotDigest:view.root.snapshotDigest,indexFingerprint:view.root.indexFingerprint,reservedName:provider.resourceName,backendId:provider.backendId,backendIdentity:provider.backendIdentity,resourceId:provider.resourceId};
  binding.ownerMarker=frame(['corpus-provider-owner/v1',binding.tenantId,binding.corpusId,binding.requestId,binding.buildFence,binding.attemptId,binding.provider,binding.operationId,binding.physicalGeneration,binding.planDigest,binding.backendId,binding.backendIdentity]);
  const proof={provider:provider.provider,shardId:shard.shardId,physicalGeneration:shard.physicalGeneration,resourceReferenceId:provider.resourceReferenceId,resourceEpoch:provider.resourceEpoch,sealDigest:provider.sealDigest,schemaDigest:f.sha('a'),bindingJson:f.pgJson(binding)};
  proof.projectionDigest=p.computeCorpusQueryResourceProjectionDigest(view.viewDigest,pinId,proof);return proof;
 }));
 const receipt={profile:'corpus-query-resources/v1',pinId,rootId:view.root.rootId,viewDigest:view.viewDigest,resourceVectorDigest:view.root.resourceVectorDigest,resources,onlineActivationAllowed:false,physicalDeletionAuthorized:false};
 receipt.receiptDigest=p.computeCorpusQueryResourcesDigest(receipt);return {view,pinId,receipt};
}
test('query resource proofs bind full original provider identity and preserve PG binding bytes',()=>{
 const {view,pinId,receipt}=fixture(),parsed=p.parseCorpusQueryResourceProofs(receipt,view,pinId);
 assert.equal(Object.isFrozen(parsed.resources[0]),true);
 assert.equal(parsed.resources[0].bindingJson,receipt.resources[0].bindingJson);
 assert.equal(p.parseCorpusQueryResourceBinding(parsed.resources[0]).resourceId,view.root.shards[0].providers[0].resourceId);
 assert.doesNotMatch(JSON.stringify(parsed),/password|ownerToken|leaseToken/);
});
test('missing, duplicated, reordered, extra or rebound resources never authorize readers',()=>{
 for(const mutate of [r=>r.resources.pop(),r=>r.resources.reverse(),r=>r.resources.push(r.resources[0]),r=>r.resources[0].resourceEpoch='999',r=>r.resources[0].bindingJson=r.resources[0].bindingJson.replace('backend-milvus','another-backend'),r=>r.resources[0].schemaDigest='sha256:'+'0'.repeat(64)]){
  const {view,pinId,receipt}=fixture();mutate(receipt);assert.throws(()=>p.parseCorpusQueryResourceProofs(receipt,view,pinId));
 }
});
test('even rehashed proof cannot change the pinned resource or smuggle owner secrets',()=>{
 for(const field of ['resourceId','operationId','ownerMarker','password']){
  const {view,pinId,receipt}=fixture(),r=receipt.resources[0],binding=JSON.parse(r.bindingJson);
  binding[field]=field==='operationId'?f.id(999):field==='ownerMarker'?f.sha('f'):'BAD';r.bindingJson=f.pgJson(binding);
  r.projectionDigest=p.computeCorpusQueryResourceProjectionDigest(view.viewDigest,pinId,r);receipt.receiptDigest=p.computeCorpusQueryResourcesDigest(receipt);
  assert.throws(()=>p.parseCorpusQueryResourceProofs(receipt,view,pinId));
 }
});
