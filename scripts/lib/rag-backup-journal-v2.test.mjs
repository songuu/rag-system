import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,appendFile,truncate,rm,lstat,realpath,symlink} from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {createRecoveryJournalV2,inspectRecoveryJournalV2,iterateRecoveryJournalEventsV2,RECOVERY_JOURNAL_V2_LIMITS} from './rag-backup-journal-v2.mjs';

const key=Buffer.alloc(32,29),keyRef='secret-store/journal-test/v2',archiveDigest='sha256:'+'a'.repeat(64);
const restoreId='restore-'+randomBytes(8).toString('hex'),namespace='rag_restore_'+randomBytes(8).toString('hex');
async function local(t){
 const base=await realpath(tmpdir()),root=await mkdtemp(path.join(base,'codex-v2-journal-')),closers=[];
 t.after(async()=>{for(const close of closers)await close().catch(()=>{});assert.equal(path.dirname(await realpath(root)),base);assert.ok(path.basename(root).startsWith('codex-v2-journal-'));assert.equal((await lstat(root)).isSymbolicLink(),false);await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
 return {root,closers};
}
async function fixture(t,options={}){
 const {root,closers}=await local(t),directory=path.join(root,'journal');
 const writer=await createRecoveryJournalV2({directory,key,keyRef,restoreId,archiveDigest,namespace,...options});closers.push(()=>writer.fail({cleanup:true}));
 return {root,directory,writer};
}
const inspect=(f,options={})=>inspectRecoveryJournalV2({directory:f.directory,key,keyRef,...options});
async function records(handle){const out=[];for await(const record of iterateRecoveryJournalEventsV2(handle))out.push(record);return out;}
async function crashed(t,events=[{action:'planned',id:1},{action:'ack',id:1}]){
 const {root}=await local(t),directory=path.join(root,'journal');
 const moduleUrl=pathToFileURL(path.resolve('scripts/lib/rag-backup-journal-v2.mjs')).href;
 const result=spawnSync(process.execPath,['--input-type=module','-e',"import {readFileSync} from 'node:fs';const o=JSON.parse(readFileSync(0,'utf8'));const {moduleUrl,events,key:hex,...options}=o;const {createRecoveryJournalV2}=await import(moduleUrl);const w=await createRecoveryJournalV2({...options,key:Buffer.from(hex,'hex')});for(const e of events)await w.append(e);process.exit(0);"],{
  input:JSON.stringify({moduleUrl,directory,key:key.toString('hex'),keyRef,restoreId,archiveDigest,namespace,events}),encoding:'utf8',windowsHide:true,timeout:30000,
 });
 assert.equal(result.status,0,result.stderr);return {root,directory};
}
function frames(bytes){const start=12+bytes.readUInt32BE(8)+16,result=[];let at=start;while(at<bytes.length){const length=bytes.readUInt32BE(at);result.push({start:at,end:at+4+length});at+=4+length;}return {start,frames:result};}

test('concurrent append is serialized and acknowledged only after durable sequence order',async t=>{
 const f=await fixture(t),events=Array.from({length:12},(_,index)=>({action:index%2?'ack':'planned',index}));
 const acks=await Promise.all(events.map(e=>f.writer.append(e)));assert.deepEqual(acks.map(a=>a.sequence),events.map((_,i)=>i+1));
 await f.writer.complete({resources:6,productionActivated:false});
 const h=await inspect(f);assert.equal(h.header.restoreId,restoreId);assert.equal(Object.isFrozen(h),true);assert.equal(h.summary.events,12);assert.equal(h.summary.records,13);assert.equal(h.summary.complete,true);assert.equal(h.summary.truncated,false);
 assert.deepEqual(h.completion.metadata,{productionActivated:false,resources:6});
 const read=await records(h);assert.deepEqual(read.slice(0,12).map(r=>r.value),events);assert.equal(read.at(-1).kind,'complete');
 await assert.rejects(records({...h}),/issued|handle/i);await assert.rejects(f.writer.append({action:'late'}));
});

test('crash prefixes and truncated final frames remain inspectable but never complete',async t=>{
 const f=await crashed(t),before=await inspect(f);assert.equal(before.summary.events,2);assert.equal(before.summary.complete,false);assert.equal(before.completion,undefined);
 const filename=path.join(f.directory,'recovery-v2.log'),bytes=await readFile(filename);await truncate(filename,bytes.length-3);
 const h=await inspect(f);assert.equal(h.summary.events,1);assert.equal(h.summary.truncated,true);assert.equal(h.summary.complete,false);assert.equal((await records(h)).length,1);
 await appendFile(filename,Buffer.from([1]));await assert.rejects(records(h),/changed|integrity/i);
});

test('failure records close the stream without granting completion or reopening',async t=>{
 const f=await fixture(t);await f.writer.append({action:'planned',resource:'new-id'});await f.writer.fail({stage:'create',outcome:'unknown'});
 const h=await inspect(f);assert.equal(h.summary.failed,true);assert.equal(h.summary.complete,false);assert.equal((await records(h)).at(-1).kind,'failed');
 await assert.rejects(f.writer.append({action:'retry'}));await assert.rejects(f.writer.complete({}));
 await assert.rejects(lstat(path.join(f.directory,'complete-journal-v2.json')),e=>e.code==='ENOENT');
});

test('wrong key, header fields and authenticated frame tags are rejected',async t=>{
 for(const mode of ['key','header','tag']){
  const f=await crashed(t);
  if(mode!=='key'){const filename=path.join(f.directory,'recovery-v2.log'),bytes=await readFile(filename);bytes[mode==='header'?20:bytes.length-1]^=1;await writeFile(filename,bytes);}
  await assert.rejects(inspect(f,{key:mode==='key'?Buffer.alloc(32,7):key}),/authenticat|header|integrity/i);
 }
});

test('deleted duplicated reordered and cross-journal frames fail sequence or hash authentication',async t=>{
 for(const mode of ['delete','duplicate','reorder','cross']){
  const f=await crashed(t,[{action:'planned',index:1},{action:'ack',index:1},{action:'verified',index:1}]);
  const filename=path.join(f.directory,'recovery-v2.log'),bytes=await readFile(filename),shape=frames(bytes),parts=shape.frames.map(frame=>bytes.subarray(frame.start,frame.end));
  if(mode==='delete')parts.splice(1,1);
  if(mode==='duplicate')parts.splice(1,0,parts[0]);
  if(mode==='reorder')[parts[0],parts[1]]=[parts[1],parts[0]];
  if(mode==='cross'){const other=await crashed(t,[{action:'planned',index:1},{action:'ack',index:1},{action:'verified',index:1}]);const otherBytes=await readFile(path.join(other.directory,'recovery-v2.log')),otherShape=frames(otherBytes);parts[1]=otherBytes.subarray(otherShape.frames[1].start,otherShape.frames[1].end);}
  await writeFile(filename,Buffer.concat([bytes.subarray(0,shape.start),...parts]));await assert.rejects(inspect(f),/sequence|chain|authenticat|integrity/i);
 }
});

test('completion marker binds the complete file and its removal cannot invent success',async t=>{
 const f=await fixture(t);await f.writer.append({action:'done'});await f.writer.complete({ok:true});
 const marker=path.join(f.directory,'complete-journal-v2.json'),original=await readFile(marker,'utf8'),value=JSON.parse(original);value.logSha256='b'.repeat(64);await writeFile(marker,JSON.stringify(value));
 await assert.rejects(inspect(f),/completion|integrity/i);
 const forged=JSON.parse(original);forged.authentication='0'.repeat(32);await writeFile(marker,JSON.stringify(forged));await assert.rejects(inspect(f),/authenticat/i);await rm(marker);
 const h=await inspect(f);assert.equal(h.summary.complete,false);assert.equal(h.completion,undefined);assert.equal((await records(h)).at(-1).kind,'complete');
});

test('event and queue budgets only decrease and a rejected append cannot later complete',async t=>{
 const root=await local(t);
 for(const limits of [{events:RECOVERY_JOURNAL_V2_LIMITS.events+1},{recordBytes:RECOVERY_JOURNAL_V2_LIMITS.recordBytes+1},{bogus:1}])await assert.rejects(createRecoveryJournalV2({directory:path.join(root.root,randomBytes(4).toString('hex')),key,keyRef,restoreId,archiveDigest,namespace,limits}),/limit|budget/i);
 const f=await fixture(t,{limits:{events:2}});await f.writer.append({step:1});await f.writer.append({step:2});await assert.rejects(f.writer.append({step:3}),/budget|capacity/i);await assert.rejects(f.writer.complete({}));
 const g=await fixture(t,{limits:{recordBytes:128}});await assert.rejects(g.writer.append({message:'x'.repeat(1024)}),/budget|capacity/i);await assert.rejects(g.writer.complete({}));
 const bytes=await fixture(t,{limits:{totalBytes:8192,recordBytes:4096}});await bytes.writer.append({message:'x'.repeat(2800)});await assert.rejects(bytes.writer.append({message:'x'.repeat(2800)}),/budget/i);await assert.rejects(bytes.writer.complete({}));
 const q=await fixture(t,{limits:{pendingEvents:2}});const queued=await Promise.allSettled(Array.from({length:8},(_,n)=>q.writer.append({n})));assert.ok(queued.some(r=>r.status==='rejected'));await assert.rejects(q.writer.complete({}));
});

test('long sequential streams keep only bounded journal counters and lazy records',async t=>{
 const f=await fixture(t);for(let i=0;i<1024;i++)await f.writer.append({action:i%2?'ack':'planned',sequence:i,count:32,digest:'c'.repeat(64)});
 await f.writer.complete({events:1024});const h=await inspect(f);assert.equal(h.summary.events,1024);assert.equal(h.events,undefined);
 let count=0;for await(const r of iterateRecoveryJournalEventsV2(h)){assert.equal(r.sequence,++count);}assert.equal(count,1025);
});

test('fsync failure cannot acknowledge a mutation plan or publish completion',async t=>{
 const original=fsPromises.open;let logSyncs=0;
 fsPromises.open=async(...args)=>{const h=await original(...args);if(path.basename(args[0])==='recovery-v2.log'&&args[1]==='ax'){const sync=h.sync;h.sync=async()=>{if(++logSyncs===2)throw new Error('RAG v2 recovery journal PRIVATE_STORAGE_SECRET');return sync.call(h);};}return h;};syncBuiltinESMExports();
 let f;try{f=await fixture(t);await assert.rejects(f.writer.append({action:'planned'}),e=>!e.message.includes('PRIVATE_STORAGE_SECRET'));await assert.rejects(f.writer.complete({}));}
 finally{fsPromises.open=original;syncBuiltinESMExports();}
 assert.equal(logSyncs,2);await assert.rejects(lstat(path.join(f.directory,'complete-journal-v2.json')),e=>e.code==='ENOENT');
 assert.equal((await inspect(f)).summary.complete,false);
});

test('log or marker close failure never creates an accepted completion marker',async t=>{
 for(const target of ['recovery-v2.log','complete-journal-v2.pending']){
  const original=fsPromises.open;let observed=false;
  fsPromises.open=async(...args)=>{const h=await original(...args);if(path.basename(args[0])===target&&['ax','wx'].includes(args[1])){const close=h.close;h.close=async()=>{await close.call(h);observed=true;throw new Error('synthetic close failure');};}return h;};syncBuiltinESMExports();
  let f;try{f=await fixture(t);await f.writer.append({action:'planned'});await assert.rejects(f.writer.complete({}));}
  finally{fsPromises.open=original;syncBuiltinESMExports();}
  assert.equal(observed,true);await assert.rejects(lstat(path.join(f.directory,'complete-journal-v2.json')),e=>e.code==='ENOENT');assert.equal((await inspect(f)).summary.complete,false);
 }
});

test('credentials getters symlinks extra files and changed opaque handles fail closed',async t=>{
 let accessed=false;const f=await fixture(t),event=Object.defineProperty({},'password',{enumerable:true,get(){accessed=true;return 'PRIVATE';}});
 await assert.rejects(f.writer.append(event));assert.equal(accessed,false);await assert.rejects(f.writer.complete({}));
 const g=await fixture(t);await g.writer.append({safe:true});await g.writer.fail({stage:'test'});await writeFile(path.join(g.directory,'unexpected.bin'),'extra');await assert.rejects(inspect(g),/file|inventory/i);await rm(path.join(g.directory,'unexpected.bin'));
 const alias=path.join(g.root,'alias');await symlink(g.directory,alias,'junction');await assert.rejects(inspect(g,{directory:alias}),/symbolic|path/i);
 const h=await inspect(g);await assert.rejects(records({...h}),/issued|handle/i);
});
