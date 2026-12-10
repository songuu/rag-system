import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {parseStateArguments} from './rag-backup-state.mjs';
import {parseRouterArguments,routerMain} from './rag-backup-router.mjs';

const directory=path.resolve('.codex-tmp/router-output'),contextFile=path.resolve('.codex-tmp/context.json'),credentialsFile=path.resolve('.codex-tmp/credentials.json');
const namespace='t08restore_'+'a'.repeat(16);
function environment(){return {RAG_BACKUP_KEY:'ab'.repeat(32),RAG_BACKUP_KEY_REF:'fixture-key',RAG_BACKUP_DATABASE_URL:'postgres://backup:PRIVATE_PASSWORD@127.0.0.1:5432/rag',
 RAG_RESTORE_DATABASE_URL:'postgres://restore:PRIVATE_PASSWORD@127.0.0.1:5432/rag_restore_test_'+'a'.repeat(16),RAG_BACKUP_PG_CONTAINER:'b'.repeat(64),RAG_RESTORE_PG_CONTAINER:'c'.repeat(64),
 RAG_BACKUP_CONTEXT_FILE:contextFile,RAG_BACKUP_SOURCE_CREDENTIALS_FILE:credentialsFile,RAG_RESTORE_TARGET_CREDENTIALS_FILE:credentialsFile,
 RAG_BACKUP_RUNTIME_KEY_REFS:JSON.stringify({OIDC_CLIENT_SECRET:'env:fixture-secret'})};}
function capture(overrides={}){const out=[],errors=[],exitCodes=[];return {out,errors,exitCodes,dependencies:{output:value=>out.push(JSON.parse(value)),error:value=>errors.push(JSON.parse(value)),setExitCode:value=>exitCodes.push(value),...overrides}};}

test('default and explicit document-v1 reuse the original parser without changing public legacy arguments',()=>{
 const env=environment(),args=['--execute','--output',directory];
 assert.deepEqual(parseRouterArguments(args,env,'backup'),{format:'document-v1',...parseStateArguments(args,env,'backup')});
 assert.deepEqual(parseRouterArguments(['--format','document-v1',...args],env,'backup'),{format:'document-v1',...parseStateArguments(args,env,'backup')});
});

test('corpus-v2 dry run is explicit and does not access credentials or provider environment',async()=>{
 const env={};for(const name of ['RAG_BACKUP_KEY','RAG_BACKUP_CONTEXT_FILE','MILVUS_ADDRESS','ELASTICSEARCH_URL'])Object.defineProperty(env,name,{get(){throw new Error('PRIVATE_ENV');}});
 assert.deepEqual(parseRouterArguments(['--format','corpus-v2'],env,'backup'),{format:'corpus-v2',execute:false,operation:'backup',quarantined:true});
 const c=capture({loadCorpusState:async()=>{throw new Error('must not import');}});await routerMain('backup',['--format','corpus-v2'],env,c.dependencies);
 assert.equal(c.out[0].format,'corpus-v2');assert.equal(c.out[0].dryRun,true);assert.equal(c.errors.length,0);assert.equal(c.exitCodes.length,0);
});

test('format selection and v2 operation flags reject duplicate, unknown and legacy-maintenance arguments',()=>{
 for(const args of [['--format'],['--format','unknown'],['--format','corpus-v2','--format','corpus-v2'],['--format=corpus-v2'],
  ['--format','corpus-v2','--execute','--execute'],['--format','corpus-v2','--output','a','--output','b'],['--format','corpus-v2','--unknown'],
  ['--format','corpus-v2','--legacy-maintenance'],['--format','corpus-v2','--backup','a']])assert.throws(()=>parseRouterArguments(args,{},'backup'));
 assert.throws(()=>parseRouterArguments(['--format','corpus-v2','--output','a'],{},'restore'));
 assert.throws(()=>parseRouterArguments(['--format','corpus-v2','--namespace','t14a_'+'a'.repeat(16)],{},'restore'));
});

test('v2 execution selects only explicit private source and target settings with a bounded job deadline',()=>{
 const env=environment();env.RAG_BACKUP_PIN_DATABASE_URL='postgres://pin:PRIVATE_PIN@127.0.0.1:5432/rag';env.RAG_BACKUP_TIMEOUT_MS='14400000';
 Object.defineProperty(env,'T14A_MILVUS_ADDRESS',{get(){throw new Error('must not read application provider settings');}});
 const options=parseRouterArguments(['--format','corpus-v2','--execute','--output',directory],env,'backup');
 assert.equal(options.format,'corpus-v2');assert.equal(options.contextFile,contextFile);assert.equal(options.sourceCredentialsFile,credentialsFile);assert.equal(options.pinDatabaseUrl,env.RAG_BACKUP_PIN_DATABASE_URL);
 assert.equal(options.timeoutMs,14400000);assert.equal(options.env,env);assert.equal(Object.hasOwn(options,'milvus'),false);assert.equal(options.runtimeKeyReferences.OIDC_CLIENT_SECRET,'env:fixture-secret');
 const restore=parseRouterArguments(['--format','corpus-v2','--execute','--backup',directory,'--namespace',namespace,'--recovery-output',directory+'-recovery'],env,'restore');
 assert.equal(restore.namespace,namespace);assert.equal(restore.targetCredentialsFile,credentialsFile);assert.equal(restore.recoveryDirectory,directory+'-recovery');assert.equal(restore.databaseUrl,env.RAG_RESTORE_DATABASE_URL);
 assert.equal(Object.hasOwn(restore,'sourceCredentialsFile'),false);
});

test('v2 execution rejects missing credentials, relative private paths, invalid namespaces and deadline overflow',()=>{
 const backup=['--format','corpus-v2','--execute','--output',directory],restore=['--format','corpus-v2','--execute','--backup',directory,'--namespace',namespace];
 for(const name of ['RAG_BACKUP_KEY','RAG_BACKUP_KEY_REF','RAG_BACKUP_DATABASE_URL','RAG_BACKUP_PG_CONTAINER','RAG_BACKUP_CONTEXT_FILE','RAG_BACKUP_SOURCE_CREDENTIALS_FILE']){const env=environment();delete env[name];assert.throws(()=>parseRouterArguments(backup,env,'backup'));}
 for(const value of ['14400001','0','-1','1.2','NaN','00012']){const env=environment();env.RAG_BACKUP_TIMEOUT_MS=value;assert.throws(()=>parseRouterArguments(backup,env,'backup'));}
 for(const name of ['RAG_BACKUP_CONTEXT_FILE','RAG_BACKUP_SOURCE_CREDENTIALS_FILE']){const env=environment();env[name]='relative.json';assert.throws(()=>parseRouterArguments(backup,env,'backup'));}
 for(const invalid of ['t14a_'+'a'.repeat(16),'t08restore_'+'a'.repeat(15),'t08restore_'+'A'.repeat(16)])assert.throws(()=>parseRouterArguments([...restore.slice(0,-1),invalid],environment(),'restore'));
 const env=environment();delete env.RAG_RESTORE_TARGET_CREDENTIALS_FILE;assert.throws(()=>parseRouterArguments(restore,env,'restore'));
});

test('router delegates v1 execution and dynamically selects each v2 state action with safe CLI output',async()=>{
 let legacy;const c=capture({stateMain:async(...args)=>{legacy=args;},loadCorpusState:async()=>{throw new Error('unexpected v2 load');}});
 await routerMain('backup',['--format','document-v1','--execute','--output',directory],environment(),c.dependencies);assert.equal(legacy[0],'backup');assert.deepEqual(legacy[1],['--execute','--output',directory]);
 for(const operation of ['backup','restore']){let observed;const d=capture({loadCorpusState:async()=>({createCorpusBackup:async options=>{observed=['backup',options];return {backupId:'fixture-id'};},restoreCorpusBackup:async options=>{observed=['restore',options];return {backupId:'fixture-id'};}})});
  await routerMain(operation,['--format','corpus-v2','--execute',operation==='backup'?'--output':'--backup',directory,...(operation==='restore'?['--namespace',namespace]:[])],environment(),d.dependencies);
  assert.equal(observed[0],operation);assert.equal(observed[1].format,'corpus-v2');assert.equal(d.out[0].format,'corpus-v2');assert.equal(d.out[0].productionActivated,false);assert.equal(d.errors.length,0);
 }
 const failing=capture({loadCorpusState:async()=>{throw Object.assign(new Error('RAG PRIVATE_PASSWORD'),{journalDirectory:'PRIVATE_PATH'});}});
 await routerMain('backup',['--format','corpus-v2','--execute','--output',directory],environment(),failing.dependencies);
 assert.deepEqual(failing.exitCodes,[1]);assert.equal(JSON.stringify(failing.errors).includes('PRIVATE'),false);assert.equal(failing.out.length,0);
});

test('both real CLI entry points expose a format-specific secret-free dry run',()=>{
 for(const operation of ['backup','restore'])for(const format of ['document-v1','corpus-v2']){
  const child=spawnSync(process.execPath,['--import','tsx',`scripts/${operation}-rag-state.mjs`,'--format',format],{encoding:'utf8',windowsHide:true,timeout:30000,env:{...process.env,RAG_BACKUP_KEY:'',RAG_BACKUP_CONTEXT_FILE:''}});
  assert.equal(child.status,0,child.stderr);assert.equal(JSON.parse(child.stdout).format,format);assert.equal(JSON.parse(child.stdout).dryRun,true);
 }
});
