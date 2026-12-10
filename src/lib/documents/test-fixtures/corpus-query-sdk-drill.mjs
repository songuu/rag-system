import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {writeFile,unlink} from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import {Client as ElasticsearchClient} from '@elastic/elasticsearch';
import {MilvusClient,ConsistencyLevelEnum} from '@zilliz/milvus2-sdk-node';
import {grantApplicationRole,grantCorpusTrustedSealCoordinatorRole,grantCorpusRootPublisherRole,grantCorpusQueryReaderRole} from '../../../../scripts/migrate-postgres.mjs';
import {seedCorpusBuildFixture} from './corpus-build-fixture.mjs';
import {listenOnFetchReadyLoopback,closeLoopbackServer} from '../../../../scripts/tests/fetch-ready-server.mjs';

const hash=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const narrow=o=>({host:o.host,port:o.port,database:o.database,user:o.user,password:o.password});
function success(value){assert.equal((value.status??value).error_code,'Success');}
async function denied(work,provider){
  try{const result=await work();const status=result?.status??result;
    if(provider==='milvus'&&(status?.code===7||['PermissionDenied','Unauthenticated'].includes(status?.error_code)))return;
  }catch(error){
    if(provider==='milvus'&&[7,16].includes(Number(error.code)))return;
    if(provider==='elasticsearch'&&[401,403].includes(error.statusCode??error.meta?.statusCode))return;
    throw new Error('Authentication oracle returned a non-authorization failure.');
  }
  assert.fail('Read-only authentication oracle unexpectedly permitted the operation.');
}
async function roleClient(ctx,label,grant){
  const role='query_'+label+'_'+randomBytes(8).toString('hex'),password=randomBytes(32).toString('hex');
  await ctx.db.query(`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);
  await grant(ctx.db,role);const config={...narrow(ctx.options),user:role,password};
  const client=new pg.Client({...config,connectionTimeoutMillis:3000,statement_timeout:30000});client.on('error',()=>{});ctx.addClient(client);await client.connect();
  return {client,config,role};
}
export async function createCorpusQueryModelOracle(){
  const counts={chat:0,embedding:0,metadata:0},version='0.15.1',embeddingDigest='b'.repeat(64),embeddingName='rag-publication-'+embeddingDigest+':latest';
  const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    // Cold route imports can delay idle timers and reset a pooled socket before
    // this controlled oracle receives its first chat. It needs no connection pool.
    res.setHeader('connection','close');
    res.setHeader('content-type','application/json');
    if(req.url==='/api/tags'){counts.metadata++;return res.end(JSON.stringify({models:[{name:'llama3.1:latest',digest:'a'.repeat(64)},{name:embeddingName,digest:embeddingDigest}]}));}
    if(req.url==='/api/version'){counts.metadata++;return res.end(JSON.stringify({version}));}
    if(req.url==='/api/show')return res.end(JSON.stringify({capabilities:['completion'],details:{family:'llama'}}));
    if(req.url==='/api/chat'){counts.chat++;const input=JSON.parse(body);res.setHeader('content-type',input.stream?'application/x-ndjson':'application/json');
      return res.end(JSON.stringify({model:input.model,created_at:new Date().toISOString(),message:{role:'assistant',content:'资料提供了 corpus 的检索说明。[1]'},done:true,done_reason:'stop',prompt_eval_count:12,eval_count:8,total_duration:1})+'\n');}
    if(req.url?.includes('embed'))counts.embedding++;
    res.statusCode=404;res.end(JSON.stringify({error:'Fixture endpoint not implemented.'}));
  });
  const base=await listenOnFetchReadyLoopback(server,async(origin,signal)=>{
    const response=await fetch(origin+'/api/tags',{signal});assert.equal(response.status,200);await response.json();
  });
  assert.equal(base,`http://127.0.0.1:${server.address().port}`,'Oracle must use its owned, HTTP-verified listener.');
  return {counts,embeddingName,version,base,
    revision:hash(JSON.stringify({schema:'ollama-publication/v1',digest:embeddingDigest,runtimeVersion:version,numCtx:8192,truncate:false})),
    async close(){await closeLoopbackServer(server);}};
}
async function seedFirstGenerationTwo(ctx,knowledge,env){
  const [{PostgresDocumentPublicationStore},{PostgresPublicationAssetStore,preparePublicationAsset},{materializePublicationManifests},{knowledgeConfigIdentity}]=await Promise.all([
    import('../publication-control-cas.ts'),import('../publication-asset-store.ts'),import('../publication-publisher.ts'),import('../../knowledge/config-resolver.ts')]);
  const {scope}=ctx,documentId=ctx.fixture.docs[0].documentId,source=Buffer.from('Shared corpus canonical source '+randomUUID());
  const prepared=preparePublicationAsset({...scope,documentId,sourceBytes:source,sourceIdentityBytes:source,originalName:'canonical-reference.txt',contentType:'text/plain',sourceKind:'text',
    documentMetadata:{category:'engineering',published:true},embedding:{...knowledge.config.embedding},splitter:{name:'fixture',revision:'v1',chunkSize:500,chunkOverlap:0},
    chunks:[0,1].map(chunkIndex=>({chunkIndex,content:'Shared corpus canonical evidence page '+(chunkIndex+1)+'.',trustLevel:'external',source:'canonical-preview.pdf',page:chunkIndex+1,
      startOffset:chunkIndex*50,endOffset:chunkIndex*50+46,embedding:Array.from({length:768},(_,i)=>[.1,-.2,1e-8,Math.PI,1/3,-1.23456789][i%6]),metadata:{knowledgeConfig:knowledgeConfigIdentity(knowledge)}}))});
  const control=new PostgresDocumentPublicationStore(ctx.fixture.client),assets=new PostgresPublicationAssetStore(ctx.fixture.client);
  const begun=await control.begin({...scope,documentId,idempotencyKey:randomUUID(),contentVersion:prepared.contentVersion,manifestDigest:prepared.manifestDigest,
    physicalCollection:'rag_publication_'+randomBytes(16).toString('hex'),requiredProviders:['milvus','elasticsearch']});
  const attempt=await control.claim(begun,120000);await assets.stage(attempt,prepared);
  const manifests=materializePublicationManifests({...scope,enforceIsolation:true,allowedTrustLevels:['trusted','reviewed','external','quarantined']},attempt,prepared);
  const indexName='codex-generation-seal-'+randomBytes(16).toString('hex'),indexUuid='query_'+randomBytes(16).toString('hex'),diagnostic='sha256:'+'d'.repeat(64);
  await ctx.db.query("insert into elasticsearch_publication_operations(operation_id,tenant_id,corpus_id,document_id,generation,revision,manifest_digest,physical_collection,content_version,index_name,owner_marker,state,index_uuid) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'bound',$12)",
    [randomUUID(),scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,prepared.manifestDigest,attempt.physicalCollection,prepared.contentVersion,indexName,randomBytes(32).toString('hex'),indexUuid]);
  for(const[provider,name,id,profile,manifest]of[['milvus',attempt.physicalCollection,(BigInt('0x'+randomBytes(7).toString('hex'))+BigInt(1)).toString(),'milvus-exclusive-strong-v1',manifests.milvusManifestJson],['elasticsearch',indexName,indexUuid,'elasticsearch-write-block-pit-v1',manifests.elasticsearchManifestJson]]){
    await ctx.db.query('select rag_record_publication_seal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',[scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,attempt.physicalCollection,provider,name,id,profile,diagnostic,diagnostic,manifest]);
  }
  await ctx.db.query('select rag_publish_document_generation($1,$2,$3,$4,$5,$6,$7,$8)',[scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,attempt.physicalCollection,prepared.manifestDigest]);
  assert.equal(attempt.generation,'2');return {documentId,prepared,attempt,env};
}

export async function runCorpusQuerySdkDrill({ctx,stack}){
  const [{TrustedCorpusSealService},{corpusBuildShardId},{PostgresCorpusRootPublicationStore},{PostgresCorpusCandidateReaderStore},credentials,provider,engine,
    {assertCorpusQueryReaderPostgresCapability},{resolveKnowledgeConfig},{createRagSecret,hashRagSecret}]=await Promise.all([
    import('../corpus-trusted-seal-service.ts'),import('../corpus-build-protocol.ts'),import('../corpus-root-publication.ts'),import('../corpus-candidate-read.ts'),
    import('../corpus-query-credentials.ts'),import('../corpus-query-provider.ts'),import('../corpus-query.ts'),import('../corpus-query-reader-capability.ts'),
    import('../../knowledge/config-resolver.ts'),import('../../security/session.ts')]);
  const {db,report}=ctx;
  // Bootstrap a fresh corpus before any documents exist. Changing an already
  // active embedding identity would correctly require a rebuild authorization.
  const scope={tenantId:ctx.scope.tenantId,corpusId:ctx.scope.corpusId+'-query'};
  const scopedContext={...ctx,scope};
  const newLease=async()=>{
    const requestId=randomUUID(),knowledge=(await db.query('select rag_corpus_build_configuration($1,$2) result',[scope.tenantId,scope.corpusId])).rows[0].result;
    const call=async(name,args)=>(await ctx.operator.query('select public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') result',args)).rows[0].result;
    await call('rag_request_corpus_build',[requestId,scope.tenantId,scope.corpusId,knowledge]);
    const lease=await call('rag_claim_corpus_build',[requestId,scope.tenantId,scope.corpusId,'0',300]);
    const input={scope,requestId,token:lease.lease.token,fence:lease.lease.fence};
    return {...input,plan:await call('rag_prepare_corpus_shard_intents',[requestId,scope.tenantId,scope.corpusId,input.token,input.fence])};
  };
  report.profile='t08-corpus-query-authenticated-sdk/v1';report.stack=stack.metadata;
  report.providerCalls='actual-authenticated-readonly-sdk';report.rawPreparedSourcesUseSyntheticSqlSeals=true;report.productionAuthorized=false;
  report.modelCalls={generation:'local-controlled-http-oracle',embedding:'fixed-offline-F32-engine-only'};
  const stage=async value=>{report.stage=value;await writeFile(ctx.reportPath,JSON.stringify(report,null,2));process.stdout.write(JSON.stringify({corpusQueryStage:value})+'\n');};
  const local=await createCorpusQueryModelOracle(),manifestPath=path.resolve('.codex-tmp/t08-provider-dispatch-'+report.fixtureId,'query-credentials.json');
  const globalPrior=new Map();let app,pgReader,coordinator,publisher,env,manifest,readers,first,root,actor,security,bearer;
  const probes=[];
  try{
    await stage('prepare-130-current-documents');
    const config=structuredClone(ctx.fixture.knowledge.config);config.embedding.revision=local.revision;config.retrieval.strategy='keyword';config.retrieval.topK=3;
    config.metadata.filter=[{field:'file_type',operator:'eq',value:'text'}];
    config.retrieval.policy.denseCandidateK=16;config.retrieval.policy.lexicalCandidateK=16;config.answer.model='llama3.1';
    await db.query("insert into corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'integration')",[scope.tenantId,scope.corpusId]);
    let state=await ctx.fixture.configStore.getState(scope);
    state=await ctx.fixture.configStore.saveDraft(scope,{expectedVersion:state.version,config,actorId:'query-fixture',source:'manual'});
    await ctx.fixture.configStore.activate(scope,{expectedVersion:state.version,draftRevision:state.draft.revision,actorId:'query-fixture'});
    const fixtureEnv={...ctx.fixture.env,OLLAMA_BASE_URL:local.base,MODEL_PROVIDER:'ollama',EMBEDDING_PROVIDER:'ollama'};
    const knowledge=await resolveKnowledgeConfig(scope,{client:ctx.fixture.client,env:fixtureEnv});
    await seedCorpusBuildFixture(db,{scope,documentIds:[ctx.fixture.docs[0].documentId]});
    first=await seedFirstGenerationTwo(scopedContext,knowledge,fixtureEnv);
    const ids=Array.from({length:129},(_,i)=>'query-document-'+String(i).padStart(3,'0')+'.txt');
    await seedCorpusBuildFixture(db,{scope,documentIds:ids});
    assert.equal(new Set([first.documentId,...ids].map(corpusBuildShardId)).size,8);
    const cluster=await stack.adminElasticsearch.info(),backends={milvus:await ctx.attest('milvus','test-authenticated-container:'+stack.metadata.containers.find(c=>c.service==='milvus').id),
      elasticsearch:await ctx.attest('elasticsearch','elasticsearch-cluster:'+cluster.cluster_uuid)};
    coordinator=await roleClient(ctx,'seal',grantCorpusTrustedSealCoordinatorRole);publisher=await roleClient(ctx,'publisher',grantCorpusRootPublisherRole);
    pgReader=await roleClient(ctx,'reader',grantCorpusQueryReaderRole);app=await roleClient(ctx,'app',grantApplicationRole);
    await assertCorpusQueryReaderPostgresCapability(pgReader.client);
    actor={actorId:randomUUID(),accessMode:'oidc',role:'owner',apiCredentialId:null};
    await db.query('insert into rag_auth_principals(id,issuer,subject) values($1,$2,$3)',[actor.actorId,'https://query-fixture.invalid',actor.actorId]);
    await db.query("insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'owner')",[actor.actorId,scope.tenantId]);
    await db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')",[actor.actorId,scope.tenantId,scope.corpusId]);
    const credentialId=randomUUID();bearer=createRagSecret('api');const created=new Date(),expires=new Date(Date.now()+3600000);
    await db.query('insert into rag_auth_api_credentials(id,token_hash,principal_id,tenant_id,corpus_id,role,created_at,expires_at) values($1,$2,$3,$4,$5,$6,$7,$8)',
      [credentialId,hashRagSecret('api',bearer),actor.actorId,scope.tenantId,scope.corpusId,'owner',created,expires]);
    security={...scope,actorId:actor.actorId,accessMode:'oidc',role:'owner',enforceIsolation:true,requestId:'query-sdk',apiCredentialId:credentialId};
    const serviceConfig={enabled:true,operatorPostgres:narrow(ctx.operatorOptions),coordinatorPostgres:coordinator.config,
      milvus:{...stack.milvus,backend:backends.milvus},elasticsearch:{...stack.elasticsearch,backend:backends.elasticsearch},env:fixtureEnv,timeoutMs:30000};
    const lease=await newLease();assert.equal(lease.plan.shards.filter(s=>s.chunkCount).length,8);
    const seals=[];for(const shard of lease.plan.shards){await stage('real-trusted-seals-shard-'+shard.shardId);const sealed=await new TrustedCorpusSealService(serviceConfig).buildAndSeal({scope,requestId:lease.requestId,token:lease.token,fence:lease.fence,shardId:shard.shardId});assert.equal(sealed.state,'sealed');seals.push(sealed);}
    const pub=new PostgresCorpusRootPublicationStore(publisher.client);
    const commitRoot=async(build,shards)=>{const head=await pub.readHead({scope,actor});const prepared=await pub.prepare({scope,operationId:randomUUID(),requestId:build.requestId,leaseToken:build.token,buildFence:build.fence,
      body:{actor,expected:{headRevision:head.headRevision,visibilityEpoch:head.visibilityEpoch,rootId:head.rootId},planDigest:build.plan.planDigest,shards}});
      return (await pub.commit({scope,operationId:prepared.operationId,leaseToken:build.token,buildFence:build.fence,intentDigest:prepared.intentDigest})).root;};
    root=await commitRoot(lease,seals.map(s=>({shardId:s.shardId,kind:'seal',sealAttemptId:s.sealAttemptId})));
    assert.equal(root.documentCount,130);assert.equal(root.chunkCount,131);assert.equal(root.shards.length,8);assert.equal(root.shards.flatMap(s=>s.providers).length,16);
    const provision=async(current,label)=>{
      const suffix=randomBytes(6).toString('hex'),profiles=[],secrets={};
      for(const kind of ['milvus','elasticsearch']){
        const username='query_'+kind.slice(0,2)+'_'+label+'_'+suffix,role='reader_'+kind.slice(0,2)+'_'+label+'_'+suffix,password='Aa1'+randomBytes(24).toString('hex');
        const expected={provider:kind,...backends[kind],username,role,resources:current.shards.flatMap(s=>s.providers.filter(p=>p.provider===kind).map(p=>p.resourceName)).sort()};
        const passwordKey='RAG_CORPUS_QUERY_'+kind.toUpperCase()+'_'+label.toUpperCase();secrets[passwordKey]=password;
        if(kind==='milvus'){
          success(await stack.adminMilvus.createRole({roleName:role}));success(await stack.adminMilvus.createUser({username,password}));success(await stack.adminMilvus.addUserToRole({username,roleName:role}));
          for(const grant of credentials.buildCorpusMilvusQueryReaderGrants(expected))success(await stack.adminMilvus.grantPrivilegeV2(grant));
          profiles.push({...expected,passwordRef:'env:'+passwordKey,endpoint:{address:stack.milvus.address,tls:false,caRef:null}});
        }else{
          assert.equal((await stack.adminElasticsearch.security.putRole({name:role,...credentials.buildCorpusElasticsearchQueryReaderRole(expected)})).role.created,true);
          assert.equal((await stack.adminElasticsearch.security.putUser({username,password,roles:[role]})).created,true);
          profiles.push({...expected,passwordRef:'env:'+passwordKey,endpoint:{node:stack.elasticsearch.node,caRef:'env:RAG_CORPUS_QUERY_CA'}});
        }
      }
      return {manifest:credentials.parseCorpusQueryCredentialManifest({profile:'corpus-query-credentials/v1',profiles}),secrets};
    };
    await stage('provision-exact-readonly-credentials');
    const initial=await provision(root,'initial');manifest=initial.manifest;readers=credentials.corpusQueryExpectedReaders(manifest);
    env={...fixtureEnv,...initial.secrets,RAG_CORPUS_QUERY_CA:stack.elasticsearch.ca,RAG_CORPUS_QUERY_MODE:'private-canary',RAG_UNIFIED_PUBLICATION_MODE:'active',
      RAG_CORPUS_QUERY_CREDENTIALS_FILE:manifestPath,RAG_CORPUS_QUERY_DATABASE_URL:`postgresql://${pgReader.config.user}:${pgReader.config.password}@127.0.0.1:${ctx.options.port}/${ctx.options.database}`,
      RAG_CORPUS_QUERY_POSTGRES_SSL_MODE:'disable',DATABASE_URL:`postgresql://${app.config.user}:${app.config.password}@127.0.0.1:${ctx.options.port}/${ctx.options.database}`,POSTGRES_SSL_MODE:'disable',
      RAG_ACCESS_MODE:'oidc',RAG_OIDC_ISSUER:'https://query-fixture.invalid',RAG_OIDC_CLIENT_ID:'query-fixture',RAG_OIDC_CLIENT_SECRET:'fixture-only-secret',RAG_AUTH_PUBLIC_URL:'https://query-fixture.invalid',
      RAG_EVAL_TOKEN:bearer,RAG_SEMANTIC_ROUTER:'off',RAG_ALLOWED_LLM_MODELS:'llama3.1',RAG_ALLOWED_EMBEDDING_MODELS:local.embeddingName,
      RAG_CITATION_KEYS:JSON.stringify({test:Buffer.alloc(32,7).toString('base64')}),RAG_CITATION_ACTIVE_KEY_ID:'test',RAG_CITATION_ISSUER:'query-fixture',RAG_CITATION_ENVIRONMENT:'isolated-test'};
    env.POSTGRES_URL=env.DATABASE_URL;
    await writeFile(manifestPath,JSON.stringify(manifest),{mode:0o600,flag:'wx'});
    for(const [key,value] of Object.entries(env)){globalPrior.set(key,process.env[key]);process.env[key]=value;}
    const store=new PostgresCorpusCandidateReaderStore(pgReader.client),counts={open:0,dense:0,lexical:0,point:0,embedding:0},queryScope={...scope,enforceIsolation:true,allowedTrustLevels:['trusted','reviewed','external']};
    const queryPort=()=>{const real=provider.createCorpusQueryRecallPort({manifest,env});return Object.fromEntries(Object.keys(real).map(key=>[key,async(...args)=>{
      if(key in counts)counts[key]++;try{return await real[key](...args);}catch(error){report.firstQueryFailure??={operation:key,name:error.name,code:error.code};throw error;}
    }]));};
    const invoke=changes=>engine.retrieveCorpusQuery({store,scope,actor,trust:['external'],port:queryPort(),query:'corpus',topK:3,strategy:'hybrid',policy:config.retrieval.policy,metadataFilter:[],
      embedding:async()=>{counts.embedding++;return Array.from({length:768},(_,i)=>[.1,-.2,1e-8,Math.PI,1/3,-1.23456789][i%6]);},...changes});
    const mp=manifest.profiles.find(p=>p.provider==='milvus'),ep=manifest.profiles.find(p=>p.provider==='elasticsearch');
    const makeM=(username,password)=>{const client=new MilvusClient({address:stack.milvus.address,...(username?{username,password}:{}),timeout:5000,maxRetries:0,isGlobal:false,__SKIP_CONNECT__:true,channelOptions:{'grpc.enable_retries':0}});probes.push(()=>client.closeConnection());return client;};
    const makeE=(username,password)=>{const client=new ElasticsearchClient({node:stack.elasticsearch.node,...(username?{auth:{username,password}}:{}),tls:{ca:stack.elasticsearch.ca},maxRetries:0,requestTimeout:5000});probes.push(()=>client.close());return client;};
    const readerM=makeM(mp.username,env[mp.passwordRef.slice(4)]),readerE=makeE(ep.username,env[ep.passwordRef.slice(4)]),collection=mp.resources[0],index=ep.resources[0];
    await stage('preflight-actual-reader-effective-permissions');
    const description=await readerM.describeUser({username:mp.username,includeRoleInfo:true,timeout:5000}),grants={
      [mp.role]:await readerM.listGrants({roleName:mp.role,db_name:'*',timeout:5000}),public:await readerM.listGrants({roleName:'public',db_name:'*',timeout:5000})};
    report.readerPermissionFacts={milvus:{description,grants},elasticsearch:{identity:await readerE.security.authenticate(),privileges:await readerE.security.getUserPrivileges()}};
    credentials.assertCorpusMilvusQueryReaderPrivileges(readers.find(r=>r.provider==='milvus'),description,grants);
    credentials.assertCorpusElasticsearchQueryReaderPrivileges(readers.find(r=>r.provider==='elasticsearch'),report.readerPermissionFacts.elasticsearch.identity,report.readerPermissionFacts.elasticsearch.privileges);
    await stage('preflight-actual-reader-physical-identities');
    const [{withCorpusCandidateReaderPin},{parseCorpusQueryResourceBinding},schema]=await Promise.all([import('../corpus-candidate-read.ts'),import('../corpus-query-resources.ts'),import('../corpus-provider-schema.ts')]);
    const identityView=await store.readView({scope,actor,trust:['external']});
    await withCorpusCandidateReaderPin({store,scope,view:identityView},async work=>{
      const proofs=await work.readResourceProofs();
      for(const proof of proofs.resources){const binding=parseCorpusQueryResourceBinding(proof);
        report.preflightResource={provider:proof.provider,shardId:proof.shardId,operation:'identity'};
        const observed=proof.provider==='milvus'?await work.track(()=>schema.inspectCorpusMilvusSealIdentity(readerM,binding))
          :await work.track(()=>schema.inspectCorpusElasticsearchSealIdentity(readerE,binding));
        assert.equal(observed.schemaDigest,proof.schemaDigest);
        if(proof.provider==='milvus'){report.preflightResource.operation='getLoadState';const state=await work.track(()=>readerM.getLoadState({collection_name:binding.reservedName,timeout:5000}));success(state);assert.equal(state.state,'LoadStateLoaded');}
      }
    });
    await stage('real-eight-shard-query-adapter');
    const semantic=await invoke({strategy:'semantic'});assert.equal(semantic.candidates.length,3);assert.equal(counts.dense,8);
    const keyword=await invoke({strategy:'keyword'});assert.equal(keyword.candidates.length,3);assert.equal(counts.lexical,1);
    const hybrid=await invoke({strategy:'hybrid'});assert.equal(hybrid.candidates.length,3);assert.equal(counts.dense,16);assert.equal(counts.lexical,2);
    const page=await invoke({strategy:'hybrid',metadataFilter:[{field:'page_number',operator:'eq',value:2}]});assert.equal(page.candidates.length,1);assert.equal(page.candidates[0].candidate.documentId,first.documentId);assert.equal(page.candidates[0].candidate.page,2);
    const custom=await invoke({strategy:'keyword',metadataFilter:[{field:'category',operator:'eq',value:'engineering'}]});assert.equal(custom.candidates.length,2);
    const fileType=await invoke({strategy:'keyword',fileType:'pdf',documentId:first.documentId});assert.equal(fileType.candidates.length,2);assert.equal(fileType.candidates.every(c=>c.candidate.filterMetadata.file_type==='text'),true);
    const beforeEmpty={...counts},empty=await invoke({metadataFilter:[{field:'filename',operator:'eq',value:'absent.txt'}]});assert.equal(empty.candidates.length,0);assert.deepEqual(counts,beforeEmpty);
    const selected=page.candidates[0].candidate;
    const point=await engine.pointCorpusQuery({store,scope,actor,trust:['external'],port:queryPort(),documentId:first.documentId,logicalChunkId:selected.logicalChunkId,metadataFilter:[]});
    assert.equal(point.candidate.content,selected.content);assert.equal(counts.point,1);
    await stage('actual-reader-authentication-and-write-denials');
    const probeM=client=>client.query({collection_name:collection,filter:'id == "pub:'+ '0'.repeat(64)+'"',output_fields:['id'],consistency_level:ConsistencyLevelEnum.Strong,limit:1,timeout:5000});
    for(const client of [makeM(),makeM(mp.username,'WrongPasswordFixture')])await denied(()=>probeM(client),'milvus');
    for(const client of [makeE(),makeE(ep.username,'WrongPasswordFixture')])await denied(()=>client.search({index,query:{match_none:{}}}),'elasticsearch');
    await denied(()=>readerM.deleteEntities({collection_name:collection,expr:'id == "pub:'+ '0'.repeat(64)+'"',timeout:5000}),'milvus');
    await denied(()=>readerE.indices.putSettings({index,settings:{refresh_interval:'1s'}}),'elasticsearch');
    await stage('real-runtime-http-and-evaluation-consumers');
    const [{searchPublishedDocuments,searchPublishedDocumentsForAnswer},{previewCorpusCitation},{createPublicationEvalRuntime},{NextRequest},modelConfig]=await Promise.all([
      import('../publication-search-runtime.ts'),import('../corpus-query-runtime.ts'),import('../../rag/eval/publication-eval-runtime.ts'),import('next/server.js'),import('../../model-config.ts')]);
    modelConfig.getModelFactory().reloadConfig();
    const runtimeInput={query:'corpus',strategy:'keyword',topK:3,scope:queryScope,security,metadataFilter:[{field:'page_number',operator:'eq',value:2}]};
    const searched=await searchPublishedDocuments(runtimeInput,env);assert.equal(searched.evidence.length,1);assert.equal(searched.diagnostics.corpus.productionAuthorized,false);
    const answered=await searchPublishedDocumentsForAnswer(runtimeInput,env);assert.ok('corpus'in answered);assert.equal('view'in answered,false);
    const citations=await answered.corpus.issueCitations({answer:'说明[1]',servedEvidence:answered.result.evidence,security});assert.equal(citations.items.length,1);
    const locator=citations.items[0].locator,preview=await previewCorpusCitation({locator,security},env);assert.equal(preview.content,searched.evidence[0].content);
    const headers={authorization:'Bearer '+bearer,'content-type':'application/json'};
    const {POST:searchPost}=await import('../../../app/api/document-search/route.ts');
    const searchResponse=await searchPost(new NextRequest('https://query-fixture.invalid/api/document-search',{method:'POST',headers,body:JSON.stringify({query:'corpus',metadataFilter:[{field:'page_number',operator:'eq',value:2}]})}));
    assert.equal(searchResponse.status,200);assert.equal((await searchResponse.json()).count,1);
    await stage('real-evaluation-identity-observation');
    const evalRuntime=createPublicationEvalRuntime({projectRoot:process.cwd(),model:'llama3.1',topK:3},{env:()=>env});
    const observation=await evalRuntime.observeRuntime();assert.equal(observation.index.corpus.profile,'corpus-query/v1');assert.equal(observation.index.corpus.resourceVectorDigest,root.resourceVectorDigest);
    const askInput={question:'请根据 corpus 资料说明其内容。',corpusId:scope.corpusId,topK:3,similarityThreshold:0,llmModel:'llama3.1',embeddingModel:local.embeddingName,storageBackend:'milvus',executionMode:'sync'};
    await stage('real-authenticated-ask-http');
    const {redactErrorForLog}=await import('../../security/error-redaction.ts');
    globalThis.__t08ObserveQueryAskFailure=error=>{
      try{report.askOriginalFailure={...redactErrorForLog(error),code:typeof error.code==='string'&&/^[A-Z0-9_]+$/.test(error.code)?error.code:undefined,
        stackFrames:typeof error.stack==='string'?error.stack.split('\n').map(line=>line.trim()).filter(line=>line.startsWith('at ')).slice(0,8):[]};}
      catch{report.askOriginalFailure={name:'Error',message:'Fixture error observer could not inspect this failure.'};}
    };
    const askResponse=await evalRuntime.invokeAsk({question:'请根据 corpus 资料说明其内容。',scope:queryScope,topK:3,similarityThreshold:0,llmModel:'llama3.1',embeddingModel:local.embeddingName});
    const ask=await askResponse.json();
    if(askResponse.status!==200){
      report.askHttpFailure={status:askResponse.status,code:ask.code};
      // Capture a thrown executor error only after the genuine HTTP path fails;
      // do not warm model or authority caches ahead of the successful HTTP test.
      try{
        const [{prepareAskRequest},{executePublishedAsk}]=await Promise.all([import('../../../app/api/ask/prepared-request.ts'),import('../../../app/api/ask/publication-runtime.ts')]);
        const askRequest=new NextRequest('https://query-fixture.invalid/api/ask',{method:'POST',headers,body:JSON.stringify(askInput)});
        const prepared=await prepareAskRequest(new NextRequest(askRequest.clone()),randomUUID());
        await executePublishedAsk(askRequest,prepared);
      }catch(error){
        report.askExecutorFailure={name:error.name,code:error.code,
          ...(typeof error.message==='string'&&/^(The requested module |Cannot find module |Cannot find package )/.test(error.message)?{moduleMessage:error.message.slice(0,1000)}:{}),
          stackFrames:typeof error.stack==='string'?error.stack.split('\n').slice(1,7).map(line=>line.trim()):[]};
      }
    }
    assert.equal(askResponse.status,200);assert.equal(ask.success,true);assert.equal(ask.modelUsage.embedding,false);assert.equal(ask.retrievalDetails.diagnostics.corpus.profile,'corpus-query/v1');assert.ok(ask.citations.items.length>0);assert.ok(local.counts.chat>0);assert.equal(local.counts.embedding,0);
    await stage('real-authenticated-citation-preview-http');
    const {POST:previewPost}=await import('../../../app/api/ask/citations/preview/route.ts');
    const previewResponse=await previewPost(new NextRequest('https://query-fixture.invalid/api/ask/citations/preview',{method:'POST',headers,body:JSON.stringify({locator:ask.citations.items[0].locator})}));assert.equal(previewResponse.status,200);
    await stage('incremental-seal-with-long-lived-readers-and-seven-reused-shards');
    const next=await newLease(),changedShard=corpusBuildShardId(first.documentId);
    const incremental=await new TrustedCorpusSealService({...serviceConfig,expectedReaders:readers}).buildAndSeal({scope,requestId:next.requestId,token:next.token,fence:next.fence,shardId:changedShard});assert.equal(incremental.state,'sealed');
    const nextRoot=await commitRoot(next,root.shards.map(s=>s.shardId===changedShard?{shardId:s.shardId,kind:'seal',sealAttemptId:incremental.sealAttemptId}:{shardId:s.shardId,kind:'reuse',fromRootId:root.rootId}));
    assert.equal(nextRoot.shards.filter(s=>s.reusedFromRootId===root.rootId).length,7);
    const newShard=nextRoot.shards.find(s=>s.shardId===changedShard),newM=newShard.providers.find(p=>p.provider==='milvus'),newE=newShard.providers.find(p=>p.provider==='elasticsearch');
    await denied(()=>readerM.query({collection_name:newM.resourceName,filter:'id == "pub:'+ '0'.repeat(64)+'"',output_fields:['id'],limit:1,timeout:5000}),'milvus');
    await denied(()=>readerE.search({index:newE.resourceName,query:{match_none:{}}}),'elasticsearch');
    await assert.rejects(previewCorpusCitation({locator,security},env),error=>error.status===503);
    const replacement=await provision(nextRoot,'rot');manifest=replacement.manifest;Object.assign(env,replacement.secrets);
    for(const [key,value]of Object.entries(replacement.secrets)){globalPrior.set(key,process.env[key]);process.env[key]=value;}
    await writeFile(manifestPath,JSON.stringify(manifest));
    assert.equal((await previewCorpusCitation({locator,security},env)).content,preview.content,'logical v2 locator survives physical rebuild');
    const rebuilt=await searchPublishedDocuments(runtimeInput,env);assert.equal(rebuilt.evidence[0].id,searched.evidence[0].id);
    const rebuiltAnswer=await searchPublishedDocumentsForAnswer(runtimeInput,env);await rebuiltAnswer.corpus.assertCurrent();
    await assert.rejects(evalRuntime.invokeAsk({question:'请根据 corpus 资料说明其内容。',scope:queryScope,topK:3,similarityThreshold:0,llmModel:'llama3.1',embeddingModel:local.embeddingName}),/request-binding-mismatch/);
    await stage('withdrawal-invalidates-citation-and-answer-authority');
    await db.query('update document_publication_heads set revoked=true,active_generation=null,generation=generation+1,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[scope.tenantId,scope.corpusId,first.documentId]);
    await assert.rejects(previewCorpusCitation({locator,security},env),error=>error.code==='RAG_CITATION_SOURCE_UNAVAILABLE');
    await assert.rejects(rebuiltAnswer.corpus.assertCurrent(),error=>error.code==='RAG_CITATION_SOURCE_UNAVAILABLE');
    const withdrawn=await searchPublishedDocuments(runtimeInput,env);assert.equal(withdrawn.evidence.length,0);
    report.verified={...(report.verified??{}),documents130:true,nonemptyShards8:true,actualTrustedProviderSeals16:true,currentGeneration2:true,
      independentQueryReaderPostgres7:true,exactReaderResourceGrants:true,selfEffectivePrivileges:true,realDenseAcross8Shards:true,globalDfsLexicalAcross8Shards:true,
      hybridCanonicalProofs:true,pageFilterBeforeRecall:true,customMetadataFilter:true,fileTypeUsesCanonicalSource:true,emptyMaskNoEmbeddingOrProvider:true,pointCanonicalLookup:true,
      anonymousAndWrongPasswordsDeniedOnExistingResources:true,readerWritesDenied:true,crossResourceDataDenied:true,realSearchRuntime:true,realAnswerAuthority:true,
      unchangedV2CitationPreview:true,realAuthenticatedSearchHttp:true,realAuthenticatedAskHttp:true,realCitationPreviewHttp:true,evalSharedIdentity:true,evalRealAskInvocation:true,
      controlledGenerationOracle:true,noRuntimeEmbeddingCall:true,expectedReadersPermitIncrementalSeal:true,sevenShardsReused:true,credentialScopeRotationRequired:true,
      logicalCitationSurvivesPhysicalRebuild:true,evalRejectsObservedRootDrift:true,withdrawnCitationAndAnswerRejected:true,withdrawnQueryEmpty:true,onlineActivationForbidden:true,physicalDeletionForbidden:true};
    report.query={documents:130,rows:131,shards:8,resources:16,firstGeneration:'2',defaultFilterCount:1,rootGenerations:[root.generation,nextRoot.generation],bounds:hybrid.bounds,counts,
      oracle:{...local.counts,generationSynthetic:true,embeddingSynthetic:true},source:'synthetic-fixture',qualityOrLatencySloProven:false};
    await stage('query-oracle-complete-owned-cleanup');
  }finally{
    await Promise.allSettled(probes.map(close=>Promise.resolve().then(close)));
    const {closePostgresPool}=await import('../../postgres/client.ts');await closePostgresPool();
    for(const [key,value]of globalPrior){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    await unlink(manifestPath).catch(error=>{if(error.code!=='ENOENT')throw error;});
    await local.close();report.queryManifestDestroyed=true;report.querySecretsRestored=true;
    delete globalThis.__t08ObserveQueryAskFailure;
  }
}
