import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {randomUUID} from 'node:crypto';
import {MilvusClient,ConsistencyLevelEnum} from '@zilliz/milvus2-sdk-node';
import {Client as ElasticsearchClient} from '@elastic/elasticsearch';
import {withCorpusProviderDispatchFixture} from '../../../scripts/tests/corpus-provider-dispatch-fixture.mjs';
import {seedPreparedFeedFixture} from '../../../scripts/tests/corpus-prepared-feed-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const enabled=process.env.T08_CORPUS_PROVIDER_LOCAL_DRILL==='1';
const {PostgresCorpusBuildStore}=await import('./corpus-build-store.ts');
const {runPostgresCorpusProviderDispatch}=await import('./corpus-provider-dispatch-runtime.ts');
const {createCorpusPhysicalRow}=await import('./corpus-physical-row.ts');
const {corpusBuildShardId}=await import('./corpus-build-protocol.ts');
const {createCorpusMilvusProviderPort,createCorpusElasticsearchProviderPort,corpusPhysicalRowToMilvus,
 corpusPhysicalRowFromMilvus,corpusPhysicalRowFromElasticsearch}=await import('./corpus-provider-adapters.ts');

function success(result){assert.equal((result.status??result).error_code,'Success');}
function track(client,methods,calls){
 for(const [target,key] of methods){const original=target[key].bind(target);
  target[key]=async(...args)=>{const call={kind:key,settled:false};calls.push(call);
   const result=await original(...args);
   if(result?.status)success(result);else if(result?.error_code)success(result);
   call.settled=true;return result;};
 }
 return client;
}
test('real shared Milvus/ES batches use durable permits, preserve 1200 rows and quarantine a lost insert ACK',
 {skip:!enabled,timeout:300000},async()=>{
  assert.equal(process.env.TEST_MILVUS_ADDRESS,'127.0.0.1:19530');
  assert.equal(process.env.TEST_ELASTICSEARCH_URL,'http://127.0.0.1:9200');
  const mc=new MilvusClient({address:'127.0.0.1:19530',timeout:30000,maxRetries:0,isGlobal:false,channelOptions:{'grpc.enable_retries':0}});
  const ec=new ElasticsearchClient({node:'http://127.0.0.1:9200',maxRetries:0,requestTimeout:30000});
  const sdkCalls={milvus:[],elasticsearch:[]},resources=[];
  track(mc,[[mc,'createCollection'],[mc,'createIndex'],[mc,'_insert'],[mc,'flush'],[mc,'loadCollectionAsync']],sdkCalls.milvus);
  track(ec,[[ec.indices,'create'],[ec,'bulk'],[ec.indices,'refresh'],[ec.indices,'addBlock']],sdkCalls.elasticsearch);
  let primaryError;
  try{
   await withCorpusProviderDispatchFixture(async ctx=>{
    const {db,scope,fixture,report}=ctx;
    report.profile='t08-provider-real-sdk/v1';report.providerCalls='actual-loopback-sdk';report.productionAuthorized=false;
    report.backendAdmission='explicit-test-coordinator-only';report.rawPreparedSourcesUseSyntheticSqlSeals=true;
    const documentId=fixture.docs[0].documentId,shardId=corpusBuildShardId(documentId);
    let secondId;for(let index=0;index<1000;index++){const candidate='中文共享😀-'+index;if(corpusBuildShardId(candidate)===shardId){secondId=candidate;break;}}assert.ok(secondId);
    report.stage='small-source-preparation';
    const first=await seedPreparedFeedFixture(db,{scope,documentId,chunks:600,contentFactory:index=>'First shared evidence '+index});
    const second=await seedPreparedFeedFixture(db,{scope,documentId:secondId,chunks:600,contentFactory:index=>'第二份 evidence '+index});
    assert.equal(first.docs[0].attempt.generation,'2');assert.equal(second.docs[0].attempt.generation,'1');
    const info=await ec.info({}, {maxRetries:0}),backends={
     milvus:await ctx.attest('milvus','test-only-milvus:'+report.fixtureId),
     elasticsearch:await ctx.attest('elasticsearch','elasticsearch-cluster:'+info.cluster_uuid),
    };
    const lease=await ctx.newLease();assert.equal(lease.shardId,shardId);
    assert.equal(lease.plan.shards[shardId].chunkCount,1200);
    const publicBuild=new PostgresCorpusBuildStore(ctx.operator,{env:second.env});
    const expected=async()=>{
     const rows=new Map();let cursor,firstPhysical;
     do{const page=await publicBuild.readPreparedFeed({...lease,shardId,limit:64,cursor});
      for(const raw of page.rows){const row=createCorpusPhysicalRow({plan:page.plan,embedding:page.embedding,shardId,row:raw});
       rows.set(row.logicalChunkId,row.rowDigest);firstPhysical??=row;}
      cursor=page.nextCursor??undefined;
     }while(cursor);
     assert.equal(rows.size,1200);return {rows,firstPhysical};
    };
    const admission=async input=>{
     // Test coordinator only: services are explicit loopback endpoints and the
     // sole mutable resource is this PG-issued random exact namespace. These
     // anonymous local clients are never presented as production credentials.
     assert.equal(input.backendId,backends[input.provider].backendId);
     assert.equal(input.backendIdentity,backends[input.provider].backendIdentity);
     assert.match(input.reservedName,/^rag_corpus_[a-f0-9]{32}$/);
     assert.equal(input.operationId,lease.plan.shards[shardId][input.provider].operationId);
     assert.equal(input.reservedName,lease.plan.shards[shardId][input.provider].reservedName);
    };
    const run=async(provider,inputLease=lease,{loseInsertAck=false,partialResponse=false}={})=>{
     const originalAdmission=async input=>{
      if(inputLease===lease)return admission(input);
      assert.equal(input.backendId,backends[input.provider].backendId);
      assert.equal(input.backendIdentity,backends[input.provider].backendIdentity);
      assert.equal(input.operationId,inputLease.plan.shards[shardId][input.provider].operationId);
      assert.equal(input.reservedName,inputLease.plan.shards[shardId][input.provider].reservedName);
     };
     const port=(provider==='milvus'?createCorpusMilvusProviderPort:createCorpusElasticsearchProviderPort)({
      enabled:true,client:provider==='milvus'?mc:ec,backend:backends[provider],assertBackendBinding:originalAdmission});
     const resource={provider,name:inputLease.plan.shards[shardId][provider].reservedName,operationId:inputLease.plan.shards[shardId][provider].operationId,
      ownerMarker:null,id:null,callsStart:sdkCalls[provider].length};resources.push(resource);
     let lost=false;
     const transport={...port,async execute(permit,command,signal){
      resource.ownerMarker=command.binding.ownerMarker;
      let result;
      if(partialResponse&&command.kind==='insert'){
       const original=ec.bulk.bind(ec);
       ec.bulk=async(...args)=>{const response=await original(...args);response.errors=true;response.items[0].create.status=409;
        response.items[0].create.error={type:'version_conflict_engine_exception',reason:'Injected test partial response'};return response;};
       try{result=await port.execute(permit,command,signal);}finally{ec.bulk=original;}
      }else result=await port.execute(permit,command,signal);
      resource.id=result.resourceId;
      if(loseInsertAck&&command.kind==='insert'&&!lost){lost=true;throw new Error('Injected response loss after settled insert.');}
      return result;
     }};
     const request={scope:inputLease.scope,requestId:inputLease.requestId,token:inputLease.token,fence:inputLease.fence,shardId,ownerToken:randomUUID()};
     if(loseInsertAck||partialResponse){
      await assert.rejects(runPostgresCorpusProviderDispatch({postgresConfig:ctx.operatorOptions,env:second.env,request,port:transport,timeoutMs:120000}),
       error=>error.code==='CORPUS_DISPATCH_UNKNOWN');
      if(loseInsertAck)assert.equal(lost,true);
      const page=await ctx.read(inputLease,provider);assert.equal(page.operation.state,'unknown');assert.ok(page.operation.publisherPinId);
      assert.equal(page.steps.filter(step=>step.kind==='insert').length,1);assert.equal(page.steps.at(-1).state,'unknown');
      const calls=sdkCalls[provider].slice(resource.callsStart);assert.equal(calls.filter(call=>call.kind===(provider==='milvus'?'insert':'bulk')).length,1);
      assert.ok(calls.every(call=>call.settled));
      report.verified[partialResponse?'partialEsConflictNeverRetried':'lostInsertAckNeverRetried']=true;
      return;
     }
     const result=await runPostgresCorpusProviderDispatch({postgresConfig:ctx.operatorOptions,env:second.env,request,port:transport,timeoutMs:120000});
     assert.equal(result.operation.state,'completed');assert.equal(result.operation.acknowledgedRows,1200);assert.equal(result.manifest.rowCount,1200);
     assert.equal(result.sealed,false);assert.equal(result.rootActivationAllowed,false);
     const steps=[];let after=0;
     do{const page=await ctx.read(inputLease,provider,after,100);steps.push(...page.steps);after=page.nextAfterSequence??0;}while(after);
     const insertSteps=steps.filter(step=>step.kind==='insert');assert.ok(insertSteps.length>1);
     assert.ok(insertSteps.every(step=>step.rowCount<=64&&step.encodedBytes<=1048576));
     assert.equal(insertSteps.reduce((total,step)=>total+step.rowCount,0),1200);
     report[provider]={actualResourceId:result.operation.resourceId,rows:1200,batches:insertSteps.length,
      manifestDigest:result.manifest.manifestDigest,publisherPinId:result.operation.publisherPinId};
     report.verified[provider+'MultiBatchActualSdk']=true;
     return result;
    };
    report.stage='actual-milvus-dispatch';await run('milvus');
    report.stage='actual-milvus-readback';
    {
     const {rows,firstPhysical}=await expected(),resource=resources.find(value=>value.provider==='milvus');
     const iterator=await mc.queryIterator({collection_name:resource.name,batchSize:64,filter:'',output_fields:Object.keys(corpusPhysicalRowToMilvus(firstPhysical)),
      consistency_level:ConsistencyLevelEnum.Strong});
     let count=0;
     for await(const batch of iterator){assert.ok(Array.isArray(batch));assert.ok(batch.length<=64);
      for(const raw of batch){const row=corpusPhysicalRowFromMilvus(raw);assert.equal(rows.get(row.logicalChunkId),row.rowDigest);rows.delete(row.logicalChunkId);count++;}}
     assert.equal(count,1200);assert.equal(rows.size,0);report.verified.milvusFullBoundedReadback=true;
    }
    report.stage='actual-es-dispatch';await run('elasticsearch');
    report.stage='actual-es-readback';
    {
     const {rows}=await expected(),resource=resources.find(value=>value.provider==='elasticsearch');
     const opened=await ec.openPointInTime({index:resource.name,keep_alive:'1m'},{maxRetries:0});let pit=opened.id,searchAfter,count=0;
     try{
      for(;;){const page=await ec.search({pit:{id:pit,keep_alive:'1m'},size:64,sort:[{_shard_doc:'asc'}],query:{match_all:{}},
       ...(searchAfter?{search_after:searchAfter}:{})},{maxRetries:0});if(page.pit_id)pit=page.pit_id;
       if(!page.hits.hits.length)break;
       for(const hit of page.hits.hits){const row=corpusPhysicalRowFromElasticsearch(hit._source);assert.equal(hit._id,row.logicalChunkId);
        assert.equal(rows.get(row.logicalChunkId),row.rowDigest);rows.delete(row.logicalChunkId);count++;}
       searchAfter=page.hits.hits.at(-1).sort;
      }
     }finally{await ec.closePointInTime({id:pit},{maxRetries:0});}
     assert.equal(count,1200);assert.equal(rows.size,0);
     const current=await ec.indices.get({index:resource.name},{maxRetries:0});assert.equal(current[resource.name].settings.index.blocks.write,'true');
     report.verified.elasticsearchFullBoundedReadbackAndWriteBlock=true;
    }
    report.stage='actual-lost-insert-ack';
    await run('elasticsearch',await ctx.newLease(),{loseInsertAck:true});
    report.stage='actual-partial-es-response';
    await run('elasticsearch',await ctx.newLease(),{partialResponse:true});
    report.verified.generationsRemainIndependent=true;report.verified.sourcesAndPinProtected=true;
    report.stage='identity-verified-resource-cleanup';
    for(const resource of resources){
     assert.match(resource.name,/^rag_corpus_[a-f0-9]{32}$/);
     assert.ok(sdkCalls[resource.provider].slice(resource.callsStart).every(call=>call.settled));
     if(resource.provider==='milvus'){
      const found=await mc.describeCollection({collection_name:resource.name});success(found);assert.equal(found.collectionID,resource.id);
      assert.equal(JSON.parse(found.schema.description).owner_marker,resource.ownerMarker);
      success(await mc.dropCollection({collection_name:resource.name}));
      const absent=await mc.hasCollection({collection_name:resource.name});success(absent);assert.equal(absent.value,false);
     }else{
      const found=await ec.indices.get({index:resource.name},{maxRetries:0});
      assert.equal(found[resource.name].settings.index.uuid,resource.id);assert.equal(found[resource.name].mappings._meta.owner_marker,resource.ownerMarker);
      const result=await ec.indices.delete({index:resource.name},{maxRetries:0});assert.equal(result.acknowledged,true);
      assert.equal(await ec.indices.exists({index:resource.name},{maxRetries:0}),false);
     }
     resource.removed=true;
    }
    report.verified.onlyTestOwnedSettledResourcesRemoved=true;
   },{chunks:1});
  }catch(error){primaryError=error;throw error;}
  finally{
   // Uncertain service mutations are retained; cleanup never deletes by a name
   // alone after a failed test. The PG fixture independently removes its secrets.
   const retained=resources.filter(value=>!value.removed).map(({provider,name,id})=>({provider,name,id}));
   if(retained.length)process.stdout.write(JSON.stringify({retainedUnverifiedTestResources:retained})+'\n');
   const closed=await Promise.allSettled([mc.closeConnection(),ec.close()]);
   if(!primaryError&&closed.some(result=>result.status==='rejected'))throw new Error('Local provider test client cleanup failed.');
  }
 });
