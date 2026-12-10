import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-prepared-feed.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {createPublicationChunk}=await import('./milvus-publication-generation.ts');
const digest=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
function chunk(member,index=0,content='prepared chunk'){
  const vector=Array(768).fill(0),bytes=Buffer.alloc(768*4),metadataJson=canonicalJson({private_storage_marker:'must not spread'});
  const descriptorJson=canonicalJson({chunkIndex:index,trustLevel:'trusted',source:'fixture.txt',page:1,contentDigest:digest(content),embeddingDigest:digest(bytes),metadataDigest:digest(metadataJson)});
  return {member,source:{originalName:'fixture.txt',sourceKind:'upload',documentMetadata:{}},sourceCreatedAt:'2026-11-11T01:02:03.123456Z',
    payload:{chunkIndex:index,content,embeddingBase64:bytes.toString('base64'),metadataJson,descriptorJson},sourceDescriptorDigest:digest(descriptorJson),
    logicalChunkId:createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['trusted']},{documentId:member.documentId,generation:Number(member.documentGeneration),documentVersion:member.contentVersion,trustLevel:'trusted',chunkIndex:index,content,embedding:vector},768).id};
}
function fixture(count=1,limit=32){
  const member={...f.members()[0],chunkCount:count},plan=f.plan({},[member]);
  const context={scope:f.scope,requestId:f.requestId,buildFence:'1',shardId:member.shardId,limit};
  const value={profile:'corpus-prepared-feed/v1',plan,embedding:{...f.knowledge().config.embedding},shardId:member.shardId,rows:Array.from({length:count},(_,i)=>chunk(member,i)),nextCursor:null};
  return {member,plan,context,value};
}
function cursor(x,last=x.value.rows.at(-1)){
  return {profile:'corpus-prepared-feed-cursor/v1',requestId:f.requestId,...f.scope,buildFence:'1',attemptId:x.plan.attemptId,planDigest:x.plan.planDigest,shardId:x.context.shardId,limit:x.context.limit,afterDocumentId:last.member.documentId,afterChunkIndex:last.payload.chunkIndex};
}

test('bounded feed returns detached frozen data and preserves prepared source identity',()=>{
  const x=fixture(),result=p.parseCorpusPreparedFeed(x.value,x.context);
  assert.equal(result.rows.length,1);assert.equal(result.rows[0].logicalChunkId,x.value.rows[0].logicalChunkId);
  assert.equal(result.rows[0].sourceCreatedAt,'2026-11-11T01:02:03.123Z');
  assert.equal(result.nextCursor,null);assert.equal(result.plan.providerDispatchAllowed,false);
  assert.equal(Object.isFrozen(result.rows[0].source.documentMetadata),true);
  x.value.rows[0].payload.content='changed';assert.equal(result.rows[0].payload.content,'prepared chunk');
});

test('strict canonical opaque cursor binds scope request fence plan shard and page size',()=>{
  const x=fixture(3,2),position=cursor(x,x.value.rows[1]),encoded=p.encodeCorpusPreparedFeedCursor(position);
  assert.deepEqual(p.decodeCorpusPreparedFeedCursor(encoded,x.context),position);
  for(const change of [{scope:{...f.scope,tenantId:'other'}},{requestId:f.id(99)},{buildFence:'2'},{shardId:(x.context.shardId+1)%8},{limit:1}]){
    assert.throws(()=>p.decodeCorpusPreparedFeedCursor(encoded,{...x.context,...change}));
  }
  for(const value of [encoded+'=',encoded+'!',Buffer.from(JSON.stringify(position)).toString('base64url'),'x'.repeat(8193),'',1])assert.throws(()=>p.decodeCorpusPreparedFeedCursor(value,x.context));
  assert.throws(()=>p.encodeCorpusPreparedFeedCursor({...position,token:f.token}));
});

test('byte-short pages carry the exact final returned position without requiring limit rows',()=>{
  const x=fixture(3,32);x.value.rows=x.value.rows.slice(0,1);x.value.nextCursor=cursor(x);
  const page=p.parseCorpusPreparedFeed(x.value,x.context);
  assert.equal(typeof page.nextCursor,'string');
  const position=p.decodeCorpusPreparedFeedCursor(page.nextCursor,x.context);
  const second=fixture(3,32);second.value.rows=second.value.rows.slice(1);
  assert.equal(p.parseCorpusPreparedFeed(second.value,{...second.context,cursor:position}).rows[0].payload.chunkIndex,1);
  assert.throws(()=>p.parseCorpusPreparedFeed(second.value,second.context));
});

test('closed DTOs reject extra keys and malformed or cross-wired headers',()=>{
  for(const mutate of [x=>x.value.extra=true,x=>x.value.profile='other',x=>x.value.shardId=(x.context.shardId+1)%8,
    x=>x.value.embedding.dimension=1536,x=>x.value.embedding.revision=null,x=>x.value.plan=f.plan({buildFence:'2'}),
    x=>x.value.rows[0].extra=f.token,x=>x.value.rows[0].member.shardId=(x.context.shardId+1)%8,
    x=>x.value.rows[0].payload.extra=1,x=>x.value.rows[0].source.extra=1]){
    const x=fixture();mutate(x);assert.throws(()=>p.parseCorpusPreparedFeed(x.value,x.context));
  }
});

test('cursor plan identity and returned next position are checked against the page',()=>{
  const x=fixture(2,1);x.value.rows=x.value.rows.slice(0,1);x.value.nextCursor=cursor(x);
  for(const key of ['attemptId','planDigest','afterDocumentId','afterChunkIndex']){
    const value=structuredClone(x.value);value.nextCursor[key]=key==='afterChunkIndex'?1:key==='attemptId'?f.id(99):key==='planDigest'?f.sha('f'):'other';
    assert.throws(()=>p.parseCorpusPreparedFeed(value,x.context));
  }
  const bad={...cursor(x),planDigest:f.sha('f')};
  assert.throws(()=>p.parseCorpusPreparedFeed(x.value,{...x.context,cursor:bad}));
});

test('chunk order, gaps, duplicates, truncation and impossible empty pages fail closed',()=>{
  for(const select of [rows=>rows.slice(1),rows=>[rows[0],rows[2]],rows=>[rows[0],rows[0]],rows=>rows.slice(0,2),()=>[]]){
    const x=fixture(3);x.value.rows=select(x.value.rows);assert.throws(()=>p.parseCorpusPreparedFeed(x.value,x.context));
  }
  const x=fixture();x.context.shardId=(x.context.shardId+1)%8;x.value.shardId=x.context.shardId;x.value.rows=[];
  assert.equal(p.parseCorpusPreparedFeed(x.value,x.context).rows.length,0);
});

test('single chunk validates canonical payload digests dimension and strict base64',()=>{
  for(const mutate of [row=>row.payload.content+='tamper',row=>row.payload.embeddingBase64+='=',row=>row.payload.embeddingBase64=Buffer.alloc(4).toString('base64'),
    row=>row.payload.metadataJson='{}',row=>row.payload.descriptorJson+=' ',row=>row.sourceDescriptorDigest=f.sha('e'),row=>row.logicalChunkId='pub:'+'0'.repeat(64)]){
    const x=fixture();mutate(x.value.rows[0]);assert.throws(()=>p.parseCorpusPreparedFeed(x.value,x.context));
  }
});

test('source and timestamp projection is bounded and validates the frozen metadata schema',()=>{
  for(const mutate of [row=>row.source.originalName='x'.repeat(513),row=>row.source.sourceKind='x'.repeat(65),row=>row.source.originalName=null,
    row=>row.source.documentMetadata={nested:{}},row=>row.sourceCreatedAt='2026-02-30T00:00:00.000Z',row=>row.sourceCreatedAt='2026-11-11',
    row=>row.sourceCreatedAt='2026-11-11T01:02:03']){
    const x=fixture();mutate(x.value.rows[0]);assert.throws(()=>p.parseCorpusPreparedFeed(x.value,x.context));
  }
  const x=fixture();x.value.rows[0].source.documentMetadata={department:'sales'};
  assert.throws(()=>p.parseCorpusPreparedFeed(x.value,{...x.context,metadataFields:[{name:'department',type:'number',required:true}]}));
});

test('feed and row budgets reject oversized input independently of row count',()=>{
  const x=fixture();x.value.rows[0].payload.metadataJson='x'.repeat(256*1024);assert.throws(()=>p.parseCorpusPreparedFeed(x.value,x.context));
  const y=fixture(65,64);assert.throws(()=>p.parseCorpusPreparedFeed(y.value,y.context));
  const z=fixture();z.value.padding='x'.repeat(1024*1024);assert.throws(()=>p.parseCorpusPreparedFeed(z.value,z.context));
});

test('a valid feed larger than the per-object canonical limit stays within the independent page budget',()=>{
  const x=fixture(64,64);assert.ok(Buffer.byteLength(JSON.stringify(x.value))>256*1024);
  const result=p.parseCorpusPreparedFeed(x.value,x.context);assert.equal(result.rows.length,64);assert.equal(result.nextCursor,null);
});

test('operator feed rejects accessors, sparse arrays and non-data properties before serialization',()=>{
  let calls=0;const x=fixture();Object.defineProperty(x.value,'profile',{get(){calls++;return 'corpus-prepared-feed/v1';},enumerable:true});
  assert.throws(()=>p.parseCorpusPreparedFeed(x.value,x.context));assert.equal(calls,0);
  const y=fixture(2);delete y.value.rows[0];assert.throws(()=>p.parseCorpusPreparedFeed(y.value,y.context));
  const z=fixture();z.value.rows[Symbol('private')]=true;assert.throws(()=>p.parseCorpusPreparedFeed(z.value,z.context));
});

test('unsafe decimal document generations never round into a different legacy logical ID',()=>{
  const x=fixture();x.value.rows[0].member.documentGeneration='9007199254740993';assert.throws(()=>p.parseCorpusPreparedFeed(x.value,x.context));
});
