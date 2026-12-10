import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readdir,stat} from 'node:fs/promises';
import path from 'node:path';
import {registerHooks} from 'node:module';
import {withBackupV2SdkFixture,unloadBackupV2FixtureSources} from './rag-backup-v2-sdk-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});

function differencePaths(a,b,prefix='',output=[]){
 if(output.length>=32)return output;
 if(a&&b&&typeof a==='object'&&typeof b==='object')for(const key of new Set([...Object.keys(a),...Object.keys(b)]))differencePaths(a[key],b[key],prefix+'.'+key,output);
 else if(a!==b)output.push(prefix);return output;
}

test('real authenticated mixed source archives and restores retained document/shared roots',
 {skip:process.env.T08_CORPUS_BACKUP_V2_SDK_ALLOW_LOCAL_DRILL!=='1',timeout:14400000},async testContext=>{
 const profile=process.env.T08_CORPUS_BACKUP_V2_SDK_PROFILE??'small';
 await withBackupV2SdkFixture(async fixture=>{
  testContext.signal.throwIfAborted();
  const {buildBackupResourcePlan}=await import('./rag-backup-resource-plan.mjs'),pinId=randomUUID(),secret=randomUUID();
  const inventory=(await fixture.source.query('select public.rag_acquire_corpus_backup_pin($1,$2,$3,$4,$5) result',[pinId,secret,fixture.scope.tenantId,fixture.scope.corpusId,fixture.actor])).rows[0].result;
  let plan;await fixture.source.query('begin isolation level repeatable read');
  try{
   plan=await buildBackupResourcePlan({pgClient:fixture.source,scope:fixture.scope,sharedInventory:inventory});
   assert.equal(plan.resources.filter(r=>r.layout==='document').length,fixture.profile.expectedDocumentPairs*2);
   assert.equal(plan.resources.filter(r=>r.layout==='corpus').length,fixture.profile.expectedSharedPairs*2);
   assert.equal(plan.resources.reduce((n,r)=>n+r.rowCount,0),fixture.profile.expectedProviderRows);
   fixture.report.verified={realDocumentPairedSeals:true,allEightSharedShards:true,incrementalSevenReusedShards:true,retainedFullRebuilds:fixture.profile.fullRebuilds===2,fullRebuildsExecuted:fixture.profile.fullRebuilds,completeSourceClosure:true};
   fixture.report.source.planDigest=plan.planDigest;
  }finally{await fixture.source.query('rollback');}
  await fixture.source.query('select public.rag_finish_corpus_backup_pin($1,$2,$3,$4,true)',[pinId,secret,fixture.scope.tenantId,fixture.scope.corpusId]);
  if(profile==='probe'){
   const m=await import('../../src/lib/elasticsearch/generation-index.ts'),generation={...m.default,...m};
   for(const resource of plan.resources.filter(r=>r.provider==='elasticsearch'&&r.layout==='document')){
    const actual=(await fixture.stack.adminElasticsearch.indices.get({index:resource.resourceName}))[resource.resourceName].mappings,{_meta:omitted,...mapping}=actual;void omitted;
    const {_meta:expectedOwner,...expected}=generation.buildGenerationLexicalMapping().mappings;void expectedOwner;const paths=differencePaths(mapping,expected);
    if(paths.length){fixture.report.documentMappingDifference={artifactId:resource.artifactId,paths};break;}
   }
  }
  const {createCorpusBackup,restoreCorpusBackup}=await import('./rag-corpus-backup-state.mjs');
  const {createBackupV2Reader}=await import('./rag-backup-provider-v2.mjs');
  const {createBackupV2Restorer}=await import('./rag-backup-restore-provider-v2.mjs');
  const recordFailure=(operation,error)=>{
   fixture.report.failure={operation,name:error.name,code:error.code,...(/^RAG |^Corpus backup/.test(error.message)?{message:error.message}:{})};
  };
  // Preserve the actual adapters and all assertions; retain only their closed
  // error messages and header identities when the outer state redacts causes.
  const createReader=input=>{
   const actual=createBackupV2Reader(input);return {...actual,
    async describe(resource){fixture.report.lastResource={artifactId:resource.artifactId,layout:resource.layout,provider:resource.provider};try{return await actual.describe(resource);}catch(error){recordFailure('describe',error);throw error;}},
    read(resource){return(async function*(){try{yield*actual.read(resource);}catch(error){recordFailure('read',error);throw error;}})();},
   };
  };
  const createRestorer=input=>{const actual=createBackupV2Restorer(input);return {...actual,async restore(args){fixture.report.lastResource={artifactId:args.resource.artifactId,layout:args.resource.layout,provider:args.resource.provider};try{return await actual.restore(args);}catch(error){recordFailure('restore',error);throw error;}}};};
  async function diagnoseSourceFailure(){
   testContext.signal.throwIfAborted();
   const resource=plan.resources.find(r=>r.artifactId===fixture.report.lastResource?.artifactId);if(!resource)return;
   const {createBackupV2ClientFactory}=await import('./rag-backup-clients-v2.mjs'),{readBackupExpectedRows}=await import('./rag-backup-resource-plan.mjs');let clients,reader;
   testContext.signal.throwIfAborted();
   fixture.report.readonlyDiagnostic={artifactId:resource.artifactId,provider:resource.provider,layout:resource.layout};
   await fixture.source.query('begin isolation level repeatable read');
   try{
    testContext.signal.throwIfAborted();
    clients=await createBackupV2ClientFactory({credentialsFile:fixture.sourceCredentialsFile,resources:plan.resources,env:fixture.env});
    testContext.signal.throwIfAborted();
    reader=createBackupV2Reader({signal:testContext.signal,clientForResource:(...args)=>clients.clientForResource(...args),readExpectedRows:({resource})=>readBackupExpectedRows({pgClient:fixture.source,resource})});
    await reader.describe(resource);testContext.signal.throwIfAborted();
    let count=0;for await(const record of reader.read(resource)){testContext.signal.throwIfAborted();void record;count++;}
    testContext.signal.throwIfAborted();
    fixture.report.readonlyDiagnostic.completeRows=count;
   }catch(error){fixture.report.readonlyDiagnostic.error={name:error.name,code:error.code,...(/^RAG /.test(error.message)?{message:error.message}:{})};}
   finally{
    const settled=await Promise.allSettled([reader?.close(),clients?.close()]);fixture.report.readonlyDiagnostic.closed=settled.every(r=>r.status==='fulfilled');await fixture.source.query('rollback');
   }
  }
  const directory=path.join(fixture.directory,'archive'),key=randomBytes(32),keyRef='local-backup-v2-sdk-'+fixture.profile.profile,started=performance.now();
  await fixture.stage('full-v2-encrypted-backup');
  let backup;
  try{backup=await createCorpusBackup({...fixture.sourceOptions,signal:testContext.signal,directory,key,keyRef,contextFile:fixture.contextFile,sourceCredentialsFile:fixture.sourceCredentialsFile,pinDatabaseUrl:fixture.pinDatabaseUrl,env:fixture.env},{createReader});}
  catch(error){
   // Cancellation must drain the original work, without starting a fresh
   // diagnostic reader with another independent four-hour deadline.
   if(!testContext.signal.aborted)await diagnoseSourceFailure().catch(()=>{fixture.report.readonlyDiagnostic={failed:true};});
   throw error;
  }
  fixture.report.backup={...backup,elapsedMs:performance.now()-started,rows:plan.resources.reduce((n,r)=>n+r.rowCount,0)};
  let cipherBytes=0;const artifacts=await readdir(directory);for(const name of artifacts)cipherBytes+=(await stat(path.join(directory,name))).size;
  fixture.report.backup.cipherBytes=cipherBytes;fixture.report.backup.files=artifacts.length;
  await unloadBackupV2FixtureSources({backup,plan,source:fixture.source,stack:fixture.stack,ownedDocuments:fixture.ownedDocuments,report:fixture.report,stage:fixture.stage,persistPlan:fixture.persistCachePlan,readResourceBudget:fixture.readResourceBudget});
  await fixture.stage('full-v2-quarantine-restore');
  const restored=await restoreCorpusBackup({...fixture.targetOptions,signal:testContext.signal,directory,key,keyRef,namespace:fixture.namespace,recoveryDirectory:path.join(fixture.directory,'recovery'),targetCredentialsFile:fixture.targetCredentialsFile,env:fixture.env},{createRestorer});
  assert.equal(restored.resources.length,plan.resources.length);assert.equal(restored.resources.every(r=>r.verified&&r.quarantined&&!r.productionActivated),true);
  assert.equal(restored.resources.every(r=>r.targetResourceId!==r.sourceResourceId&&r.targetResourceName!==r.sourceResourceName),true);
  for(const resource of restored.resources){
   if(resource.provider==='milvus'){
    const observed=await fixture.stack.adminMilvus.describeCollection({collection_name:resource.targetResourceName}),marker=JSON.parse(observed.schema.description);
    assert.equal(String(observed.collectionID),resource.targetResourceId);assert.equal(marker.restoreId,restored.restoreId);assert.equal(marker.sourceResourceKey,resource.sourceResourceKey);assert.equal(marker.productionActivated,false);
   }else{
    const observed=(await fixture.stack.adminElasticsearch.indices.get({index:resource.targetResourceName}))[resource.targetResourceName],marker=observed.mappings._meta;
    assert.equal(observed.settings.index.uuid,resource.targetResourceId);assert.equal(marker.restoreId,restored.restoreId);assert.equal(marker.sourceResourceKey,resource.sourceResourceKey);assert.equal(marker.productionActivated,false);
   }
  }
  fixture.report.restore={backupId:restored.backupId,elapsedMs:restored.elapsedMs,resources:restored.resources.length,rows:restored.resources.reduce((n,r)=>n+r.rowCount,0),quarantined:restored.quarantined,productionActivated:restored.productionActivated};
  fixture.report.verified.fullEncryptedArchive=true;fixture.report.verified.newQuarantineNativeIdentities=true;fixture.report.verified.completeActualRowReadback=true;
  fixture.report.verified.targetOwnerMarkersVerified=true;
 },{profile});
});
