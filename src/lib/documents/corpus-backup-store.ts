import {randomUUID} from 'node:crypto';
import {types} from 'node:util';
import {queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {assertCorpusBackupPostgresCapability} from './corpus-backup-capability';
import {parseCorpusBackupPinReceipt,type CorpusBackupPinReceipt} from './corpus-backup-protocol';
import {copyCorpusRootData,corpusRootClosed,corpusRootUuid,freezeCorpusRootData,
 parseCorpusRootActor,parseCorpusRootScope,type CorpusRootActor} from './corpus-root-protocol';
import type {CorpusBuildScope} from './corpus-build-protocol';

/** Persist this identity in the operator's private journal before acquisition.
 * A lost ACK must use the original pin and secret, never allocate a replacement. */
export interface CorpusBackupPinIdentity extends CorpusBuildScope {pinId:string;secret:string}
type BackupErrorCode='CORPUS_BACKUP_INVALID'|'CORPUS_BACKUP_FORBIDDEN'|'CORPUS_BACKUP_NOT_FOUND'|
 'CORPUS_BACKUP_CONFLICT'|'CORPUS_BACKUP_CAPACITY_EXCEEDED'|'CORPUS_BACKUP_UNAVAILABLE'|'CORPUS_BACKUP_PIN_UNKNOWN';
const codes=new Set<BackupErrorCode>(['CORPUS_BACKUP_INVALID','CORPUS_BACKUP_FORBIDDEN','CORPUS_BACKUP_NOT_FOUND',
 'CORPUS_BACKUP_CONFLICT','CORPUS_BACKUP_CAPACITY_EXCEEDED','CORPUS_BACKUP_UNAVAILABLE','CORPUS_BACKUP_PIN_UNKNOWN']);
export class CorpusBackupPinError extends Error {
 readonly code:BackupErrorCode;readonly pinId?:string;
 constructor(code:BackupErrorCode,pinId?:string){
  super('Shared corpus backup protection failed: '+code+'.');this.name='CorpusBackupPinError';this.code=code;this.pinId=pinId;
 }
 toJSON(){return {name:this.name,code:this.code,message:this.message,...(this.pinId?{pinId:this.pinId}:{})};}
}
const clients=new WeakMap<PostgresCorpusBackupStore,PostgresQueryClient>();
function invalid():CorpusBackupPinError{return new CorpusBackupPinError('CORPUS_BACKUP_INVALID');}
function identityOf(input:CorpusBackupPinIdentity):CorpusBackupPinIdentity{
 try{
  const value=corpusRootClosed(copyCorpusRootData(input,2048),['pinId','secret','tenantId','corpusId']);
  const scope=parseCorpusRootScope({tenantId:value.tenantId,corpusId:value.corpusId});
  return freezeCorpusRootData({...scope,pinId:corpusRootUuid(value.pinId),secret:corpusRootUuid(value.secret)});
 }catch{throw invalid();}
}
function ownerOf(value:CorpusRootActor):CorpusRootActor{
 try{const actor=parseCorpusRootActor(value,true);if(actor.role!=='owner')throw invalid();return actor;}
 catch{throw invalid();}
}
function safeError(error:unknown,pinId:string,mutation=false):CorpusBackupPinError{
 let code:BackupErrorCode=mutation?'CORPUS_BACKUP_PIN_UNKNOWN':'CORPUS_BACKUP_UNAVAILABLE';
 if(error&&typeof error==='object'&&!types.isProxy(error)){
  const descriptor=Object.getOwnPropertyDescriptor(error,'code'),raw=descriptor&&'value'in descriptor?descriptor.value:undefined;
  if(typeof raw==='string'){
   if(codes.has(raw as BackupErrorCode))code=raw as BackupErrorCode;
   else if(raw==='42501')code='CORPUS_BACKUP_FORBIDDEN';
   else if(raw==='P0002')code='CORPUS_BACKUP_NOT_FOUND';
   else if(raw==='54000')code='CORPUS_BACKUP_CAPACITY_EXCEEDED';
   else if(raw==='22023')code='CORPUS_BACKUP_INVALID';
   else if(['P0001','P0038','23514','55000'].includes(raw))code='CORPUS_BACKUP_CONFLICT';
  }
 }
 // Provider errors, native abort reasons and DB causes may contain credentials.
 return new CorpusBackupPinError(code,pinId);
}
async function call(store:PostgresCorpusBackupStore,identity:CorpusBackupPinIdentity,
 expression:string,tail:unknown[],mutation:boolean):Promise<CorpusBackupPinReceipt>{
 const client=clients.get(store);if(!client)throw invalid();
 try{
  await assertCorpusBackupPostgresCapability(client);
  const result=await queryPostgres<{receipt:unknown}>(client,'select public.'+expression+' as receipt',
   [identity.pinId,identity.secret,identity.tenantId,identity.corpusId,...tail],'operate shared corpus backup protection');
  if(result.rows.length!==1)throw invalid();
  return parseCorpusBackupPinReceipt(result.rows[0].receipt,{pinId:identity.pinId,tenantId:identity.tenantId,corpusId:identity.corpusId});
 }catch(error){throw safeError(error,identity.pinId,mutation);}
}
async function acquire(store:PostgresCorpusBackupStore,identity:CorpusBackupPinIdentity,actor:CorpusRootActor):Promise<CorpusBackupPinReceipt>{
 const receipt=await call(store,identity,'rag_acquire_corpus_backup_pin($1::uuid,$2::uuid,$3,$4,$5::jsonb)',[JSON.stringify(actor)],true);
 if(receipt.state!=='active')throw new CorpusBackupPinError('CORPUS_BACKUP_CONFLICT',identity.pinId);return receipt;
}
async function read(store:PostgresCorpusBackupStore,identity:CorpusBackupPinIdentity,current:boolean):Promise<CorpusBackupPinReceipt>{
 if(typeof current!=='boolean')throw invalid();
 const receipt=await call(store,identity,'rag_read_corpus_backup_pin($1::uuid,$2::uuid,$3,$4,$5::boolean)',[current],false);
 if(current&&receipt.state!=='active')throw new CorpusBackupPinError('CORPUS_BACKUP_CONFLICT',identity.pinId);return receipt;
}
async function finish(store:PostgresCorpusBackupStore,identity:CorpusBackupPinIdentity,settled:boolean):Promise<CorpusBackupPinReceipt>{
 if(typeof settled!=='boolean')throw invalid();
 const receipt=await call(store,identity,'rag_finish_corpus_backup_pin($1::uuid,$2::uuid,$3,$4,$5::boolean)',[settled],true);
 if(receipt.state!==(settled?'released':'unknown'))throw new CorpusBackupPinError('CORPUS_BACKUP_PIN_UNKNOWN',identity.pinId);return receipt;
}
export function createCorpusBackupPinIdentity(scope:CorpusBuildScope):CorpusBackupPinIdentity{
 try{return freezeCorpusRootData({...parseCorpusRootScope(scope),pinId:randomUUID(),secret:randomUUID()});}catch{throw invalid();}
}
/** This private control-plane store neither constructs a provider client nor
 * reads application credentials. Every operation checks its three-entry role. */
export class PostgresCorpusBackupStore {
 constructor(client:PostgresQueryClient){clients.set(this,client);Object.freeze(this);}
 async acquire(identity:CorpusBackupPinIdentity,actor:CorpusRootActor):Promise<CorpusBackupPinReceipt>{return acquire(this,identityOf(identity),ownerOf(actor));}
 async read(identity:CorpusBackupPinIdentity,current=true):Promise<CorpusBackupPinReceipt>{return read(this,identityOf(identity),current);}
 async finish(identity:CorpusBackupPinIdentity,settled:boolean):Promise<CorpusBackupPinReceipt>{return finish(this,identityOf(identity),settled);}
}
export interface CorpusBackupWork {
 readonly inventory:CorpusBackupPinReceipt;
 track<T>(task:()=>Promise<T>|T):Promise<T>;
}
const abortCheck=AbortSignal.prototype.throwIfAborted;
export async function withCorpusBackupPin<T>(input:{store:PostgresCorpusBackupStore;identity:CorpusBackupPinIdentity;
 actor:CorpusRootActor;signal?:AbortSignal},work:(boundary:CorpusBackupWork)=>Promise<T>):Promise<T>{
 let store:PostgresCorpusBackupStore,identity:CorpusBackupPinIdentity,actor:CorpusRootActor,signal:AbortSignal|undefined;
 try{
  if(!input||types.isProxy(input))throw invalid();const descriptors=Object.getOwnPropertyDescriptors(input);
  if(Object.getOwnPropertySymbols(input).length||Object.keys(descriptors).some(key=>!['store','identity','actor','signal'].includes(key))
   ||!descriptors.store||!descriptors.identity||!descriptors.actor||Object.values(descriptors).some(d=>!('value'in d)||!d.enumerable))throw invalid();
  const capturedStore=descriptors.store.value,capturedIdentity=descriptors.identity.value,capturedActor=descriptors.actor.value;
  if(!capturedStore||!capturedIdentity||!capturedActor)throw invalid();
  store=capturedStore;identity=identityOf(capturedIdentity);actor=ownerOf(capturedActor);signal=descriptors.signal?.value;
  if(!clients.has(store)||typeof work!=='function')throw invalid();
  if(signal!==undefined)abortCheck.call(signal);
 }catch{throw invalid();}
 const checkAbort=()=>{if(signal!==undefined)abortCheck.call(signal);};
 const started:Promise<unknown>[]=[];let accepting=false,failed=false,failure:unknown,result:T|undefined;
 let receipt:CorpusBackupPinReceipt|undefined;
 const checkCurrent=async()=>{const current=await read(store,identity,true);if(current.inventoryDigest!==receipt?.inventoryDigest)throw new CorpusBackupPinError('CORPUS_BACKUP_CONFLICT',identity.pinId);};
 try{
  receipt=await acquire(store,identity,actor);checkAbort();await checkCurrent();checkAbort();accepting=true;
  const boundary:CorpusBackupWork=Object.freeze({inventory:receipt,track<R>(task:()=>Promise<R>|R):Promise<R>{
   if(!accepting||typeof task!=='function')throw invalid();
   const promise=Promise.resolve().then(()=>{checkAbort();return task();});started.push(promise);void promise.catch(()=>undefined);return promise;
  }});
  result=await work(boundary);
 }catch(error){failed=true;failure=error;}finally{accepting=false;}
 const outcomes=await Promise.allSettled(started),rejected=outcomes.find(item=>item.status==='rejected');
 if(!failed&&rejected?.status==='rejected'){failed=true;failure=rejected.reason;}
 try{
  if(failed)throw failure;checkAbort();await checkCurrent();checkAbort();
  const released=await finish(store,identity,true);if(released.inventoryDigest!==receipt?.inventoryDigest)throw new CorpusBackupPinError('CORPUS_BACKUP_PIN_UNKNOWN',identity.pinId);
  return result as T;
 }catch(error){
  try{await finish(store,identity,false);}catch{/* Original identity remains the only recovery handle; never replace the pin. */}
  throw safeError(error,identity.pinId);
 }
}
