import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,readFile,writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { parseArguments,runConfluencePlan } from './plan-confluence-sync.mjs';
const execute=promisify(execFile);
test('configured reads require an explicit flag and no URL or credential is accepted on the command line',()=>{
  assert.throws(()=>parseArguments(['--provider','configured','--output','x.json']));
  assert.throws(()=>parseArguments(['--execute-read','--output','x.json']));
  for(const flag of ['--url','--api-token','--publish'])assert.throws(()=>parseArguments([flag,'PRIVATE_VALUE','--output','x.json']));
});
test('actual default CLI runs only a synthetic fixture and prior observations produce no dispatch or checkpoint',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'confluence-plan-')),first=path.join(directory,'first.json'),second=path.join(directory,'second.json');
  const result=await execute(process.execPath,['scripts/plan-confluence-sync.mjs','--output',first],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',CONFLUENCE_API_TOKEN:'PRIVATE_ENV_SECRET'},timeout:10000});
  assert.equal(result.stderr,'');const report=JSON.parse(await readFile(first,'utf8'));
  assert.equal(report.provider,'fixture');assert.equal(report.plan.added.length,2);assert.equal(report.productionCapable,false);
  assert.ok(!JSON.stringify(report).includes('PRIVATE_ENV_SECRET'));assert.ok(!result.stdout.includes('Synthetic page'));
  const next=await runConfluencePlan(parseArguments(['--output',second,'--previous',first]));
  assert.equal(next.plan.unchanged.length,2);assert.equal(next.plan.checkpointAdvanced,false);assert.equal(next.queueDispatched,false);
});
test('output is reserved before any configured read and cannot overwrite existing user files',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'confluence-plan-')),filename=path.join(directory,'existing.json');
  await writeFile(filename,'USER_DATA');let calls=0;
  await assert.rejects(runConfluencePlan(parseArguments(['--provider','configured','--execute-read','--output',filename]),{fetch:async()=>{calls++;throw new Error('should not fetch');}}),e=>e.code==='CONFLUENCE_OUTPUT_EXISTS');
  assert.equal(await readFile(filename,'utf8'),'USER_DATA');assert.equal(calls,0);
});
test('programmatic runner cannot bypass explicit configured-read admission',async()=>{
  let calls=0;
  await assert.rejects(runConfluencePlan({provider:'configured',output:'unused.json',executeRead:false},{fetch:async()=>{calls++;throw new Error('should not fetch');}}),e=>e.code==='CONFLUENCE_ARGUMENT_INVALID');
  assert.equal(calls,0);
});
const configuredEnv=()=>({RAG_CONFLUENCE_ORIGIN:'https://demo.atlassian.net',RAG_CONFLUENCE_SPACE_ID:'123',RAG_CONFLUENCE_CONNECTOR_ID:'reader',RAG_CONFLUENCE_READER_ID:'reader-v1',RAG_TENANT_ID:'tenant',RAG_CORPUS_ID:'corpus',CONFLUENCE_EMAIL:'reader@example.test',CONFLUENCE_API_TOKEN:'fixture-token'});
test('options cannot switch a fixture run to configured reads after the first await',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'confluence-plan-')),output=path.join(directory,'immutable-options.json');
  const options=parseArguments(['--output',output]);let calls=0;
  const pending=runConfluencePlan(options,{env:configuredEnv(),fetch:async()=>{calls++;return Response.json({results:[]});}});
  options.provider='configured';
  const report=await pending;assert.equal(report.provider,'fixture');assert.equal(calls,0);
});
test('configured environment and credential bindings are captured before output reservation awaits',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'confluence-plan-')),output=path.join(directory,'immutable-env.json');
  const env=configuredEnv(),seen=[];
  const pending=runConfluencePlan(parseArguments(['--provider','configured','--execute-read','--output',output]),{env,fetch:async(url,init)=>{seen.push(init.headers.Authorization);return Response.json({results:[]});}});
  env.RAG_CORPUS_ID='changed';env.CONFLUENCE_API_TOKEN='changed-token';
  const report=await pending;assert.equal(report.observation.source.scope.corpusId,'corpus');
  assert.ok(seen.every(header=>header==='Basic '+Buffer.from('reader@example.test:fixture-token').toString('base64')));
});
test('invalid baseline creates only a failed receipt and performs no network read',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'confluence-plan-')),previous=path.join(directory,'bad.json'),output=path.join(directory,'failed.json');
  await writeFile(previous,'{"PRIVATE_INPUT":"never forward"}');let calls=0;
  await assert.rejects(runConfluencePlan(parseArguments(['--provider','configured','--execute-read','--output',output,'--previous',previous]),{fetch:async()=>{calls++;throw new Error('PRIVATE_REMOTE_BODY');}}));
  const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.status,'failed');assert.equal(report.plan,null);assert.equal(calls,0);
  assert.ok(!JSON.stringify(report).includes('PRIVATE_'));
});
