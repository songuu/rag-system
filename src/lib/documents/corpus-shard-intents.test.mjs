import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(error){if(error.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw error;}}});
const p=await import('./corpus-shard-intents.ts');
const build=await import('./corpus-build-protocol.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
const binding={scope:f.scope,requestId:f.requestId};
const parse=value=>p.parseCorpusShardIntentPlan(value,binding,'1');
const copy=value=>structuredClone(value);

test('sealed shard intent DTO is closed, deeply frozen and cannot authorize dispatch',()=>{
  const value=f.plan(),result=parse(value);
  assert.deepEqual(result,value);assert.equal(Object.isFrozen(result),true);assert.equal(Object.isFrozen(result.shards),true);
  assert.equal(Object.isFrozen(result.shards[0].milvus),true);
  assert.equal(p.verifyCorpusShardIntentMembers(result,f.members()),true);
  for(const extra of [{state:['not_dispatched']},{state:'dispatched'},{providerDispatchAllowed:true},{physicalDeletionAuthorized:true},
    {activeRootId:f.id(2)},{layoutMode:'corpus'},{token:f.token},{rawMetadata:{}},{profile:'corpus-shard-intents/v2'}]){
    assert.throws(()=>parse({...value,...extra}));
  }
});

test('malformed and non-JSON envelopes retain a closed protocol error',()=>{
  const cyclic={};cyclic.self=cyclic;
  for(const value of [undefined,null,[],1,BigInt(1),cyclic]){
    assert.throws(()=>parse(value),/Invalid corpus shard intent protocol/);
  }
});

test('sparse shard arrays cannot omit an empty slot even with a recomputed digest',()=>{
  const value=f.plan();
  const emptyIndex=value.shards.findIndex(shard=>shard.documentCount===0);
  assert.ok(emptyIndex>=0);
  delete value.shards[emptyIndex];
  value.planDigest=p.computeCorpusShardIntentPlanDigest(value);
  assert.throws(()=>parse(value),/Invalid corpus shard intent protocol/);
});

test('plan digest binds every immutable allocation field and all shard slots',()=>{
  const value=f.plan();
  for(const patch of [{attemptId:f.id(2)},{buildFence:'2'},{configDigest:f.sha('a')},{layoutDigest:f.sha('b')},
    {snapshotDigest:f.sha('c')},{planDigest:f.sha('d')}])assert.throws(()=>parse({...value,...patch}));
  const changed=copy(value);changed.shards[0].milvus.operationId=f.id(90);assert.throws(()=>parse(changed));
  assert.notEqual(p.computeCorpusShardIntentPlanDigest(changed),value.planDigest);
  assert.throws(()=>p.parseCorpusShardIntentPlan(value,{scope:{...f.scope,corpusId:'foreign'},requestId:f.requestId},'1'));
  assert.throws(()=>p.parseCorpusShardIntentPlan(value,binding,'2'));
});

test('new identities must be canonical v4 and provider names must bind their physical generation',()=>{
  const value=f.plan();
  for(const id of [f.id(0xab).toUpperCase(),'11111111-1111-1111-8111-111111111111','00000000-0000-0000-0000-000000000000','bad']){
    assert.throws(()=>parse(f.rehash({...value,attemptId:id})),id);
  }
  for(const patch of [{reservedName:'rag_corpus_arbitrary'},{backendId:f.id(8)},{resourceId:'real-id'},{credential:'secret'},
    {operationId:'11111111-1111-1111-8111-111111111111'}]){
    const changed=copy(value);Object.assign(changed.shards[0].milvus,patch);assert.throws(()=>parse(f.rehash(changed)));
  }
});

test('empty slots, shard order, totals and skew are exact rather than truncated',()=>{
  const value=f.plan();
  for(const change of [
    row=>row.shards.pop(),row=>row.shards.reverse(),row=>row.shards[1].physicalGeneration=f.id(8),
    row=>row.shards[0].milvus=null,row=>row.shards[0].chunkCount=13501,row=>row.shards[0].documentCount=0,
    row=>row.documentCount=2,row=>row.chunkCount=100001,row=>row.shards[1].chunkCount=1,
  ]){
    const changed=copy(value);change(changed);assert.throws(()=>parse(f.rehash(changed)));
  }
});

test('provider operations and physical generations cannot duplicate within their identity domain',()=>{
  const members=f.members();let documentId='';
  for(let n=0;!documentId;n++){const candidate='other-'+n;if(build.corpusBuildShardId(candidate)!==members[0].shardId)documentId=candidate;}
  members.push({...members[0],documentId,shardId:build.corpusBuildShardId(documentId)});
  members.sort((a,b)=>build.compareCorpusBuildDocumentIds(a.documentId,b.documentId));
  const value=f.plan({},members),nonempty=value.shards.filter(s=>s.documentCount);
  assert.deepEqual(parse(value),value);
  for(const mutate of [
    (a,b)=>{b.physicalGeneration=a.physicalGeneration;for(const provider of ['milvus','elasticsearch'])b[provider].reservedName=a[provider].reservedName;},
    (a,b)=>{b.milvus.operationId=a.milvus.operationId;},
    (a,b)=>{b.elasticsearch.operationId=a.elasticsearch.operationId;},
    a=>{a.elasticsearch.operationId=a.milvus.operationId;},
  ]){const changed=copy(value),rows=changed.shards.filter(s=>s.documentCount);mutate(...rows);assert.throws(()=>parse(f.rehash(changed)));}
  // Identical UUIDs in different provider domains remain distinct operations, except within one shard.
  nonempty[1].elasticsearch.operationId=nonempty[0].milvus.operationId;assert.deepEqual(parse(f.rehash(value)),f.rehash(value));
});

test('positive bigint revisions and the 64KiB closed envelope are enforced',()=>{
  const value=f.plan();
  for(const key of ['buildFence','configRevision','configHeadVersion'])for(const bad of ['0','01','1e3','-1',1,'9223372036854775808']){
    assert.throws(()=>parse(f.rehash({...value,[key]:bad})));
  }
  const exact=f.plan({buildFence:'9223372036854775807',configHeadVersion:'9223372036854775807',configRevision:'9223372036854775806'});
  assert.equal(p.parseCorpusShardIntentPlan(exact,binding,exact.buildFence).configRevision,'9223372036854775806');
  assert.throws(()=>parse({...value,extra:'x'.repeat(65536)}));
});

test('input digest is canonical UTF8 source identity, independent of operational revisions',()=>{
  const members=f.members(),original=p.computeCorpusShardInputDigests(f.scope,f.plan().indexFingerprint,members);
  const operational=members.map(member=>({...member,headRevision:'9223372036854775807',assetRevision:'999'}));
  assert.deepEqual(p.computeCorpusShardInputDigests(f.scope,f.plan().indexFingerprint,operational),original);
  for(const patch of [{assetId:f.id(90)},{documentGeneration:'2'},{contentVersion:f.sha('e')},{manifestDigest:f.sha('f')},
    {canonicalMetadataDigest:f.sha('a')},{chunkCount:2}]){
    assert.notDeepEqual(p.computeCorpusShardInputDigests(f.scope,f.plan().indexFingerprint,[{...members[0],...patch}]),original);
  }
  assert.notDeepEqual(p.computeCorpusShardInputDigests(f.scope,f.sha('f'),members),original);
  for(const documentId of ['中文','emoji😀']){
    const member={...members[0],documentId,shardId:build.corpusBuildShardId(documentId)};
    const digests=p.computeCorpusShardInputDigests(f.scope,f.plan().indexFingerprint,[member]);
    const expected=build.corpusBuildFrameHash(['corpus-shard/source/v1',f.scope.tenantId,f.scope.corpusId,f.plan().indexFingerprint,String(member.shardId),'1',
      member.documentId,member.documentGeneration,member.assetId,member.contentVersion,member.manifestDigest,member.canonicalMetadataDigest,String(member.chunkCount)]);
    assert.equal(digests[member.shardId],expected);
  }
  assert.throws(()=>p.verifyCorpusShardIntentMembers(parse(f.plan()),[{...members[0],canonicalMetadataDigest:f.sha('f')}]));
});
