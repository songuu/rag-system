import path from 'node:path';
import {types} from 'node:util';
import {parseStateArguments,stateMain as legacyStateMain} from './rag-backup-state.mjs';

const MAX_JOB_MS=4*60*60*1000;
const MESSAGE='RAG backup/recovery request could not be completed.';
export class BackupRouterError extends Error{
 constructor(){super(MESSAGE);this.name='BackupRouterError';this.code='RAG_BACKUP_REQUEST_REJECTED';}
}
const fail=()=>{throw new BackupRouterError();};
function selectFormat(argv){
 if(!Array.isArray(argv)||argv.length>32||argv.some(value=>typeof value!=='string'||value.length>32768||/[\x00-\x1f\x7f]/.test(value)))fail();
 let format='document-v1',explicit=false;const args=[];
 for(let i=0;i<argv.length;i++){
  if(argv[i]!=='--format'){args.push(argv[i]);continue;}
  if(explicit||!['document-v1','corpus-v2'].includes(argv[i+1]))fail();
  explicit=true;format=argv[++i];
 }
 return {format,args};
}
function envValue(env,name,{optional=false,max=32768}={}){
 const descriptor=Object.getOwnPropertyDescriptor(env,name);
 if(!descriptor){if(optional)return undefined;fail();}
 if(!('value'in descriptor)||typeof descriptor.value!=='string'||descriptor.value.length<1||descriptor.value!==descriptor.value.trim()
  ||Buffer.byteLength(descriptor.value,'utf8')>max||/[\x00-\x1f\x7f]/.test(descriptor.value))fail();
 return descriptor.value;
}
function privatePath(env,name){const value=envValue(env,name);if(!path.isAbsolute(value))fail();return value;}
function runtimeReferences(raw){
 if(raw===undefined)return {};
 const value=JSON.parse(raw);if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>32)fail();
 const result={};for(const [name,reference]of Object.entries(value)){
  if(!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)||typeof reference!=='string'||!/^[-A-Za-z0-9_./:]{1,256}$/.test(reference))fail();
  Object.defineProperty(result,name,{value:reference,enumerable:true});
 }
 return result;
}

/** Selection is explicit; v1 retains its established parsing and execution port. */
export function parseRouterArguments(argv=[],env={},operation='backup'){
 try{
  if(!['backup','restore'].includes(operation))fail();
  const {format,args}=selectFormat(argv);
  if(format==='document-v1')return {format,...parseStateArguments(args,env,operation)};
  let execute=false;const values=new Map(),allowed=operation==='backup'?['--output']:['--backup','--namespace','--recovery-output'];
  for(let i=0;i<args.length;i++){
   const name=args[i];if(name==='--execute'&&!execute){execute=true;continue;}
   if(!allowed.includes(name)||values.has(name)||!args[i+1]||args[i+1].startsWith('--'))fail();values.set(name,args[++i]);
  }
  if(values.has('--namespace')&&!/^t08restore_[a-f0-9]{16}$/.test(values.get('--namespace')))fail();
  if(!execute)return {format,execute:false,operation,quarantined:true};
  if(!env||typeof env!=='object'||types.isProxy(env))fail();
  const directory=values.get(operation==='backup'?'--output':'--backup');if(!directory)fail();
  const rawKey=envValue(env,'RAG_BACKUP_KEY',{max:64}),keyRef=envValue(env,'RAG_BACKUP_KEY_REF',{max:256});
  if(!/^[A-Fa-f0-9]{64}$/.test(rawKey)||!/^[-A-Za-z0-9_./:]{1,256}$/.test(keyRef))fail();
  const databaseUrl=envValue(env,operation==='backup'?'RAG_BACKUP_DATABASE_URL':'RAG_RESTORE_DATABASE_URL'),containerId=envValue(env,operation==='backup'?'RAG_BACKUP_PG_CONTAINER':'RAG_RESTORE_PG_CONTAINER',{max:64});
  if(!/^[a-f0-9]{64}$/.test(containerId))fail();
  const rawTimeout=envValue(env,'RAG_BACKUP_TIMEOUT_MS',{optional:true,max:16});
  if(rawTimeout!==undefined&&(!/^[1-9][0-9]*$/.test(rawTimeout)||!Number.isSafeInteger(Number(rawTimeout))||Number(rawTimeout)>MAX_JOB_MS))fail();
  const common={format,execute:true,operation,directory:path.resolve(directory),key:Buffer.from(rawKey,'hex'),keyRef,databaseUrl,containerId,env,
   runtimeKeyReferences:runtimeReferences(envValue(env,'RAG_BACKUP_RUNTIME_KEY_REFS',{optional:true})),timeoutMs:rawTimeout===undefined?MAX_JOB_MS:Number(rawTimeout)};
  if(operation==='backup')return {...common,contextFile:privatePath(env,'RAG_BACKUP_CONTEXT_FILE'),sourceCredentialsFile:privatePath(env,'RAG_BACKUP_SOURCE_CREDENTIALS_FILE'),pinDatabaseUrl:envValue(env,'RAG_BACKUP_PIN_DATABASE_URL',{optional:true})};
  const namespace=values.get('--namespace');if(!/^t08restore_[a-f0-9]{16}$/.test(namespace??''))fail();
  return {...common,namespace,recoveryDirectory:values.has('--recovery-output')?path.resolve(values.get('--recovery-output')):undefined,targetCredentialsFile:privatePath(env,'RAG_RESTORE_TARGET_CREDENTIALS_FILE')};
 }catch{throw new BackupRouterError();}
}

export async function routerMain(operation,argv=process.argv.slice(2),env=process.env,dependencies={}){
 const output=dependencies.output??(value=>process.stdout.write(value)),error=dependencies.error??(value=>process.stderr.write(value));
 const setExitCode=dependencies.setExitCode??(value=>{process.exitCode=value;});let format=null;
 try{
  const selection=selectFormat(argv);format=selection.format;const options=parseRouterArguments(argv,env,operation);
  if(!options.execute){output(JSON.stringify({operation,format,dryRun:true,quarantined:true,requirements:format==='corpus-v2'
   ?['explicit --execute and archive directory','private context and dedicated provider credential files','exact PostgreSQL17 container identity and external key references','fresh isolated restore database and t08restore namespace']
   :['explicit --execute and backup directory','local PostgreSQL17 exact container identity','external AES-256 key and reference','fresh isolated restore DB and index namespace'],productionActivated:false})+'\n');return;}
  if(format==='document-v1'){await (dependencies.stateMain??legacyStateMain)(operation,selection.args,env);return;}
  const state=await (dependencies.loadCorpusState??(()=>import('./rag-corpus-backup-state.mjs')))();
  const action=operation==='backup'?state.createCorpusBackup:state.restoreCorpusBackup;if(typeof action!=='function')fail();
  const result=await action(options);
  output(JSON.stringify({operation,format,backupId:result.backupId??null,quarantined:true,productionActivated:false,journalDirectory:result.journalDirectory??null,elapsedMs:result.elapsedMs??null})+'\n');
 }catch{
  error(JSON.stringify({operation:['backup','restore'].includes(operation)?operation:'unknown',format,error:MESSAGE,productionActivated:false})+'\n');setExitCode(1);
 }
}
