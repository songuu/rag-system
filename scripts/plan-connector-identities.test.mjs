import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,readFile,open} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {createConfluenceFixture} from './plan-confluence-sync.mjs';
import {createWebDavFixture} from './plan-webdav-sync.mjs';
import {createS3Fixture} from './plan-s3-sync.mjs';
import {parseArguments,runConnectorIdentityPlan} from './plan-connector-identities.mjs';
const {observeConfluenceSpace}=await import('../src/lib/documents/confluence-connector.ts');
const {observeWebDavCollection}=await import('../src/lib/documents/webdav-connector.ts');
const {observeS3Prefix}=await import('../src/lib/documents/s3-connector.ts');
const execute=promisify(execFile),directory=()=>mkdtemp(path.join(os.tmpdir(),'connector-identities-'));
const observations=await Promise.all([[createConfluenceFixture,observeConfluenceSpace],[createWebDavFixture,observeWebDavCollection],[createS3Fixture,observeS3Prefix]].map(async([create,observe])=>{const f=create();return observe(f.config,{fetch:f.fetcher});}));

test('identity CLI requires two local paths and rejects provider/network/credential or ambiguous flags',async()=>{
  for(const args of [[],['--observation','a.json'],['--output','r.json'],['--observation','a.json','--output','r.txt'],['--observation','a.json','--output','r.json','--execute-read'],['--observation','a.json','--output','r.json','--provider','configured'],['--observation','a.json','--output','r.json','--url','https://evil.test'],['--observation','a.json','--observation','b.json','--output','r.json']])assert.throws(()=>parseArguments(args),e=>e.code==='CONNECTOR_IDENTITY_ARGUMENT_INVALID');
  const dir=await directory();await assert.rejects(runConnectorIdentityPlan({observation:42,output:path.join(dir,'r.json')}),e=>e.code==='CONNECTOR_IDENTITY_ARGUMENT_INVALID');
  await assert.rejects(runConnectorIdentityPlan({observation:path.join(dir,'same.json'),output:path.join(dir,'same.json')}),e=>e.code==='CONNECTOR_IDENTITY_ARGUMENT_INVALID');
});

test('actual local CLI accepts raw observations and matching completed reports for every connector',async()=>{
  const dir=await directory();
  for(const [index,observation] of observations.entries()){
    const provider=['confluence','webdav','s3'][index],input=path.join(dir,provider+'.json'),output=path.join(dir,provider+'-identities.json');
    await writeFile(input,JSON.stringify({schemaVersion:provider+'-sync-report/v1',status:'completed',observation}));
    await execute(process.execPath,['scripts/plan-connector-identities.mjs','--observation',input,'--output',output],{cwd:process.cwd(),timeout:15000});
    const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.status,'completed');assert.equal(report.manifest.provider,provider);assert.equal(report.manifest.documentCount,index===0?2:1);assert.equal(report.manifest.mappingStatus,'unbound');assert.equal(report.checkpointAdvanced,false);
    await writeFile(input,JSON.stringify(observation));const options=parseArguments(['--observation',input,'--output',path.join(dir,provider+'-stable.json')]);
    const pending=runConnectorIdentityPlan(options);options.observation='PRIVATE_MISSING';options.output='PRIVATE_OUTPUT';assert.deepEqual((await pending).manifest,report.manifest);
  }
});

test('bad local inputs yield fixed null manifests without leaking file contents or accepting preparation reports',async()=>{
  const dir=await directory(),input=path.join(dir,'input.json');
  for(const [name,value,code] of [
    ['json','PRIVATE_BAD_JSON','CONNECTOR_IDENTITY_INPUT_INVALID'],['utf8',Buffer.from([255]),'CONNECTOR_IDENTITY_INPUT_INVALID'],['large',Buffer.alloc(1024*1024+1),'CONNECTOR_IDENTITY_INPUT_INVALID'],
    ['prepared',JSON.stringify({schemaVersion:'s3-preparation-report/v1',status:'completed',receipt:{secret:'PRIVATE_RECEIPT'}}),'CONNECTOR_IDENTITY_INVALID'],
    ['mismatched',JSON.stringify({schemaVersion:'s3-sync-report/v1',status:'completed',observation:observations[0]}),'CONNECTOR_IDENTITY_INPUT_INVALID'],
    ['failed',JSON.stringify({schemaVersion:'s3-sync-report/v1',status:'failed',observation:observations[2]}),'CONNECTOR_IDENTITY_INPUT_INVALID'],
  ]){
    await writeFile(input,value);const output=path.join(dir,name+'.json');await assert.rejects(runConnectorIdentityPlan({observation:input,output}),e=>e.code===code);
    const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.manifest,null);assert.equal(report.queueDispatched,false);assert.ok(!JSON.stringify(report).includes('PRIVATE_'));
  }
  await assert.rejects(runConnectorIdentityPlan({observation:dir,output:path.join(dir,'directory.json')}),e=>e.code==='CONNECTOR_IDENTITY_INPUT_INVALID');
});

test('pre-cancelled plans stay failed and existing outputs remain untouched',async()=>{
  const dir=await directory(),input=path.join(dir,'input.json'),output=path.join(dir,'cancel.json');await writeFile(input,JSON.stringify(observations[2]));const controller=new AbortController();controller.abort('PRIVATE_CANCEL');
  await assert.rejects(runConnectorIdentityPlan({observation:input,output},{signal:controller.signal}),e=>e.code==='CONNECTOR_IDENTITY_CANCELLED');assert.equal(JSON.parse(await readFile(output,'utf8')).manifest,null);
  const original=await readFile(output,'utf8');await assert.rejects(runConnectorIdentityPlan({observation:input,output}),e=>e.code==='CONNECTOR_IDENTITY_OUTPUT_EXISTS');assert.equal(await readFile(output,'utf8'),original);
});

test('fsync and partial-write failures never rewrite previously started evidence',async()=>{
  const dir=await directory(),input=path.join(dir,'input.json'),handle=await open(path.join(dir,'probe'),'w'),prototype=Object.getPrototypeOf(handle);await handle.close();await writeFile(input,JSON.stringify(observations[2]));
  const originalSync=prototype.sync,originalWrite=prototype.writeFile;
  try{
    prototype.sync=async()=>{throw Error('PRIVATE_SYNC');};const output=path.join(dir,'sync.json');await assert.rejects(runConnectorIdentityPlan({observation:input,output}),e=>e.code==='CONNECTOR_IDENTITY_OUTPUT_FAILED');assert.equal(JSON.parse(await readFile(output,'utf8')).status,'completed');
    prototype.sync=originalSync;prototype.writeFile=async function(){await originalWrite.call(this,'PARTIAL_EVIDENCE');throw Error('PRIVATE_WRITE');};const partial=path.join(dir,'partial.json');await assert.rejects(runConnectorIdentityPlan({observation:input,output:partial}),e=>e.code==='CONNECTOR_IDENTITY_OUTPUT_FAILED');assert.equal(await readFile(partial,'utf8'),'PARTIAL_EVIDENCE');
  }finally{prototype.sync=originalSync;prototype.writeFile=originalWrite;}
});

test('fresh-process identity CLI uses no HTTP, global fetch or source credentials',async()=>{
  const dir=await directory(),input=path.join(dir,'source.json'),output=path.join(dir,'identity.json');await writeFile(input,JSON.stringify(observations[2]));
  const code=`import assert from 'node:assert/strict';import http from 'node:http';import https from 'node:https';import {syncBuiltinESMExports} from 'node:module';let calls=0;const deny=()=>{calls++;throw Error('NETWORK_DENIED');};http.request=deny;http.get=deny;https.request=deny;https.get=deny;globalThis.fetch=deny;syncBuiltinESMExports();
    const sensitive=['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN','CONFLUENCE_API_TOKEN','WEBDAV_PASSWORD'];const env=process.env;process.env=new Proxy(env,{get(target,key){if(sensitive.includes(key))throw Error('CREDENTIAL_READ');return Reflect.get(target,key);}});
    const {runConnectorIdentityPlan}=await import(${JSON.stringify(new URL('./plan-connector-identities.mjs',import.meta.url).href)});const result=await runConnectorIdentityPlan({observation:${JSON.stringify(input)},output:${JSON.stringify(output)}});assert.equal(result.manifest.documentCount,1);assert.equal(calls,0);`;
  await execute(process.execPath,['--input-type=module','-e',code],{cwd:process.cwd(),env:{...process.env,AWS_DEFAULTS_MODE:'auto',AWS_ENDPOINT_URL_S3:'https://unexpected.test'},timeout:15000});
});
