import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startKnowledgeRoleBrowserFixture,isFixtureStopMessage,publicFixtureFailure} from './knowledge-role-browser-fixture.mjs';

const ACCOUNTS=['alice','bob','member','viewer'],CORPORA=['corpus-a','corpus-b'];
const MODES=['failed','missing-source','configuration-changed','bound','prepared','cancelled'];
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function plain(value){assert.ok(value&&typeof value==='object'&&!Array.isArray(value));assert.ok([Object.prototype,null].includes(Object.getPrototypeOf(value)));return value;}
function keys(value,allowed){assert.ok(Reflect.ownKeys(value).every(key=>typeof key==='string'&&allowed.includes(key)));
  for(const key of Reflect.ownKeys(value)){const descriptor=Object.getOwnPropertyDescriptor(value,key);assert.ok(descriptor&&'value' in descriptor);}}
export function validateRetryBrowserOptions(value,env=process.env){
  const input=plain(value);keys(input,['runName']);assert.deepEqual(Object.keys(input),['runName']);
  assert.equal(env.RAG_INGESTION_RETRY_BROWSER_ALLOW_LOCAL_DRILL,'1');
  assert.equal(env.RAG_INGESTION_RETRY_BROWSER_DATABASE_URL,undefined);assert.equal(env.RAG_INGESTION_RETRY_BROWSER_DSN,undefined);
  assert.match(input.runName,/^t10c2-browser-t10d1b[a-z0-9]+$/);return {runName:input.runName};
}
export function parseRetryBrowserControl(value){
  const input=plain(value);assert.equal(typeof input.action,'string');
  const allowed={seed:['action','account','corpusId','mode','label'],fail:['action','account','corpusId','requestId'],
    drain:['action'],fault:['action','loseAck','hideReceipt','revealReceipts','delayEligibility']};
  assert.ok(Object.hasOwn(allowed,input.action));keys(input,allowed[input.action]);
  if(input.action==='seed'||input.action==='fail'){
    assert.ok(ACCOUNTS.includes(input.account));assert.ok(CORPORA.includes(input.corpusId));
    if(input.action==='seed'){assert.ok(MODES.includes(input.mode));assert.match(input.label,/^[a-z0-9][a-z0-9-]{0,31}$/);}
    else assert.match(input.requestId,UUID);
  }
  if(input.action==='fault')for(const field of allowed.fault.slice(1))if(input[field]!==undefined)assert.equal(typeof input[field],'boolean');
  return structuredClone(input);
}
const response=(value,status=200)=>Response.json(value,{status,headers:{'cache-control':'private, no-store'}});
const scopeOf=context=>({tenantId:context.tenantId,corpusId:context.corpusId});
const subject=context=>({...scopeOf(context),actorId:context.actorId,accessMode:context.accessMode,role:context.role,
  ...(context.apiCredentialId?{apiCredentialId:context.apiCredentialId}:{})});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

/** Dependency composition only: all ingestion/retry state belongs to the C2 fixture's actual PG LOGIN. */
export async function createNativeRetryPublicationDelegate({native,configStore,env,publicUrl,authorize}){
  const [{PostgresIngestionJobStore},{PostgresIngestionRetryStore},{resolveKnowledgeConfig,knowledgeConfigIdentity},
    {receiveIngestionUpload},{acceptIngestionRetryRequest,readIngestionRetryRequest},{IngestionRetryError,ingestionRetryFailure},
    {parseIngestionRetryEligibilityQuery},{IngestionError,INGESTION_MAX_SOURCE_BYTES,INGESTION_PREVIEW_MAX_BYTES},
    {RequestValidationError,readJsonObjectWithLimit},{KnowledgeConfigError},{RagSecurityError,canRagCapability},
    capability,{PublicationRequestQueue},{preparePublicationAsset},{runIngestionOnce},{createIngestionRetryFixtureConfig}]=await Promise.all([
    import('../../src/lib/documents/postgres-ingestion-job-store.ts'),import('../../src/lib/documents/postgres-ingestion-retry-store.ts'),
    import('../../src/lib/knowledge/config-resolver.ts'),import('../../src/lib/documents/ingestion-upload.ts'),
    import('../../src/lib/documents/ingestion-retry-http.ts'),import('../../src/lib/documents/ingestion-retry.ts'),
    import('../../src/lib/documents/ingestion-retry-eligibility.ts'),import('../../src/lib/documents/ingestion-job-store.ts'),
    import('../../src/lib/security/request-validation.ts'),import('../../src/lib/knowledge/config-store.ts'),
    import('../../src/lib/security/request-context.ts'),import('../../src/lib/documents/publication-reader-capability.ts'),
    import('../../src/lib/documents/publication-request-queue.ts'),import('../../src/lib/documents/publication-asset-store.ts'),
    import('../../src/lib/documents/ingestion-worker.ts'),import('./ingestion-retry-fixture.mjs'),
  ]);
  const store=new PostgresIngestionJobStore(native.appClient),retryStore=new PostgresIngestionRetryStore(native.appClient,{env});
  const resolveKnowledge=scope=>resolveKnowledgeConfig(scope,{client:native.appClient,env});
  const report={nativeIngestionAndRetry:true,nativeIndexPublication:false,fixedPreparationOnly:true,
    externalModelCalled:false,retryPosts:[],retryReads:[],eligibilityReads:[],uploads:[],cancels:[],controlActions:[],
    delayedEligibilityStarted:0,delayedEligibilityCompleted:0};
  const hidden=new Set();let loseAck=false,hideReceipt=false,delayEligibility=false;
  const expected=(await native.facts()).identities.operator;
  async function owned(){const current=(await native.operatorClient.query('select current_database() as database,current_user as role')).rows[0];assert.deepEqual(current,expected);}
  await owned();
  for(const corpusId of native.scope.corpora){
    const scope={tenantId:native.scope.tenantId,corpusId},current=await configStore.getState(scope);
    assert.equal(current.version,'0','Only a fresh owned knowledge scope may be initialized.');
    const config=await createIngestionRetryFixtureConfig(env),draft=await configStore.saveDraft(scope,{expectedVersion:current.version,config,
      actorId:native.accounts.alice.principalId,source:'manual'});
    await configStore.activate(scope,{expectedVersion:draft.version,draftRevision:draft.draft.revision,actorId:native.accounts.alice.principalId});
  }
  async function observedJobs(){
    const rows=(await native.operatorClient.query(`select request_id,document_id,actor_id,corpus_id,status,filename,created_at,updated_at,attempts
      from public.ingestion_jobs order by created_at,request_id limit 201`)).rows;
    assert.ok(rows.length<=200,'Owned retry UI job inventory exceeded its bound.');
    return rows.map(row=>({requestId:row.request_id,documentId:row.document_id,actorId:row.actor_id,corpusId:row.corpus_id,
      state:row.status,name:row.filename,createdAt:new Date(row.created_at).toISOString(),updatedAt:new Date(row.updated_at).toISOString(),attempts:row.attempts}));
  }
  async function drain(except){
    for(const job of await observedJobs())if(job.requestId!==except&&['queued','running'].includes(job.state))
      await store.cancel({tenantId:native.scope.tenantId,corpusId:job.corpusId},job.requestId);
  }
  async function authorizedAccount(account,corpusId){
    const request=new Request(publicUrl+'/__fixture/seed',{headers:{cookie:native.cookieFor(account),
      'x-rag-workspace-id':native.scope.tenantId,'x-rag-corpus-id':corpusId,'x-rag-expected-principal-id':native.accounts[account].principalId}});
    return authorize(request,'ingest',corpusId);
  }
  async function failJob(context,requestId){
    const job=await store.get(scopeOf(context),requestId);assert.ok(job&&job.actorId===context.actorId);
    if(job.state==='failed')return job;
    assert.equal(job.state,'queued');await drain(requestId);
    const claimed=await store.claim({leaseSeconds:60});assert.equal(claimed?.job.requestId,requestId);
    assert.equal(await store.retry(claimed.lease,{errorCode:'FIXTURE_PREPARATION_FAILED',retryable:false,delaySeconds:0}),true);
    return store.get(scopeOf(context),requestId);
  }
  async function fixedAsset(job,bytes){
    return preparePublicationAsset({...scopeOf(job),documentId:job.documentId,sourceBytes:bytes,sourceIdentityBytes:bytes,
      originalName:job.filename,contentType:job.contentType,sourceKind:'txt',embedding:{...job.knowledge.config.embedding},
      splitter:{name:'recursive',revision:'v1',chunkSize:400,chunkOverlap:40},
      chunks:[{chunkIndex:0,content:'fixed local browser preparation',trustLevel:'external',
        metadata:{knowledgeConfig:knowledgeConfigIdentity(job.knowledge)},embedding:[0.125,0.125]}]});
  }
  async function removeSource(job){
    const trigger=(await native.operatorClient.query(`select tgenabled from pg_catalog.pg_trigger
      where tgrelid='public.ingestion_upload_chunks'::regclass and tgname='ingestion_chunks_immutable' and not tgisinternal`)).rows;
    assert.deepEqual(trigger,[{tgenabled:'O'}]);
    try{
      await native.operatorClient.withTransaction('owned missing-source fault',async tx=>{
        await tx.query('alter table public.ingestion_upload_chunks disable trigger ingestion_chunks_immutable');
        try{await tx.query(`delete from public.ingestion_upload_chunks where upload_id=(select upload_id from public.ingestion_jobs
          where id=$1::uuid and tenant_id=$2 and corpus_id=$3) and chunk_index=0`,[job.id,job.tenantId,job.corpusId]);}
        finally{await tx.query('alter table public.ingestion_upload_chunks enable trigger ingestion_chunks_immutable');}
      });
    }finally{
      assert.deepEqual((await native.operatorClient.query(`select tgenabled from pg_catalog.pg_trigger
        where tgrelid='public.ingestion_upload_chunks'::regclass and tgname='ingestion_chunks_immutable' and not tgisinternal`)).rows,trigger);
    }
  }
  async function bind(job){
    const logical='connector:'+createHash('sha256').update(job.requestId).digest('hex');
    const binding=JSON.stringify({schemaVersion:'connector-document-binding/v1',scope:scopeOf(job),logicalDocumentId:logical,
      requestId:job.requestId,documentId:job.documentId});
    await native.operatorClient.query(`insert into public.connector_document_bindings
      (tenant_id,corpus_id,logical_document_id,request_id,binding_digest,binding_json) values($1,$2,$3,$4::uuid,$5,$6)`,
    [job.tenantId,job.corpusId,logical,job.requestId,'sha256:'+createHash('sha256').update(binding).digest('hex'),binding]);
  }
  async function changeConfiguration(context){
    const scope=scopeOf(context),current=await configStore.getState(scope),config=structuredClone(current.active.config);
    config.answer.contextTokenBudget=config.answer.contextTokenBudget===4000?3999:4000;
    const draft=await configStore.saveDraft(scope,{expectedVersion:current.version,config,actorId:context.actorId,source:'manual'});
    await configStore.activate(scope,{expectedVersion:draft.version,draftRevision:draft.draft.revision,actorId:context.actorId});
  }
  async function control(raw){
    const input=parseRetryBrowserControl(raw);await owned();report.controlActions.push(input.action);
    if(input.action==='drain'){await drain();return {updated:true};}
    if(input.action==='fault'){
      if(input.loseAck!==undefined)loseAck=input.loseAck;if(input.hideReceipt!==undefined)hideReceipt=input.hideReceipt;
      if(input.delayEligibility!==undefined)delayEligibility=input.delayEligibility;if(input.revealReceipts)hidden.clear();
      return {updated:true};
    }
    const context=await authorizedAccount(input.account,input.corpusId);
    if(input.action==='fail'){const job=await failJob(context,input.requestId);return {updated:true,requestId:job.requestId,state:job.state};}
    await drain();const requestId=randomUUID(),name='retry-ui-'+input.label+'.txt';
    const accepted=await store.accept({scope:scopeOf(context),requestId,filename:name,contentType:'text/plain',knowledge:await resolveKnowledge(scopeOf(context)),
      actorId:context.actorId,accessMode:context.accessMode,role:context.role,source:(async function*(){yield Buffer.from('owned retry browser fixture '+input.label);})()});
    let job=accepted.job;
    if(input.mode==='prepared'){
      const result=await runIngestionOnce({store,client:native.appClient,env,resolveKnowledge:(scope,client)=>resolveKnowledgeConfig(scope,{client,env}),prepare:fixedAsset},
        {leaseSeconds:60,heartbeatIntervalMs:10000,jobTimeoutMs:10000});
      assert.equal(result.requestId,requestId);assert.equal(result.state,'prepared');job=await store.get(scopeOf(context),requestId);
    }else if(input.mode==='cancelled')job=await store.cancel(scopeOf(context),requestId);
    else{
      job=await failJob(context,requestId);
      if(input.mode==='missing-source')await removeSource(job);
      if(input.mode==='bound')await bind(job);
      if(input.mode==='configuration-changed')await changeConfiguration(context);
    }
    return {updated:true,record:{requestId:job.requestId,documentId:job.documentId,name:job.filename,createdAt:job.createdAt,
      phase:['failed','cancelled'].includes(job.state)?'failed':'pending'},state:job.state};
  }
  async function status(context,requestId,documentId){
    assert.match(requestId??'',UUID);const scope=scopeOf(context),job=await store.get(scope,requestId);
    if(!job||job.documentId!==documentId)return {success:true,requestId,status:{state:'unknown',backendVerified:false}};
    if(job.state==='queued'||job.state==='running')return {success:true,requestId,status:{ingestionState:job.state,queueState:'queued',
      attemptState:job.state==='running'?'staging':'queued',currentlyActive:false,backendVerified:false}};
    if(job.state==='failed'||job.state==='cancelled')return {success:true,requestId,status:{ingestionState:job.state,attemptState:'failed',
      currentlyActive:false,backendVerified:false,error:{code:job.errorCode??(job.state==='cancelled'?'INGESTION_CANCELLED':'INGESTION_FAILED')}}};
    const found=await new PublicationRequestQueue(native.appClient).result(job.id,{...scope,documentId:job.documentId});
    return {success:true,requestId,status:found?{ingestionState:job.state,queueState:found.queueState,attemptState:found.attemptState,
      currentlyActive:found.currentlyActive,generation:found.generation,headRevision:found.headRevision,backendVerified:false}:
      {ingestionState:job.state,state:'unknown',backendVerified:false}};
  }
  async function handle(request,context){
    const url=new URL(request.url),action=url.searchParams.get('action');
    try{
      if(request.method==='GET'&&action==='capabilities')return response({success:true,mode:'unified',acceptsUploads:canRagCapability(context,'ingest')
        &&env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS==='true',maxFileBytes:INGESTION_MAX_SOURCE_BYTES,previewMaxBytes:INGESTION_PREVIEW_MAX_BYTES});
      await capability.assertPublicationQueuePostgresCapability(native.appClient);
      if(action==='retry'||action==='retry-eligibility')await capability.assertIngestionRetryPostgresCapability(native.appClient);
      if(request.method==='GET'&&action==='retry-eligibility'){
        const parentRequestId=parseIngestionRetryEligibilityQuery(url.searchParams),result=await retryStore.getEligibility({...subject(context),parentRequestId});
        report.eligibilityReads.push({actorId:context.actorId,corpusId:context.corpusId,parentRequestId,reason:result.eligibility.reason});
        if(delayEligibility){delayEligibility=false;report.delayedEligibilityStarted++;await pause(1500);report.delayedEligibilityCompleted++;}
        return response(result);
      }
      if(request.method==='GET'&&action==='retry'){
        const result=await readIngestionRetryRequest(url.searchParams,context,{store:retryStore});
        report.retryReads.push({actorId:context.actorId,corpusId:context.corpusId,parentRequestId:url.searchParams.get('parentRequestId'),retryRequestId:url.searchParams.get('retryRequestId')});
        // The real parent/pair authorization above always runs, even when transport observation is withheld.
        return response(hidden.has(url.searchParams.get('retryRequestId'))?{success:true,status:'not_observed',parentRequestId:result.parentRequestId,
          retryRequestId:result.retryRequestId,backendVerified:false}:result);
      }
      if(request.method==='GET')return response(await status(context,url.searchParams.get('requestId'),url.searchParams.get('documentId')));
      assert.equal(request.method,'POST');
      if(action==='retry'){
        const logged=await readJsonObjectWithLimit(request.clone(),1024);report.retryPosts.push({actorId:context.actorId,corpusId:context.corpusId,
          parentRequestId:typeof logged.parentRequestId==='string'&&UUID.test(logged.parentRequestId)?logged.parentRequestId:null,
          retryRequestId:typeof logged.retryRequestId==='string'&&UUID.test(logged.retryRequestId)?logged.retryRequestId:null});
        if(env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS!=='true')return response({success:false,error:{code:'PUBLICATION_INGEST_UNAVAILABLE',message:'Ingestion is paused.'}},503);
        const result=await acceptIngestionRetryRequest(request,context,{store:retryStore,resolveKnowledge});
        if(hideReceipt){hideReceipt=false;hidden.add(result.retryRequestId);}
        if(loseAck){loseAck=false;return response({success:false,error:{code:'FIXTURE_LOST_RETRY_ACK',message:'Owned fixture withheld an accepted response.'}},503);}
        return response(result,202);
      }
      if(action==='cancel'){
        const input=await readJsonObjectWithLimit(request,1024);assert.deepEqual(Object.keys(input),['requestId']);assert.match(input.requestId,UUID);
        const job=await store.cancel(scopeOf(context),input.requestId);report.cancels.push({actorId:context.actorId,corpusId:context.corpusId,requestId:input.requestId});
        return job?response({success:true,requestId:job.requestId,documentId:job.documentId,ingestionState:job.state}):response({success:false,error:{code:'INGESTION_NOT_FOUND',message:'Unavailable.'}},404);
      }
      assert.equal(url.searchParams.size,0);
      const accepted=await receiveIngestionUpload(request,context,{store,resolveKnowledge});
      report.uploads.push({actorId:context.actorId,corpusId:context.corpusId,requestId:accepted.job.requestId});
      return response({success:true,status:'accepted',requestId:accepted.job.requestId,documentId:accepted.job.documentId,ingestionState:accepted.job.state,replayed:accepted.replayed},202);
    }catch(error){
      if(error instanceof RagSecurityError)return response({success:false,...error.toResponseBody()},error.status);
      if(error instanceof IngestionRetryError)return response(ingestionRetryFailure(error),error.status);
      if(error instanceof KnowledgeConfigError||error instanceof IngestionError)return response({success:false,error:{code:error.code,message:error.message}},error.status);
      if(error instanceof RequestValidationError)return response({success:false,error:{code:error.code,message:'Request rejected.'}},error.status);
      return response(publicFixtureFailure().body,503);
    }
  }
  async function stats(){
    await owned();const jobs=await observedJobs(),links=(await native.operatorClient.query(`select tenant_id,corpus_id,parent_request_id,retry_request_id,root_request_id,depth
      from public.ingestion_manual_retries order by created_at limit 201`)).rows;
    assert.ok(links.length<=200);
    return {...report,jobs,links:links.map(row=>({tenantId:row.tenant_id,corpusId:row.corpus_id,parentRequestId:row.parent_request_id,
      retryRequestId:row.retry_request_id,rootRequestId:row.root_request_id,depth:row.depth})),hiddenReceiptCount:hidden.size};
  }
  return {handle,control,stats};
}

export async function startIngestionRetryBrowserFixture(options){
  const checked=validateRetryBrowserOptions(options);
  return startKnowledgeRoleBrowserFixture({...checked,createPublications:createNativeRetryPublicationDelegate});
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  let fixture,stopRequested=false;
  const stop=()=>{stopRequested=true;if(fixture)void fixture.close().catch(()=>{process.exitCode=1;});};
  process.once('SIGTERM',stop);process.once('SIGINT',stop);process.once('disconnect',stop);
  process.on('message',message=>{if(process.connected===true&&typeof process.send==='function'&&isFixtureStopMessage(message))stop();});
  process.channel?.unref();
  try{fixture=await startIngestionRetryBrowserFixture({runName:process.argv[2]});if(stopRequested)await fixture.close();}
  catch{console.error(JSON.stringify(publicFixtureFailure().body));process.exitCode=1;}
}
