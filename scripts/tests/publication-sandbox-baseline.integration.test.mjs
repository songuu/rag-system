import assert from 'node:assert/strict';
import test from 'node:test';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {createSandbox,destroySandbox} from '../../deploy/publication-sandbox/sandbox.mjs';
import {readSandboxResult} from './publication-sandbox-result.mjs';

const workspace=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const runChild=promisify(execFile);
function docker(args){try{return execFileSync('docker',args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:60000}).trim();}catch{throw Error('Isolated Docker operation failed; transport details withheld.');}}
function requireFreshEnvironment(env){if(env.PUBLICATION_SANDBOX_ID)throw Error('Caller-supplied sandbox IDs are not accepted.');}
test('real baseline refuses caller-owned sandbox IDs before allocation',()=>{
 assert.throws(()=>requireFreshEnvironment({PUBLICATION_SANDBOX_ID:'372b94728dedfdab252e037f'}),/Caller-supplied/);assert.doesNotThrow(()=>requireFreshEnvironment({}));
});

async function runFreshSandbox(t,{preflight=false,publish=false,lifecycle=false}={}){
 requireFreshEnvironment(process.env);
 const compose=join(workspace,'deploy/publication-sandbox/compose.yaml');
 // Fail before allocation rather than silently downloading or changing versions.
 for(const image of ['postgres:17-bookworm','quay.io/coreos/etcd:v3.5.18','minio/minio:RELEASE.2024-12-18T13-15-44Z','milvusdb/milvus:v2.5.10','docker.elastic.co/elasticsearch/elasticsearch:9.5.3','neo4j:5.26.30-community'])docker(['image','inspect',image,'--format','{{.Id}}']);
 const reportPath=join(workspace,'.codex-tmp',(lifecycle?'publisher-lifecycle-':publish?'publisher-document-':preflight?'publisher-preflight-':'publisher-baseline-')+randomBytes(8).toString('hex')+'.json');mkdirSync(dirname(reportPath),{recursive:true});
 const report={profile:lifecycle?'publisher-real-lifecycle/v1':publish?'publisher-real-document/v1':preflight?'publisher-current-schema-preflight/v1':'publisher-real-baseline/v1',status:'running',stage:'allocate',freshOnly:true,imagesPulled:0,businessDatabaseTouched:false,productionAuthorized:false};
 const save=()=>writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n',{mode:0o600});
 let id,folder,failed=false;
 writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
 try{
  id=createSandbox();assert.match(id,/^[a-f0-9]{24}$/);folder=join(workspace,'deploy/publication-sandbox/runtime',id);report.sandboxId=id;save();
  const project='ragpub'+id;report.stage='start';save();
  docker(['compose','--env-file',join(folder,'.env'),'-p',project,'-f',compose,'up','-d','--pull','never']);
  report.stage=preflight?'current-schema-and-preflight':'bootstrap-and-verify';save();
  const args=[join(workspace,'scripts/tests',preflight?'publication-sandbox-preflight-child.mjs':'publication-sandbox-baseline-child.mjs'),id];
  if(publish)args.push(lifecycle?'--lifecycle':'--publish');
  let result;
  try{result=await runChild(process.execPath,args,{timeout:preflight?450000:300000,killSignal:'SIGTERM',windowsHide:true,maxBuffer:1048576});}
  catch(error){
   if(preflight){try{const diagnostic=JSON.parse(error.stderr.split(/\r?\n/).find(line=>line.startsWith('{"stage":')));if(['imports','fresh-config','bootstrap','migrations','publisher-grants','capability-drift','service-preflight-empty-claim','document-configuration','document-receive-worker','document-service-publication','document-published-readback','document-backend-readback','lifecycle-withdrawal','lifecycle-reenable-admission','lifecycle-service-publication','lifecycle-published-readback','lifecycle-backend-readback','lifecycle-replay'].includes(diagnostic.stage))report.failureStep=diagnostic.stage;if(/^[0-9A-Z]{5}$/.test(diagnostic.sqlState??''))report.sqlState=diagnostic.sqlState;}catch{ /* Transport errors remain generic. */ }}
   throw Error('Fresh sandbox child did not complete.');
  }
  const {stdout}=result;
  const diagnostics=preflight?readSandboxResult(folder):JSON.parse(stdout);
  assert.equal(diagnostics.productionAuthorized,false);assert.equal(diagnostics.postgres,'roles-separated');assert.equal(diagnostics.elasticsearch,'tls-auth-and-role-checks-passed');assert.equal(diagnostics.milvus,'auth-and-reader-write-check-passed');
  report.verified={postgresRolesSeparated:true,elasticsearchTlsAndAnonymousDenied:true,elasticsearchRoleSeparation:true,milvusAnonymousDenied:true,milvusIdentityInventoryChecked:true,milvusReaderCreateDenied:true};
  if(preflight){
   const checks=['migrationReplaySkipped','exactRoleLogins','appClaimDenied','directControlReadsDenied','capabilityDriftRejected','ownerLockReleased',...(publish?['defaultWorkerPrepared','preparedOutputInvisible','realServicePublished','queueAndIntentActive','threeBackendSealsRecorded','sourceAndChunkMatched','elasticsearchWriteBlockRejected','milvusRowsAndVectorsMatched','generationIdentityRetiredJournalUnknown','publisherDidNotReembed']:['servicePreflightReachedEmptyClaim','emptyClaimRemainsUnknown','publicationRowsUnchanged'])];
   for(const key of checks){assert.equal(diagnostics[key],true);report.verified[key]=true;}
   if(publish){for(const key of ['workerPreparationInjected','workerEnqueueInjected','syntheticSqlSeals']){assert.equal(diagnostics[key],false);report[key]=false;}assert.equal(diagnostics.syntheticVectors,true);assert.equal(diagnostics.chunkCount,1);assert.equal(diagnostics.embeddingCalls,1);Object.assign(report,{syntheticVectors:true,chunkCount:1,embeddingCalls:1});}
   if(lifecycle){for(const key of ['withdrawalRevisionFenced','withdrawalQueueAndIntentInactive','withdrawnViewRejected','retainedPhysicalResourcesPresent','reenableIdentityRevisionAndAuthorizationFenced','reenableAcceptanceNotActive','reenableFreshResourcesAndSeals','reenabledQueueAndIntentActive','acceptanceAndLiveStatusSeparated','oldViewNotRevived','oldCommandsDoNotRevokeNewGeneration','retainedPreparationNoNewEmbedding']){assert.equal(diagnostics[key],true);report.verified[key]=true;}assert.equal(diagnostics.generationCount,2);report.generationCount=2;}
   assert.ok(Number.isSafeInteger(diagnostics.migrationCount)&&diagnostics.migrationCount>0);assert.match(diagnostics.latestMigration,/^[0-9]{4}$/);
   report.migrationCount=diagnostics.migrationCount;report.latestMigration=diagnostics.latestMigration;
  }
  report.certificateDigest=diagnostics.certificateDigest;report.configurationDigest=diagnostics.configurationDigest;report.status='passed';
 }catch{failed=true;report.status='failed';report.failureStage=report.stage;}
 finally{
  if(id){
   try{
    // destroySandbox validates a real direct child and the exact random project.
    destroySandbox(id,'destroy:'+id);
    const project='ragpub'+id;
    report.containersRemoved=docker(['ps','-aq','--filter','label=com.docker.compose.project='+project])==='';
    report.volumesRemoved=docker(['volume','ls','-q','--filter','label=com.docker.compose.project='+project])==='';
    report.networksRemoved=docker(['network','ls','-q','--filter','label=com.docker.compose.project='+project])==='';
    report.credentialsDestroyed=!existsSync(folder);
    assert.ok(report.containersRemoved&&report.volumesRemoved&&report.networksRemoved&&report.credentialsDestroyed);
   }catch{failed=true;report.status='failed';report.cleanupFailed=true;}
  }
  save();t.diagnostic(JSON.stringify({profile:report.profile,status:report.status,reportPath}));
 }
 if(failed)throw Error('Fresh publisher baseline did not complete; inspect the redacted report.');
}

test('fresh real-backend sandbox rejects anonymous and reader writes, then removes only owned resources',{
 skip:process.env.RAG_PUBLICATION_BASELINE_ALLOW_LOCAL_DRILL!=='1'&&'Requires a fresh local Docker sandbox; never consumes an existing ID.',timeout:900000,
},t=>runFreshSandbox(t));

test('fresh current schema and strict trusted-service preflight preserve an empty queue as unknown',{
 skip:process.env.RAG_PUBLICATION_PREFLIGHT_ALLOW_LOCAL_DRILL!=='1'&&'Requires a fresh local Docker sandbox and current migration/role/service checks.',timeout:900000,
},t=>runFreshSandbox(t,{preflight:true}));

test('fresh document traverses default ingestion and real backend sealing into an active publication',{
 skip:process.env.RAG_PUBLICATION_DOCUMENT_ALLOW_LOCAL_DRILL!=='1'&&'Requires a fresh local Docker sandbox, real backend writes, and a fixed loopback embedding fixture.',timeout:900000,
},t=>runFreshSandbox(t,{preflight:true,publish:true}));

test('fresh real publication withdrawal and reenable use independent sealed generations and fence old replays',{
 skip:process.env.RAG_PUBLICATION_LIFECYCLE_ALLOW_LOCAL_DRILL!=='1'&&'Requires a fresh sandbox with two real sealed generations and a fixed loopback embedding fixture.',timeout:900000,
},t=>runFreshSandbox(t,{preflight:true,publish:true,lifecycle:true}));
