import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir,writeFile,unlink,statfs,open} from 'node:fs/promises';
import {freemem,totalmem} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const stable=value=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const shardFor=id=>createHash('sha256').update('index-layout/shard/v1\0').update(id).digest().readUInt32BE(0)%8;
const narrow=o=>Object.fromEntries(['host','port','database','user','password'].map(k=>[k,o[k]]));
const success=value=>{assert.equal((value.status??value).error_code,'Success');return value;};
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:1024*1024}).trim();
const urlFor=o=>`postgresql://${encodeURIComponent(o.user)}:${encodeURIComponent(o.password)}@127.0.0.1:${o.port}/${o.database}`;
const modules=(...paths)=>Promise.all(paths.map(p=>import(p))).then(values=>values.map(v=>({...v.default,...v})));

async function resourceBudget(stack){
 const disk=await statfs(path.resolve('.')),budget={hostTotalBytes:totalmem(),hostAvailableBytes:freemem(),diskAvailableBytes:disk.bavail*disk.bsize,dockerTotalBytes:Number(docker('info','--format','{{.MemTotal}}'))};
 if(stack){
  budget.containers=stack.metadata.containers.map(c=>({service:c.service,id:c.id,...JSON.parse(docker('inspect','--format','{{json .HostConfig}}',c.id))})).map(c=>({service:c.service,id:c.id,memoryLimitBytes:c.Memory,swapLimitBytes:c.MemorySwap}));
  const memory=docker('exec',stack.metadata.containers.find(c=>c.service==='milvus').id,'cat','/proc/meminfo');
  budget.dockerAvailableBytes=Number(/^MemAvailable:\s+([0-9]+) kB$/m.exec(memory)?.[1])*1024;
 }
 return budget;
}
function constrainScaleStack(stack,budget){
 if(budget.hostAvailableBytes<1024**3||budget.dockerAvailableBytes<5*1024**3||budget.diskAvailableBytes<32*1024**3)throw new Error('Backup v2 scale fixture has insufficient measured memory or disk headroom.');
 const limits={milvus:6*1024**3,elasticsearch:1536*1024**2,minio:512*1024**2,etcd:512*1024**2};
 for(const container of stack.metadata.containers){
  const labels=JSON.parse(docker('inspect','--format','{{json .Config.Labels}}',container.id));assert.equal(labels['com.docker.compose.project'],stack.metadata.project);assert.equal(labels['com.docker.compose.service'],container.service);
  docker('update','--memory',String(limits[container.service]),'--memory-swap',String(limits[container.service]),container.id);
 }
}

/** Formal profiles retain the full history. The probe only shortens setup for
 * native SDK diagnostics and never supplies the full-scale acceptance proof. */
export function backupV2SdkFixtureProfile(options={}){
 if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>!['profile','fullRebuilds'].includes(k)))throw new Error('Invalid backup v2 SDK fixture profile.');
 const profile=options.profile??'small',fullRebuilds=options.fullRebuilds??(profile==='probe'?0:2);
 if(!['probe','small','scale'].includes(profile)||!(profile==='probe'?[0]:[1,2]).includes(fullRebuilds))throw new Error('Invalid backup v2 SDK fixture profile.');
 const documentCount=profile==='scale'?100:8,chunksPerDocument=profile==='scale'?1000:2;
 const expectedSharedRows=(1+fullRebuilds)*documentCount*chunksPerDocument+Math.ceil(documentCount/8)*chunksPerDocument,expectedDocumentRows=(documentCount+1)*chunksPerDocument;
 return Object.freeze({profile,documentCount,chunksPerDocument,fullRebuilds,expectedRoots:2+fullRebuilds,expectedSharedPairs:9+8*fullRebuilds,expectedDocumentPairs:documentCount+1,expectedSharedRows,expectedDocumentRows,expectedProviderRows:2*(expectedSharedRows+expectedDocumentRows)});
}
export function selectBackupV2SdkDocumentIds(count){
 if(![8,100].includes(count))throw new Error('Invalid backup v2 SDK document count.');
 const targets=Array.from({length:8},(_,i)=>Math.floor(count/8)+(i<count%8?1:0)),groups=Array.from({length:8},()=>[]);
 for(let i=0;groups.reduce((n,g)=>n+g.length,0)<count;i++){
  const id='backup-v2-document-'+String(i).padStart(5,'0')+'.txt',shard=shardFor(id);
  if(groups[shard].length<targets[shard])groups[shard].push(id);
 }
 return Object.freeze(groups.flat());
}
export async function finalizeBackupV2FixtureSecrets({files,report,primaryError,unlinkFile=unlink,persist}){
 const failures=[];
 for(const file of files){try{await unlinkFile(file);}catch(error){const code=error&&typeof error==='object'?Object.getOwnPropertyDescriptor(error,'code')?.value:undefined;
  if(code!=='ENOENT')failures.push({file:path.basename(file),code:typeof code==='string'&&/^[A-Z0-9_]{1,64}$/.test(code)?code:'CLEANUP_FAILED'});
 }}
 report.cleanupFailures=failures;report.testCredentialsDestroyed=failures.length===0;
 if(failures.length){report.status='failed';report.error??={name:'FixtureCleanupError',code:'BACKUP_V2_FIXTURE_CLEANUP_FAILED'};}
 try{await persist(report);}catch{if(primaryError)throw primaryError;throw new Error('Backup v2 fixture cleanup report could not be persisted.');}
 if(primaryError)throw primaryError;if(failures.length)throw new Error('Backup v2 fixture secret cleanup failed.');
}
export async function persistBackupV2FixtureCachePlan(filename,operation,{openFile=open}={}){
 const fields=['artifactId','resourceName','resourceId','ownerMarkerDigest','state'];
 if(!operation||Object.keys(operation).sort().join(',')!==fields.sort().join(',')||!/^resource-[0-9]{6}$/.test(operation.artifactId)
  ||path.basename(filename)!==operation.artifactId+'.json'||typeof operation.resourceName!=='string'||!/^[A-Za-z_][A-Za-z0-9_]{0,254}$/.test(operation.resourceName)
  ||typeof operation.resourceId!=='string'||!/^[1-9][0-9]{0,18}$/.test(operation.resourceId)||!/^sha256:[a-f0-9]{64}$/.test(operation.ownerMarkerDigest)||operation.state!=='planned')throw new Error('Source cache planned journal identity is invalid.');
 const bytes=Buffer.from(stable(operation));let file,failed=false;
 try{file=await openFile(filename,'wx',0o600);await file.writeFile(bytes);await file.sync();}catch{failed=true;}
 finally{if(file)try{await file.close();}catch{failed=true;}}
 if(failed)throw new Error('Source cache planned journal write, sync or close failed.');
}
/** This local drill may unload owned source caches only after archive completion
 * and pin settlement. It changes no physical data, seal or production authority. */
export async function unloadBackupV2FixtureSources({backup,plan,source,stack,ownedDocuments,report,stage,persistPlan,readResourceBudget}){
 report.sourceUnloadedAfterComplete=false;report.sourceUnloads=[];
 if(typeof persistPlan!=='function')throw new Error('Source cache release requires a durable planned journal.');
 if(!backup?.backupId||backup.quarantined!==true||backup.productionActivated!==false||backup.physicalDeletionAuthorized!==false)throw new Error('Source cache release requires a completed quarantine backup receipt.');
 const pins=(await source.query("select count(*)::int n from public.publication_resource_pins where kind='backup' and state<>'released'")).rows;
 if(pins.length!==1||pins[0].n!==0)throw new Error('Source cache release requires every backup pin to be settled.');
 for(const resource of plan.resources.filter(r=>r.provider==='milvus')){
  const observed=success(await stack.adminMilvus.describeCollection({collection_name:resource.resourceName,timeout:30000}));let owner=false;
  if(String(observed.collectionID)===resource.resourceId&&observed.collection_name===resource.resourceName&&observed.schema?.name===resource.resourceName){
   if(resource.layout==='document')owner=ownedDocuments.some(d=>d.collectionName===resource.resourceName&&d.collectionId===resource.resourceId&&d.marker===observed.schema.description);
   else{
    const binding=JSON.parse(resource.bindingJson),expected={profile:'corpus-provider-schema/v1',provider:'milvus',operation_id:binding.operationId,physical_generation:binding.physicalGeneration,owner_marker:binding.ownerMarker,index_fingerprint:binding.indexFingerprint};
    try{owner=stable(JSON.parse(observed.schema.description))===stable(expected);}catch{owner=false;}
   }
  }
  if(!owner)throw new Error('Source cache release native identity or owner marker differs.');
  const operation={artifactId:resource.artifactId,resourceName:resource.resourceName,resourceId:resource.resourceId,ownerMarkerDigest:sha(observed.schema.description),state:'planned'};report.sourceUnloads.push(operation);await stage('source-cache-release-'+resource.artifactId);await persistPlan(operation);
  try{
   success(await stack.adminMilvus.releaseCollection({collection_name:resource.resourceName,timeout:30000}));const deadline=Date.now()+30000;
   for(;;){const state=success(await stack.adminMilvus.getLoadState({collection_name:resource.resourceName,timeout:30000}));if(state.state==='LoadStateNotLoad')break;
    if(Date.now()>=deadline)throw new Error('Source cache release did not settle.');await delay(100);
   }
   operation.state='unloaded';await stage('source-cache-unloaded-'+resource.artifactId);
  }catch{
   operation.state='unknown';await stage('source-cache-release-unknown').catch(()=>{});throw new Error('Source cache release outcome is unknown; the mutation was not repeated.');
  }
 }
 report.sourceUnloadedAfterComplete=true;if(readResourceBudget)report.afterSourceUnloadBudget=await readResourceBudget();
}
async function privateFile(file,data,secretFiles){
 await writeFile(file,data,{flag:'wx',mode:0o600});secretFiles.push(file);
 if(process.platform==='win32'){
  const user=execFileSync('whoami',[],{encoding:'utf8',windowsHide:true}).trim();
  execFileSync('icacls',[file,'/inheritance:r','/grant:r',`${user}:(F)`],{windowsHide:true,stdio:'ignore'});
 }
 return file;
}
async function pgRole(ctx,label,grant){
 const role='b5b_'+label+'_'+randomBytes(6).toString('hex'),password=randomBytes(32).toString('hex');
 await ctx.db.query(`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);
 await grant(ctx.db,role);const options={...narrow(ctx.options),user:role,password},client=new ctx.PgClient({...options,connectionTimeoutMillis:3000,statement_timeout:30000});
 client.on('error',()=>{});ctx.clients.push(client);await client.connect();return {role,options,client};
}
async function createPgContext(directory,suffix,secretFiles,report,scale){
 const [{default:pg},migration]=await Promise.all([import('pg'),import('../migrate-postgres.mjs')]);
 const containerName='rag-backup-v2-sdk-'+suffix,owner='backup_v2_owner',password=randomBytes(32).toString('hex'),database='rag_backup_v2_'+suffix;
 const envPath=await privateFile(path.join(directory,'postgres.env'),`POSTGRES_USER=${owner}\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=${database}\n`,secretFiles);
 let containerId,db;const clients=[];
 const cleanup=async()=>{
  await Promise.allSettled(clients.map(c=>c.end()));
  if(containerId){
   const observed=JSON.parse(docker('inspect',containerId))[0];assert.equal(observed.Id,containerId);assert.equal(observed.Name,'/'+containerName);
   assert.equal(observed.Config.Image,'postgres:17-bookworm');assert.deepEqual(observed.HostConfig.Tmpfs,{'/var/lib/postgresql/data':'rw,size=4g'});
   assert.equal(observed.Mounts.filter(m=>['bind','volume'].includes(m.Type)).length,0);docker('stop',containerId);report.postgresRemoved=true;
  }
 };
 try{
  containerId=docker('run','--pull=never','--rm','-d','--name',containerName,'--env-file',envPath,'--publish','127.0.0.1:0:5432','--tmpfs','/var/lib/postgresql/data:rw,size=4g',...(scale?['--memory','2g','--memory-swap','2g']:[]),'postgres:17-bookworm');assert.match(containerId,/^[a-f0-9]{64}$/);
  report.postgresMemoryLimitBytes=scale?2*1024**3:0;
  const binding=JSON.parse(docker('inspect',containerId,'--format','{{json .NetworkSettings.Ports}}'))['5432/tcp'];assert.equal(binding.length,1);assert.equal(binding[0].HostIp,'127.0.0.1');
  const options={host:'127.0.0.1',port:Number(binding[0].HostPort),database,user:owner,password};
  for(let i=0;i<90;i++){const candidate=new pg.Client({...options,connectionTimeoutMillis:1000,statement_timeout:30000});candidate.on('error',()=>{});try{await candidate.connect();db=candidate;clients.push(db);break;}catch{await candidate.end().catch(()=>{});await delay(250);}}
  assert.ok(db);const appRole='b5b_app_'+suffix;await db.query(`create role "${appRole}" nosuperuser nocreatedb nocreaterole noinherit`);
  report.migrations=(await migration.runMigrationSession(db,{appRole})).applied.length;
  const targetOptions={...options,database:'rag_restore_test_'+suffix};await db.query(`create database "${targetOptions.database}"`);
  const scope={tenantId:'b5b-t-'+suffix,corpusId:'b5b-c-'+suffix};
  return {db,options,targetOptions,containerId,containerName,scope,clients,PgClient:pg.Client,migration,cleanup};
 }catch(error){await cleanup().catch(()=>{});throw error;}
}

async function prepareKnowledge({db,scope}){
 const [{PostgresKnowledgeConfigStore},{createDefaultKnowledgeBaseConfig},{resolveKnowledgeConfig}]=await modules(
  '../../src/lib/knowledge/postgres-config-store.ts','../../src/lib/knowledge/config-schema.ts','../../src/lib/knowledge/config-resolver.ts');
 const client={query:(sql,args)=>db.query(sql,args),async withTransaction(_label,work){await db.query('begin');try{const result=await work({query:(sql,args)=>db.query(sql,args)});await db.query('commit');return result;}catch(error){await db.query('rollback');throw error;}}};
 await db.query('insert into tenants(id,name) values($1,$1)',[scope.tenantId]);await db.query("insert into corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'integration')",[scope.tenantId,scope.corpusId]);
 const configStore=new PostgresKnowledgeConfigStore(client),config=createDefaultKnowledgeBaseConfig();config.ingestion.parserRevision='sha256:'+'1'.repeat(64);
 config.embedding.model='rag-publication-'+'b'.repeat(64)+':latest';config.embedding.revision='sha256:'+'c'.repeat(64);config.embedding.dimension=768;
 let state=await configStore.getState(scope);state=await configStore.saveDraft(scope,{expectedVersion:state.version,config,actorId:'backup-v2-fixture',source:'manual'});
 await configStore.activate(scope,{expectedVersion:state.version,draftRevision:state.draft.revision,actorId:'backup-v2-fixture'});
 const env={OLLAMA_LLM_MODEL:'llama3.1',OLLAMA_EMBEDDING_MODEL:config.embedding.model,EMBEDDING_PROVIDER:'ollama',RAG_ALLOWED_LLM_MODELS:'llama3.1',RAG_ALLOWED_EMBEDDING_MODELS:config.embedding.model};
 return {client,configStore,env,knowledge:await resolveKnowledgeConfig(scope,{client,env})};
}

async function buildRealDocument(ctx,documentId,version,chunks,owned,stage){
 const [{PostgresDocumentPublicationStore},{PostgresPublicationAssetStore,preparePublicationAsset},{materializePublicationManifests},
  {buildPublicationCollectionSchema},{buildGenerationLexicalMapping,writeGenerationDocuments,observeGenerationDocuments},{knowledgeConfigIdentity}]=await modules(
  '../../src/lib/documents/publication-control-cas.ts','../../src/lib/documents/publication-asset-store.ts','../../src/lib/documents/publication-publisher.ts',
  '../../src/lib/documents/milvus-publication-generation.ts','../../src/lib/elasticsearch/generation-index.ts','../../src/lib/knowledge/config-resolver.ts');
 const {db,scope,stack,fixture}=ctx,source=Buffer.from('Backup v2 source '+documentId+' revision '+version),collectionName='rag_publication_'+randomBytes(16).toString('hex'),indexName='codex-generation-seal-'+randomBytes(16).toString('hex');
 const marker=sha('backup-v2-document:'+ctx.suffix+':'+documentId+':'+version),generationScope={...scope,enforceIsolation:true,allowedTrustLevels:['external']};
 const prepared=preparePublicationAsset({...scope,documentId,sourceBytes:source,sourceIdentityBytes:source,originalName:documentId,contentType:'text/plain',sourceKind:'text',
  documentMetadata:{},embedding:{...fixture.knowledge.config.embedding},splitter:{name:'backup-sdk-fixture',revision:'v1',chunkSize:500,chunkOverlap:0},
  chunks:Array.from({length:chunks},(_,chunkIndex)=>({chunkIndex,content:`Backup evidence ${documentId} revision ${version} chunk ${chunkIndex} 中文😀`,trustLevel:'external',source:documentId,page:chunkIndex+1,
   startOffset:chunkIndex*100,endOffset:chunkIndex*100+90,embedding:Array.from({length:768},(_,i)=>[0.1,-0.2,1e-8,Math.PI,1/3,-1.23456789,-0][i%7]),metadata:{knowledgeConfig:knowledgeConfigIdentity(fixture.knowledge)}}))});
 const control=new PostgresDocumentPublicationStore(fixture.client),assets=new PostgresPublicationAssetStore(fixture.client);
 const begun=await control.begin({...scope,documentId,idempotencyKey:randomUUID(),contentVersion:prepared.contentVersion,manifestDigest:prepared.manifestDigest,physicalCollection:collectionName,requiredProviders:['milvus','elasticsearch']});
 const attempt=await control.claim(begun,120000);await assets.stage(attempt,prepared);
 const materialized=materializePublicationManifests(generationScope,attempt,prepared),resource={documentId,generation:attempt.generation,collectionName,indexName,marker,rowCount:chunks};owned.push(resource);await stage('document-native-create');
 success(await stack.adminMilvus.createCollection({...buildPublicationCollectionSchema(collectionName,768),description:marker}));
 resource.collectionId=String(success(await stack.adminMilvus.describeCollection({collection_name:collectionName})).collectionID);
 for(let offset=0;offset<materialized.rows.length;offset+=32){const batch=materialized.rows.slice(offset,offset+32),inserted=success(await stack.adminMilvus.insert({collection_name:collectionName,data:batch,timeout:30000}));assert.equal(Number(inserted.insert_cnt),batch.length);}
 success(await stack.adminMilvus.flushSync({collection_names:[collectionName],timeout:30000}));
 success(await stack.adminMilvus.createIndex({collection_name:collectionName,field_name:'embedding',index_name:'publication_vector_index',index_type:'FLAT',metric_type:'COSINE',timeout:30000}));
 success(await stack.adminMilvus.loadCollectionSync({collection_name:collectionName,timeout:30000}));
 const mapping=buildGenerationLexicalMapping();assert.equal((await stack.adminElasticsearch.indices.create({index:indexName,...mapping,mappings:{...mapping.mappings,_meta:{generation_owner:marker}}})).acknowledged,true);
 resource.indexUuid=(await stack.adminElasticsearch.indices.get({index:indexName}))[indexName].settings.index.uuid;
 const identity={...scope,documentId,generation:attempt.generation,documentVersion:prepared.contentVersion};
 for(let offset=0;offset<materialized.lexicalDocuments.length;offset+=32)assert.equal((await writeGenerationDocuments({client:stack.adminElasticsearch,indexName,identity,documents:materialized.lexicalDocuments.slice(offset,offset+32)})).conflicts,0);
 assert.equal((await stack.adminElasticsearch.indices.addBlock({index:indexName,block:'write'})).acknowledged,true);
 // These are actual Strong point reads and a complete PIT observation, before
 // any SQL seal is recorded. Canonical generated rows are never archived.
 const fields=Object.keys(materialized.rows[0]),rowHashes=[];
 const count=async()=>assert.equal(Number(success(await stack.adminMilvus.query({collection_name:collectionName,consistency_level:0,filter:'',output_fields:['count(*)'],timeout:30000})).data[0]['count(*)']),chunks);
 await count();for(let offset=0;offset<materialized.rows.length;offset+=32){const batch=materialized.rows.slice(offset,offset+32),actual=success(await stack.adminMilvus.query({collection_name:collectionName,consistency_level:0,filter:'id in {ids}',exprValues:{ids:batch.map(r=>r.id)},output_fields:fields,limit:32,timeout:30000})).data;
  assert.equal(actual.length,batch.length);const seen=new Set();for(const row of actual){assert.equal(seen.has(row.id),false);seen.add(row.id);const expected=batch.find(r=>r.id===row.id);assert.ok(expected);
   const normalized=Object.fromEntries(fields.map(key=>[key,key==='embedding'?row[key].map(Math.fround):['publication_generation','chunk_index'].includes(key)?Number(row[key]):row[key]]));assert.ok(stable(normalized)===stable(expected),'Document native payload differs from its canonical oracle.');rowHashes.push([row.id,sha(stable(normalized))]);}
 }await count();
 const observed=await observeGenerationDocuments({client:stack.adminElasticsearch,indexName,identity,documents:materialized.lexicalDocuments});assert.equal(observed.count,chunks);
 await db.query(`insert into elasticsearch_publication_operations(operation_id,tenant_id,corpus_id,document_id,generation,revision,manifest_digest,physical_collection,content_version,index_name,owner_marker,state,index_uuid)
  values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'bound',$12)`,[randomUUID(),scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,prepared.manifestDigest,collectionName,prepared.contentVersion,indexName,marker.slice(7),resource.indexUuid]);
 for(const[provider,name,id,profile,manifest,readback]of[
  ['milvus',collectionName,resource.collectionId,'milvus-exclusive-strong-v1',materialized.milvusManifestJson,sha(stable(rowHashes.sort()))],
  ['elasticsearch',indexName,resource.indexUuid,'elasticsearch-write-block-pit-v1',materialized.elasticsearchManifestJson,'sha256:'+observed.digest]])
  await db.query('select rag_record_publication_seal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',[scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,collectionName,provider,name,id,profile,sha('backup-v2-sdk:'+ctx.suffix),readback,manifest]);
 await db.query('select rag_publish_document_generation($1,$2,$3,$4,$5,$6,$7,$8)',[scope.tenantId,scope.corpusId,documentId,attempt.generation,attempt.revision,attempt.leaseToken,collectionName,prepared.manifestDigest]);
 return {documentId,generation:attempt.generation,manifestDigest:prepared.manifestDigest,rowCount:chunks};
}

async function buildSharedRoots(ctx,profile,ids,owned,stage){
 const [{TrustedCorpusSealService},{PostgresCorpusBuildStore},{PostgresCorpusRootPublicationStore}]=await modules(
  '../../src/lib/documents/corpus-trusted-seal-service.ts','../../src/lib/documents/corpus-build-store.ts','../../src/lib/documents/corpus-root-publication.ts');
 const operator=await pgRole(ctx,'operator',ctx.migration.grantCorpusBuildOperatorRole),coordinator=await pgRole(ctx,'coordinator',ctx.migration.grantCorpusTrustedSealCoordinatorRole),publisher=await pgRole(ctx,'publisher',ctx.migration.grantCorpusRootPublisherRole);
 const actor={actorId:randomUUID(),accessMode:'oidc',role:'owner',apiCredentialId:null};
 await ctx.db.query('insert into rag_auth_principals(id,issuer,subject) values($1,$2,$1)',[actor.actorId,'https://backup-v2-fixture.invalid']);
 await ctx.db.query("insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'owner')",[actor.actorId,ctx.scope.tenantId]);
 await ctx.db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')",[actor.actorId,ctx.scope.tenantId,ctx.scope.corpusId]);
 const build=new PostgresCorpusBuildStore(operator.client,{env:ctx.fixture.env}),publication=new PostgresCorpusRootPublicationStore(publisher.client);
 const config={enabled:true,operatorPostgres:operator.options,coordinatorPostgres:coordinator.options,milvus:{...ctx.stack.milvus,backend:ctx.backends.milvus},elasticsearch:{...ctx.stack.elasticsearch,backend:ctx.backends.elasticsearch},env:ctx.fixture.env,timeoutMs:30000};
 const roots=[];
 async function nextRoot(label,reuseRoot){
  await stage('shared-'+label+'-plan');const request={scope:ctx.scope,requestId:randomUUID()};await build.request(request);
  const lease=await build.claim({...request,expectedFence:'0',leaseSeconds:300}),input={...request,token:lease.lease.token,fence:lease.lease.fence},plan=await build.prepareShardIntents(input),selections=[];
  assert.equal(plan.shards.reduce((n,s)=>n+s.chunkCount,0),profile.documentCount*profile.chunksPerDocument);
  for(const shard of plan.shards.filter(s=>s.chunkCount)){
   if(reuseRoot&&shard.shardId!==shardFor(ids[0])){selections.push({shardId:shard.shardId,kind:'reuse',fromRootId:reuseRoot.rootId});continue;}
   await stage('shared-'+label+'-shard-'+shard.shardId);const sealed=await new TrustedCorpusSealService(config).buildAndSeal({...input,shardId:shard.shardId});
   assert.equal(sealed.state,'sealed');assert.equal(sealed.rowCount,shard.chunkCount);selections.push({shardId:shard.shardId,kind:'seal',sealAttemptId:sealed.sealAttemptId});
  }
  await build.renew({...input,leaseSeconds:300});const head=await publication.readHead({scope:ctx.scope,actor}),prepared=await publication.prepare({scope:ctx.scope,operationId:randomUUID(),requestId:input.requestId,leaseToken:input.token,buildFence:input.fence,
   body:{actor,expected:{headRevision:head.headRevision,visibilityEpoch:head.visibilityEpoch,rootId:head.rootId},planDigest:plan.planDigest,shards:selections}});
  const result=await publication.commit({scope:ctx.scope,operationId:prepared.operationId,leaseToken:input.token,buildFence:input.fence,intentDigest:prepared.intentDigest});roots.push(result.root);
  assert.equal(result.root.shards.length,8);return result.root;
 }
 const first=await nextRoot('initial-full');await buildRealDocument(ctx,ids[0],2,profile.chunksPerDocument,owned,stage);
 const incremental=await nextRoot('incremental',first);assert.equal(incremental.shards.filter(s=>s.reusedFromRootId===first.rootId).length,7);
 const initialPairIds=new Set([...first.shards,...incremental.shards].map(s=>s.providers.find(p=>p.provider==='milvus').resourceId));assert.equal(initialPairIds.size,9);
 for(let i=0;i<profile.fullRebuilds;i++)await nextRoot('full-rebuild-'+(i+1));
 return {actor,roots};
}

async function provisionBackupFiles(ctx,directory,secretFiles,namespace){
 const [credentials]=await modules('../../src/lib/documents/corpus-backup-credentials.ts'),pin=await pgRole(ctx,'backup_pin',ctx.migration.grantCorpusBackupRole),env={...ctx.fixture.env},profiles=[];
 const resources=(await ctx.db.query('select provider,resource_name from publication_resources order by provider,resource_name collate "C"')).rows;
 for(const provider of ['milvus','elasticsearch']){
  const username='b5b_'+provider.slice(0,2)+'_'+ctx.suffix.slice(0,12),role='b5b_reader_'+provider.slice(0,2)+'_'+ctx.suffix,password='Aa1'+randomBytes(24).toString('hex'),key='RAG_CORPUS_BACKUP_'+provider.toUpperCase();
  const expected={provider,...ctx.backends[provider],username,role,resources:resources.filter(r=>r.provider===provider).map(r=>r.resource_name)};env[key]=password;
  if(provider==='milvus'){
   success(await ctx.stack.adminMilvus.createRole({roleName:role}));success(await ctx.stack.adminMilvus.createUser({username,password}));success(await ctx.stack.adminMilvus.addUserToRole({username,roleName:role}));
   for(const grant of credentials.buildCorpusMilvusBackupReaderGrants(expected))success(await ctx.stack.adminMilvus.grantPrivilegeV2(grant));
   profiles.push({...expected,passwordRef:'env:'+key,endpoint:{address:ctx.stack.milvus.address,tls:false,caRef:null}});
  }else{
   assert.equal((await ctx.stack.adminElasticsearch.security.putRole({name:role,...credentials.buildCorpusElasticsearchBackupReaderRole(expected)})).role.created,true);
   assert.equal((await ctx.stack.adminElasticsearch.security.putUser({username,password,roles:[role]})).created,true);
   profiles.push({...expected,passwordRef:'env:'+key,endpoint:{node:ctx.stack.elasticsearch.node,caRef:'env:RAG_CORPUS_BACKUP_CA'}});
  }
 }
 env.RAG_CORPUS_BACKUP_CA=ctx.stack.elasticsearch.ca;env.RAG_CORPUS_RESTORE_MILVUS_PASSWORD=ctx.stack.milvus.admin.password;env.RAG_CORPUS_RESTORE_ELASTICSEARCH_PASSWORD=ctx.stack.elasticsearch.admin.password;env.RAG_CORPUS_RESTORE_CA=ctx.stack.elasticsearch.ca;
 const sourceManifest=credentials.parseCorpusBackupCredentialManifest({profile:'corpus-backup-credentials/v1',profiles});
 const sourceCredentialsFile=await privateFile(path.join(directory,'source-credentials.json'),JSON.stringify(sourceManifest),secretFiles);
 const contextFile=await privateFile(path.join(directory,'source-context.json'),JSON.stringify({profile:'corpus-backup-context/v1',scope:ctx.scope,actor:ctx.actor}),secretFiles);
 const targetManifest={profile:'corpus-restore-credentials/v1',namespace,profiles:[
  {provider:'milvus',backendIdentity:ctx.backends.milvus.backendIdentity,username:ctx.stack.milvus.admin.username,passwordRef:'env:RAG_CORPUS_RESTORE_MILVUS_PASSWORD',endpoint:{address:ctx.stack.milvus.address,tls:false,caRef:null}},
  {provider:'elasticsearch',backendIdentity:ctx.backends.elasticsearch.backendIdentity,username:ctx.stack.elasticsearch.admin.username,passwordRef:'env:RAG_CORPUS_RESTORE_ELASTICSEARCH_PASSWORD',endpoint:{node:ctx.stack.elasticsearch.node,caRef:'env:RAG_CORPUS_RESTORE_CA'}},
 ]};
 const targetCredentialsFile=await privateFile(path.join(directory,'target-credentials.json'),JSON.stringify(targetManifest),secretFiles);
 return {env,sourceManifest,sourceCredentialsFile,contextFile,targetCredentialsFile,pinDatabaseUrl:urlFor(pin.options)};
}

/** All native mutations stay within this invocation's authenticated Docker
 * project. PG is also fresh, avoiding the old fixture's synthetic doc seals. */
export async function withBackupV2SdkFixture(work,options={}){
 const profile=backupV2SdkFixtureProfile(options);if(typeof work!=='function'||process.env.T08_CORPUS_BACKUP_V2_SDK_ALLOW_LOCAL_DRILL!=='1')throw new Error('Backup v2 SDK fixture requires explicit local drill authorization.');
 const [{withCorpusSealSandbox},{createPrivateDirectory}]=await Promise.all([import('../../deploy/publication-sandbox/corpus-seal-sandbox.mjs'),import('./rag-backup-state.mjs')]);
 const suffix=randomBytes(8).toString('hex'),directory=path.resolve('.codex-tmp/t08-backup-v2-sdk-'+suffix),reportPath=path.resolve('.codex-tmp/t08-backup-v2-sdk-'+suffix+'.json'),secretFiles=[],owned=[];
 await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
 const report={profile:'t08-backup-v2-authenticated-sdk-fixture/v1',fixtureId:suffix,scale:profile,providerCalls:'actual-authenticated-sdk',syntheticDocumentSeals:false,productionActivated:false,physicalDeletionAuthorized:false,cleanup:[]};
 report.initialBudget=await resourceBudget();
 const started=performance.now();let peakRssBytes=process.memoryUsage().rss,ctx,primary,lastStage;
 const sampling=setInterval(()=>{peakRssBytes=Math.max(peakRssBytes,process.memoryUsage().rss);},1000);sampling.unref();
 const stage=async value=>{report.stage=value;report.peakRssBytes=peakRssBytes;await writeFile(reportPath,JSON.stringify(report,null,2),{mode:0o600});if(value!==lastStage){lastStage=value;process.stdout.write(JSON.stringify({backupV2SdkStage:value})+'\n');}};
 try{
  return await withCorpusSealSandbox(async stack=>{
   report.stack=stack.metadata;report.runningBudget=await resourceBudget(stack);
   if(profile.profile==='scale'){constrainScaleStack(stack,report.runningBudget);report.constrainedBudget=await resourceBudget(stack);}
   ctx=await createPgContext(directory,suffix,secretFiles,report,profile.profile==='scale');ctx.stack=stack;ctx.suffix=suffix;
   let sourceError;
   try{
    ctx.fixture=await prepareKnowledge(ctx);
    const cluster=await stack.adminElasticsearch.info(),mIdentity='test-authenticated-container:'+stack.metadata.containers.find(c=>c.service==='milvus').id;
    ctx.backends={};for(const[provider,identity]of [['milvus',mIdentity],['elasticsearch','elasticsearch-cluster:'+cluster.cluster_uuid]]){
     const backend=(await ctx.db.query('select backend_id::text id from publication_resource_backends where provider=$1',[provider])).rows[0];
     await ctx.db.query('select rag_attest_publication_reference_backend($1,$2,$3,$4)',[provider,backend.id,identity,sha('backup-v2-owned-stack:'+suffix)]);ctx.backends[provider]={backendId:backend.id,backendIdentity:identity};
    }
    const ids=selectBackupV2SdkDocumentIds(profile.documentCount);for(let i=0;i<ids.length;i++){await stage('document-'+(i+1)+'-of-'+ids.length);await buildRealDocument(ctx,ids[i],1,profile.chunksPerDocument,owned,stage);}
    const shared=await buildSharedRoots(ctx,profile,ids,owned,stage);ctx.actor=shared.actor;
    const namespace='t08restore_'+suffix,files=await provisionBackupFiles(ctx,directory,secretFiles,namespace);
    const rootStates=(await ctx.db.query("select state,count(*)::int n from publication_resource_roots where root_kind='corpus' group by state")).rows;
    const uniqueSharedPairs=Number((await ctx.db.query("select count(distinct p.value->>'resourceReferenceId')::int n from corpus_publication_root_shards s cross join lateral jsonb_array_elements(s.providers_json) p where p.value->>'provider'='milvus'")).rows[0].n);
    assert.equal(shared.roots.length,profile.expectedRoots);assert.equal(uniqueSharedPairs,profile.expectedSharedPairs);assert.equal(owned.length,profile.expectedDocumentPairs);
    report.source={scope:ctx.scope,currentRows:profile.documentCount*profile.chunksPerDocument,documentPairs:owned.length,sharedPairs:uniqueSharedPairs,roots:shared.roots.map(r=>({rootId:r.rootId,generation:r.generation,chunkCount:r.chunkCount})),rootStates};
    const cachePlanDirectory=path.join(directory,'source-cache-plans');await createPrivateDirectory(cachePlanDirectory);
    await stage('source-ready');const result=await work({...files,directory,reportPath,report,stage,persistCachePlan:operation=>persistBackupV2FixtureCachePlan(path.join(cachePlanDirectory,operation.artifactId+'.json'),operation),readResourceBudget:()=>resourceBudget(stack),scope:ctx.scope,actor:ctx.actor,namespace,containerId:ctx.containerId,
     sourceOptions:{databaseUrl:urlFor(ctx.options),containerId:ctx.containerId},targetOptions:{databaseUrl:urlFor(ctx.targetOptions),containerId:ctx.containerId},
     sourceDatabaseOptions:narrow(ctx.options),targetDatabaseOptions:narrow(ctx.targetOptions),source:ctx.db,stack,roots:shared.roots,ownedDocuments:owned,profile});
    report.status='passed';return result;
   }catch(error){sourceError=error;throw error;}finally{
    // Destructive cleanup is the owned Docker project's teardown. Before it,
    // verify the concrete document native IDs/markers without guessing names.
    try{
     for(const item of owned.filter(r=>r.collectionId&&r.indexUuid)){
      const collection=success(await stack.adminMilvus.describeCollection({collection_name:item.collectionName}));assert.equal(String(collection.collectionID),item.collectionId);assert.equal(collection.schema.description,item.marker);
      const index=(await stack.adminElasticsearch.indices.get({index:item.indexName}))[item.indexName];assert.equal(index.settings.index.uuid,item.indexUuid);assert.equal(index.mappings._meta.generation_owner,item.marker);
     }
     const shared=(await ctx.db.query('select provider,operation_id::text,resource_id,reserved_name,owner_marker from corpus_provider_operations where resource_id is not null')).rows;
     for(const item of shared){
      if(item.provider==='milvus'){
       const collection=success(await stack.adminMilvus.describeCollection({collection_name:item.reserved_name})),marker=JSON.parse(collection.schema.description);
       assert.equal(String(collection.collectionID),item.resource_id);assert.equal(marker.owner_marker,item.owner_marker);assert.equal(marker.operation_id,item.operation_id);
      }else{
       const index=(await stack.adminElasticsearch.indices.get({index:item.reserved_name}))[item.reserved_name];assert.equal(index.settings.index.uuid,item.resource_id);assert.equal(index.mappings._meta.owner_marker,item.owner_marker);assert.equal(index.mappings._meta.operation_id,item.operation_id);
      }
     }
     report.sharedOwnerMarkersVerified=true;
     report.documentOwnerMarkersVerified=true;
    }catch(error){report.documentOwnerMarkersVerified=false;if(!sourceError)throw error;}finally{
     try{
      report.containerHealth=[...stack.metadata.containers,{service:'postgres',id:ctx.containerId}].map(container=>{const state=JSON.parse(docker('inspect','--format','{{json .State}}',container.id));return {service:container.service,id:container.id,running:state.Running,oomKilled:state.OOMKilled};});
      if(!sourceError)assert.equal(report.containerHealth.every(c=>c.running&&!c.oomKilled),true,'Owned SDK fixture container exited or was OOM killed.');
     }finally{await ctx.cleanup();}
    }
   }
  });
 }catch(error){primary=error;report.status='failed';report.error={name:error.name,...(typeof error.code==='string'?{code:error.code}:{})};throw error;}
 finally{
  clearInterval(sampling);report.elapsedMs=performance.now()-started;report.peakRssBytes=Math.max(peakRssBytes,process.memoryUsage().rss);
  await finalizeBackupV2FixtureSecrets({files:secretFiles,report,primaryError:primary,persist:async value=>{
   await writeFile(reportPath,JSON.stringify(value,null,2),{mode:0o600});process.stdout.write(JSON.stringify({backupV2SdkFixture:report.status,reportPath})+'\n');
  }});
 }
}
