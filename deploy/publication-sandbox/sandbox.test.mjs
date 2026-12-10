import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {lstatSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
function probe(fail){
 const parent=realpathSync(tmpdir()),directory=mkdtempSync(join(parent,'rag-sandbox-unit-'));
 try{
 // ROOT follows import.meta.url. An exact module copy keeps allocation and
 // cleanup away from sandboxes legitimately owned by parallel drills.
 const copy=join(directory,'sandbox.mjs');
 writeFileSync(copy,readFileSync(new URL('./sandbox.mjs',import.meta.url)),{flag:'wx'});
 const sandboxUrl=pathToFileURL(copy).href;
 const fake=`import {writeFileSync} from 'node:fs';export function execFileSync(program,args,options){if(options.timeout!==60000)throw Error('Missing bounded subprocess timeout');if(program==='whoami')return 'S-1-5-21-1234';if(program==='openssl'){if(${fail})throw Error('Synthetic openssl failure');for(const option of ['-out','-keyout'])writeFileSync(args[args.indexOf(option)+1],'synthetic certificate',{flag:'wx'});}if(program==='docker'&&args.includes('port'))return '127.0.0.1:55123';return '';}`;
 const code=`import assert from 'node:assert/strict';import {registerHooks} from 'node:module';import {readdirSync,existsSync} from 'node:fs';registerHooks({resolve(s,c,n){if(s==='node:child_process'&&c.parentURL===${JSON.stringify(sandboxUrl)})return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(${JSON.stringify(fake)})};return n(s,c);}});const root=new URL('./runtime/',${JSON.stringify(sandboxUrl)}),before=new Set(existsSync(root)?readdirSync(root):[]);const m=await import(${JSON.stringify(sandboxUrl)});if(${fail}){assert.throws(()=>m.createSandbox());assert.deepEqual(existsSync(root)?readdirSync(root).filter(id=>!before.has(id)):[],[]);}else{const id=m.createSandbox();try{assert.throws(()=>m.readSandboxConfig(id));const c=m.readSandboxConfig(id,{bootstrap:true});assert.equal(c.database,'publication_sandbox');assert.equal(c.id,id);m.writeConnectionFiles(c);assert.equal(m.readSandboxConfig(id).database,'publication_sandbox');assert.throws(()=>m.readSandboxConfig(id,{bootstrap:true}));}finally{m.destroySandbox(id,'destroy:'+id);}}`;
 execFileSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:15000});
 }finally{
  const target=realpathSync(directory);
  assert.equal(dirname(target),parent);assert.match(basename(target),/^rag-sandbox-unit-[A-Za-z0-9]+$/);
  assert.equal(lstatSync(directory).isSymbolicLink(),false);
  rmSync(target,{recursive:true,force:false});
 }
}
test('fresh bootstrap is explicit; initialized configs never fall back to a bootstrap database',()=>assert.doesNotThrow(()=>probe(false)));
test('failed allocation removes its own private directory before returning an ID',()=>assert.doesNotThrow(()=>probe(true)));
