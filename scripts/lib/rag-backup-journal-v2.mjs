import {createCipheriv,createDecipheriv,createHash,hkdfSync,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {open,lstat,opendir,link,unlink} from 'node:fs/promises';
import path from 'node:path';
import {types} from 'node:util';
import {createPrivateDirectory} from './rag-backup-state.mjs';

const PROFILE='rag-recovery-journal/v2',COMPLETE='rag-recovery-journal-completion/v2',MAGIC=Buffer.from('RAGJNL02');
const LOG='recovery-v2.log',MARKER='complete-journal-v2.json',TEMPORARY='complete-journal-v2.pending';
const HEADER_BYTES=4096,MARKER_BYTES=4096,FRAME_OVERHEAD=52;
export const RECOVERY_JOURNAL_V2_LIMITS=Object.freeze({events:200000,totalBytes:256*1024*1024,recordBytes:64*1024,pendingEvents:64,pendingBytes:4*1024*1024});
const HEX=/^[a-f0-9]{64}$/;
const ownedErrors=new WeakSet(),admitted=new WeakMap();
class JournalError extends Error {constructor(message){super('RAG v2 recovery journal '+message+'.');this.name='RecoveryJournalV2Error';ownedErrors.add(this);Object.freeze(this);}}
const fail=message=>{throw new JournalError(message);};
const safe=error=>ownedErrors.has(error)?error:new JournalError('operation failed without a confirmed durable outcome');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const uint32=n=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(n);return bytes;};
function freeze(value){if(value&&typeof value==='object'){for(const v of Object.values(value))freeze(v);Object.freeze(value);}return value;}
function capture(value,allowed,required){
 if(!value||typeof value!=='object'||types.isProxy(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))fail('has invalid options');
 const descriptors=Object.getOwnPropertyDescriptors(value);
 if(Object.getOwnPropertySymbols(value).length||Object.keys(descriptors).some(k=>!allowed.includes(k))||required.some(k=>!descriptors[k])
  ||Object.values(descriptors).some(d=>!('value'in d)||!d.enumerable))fail('has invalid options');
 return Object.fromEntries(Object.entries(descriptors).map(([k,d])=>[k,d.value]));
}
function plain(value,maxBytes){
 let bytes=0,nodes=0;const add=n=>{bytes+=n;if(bytes>maxBytes)fail('record or metadata byte budget exceeded');};
 function visit(v,depth){
  if(++nodes>100000||depth>32)fail('record structural budget exceeded');
  if(v===null){add(4);return v;}if(typeof v==='boolean'){add(5);return v;}
  if(typeof v==='number'){if(!Number.isFinite(v))fail('contains invalid numbers');add(24);return v;}
  if(typeof v==='string'){const b=Buffer.from(v,'utf8');if(b.toString('utf8')!==v)fail('contains invalid UTF-8');add(b.length+2);return v;}
  if(!v||typeof v!=='object'||types.isProxy(v)||Object.getOwnPropertySymbols(v).length)fail('requires plain data');
  const array=Array.isArray(v),prototype=Object.getPrototypeOf(v),descriptors=Object.getOwnPropertyDescriptors(v);
  if(array?prototype!==Array.prototype:prototype!==Object.prototype&&prototype!==null)fail('requires plain data');
  if(array){
   const length=descriptors.length?.value;if(!Number.isSafeInteger(length)||length<0||length>100000||Object.keys(descriptors).length!==length+1)fail('contains an invalid array');
   add(length+2);const out=[];for(let n=0;n<length;n++){const d=descriptors[String(n)];if(!d||!('value'in d)||!d.enumerable)fail('requires plain data');out.push(visit(d.value,depth+1));}return out;
  }
  const out={};add(2);for(const name of Object.keys(descriptors).sort()){
   const d=descriptors[name];if(!('value'in d)||!d.enumerable||['__proto__','prototype','constructor','toJSON'].includes(name))fail('requires plain data');
   if(['secret','password','token','databaseUrl','connectionString'].includes(name))fail('cannot persist credential fields');
   add(Buffer.byteLength(JSON.stringify(name))+2);out[name]=visit(d.value,depth+1);
  }return out;
 }
 const result=visit(value,0);if(Buffer.byteLength(JSON.stringify(result))>maxBytes)fail('record byte budget exceeded');return result;
}
const encode=(value,maxBytes)=>Buffer.from(JSON.stringify(plain(value,maxBytes)),'utf8');
function decode(bytes,maximum,label){
 const text=bytes.toString('utf8');if(!Buffer.from(text,'utf8').equals(bytes))fail(label+' has invalid UTF-8');
 let result;try{result=plain(JSON.parse(text),maximum);}catch(error){if(ownedErrors.has(error))throw error;fail(label+' is not valid JSON');}
 if(!Buffer.from(JSON.stringify(result),'utf8').equals(bytes))fail(label+' is not canonical JSON');return result;
}
function closed(value,fields){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==[...fields].sort().join(','))fail('has invalid authenticated fields');return value;}
function limitsOf(value){
 const limits={...RECOVERY_JOURNAL_V2_LIMITS};if(value!==undefined){let supplied;try{supplied=capture(value,Object.keys(limits),[]);}catch{fail('has invalid limit options');}
  for(const [name,n] of Object.entries(supplied))if(!Number.isSafeInteger(n)||n<1||n>limits[name])fail('has invalid limit budget');else limits[name]=n;}
 return Object.freeze(limits);
}
function keyOf(key,keyRef){
 if(types.isProxy(key)||!Buffer.isBuffer(key)||key.length!==32||typeof keyRef!=='string'||!/^[-A-Za-z0-9_./:]{1,256}$/.test(keyRef))fail('requires a 32-byte key and non-secret key reference');return Buffer.from(key);
}
function headerOf(value,keyRef){
 const h=closed(plain(value,HEADER_BYTES),['profile','journalId','createdAt','restoreId','archiveDigest','namespace','keyRef','noncePrefix']);
 if(h.profile!==PROFILE||typeof h.journalId!=='string'||!/^[a-f0-9]{32}$/.test(h.journalId)||typeof h.noncePrefix!=='string'||!/^[a-f0-9]{16}$/.test(h.noncePrefix)
  ||typeof h.createdAt!=='string'||!Number.isFinite(Date.parse(h.createdAt))||new Date(h.createdAt).toISOString()!==h.createdAt
  ||typeof h.restoreId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(h.restoreId)
  ||typeof h.archiveDigest!=='string'||!/^(?:sha256:)?[a-f0-9]{64}$/.test(h.archiveDigest)
  ||typeof h.namespace!=='string'||!/^[a-z][a-z0-9_-]{0,127}$/.test(h.namespace)||h.keyRef!==keyRef)fail('header identity could not be authenticated');return freeze(h);
}
const subkey=(key,header)=>Buffer.from(hkdfSync('sha256',key,Buffer.from(header.journalId,'hex'),Buffer.from(PROFILE),32));
const nonce=(header,sequence)=>Buffer.concat([Buffer.from(header.noncePrefix,'hex'),uint32(sequence)]);
const headerAad=header=>encode(['rag-recovery-journal/header/v2',header],HEADER_BYTES+256);
const frameAad=(header,sequence,previous)=>encode([PROFILE,header.journalId,header.restoreId,header.archiveDigest,header.namespace,sequence,previous],HEADER_BYTES);
function authTag(key,header,sequence,aad){const cipher=createCipheriv('aes-256-gcm',key,nonce(header,sequence));cipher.setAAD(aad);cipher.final();return cipher.getAuthTag();}
function verifyTag(key,header,sequence,aad,tag){try{const decipher=createDecipheriv('aes-256-gcm',key,nonce(header,sequence));decipher.setAAD(aad);decipher.setAuthTag(tag);decipher.final();}catch{fail('authentication failed');}}
async function io(stage,work){try{return await work();}catch(error){if(ownedErrors.has(error))throw error;fail('file operation failed during '+stage);}}
async function noLinks(target){let current=path.resolve(target);while(true){try{if((await lstat(current)).isSymbolicLink())fail('path contains symbolic links');}catch(error){if(error?.code!=='ENOENT')throw error;}const parent=path.dirname(current);if(parent===current)break;current=parent;}}
async function syncDirectory(directory){if(process.platform==='win32')return;const h=await open(directory,'r');try{await h.sync();}finally{await h.close();}}
async function writeExclusive(directory,name,bytes){
 await io('exclusive marker write',async()=>{await noLinks(directory);const h=await open(path.join(directory,name),'wx',0o600);try{await h.writeFile(bytes);await h.sync();}finally{await h.close();}await syncDirectory(directory);});
}
async function publish(directory,bytes,check){
 await writeExclusive(directory,TEMPORARY,bytes);check();let linked=false;
 try{await io('completion publication',async()=>{await link(path.join(directory,TEMPORARY),path.join(directory,MARKER));linked=true;check();await unlink(path.join(directory,TEMPORARY));await syncDirectory(directory);check();});}
 catch(error){if(linked)await unlink(path.join(directory,MARKER)).catch(()=>{});throw error;}
}

export async function createRecoveryJournalV2(options){
 const o=capture(options,['directory','key','keyRef','restoreId','archiveDigest','namespace','limits'],['directory','key','keyRef','restoreId','archiveDigest','namespace']);
 const originalKey=keyOf(o.key,o.keyRef),limits=limitsOf(o.limits);
 if(typeof o.directory!=='string'||!path.isAbsolute(o.directory))fail('requires an absolute new private directory');
 const directory=path.resolve(o.directory),header=headerOf({profile:PROFILE,journalId:randomBytes(16).toString('hex'),createdAt:new Date().toISOString(),
  restoreId:o.restoreId,archiveDigest:o.archiveDigest,namespace:o.namespace,keyRef:o.keyRef,noncePrefix:randomBytes(8).toString('hex')},o.keyRef);
 const key=subkey(originalKey,header);originalKey.fill(0);const encodedHeader=encode(header,HEADER_BYTES);
 const prefix=Buffer.concat([MAGIC,uint32(encodedHeader.length),encodedHeader,authTag(key,header,0,headerAad(header))]);
 if(prefix.length+MARKER_BYTES>limits.totalBytes){key.fill(0);fail('total byte budget is too small for its header');}
 let file;
 try{await io('private directory creation',()=>createPrivateDirectory(directory));file=await io('journal creation',()=>open(path.join(directory,LOG),'ax',0o600));await io('header persistence',async()=>{await file.writeFile(prefix);await file.sync();await syncDirectory(directory);});}
 catch(error){if(file)await file.close().catch(()=>{});key.fill(0);throw safe(error);}
 let state='open',tail=Promise.resolve(),closePromise,sequence=0,events=0,totalBytes=prefix.length,previous=sha(prefix),pendingEvents=0,pendingBytes=0;
 const hash=createHash('sha256').update(prefix);let finalResult;
 const close=()=>closePromise??=(async()=>{try{await io('journal close',()=>file.close());}finally{key.fill(0);}})();
 function rejectAndClose(error){
  if(state==='complete')return Promise.reject(new JournalError('cannot change a completed journal'));
  state='failed';const failed=tail.then(async()=>{await close().catch(()=>{});throw safe(error);});void failed.catch(()=>{});return failed;
 }
 function enqueue(kind,value){
  if(state!=='open')return Promise.reject(new JournalError('writer state is failed or closed'));
  let bytes;
  try{
   const copied=plain(value,limits.recordBytes);if(!copied||typeof copied!=='object'||Array.isArray(copied))fail('event metadata must be a plain object');
   bytes=encode({kind,value:copied},limits.recordBytes);
   if(kind==='event'&&(events+pendingEvents>=limits.events||pendingEvents>=limits.pendingEvents||pendingBytes+bytes.length>limits.pendingBytes))fail('event or pending capacity budget exceeded');
  }catch(error){return rejectAndClose(error);}
  pendingEvents++;pendingBytes+=bytes.length;if(kind!=='event')state='closing';
  const operation=tail.then(async()=>{
   try{
    if(state==='failed')fail('writer state is failed');const next=sequence+1;
    if(next>RECOVERY_JOURNAL_V2_LIMITS.events+1||totalBytes+4+FRAME_OVERHEAD+bytes.length+MARKER_BYTES>limits.totalBytes)fail('total byte budget exceeded');
    const cipher=createCipheriv('aes-256-gcm',key,nonce(header,next));cipher.setAAD(frameAad(header,next,previous));
    const body=Buffer.concat([uint32(next),Buffer.from(previous,'hex'),cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
    const framed=Buffer.concat([uint32(body.length),body]);
    await io('append persistence',async()=>{await file.writeFile(framed);await file.sync();});
    if(state==='failed')fail('writer failed during append');
    sequence=next;previous=sha(body);totalBytes+=framed.length;hash.update(framed);if(kind==='event')events++;
    const receipt=freeze({sequence,cipherSha256:previous});
    if(kind==='event')return receipt;
    if(kind==='failed'){state='failed';await close();return freeze({journalId:header.journalId,complete:false,failed:true,failureRecorded:true});}
    const logSha256=hash.digest('hex');
    const fields=plain({profile:COMPLETE,journalId:header.journalId,headerSha256:sha(prefix),lastCipherSha256:previous,logSha256,logBytes:totalBytes,records:sequence},MARKER_BYTES);
    const marker={...fields,authentication:authTag(key,header,0xffffffff,encode(['rag-recovery-journal/completion/v2',fields],MARKER_BYTES)).toString('hex')};
    await close();const check=()=>{if(state!=='closing')fail('writer failed before completion publication');};check();await publish(directory,encode(marker,MARKER_BYTES),check);
    state='complete';finalResult=freeze({journalId:header.journalId,complete:true,events,records:sequence,bytes:totalBytes,logSha256});return finalResult;
   }catch(error){state='failed';await close().catch(()=>{});throw safe(error);}
   finally{pendingEvents--;pendingBytes-=bytes.length;}
  });
  tail=operation.then(()=>undefined,()=>undefined);void operation.catch(()=>{});return operation;
 }
 const append=event=>enqueue('event',event),complete=metadata=>enqueue('complete',metadata);
 async function failJournal(metadata){
  if(state==='complete')return finalResult;
  if(state==='open')return enqueue('failed',metadata);
  state='failed';await tail;await close();return freeze({journalId:header.journalId,complete:false,failed:true,failureRecorded:false});
 }
 return Object.freeze({header,append,complete,fail:failJournal});
}

async function filesOf(directory){
 return io('journal file inventory',async()=>{
  await noLinks(directory);if(!(await lstat(directory)).isDirectory())fail('source path is not a directory');
  const names=new Set();for await(const entry of await opendir(directory)){
   if(names.size>=3||![LOG,MARKER,TEMPORARY].includes(entry.name)||!entry.isFile()||entry.isSymbolicLink())fail('contains an unexpected file inventory');names.add(entry.name);
  }
  if(!names.has(LOG))fail('journal file is missing');return names;
 });
}
async function openRead(directory,name,maximum){
 return io('bounded journal admission',async()=>{
  const filename=path.join(directory,name);await noLinks(filename);const before=await lstat(filename);
  if(!before.isFile()||before.isSymbolicLink()||before.size>maximum)fail('file byte budget or integrity differs');
  const h=await open(filename,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{const s=await h.stat(),after=await lstat(filename);if(!s.isFile()||after.isSymbolicLink()||s.dev!==after.dev||s.ino!==after.ino||s.size!==before.size)fail('file identity changed');return {handle:h,size:s.size};}
  catch(error){await h.close();throw error;}
 });
}
async function readAt(handle,position,length){
 const bytes=Buffer.alloc(length);let count=0;
 while(count<length){const r=await io('bounded record read',()=>handle.read(bytes,count,length-count,position+count));if(!r.bytesRead)break;count+=r.bytesRead;}
 return bytes.subarray(0,count);
}
async function smallFile(directory,name){const {handle,size}=await openRead(directory,name,MARKER_BYTES);try{const bytes=await readAt(handle,0,size);if(bytes.length!==size)fail('completion file integrity differs');return bytes;}finally{await io('inspection close',()=>handle.close());}}

async function* scan(directory,baseKey,keyRef,expected){
 const names=await filesOf(directory),{handle,size}=await openRead(directory,LOG,RECOVERY_JOURNAL_V2_LIMITS.totalBytes);
 let key;
 try{
  if(size<28)fail('header is incomplete');if(expected&&size!==expected.summary.bytes)fail('inspected file changed');
  const initial=await readAt(handle,0,12);if(initial.length!==12||!initial.subarray(0,8).equals(MAGIC))fail('header profile could not be authenticated');
  const headerLength=initial.readUInt32BE(8);if(headerLength<1||headerLength>HEADER_BYTES||12+headerLength+16>size)fail('header byte budget or integrity differs');
  const encoded=await readAt(handle,12,headerLength),tag=await readAt(handle,12+headerLength,16);
  const header=headerOf(decode(encoded,HEADER_BYTES,'header'),keyRef);key=subkey(baseKey,header);verifyTag(key,header,0,headerAad(header),tag);
  if(expected&&JSON.stringify(header)!==JSON.stringify(expected.header))fail('inspected header changed');
  const prefix=Buffer.concat([initial,encoded,tag]),hash=createHash('sha256').update(prefix);let at=prefix.length,authenticatedBytes=at,previous=sha(prefix),sequence=0,events=0,truncated=false,terminal;
  while(at<size){
   if(terminal)fail('has records after a terminal event');
   const lengthBytes=await readAt(handle,at,Math.min(4,size-at));hash.update(lengthBytes);
   if(lengthBytes.length<4){truncated=true;at+=lengthBytes.length;break;}
   const length=lengthBytes.readUInt32BE(0);if(length<FRAME_OVERHEAD+1||length>RECOVERY_JOURNAL_V2_LIMITS.recordBytes+FRAME_OVERHEAD)fail('record length exceeds its byte budget');
   const body=await readAt(handle,at+4,Math.min(length,size-at-4));hash.update(body);at+=4+body.length;
   if(body.length!==length){truncated=true;break;}
   const next=body.readUInt32BE(0),prior=body.subarray(4,36).toString('hex');
   if(next!==sequence+1||next>RECOVERY_JOURNAL_V2_LIMITS.events+1||prior!==previous)fail('sequence or ciphertext chain integrity differs');
   let plaintext;try{const decipher=createDecipheriv('aes-256-gcm',key,nonce(header,next));decipher.setAAD(frameAad(header,next,prior));decipher.setAuthTag(body.subarray(-16));plaintext=Buffer.concat([decipher.update(body.subarray(36,-16)),decipher.final()]);}catch{fail('record authentication failed');}
   const record=closed(decode(plaintext,RECOVERY_JOURNAL_V2_LIMITS.recordBytes,'record'),['kind','value']);
   if(!['event','complete','failed'].includes(record.kind)||!record.value||typeof record.value!=='object'||Array.isArray(record.value))fail('record authenticated shape differs');
   sequence=next;previous=sha(body);authenticatedBytes=at;if(record.kind==='event'){events++;if(events>RECOVERY_JOURNAL_V2_LIMITS.events)fail('event budget exceeded');}else terminal={kind:record.kind,sequence,metadata:record.value};
   yield freeze({sequence,kind:record.kind,value:record.value,cipherSha256:previous});
  }
  const current=await handle.stat();if(current.size!==size)fail('journal changed during inspection');
  const logSha256=hash.digest('hex');if(expected&&logSha256!==expected.summary.logSha256)fail('inspected ciphertext integrity changed');
  let completion;
  if(names.has(MARKER)){
   if(names.has(TEMPORARY)||truncated||terminal?.kind!=='complete')fail('completion marker has no complete authenticated stream');
   const marker=closed(decode(await smallFile(directory,MARKER),MARKER_BYTES,'completion marker'),['profile','journalId','headerSha256','lastCipherSha256','logSha256','logBytes','records','authentication']);
   const fields=Object.fromEntries(Object.entries(marker).filter(([k])=>k!=='authentication'));
   if(marker.profile!==COMPLETE||marker.journalId!==header.journalId||marker.headerSha256!==sha(prefix)||marker.lastCipherSha256!==previous||marker.logSha256!==logSha256
    ||marker.logBytes!==size||marker.records!==sequence||typeof marker.authentication!=='string'||!/^[a-f0-9]{32}$/.test(marker.authentication)||!HEX.test(marker.logSha256))fail('completion integrity differs');
   verifyTag(key,header,0xffffffff,encode(['rag-recovery-journal/completion/v2',fields],MARKER_BYTES),Buffer.from(marker.authentication,'hex'));
   completion=freeze({sequence:terminal.sequence,metadata:terminal.metadata});
  }else if(names.has(TEMPORARY))await smallFile(directory,TEMPORARY);
  const summary=freeze({events,records:sequence,bytes:size,authenticatedBytes,truncated,complete:Boolean(completion),failed:terminal?.kind==='failed',lastCipherSha256:previous,logSha256});
  return {header,summary,...(completion?{completion}:{})};
 }finally{key?.fill(0);await io('inspection close',()=>handle.close());}
}

export async function inspectRecoveryJournalV2(options){
 const o=capture(options,['directory','key','keyRef'],['directory','key','keyRef']),key=keyOf(o.key,o.keyRef);
 if(typeof o.directory!=='string'||!path.isAbsolute(o.directory))fail('requires an absolute private directory');
 const directory=path.resolve(o.directory);
 try{const iterator=scan(directory,key,o.keyRef);let next;do{next=await iterator.next();}while(!next.done);
  const handle=freeze(next.value);admitted.set(handle,{directory,key,keyRef:o.keyRef,...next.value});return handle;
 }catch(error){key.fill(0);throw safe(error);}
}
export async function* iterateRecoveryJournalEventsV2(handle){
 const state=admitted.get(handle);if(!state)fail('requires an issued inspection handle');
 yield* scan(state.directory,state.key,state.keyRef,state);
}
