import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,readFile,open} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {parseArguments,runS3Plan,createS3Fixture} from './plan-s3-sync.mjs';
const directory=()=>mkdtemp(path.join(os.tmpdir(),'s3-plan-')),execute=promisify(execFile);
const {observeS3Prefix}=await import('../src/lib/documents/s3-connector.ts');
function environment(){const c=createS3Fixture().config;return {RAG_S3_BUCKET:c.source.bucket,RAG_S3_REGION:c.source.region,RAG_S3_PREFIX:c.source.prefix,RAG_S3_EXPECTED_BUCKET_OWNER:c.source.expectedBucketOwner,RAG_S3_CONNECTOR_ID:c.source.connectorId,RAG_S3_READER_ID:c.source.readerId,RAG_TENANT_ID:c.source.scope.tenantId,RAG_CORPUS_ID:c.source.scope.corpusId,AWS_ACCESS_KEY_ID:c.accessKeyId,AWS_SECRET_ACCESS_KEY:c.secretAccessKey};}

test('S3 CLI requires explicit paired configured/read and accepts no endpoint, credential or method arguments',()=>{
  for(const args of [['--execute-read'],['--provider','configured'],['--url','https://evil.example'],['--bucket','other'],['--secret','PRIVATE'],['--method','PUT'],['--provider','fixture','--execute-read']])
    assert.throws(()=>parseArguments(['--output','report.json',...args]),e=>e.code==='S3_ARGUMENT_INVALID');
});

test('actual fixture CLI emits stable metadata-only first and unchanged reports without source env or network',async()=>{
  const dir=await directory(),first=path.join(dir,'first.json'),second=path.join(dir,'second.json');
  await execute(process.execPath,['scripts/plan-s3-sync.mjs','--output',first],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',AWS_SECRET_ACCESS_KEY:'PRIVATE_ENV'},timeout:15000});
  const a=JSON.parse(await readFile(first,'utf8'));assert.equal(a.status,'completed');assert.equal(a.plan.added.length,2);assert.equal(a.observation.contentVerification,'not-read');assert.ok(!JSON.stringify(a).includes('PRIVATE_'));
  const options=parseArguments(['--previous',first,'--output',second]);const pending=runS3Plan(options,{env:new Proxy({},{get(){throw new Error('FIXTURE_ENV_READ');}})});options.provider='configured';options.previous='PRIVATE_MISSING';
  const b=await pending;assert.equal(b.observation.digest,a.observation.digest);assert.equal(b.plan.unchangedMetadata.length,2);assert.equal(b.plan.added.length,0);assert.equal(b.checkpointAdvanced,false);
  await assert.rejects(runS3Plan(parseArguments(['--output',first])),e=>e.code==='S3_OUTPUT_EXISTS');assert.equal(await readFile(first,'utf8'),JSON.stringify(a,null,2)+'\n');
});

test('configured CLI snapshots source, preserves typed HTTP failure and records null observation/plan',async()=>{
  const dir=await directory(),output=path.join(dir,'ok.json'),fixture=createS3Fixture(),env=environment();let calls=0;
  const pending=runS3Plan(parseArguments(['--provider','configured','--execute-read','--output',output]),{env,fetch:async(...args)=>{calls++;return fixture.fetcher(...args);}});
  env.RAG_S3_BUCKET='other-bucket';env.AWS_SECRET_ACCESS_KEY='PRIVATE_CHANGED';assert.equal((await pending).observation.source.bucket,fixture.config.source.bucket);assert.equal(calls,2);
  const failed=path.join(dir,'failed.json');calls=0;await assert.rejects(runS3Plan(parseArguments(['--provider','configured','--execute-read','--output',failed]),{env:environment(),fetch:async()=>{calls++;return new Response('PRIVATE_BODY',{status:403});}}),e=>e.code==='S3_FORBIDDEN');
  const report=JSON.parse(await readFile(failed,'utf8'));assert.equal(calls,1);assert.equal(report.observation,null);assert.equal(report.plan,null);assert.equal(report.queueDispatched,false);assert.ok(!JSON.stringify(report).includes('PRIVATE_'));
});

test('invalid/oversized/foreign previous and pre-cancellation perform no S3 request',async()=>{
  const dir=await directory(),previous=path.join(dir,'previous.json');
  const foreign=createS3Fixture();foreign.config.source.readerId='other';const observation=await observeS3Prefix(foreign.config,{fetch:foreign.fetcher});
  for(const [name,bytes] of [['json','PRIVATE_JSON'],['utf8',Buffer.from([0xff])],['size',Buffer.alloc(1024*1024+1)],['foreign',JSON.stringify(observation)]]){
    await writeFile(previous,bytes);const output=path.join(dir,name+'.json');let calls=0;
    await assert.rejects(runS3Plan(parseArguments(['--provider','configured','--execute-read','--previous',previous,'--output',output]),{env:environment(),fetch:async()=>{calls++;return new Response('PRIVATE');}}),e=>e.code==='S3_PREVIOUS_INVALID');assert.equal(calls,0);assert.equal(JSON.parse(await readFile(output,'utf8')).observation,null);
  }
  const controller=new AbortController();controller.abort('PRIVATE_ABORT');await assert.rejects(runS3Plan(parseArguments(['--output',path.join(dir,'abort.json')]),{signal:controller.signal}),e=>e.code==='S3_CANCELLED');
});

test('S3 CLI does not rewrite evidence after sync or partial-write failure',async(t)=>{
  const dir=await directory(),probe=await open(path.join(dir,'probe'),'wx'),prototype=Object.getPrototypeOf(probe);await probe.close();
  const output=path.join(dir,'sync.json');t.mock.method(prototype,'sync',async()=>{throw new Error('PRIVATE_SYNC');});
  try{await assert.rejects(runS3Plan(parseArguments(['--output',output])),e=>e.code==='S3_OUTPUT_FAILED');assert.equal(JSON.parse(await readFile(output,'utf8')).status,'completed');}finally{t.mock.restoreAll();}
  let writes=0;const partial=path.join(dir,'partial.json');t.mock.method(prototype,'writeFile',async function(){writes++;await this.write('PARTIAL');throw new Error('PRIVATE_WRITE');});
  try{await assert.rejects(runS3Plan(parseArguments(['--output',partial])),e=>e.code==='S3_OUTPUT_FAILED');assert.equal(writes,1);assert.equal(await readFile(partial,'utf8'),'PARTIAL');}finally{t.mock.restoreAll();}
});

test('fixture never probes instance metadata even when SDK auto defaults and external endpoints are inherited',async()=>{
  const dir=await directory(),output=path.join(dir,'no-network.json');
  const code=`import assert from 'node:assert/strict';import http from 'node:http';import https from 'node:https';import {syncBuiltinESMExports} from 'node:module';
    let attempts=0;const deny=()=>{attempts++;throw new Error('UNEXPECTED_NETWORK');};http.request=deny;http.get=deny;https.request=deny;https.get=deny;globalThis.fetch=deny;syncBuiltinESMExports();
    const {runS3Plan,parseArguments}=await import(${JSON.stringify(new URL('./plan-s3-sync.mjs',import.meta.url).href)});
    const report=await runS3Plan(parseArguments(['--output',${JSON.stringify(output)}]));assert.equal(report.status,'completed');assert.equal(attempts,0);`;
  const probeEnv={...process.env,NODE_NO_WARNINGS:'1',AWS_DEFAULTS_MODE:'auto',AWS_CONFIG_FILE:path.join(dir,'absent-config'),AWS_SHARED_CREDENTIALS_FILE:path.join(dir,'absent-credentials'),
    AWS_EC2_METADATA_SERVICE_ENDPOINT:'http://198.51.100.19:8123',AWS_ENDPOINT_URL_S3:'https://unexpected.example'};
  for(const key of ['AWS_RETRY_MODE','AWS_EXECUTION_ENV','AWS_EC2_METADATA_DISABLED'])delete probeEnv[key];
  await execute(process.execPath,['--input-type=module','-e',code],{cwd:process.cwd(),env:probeEnv,timeout:15000});
});
