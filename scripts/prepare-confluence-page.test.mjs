import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { parseArguments, runConfluencePreparation } from './prepare-confluence-page.mjs';
import { createConfluenceFixture } from './plan-confluence-sync.mjs';
const { observeConfluenceSpace } = await import('../src/lib/documents/confluence-connector.ts');
const execute = promisify(execFile);
const directory = () => mkdtemp(path.join(os.tmpdir(), 'confluence-preparation-'));

test('offline arguments require both local inputs and accept no remote provider or secret', () => {
  for (const args of [['--page','page.json'],['--observation','snapshot.json'],['--provider','configured'],['--api-token','PRIVATE']])
    assert.throws(() => parseArguments(['--output','result.json',...args]));
});

test('actual fixture CLI writes a metadata-only deterministic preparation receipt', async () => {
  const dir = await directory(), output = path.join(dir, 'fixture.json');
  const result = await execute(process.execPath, ['scripts/prepare-confluence-page.mjs','--output',output], {
    cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin',CONFLUENCE_API_TOKEN:'PRIVATE_ENV'},timeout:15000 });
  const report = JSON.parse(await readFile(output,'utf8'));
  assert.equal(result.stderr,'');assert.equal(report.status,'completed');assert.equal(report.input,'fixture');
  assert.equal(report.receipt.queueDispatched,false);assert.equal(report.receipt.knowledgeRevisionVerified,false);
  assert.match(report.receipt.chunkHash,/^sha256:[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(report).includes('Synthetic connector validation'));assert.ok(!JSON.stringify(report).includes('PRIVATE_ENV'));
  const second = await runConfluencePreparation(parseArguments(['--output',path.join(dir,'second.json')]));
  assert.equal(second.receipt.chunkHash,report.receipt.chunkHash);
});

test('local page must match observation and failed receipt contains no input text', async () => {
  const dir=await directory(),f=createConfluenceFixture();
  const observation=await observeConfluenceSpace(f.config,{fetch:f.fetcher});
  const snapshot=path.join(dir,'observation.json'),page=path.join(dir,'page.json'),output=path.join(dir,'receipt.json');
  await writeFile(snapshot,JSON.stringify(observation));await writeFile(page,JSON.stringify(f.pages[0]));
  const ok=await runConfluencePreparation(parseArguments(['--output',output,'--observation',snapshot,'--page',page]));
  assert.equal(ok.input,'local');assert.equal(ok.receipt.observationDigest,observation.digest);
  f.pages[0].body.atlas_doc_format.value='PRIVATE_BODY';await writeFile(page,JSON.stringify(f.pages[0]));
  const failed=path.join(dir,'failed.json');
  await assert.rejects(runConfluencePreparation(parseArguments(['--output',failed,'--observation',snapshot,'--page',page])));
  const failure=JSON.parse(await readFile(failed,'utf8'));assert.equal(failure.status,'failed');assert.equal(failure.receipt,null);
  assert.ok(!JSON.stringify(failure).includes('PRIVATE_BODY'));
});

test('output cannot overwrite files; argument mutations after call cannot switch inputs', async () => {
  const dir=await directory(),existing=path.join(dir,'existing.json');await writeFile(existing,'USER_DATA');
  await assert.rejects(runConfluencePreparation(parseArguments(['--output',existing])),e=>e.code==='CONFLUENCE_OUTPUT_EXISTS');
  assert.equal(await readFile(existing,'utf8'),'USER_DATA');
  const options=parseArguments(['--output',path.join(dir,'stable.json')]),saved=globalThis.fetch;
  globalThis.fetch=async()=>{throw new Error('UNEXPECTED_NETWORK');};
  try { const pending=runConfluencePreparation(options);options.page='missing.json';options.observation='missing.json';
    const report=await pending;assert.equal(report.input,'fixture'); }
  finally { globalThis.fetch=saved; }
});

test('actual --all fixture CLI emits complete metadata-only batch manifest',async()=>{
  const dir=await directory(),output=path.join(dir,'batch.json');
  await execute(process.execPath,['scripts/prepare-confluence-page.mjs','--all','--output',output],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin'},timeout:15000});
  const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.receipt.schemaVersion,'confluence-batch-preparation/v1');
  assert.equal(report.receipt.pageCount,2);assert.match(report.receipt.manifestDigest,/^sha256:[a-f0-9]{64}$/);
  assert.equal(report.queueDispatched,false);assert.ok(!JSON.stringify(report).includes('Synthetic connector validation'));
});

test('--all local arrays require full coverage and failed receipts contain no partial manifest',async()=>{
  const dir=await directory(),f=createConfluenceFixture(),snapshot=path.join(dir,'snapshot.json'),pages=path.join(dir,'pages.json');
  await writeFile(snapshot,JSON.stringify(await observeConfluenceSpace(f.config,{fetch:f.fetcher})));await writeFile(pages,JSON.stringify(f.pages));
  const ok=await runConfluencePreparation(parseArguments(['--all','--output',path.join(dir,'ok.json'),'--observation',snapshot,'--page',pages]));
  assert.equal(ok.receipt.pageCount,2);await writeFile(pages,JSON.stringify(f.pages.slice(0,1)));
  const output=path.join(dir,'failed-batch.json');
  await assert.rejects(runConfluencePreparation(parseArguments(['--all','--output',output,'--observation',snapshot,'--page',pages])));
  const failed=JSON.parse(await readFile(output,'utf8'));assert.equal(failed.status,'failed');assert.equal(failed.receipt,null);
});

test('batch mode is validated and captured before any filesystem await',async()=>{
  const dir=await directory();
  await assert.rejects(runConfluencePreparation({output:path.join(dir,'invalid.json'),all:'true'}));
  for(const all of [true,false]){
    const options=parseArguments([...(all?['--all']:[]),'--output',path.join(dir,String(all)+'.json')]);
    const pending=runConfluencePreparation(options);options.all=!all;
    const report=await pending;assert.equal(report.receipt.schemaVersion,all?'confluence-batch-preparation/v1':'confluence-preparation/v1');
  }
});

test('delta arguments require an explicit baseline and cannot mix all/single modes',()=>{
  for(const args of [['--delta'],['--previous','old.json'],['--all','--delta','--previous','old.json'],['--delta','--previous','old.json','--delta']])
    assert.throws(()=>parseArguments(['--output','result.json',...args]));
  assert.equal(parseArguments(['--delta','--previous','old.json','--output','result.json']).delta,true);
});

test('delta validates programmatic modes and bounded baseline files before returning any receipt',async()=>{
  const dir=await directory();
  for(const options of [{delta:'true',previous:'old.json'},{delta:true,previous:4},{delta:true,all:true,previous:'old.json'}])
    await assert.rejects(runConfluencePreparation({...options,output:path.join(dir,'invalid.json')}),e=>e.code==='CONFLUENCE_ARGUMENT_INVALID');
  for(const [name,bytes] of [['large',Buffer.alloc(1024*1024+1,65)],['utf8',Buffer.from([0xff])],['json',Buffer.from('PRIVATE_BASELINE')]]){
    const previous=path.join(dir,name+'.json'),output=path.join(dir,name+'-failed.json');await writeFile(previous,bytes);
    await assert.rejects(runConfluencePreparation(parseArguments(['--delta','--previous',previous,'--output',output])),e=>e.code==='CONFLUENCE_INPUT_INVALID');
    const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.receipt,null);assert.equal(report.productionCapable,false);
    assert.ok(!JSON.stringify(report).includes('PRIVATE_BASELINE'));
  }
});

test('actual delta CLI prepares fixture additions and no-op observations without checkpoint claims',async()=>{
  const dir=await directory(),f=createConfluenceFixture(),previous=path.join(dir,'previous.json');
  await writeFile(previous,JSON.stringify(await observeConfluenceSpace(f.config,{fetch:async()=>Response.json({results:[]})})));
  const output=path.join(dir,'delta.json');
  await execute(process.execPath,['scripts/prepare-confluence-page.mjs','--delta','--previous',previous,'--output',output],
    {cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin'},timeout:15000});
  const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.receipt.schemaVersion,'confluence-delta-preparation/v1');
  assert.equal(report.receipt.pageCount,2);assert.equal(report.receipt.baselinePreparationVerified,false);assert.equal(report.checkpointAdvanced,false);
  await writeFile(previous,JSON.stringify(await observeConfluenceSpace(f.config,{fetch:f.fetcher})));
  const options=parseArguments(['--delta','--previous',previous,'--output',path.join(dir,'noop.json')]),pending=runConfluencePreparation(options);
  options.delta=false;options.all=true;options.previous='PRIVATE_MISSING_FILE';
  const noop=await pending;assert.equal(noop.receipt.pageCount,0);assert.equal(noop.receipt.configurationDigest,null);assert.deepEqual(noop.receipt.unchangedPageIds,['1','2']);
});

test('local delta arrays require exact modified coverage and preserve failed/null receipts and output protection',async()=>{
  const dir=await directory(),f=createConfluenceFixture(),previous=path.join(dir,'previous.json'),current=path.join(dir,'current.json'),pages=path.join(dir,'pages.json');
  const before=await observeConfluenceSpace(f.config,{fetch:f.fetcher});await writeFile(previous,JSON.stringify(before));
  f.pages[1].version.number=2;
  await writeFile(current,JSON.stringify(await observeConfluenceSpace(f.config,{fetch:f.fetcher})));await writeFile(pages,JSON.stringify([f.pages[1]]));
  const args=['--delta','--previous',previous,'--observation',current,'--page',pages],output=path.join(dir,'local.json');
  const result=await runConfluencePreparation(parseArguments([...args,'--output',output]));assert.deepEqual(result.receipt.pages.map(p=>p.pageId),['2']);
  const original=await readFile(output,'utf8');await assert.rejects(runConfluencePreparation(parseArguments([...args,'--output',output])),e=>e.code==='CONFLUENCE_OUTPUT_EXISTS');
  assert.equal(await readFile(output,'utf8'),original);
  await writeFile(pages,'[]');const failed=path.join(dir,'failed.json');
  await assert.rejects(runConfluencePreparation(parseArguments([...args,'--output',failed])));
  const receipt=JSON.parse(await readFile(failed,'utf8'));assert.equal(receipt.status,'failed');assert.equal(receipt.receipt,null);
});
