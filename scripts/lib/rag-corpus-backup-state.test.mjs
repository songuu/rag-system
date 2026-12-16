import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdir,readFile,writeFile,lstat,realpath,rm,access} from 'node:fs/promises';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createPrivateDirectory} from './rag-backup-state.mjs';
import {createCorpusBackup,restoreCorpusBackup} from './rag-corpus-backup-state.mjs';
import {createArchiveV2,admitArchiveV2,inspectArchiveV2} from './rag-backup-archive-v2.mjs';
import {backupSha,stableBackupJson} from './rag-backup-document-resources.mjs';
import {providerFixture} from './test-fixtures/rag-backup-provider-v2-fixture.mjs';
import {restoreProviderFixture} from './test-fixtures/rag-backup-restore-provider-v2-fixture.mjs';
import {createNativeInventoryReceipt} from './rag-backup-native-inventory-v2.mjs';
const scope={tenantId:'tenant',corpusId:'corpus'},actor={actorId:'11111111-1111-4111-8111-111111111111',accessMode:'oidc',role:'owner',apiCredentialId:null};
const inventory=[{tableName:'assets',count:3,digest:'sha256:'+'a'.repeat(64)},{tableName:'assets_seq',kind:'sequence',count:1,digest:'sha256:'+'b'.repeat(64)}];
const source={systemIdentifier:'123',database:'rag_source',user:'owner',serverVersion:'170010',containerId:'a'.repeat(64)};
const body={profile:'rag-backup-resource-plan/v2',scope,sharedInventoryDigest:null,resources:[],archiveComplete:false,productionActivated:false,physicalDeletionAuthorized:false};
const plan={...body,planDigest:backupSha(stableBackupJson(body))};
async function local(work){
 const suffix=randomBytes(8).toString('hex'),directory=path.resolve('.codex-tmp/t08-b5b-state-'+suffix),marker='t08-b5b-state:'+suffix;
 await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);await writeFile(path.join(directory,'.owner'),marker);
 try{await work(directory);}finally{
  assert.equal(path.dirname(await realpath(directory)),await realpath('.codex-tmp'));assert.equal((await lstat(directory)).isSymbolicLink(),false);
  assert.match(path.basename(directory),/^t08-b5b-state-[a-f0-9]{16}$/);assert.equal(await readFile(path.join(directory,'.owner'),'utf8'),marker);
  await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});
 }
}
async function fixture(directory){
 const physical=await providerFixture('milvus'),resource=physical.resource;
 resource.documentProof.contentVersion=backupSha('version');
 for(const value of physical.rows)value.row.document_version=resource.documentProof.contentVersion;
 resource.resourceKey=backupSha(stableBackupJson([resource.layout,resource.provider,resource.tenantId,resource.corpusId,resource.backendId,resource.backendIdentity,resource.resourceId,resource.resourceName]));
 const physicalBody={...body,resources:[resource]},physicalPlan={...physicalBody,planDigest:backupSha(stableBackupJson(physicalBody))};
 const target=restoreProviderFixture('milvus');
 const events=[],key=randomBytes(32),keyRef='test/backup-v2';let dumpFailure=false,closeFailure=false,restored=false;
 const db={client:{async query(){throw new Error('Unexpected SQL');}},identity:source,
  async assertOwner(){events.push('owner');},async beginSnapshot(){events.push('snapshot');return 'snapshot';},
  async inventory(){events.push('inventory');return restored?[...inventory].reverse():inventory;},async keyRequirements(){return [];},
  async acquireBackupReferences(refs){events.push('document-pin');assert.deepEqual(refs,[{provider:resource.provider,resourceName:resource.resourceName,resourceId:resource.resourceId}]);return {mode:'managed-registry',async finish(outcome){
   if(outcome==='settled'){await access(path.join(options.directory,'manifest-v2.bin'));await assert.rejects(access(path.join(options.directory,'complete-v2.json')));}
   events.push('document-'+outcome);
  }};},
  async dump(_snapshot,stream){events.push('dump');stream.end(Buffer.from('custom-pg-dump'));if(dumpFailure)throw new Error('PRIVATE_PASSWORD');},
  async restore(stream){events.push('pg-restore');let value='';for await(const chunk of stream)value+=chunk.toString();assert.equal(value,'custom-pg-dump');restored=true;},
  async releaseSnapshot(){events.push('release');},async close(){events.push('db-close');if(closeFailure)throw new Error('PRIVATE_CLOSE');},
 };
 const ports={async loadContext(){return {profile:'corpus-backup-context/v1',scope,actor};},async openDatabase(){events.push('open-db');return db;},
  async hasSharedRoots(){return false;},async assertOwner(){events.push('owner');},async buildPlan(){events.push('plan');return physicalPlan;},
  async verifyPlan(){events.push('verify-plan');return physicalPlan;},
  readExpectedRows:physical.options.readExpectedRows,
  async createSourceClients(){events.push('source-clients');return {clientForResource:async()=>physical.client,assertCurrent:async()=>createNativeInventoryReceipt([resource]),async close(){events.push('source-close');}};},
  async createTargetClients(){events.push('target-clients');return {clientForProvider:async()=>target.client,async close(){events.push('target-close');}};},};
 const options={directory:path.join(directory,'backup'),key,keyRef,databaseUrl:'postgres://owner:PRIVATE@127.0.0.1:5432/rag_source',containerId:'a'.repeat(64)};
 return {events,db,ports,options,plan:physicalPlan,
  failDump(){dumpFailure=true;},failClose(){closeFailure=true;}};
}
test('v2 completes only after a fixed snapshot, encrypted artifacts and resource closure',async()=>local(async directory=>{
 const f=await fixture(directory),result=await createCorpusBackup(f.options,f.ports);
 assert.equal(result.productionActivated,false);assert.equal(result.resources,1);assert.equal(result.nativeCoverageVerified,true);assert.equal(result.nativeBackends,1);
 assert.ok(f.events.indexOf('document-pin')<f.events.indexOf('dump'));assert.ok(f.events.indexOf('verify-plan')<f.events.indexOf('release'));
 const admitted=await admitArchiveV2({directory:f.options.directory,privateDirectory:path.join(directory,'admitted'),key:f.options.key,keyRef:f.options.keyRef});
 const manifest=inspectArchiveV2(admitted);assert.equal(manifest.metadata.plan.planDigest,f.plan.planDigest);
 assert.equal(manifest.artifacts.filter(a=>a.kind==='database').length,1);assert.equal(manifest.artifacts.filter(a=>a.kind==='operator-journal').length,1);
 assert.equal(JSON.stringify(manifest).includes('PRIVATE'),false);
}));
test('failed dump or close cannot publish completion and leaves document protection unknown',async()=>local(async directory=>{
 for(const kind of ['dump','close']){
  const f=await fixture(directory);f.options.directory=path.join(directory,kind);if(kind==='dump')f.failDump();else f.failClose();
  await assert.rejects(createCorpusBackup(f.options,f.ports),error=>!JSON.stringify(error).includes('PRIVATE'));
  await assert.rejects(access(path.join(f.options.directory,'complete-v2.json')));assert.ok(f.events.includes('document-unknown'));
 }
}));
test('v2 recovery authenticates before opening target and compares tables independently of locale ordering',async()=>local(async directory=>{
 const f=await fixture(directory);await createCorpusBackup(f.options,f.ports);f.events.length=0;
 f.db.identity={...source,database:'rag_restore_test_'+randomBytes(8).toString('hex')};
 const result=await restoreCorpusBackup({...f.options,namespace:'t08restore_'+randomBytes(8).toString('hex'),recoveryDirectory:path.join(directory,'recovery')},f.ports);
 assert.equal(result.productionActivated,false);assert.equal(result.resources.length,1);
 assert.ok(f.events.indexOf('pg-restore')<f.events.indexOf('snapshot'));assert.ok(f.events.indexOf('inventory')<f.events.indexOf('verify-plan'));
 const broken=await fixture(directory);broken.options.directory=path.join(directory,'broken');await createCorpusBackup(broken.options,broken.ports);
 const file=path.join(broken.options.directory,'database.00000.bin'),bytes=await readFile(file);bytes[bytes.length-1]^=1;await writeFile(file,bytes);broken.events.length=0;
 await assert.rejects(restoreCorpusBackup({...broken.options,namespace:'t08restore_'+randomBytes(8).toString('hex'),recoveryDirectory:path.join(directory,'rejected')},broken.ports));
 assert.equal(broken.events.includes('open-db'),false);
}));
test('inventory mismatch stops before any provider constructor and journals failure',async()=>local(async directory=>{
 const f=await fixture(directory);await createCorpusBackup(f.options,f.ports);f.db.identity={...source,database:'rag_restore_test_'+randomBytes(8).toString('hex')};
 f.db.inventory=async()=>[{...inventory[0],count:4},inventory[1]];f.events.length=0;
 await assert.rejects(restoreCorpusBackup({...f.options,namespace:'t08restore_'+randomBytes(8).toString('hex'),recoveryDirectory:path.join(directory,'mismatch')},f.ports));
 assert.equal(f.events.includes('target-clients'),false);assert.equal(f.events.includes('verify-plan'),false);
}));
test('cancellation destroys the PostgreSQL transfer and drains its started work before returning',async()=>local(async directory=>{
 const f=await fixture(directory),controller=new AbortController();f.options.signal=controller.signal;let drained=false;
 f.db.dump=async()=>{controller.abort(new Error('PRIVATE_ABORT'));await new Promise(resolve=>setTimeout(resolve,30));drained=true;};
 await assert.rejects(createCorpusBackup(f.options,f.ports),error=>!JSON.stringify(error).includes('PRIVATE'));
 assert.equal(drained,true);assert.ok(f.events.includes('document-unknown'));await assert.rejects(access(path.join(f.options.directory,'complete-v2.json')));
}));
test('corpus-v2 rejects an empty physical plan instead of claiming an unscanned native namespace is verified',async()=>local(async directory=>{
 const f=await fixture(directory);f.ports.buildPlan=async()=>plan;await assert.rejects(createCorpusBackup(f.options,f.ports));
 assert.equal(f.events.includes('dump'),false);assert.equal(f.events.includes('source-clients'),false);await assert.rejects(access(path.join(f.options.directory,'complete-v2.json')));
}));
test('authenticated archives with an empty physical plan are refused before opening a restore target',async()=>local(async directory=>{
 const f=await fixture(directory);f.options.directory=path.join(directory,'empty-archive');
 const writer=await createArchiveV2({directory:f.options.directory,key:f.options.key,keyRef:f.options.keyRef});
 await writer.writeArtifact({artifactId:'database',kind:'database',identity:{source},source:Readable.from([Buffer.from('custom-pg-dump')])});
 await writer.writeArtifact({artifactId:'operator-journal',kind:'operator-journal',identity:{profile:'rag-backup-protection/v2'},source:Readable.from([Buffer.from('{}')])});
 await writer.complete({profile:'rag-backup-set/v2',source,scope,inventory,sharedInventory:null,plan,runtimeKeyReferences:{},requiredKeys:[],protection:{},nativeInventory:createNativeInventoryReceipt([]),quarantined:true,productionActivated:false,physicalDeletionAuthorized:false});
 await assert.rejects(restoreCorpusBackup({...f.options,namespace:'t08restore_'+randomBytes(8).toString('hex'),recoveryDirectory:path.join(directory,'empty-restore')},f.ports));
 assert.equal(f.events.includes('open-db'),false);assert.equal(f.events.includes('target-clients'),false);
}));
