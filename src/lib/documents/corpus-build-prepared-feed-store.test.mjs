import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {PostgresCorpusBuildStore}=await import('./corpus-build-store.ts');
const {preparePublicationAsset}=await import('./publication-asset-store.ts');
const {createPublicationChunk}=await import('./milvus-publication-generation.ts');
const {encodeCorpusPreparedFeedCursor}=await import('./corpus-prepared-feed.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
function fixture(count=1){
  const member={...f.members()[0],chunkCount:count},plan=f.plan({},[member]);
  const prepared=preparePublicationAsset({...f.scope,documentId:member.documentId,sourceBytes:Buffer.from('raw'),sourceIdentityBytes:Buffer.from('raw'),originalName:'feed.txt',contentType:'text/plain',sourceKind:'text',
    embedding:{...f.knowledge().config.embedding},splitter:{name:'recursive',revision:'v1',chunkSize:400,chunkOverlap:40},
    chunks:Array.from({length:count},(_,chunkIndex)=>({chunkIndex,content:'feed content',trustLevel:'trusted',embedding:Array(768).fill(0)}))});
  const payloads=JSON.parse(prepared.chunksJson),manifest=JSON.parse(prepared.manifestJson);
  return {profile:'corpus-prepared-feed/v1',plan,embedding:{...f.knowledge().config.embedding},shardId:member.shardId,
    rows:payloads.map((payload,index)=>({member,source:{originalName:'feed.txt',sourceKind:'text',documentMetadata:{}},sourceCreatedAt:'2026-11-11T01:02:03.123456Z',payload,sourceDescriptorDigest:manifest.chunks[index].descriptorDigest,
      logicalChunkId:createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['trusted']},{documentId:member.documentId,generation:1,documentVersion:member.contentVersion,trustLevel:'trusted',chunkIndex:index,content:payload.content,embedding:Array(768).fill(0)},768).id})),nextCursor:null};
}
function setup(value=fixture()){
  const calls=[],resolutions=[],policies=[];
  const deps={env:{},async resolveKnowledge(scope){resolutions.push(scope);return f.knowledge();},assertModelPolicy(config){policies.push(config);}};
  const client={async query(sql,args){calls.push({sql,args});if(value instanceof Error)throw value;return {rows:[{result:typeof value==='function'?value(sql,args):value}]};}};
  return {calls,resolutions,policies,deps,store:new PostgresCorpusBuildStore(client,deps)};
}
function input(){return {scope:{...f.scope},requestId:f.requestId,token:f.token,fence:'1',shardId:f.members()[0].shardId};}
function position(value,limit=32,index=0){return {profile:'corpus-prepared-feed-cursor/v1',requestId:f.requestId,...f.scope,buildFence:'1',attemptId:value.plan.attemptId,planDigest:value.plan.planDigest,shardId:value.shardId,limit,afterDocumentId:value.rows[index].member.documentId,afterChunkIndex:index};}

test('private feed passes one exact scoped lease and freshly admits config/model every page',async()=>{
  const s=setup();const page=await s.store.readPreparedFeed(input());
  assert.equal(page.rows.length,1);assert.equal(page.plan.providerDispatchAllowed,false);
  assert.match(s.calls[0].sql,/rag_read_corpus_prepared_feed\(\$1::uuid,\$2,\$3,\$4::uuid,\$5::bigint,\$6::integer,\$7::integer,\$8::jsonb\)/);
  assert.deepEqual(s.calls[0].args,[f.requestId,f.scope.tenantId,f.scope.corpusId,f.token,'1',page.shardId,32,null]);
  await s.store.readPreparedFeed(input());assert.equal(s.resolutions.length,2);assert.equal(s.policies.length,2);
});
test('feed validates input before any async configuration or SQL access',async()=>{
  const s=setup();
  for(const patch of [{limit:0},{limit:65},{limit:'32'},{shardId:8},{shardId:-1},{shardId:1.5},{fence:'0'},{fence:'01'},{token:'secret'},
    {cursor:'!'},{cursor:null},{requestId:'bad'},{scope:{tenantId:'bad tenant',corpusId:'c'}}]){
    await assert.rejects(s.store.readPreparedFeed({...input(),...patch}),error=>error.code==='CORPUS_BUILD_INVALID');
  }
  assert.equal(s.calls.length,0);assert.equal(s.resolutions.length,0);
});
test('cursor is decoded and checked before admission; SQL receives a token-free ordering object',async()=>{
  const value=fixture(2),cursor=position(value),encoded=encodeCorpusPreparedFeedCursor(cursor),s=setup({...value,rows:value.rows.slice(1)});
  const page=await s.store.readPreparedFeed({...input(),cursor:encoded});assert.equal(page.rows[0].payload.chunkIndex,1);
  assert.deepEqual(JSON.parse(s.calls[0].args[7]),cursor);assert.equal(s.calls[0].args[7].includes(f.token),false);
  const bad=setup();await assert.rejects(bad.store.readPreparedFeed({...input(),limit:1,cursor:encoded}),error=>error.code==='CORPUS_BUILD_INVALID');
  assert.equal(bad.resolutions.length,0);assert.equal(bad.calls.length,0);
});
test('feed input is detached before async config resolution mutates caller state',async()=>{
  const s=setup(),request=input();
  s.deps.resolveKnowledge=async()=>{request.scope.tenantId='foreign';request.requestId=f.id(98);request.fence='2';request.token=f.id(99);request.shardId=7;request.limit=1;request.cursor='!';return f.knowledge();};
  await s.store.readPreparedFeed(request);
  assert.deepEqual(s.calls[0].args,[f.requestId,f.scope.tenantId,f.scope.corpusId,f.token,'1',f.members()[0].shardId,32,null]);
});
test('source/config/lease failures keep closed diagnostics without returning private payload or token',async()=>{
  for(const [code,expected] of [['P0038','CORPUS_BUILD_SOURCE_CHANGED'],['P0039','CORPUS_BUILD_CONFIG_CHANGED'],['P0001','CORPUS_BUILD_CONFLICT'],['54000','CORPUS_BUILD_CAPACITY_EXCEEDED'],['55P03','CORPUS_BUILD_UNAVAILABLE'],['EPIPE','CORPUS_BUILD_UNAVAILABLE']]){
    const s=setup(Object.assign(new Error('private '+f.token),{code}));
    await assert.rejects(s.store.readPreparedFeed(input()),error=>error.code===expected&&!JSON.stringify(error).includes(f.token)&&!String(error.stack).includes(f.token)&&error.cause===undefined);
  }
  const malformed=fixture();malformed.rows[0].logicalChunkId='private '+f.token;
  await assert.rejects(setup(malformed).store.readPreparedFeed(input()),error=>error.code==='CORPUS_BUILD_UNAVAILABLE'&&!JSON.stringify(error).includes(f.token));
});
test('feed binds fresh embedding, pinned revision, config identity and model policy',async()=>{
  for(const change of [value=>value.plan=f.plan({configHeadVersion:'2'}),value=>value.embedding.revision=f.sha('e'),value=>value.embedding.model='another']){
    const value=fixture();change(value);await assert.rejects(setup(value).store.readPreparedFeed(input()),error=>error.code==='CORPUS_BUILD_UNAVAILABLE');
  }
  const s=setup();s.deps.assertModelPolicy=()=>{throw new Error('private policy');};
  await assert.rejects(s.store.readPreparedFeed(input()),error=>error.code==='CORPUS_BUILD_FORBIDDEN');assert.equal(s.calls.length,0);
  const legacy=setup();legacy.deps.resolveKnowledge=async()=>({...f.knowledge(),source:'legacy'});
  await assert.rejects(legacy.store.readPreparedFeed(input()),error=>error.code==='CORPUS_BUILD_CONFIG_CHANGED');assert.equal(legacy.calls.length,0);
});
