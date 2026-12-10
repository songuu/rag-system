import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,readdir,rm,lstat,realpath,symlink} from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {createArchiveV2,admitArchiveV2,inspectArchiveV2,readArtifactV2,ARCHIVE_V2_LIMITS} from './rag-backup-archive-v2.mjs';

const key=Buffer.alloc(32,23),keyRef='secret-store/codec-tests/v2';
const limits={segmentBytes:32,artifactBytes:4096,totalBytes:8192,parts:128,manifestBytes:64*1024};
const stable=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const hash=b=>createHash('sha256').update(b).digest('hex');
const chunks=async function*(...parts){for(const p of parts)yield p;};
const collect=async source=>{const result=[];for await(const bytes of source)result.push(bytes);return Buffer.concat(result);};
async function local(t){
 const base=await realpath(tmpdir()),root=await mkdtemp(path.join(base,'codex-v2-codec-'));
 t.after(async()=>{assert.equal(path.dirname(await realpath(root)),base);assert.ok(path.basename(root).startsWith('codex-v2-codec-'));assert.equal((await lstat(root)).isSymbolicLink(),false);await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
 return root;
}
async function fixture(t,options={}){
 const root=await local(t),directory=path.join(root,'archive'),privateDirectory=path.join(root,'admitted');
 const writer=await createArchiveV2({directory,key,keyRef,limits,...options});
 return {root,directory,privateDirectory,writer};
}
const admit=(f,options={})=>admitArchiveV2({directory:f.directory,privateDirectory:f.privateDirectory,key,keyRef,limits,...options});
const partName=(id,ordinal)=>id+'.'+String(ordinal).padStart(5,'0')+'.bin';
const manifestAad=h=>Buffer.from(stable([h.format,h.backupId,h.createdAt,h.keyRef,'manifest','manifest',null,0]));
async function rewriteManifest(f,change,transform=value=>value){
 const marker=JSON.parse(await readFile(path.join(f.directory,'complete-v2.json'),'utf8'));
 const encoded=await readFile(path.join(f.directory,'manifest-v2.bin')),aad=manifestAad(marker);
 const d=createDecipheriv('aes-256-gcm',key,encoded.subarray(8,20));d.setAAD(aad);d.setAuthTag(encoded.subarray(-16));
 const manifest=JSON.parse(Buffer.concat([d.update(encoded.subarray(20,-16)),d.final()]).toString('utf8'));change(manifest);
 const plain=Buffer.from(transform(stable(manifest))),iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);c.setAAD(aad);
 const result=Buffer.concat([Buffer.from('RAGBAK02'),iv,c.update(plain),c.final(),c.getAuthTag()]);
 marker.manifest={plainBytes:plain.length,cipherBytes:result.length,cipherSha256:hash(result)};
 await writeFile(path.join(f.directory,'manifest-v2.bin'),result);await writeFile(path.join(f.directory,'complete-v2.json'),stable(marker));
}

test('v2 streams binary artifacts across independently authenticated segments and private admission',async t=>{
 const f=await fixture(t),bytes=randomBytes(117);
 const descriptor=await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{database:'fixture',systemIdentifier:'123'},source:chunks(bytes.subarray(0,3),bytes.subarray(3,39),bytes.subarray(39))});
 assert.equal(descriptor.parts.length,4);assert.deepEqual(descriptor.parts.map(p=>p.plainBytes),[32,32,32,21]);assert.equal(descriptor.plainSha256,hash(bytes));
 await f.writer.writeArtifact({artifactId:'resource-0001',kind:'resource',identity:{provider:'milvus',id:'123'},source:chunks(Buffer.from('row-one\nrow-two\n'))});
 const manifest=await f.writer.complete({scope:{tenantId:'test',corpusId:'test'},archiveComplete:true,productionActivated:false});
 assert.equal(manifest.format,'rag-consistent-backup/v2');assert.equal(manifest.artifacts.length,2);assert.equal(Object.isFrozen(manifest),true);
 const nonces=[];for(const part of descriptor.parts){const encrypted=await readFile(path.join(f.directory,partName('database',part.ordinal)));assert.equal(encrypted.subarray(0,8).toString(),'RAGBAK02');nonces.push(encrypted.subarray(8,20).toString('hex'));assert.equal(hash(encrypted),part.cipherSha256);}
 assert.equal(new Set(nonces).size,4);
 const handle=await admit(f);assert.deepEqual(inspectArchiveV2(handle),manifest);assert.deepEqual(await collect(readArtifactV2(handle,'database')),bytes);
 assert.deepEqual(await collect(readArtifactV2(handle,'resource-0001')),Buffer.from('row-one\nrow-two\n'));
 assert.throws(()=>inspectArchiveV2({...handle}),/handle|admission/i);
 await assert.rejects(collect(readArtifactV2(handle,'not-admitted')),/artifact/i);
});

test('empty artifacts have a single authenticated empty segment, never a missing file',async t=>{
 const f=await fixture(t),d=await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks()});
 assert.equal(d.plainBytes,0);assert.equal(d.parts.length,1);assert.equal(d.parts[0].cipherBytes,36);
 await f.writer.complete({});const h=await admit(f);assert.equal((await collect(readArtifactV2(h,'database'))).length,0);
});

test('wrong keys, modified tags and v1 magic fail before private admission is created',async t=>{
 for(const mode of ['key','tag','magic']){
  const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('protected'))});await f.writer.complete({});
  if(mode!=='key'){const name=path.join(f.directory,'manifest-v2.bin'),bytes=await readFile(name);bytes[mode==='tag'?bytes.length-1:0]^=1;await writeFile(name,bytes);}
  await assert.rejects(admit(f,{key:mode==='key'?Buffer.alloc(32,99):key}),/authenticat|integrity|profile/i);
  await assert.rejects(lstat(f.privateDirectory),e=>e.code==='ENOENT');
 }
});

test('same-key cross-backup part replacement still fails its bound AAD',async t=>{
 const first=await fixture(t),second=await fixture(t);
 for(const f of [first,second]){await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{database:'owned'},source:chunks(Buffer.from('same size data'))});await f.writer.complete({});}
 const replacement=await readFile(path.join(second.directory,partName('database',0)));await writeFile(path.join(first.directory,partName('database',0)),replacement);
 await rewriteManifest(first,m=>{m.artifacts[0].parts[0].cipherSha256=hash(replacement);});
 await assert.rejects(admit(first),/authenticat/i);
});

test('authenticated manifests cannot omit, duplicate, reorder or redirect segments',async t=>{
 for(const mode of ['omit','duplicate','reorder','path','count','total']){
  const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.alloc(70,6))});await f.writer.complete({});
  await rewriteManifest(f,m=>{const a=m.artifacts[0];if(mode==='omit')a.parts.pop();if(mode==='duplicate')a.parts[1]={...a.parts[0]};if(mode==='reorder')a.parts.reverse();if(mode==='path')a.parts[0].filename='../outside';if(mode==='count')a.parts[0].cipherBytes++;if(mode==='total')a.plainBytes++;});
  await assert.rejects(admit(f),/invalid|integrity|segment|manifest/i);
 }
});

test('extra or missing files and source symlinks are rejected',async t=>{
 for(const mode of ['extra','missing','symlink','source-directory']){
  const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('safe'))});await f.writer.complete({});
  if(mode==='extra')await writeFile(path.join(f.directory,'unlisted.bin'),'extra');
  if(mode==='missing')await rm(path.join(f.directory,partName('database',0)));
  if(mode==='symlink'){const outside=path.join(f.root,'outside.bin');await writeFile(outside,await readFile(path.join(f.directory,partName('database',0))));await rm(path.join(f.directory,partName('database',0)));await symlink(outside,path.join(f.directory,partName('database',0)));}
  let options={};if(mode==='source-directory'){const alias=path.join(f.root,'source-alias');await symlink(f.directory,alias,'junction');options={directory:alias};}
  await assert.rejects(admit(f,options),/file|symbolic|missing|integrity|path/i);
 }
});

test('authenticated malformed UTF-8 and duplicate JSON keys cannot create ambiguous manifests',async t=>{
 for(const mode of ['duplicate','utf8']){
  const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('x'))});await f.writer.complete({label:'UTF8MARK'});
  await rewriteManifest(f,()=>{},text=>{
   if(mode==='duplicate')return text.replace('"metadata":{"label":"UTF8MARK"}','"metadata":{},"metadata":{"label":"UTF8MARK"}');
   const bytes=Buffer.from(text);bytes[bytes.indexOf('UTF8MARK')]=255;return bytes;
  });
  await assert.rejects(admit(f),/UTF-8|canonical|manifest/i);
 }
});

test('only the authenticated private copy is read after admission, and later private corruption fails closed',async t=>{
 const f=await fixture(t),bytes=Buffer.from('owned snapshot');await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(bytes)});await f.writer.complete({});
 const h=await admit(f);await writeFile(path.join(f.directory,partName('database',0)),Buffer.alloc(36));
 assert.deepEqual(await collect(readArtifactV2(h,'database')),bytes);
 const privatePart=path.join(f.privateDirectory,partName('database',0)),corrupt=await readFile(privatePart);corrupt[21]^=1;await writeFile(privatePart,corrupt);
 await assert.rejects(collect(readArtifactV2(h,'database')),/integrity|authenticat/i);
});

test('failed or non-byte sources poison the writer and never publish completion',async t=>{
 for(const source of [chunks('not binary'),(async function*(){yield Buffer.from('partial');throw new Error('PRIVATE_SOURCE_SECRET');})(),
  (async function*(){throw new Error('RAG v2 archive PRIVATE_SOURCE_SECRET');})()]){
  const f=await fixture(t);await assert.rejects(f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source}),error=>!error.message.includes('PRIVATE_SOURCE_SECRET'));
  await assert.rejects(f.writer.complete({}),/failed|state/i);await assert.rejects(lstat(path.join(f.directory,'complete-v2.json')),e=>e.code==='ENOENT');
 }
});

test('limits may only decrease, apply cumulatively, and reserve the manifest segment',async t=>{
 const root=await local(t);
 for(const changed of [{segmentBytes:ARCHIVE_V2_LIMITS.segmentBytes+1},{parts:1},{bogus:1}])await assert.rejects(createArchiveV2({directory:path.join(root,randomBytes(4).toString('hex')),key,keyRef,limits:changed}),/limit|budget/i);
 for(const changed of [{artifactBytes:10},{totalBytes:10},{parts:2}]){
  const f=await fixture(t,{limits:{...limits,...changed}});await assert.rejects(f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.alloc(70))}),/budget|capacity/i);await assert.rejects(f.writer.complete({}));
 }
 const f=await fixture(t,{limits:{...limits,totalBytes:10}});await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.alloc(6))});
 await assert.rejects(f.writer.writeArtifact({artifactId:'another',kind:'resource',identity:{},source:chunks(Buffer.alloc(5))}),/budget|capacity/i);
});

test('completion rejects unfinished artifacts and all pending writes can still drain',async t=>{
 const f=await fixture(t);let resume;const barrier=new Promise(resolve=>{resume=resolve;});
 const running=f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:(async function*(){yield Buffer.from('partial');await barrier;yield Buffer.from('rest');})()});
 const rejected=assert.rejects(running);await new Promise(resolve=>setImmediate(resolve));
 await assert.rejects(f.writer.complete({}),/pending|unfinished/i);resume();await rejected;
 await assert.rejects(lstat(path.join(f.directory,'complete-v2.json')),e=>e.code==='ENOENT');
});

test('a completion-file close failure cannot publish an apparently complete archive',async t=>{
 const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('durable data'))});
 const original=fsPromises.open;let observed=false;
 fsPromises.open=async(...args)=>{
  const handle=await original(...args);
  if(path.dirname(args[0])===f.directory&&['complete-v2.json','complete-v2.pending'].includes(path.basename(args[0]))){
   const close=handle.close;handle.close=async()=>{await close.call(handle);observed=true;throw new Error('synthetic close failure');};
  }
  return handle;
 };syncBuiltinESMExports();
 try{await assert.rejects(f.writer.complete({}));}finally{fsPromises.open=original;syncBuiltinESMExports();}
 assert.equal(observed,true);await assert.rejects(lstat(path.join(f.directory,'complete-v2.json')),e=>e.code==='ENOENT');
});

test('writer accepts bounded concurrent artifacts without duplicate IDs or overlapping part names',async t=>{
 const f=await fixture(t);await Promise.all(['one','two','three','four'].map(artifactId=>f.writer.writeArtifact({artifactId,kind:'resource',identity:{id:artifactId},source:chunks(Buffer.alloc(65,artifactId.length))})));
 const m=await f.writer.complete({});assert.equal(m.artifacts.length,4);assert.equal(new Set(await readdir(f.directory)).size,15);
 const h=await admit(f);for(const a of m.artifacts)assert.equal((await collect(readArtifactV2(h,a.artifactId))).length,65);
});

test('metadata and identity reject getters, oversized values, traversal and credential fields',async t=>{
 for(const identity of [{password:'PRIVATE'}, {secret:'PRIVATE'}, {value:'x'.repeat(65537)},Object.defineProperty({},'value',{enumerable:true,get(){throw new Error('PRIVATE_GETTER');}})]){
  const f=await fixture(t);await assert.rejects(f.writer.writeArtifact({artifactId:'database',kind:'database',identity,source:chunks(Buffer.from('x'))}),error=>!error.message.includes('PRIVATE_GETTER'));
 }
 for(const artifactId of ['../escape','x/y','', 'x'.repeat(97)]){const f=await fixture(t);await assert.rejects(f.writer.writeArtifact({artifactId,kind:'resource',identity:{},source:chunks(Buffer.from('x'))}),/artifact|identity/i);}
 const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('x'))});await assert.rejects(f.writer.complete({secret:'do not publish'}),/credential|metadata/i);
});

test('input keys are captured and cannot be mutated during streaming',async t=>{
 const mutable=Buffer.from(key),f=await fixture(t,{key:mutable});mutable.fill(0);
 await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('immutable key'))});await f.writer.complete({});
 const h=await admit(f);assert.equal((await collect(readArtifactV2(h,'database'))).toString(),'immutable key');
});

test('native byte capture does not execute overridden byte view accessors',async t=>{
 const f=await fixture(t),bytes=Buffer.from('actual bytes');let accessed=false;
 for(const name of ['byteLength','byteOffset','buffer','length'])Object.defineProperty(bytes,name,{get(){accessed=true;throw new Error('PRIVATE_VIEW_GETTER');}});
 await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(bytes)});await f.writer.complete({});
 const h=await admit(f);assert.equal((await collect(readArtifactV2(h,'database'))).toString(),'actual bytes');assert.equal(accessed,false);
});

test('prepare durably freezes the manifest without publication and complete reuses its ciphertext',async t=>{
 const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('captured while pinned'))});
 const metadata={scope:{corpusId:'local'},count:1},manifest=await f.writer.prepare(metadata);
 assert.equal(Object.isFrozen(manifest),true);assert.equal(Object.isFrozen(manifest.metadata.scope),true);
 metadata.scope.corpusId='changed';assert.equal(manifest.metadata.scope.corpusId,'local');
 const encrypted=await readFile(path.join(f.directory,'manifest-v2.bin'));
 await assert.rejects(lstat(path.join(f.directory,'complete-v2.json')),e=>e.code==='ENOENT');
 await assert.rejects(admit(f),/file|read|operation/i);
 const completed=await f.writer.complete();assert.equal(completed,manifest);
 assert.deepEqual(await readFile(path.join(f.directory,'manifest-v2.bin')),encrypted);
 assert.deepEqual(inspectArchiveV2(await admit(f)),manifest);
});

test('prepared completion requires exactly the captured canonical metadata',async t=>{
 for(const changed of [false,true]){
  const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('pinned'))});
  const prepared=await f.writer.prepare({z:2,a:{count:1}}),cipher=await readFile(path.join(f.directory,'manifest-v2.bin'));
  if(changed){await assert.rejects(f.writer.complete({a:{count:2},z:2}),/metadata|prepared/i);await assert.rejects(f.writer.complete());await assert.rejects(lstat(path.join(f.directory,'complete-v2.json')),e=>e.code==='ENOENT');}
  else assert.equal(await f.writer.complete({a:{count:1},z:2}),prepared);
  assert.deepEqual(await readFile(path.join(f.directory,'manifest-v2.bin')),cipher);
 }
});

test('prepared writers cannot accept more artifacts or publish after an invalid transition',async t=>{
 const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('x'))});await f.writer.prepare({});
 await assert.rejects(f.writer.writeArtifact({artifactId:'late',kind:'resource',identity:{},source:chunks(Buffer.from('late'))}),/state|prepared/i);
 await assert.rejects(f.writer.complete({}),/state|failed|prepared/i);await assert.rejects(lstat(path.join(f.directory,'complete-v2.json')),e=>e.code==='ENOENT');
});

test('manifest fsync or close failures during prepare prevent all later completion',async t=>{
 for(const stage of ['sync','close']){
  const f=await fixture(t);await f.writer.writeArtifact({artifactId:'database',kind:'database',identity:{},source:chunks(Buffer.from('x'))});
  const original=fsPromises.open;let observed=false;
  fsPromises.open=async(...args)=>{
   const handle=await original(...args);
   if(path.dirname(args[0])===f.directory&&path.basename(args[0])==='manifest-v2.bin'){
    const method=handle[stage];handle[stage]=async(...values)=>{if(stage==='close')await method.apply(handle,values);observed=true;throw new Error('PRIVATE_MANIFEST_FAILURE');};
   }
   return handle;
  };syncBuiltinESMExports();
  try{await assert.rejects(f.writer.prepare({}),error=>!error.message.includes('PRIVATE_MANIFEST_FAILURE'));}finally{fsPromises.open=original;syncBuiltinESMExports();}
  assert.equal(observed,true);await assert.rejects(f.writer.complete({}));await assert.rejects(lstat(path.join(f.directory,'complete-v2.json')),e=>e.code==='ENOENT');
 }
});
