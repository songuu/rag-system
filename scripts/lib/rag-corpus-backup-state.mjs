import {randomBytes,randomUUID} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {Readable,PassThrough} from 'node:stream';
import {createPrivateDirectory} from './rag-backup-state.mjs';
import {createArchiveV2,admitArchiveV2,inspectArchiveV2,readArtifactV2} from './rag-backup-archive-v2.mjs';
import {createRecoveryJournalV2} from './rag-backup-journal-v2.mjs';
import {readPrivateBackupJson} from './rag-backup-config-v2.mjs';
import {createBackupV2ClientFactory,createRestoreV2ClientFactory} from './rag-backup-clients-v2.mjs';
import {createBackupV2Reader,assertBackupV2Descriptor,getBackupV2FailureStage} from './rag-backup-provider-v2.mjs';
import {createBackupV2Restorer} from './rag-backup-restore-provider-v2.mjs';
import {createNativeInventoryReceipt,assertNativeInventoryReceipt} from './rag-backup-native-inventory-v2.mjs';
import {buildBackupResourcePlan,verifyBackupResourcePlan,readBackupExpectedRows,getDocumentBackupReferences,parseBackupResourceHeader} from './rag-backup-resource-plan.mjs';
import {copyBackupPlanData,closedBackupData,parseBackupScope,stableBackupJson,backupSha,compareBackupStrings} from './rag-backup-document-resources.mjs';
const PROFILE='rag-backup-set/v2',MAX_RECORD=512*1024,MAX_TIME=4*60*60*1000;
const metadataFields=['profile','source','scope','inventory','sharedInventory','plan','runtimeKeyReferences','requiredKeys','protection','nativeInventory','quarantined','productionActivated','physicalDeletionAuthorized'];
const fail=stage=>{throw new Error('RAG v2 backup/recovery rejected during '+stage+'.');};
let pinHelpers;
const helpers=()=>pinHelpers??=Promise.all([import('../../src/lib/documents/corpus-backup-store.ts'),import('../../src/lib/documents/corpus-root-protocol.ts')]).then(ms=>Object.assign({},...ms.map(m=>({...m.default,...m}))));
function deadline(options){
 const timeoutMs=options.timeoutMs??MAX_TIME;if(!Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>MAX_TIME)fail('deadline configuration');
 const start=Date.now(),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);timer.unref?.();
 const signal=options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal;
 const check=()=>{if(signal.aborted||Date.now()-start>=timeoutMs)fail('deadline or cancellation');};
 return {signal,check,remaining(){check();return Math.max(100,timeoutMs-(Date.now()-start));},close(){clearTimeout(timer);}};
}
function runtimeReferences(input={}){
 const value=copyBackupPlanData(input,16384);if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>32)fail('runtime key inventory');
 for(const [name,ref] of Object.entries(value))if(!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)||typeof ref!=='string'||!/^[-A-Za-z0-9_./:]{1,256}$/.test(ref))fail('runtime key references');return value;
}
function inventoryOf(input){
 const value=copyBackupPlanData(input,2*1024*1024),seen=new Set();if(!Array.isArray(value)||!value.length||value.length>8192)fail('database inventory');
 for(const item of value){
  closedBackupData(item,item.kind===undefined?['tableName','count','digest']:['tableName','kind','count','digest']);
  if(typeof item.tableName!=='string'||!item.tableName||Buffer.byteLength(item.tableName)>63||item.kind!==undefined&&item.kind!=='sequence'||!Number.isSafeInteger(item.count)||item.count<0||!/^sha256:[a-f0-9]{64}$/.test(item.digest))fail('database inventory entry');
  const key=stableBackupJson([item.tableName,item.kind??'table']);if(seen.has(key))fail('duplicate database inventory');seen.add(key);
 }
 return value.sort((a,b)=>compareBackupStrings(a.tableName,b.tableName)||compareBackupStrings(a.kind??'table',b.kind??'table'));
}
function planOf(input){
 const value=closedBackupData(copyBackupPlanData(input),['profile','scope','sharedInventoryDigest','resources','archiveComplete','productionActivated','physicalDeletionAuthorized','planDigest']);
 parseBackupScope(value.scope);if(value.profile!=='rag-backup-resource-plan/v2'||value.archiveComplete!==false||value.productionActivated!==false||value.physicalDeletionAuthorized!==false||value.sharedInventoryDigest!==null&&!/^sha256:[a-f0-9]{64}$/.test(value.sharedInventoryDigest)||!Array.isArray(value.resources)||value.resources.length>4608)fail('physical resource plan');
 const {planDigest,...body}=value;if(backupSha(stableBackupJson(body))!==planDigest)fail('physical resource plan digest');
 const ids=new Set(),native=new Set();let rows=0;
 for(const item of value.resources){const resource=parseBackupResourceHeader(item),key=stableBackupJson([resource.provider,resource.backendId,resource.resourceId]);
  if(stableBackupJson({tenantId:resource.tenantId,corpusId:resource.corpusId})!==stableBackupJson(value.scope)||ids.has(resource.artifactId)||native.has(key))fail('physical resource coverage');ids.add(resource.artifactId);native.add(key);rows+=resource.rowCount;
 }
 if(rows>7000000)fail('total provider row capacity');return value;
}
async function contextOf(input){
 const value=closedBackupData(copyBackupPlanData(input,8192),['profile','scope','actor']),h=await helpers();
 if(value.profile!=='corpus-backup-context/v1')fail('source context');const scope=parseBackupScope(value.scope),actor=h.parseCorpusRootActor(value.actor,true);
 if(actor.role!=='owner'||actor.apiCredentialId!==null)fail('current OIDC owner context');return {profile:value.profile,scope,actor};
}
async function owner(database,context){
 await database.client.query('/* rag_v2_current_owner */ select public.rag_assert_corpus_root_actor($1::jsonb,$2,$3,true,\'{}\'::text[])',[JSON.stringify(context.actor),context.scope.tenantId,context.scope.corpusId]);
}
async function openPin(options){
 let client;
 try{
  const source=new URL(options.databaseUrl),pin=new URL(options.pinDatabaseUrl);
  if(!['postgres:','postgresql:'].includes(pin.protocol)||pin.hostname!==source.hostname||(pin.port||'5432')!==(source.port||'5432')||pin.pathname!==source.pathname||pin.search||pin.hash||!pin.username||pin.username===source.username||!['127.0.0.1','localhost','[::1]'].includes(pin.hostname))fail('independent pin database authority');
  const {default:pg}=await import('pg');client=new pg.Client({connectionString:pin.href,ssl:false,application_name:'rag-corpus-backup-pin',connectionTimeoutMillis:10000,statement_timeout:30000,query_timeout:30000});await client.connect();
  const h=await helpers();return {store:new h.PostgresCorpusBackupStore(client),close:()=>client.end()};
 }catch{if(client)await client.end().catch(()=>{});fail('independent pin database authority');}
}
async function defaults(){const {openBackupDatabase}=await import('./rag-backup-postgres.mjs');return {
 openDatabase:openBackupDatabase,loadContext:options=>readPrivateBackupJson(options.contextFile,8192),assertOwner:owner,openPin,
 async hasSharedRoots(database,scope){const r=await database.client.query("select exists(select 1 from public.corpus_publication_roots c join public.publication_resource_roots r on r.id=c.root_id where(c.tenant_id,c.corpus_id)=($1,$2) and r.state in('active','retained')) as present",[scope.tenantId,scope.corpusId]);if(typeof r.rows[0]?.present!=='boolean')fail('shared root inventory');return r.rows[0].present;},
 buildPlan:buildBackupResourcePlan,verifyPlan:verifyBackupResourcePlan,readExpectedRows:readBackupExpectedRows,
 createSourceClients:options=>createBackupV2ClientFactory({credentialsFile:options.sourceCredentialsFile,resources:options.resources,env:options.env,timeoutMs:30000}),
 createTargetClients:options=>createRestoreV2ClientFactory({credentialsFile:options.targetCredentialsFile,namespace:options.namespace,env:options.env,timeoutMs:30000}),
 createReader:createBackupV2Reader,createRestorer:createBackupV2Restorer,
 };}
async function closeAll(...items){
 let failure=false;for(const item of items){if(!item)continue;try{await item.close();}catch{failure=true;}}
 if(failure)fail('resource drainage and close');
}
const jsonSource=value=>Readable.from([Buffer.from(stableBackupJson(value))]);
function line(value){const bytes=Buffer.from(stableBackupJson(copyBackupPlanData(value,MAX_RECORD))+'\n');if(bytes.length>MAX_RECORD)fail('record capacity');return bytes;}
async function* lines(source){
 let pending=Buffer.alloc(0);
 for await(const chunk of source){
  let offset=0;for(;;){const end=chunk.indexOf(10,offset);if(end===-1){if(pending.length+chunk.length-offset>MAX_RECORD)fail('record capacity');pending=Buffer.concat([pending,chunk.subarray(offset)]);break;}
   if(pending.length+end-offset+1>MAX_RECORD)fail('record capacity');const bytes=Buffer.concat([pending,chunk.subarray(offset,end)]),text=bytes.toString('utf8');pending=Buffer.alloc(0);
   if(!bytes.length||!Buffer.from(text).equals(bytes))fail('record encoding');let value;try{value=JSON.parse(text);}catch{fail('record encoding');}
   if(stableBackupJson(copyBackupPlanData(value,MAX_RECORD))!==text)fail('record canonical encoding');yield value;offset=end+1;if(offset===chunk.length)break;
  }
 }
 if(pending.length)fail('truncated record');
}
async function resourceDescriptor(handle,resource){
 const iterator=lines(readArtifactV2(handle,resource.artifactId));try{const first=await iterator.next();if(first.done)fail('missing resource descriptor');
  const value=closedBackupData(first.value,['profile','descriptor']);if(value.profile!=='rag-backup-resource-stream/v2')fail('resource stream profile');
  return await assertBackupV2Descriptor(value.descriptor,resource);
 }finally{await iterator.return();}
}
async function* resourceRecords(handle,resource,descriptor){
 let first=true,count=0;for await(const value of lines(readArtifactV2(handle,resource.artifactId))){
  if(first){first=false;if(value.profile!=='rag-backup-resource-stream/v2'||stableBackupJson(value.descriptor)!==stableBackupJson(descriptor))fail('resource descriptor changed');continue;}
  if(++count>resource.rowCount)fail('resource row capacity');yield value;
 }
 if(first||count!==resource.rowCount)fail('resource row coverage');
}
function metadataOf(manifest){
 const value=closedBackupData(copyBackupPlanData(manifest.metadata),metadataFields),plan=planOf(value.plan),scope=parseBackupScope(value.scope);
 if(!plan.resources.length)fail('nonempty physical source profile');
 if(value.profile!==PROFILE||value.quarantined!==true||value.productionActivated!==false||value.physicalDeletionAuthorized!==false||stableBackupJson(scope)!==stableBackupJson(plan.scope))fail('archive metadata');
 inventoryOf(value.inventory);runtimeReferences(value.runtimeKeyReferences);
 assertNativeInventoryReceipt(value.nativeInventory,plan.resources);
 if(!Array.isArray(value.requiredKeys)||value.requiredKeys.length>32||new Set(value.requiredKeys).size!==value.requiredKeys.length||value.requiredKeys.some(name=>typeof name!=='string'||!Object.hasOwn(value.runtimeKeyReferences,name)))fail('required runtime key inventory');
 const source=closedBackupData(value.source,['systemIdentifier','database','user','serverVersion','containerId']);
 if(!/^[1-9][0-9]{0,19}$/.test(source.systemIdentifier)||typeof source.database!=='string'||!source.database||typeof source.user!=='string'||!source.user||!/^17[0-9]{4}$/.test(String(source.serverVersion))||!/^([a-f0-9]{64})$/.test(source.containerId))fail('source database identity');
 if((value.sharedInventory?.inventoryDigest??null)!==plan.sharedInventoryDigest)fail('shared protection inventory');
 const artifacts=new Map(manifest.artifacts.map(a=>[a.artifactId,a]));
 if(artifacts.size!==plan.resources.length+2||artifacts.get('database')?.kind!=='database'||artifacts.get('operator-journal')?.kind!=='operator-journal')fail('complete artifact coverage');
 if(stableBackupJson(artifacts.get('database').identity)!==stableBackupJson({source})||stableBackupJson(artifacts.get('operator-journal').identity)!==stableBackupJson({profile:'rag-backup-protection/v2'}))fail('artifact authority');
 for(const resource of plan.resources){const artifact=artifacts.get(resource.artifactId);if(artifact?.kind!=='resource'||stableBackupJson(artifact.identity)!==stableBackupJson({resource}))fail('physical artifact coverage');}
 return value;
}

/** One source profile covers every retained native resource in the full dump.
 * All pin identities are encrypted durably before their first mutation. */
export async function createCorpusBackup(options,overrides){
 const clock=deadline(options);let stage='source admission',diagnostic=null,database,pinConnection,writer,documentPin,reader,clients,failure;
 try{
  const ports={...await defaults(),...overrides},context=await contextOf(await ports.loadContext(options));clock.check();
  writer=await createArchiveV2({directory:options.directory,key:options.key,keyRef:options.keyRef,limits:options.archiveLimits});
  database=await ports.openDatabase({...options,timeoutMs:clock.remaining()});await ports.assertOwner(database,context);clock.check();
  const snapshot=await database.beginSnapshot(),inventory=inventoryOf(await database.inventory()),runtimeKeyReferences=runtimeReferences(options.runtimeKeyReferences),requiredKeys=await database.keyRequirements();
  if(!Array.isArray(requiredKeys)||requiredKeys.length>32||requiredKeys.some(name=>!Object.hasOwn(runtimeKeyReferences,name)))fail('required runtime key references');
  const shared=await ports.hasSharedRoots(database,context.scope),h=await helpers(),documentPinId=randomUUID(),identity=shared?h.createCorpusBackupPinIdentity(context.scope):null;
  if(shared)pinConnection=await ports.openPin(options);clock.check();
  await writer.writeArtifact({artifactId:'operator-journal',kind:'operator-journal',identity:{profile:'rag-backup-protection/v2'},source:jsonSource({profile:'rag-backup-protection/v2',backupId:writer.header.backupId,documentPinId,sharedIdentity:identity})});
  const source=copyBackupPlanData(database.identity,4096);
  async function capture(sharedInventory){
   let captured,success=false;
   try{
    stage='fixed snapshot physical closure';clock.check();const plan=planOf(await ports.buildPlan({pgClient:database.client,scope:context.scope,sharedInventory}));
    // A plan alone cannot prove an unused backend's complete native namespace.
    if(!plan.resources.length)fail('nonempty physical source profile');
    documentPin=await database.acquireBackupReferences(getDocumentBackupReferences(plan),documentPinId);clock.check();
    stage='encrypted PostgreSQL stream';const stream=new PassThrough({highWaterMark:256*1024});stream.on('error',()=>{});
    const encryption=writer.writeArtifact({artifactId:'database',kind:'database',identity:{source},source:stream});void encryption.catch(error=>stream.destroy(error));
    const dump=Promise.resolve().then(()=>database.dump(snapshot,stream)).catch(error=>{stream.destroy(error);throw error;});void dump.catch(()=>{});
    const abort=()=>stream.destroy(new Error('RAG v2 PostgreSQL transfer cancelled.'));
    clock.signal.addEventListener('abort',abort,{once:true});if(clock.signal.aborted)abort();
    let outcomes;try{outcomes=await Promise.allSettled([dump,encryption]);}finally{clock.signal.removeEventListener('abort',abort);}
    if(outcomes.some(o=>o.status==='rejected'))fail('PostgreSQL stream');clock.check();
    let nativeInventory=createNativeInventoryReceipt([]);
    if(plan.resources.length){
     stage='source read-only credentials';clients=await ports.createSourceClients({...options,resources:plan.resources});
     reader=ports.createReader({clientForResource:(...args)=>clients.clientForResource(...args),readExpectedRows:({resource})=>ports.readExpectedRows({pgClient:database.client,resource}),signal:clock.signal,timeoutMs:clock.remaining()});
     stage='source native inventory admission';await reader.admit(plan.resources);
     for(const resource of plan.resources){
      stage='actual physical resource stream '+resource.artifactId;clock.check();const descriptor=await reader.describe(resource);
      await writer.writeArtifact({artifactId:resource.artifactId,kind:'resource',identity:{resource},source:(async function*(){
       yield line({profile:'rag-backup-resource-stream/v2',descriptor});let count=0;
       try{for await(const record of reader.read(resource)){if(++count>resource.rowCount)fail('source row capacity');yield line(record);}}
       catch(error){diagnostic=getBackupV2FailureStage(error);throw error;}
       if(count!==resource.rowCount)fail('source row coverage');
      })()});
     }
     nativeInventory=assertNativeInventoryReceipt(await clients.assertCurrent(),plan.resources);
    }
    stage='final source closure';await ports.verifyPlan({pgClient:database.client,scope:context.scope,sharedInventory,expectedPlan:plan});clock.check();
    captured={profile:PROFILE,source,scope:context.scope,inventory,sharedInventory,plan,runtimeKeyReferences,requiredKeys,nativeInventory,
     protection:{document:{mode:documentPin.mode,pinId:documentPin.mode==='managed-registry'?documentPinId:null},corpus:{mode:shared?'managed-corpus':'no-shared-roots',pinId:identity?.pinId??null,inventoryDigest:sharedInventory?.inventoryDigest??null}},
     quarantined:true,productionActivated:false,physicalDeletionAuthorized:false};
    // Freeze and fsync the authenticated manifest while every pin is held.
    // The success marker is published only after all protection settles.
    stage='durable prepared manifest';metadataOf(await writer.prepare(captured));
    stage='source drainage';await closeAll(reader,clients);reader=clients=undefined;
    await database.releaseSnapshot();await ports.assertOwner(database,context);await database.close();database=undefined;clock.check();
    stage='document pin finalization';await documentPin.finish('settled');documentPin=undefined;success=true;return captured;
   }catch(error){diagnostic??=getBackupV2FailureStage(error);throw error;}finally{
    if(!success){await closeAll(reader,clients,database).catch(()=>{});reader=clients=database=undefined;if(documentPin){await documentPin.finish('unknown').catch(()=>{});documentPin=undefined;}}
   }
  }
  const metadata=shared?await h.withCorpusBackupPin({store:pinConnection.store,identity,actor:context.actor,signal:clock.signal},boundary=>capture(boundary.inventory)):await capture(null);
  stage='pin connection close';await closeAll(pinConnection);pinConnection=undefined;clock.check();
  stage='archive completion';const manifest=await writer.complete(metadata);
  return {backupId:manifest.backupId,createdAt:manifest.createdAt,quarantined:true,productionActivated:false,physicalDeletionAuthorized:false,nativeCoverageVerified:true,nativeBackends:metadata.nativeInventory.backends.length,tables:inventory.length,resources:metadata.plan.resources.length,plainBytes:manifest.artifacts.reduce((n,a)=>n+a.plainBytes,0)};
 }catch(error){diagnostic??=getBackupV2FailureStage(error);failure=new Error('RAG v2 backup failed during '+stage+(diagnostic?' ['+diagnostic+']':'')+'.');throw failure;}
 finally{clock.close();try{await closeAll(reader,clients,database,pinConnection);}catch{if(!failure)fail('backup final close');}}
}

/** Fully authenticate a fresh private ciphertext copy before opening the target.
 * Restored source authority stays historical; native mappings are journal-only. */
export async function restoreCorpusBackup(options,overrides){
 const clock=deadline(options),started=performance.now();let stage='archive admission',database,clients,restorer,journal,failure;
 const root=path.resolve(options.recoveryDirectory??path.join(tmpdir(),'rag-recovery-v2-'+randomBytes(16).toString('hex')));
 try{
  if(!/^t08restore_[a-f0-9]{16}$/.test(options.namespace??''))fail('explicit quarantine namespace');
  await createPrivateDirectory(root);const handle=await admitArchiveV2({directory:options.directory,privateDirectory:path.join(root,'authenticated-input'),key:options.key,keyRef:options.keyRef,limits:options.archiveLimits});
  const manifest=inspectArchiveV2(handle),metadata=metadataOf(manifest),references=runtimeReferences(options.runtimeKeyReferences);
  if(metadata.requiredKeys.some(name=>references[name]!==metadata.runtimeKeyReferences[name]))fail('restore runtime key references');clock.check();
  const archiveDigest=backupSha(stableBackupJson(manifest)),restoreId='t08restore_'+randomBytes(16).toString('hex'),journalDirectory=path.join(root,'events');
  journal=await createRecoveryJournalV2({directory:journalDirectory,key:options.key,keyRef:options.keyRef,restoreId,archiveDigest,namespace:options.namespace});
  const ports={...await defaults(),...overrides};stage='fresh target admission';database=await ports.openDatabase({...options,timeoutMs:clock.remaining()});
  if(!/^rag_restore_test_[a-f0-9]{16}$/.test(database.identity.database)||database.identity.database===metadata.source.database&&database.identity.systemIdentifier===metadata.source.systemIdentifier)fail('different isolated target');
  await journal.append({kind:'database-planned',target:database.identity,backupId:manifest.backupId,productionActivated:false});clock.check();
  stage='PostgreSQL restore';const input=Readable.from(readArtifactV2(handle,'database')),abort=()=>input.destroy(new Error('RAG v2 PostgreSQL transfer cancelled.'));
  clock.signal.addEventListener('abort',abort,{once:true});if(clock.signal.aborted)abort();
  try{await database.restore(input);}finally{clock.signal.removeEventListener('abort',abort);}
  await journal.append({kind:'database-created',target:database.identity,productionActivated:false});clock.check();
  stage='fixed restored PostgreSQL inventory';await database.beginSnapshot();
  if(stableBackupJson(inventoryOf(await database.inventory()))!==stableBackupJson(inventoryOf(metadata.inventory)))fail('exact restored PostgreSQL inventory');
  stage='restored physical closure';await ports.verifyPlan({pgClient:database.client,scope:metadata.scope,sharedInventory:metadata.sharedInventory,expectedPlan:metadata.plan});clock.check();
  // Validate every archived schema before the first native create.
  for(const resource of metadata.plan.resources)await resourceDescriptor(handle,resource);
  const resources=[];
  if(metadata.plan.resources.length){
   clients=await ports.createTargetClients(options);restorer=ports.createRestorer({clientForProvider:(...args)=>clients.clientForProvider(...args),signal:clock.signal,timeoutMs:clock.remaining()});
   for(const resource of metadata.plan.resources){
    stage='quarantine physical restore';clock.check();const descriptor=await resourceDescriptor(handle,resource);
    const result=await restorer.restore({resource,descriptor,records:()=>resourceRecords(handle,resource,descriptor),restoreId,namespace:options.namespace,archiveDigest,
     onPlanned:value=>journal.append({kind:'provider-planned',value}),onCreated:value=>journal.append({kind:'provider-observed',value})});
    resources.push(copyBackupPlanData(result,16384));
   }
  }
  stage='restore drainage';await closeAll(restorer,clients,database);restorer=clients=database=undefined;clock.check();
  const result={backupId:manifest.backupId,restoreId,archiveDigest,namespace:options.namespace,journalDirectory,quarantined:true,productionActivated:false,physicalDeletionAuthorized:false,tables:metadata.inventory.length,resources,elapsedMs:performance.now()-started};
  stage='restore completion';await journal.complete({...result,resources:resources.length,resourceMappingsDigest:backupSha(stableBackupJson(resources))});return result;
 }catch(error){const diagnostic=getBackupV2FailureStage(error);failure=new Error('RAG v2 restore failed during '+stage+(diagnostic?' ['+diagnostic+']':'')+'.');failure.journalDirectory=journal?path.join(root,'events'):root;throw failure;}
 finally{
  clock.close();let closeFailed=false;try{await closeAll(restorer,clients,database);}catch{closeFailed=true;}
  if(failure&&journal)await journal.fail({stage,productionActivated:false,physicalDeletionAuthorized:false,closeFailed}).catch(()=>{});
  if(closeFailed&&!failure)fail('restore final close');
 }
}
