import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {runCorpusProviderDispatch,consumeCorpusProviderPermit,observeCorpusProviderDispatch}=await import('./corpus-provider-dispatch-runtime.ts');
const {dispatchFixture}=await import('./test-fixtures/corpus-provider-dispatch-client-fixture.mjs');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {createPublicationChunk}=await import('./milvus-publication-generation.ts');
const {corpusProviderOwnerMarker}=await import('./corpus-provider-dispatch.ts');
const {createCorpusPhysicalRow}=await import('./corpus-physical-row.ts');
const {createCorpusStreamedManifest}=await import('./corpus-streamed-manifest.ts');
const {corpusBuildShardId,compareCorpusBuildDocumentIds}=await import('./corpus-build-protocol.ts');
const {parseCorpusShardIntentPlan}=await import('./corpus-shard-intents.ts');
const shardFixture=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');

const embeddingDrifts=[['provider','custom'],['model','different-embedding-model'],['revision',sha('e')],['dimension',384],['indexSchema','milvus-publication/v2']]
 .map(([field,value])=>[field,page=>{page.embedding[field]=value;}]);
const planBodyDrifts=[
 ['scope',page=>{page.plan.tenantId='different-tenant';page.plan.corpusId='different-corpus';}],
 ['fence',page=>{page.plan.buildFence='2';}],
 ['generation',(page,fixture)=>{page.plan.shards[fixture.request.shardId].physicalGeneration=shardFixture.id(700);}],
 ['provider allocation',(page,fixture)=>{page.plan.shards[fixture.request.shardId].milvus.operationId=shardFixture.id(701);}],
 ['other shard counts',(page,fixture)=>{const other=page.plan.shards[(fixture.request.shardId+1)%8];other.documentCount++;other.chunkCount++;}],
];

async function rejectsChangedFeedPages(changes,stage){
 const violations=[];
 for(const [label,change] of changes){
  const fixture=dispatchFixture({count:70}),read=fixture.buildStore.readPreparedFeed,begin=fixture.store.begin,begun=[];let changedReads=0,rpcsAtFreshness;
  fixture.store.begin=async input=>{begun.push(input.command);return begin(input);};
  fixture.buildStore.readPreparedFeed=async input=>{
   const page=await read(input);
   if(stage==='freshness'?input.limit===1:input.limit===64&&input.cursor!==undefined){
    changedReads++;if(stage==='freshness')rpcsAtFreshness=fixture.rpc.length;
    const changed=structuredClone(page);change(changed,fixture);return changed;
   }
   return page;
  };
  let rejected;
  try{await runCorpusProviderDispatch(fixture);}catch(error){rejected=error;}
  if(!rejected)violations.push(label+' was accepted');
  else if(!rejected.code?.startsWith('CORPUS_DISPATCH_')||rejected.cause)violations.push(label+' returned an unclosed error');
  if(changedReads!==1)violations.push(label+' did not reach the changed page');
  if(stage==='freshness'){
   if(fixture.rpc.length!==rpcsAtFreshness)violations.push(label+' issued an RPC after the freshness read');
   if(fixture.steps.some(step=>step.state!=='acknowledged'))violations.push(label+' discarded a historical acknowledgement');
  }else if([...begun,...fixture.rpc].some(command=>command.kind==='insert'&&command.rows.some(row=>row.chunkIndex>=64)))violations.push(label+' began or executed changed-page rows');
  if(new Set(fixture.rpc.map(command=>command.sequence)).size!==fixture.rpc.length)violations.push(label+' retried an RPC');
  if(fixture.closed!==1)violations.push(label+' did not close the owner');
 }
 assert.deepEqual(violations,[]);
}

function eightShardRuntimeFixture(provider){
 const fixture=dispatchFixture({count:70,provider}),selected=fixture.rows[0].member,members=[selected],occupied=new Set([selected.shardId]);
 for(let n=0;occupied.size<8;n++){
  const documentId='runtime-eight-shards-'+n,shardId=corpusBuildShardId(documentId);if(occupied.has(shardId))continue;
  occupied.add(shardId);members.push({...selected,documentId,shardId,assetId:shardFixture.id(300+shardId),chunkCount:1,preparedPayloadBytes:'8192'});
 }
 members.sort((left,right)=>compareCorpusBuildDocumentIds(left.documentId,right.documentId));
 const plan=shardFixture.plan({},members);Object.assign(fixture.plan,plan);
 const shard=plan.shards[fixture.request.shardId];
 Object.assign(fixture.operation,{attemptId:plan.attemptId,physicalGeneration:shard.physicalGeneration,operationId:shard[provider].operationId,
  planDigest:plan.planDigest,snapshotDigest:plan.snapshotDigest,indexFingerprint:plan.indexFingerprint});
 fixture.operation.ownerMarker=corpusProviderOwnerMarker(fixture.operation);
 fixture.buildStore.readMembers=async()=>({items:members,nextAfter:null});
 return {fixture,members};
}

test('every embedding field remains pinned when the next data page is read',async()=>{
 await rejectsChangedFeedPages(embeddingDrifts,'data');
});

test('data-page plan bodies cannot change under copied plan snapshot and attempt digests',async()=>{
 await rejectsChangedFeedPages(planBodyDrifts,'data');
});

test('the final freshness page validates every embedding field before returning completion',async()=>{
 await rejectsChangedFeedPages(embeddingDrifts,'freshness');
});

test('the final freshness page validates the full plan body behind unchanged digest strings',async()=>{
 await rejectsChangedFeedPages(planBodyDrifts,'freshness');
});

test('a valid rehashed plan from another attempt is refused on a later data page',async()=>{
 const fixture=dispatchFixture({count:70}),other=shardFixture.rehash({...fixture.plan,attemptId:shardFixture.id(702)});
 assert.notEqual(other.planDigest,fixture.plan.planDigest);
 assert.equal(parseCorpusShardIntentPlan(other,{scope:fixture.request.scope,requestId:fixture.request.requestId},fixture.request.fence).planDigest,other.planDigest);
 await rejectsChangedFeedPages([['rehashed different plan',page=>{page.plan=other;}]],'data');
});

test('an initial embedding layout mismatch fails before creating a provider operation',async()=>{
 const fixture=dispatchFixture(),read=fixture.buildStore.readPreparedFeed;
 fixture.buildStore.readPreparedFeed=async input=>{const page=await read(input);return {...page,embedding:{...page.embedding,revision:sha('e')}};};
 await assert.rejects(runCorpusProviderDispatch(fixture));
 assert.deepEqual(fixture.rpc,[]);assert.deepEqual(fixture.steps,[]);assert.equal(fixture.events.includes('open'),false);assert.equal(fixture.closed,1);
});

test('eight nonempty shard allocations preserve full-factory rows and the streamed manifest',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const {fixture,members}=eightShardRuntimeFixture(provider),embedding=shardFixture.knowledge().config.embedding;
  assert.equal(fixture.plan.shards.filter(shard=>shard.chunkCount>0).length,8);
  const oracle=fixture.rows.map(row=>createCorpusPhysicalRow({plan:fixture.plan,embedding,shardId:fixture.request.shardId,row}));
  const stream=createCorpusStreamedManifest({plan:fixture.plan,members,embedding,shardId:fixture.request.shardId});for(const row of oracle)stream.append(row);
  const manifest=stream.finish(),result=await runCorpusProviderDispatch(fixture),actual=fixture.rpc.filter(command=>command.kind==='insert').flatMap(command=>command.rows);
  assert.deepEqual(actual,oracle);assert.deepEqual(actual.map(row=>row.rowDigest),oracle.map(row=>row.rowDigest));assert.deepEqual(result.manifest,manifest);
  assert.equal(result.operation.state,'completed');assert.equal(fixture.closed,1);
 }
});

test('an empty shard returns its zero-row manifest without opening an operation or sending an RPC',async()=>{
 const fixture=dispatchFixture(),read=fixture.buildStore.readPreparedFeed,empty=fixture.plan.shards.find(shard=>shard.chunkCount===0).shardId;
 fixture.request.shardId=empty;
 fixture.buildStore.readPreparedFeed=async input=>({...await read(input),shardId:empty,rows:[],nextCursor:null});
 fixture.port.measure=()=>{throw new Error('An empty shard cannot measure a provider command');};
 const result=await runCorpusProviderDispatch(fixture);
 assert.equal(result.operation,null);assert.equal(result.manifest.rowCount,0);assert.equal(result.manifest.physicalGeneration,null);
 assert.deepEqual(fixture.rpc,[]);assert.deepEqual(fixture.steps,[]);assert.equal(fixture.events.includes('open'),false);assert.equal(fixture.closed,1);
});

test('bounded runtime streams 70 rows across feed pages and 64-row commands with exact stage order',async()=>{
 const f=dispatchFixture({count:70});const result=await runCorpusProviderDispatch(f);
 assert.equal(result.operation.state,'completed');assert.equal(result.manifest.rowCount,70);assert.equal(result.sealed,false);assert.equal(result.rootActivationAllowed,false);
 assert.deepEqual(f.rpc.map(c=>c.kind),['create','index','insert','insert','flush','load']);assert.deepEqual(f.rpc.filter(c=>c.kind==='insert').map(c=>c.rows.length),[64,6]);
 assert.equal(f.checks.length,f.rpc.length);assert.equal(f.closed,1);assert.ok(f.rpc.every(c=>c.encodedBytes<=1048576));
 assert.doesNotMatch(JSON.stringify(result),/NEVER_INDEX|ownerToken|22222222/);
});
test('actual encoded byte budget splits batches without losing boundary rows',async()=>{
 const f=dispatchFixture({count:3,provider:'elasticsearch',wirePerRow:600000}),result=await runCorpusProviderDispatch(f);
 assert.equal(result.manifest.rowCount,3);assert.deepEqual(f.rpc.map(c=>c.kind),['create','insert','insert','insert','refresh','write_block']);
 assert.deepEqual(f.rpc.filter(c=>c.kind==='insert').flatMap(c=>c.rows.map(r=>r.chunkIndex)),[0,1,2]);
});
test('forged and reused permits fail while every mutation has a durable begin and final authority check',async()=>{
 await assert.rejects(consumeCorpusProviderPermit({},{}),e=>e.code==='CORPUS_DISPATCH_FORBIDDEN');
 const f=dispatchFixture(),execute=f.port.execute;
 f.port.execute=async(permit,command,signal)=>{const result=await execute(permit,command,signal);await assert.rejects(consumeCorpusProviderPermit(permit,command),e=>e.code==='CORPUS_DISPATCH_FORBIDDEN');return result;};
 await runCorpusProviderDispatch(f);
 for(const kind of f.rpc.map(x=>x.kind)){const rpc=f.events.indexOf('rpc:'+kind);assert.ok(f.events.slice(0,rpc).includes('begin:'+kind));assert.equal(f.events[rpc-1],'owner-check');}
});
test('injected owner and journal cannot issue a permit accepted by a real SDK consumer',async()=>{
 const f=dispatchFixture();f.genuinePostgresIssuer=true;let sdkMutations=0;
 f.port.execute=async(permit,command)=>{await consumeCorpusProviderPermit(permit,command,{requirePostgresIssuer:true});sdkMutations++;return {resourceId:'12345',acknowledgementDigest:'sha256:'+'a'.repeat(64)};};
 await assert.rejects(runCorpusProviderDispatch(f),e=>e.code==='CORPUS_DISPATCH_FORBIDDEN');
 assert.equal(sdkMutations,0);assert.equal(f.operation.state,'unknown');assert.equal(f.closed,1);
});
test('lost begin acknowledgement and issued:false replay never execute a provider RPC',async()=>{
 for(const lost of [true,false]){const f=dispatchFixture(),begin=f.store.begin;f.store.begin=async input=>{const receipt=await begin(input);if(lost)throw new Error('secret '+f.request.ownerToken);return {...receipt,issued:false};};
  await assert.rejects(runCorpusProviderDispatch(f),e=>!JSON.stringify(e).includes(f.request.ownerToken)&&!e.stack.includes(f.request.token));assert.equal(f.rpc.length,0);assert.equal(f.operation.state,'unknown');assert.equal(f.closed,1);}
});
test('uncertain remote outcome is quarantined once and does not resend create or insert',async()=>{
 const f=dispatchFixture(),execute=f.port.execute;f.port.execute=async(...args)=>{await execute(...args);throw new Error('lost remote response '+f.request.ownerToken);};
 await assert.rejects(runCorpusProviderDispatch(f),e=>e.code==='CORPUS_DISPATCH_UNKNOWN'&&!e.stack.includes(f.request.ownerToken));
 assert.equal(f.rpc.length,1);assert.equal(f.operation.state,'unknown');assert.equal(f.steps[0].state,'unknown');assert.equal(f.closed,1);
});
test('late acknowledged resource is protected before lost-owner rejection',async()=>{
 const f=dispatchFixture(),execute=f.port.execute;f.port.execute=async(...args)=>{const ack=await execute(...args);f.loseOwner();return ack;};
 await assert.rejects(runCorpusProviderDispatch(f));assert.equal(f.rpc.length,1);assert.equal(f.steps[0].state,'acknowledged');assert.equal(f.operation.resourceId,'12345');assert.ok(f.operation.publisherPinId);assert.equal(f.operation.state,'unknown');
});
test('read-only historical observation has no execute, begin, permit or model policy dependency',async()=>{
 const f=dispatchFixture(),execute=f.port.execute;f.port.execute=async(...args)=>{await execute(...args);throw new Error('uncertain');};await assert.rejects(runCorpusProviderDispatch(f));
 const count=f.rpc.length,result=await observeCorpusProviderDispatch({context:{scope:f.request.scope,requestId:f.request.requestId,fence:'1',shardId:f.request.shardId,provider:'milvus',plan:f.plan},sequence:1,store:f.store,port:f.port});
 assert.equal(f.rpc.length,count);assert.equal(result.operation.state,'unknown');assert.equal(result.operation.observationCount,1);assert.equal(result.operation.latestObservation.observation,'matching');
});

test('a full small-row batch bounds repeated wire-measurement work while preserving all rows',async()=>{
 const fixture=dispatchFixture({count:64});
 const measure=fixture.port.measure;let measuredRowVisits=0;
 fixture.port.measure=command=>{
  if(command.kind==='insert')measuredRowVisits+=command.rows.length;
  return measure(command);
 };
 const result=await runCorpusProviderDispatch(fixture);
 assert.equal(result.manifest.rowCount,64);
 const inserts=fixture.rpc.filter(command=>command.kind==='insert');
 assert.deepEqual(inserts.map(command=>command.rows.length),[64]);
 assert.deepEqual(inserts.flatMap(command=>command.rows.map(row=>row.chunkIndex)),Array.from({length:64},(_,index)=>index));
 assert.ok(measuredRowVisits<=4*64,`Wire measurement revisited ${measuredRowVisits} rows for a 64-row batch`);
});

test('an unknown insert stops before sending the remaining oversized batch partitions',async()=>{
 const fixture=dispatchFixture({count:64,provider:'elasticsearch',wirePerRow:600000}),execute=fixture.port.execute;
 fixture.port.execute=async(...args)=>{
  const result=await execute(...args);
  if(args[1].kind==='insert')throw new Error('Diagnostic lost acknowledgement');
  return result;
 };
 await assert.rejects(runCorpusProviderDispatch(fixture),error=>error.code==='CORPUS_DISPATCH_UNKNOWN');
 assert.deepEqual(fixture.rpc.map(command=>command.kind),['create','insert']);
 assert.equal(fixture.operation.state,'unknown');
 assert.equal(fixture.closed,1);
});

test('invalid wire measurements fail without treating the exception as a smaller batch',async()=>{
 for(const invalid of [NaN,0,1.5,()=>{throw new Error('Diagnostic measurement failure');}]){
  const fixture=dispatchFixture({count:64}),measure=fixture.port.measure;let insertMeasurements=0;
  fixture.port.measure=command=>{
   if(command.kind!=='insert')return measure(command);
   insertMeasurements++;return typeof invalid==='function'?invalid():invalid;
  };
  await assert.rejects(runCorpusProviderDispatch(fixture));
  assert.equal(insertMeasurements,1);
  assert.equal(fixture.rpc.filter(command=>command.kind==='insert').length,0);
  assert.equal(fixture.closed,1);
 }
});

test('exact wire capacity is accepted and one byte more is partitioned before issuing commands',async()=>{
 for(const count of [2,3]){
  const fixture=dispatchFixture({count}),measure=fixture.port.measure;
  fixture.port.measure=command=>command.kind==='insert'?(command.rows.length<=2?1048576:1048577):measure(command);
  await runCorpusProviderDispatch(fixture);
  const inserts=fixture.rpc.filter(command=>command.kind==='insert');
  assert.ok(inserts.every(command=>command.encodedBytes===1048576&&command.rows.length<=2));
  assert.deepEqual(inserts.flatMap(command=>command.rows.map(row=>row.chunkIndex)),Array.from({length:count},(_,index)=>index));
 }
});

test('a single oversized row is rejected before its durable begin or provider insert',async()=>{
 const fixture=dispatchFixture({count:3}),measure=fixture.port.measure;
 fixture.port.measure=command=>command.kind==='insert'?1048577:measure(command);
 await assert.rejects(runCorpusProviderDispatch(fixture),error=>error.code==='CORPUS_DISPATCH_CAPACITY_EXCEEDED');
 assert.equal(fixture.steps.filter(step=>step.kind==='insert').length,0);
 assert.deepEqual(fixture.rpc.map(command=>command.kind),['create','index']);
});

test('wire packing does not assume that a provider measurement is monotone',async()=>{
 const fixture=dispatchFixture({count:5}),measure=fixture.port.measure;
 fixture.port.measure=command=>command.kind==='insert'?(command.rows.length===1||command.rows.length===4?1048576:1048577):measure(command);
 await runCorpusProviderDispatch(fixture);
 const inserts=fixture.rpc.filter(command=>command.kind==='insert');
 assert.ok(inserts.every(command=>command.encodedBytes<=1048576));
 assert.deepEqual(inserts.flatMap(command=>command.rows.map(row=>row.chunkIndex)),[0,1,2,3,4]);
});

test('retained staging JSON stays within one MiB even when the wire estimator is smaller',async()=>{
 const fixture=dispatchFixture({count:64}),measure=fixture.port.measure;
 for(const row of fixture.rows){
  row.payload.content='Large prepared source '.repeat(1800)+row.payload.chunkIndex;
  const descriptor={...JSON.parse(row.payload.descriptorJson),contentDigest:sha(row.payload.content)};
  row.payload.descriptorJson=canonicalJson(descriptor);row.sourceDescriptorDigest=sha(row.payload.descriptorJson);
  row.logicalChunkId=createPublicationChunk({...fixture.request.scope,enforceIsolation:true,allowedTrustLevels:['reviewed']},
   {documentId:row.member.documentId,generation:1,documentVersion:row.member.contentVersion,trustLevel:'reviewed',chunkIndex:row.payload.chunkIndex,
    content:row.payload.content,embedding:[0.5,...Array(767).fill(0)]},768).id;
 }
 let largestStaging=0;
 fixture.port.measure=command=>{
  if(command.kind==='insert')largestStaging=Math.max(largestStaging,Buffer.byteLength(JSON.stringify(command.rows),'utf8'));
  return measure(command);
 };
 await runCorpusProviderDispatch(fixture);
 assert.ok(largestStaging<=1048576,`Staging retained ${largestStaging} JSON bytes`);
 const inserts=fixture.rpc.filter(command=>command.kind==='insert');
 assert.ok(inserts.length>1&&inserts.every(command=>command.rows.length<=64));
 assert.deepEqual(inserts.flatMap(command=>command.rows.map(row=>row.chunkIndex)),Array.from({length:64},(_,index)=>index));
});

test('a changed data-page plan digest retains SOURCE_CHANGED without beginning or executing that page',async()=>{
 const fixture=dispatchFixture({count:70}),read=fixture.buildStore.readPreparedFeed,begin=fixture.store.begin,begun=[];let changedReads=0,rejected;
 fixture.store.begin=async input=>{begun.push(input.command);return begin(input);};
 fixture.buildStore.readPreparedFeed=async input=>{
  const page=await read(input);
  if(input.limit===64&&input.cursor!==undefined){changedReads++;return {...page,plan:{...page.plan,planDigest:sha('f')}};}
  return page;
 };
 try{await runCorpusProviderDispatch(fixture);}catch(error){rejected=error;}
 assert.equal(changedReads,1);
 assert.ok(![...begun,...fixture.rpc].some(command=>command.kind==='insert'&&command.rows.some(row=>row.chunkIndex>=64)));
 assert.equal(new Set(fixture.rpc.map(command=>command.sequence)).size,fixture.rpc.length);assert.equal(fixture.closed,1);
 assert.equal(rejected?.cause,undefined);assert.equal(rejected?.code,'CORPUS_DISPATCH_SOURCE_CHANGED');
});
