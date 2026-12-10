import test from 'node:test';import assert from 'node:assert/strict';import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-build-protocol.ts');const f=await import('./test-fixtures/corpus-build-client-fixture.mjs');
test('stable production shard vectors match the frozen UTF8/NUL prototype definition',()=>{for(const [id,expected]of [['doc-1',0],['中文',0],['😀',0],['doc/😀/末尾',7],['x'.repeat(256),4]])assert.equal(p.corpusBuildShardId(id),expected);assert.notEqual(p.corpusBuildFrameHash(['a','bc']),p.corpusBuildFrameHash(['ab','c']));assert.throws(()=>p.corpusBuildShardId('x\x00y'));});
test('receipt is a closed non-activatable fact set with verifiable digests',()=>{const r=f.receipt(),parsed=p.parseCorpusBuildReceipt(r,{scope:f.scope,requestId:f.requestId});assert.deepEqual(parsed,r);assert.equal(Object.isFrozen(parsed),true);for(const change of [{activeRootId:f.requestId},{providerDispatchAllowed:true},{state:'published'},{physicalDeletionAuthorized:true},{leaseToken:f.token},{snapshotDigest:f.sha('e')},{configRevision:null},{fence:'01'},{documentCount:0}])assert.throws(()=>p.parseCorpusBuildReceipt({...r,...change},{scope:f.scope,requestId:f.requestId}));assert.throws(()=>p.parseCorpusBuildReceipt(r,{scope:{...f.scope,tenantId:'foreign'},requestId:f.requestId}));});
test('member pages enforce UTF8 ordering, shape and exact continuation',()=>{const a=f.members()[0],b={...a,documentId:'😀',shardId:p.corpusBuildShardId('😀')};const rows=[a,b];assert.equal(p.parseCorpusBuildMemberPage({items:rows,nextAfter:'😀'},{limit:2}).items.length,2);for(const value of [{items:[b,a],nextAfter:null},{items:[a,a],nextAfter:null},{items:[{...a,vector:[1]}],nextAfter:null},{items:[a],nextAfter:'other'},{items:[],nextAfter:a.documentId}])assert.throws(()=>p.parseCorpusBuildMemberPage(value,{limit:2}));assert.throws(()=>p.parseCorpusBuildMemberPage({items:[a],nextAfter:null},{limit:2,afterDocumentId:'doc-1'}));});
test('complete member verification binds all source facts and capacity, not catalog counts',()=>{const members=f.members(),r=f.receipt();assert.equal(p.verifySnapshotMembers(r,members),true);for(const patch of [{sourceBytes:'43'},{canonicalMetadataDigest:f.sha('f')},{assetId:f.requestId},{headRevision:'3'},{chunkCount:2}])assert.throws(()=>p.verifySnapshotMembers(r,[{...members[0],...patch}]));const tooLarge={...members[0],sourceBytes:String(50*1024*1024+1)};assert.throws(()=>p.parseCorpusBuildMember(tooLarge));assert.throws(()=>p.parseCorpusBuildMember({...members[0],metadataBytes:'65537'}));});
test('lease token is returned only in the explicit private lease envelope',()=>{const leased=f.leased();const got=p.parseCorpusBuildLease(leased,{scope:f.scope,requestId:f.requestId});assert.deepEqual(got,leased);assert.equal(Object.hasOwn(got.receipt,'token'),false);for(const patch of [{lease:{...leased.lease,fence:'2'}},{lease:{...leased.lease,expiresAt:'invalid'}},{receipt:{...leased.receipt,token:f.token}}])assert.throws(()=>p.parseCorpusBuildLease({...leased,...patch},{scope:f.scope,requestId:f.requestId}));});

test('receipt states reject coercible arrays instead of bypassing lease constraints',()=>{
  const binding={scope:f.scope,requestId:f.requestId};
  for(const state of [['pending'],['building'],['abandoned']]){
    assert.throws(()=>p.parseCorpusBuildReceipt(f.receipt({state}),binding));
  }
});

test('lease timestamps require an explicit UTC offset and a real calendar instant',()=>{
  const binding={scope:f.scope,requestId:f.requestId};
  for(const expiry of ['2026','2026-11-11','2026-11-11T02:00:00','2026-02-30T02:00:00Z','2026-11-11T25:00:00Z']){
    const leased=f.leased({leaseExpiresAt:expiry});
    assert.throws(()=>p.parseCorpusBuildLease(leased,binding),expiry);
  }
  const instant='2026-11-11T10:00:00.123456+08:00';
  const result=p.parseCorpusBuildLease(f.leased({leaseExpiresAt:instant}),binding);
  assert.equal(result.lease.expiresAt,'2026-11-11T02:00:00.123Z');
});

test('positive source budgets reject zero and noncanonical bigint wire values',()=>{
  const binding={scope:f.scope,requestId:f.requestId};
  for(const key of ['sourceBytes','metadataBytes','preparedPayloadBytes','manifestBytes']){
    for(const value of ['0','-1','01','1e3',1,'9223372036854775808']){
      assert.throws(()=>p.parseCorpusBuildMember({...f.members()[0],[key]:value}),`${key}=${value}`);
      const receipt={...f.receipt(),[key]:value};
      Object.assign(receipt,p.computeCorpusBuildDigests({...receipt,[key]:String(value)}));
      assert.throws(()=>p.parseCorpusBuildReceipt(receipt,binding),`${key}=${value}`);
    }
  }
});

test('bigint revisions remain exact and only the admitted lease states are readable',()=>{
  const binding={scope:f.scope,requestId:f.requestId};
  const exact={...f.receipt(),configHeadVersion:'9223372036854775807',configRevision:'9223372036854775806'};
  Object.assign(exact,p.computeCorpusBuildDigests(exact));
  assert.equal(p.parseCorpusBuildReceipt(exact,binding).configHeadVersion,'9223372036854775807');
  for(const value of [null,1,'01','1.0','1e3','-1','9223372036854775808']){
    assert.throws(()=>p.parseCorpusBuildMember({...f.members()[0],headRevision:value}));
  }
  for(const change of [{state:'pending',fence:'1'},{state:'pending',leaseExpiresAt:'2026-11-11T02:00:00Z'},
    {state:'building',fence:'0',leaseExpiresAt:'2026-11-11T02:00:00Z'},{state:'building',fence:'1',leaseExpiresAt:null},
    {state:'abandoned',fence:'0'},{state:'abandoned',fence:'1',leaseExpiresAt:'2026-11-11T02:00:00Z'}]){
    assert.throws(()=>p.parseCorpusBuildReceipt(f.receipt(change),binding));
  }
  // Reading an expired lease reports persisted facts; only SQL controls whether it can be renewed.
  assert.equal(p.parseCorpusBuildReceipt(f.leased({leaseExpiresAt:'2020-01-01T00:00:00Z'}).receipt,binding).state,'building');
  assert.equal(p.parseCorpusBuildReceipt(f.receipt({state:'abandoned',fence:'3'}),binding).leaseExpiresAt,null);
});

test('aggregate source budgets and shard skew are rejected without truncation',()=>{
  const member=f.members()[0];
  const rows=(count,patch)=>Array.from({length:count},(_,index)=>{
    const documentId=`d-${String(index).padStart(4,'0')}`;
    return {...member,...patch,documentId,shardId:p.corpusBuildShardId(documentId)};
  });
  for(const members of [rows(165,{sourceBytes:String(50*1024*1024)}),rows(513,{metadataBytes:String(64*1024)}),
    rows(257,{manifestBytes:String(256*1024)}),rows(2,{preparedPayloadBytes:String(2*1024*1024*1024)}),rows(1001,{})]){
    assert.throws(()=>p.summarizeCorpusBuildMembers(members));
  }
  const skewed=[];
  for(let index=0;skewed.length<14;index++){
    const documentId=`skew-${String(index).padStart(4,'0')}`;
    if(p.corpusBuildShardId(documentId)===0)skewed.push({...member,documentId,shardId:0,chunkCount:1000});
  }
  assert.throws(()=>p.summarizeCorpusBuildMembers(skewed));
  assert.equal(p.summarizeCorpusBuildMembers(skewed.slice(0,13)).chunkCount,13000);
});

test('wire frame and page shapes keep unsupported bodies and ambiguous continuations out',()=>{
  assert.throws(()=>p.corpusBuildFrameHash(Array(15001).fill('')));
  assert.throws(()=>p.corpusBuildFrameHash(Array(257).fill('x'.repeat(4096))));
  assert.throws(()=>p.corpusBuildFrameHash(['x'.repeat(4097)]));
  const member=f.members()[0];
  for(const patch of [{embedding:{...f.receipt().embedding,dimension:1536}},
    {embedding:{...f.receipt().embedding,revision:null}},{shards:[...f.receipt().shards].reverse()},
    {shardCount:16},{chunkCount:1.1}]){
    assert.throws(()=>p.parseCorpusBuildReceipt({...f.receipt(),...patch},{scope:f.scope,requestId:f.requestId}));
  }
  for(const page of [{items:[{...member,metadata:{secret:true}}],nextAfter:null},
    {items:[member],nextAfter:null,manifest:'secret'},{items:[member],nextAfter:'doc-1'}]){
    assert.throws(()=>p.parseCorpusBuildMemberPage(page,{limit:2}));
  }
  const last=p.parseCorpusBuildMemberPage({items:[],nextAfter:null},{afterDocumentId:'doc-1',limit:200});
  assert.deepEqual(last,{items:[],nextAfter:null});
  assert.equal(Object.isFrozen(last.items),true);
});
