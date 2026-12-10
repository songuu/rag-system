import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {open,lstat,opendir,realpath,link,unlink} from 'node:fs/promises';
import path from 'node:path';
import {types} from 'node:util';
import {createPrivateDirectory} from './rag-backup-state.mjs';

const FORMAT='rag-consistent-backup/v2',MAGIC=Buffer.from('RAGBAK02'),OVERHEAD=36;
export const ARCHIVE_V2_LIMITS=Object.freeze({segmentBytes:8*1024*1024,artifactBytes:16*1024**3,
 totalBytes:32*1024**3,parts:4096,manifestBytes:8*1024*1024});
const INPUT_BYTES=32*1024*1024,IDENTITY_BYTES=64*1024,MARKER_BYTES=4096;
const KINDS=new Set(['database','resource','operator-journal','recovery-journal']);
const SHA=/^[a-f0-9]{64}$/;
const typedArrayPrototype=Object.getPrototypeOf(Uint8Array.prototype);
const byteLength=Object.getOwnPropertyDescriptor(typedArrayPrototype,'byteLength').get;
const byteOffset=Object.getOwnPropertyDescriptor(typedArrayPrototype,'byteOffset').get;
const byteBuffer=Object.getOwnPropertyDescriptor(typedArrayPrototype,'buffer').get;
const handles=new WeakMap();
const ownedErrors=new WeakSet();
class ArchiveV2Error extends Error {
 constructor(message){super('RAG v2 archive '+message+'.');this.name='ArchiveV2Error';ownedErrors.add(this);Object.freeze(this);}
}
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=message=>{throw new ArchiveV2Error(message);};
const closed=(value,fields)=>{if(!value||typeof value!=='object'||Array.isArray(value)
 ||Object.keys(value).sort().join(',')!==[...fields].sort().join(','))fail('has an invalid manifest shape');return value;};
const integer=(value,minimum,maximum)=>{if(!Number.isSafeInteger(value)||value<minimum||value>maximum)fail('has an invalid budget or segment count');return value;};
function capture(value,allowed,required){
 if(!value||typeof value!=='object'||types.isProxy(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))fail('has invalid options');
 const descriptors=Object.getOwnPropertyDescriptors(value);
 if(Object.getOwnPropertySymbols(value).length||Object.keys(descriptors).some(k=>!allowed.includes(k))
  ||required.some(k=>!descriptors[k])||Object.values(descriptors).some(d=>!('value'in d)||!d.enumerable))fail('has invalid options');
 return Object.fromEntries(Object.entries(descriptors).map(([k,d])=>[k,d.value]));
}
function plain(value,maxBytes,credentials=false){
 let used=0,nodes=0;
 const add=n=>{used+=n;if(used>maxBytes)fail('metadata exceeds its byte budget');};
 function visit(v,depth){
  if(++nodes>100000||depth>32)fail('metadata exceeds its structural budget');
  if(v===null){add(4);return null;}
  if(typeof v==='boolean'){add(5);return v;}
  if(typeof v==='number'){if(!Number.isFinite(v))fail('metadata contains invalid numbers');add(24);return v;}
  if(typeof v==='string'){const bytes=Buffer.from(v,'utf8');if(bytes.toString('utf8')!==v)fail('metadata contains invalid UTF-8');add(bytes.length+2);return v;}
  if(!v||typeof v!=='object'||types.isProxy(v))fail('metadata must contain plain data');
  if(Object.getOwnPropertySymbols(v).length)fail('metadata must contain plain data');
  const array=Array.isArray(v),prototype=Object.getPrototypeOf(v);
  if(array?prototype!==Array.prototype:prototype!==Object.prototype&&prototype!==null)fail('metadata must contain plain data');
  const descriptors=Object.getOwnPropertyDescriptors(v);
  if(array){
   const length=integer(descriptors.length?.value,0,100000);add(length+2);
   if(Object.keys(descriptors).length!==length+1)fail('metadata contains invalid arrays');
   const out=[];for(let i=0;i<length;i++){const d=descriptors[String(i)];if(!d||!('value'in d)||!d.enumerable)fail('metadata must contain plain data');out.push(visit(d.value,depth+1));}return out;
  }
  const out={};add(2);
  for(const key of Object.keys(descriptors).sort()){
   const d=descriptors[key];if(!('value'in d)||!d.enumerable||['__proto__','prototype','constructor','toJSON'].includes(key))fail('metadata must contain plain data');
   if(credentials&&['password','secret','token','databaseUrl','connectionString'].includes(key))fail('metadata contains forbidden credential fields');
   add(Buffer.byteLength(JSON.stringify(key),'utf8')+2);out[key]=visit(d.value,depth+1);
  }
  return out;
 }
 const result=visit(value,0),encoded=Buffer.from(JSON.stringify(result),'utf8');
 if(encoded.length>maxBytes)fail('metadata exceeds its byte budget');return result;
}
const encode=value=>Buffer.from(JSON.stringify(plain(value,ARCHIVE_V2_LIMITS.manifestBytes)),'utf8');
function jsonData(bytes,budget,label){
 const text=bytes.toString('utf8');if(!Buffer.from(text,'utf8').equals(bytes))fail('has invalid '+label+' UTF-8');
 let value;try{value=JSON.parse(text);}catch{fail('has an invalid '+label);}
 const copied=plain(value,budget);
 // Canonical encoding also rejects duplicate keys, rather than silently
 // choosing the last value when authenticating a malformed producer's input.
 if(!Buffer.from(JSON.stringify(copied),'utf8').equals(bytes))fail('has a noncanonical '+label);
 return copied;
}
function freeze(value){if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}
function normalizeLimits(value){
 const limits={...ARCHIVE_V2_LIMITS};if(value!==undefined){let supplied;try{supplied=capture(value,Object.keys(limits),[]);}catch{fail('has invalid limit options');}
  for(const [key,number] of Object.entries(supplied))limits[key]=integer(number,key==='parts'?2:1,limits[key]);}
 return Object.freeze(limits);
}
function credentials(key,keyRef){
 if(types.isProxy(key)||!Buffer.isBuffer(key)||key.length!==32||typeof keyRef!=='string'||!/^[-A-Za-z0-9_./:]{1,256}$/.test(keyRef))fail('requires a 32-byte key and non-secret key reference');
 return Buffer.from(key);
}
function headerFrom(value,keyRef){
 const h=closed(plain(value,MARKER_BYTES),['format','backupId','createdAt','keyRef']);
 if(h.format!==FORMAT||typeof h.backupId!=='string'||!/^t08b5b_[a-f0-9]{32}$/.test(h.backupId)
  ||typeof h.createdAt!=='string'||!Number.isFinite(Date.parse(h.createdAt))||new Date(h.createdAt).toISOString()!==h.createdAt||h.keyRef!==keyRef)fail('has an invalid profile or header identity');return h;
}
function artifactIdentity(artifactId,kind,identity){
 if(typeof artifactId!=='string'||!/^[a-z][a-z0-9_-]{0,95}$/.test(artifactId)||!KINDS.has(kind))fail('has an invalid artifact identity');
 const copied=plain(identity,IDENTITY_BYTES,true);if(!copied||typeof copied!=='object'||Array.isArray(copied))fail('has an invalid artifact identity');
 return {artifactId,kind,identity:copied};
}
const nameFor=(artifactId,ordinal)=>artifactId+'.'+String(ordinal).padStart(5,'0')+'.bin';
const associated=(header,kind,artifactId,identity,ordinal)=>encode([FORMAT,header.backupId,header.createdAt,header.keyRef,kind,artifactId,identity,ordinal]);
function encrypt(bytes,key,aad,nonces){
 const iv=randomBytes(12),nonce=iv.toString('hex');if(nonces?.has(nonce))fail('cannot reuse an encryption nonce');nonces?.add(nonce);
 const cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(aad);
 return Buffer.concat([MAGIC,iv,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
}
function decrypt(bytes,key,aad){
 if(bytes.length<OVERHEAD||!bytes.subarray(0,8).equals(MAGIC))fail('encryption profile could not be authenticated');
 try{const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(8,20));decipher.setAAD(aad);decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(20,-16)),decipher.final()]);}
 catch{fail('authentication failed');}
}
async function io(stage,work){try{return await work();}catch(error){if(ownedErrors.has(error))throw error;fail('file operation failed during '+stage);}}
async function noLinks(target){
 let current=path.resolve(target);
 while(true){
  try{if((await lstat(current)).isSymbolicLink())fail('paths cannot contain symbolic links');}
  catch(error){if(error?.code!=='ENOENT')throw error;}
  const parent=path.dirname(current);if(parent===current)break;current=parent;
 }
}
async function syncDirectory(directory){
 // Node cannot open directory handles for FlushFileBuffers on Windows. Every
 // file is synced explicitly; POSIX additionally persists directory entries.
 if(process.platform==='win32')return;
 const handle=await open(directory,'r');try{await handle.sync();}finally{await handle.close();}
}
async function writeExclusive(directory,filename,bytes){
 await io('exclusive write',async()=>{
  await noLinks(directory);const handle=await open(path.join(directory,filename),'wx',0o600);
  try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
  await syncDirectory(directory);
 });
}
async function publishCompletion(directory,bytes,assertPublishing){
 const temporary='complete-v2.pending',published='complete-v2.json';
 // Closing the marker itself is a prerequisite to publication. A failed close
 // must leave only the pending name, never a marker a restore could accept.
 await writeExclusive(directory,temporary,bytes);assertPublishing();let linked=false;
 try{
  await io('completion publication',async()=>{
   await link(path.join(directory,temporary),path.join(directory,published));linked=true;assertPublishing();
   await unlink(path.join(directory,temporary));await syncDirectory(directory);assertPublishing();
  });
 }catch(error){
  if(linked)await unlink(path.join(directory,published)).catch(()=>{});
  throw error;
 }
}
async function readBounded(directory,filename,maxBytes,expectedBytes){
 return io('bounded read',async()=>{
  const full=path.join(directory,filename);await noLinks(full);const before=await lstat(full);
  if(!before.isFile()||before.isSymbolicLink()||before.size>maxBytes||expectedBytes!==undefined&&before.size!==expectedBytes)fail('file size or integrity differs');
  const handle=await open(full,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
   const stat=await handle.stat(),after=await lstat(full);
   if(!stat.isFile()||after.isSymbolicLink()||!after.isFile()||stat.dev!==after.dev||stat.ino!==after.ino||stat.size!==before.size)fail('file identity or integrity changed');
   const bytes=Buffer.alloc(stat.size);let offset=0;
   while(offset<bytes.length){const read=await handle.read(bytes,offset,bytes.length-offset,offset);if(!read.bytesRead)fail('file integrity changed');offset+=read.bytesRead;}
   if((await handle.read(Buffer.alloc(1),0,1,bytes.length)).bytesRead)fail('file exceeds its byte budget');return bytes;
  }finally{await handle.close();}
 });
}
async function assertFiles(directory,allowed){
 await io('file inventory',async()=>{
  await noLinks(directory);const stat=await lstat(directory);if(!stat.isDirectory())fail('source path is not a directory');
  const found=new Set();const entries=await opendir(directory);
  for await(const entry of entries){
   if(found.size>=allowed.size||!allowed.has(entry.name)||!entry.isFile()||entry.isSymbolicLink())fail('contains an unexpected file or symbolic link');found.add(entry.name);
  }
  if(found.size!==allowed.size)fail('has missing files');
 });
}
function validateDescriptor(value,limits,totals){
 const a=closed(value,['artifactId','kind','identity','parts','plainBytes','plainSha256']);
 const identity=artifactIdentity(a.artifactId,a.kind,a.identity);
 if(!Array.isArray(a.parts)||a.parts.length<1||a.parts.length>=limits.parts||!SHA.test(a.plainSha256))fail('has an invalid artifact manifest');
 let sum=0;
 const parts=a.parts.map((value,index)=>{
  const p=closed(value,['ordinal','plainBytes','cipherBytes','cipherSha256']);
  if(p.ordinal!==index||!SHA.test(p.cipherSha256))fail('has invalid segment ordering or integrity');
  const bytes=integer(p.plainBytes,0,limits.segmentBytes);
  if((index<a.parts.length-1&&bytes!==limits.segmentBytes)||(bytes===0&&a.parts.length!==1)||p.cipherBytes!==bytes+OVERHEAD)fail('has invalid segment sizes');
  sum+=bytes;return {...p};
 });
 if(a.plainBytes!==sum||sum>limits.artifactBytes)fail('artifact byte budget or integrity differs');
 totals.bytes+=sum;totals.parts+=parts.length;
 if(totals.bytes>limits.totalBytes||totals.parts+1>limits.parts)fail('total archive budget exceeded');
 return {...identity,parts,plainBytes:sum,plainSha256:a.plainSha256};
}
function validateManifest(value,header,marker,limits){
 const m=closed(plain(value,limits.manifestBytes,true),['format','backupId','createdAt','keyRef','artifacts','metadata']);
 const actualHeader=headerFrom(Object.fromEntries(['format','backupId','createdAt','keyRef'].map(k=>[k,m[k]])),header.keyRef);
 if(JSON.stringify(actualHeader)!==JSON.stringify(header)||!Array.isArray(m.artifacts)||m.artifacts.length<1||m.artifacts.length>=limits.parts)fail('has an invalid manifest identity');
 const totals={bytes:0,parts:0},ids=new Set();let previous='';
 const artifacts=m.artifacts.map(a=>{
  const out=validateDescriptor(a,limits,totals);if(ids.has(out.artifactId)||out.artifactId<=previous)fail('has duplicate or reordered artifact IDs');ids.add(out.artifactId);previous=out.artifactId;return out;
 });
 if(totals.bytes+marker.manifest.plainBytes>limits.totalBytes)fail('total archive byte budget exceeded');
 return freeze({...actualHeader,artifacts,metadata:m.metadata});
}
async function verifyDirectory(directory,key,keyRef,limits){
 const completeBytes=await readBounded(directory,'complete-v2.json',MARKER_BYTES);
 let marker;try{marker=closed(jsonData(completeBytes,MARKER_BYTES,'completion marker'),['format','backupId','createdAt','keyRef','manifest']);}catch{fail('completion marker profile could not be authenticated');}
 const header=headerFrom(Object.fromEntries(['format','backupId','createdAt','keyRef'].map(k=>[k,marker[k]])),keyRef);
 closed(marker.manifest,['plainBytes','cipherBytes','cipherSha256']);integer(marker.manifest.plainBytes,1,limits.manifestBytes);
 if(marker.manifest.cipherBytes!==marker.manifest.plainBytes+OVERHEAD||!SHA.test(marker.manifest.cipherSha256))fail('has an invalid manifest encryption descriptor');
 const encrypted=await readBounded(directory,'manifest-v2.bin',limits.manifestBytes+OVERHEAD,marker.manifest.cipherBytes);
 if(digest(encrypted)!==marker.manifest.cipherSha256)fail('manifest integrity differs');
 const decrypted=decrypt(encrypted,key,associated(header,'manifest','manifest',null,0));
 if(decrypted.length!==marker.manifest.plainBytes)fail('manifest integrity differs');
 const raw=jsonData(decrypted,limits.manifestBytes,'authenticated manifest');
 const manifest=validateManifest(raw,header,marker,limits);
 const pendingBytes=await readBounded(directory,'pending-v2.json',MARKER_BYTES);let pending;
 try{pending=headerFrom(jsonData(pendingBytes,MARKER_BYTES,'pending header'),keyRef);}catch{fail('pending header integrity differs');}
 if(JSON.stringify(pending)!==JSON.stringify(header))fail('pending header integrity differs');
 const files=new Map([['pending-v2.json',pendingBytes.length],['complete-v2.json',completeBytes.length],['manifest-v2.bin',marker.manifest.cipherBytes]]);
 for(const artifact of manifest.artifacts)for(const p of artifact.parts)files.set(nameFor(artifact.artifactId,p.ordinal),p.cipherBytes);
 await assertFiles(directory,new Set(files.keys()));
 for(const artifact of manifest.artifacts){
  const hash=createHash('sha256');let total=0;
  for(const part of artifact.parts){const bytes=await verifiedPart(directory,header,artifact,part,key,limits);total+=bytes.length;hash.update(bytes);}
  if(total!==artifact.plainBytes||hash.digest('hex')!==artifact.plainSha256)fail('artifact integrity differs');
 }
 return {header,manifest,marker,files};
}
async function verifiedPart(directory,header,artifact,part,key,limits){
 const bytes=await readBounded(directory,nameFor(artifact.artifactId,part.ordinal),limits.segmentBytes+OVERHEAD,part.cipherBytes);
 if(digest(bytes)!==part.cipherSha256)fail('segment integrity differs');
 const plain=decrypt(bytes,key,associated(header,artifact.kind,artifact.artifactId,artifact.identity,part.ordinal));
 if(plain.length!==part.plainBytes)fail('segment plaintext integrity differs');return plain;
}

export async function createArchiveV2(options){
 const o=capture(options,['directory','key','keyRef','limits'],['directory','key','keyRef']);
 const key=credentials(o.key,o.keyRef),limits=normalizeLimits(o.limits);
 if(typeof o.directory!=='string'||!path.isAbsolute(o.directory))fail('requires an absolute new directory');
 const directory=path.resolve(o.directory);await io('private directory creation',()=>createPrivateDirectory(directory));
 const header=freeze(plain({format:FORMAT,backupId:'t08b5b_'+randomBytes(16).toString('hex'),createdAt:new Date().toISOString(),keyRef:o.keyRef},MARKER_BYTES));
 await writeExclusive(directory,'pending-v2.json',encode(header));
 const artifacts=new Map(),ids=new Set(),nonces=new Set();let state='open',active=0,total=0,partCount=0,prepared,preparedMarker,preparedFiles;
 const assertOpen=()=>{if(state!=='open')fail('writer state is failed, prepared, completing or complete');};
 async function writeArtifact(options){
  let admitted=false;
  try{
   assertOpen();const o=capture(options,['artifactId','kind','identity','source'],['artifactId','kind','identity','source']);
   const identity=artifactIdentity(o.artifactId,o.kind,o.identity);
   if(ids.has(identity.artifactId)||active>=4||typeof o.source?.[Symbol.asyncIterator]!=='function')fail('has an invalid or duplicate artifact source');
   ids.add(identity.artifactId);active++;admitted=true;
   const parts=[],hash=createHash('sha256');let bytes=0,used=0;const buffer=Buffer.alloc(limits.segmentBytes);
   const flush=async()=>{
    assertOpen();if(partCount+2>limits.parts)fail('segment capacity budget exceeded');partCount++;
    const plaintext=buffer.subarray(0,used),ordinal=parts.length;
    const encrypted=encrypt(plaintext,key,associated(header,identity.kind,identity.artifactId,identity.identity,ordinal),nonces);
    await writeExclusive(directory,nameFor(identity.artifactId,ordinal),encrypted);assertOpen();
    parts.push({ordinal,plainBytes:used,cipherBytes:encrypted.length,cipherSha256:digest(encrypted)});used=0;
   };
   for await(const input of o.source){
    assertOpen();if(types.isProxy(input)||!types.isUint8Array(input))fail('source contains invalid bytes');
    const length=byteLength.call(input);if(length>INPUT_BYTES)fail('source exceeds input chunk budget');
    const chunk=Buffer.from(new Uint8Array(byteBuffer.call(input),byteOffset.call(input),length));
    if(bytes+chunk.length>limits.artifactBytes||total+chunk.length>limits.totalBytes)fail('artifact or total byte budget exceeded');
    bytes+=chunk.length;total+=chunk.length;hash.update(chunk);let at=0;
    while(at<chunk.length){const n=Math.min(limits.segmentBytes-used,chunk.length-at);chunk.copy(buffer,used,at,at+n);used+=n;at+=n;if(used===limits.segmentBytes)await flush();}
   }
   if(used||parts.length===0)await flush();assertOpen();
   const descriptor=freeze(plain({...identity,parts,plainBytes:bytes,plainSha256:hash.digest('hex')},limits.manifestBytes,true));
   artifacts.set(identity.artifactId,descriptor);return descriptor;
  }catch(error){state='failed';if(ownedErrors.has(error))throw error;fail('source failed before artifact completion');}
  finally{if(admitted)active--;}
 }
 async function prepare(metadata){
  try{
   assertOpen();if(active)fail('cannot prepare unfinished or pending artifacts');if(!artifacts.size)fail('cannot prepare an empty artifact manifest');
   const copied=plain(metadata,limits.manifestBytes,true),manifest=freeze(plain({...header,
    artifacts:[...artifacts.values()].sort((a,b)=>a.artifactId<b.artifactId?-1:1),metadata:copied},limits.manifestBytes,true));
   const plaintext=encode(manifest);if(plaintext.length>limits.manifestBytes||total+plaintext.length>limits.totalBytes)fail('manifest or total byte budget exceeded');
   const encrypted=encrypt(plaintext,key,associated(header,'manifest','manifest',null,0),nonces);
   state='preparing';const assertPreparing=()=>{if(state!=='preparing')fail('writer failed during preparation');};
   const allowed=new Set(['pending-v2.json']);for(const a of artifacts.values())for(const p of a.parts)allowed.add(nameFor(a.artifactId,p.ordinal));
   await assertFiles(directory,allowed);assertPreparing();
   await writeExclusive(directory,'manifest-v2.bin',encrypted);
   assertPreparing();allowed.add('manifest-v2.bin');await assertFiles(directory,allowed);assertPreparing();
   prepared=manifest;preparedFiles=allowed;preparedMarker=freeze({...header,manifest:{plainBytes:plaintext.length,cipherBytes:encrypted.length,cipherSha256:digest(encrypted)}});
   state='prepared';return prepared;
  }catch(error){state='failed';if(ownedErrors.has(error))throw error;fail('preparation failed before durable manifest');}
 }
 async function complete(metadata){
  try{
   if(state==='open')await prepare(metadata);
   if(state!=='prepared')fail('writer state is failed, preparing, completing or complete');
   if(metadata!==undefined&&JSON.stringify(plain(metadata,limits.manifestBytes,true))!==JSON.stringify(prepared.metadata))fail('completion metadata differs from the prepared manifest');
   state='completing';const assertPublishing=()=>{if(state!=='completing')fail('writer failed during completion');};
   // The caller may release source pins after prepare; publication only uses
   // the already durable manifest and must never re-capture live metadata.
   await assertFiles(directory,preparedFiles);assertPublishing();
   const encrypted=await readBounded(directory,'manifest-v2.bin',limits.manifestBytes+OVERHEAD,preparedMarker.manifest.cipherBytes);
   if(digest(encrypted)!==preparedMarker.manifest.cipherSha256)fail('prepared manifest integrity changed');assertPublishing();
   await publishCompletion(directory,encode(preparedMarker),assertPublishing);state='complete';return prepared;
  }catch(error){state='failed';if(ownedErrors.has(error))throw error;fail('completion failed before durable marker');}
 }
 return Object.freeze({header,writeArtifact,prepare,complete});
}

export async function admitArchiveV2(options){
 const o=capture(options,['directory','privateDirectory','key','keyRef','limits'],['directory','privateDirectory','key','keyRef']);
 const key=credentials(o.key,o.keyRef),limits=normalizeLimits(o.limits);
 if(typeof o.directory!=='string'||!path.isAbsolute(o.directory)||typeof o.privateDirectory!=='string'||!path.isAbsolute(o.privateDirectory))fail('requires absolute admission paths');
 await io('source path admission',()=>noLinks(o.directory));
 const directory=await io('source resolution',()=>realpath(path.resolve(o.directory)));
 await io('private path admission',()=>noLinks(o.privateDirectory));
 const privateDirectory=path.join(await io('private parent resolution',()=>realpath(path.dirname(path.resolve(o.privateDirectory)))),path.basename(o.privateDirectory));
 const relative=path.relative(directory,privateDirectory),reverse=path.relative(privateDirectory,directory);
 if(!relative||!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative)
  ||!reverse||!reverse.startsWith('..'+path.sep)&&reverse!=='..'&&!path.isAbsolute(reverse))fail('private admission must be separate from the source path');
 const first=await verifyDirectory(directory,key,o.keyRef,limits);
 await io('private admission creation',()=>createPrivateDirectory(privateDirectory));
 // A shared source may change after first authentication. Copy only bounded
 // ciphertext, then reauthenticate the complete private set before admission.
 for(const [name,size] of first.files){const bytes=await readBounded(directory,name,Math.max(limits.manifestBytes,limits.segmentBytes)+OVERHEAD,size);await writeExclusive(privateDirectory,name,bytes);}
 const verified=await verifyDirectory(privateDirectory,key,o.keyRef,limits);
 if(JSON.stringify(verified.manifest)!==JSON.stringify(first.manifest)||JSON.stringify(verified.marker)!==JSON.stringify(first.marker))fail('input changed during private admission');
 const handle=Object.freeze({backupId:verified.header.backupId});handles.set(handle,{directory:privateDirectory,key,limits,header:verified.header,manifest:verified.manifest});return handle;
}
export function inspectArchiveV2(handle){const state=handles.get(handle);if(!state)fail('requires an issued admission handle');return state.manifest;}
export async function* readArtifactV2(handle,artifactId){
 const state=handles.get(handle);if(!state)fail('requires an issued admission handle');
 const artifact=state.manifest.artifacts.find(a=>a.artifactId===artifactId);if(!artifact)fail('artifact is not admitted');
 const hash=createHash('sha256');let bytes=0;
 for(const part of artifact.parts){const plaintext=await verifiedPart(state.directory,state.header,artifact,part,state.key,state.limits);hash.update(plaintext);bytes+=plaintext.length;yield plaintext;}
 if(bytes!==artifact.plainBytes||hash.digest('hex')!==artifact.plainSha256)fail('artifact integrity changed');
}
