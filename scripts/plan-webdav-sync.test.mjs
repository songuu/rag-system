import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {parseArguments,runWebDavPlan,createWebDavFixture} from './plan-webdav-sync.mjs';
const {canonicalJson}=await import('../src/lib/rag/eval/canonical-json.ts');
const execute=promisify(execFile),directory=()=>mkdtemp(path.join(os.tmpdir(),'webdav-plan-'));
function fixtureEnvironment(){
  const {config}=createWebDavFixture();return {RAG_WEBDAV_ORIGIN:config.source.origin,RAG_WEBDAV_COLLECTION_PATH:config.source.collectionPath,
    RAG_WEBDAV_CONNECTOR_ID:config.source.connectorId,RAG_WEBDAV_READER_ID:config.source.readerId,RAG_TENANT_ID:config.source.scope.tenantId,
    RAG_CORPUS_ID:config.source.scope.corpusId,WEBDAV_USERNAME:config.username,WEBDAV_PASSWORD:config.password};
}

test('WebDAV CLI requires explicit read permission and rejects endpoint/credential arguments',()=>{
  for(const args of [['--provider','configured'],['--execute-read'],['--origin','https://evil.example'],['--password','PRIVATE'],['--provider','fixture','--provider','configured']])
    assert.throws(()=>parseArguments(['--output','report.json',...args]));
});

test('real WebDAV fixture CLI produces stable observation and metadata-only incremental plan',async()=>{
  const dir=await directory(),first=path.join(dir,'first.json'),second=path.join(dir,'second.json');
  await execute(process.execPath,['scripts/plan-webdav-sync.mjs','--output',first],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',WEBDAV_PASSWORD:'PRIVATE_ENV'},timeout:15000});
  const a=JSON.parse(await readFile(first,'utf8'));assert.equal(a.plan.added.length,2);assert.equal(a.observation.contentVerification,'not-read');
  const b=await runWebDavPlan(parseArguments(['--output',second,'--previous',first]));assert.equal(a.observation.digest,b.observation.digest);
  assert.equal(b.plan.unchangedMetadata.length,2);assert.equal(b.plan.added.length,0);assert.equal(b.checkpointAdvanced,false);
  assert.ok(!JSON.stringify(a).includes('PRIVATE_ENV'));assert.ok(!JSON.stringify(a).includes('fixture-only-token'));
});

test('WebDAV CLI pins mode/paths/environment before IO and protects existing outputs',async()=>{
  const dir=await directory(),output=path.join(dir,'fixture.json'),options=parseArguments(['--output',output]);
  const pending=runWebDavPlan(options);options.provider='configured';options.executeRead=true;options.previous='missing';
  const report=await pending;assert.equal(report.provider,'fixture');
  const original=await readFile(output,'utf8');await assert.rejects(runWebDavPlan(parseArguments(['--output',output])),e=>e.code==='WEBDAV_OUTPUT_EXISTS');assert.equal(await readFile(output,'utf8'),original);
  const f=createWebDavFixture(),env={RAG_WEBDAV_ORIGIN:f.config.source.origin,RAG_WEBDAV_COLLECTION_PATH:'/kb/',RAG_WEBDAV_CONNECTOR_ID:'fixture-webdav',
    RAG_WEBDAV_READER_ID:'fixture-reader-v1',RAG_TENANT_ID:'fixture-tenant',RAG_CORPUS_ID:'fixture-corpus',WEBDAV_USERNAME:f.config.username,WEBDAV_PASSWORD:f.config.password};
  let calls=0;const actual=runWebDavPlan(parseArguments(['--provider','configured','--execute-read','--output',path.join(dir,'configured.json')]),{env,fetch:async(url,init)=>{
    calls++;assert.equal(String(url),'https://fixture.example.test/kb/');return f.fetcher(url,init);
  }});env.RAG_WEBDAV_ORIGIN='https://evil.example';env.WEBDAV_PASSWORD='PRIVATE_MUTATION';assert.equal((await actual).status,'completed');assert.equal(calls,2);
});

test('bad/oversized baselines fail before a remote read and emit safe null observations/plans',async()=>{
  const dir=await directory();
  for(const [name,value] of [['invalid',Buffer.from('PRIVATE_BAD_JSON')],['large',Buffer.alloc(1024*1024+1)],['utf8',Buffer.from([0xff])]]){
    const previous=path.join(dir,name+'.json'),output=path.join(dir,name+'-report.json');await writeFile(previous,value);let calls=0;
    await assert.rejects(runWebDavPlan(parseArguments(['--provider','configured','--execute-read','--previous',previous,'--output',output]),
      {env:fixtureEnvironment(),fetch:async()=>{calls++;throw new Error('UNEXPECTED');}}),e=>e.code==='WEBDAV_PREVIOUS_INVALID');
    const report=JSON.parse(await readFile(output,'utf8'));assert.equal(calls,0);assert.equal(report.observation,null);assert.equal(report.plan,null);assert.equal(report.productionCapable,false);
    assert.ok(!JSON.stringify(report).includes('PRIVATE_BAD_JSON'));
  }
});

test('WebDAV CLI rejects programmatic authorization, foreign baselines and cancellation before network IO',async()=>{
  const dir=await directory();
  for(const patch of [{provider:'configured',executeRead:false},{provider:'fixture',executeRead:true},{provider:'configured',executeRead:'true'}])
    await assert.rejects(runWebDavPlan({...parseArguments(['--output',path.join(dir,'invalid.json')]),...patch}),e=>e.code==='WEBDAV_ARGUMENT_INVALID');
  const first=await runWebDavPlan(parseArguments(['--output',path.join(dir,'first.json')]));
  const observation=structuredClone(first.observation);observation.source.readerId='foreign-reader';
  const {digest:ignored,...base}=observation;void ignored;observation.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');
  const previous=path.join(dir,'foreign.json'),output=path.join(dir,'failed.json');await writeFile(previous,JSON.stringify(observation));let calls=0;
  await assert.rejects(runWebDavPlan(parseArguments(['--provider','configured','--execute-read','--previous',previous,'--output',output]),{env:fixtureEnvironment(),fetch:async()=>{calls++;throw new Error('UNEXPECTED');}}),e=>e.code==='WEBDAV_PREVIOUS_INVALID');assert.equal(calls,0);
  const controller=new AbortController();controller.abort('PRIVATE_ABORT');const cancelled=path.join(dir,'cancelled.json');
  await assert.rejects(runWebDavPlan(parseArguments(['--output',cancelled]),{signal:controller.signal}),e=>e.code==='WEBDAV_CANCELLED');
  const report=JSON.parse(await readFile(cancelled,'utf8'));assert.equal(report.observation,null);assert.ok(!JSON.stringify(report).includes('PRIVATE_ABORT'));
});
