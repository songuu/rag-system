import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdir,writeFile,readFile,lstat,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
import {createPrivateDirectory} from './rag-backup-state.mjs';
import {createBackupV2ClientFactory,createRestoreV2ClientFactory} from './rag-backup-clients-v2.mjs';
const id='11111111-1111-4111-8111-111111111111',name='rag_corpus_11111111111141118111111111111111';
const profile={provider:'milvus',backendId:id,backendIdentity:'milvus-fixture',username:'backup_reader',role:'backup_role',resources:[name],
 passwordRef:'env:RAG_CORPUS_BACKUP_PASSWORD',endpoint:{address:'127.0.0.1:19530',tls:false,caRef:null}};
const resource={resourceKey:'sha256:'+'a'.repeat(64),provider:'milvus',backendId:id,backendIdentity:'milvus-fixture',resourceName:name,resourceId:'123'};
async function writePrivateJson(file,value){
 await writeFile(file,JSON.stringify(value),{mode:0o600});
}
async function local(work){
 const suffix=randomBytes(8).toString('hex'),directory=path.resolve('.codex-tmp/t08-b5b-clients-'+suffix),marker='t08-b5b-clients:'+suffix;
 await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);await writeFile(path.join(directory,'.owner'),marker);
 try{await work(directory);}finally{
  assert.equal(path.dirname(await realpath(directory)),await realpath('.codex-tmp'));assert.equal((await lstat(directory)).isSymbolicLink(),false);
  assert.match(path.basename(directory),/^t08-b5b-clients-[a-f0-9]{16}$/);assert.equal(await readFile(path.join(directory,'.owner'),'utf8'),marker);
  await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});
 }
}
function factories(events){return {milvus(config){
 let closed=false;return {async describeUser(){return {status:{error_code:'Success'},results:[{user:{name:profile.username},roles:[{name:profile.role},{name:'public'}]}]};},
  async listGrants({roleName}){return {status:{error_code:'Success'},entities:(roleName==='public'?[['Collection','*','*','IndexDetail'],['Global','*','*','DescribeCollection'],['Global','*','*','ListAliases']]:[['Collection','*','default','IndexDetail'],...['GetLoadState','Query','Search'].map(p=>['Collection',name,'default',p])]).map(([object,object_name,db_name,privilege])=>({role:{name:roleName},object:{name:object},object_name,db_name,grantor:{privilege:{name:privilege}}}))};},
  async showCollections(args){assert.equal(args.type,0);assert.equal(args.db_name,'default');events.push('inventory');return {status:{error_code:'Success'},collection_names:[name],collection_ids:[resource.resourceId]};},
  async query(){events.push('query');if(config.password!=='private-fixture-password')throw Object.assign(new Error('PRIVATE_DENIAL'),{code:16});return {status:{error_code:'Success'},data:[{'count(*)':'1'}]};},
  async closeConnection(){assert.equal(closed,false);closed=true;events.push('close');},};},elasticsearch(){throw new Error('Unexpected ES fixture');}};}
test('source factory verifies exact effective grants, negative auth, wire tracking and idempotent close',async()=>local(async directory=>{
 const file=path.join(directory,'readers.json');await writePrivateJson(file,{profile:'corpus-backup-credentials/v1',profiles:[profile]});
 const events=[],factory=await createBackupV2ClientFactory({credentialsFile:file,resources:[resource],env:{RAG_CORPUS_BACKUP_PASSWORD:'private-fixture-password'}},factories(events));
 let active=0,calls=0;const wire={remaining:()=>30000,async rpc(work){calls++;active++;try{return await work();}finally{active--;}}};
 const client=await factory.clientForResource(resource,wire);assert.equal(events.filter(x=>x==='query').length,2);assert.ok(calls>=6);assert.equal(active,0);
 assert.equal(await factory.clientForResource(resource,wire),client);
 await factory.assertCurrent();await client.closeConnection();await factory.close();assert.equal(events.filter(x=>x==='close').length,3);
}));
test('unused or missing source grants fail before any client or provider request',async()=>local(async directory=>{
 const file=path.join(directory,'readers.json');let called=false;
 await writePrivateJson(file,{profile:'corpus-backup-credentials/v1',profiles:[{...profile,resources:[name,'extra_collection']}]});
 await assert.rejects(createBackupV2ClientFactory({credentialsFile:file,resources:[resource],env:{}},{milvus(){called=true;}}));assert.equal(called,false);
}));
test('missing secrets and foreign resource identities never escape through safe errors',async()=>local(async directory=>{
 const file=path.join(directory,'readers.json');await writePrivateJson(file,{profile:'corpus-backup-credentials/v1',profiles:[profile]});
 const factory=await createBackupV2ClientFactory({credentialsFile:file,resources:[resource],env:{}},factories([]));
 await assert.rejects(factory.clientForResource(resource,{rpc:async work=>work()}),error=>!JSON.stringify(error).includes('PRIVATE'));
 await assert.rejects(factory.clientForResource({...resource,resourceId:'other'},{rpc:async work=>work()}));await factory.close();
}));
test('an unregistered native resource stops source admission even with a matching managed grant set',async()=>local(async directory=>{
 const file=path.join(directory,'readers.json');await writePrivateJson(file,{profile:'corpus-backup-credentials/v1',profiles:[profile]});
 const events=[],constructors=factories(events),original=constructors.milvus;
 constructors.milvus=config=>{const client=original(config);client.showCollections=async()=>({status:{error_code:'Success'},collection_names:[name,'unregistered_collection'],collection_ids:[resource.resourceId,'456']});return client;};
 const factory=await createBackupV2ClientFactory({credentialsFile:file,resources:[resource],env:{RAG_CORPUS_BACKUP_PASSWORD:'private-fixture-password'}},constructors);
 await assert.rejects(factory.clientForResource(resource,{rpc:async work=>work(),remaining:()=>30000}));await factory.close();
 assert.equal(events.filter(e=>e==='query').length,2);assert.equal(events.filter(e=>e==='close').length,3);
}));
const namespace='t08restore_1234567890abcdef';
const targetProfiles=[{provider:'milvus',backendIdentity:'local-target-milvus',username:'root',passwordRef:'env:RAG_CORPUS_RESTORE_M_PASSWORD',endpoint:{address:'127.0.0.1:19530',tls:false,caRef:null}},
 {provider:'elasticsearch',backendIdentity:'elasticsearch-cluster:target',username:'elastic',passwordRef:'env:RAG_CORPUS_RESTORE_E_PASSWORD',endpoint:{node:'https://127.0.0.1:9200',caRef:'env:RAG_CORPUS_RESTORE_CA'}}];
const targetEnv={RAG_CORPUS_RESTORE_M_PASSWORD:'private-target-m',RAG_CORPUS_RESTORE_E_PASSWORD:'private-target-e',RAG_CORPUS_RESTORE_CA:'private-ca'};
test('target admits all explicit secrets before constructing the first quarantine writer',async()=>local(async directory=>{
 const file=path.join(directory,'targets.json');await writePrivateJson(file,{profile:'corpus-restore-credentials/v1',namespace,profiles:targetProfiles});
 let constructors=0;await assert.rejects(createRestoreV2ClientFactory({credentialsFile:file,namespace,env:{RAG_CORPUS_RESTORE_M_PASSWORD:'private-target-m'}},{milvus(){constructors++;}}));
 assert.equal(constructors,0);
 const getterEnv={...targetEnv};Object.defineProperty(getterEnv,'RAG_CORPUS_RESTORE_E_PASSWORD',{enumerable:true,get(){throw new Error('PRIVATE_GETTER');}});
 await assert.rejects(createRestoreV2ClientFactory({credentialsFile:file,namespace,env:getterEnv}));
}));
test('target credentials use a separate secret domain and exact fresh namespace',async()=>local(async directory=>{
 const file=path.join(directory,'targets.json');
 for(const profiles of [[{...targetProfiles[0],passwordRef:'env:RAG_CORPUS_BACKUP_PASSWORD'},targetProfiles[1]],[{...targetProfiles[0],endpoint:{address:'remote.example:19530',tls:false,caRef:null}},targetProfiles[1]]]){
  await writePrivateJson(file,{profile:'corpus-restore-credentials/v1',namespace,profiles});
  await assert.rejects(createRestoreV2ClientFactory({credentialsFile:file,namespace,env:targetEnv}));
 }
 await writePrivateJson(file,{profile:'corpus-restore-credentials/v1',namespace,profiles:targetProfiles});
 await assert.rejects(createRestoreV2ClientFactory({credentialsFile:file,namespace:'t08restore_0000000000000000',env:targetEnv}));
}));
test('target factory tracks identity probes, rejects a different ES authority and closes once',async()=>local(async directory=>{
 const file=path.join(directory,'targets.json');await writePrivateJson(file,{profile:'corpus-restore-credentials/v1',namespace,profiles:targetProfiles});
 const events=[];let authority='target';const factory=await createRestoreV2ClientFactory({credentialsFile:file,namespace,env:targetEnv},{
  milvus(config){assert.equal(config.username,'root');assert.equal(config.maxRetries,0);return {async describeUser(){events.push('m-identity');return {status:{error_code:'Success'},results:[{user:{name:'root'}}]};},async closeConnection(){events.push('m-close');}};},
  elasticsearch(config){assert.equal(config.auth.username,'elastic');assert.equal(config.tls.ca,'private-ca');return {security:{async authenticate(){events.push('e-identity');return {username:'elastic',authentication_type:'realm'};}},async info(){return {cluster_uuid:authority};},async close(){events.push('e-close');}};},
 });
 let calls=0;const wire={async rpc(work){calls++;return work();}};
 const m=await factory.clientForProvider('milvus',wire);assert.equal(await factory.clientForProvider('milvus',wire),m);await m.closeConnection();
 authority='other';await assert.rejects(factory.clientForProvider('elasticsearch',wire),error=>!JSON.stringify(error).includes('private-'));
 await factory.close();await factory.close();assert.equal(events.filter(e=>e==='m-close').length,1);assert.equal(events.filter(e=>e==='e-close').length,1);assert.equal(calls,3);
}));
