import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {backupV2SdkFixtureProfile,selectBackupV2SdkDocumentIds,withBackupV2SdkFixture,finalizeBackupV2FixtureSecrets,unloadBackupV2FixtureSources,persistBackupV2FixtureCachePlan} from './rag-backup-v2-sdk-fixture.mjs';

test('100000 current rows fit all eight physical shards and retain incremental/full roots',()=>{
 const profile=backupV2SdkFixtureProfile({profile:'scale'}),ids=selectBackupV2SdkDocumentIds(profile.documentCount),buckets=Array(8).fill(0);
 for(const id of ids)buckets[createHash('sha256').update('index-layout/shard/v1\0').update(id).digest().readUInt32BE(0)%8]++;
 assert.equal(ids.length,100);assert.equal(new Set(ids).size,100);assert.deepEqual(buckets,[13,13,13,13,12,12,12,12]);
 assert.equal(profile.chunksPerDocument*ids.length,100000);assert.ok(Math.max(...buckets)*profile.chunksPerDocument<=13500);
 assert.equal(profile.fullRebuilds,2);assert.equal(profile.expectedRoots,4);assert.equal(profile.expectedSharedPairs,25);assert.equal(profile.expectedDocumentPairs,101);
 assert.equal(profile.expectedSharedRows,313000);assert.equal(profile.expectedDocumentRows,101000);assert.equal(profile.expectedProviderRows,828000);
});
test('probe keeps the two-root nine-pair reuse case separate from formal full rebuild acceptance',()=>{
 const profile=backupV2SdkFixtureProfile({profile:'probe'});assert.equal(profile.fullRebuilds,0);assert.equal(profile.expectedRoots,2);assert.equal(profile.expectedSharedPairs,9);
 assert.equal(profile.expectedProviderRows,72);
});
test('small profile exercises identical eight-shard reuse and retained document history',()=>{
 const profile=backupV2SdkFixtureProfile({profile:'small'}),ids=selectBackupV2SdkDocumentIds(profile.documentCount);
 assert.equal(ids.length,8);assert.equal(profile.chunksPerDocument,2);assert.equal(profile.expectedSharedPairs,25);assert.equal(profile.expectedDocumentPairs,9);
});
test('unknown or raised profiles fail before creating local resources or invoking work',async()=>{
 for(const options of [{profile:'production'},{profile:'small',fullRebuilds:3},{profile:'scale',documentCount:101},{profile:'small',fullRebuilds:0}])assert.throws(()=>backupV2SdkFixtureProfile(options));
 let invoked=false;await assert.rejects(withBackupV2SdkFixture(()=>{invoked=true;},{profile:'remote'}));assert.equal(invoked,false);
});
test('secret cleanup attempts every file and reports denied unlink without hiding the primary failure',async()=>{
 const calls=[],primary=new Error('primary fixture failure'),report={status:'failed'};let persisted;
 await assert.rejects(finalizeBackupV2FixtureSecrets({files:['first.env','missing.env','denied.env'],report,primaryError:primary,
  async unlinkFile(file){calls.push(file);if(file==='missing.env')throw Object.assign(new Error('private body'),{code:'ENOENT'});if(file==='denied.env')throw Object.assign(new Error('private body'),{code:'EPERM'});},
  async persist(value){persisted=structuredClone(value);}}),error=>error===primary);
 assert.deepEqual(calls,['first.env','missing.env','denied.env']);assert.equal(persisted.testCredentialsDestroyed,false);
 assert.deepEqual(persisted.cleanupFailures,[{file:'denied.env',code:'EPERM'}]);assert.equal(JSON.stringify(persisted).includes('private body'),false);
});
test('successful work becomes failed when a secret remains and writes the failure report first',async()=>{
 const report={status:'passed'};let persisted;
 await assert.rejects(finalizeBackupV2FixtureSecrets({files:['denied.env'],report,
  async unlinkFile(){throw Object.assign(new Error('sensitive provider text'),{code:'EACCES'});},async persist(value){persisted=structuredClone(value);}}),/cleanup/);
 assert.equal(persisted.status,'failed');assert.equal(persisted.testCredentialsDestroyed,false);assert.deepEqual(persisted.cleanupFailures,[{file:'denied.env',code:'EACCES'}]);
});
test('removed and already absent files are both proven destroyed',async()=>{
 const report={status:'passed'};let persisted;
 await finalizeBackupV2FixtureSecrets({files:['gone.env','absent.env'],report,async unlinkFile(file){if(file==='absent.env')throw Object.assign(new Error('absent'),{code:'ENOENT'});},async persist(value){persisted=structuredClone(value);}});
 assert.equal(persisted.testCredentialsDestroyed,true);assert.deepEqual(persisted.cleanupFailures,[]);
});
function unloadingFixture(){
 const report={},calls=[],ownedDocuments=[{collectionName:'document_native',collectionId:'11',marker:'document-owner'}],binding={operationId:'op',physicalGeneration:'generation',ownerMarker:'shared-owner',indexFingerprint:'index'};
 const sharedMarker={profile:'corpus-provider-schema/v1',provider:'milvus',operation_id:'op',physical_generation:'generation',owner_marker:'shared-owner',index_fingerprint:'index'};
 let active=0,wrongOwner=false,unknown=false,durabilityFailure=false;
 const input={backup:{backupId:'completed-backup',quarantined:true,productionActivated:false,physicalDeletionAuthorized:false},report,ownedDocuments,
  plan:{resources:[{artifactId:'resource-000000',provider:'milvus',layout:'document',resourceName:'document_native',resourceId:'11'},
   {artifactId:'resource-000001',provider:'milvus',layout:'corpus',resourceName:'shared_native',resourceId:'12',bindingJson:JSON.stringify(binding)}]},
  source:{async query(){return {rows:[{n:active}]};}},
  stack:{adminMilvus:{async describeCollection({collection_name}){calls.push('describe:'+collection_name);return {status:{error_code:'Success'},collection_name,collectionID:collection_name==='document_native'?'11':'12',schema:{name:collection_name,description:wrongOwner?'foreign':collection_name==='document_native'?'document-owner':JSON.stringify(sharedMarker)}};},
   async releaseCollection({collection_name}){calls.push('release:'+collection_name);assert.equal(report.sourceUnloads.at(-1).state,'planned');assert.equal(calls.at(-2),'durable:planned');if(unknown)throw new Error('private RPC body');return {error_code:'Success'};},
   async getLoadState(){calls.push('state');return {status:{error_code:'Success'},state:'LoadStateNotLoad'};}}},
  async stage(){calls.push('persist:'+report.sourceUnloads.at(-1).state);},async persistPlan(){calls.push('durable:planned');if(durabilityFailure)throw new Error('journal sync failed');}};
 return {input,calls,denyPins(){active=1;},wrongOwner(){wrongOwner=true;},dropAck(){unknown=true;},denyDurability(){durabilityFailure=true;}};
}
test('cache release verifies exact ownership and persists each plan after all backup pins finish',async()=>{
 const f=unloadingFixture();await unloadBackupV2FixtureSources(f.input);
 assert.deepEqual(f.calls,['describe:document_native','persist:planned','durable:planned','release:document_native','state','persist:unloaded','describe:shared_native','persist:planned','durable:planned','release:shared_native','state','persist:unloaded']);
 assert.equal(f.input.report.sourceUnloadedAfterComplete,true);
});
test('active pins and foreign native markers prevent every source cache mutation',async()=>{
 for(const change of [f=>f.denyPins(),f=>f.wrongOwner()]){const f=unloadingFixture();change(f);await assert.rejects(unloadBackupV2FixtureSources(f.input));assert.equal(f.calls.some(c=>c.startsWith('release:')),false);}
});
test('a lost cache-release ACK is unknown, persisted and never repeated',async()=>{
 const f=unloadingFixture();f.dropAck();await assert.rejects(unloadBackupV2FixtureSources(f.input),/unknown/);
 assert.equal(f.calls.filter(c=>c.startsWith('release:')).length,1);assert.equal(f.input.report.sourceUnloads[0].state,'unknown');assert.equal(f.input.report.sourceUnloadedAfterComplete,false);
 assert.equal(JSON.stringify(f.input.report).includes('private RPC body'),false);
});
test('a failed durable planned record prevents every cache release',async()=>{
 const f=unloadingFixture();f.denyDurability();await assert.rejects(unloadBackupV2FixtureSources(f.input));assert.equal(f.calls.some(c=>c.startsWith('release:')),false);
});
test('the cache journal writes, syncs and closes its private exclusive file before returning',async()=>{
 const calls=[],operation={artifactId:'resource-000000',resourceName:'source_native',resourceId:'123',ownerMarkerDigest:'sha256:'+'a'.repeat(64),state:'planned'};
 await persistBackupV2FixtureCachePlan('resource-000000.json',operation,{async openFile(_file,flags,mode){assert.equal(flags,'wx');assert.equal(mode,0o600);calls.push('open');return {async writeFile(bytes){assert.deepEqual(JSON.parse(bytes.toString()),operation);calls.push('write');},async sync(){calls.push('sync');},async close(){calls.push('close');}};}});
 assert.deepEqual(calls,['open','write','sync','close']);
});
test('cache journal write, sync or close failure is explicit and cannot authorize a release',async()=>{
 const operation={artifactId:'resource-000000',resourceName:'source_native',resourceId:'123',ownerMarkerDigest:'sha256:'+'a'.repeat(64),state:'planned'};
 for(const failure of ['write','sync','close']){
  const calls=[];await assert.rejects(persistBackupV2FixtureCachePlan('resource-000000.json',operation,{async openFile(){return {
   async writeFile(){calls.push('write');if(failure==='write')throw new Error('private file error');},async sync(){calls.push('sync');if(failure==='sync')throw new Error('private file error');},async close(){calls.push('close');if(failure==='close')throw new Error('private file error');},
  };}}),/journal/);assert.equal(calls.at(-1),'close');
 }
});

// Execute the real SDK workflow in an isolated process with boundary fakes.
// A missed signal must fail locally, without waiting four hours or starting SDKs.
async function sdkWorkflowCancellationProbe(){
 const {registerHooks}=await import('node:module'),{pathToFileURL}=await import('node:url');
 const net=await import('node:net');let networkAttempts=0;
 net.default.Socket.prototype.connect=function(){networkAttempts++;throw new Error('OFFLINE_NETWORK_FORBIDDEN');};
 globalThis.fetch=()=>{networkAttempts++;throw new Error('OFFLINE_NETWORK_FORBIDDEN');};
 const target=pathToFileURL(process.argv[1]).href,data=source=>'data:text/javascript,'+encodeURIComponent(source);
 const modules=new Map([
  ['node:test',data('export default (name,options,work)=>{globalThis.__sdkCancelRegistration={name,options,work};};')],
  ['node:fs/promises',data('export const readdir=async()=>[];export const stat=async()=>{throw new Error("UNEXPECTED_STAT");};')],
  ['./rag-backup-v2-sdk-fixture.mjs',data('export const withBackupV2SdkFixture=(work,options)=>globalThis.__sdkCancelState.withFixture(work,options);export const unloadBackupV2FixtureSources=()=>globalThis.__sdkCancelState.unload();')],
  ['./rag-backup-resource-plan.mjs',data('export const buildBackupResourcePlan=async()=>globalThis.__sdkCancelState.plan;export async function* readBackupExpectedRows(){yield {id:"offline",row:{}};}')],
  ['./rag-corpus-backup-state.mjs',data('export const createCorpusBackup=(options)=>globalThis.__sdkCancelState.backup(options);export const restoreCorpusBackup=(options)=>globalThis.__sdkCancelState.restore(options);')],
  ['./rag-backup-provider-v2.mjs',data('export const createBackupV2Reader=options=>globalThis.__sdkCancelState.reader(options);')],
  ['./rag-backup-restore-provider-v2.mjs',data('export const createBackupV2Restorer=()=>{throw new Error("UNEXPECTED_RESTORER");};')],
  ['./rag-backup-clients-v2.mjs',data('export const createBackupV2ClientFactory=async()=>globalThis.__sdkCancelState.diagnosticClients();')],
 ]);
 const allowed=new Set(['node:assert/strict','node:crypto','node:path','node:module']);
 const hook=registerHooks({resolve(specifier,context,next){
  if(context.parentURL===target){
   if(modules.has(specifier))return {url:modules.get(specifier),shortCircuit:true};
   if(!allowed.has(specifier))throw new Error('UNEXPECTED_WORKFLOW_IMPORT');
  }
  return next(specifier,context);
 }});
 const results={};process.env.T08_CORPUS_BACKUP_V2_SDK_PROFILE='small';
 try{
  await import(target);const registration=globalThis.__sdkCancelRegistration;
  for(const mode of ['backup-cancel','restore-cancel','already-cancelled','ordinary-failure',
   'diagnostic-begin-cancel','diagnostic-factory-cancel','diagnostic-describe-cancel','diagnostic-read-cancel']){
   const controller=new AbortController(),primary=new Error('controlled '+mode),lateReason=new Error('late cancellation'),state={
    controller,primary,backupCalls:0,restoreCalls:0,diagnosticCalls:0,cleanupCalls:0,queries:[],stages:[],beginCalls:0,
    readerCalls:0,describeCalls:0,readCalls:0,readerCloses:0,clientCloses:0,
   };
   state.plan={planDigest:'sha256:'+'d'.repeat(64),resources:['document','corpus'].flatMap(layout=>['milvus','elasticsearch'].map(provider=>({
    artifactId:layout+'-'+provider,layout,provider,rowCount:1,resourceId:layout+'-'+provider,resourceName:layout+'_'+provider,
   })))};
   const report={source:{}};
   state.withFixture=async work=>{
    try{return await work({
     profile:{profile:'small',expectedDocumentPairs:1,expectedSharedPairs:1,expectedProviderRows:4,fullRebuilds:2},
     source:{async query(sql){
      state.queries.push(sql);if(sql.startsWith('begin')&&++state.beginCalls===2&&mode==='diagnostic-begin-cancel')controller.abort(lateReason);
      return {rows:[{result:{}}]};
     }},
     async stage(value){state.stages.push(value);},
     scope:{tenantId:'offline',corpusId:'offline'},actor:'offline',report,directory:'offline',namespace:'offline',
     sourceOptions:{},targetOptions:{},env:{},stack:{},ownedDocuments:[],
    });}finally{state.cleanupCalls++;}
   };
   state.backup=async options=>{
    state.backupCalls++;state.backupSignal=options.signal;report.lastResource={artifactId:state.plan.resources[0].artifactId};
    if(mode==='restore-cancel')return {backupId:'completed-offline-backup'};
    if(['backup-cancel','already-cancelled'].includes(mode))controller.abort(primary);
    throw primary;
   };
   state.restore=async options=>{state.restoreCalls++;state.restoreSignal=options.signal;controller.abort(primary);throw primary;};
   state.unload=async()=>{report.sourceUnloadedAfterComplete=true;};
   state.reader=(options={})=>{
    state.readerCalls++;state.readerSignal=options.signal;
    return {
     async describe(){state.describeCalls++;if(options.signal?.aborted)throw options.signal.reason;if(mode==='diagnostic-describe-cancel')controller.abort(lateReason);},
     async *read(){state.readCalls++;if(mode==='diagnostic-read-cancel')controller.abort(lateReason);if(options.signal?.aborted)throw options.signal.reason;yield {offline:true};},
     async close(){state.readerCloses++;},
    };
   };
   state.diagnosticClients=()=>{
    state.diagnosticCalls++;if(mode==='diagnostic-factory-cancel')controller.abort(lateReason);
    return {clientForResource(){throw new Error('UNEXPECTED_NATIVE_CLIENT');},async close(){state.clientCloses++;}};
   };
   globalThis.__sdkCancelState=state;if(mode==='already-cancelled')controller.abort(primary);
   let rejected;try{await registration.work({signal:controller.signal});}catch(error){rejected=error;}
   results[mode]={backupSignal:state.backupSignal===controller.signal,restoreSignal:state.restoreSignal===controller.signal,
    backupCalls:state.backupCalls,restoreCalls:state.restoreCalls,diagnosticCalls:state.diagnosticCalls,
    cleanupCalls:state.cleanupCalls,queryCalls:state.queries.length,rejectedPrimary:rejected===primary,
    diagnosticClosed:report.readonlyDiagnostic?.closed,readerCloses:state.readerCloses,clientCloses:state.clientCloses,
    diagnosticReaderSignal:state.readerSignal===controller.signal,readerCalls:state.readerCalls,describeCalls:state.describeCalls,
    readCalls:state.readCalls,diagnosticCompleteRows:report.readonlyDiagnostic?.completeRows,lastQuery:state.queries.at(-1)};
  }
  console.log(JSON.stringify({results,timeout:registration.options.timeout,networkAttempts}));
 }finally{hook.deregister();}
}
let sdkCancellationResults;
function sdkCancellationResult(mode){
 if(!sdkCancellationResults){
  const program='('+sdkWorkflowCancellationProbe.toString()+')().catch(error=>{console.error(error.stack);process.exitCode=1;});';
  const output=execFileSync(process.execPath,['--input-type=module','--eval',program,
   fileURLToPath(new URL('./rag-backup-v2-sdk-fixture.integration.test.mjs',import.meta.url))],
  {cwd:fileURLToPath(new URL('../../',import.meta.url)),encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:1024*1024});
  sdkCancellationResults=JSON.parse(output.trim());
  assert.equal(sdkCancellationResults.timeout,14400000);assert.equal(sdkCancellationResults.networkAttempts,0);
 }
 return sdkCancellationResults.results[mode];
}
test('SDK workflow passes the parent cancellation signal into backup',()=>{
 const result=sdkCancellationResult('backup-cancel');assert.equal(result.backupCalls,1);assert.equal(result.backupSignal,true);assert.equal(result.rejectedPrimary,true);assert.equal(result.cleanupCalls,1);
});
test('SDK workflow skips new readonly diagnostics after parent cancellation',()=>{
 const result=sdkCancellationResult('backup-cancel');assert.equal(result.backupCalls,1);assert.equal(result.diagnosticCalls,0);assert.equal(result.restoreCalls,0);
});
test('SDK workflow passes the parent cancellation signal into restore',()=>{
 const result=sdkCancellationResult('restore-cancel');assert.equal(result.restoreCalls,1);assert.equal(result.backupSignal,true);assert.equal(result.restoreSignal,true);assert.equal(result.rejectedPrimary,true);assert.equal(result.cleanupCalls,1);
});
test('SDK workflow stops cancelled backup work before acquiring a pin',()=>{
 const result=sdkCancellationResult('already-cancelled');assert.equal(result.queryCalls,0);assert.equal(result.backupCalls,0);assert.equal(result.rejectedPrimary,true);assert.equal(result.cleanupCalls,1);
});
test('SDK workflow preserves ordinary failure diagnostics and their closure',()=>{
 const result=sdkCancellationResult('ordinary-failure');assert.equal(result.diagnosticCalls,1);assert.equal(result.diagnosticClosed,true);
 assert.equal(result.readerCloses,1);assert.equal(result.clientCloses,1);assert.equal(result.rejectedPrimary,true);assert.equal(result.cleanupCalls,1);
});
function cancelledDiagnosticResult(mode){
 const result=sdkCancellationResult(mode);assert.equal(result.rejectedPrimary,true);assert.equal(result.cleanupCalls,1);
 assert.equal(result.lastQuery,'rollback');return result;
}
test('SDK diagnostic cancellation during begin closes the transaction before opening clients',()=>{
 const result=cancelledDiagnosticResult('diagnostic-begin-cancel');assert.equal(result.diagnosticCalls,0);
 assert.equal(result.readerCalls,0);assert.equal(result.clientCloses,0);assert.equal(result.diagnosticCompleteRows,undefined);
});
test('SDK diagnostic cancellation during client creation closes clients without opening a reader',()=>{
 const result=cancelledDiagnosticResult('diagnostic-factory-cancel');assert.equal(result.diagnosticCalls,1);assert.equal(result.readerCalls,0);
 assert.equal(result.clientCloses,1);assert.equal(result.readerCloses,0);assert.equal(result.diagnosticCompleteRows,undefined);
});
test('SDK diagnostic cancellation after describe keeps the same signal and stops before read',()=>{
 const result=cancelledDiagnosticResult('diagnostic-describe-cancel');assert.equal(result.diagnosticReaderSignal,true);
 assert.equal(result.describeCalls,1);assert.equal(result.readCalls,0);assert.equal(result.readerCloses,1);assert.equal(result.clientCloses,1);assert.equal(result.diagnosticCompleteRows,undefined);
});
test('SDK diagnostic cancellation during read preserves the primary failure and drains cleanup',()=>{
 const result=cancelledDiagnosticResult('diagnostic-read-cancel');assert.equal(result.diagnosticReaderSignal,true);
 assert.equal(result.readCalls,1);assert.equal(result.readerCloses,1);assert.equal(result.clientCloses,1);assert.equal(result.diagnosticCompleteRows,undefined);
});
