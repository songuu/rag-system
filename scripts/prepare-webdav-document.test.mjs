import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,readFile,open} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {parseArguments,runWebDavPreparation} from './prepare-webdav-document.mjs';
import {createWebDavFixture} from './plan-webdav-sync.mjs';
import {coordinatePdfFixture,scanPdfFixture} from '../src/lib/rag/citations/fixtures/coordinate-pdf.mjs';
const {observeWebDavCollection}=await import('../src/lib/documents/webdav-connector.ts');
const {canonicalJson}=await import('../src/lib/rag/eval/canonical-json.ts');
const directory=()=>mkdtemp(path.join(os.tmpdir(),'webdav-preparation-')),execute=promisify(execFile);
const bytes=Buffer.from('Synthetic WebDAV text evidence.\n'.padEnd(42,'x'));
const bodyResponse=()=>new Response(bytes,{headers:{'content-type':'text/plain; charset=utf-8',etag:'"fixture-v1"','content-length':'42'}});
function fixtureEnvironment(){const {config:c}=createWebDavFixture();return {RAG_WEBDAV_ORIGIN:c.source.origin,RAG_WEBDAV_COLLECTION_PATH:c.source.collectionPath,
  RAG_WEBDAV_CONNECTOR_ID:c.source.connectorId,RAG_WEBDAV_READER_ID:c.source.readerId,RAG_TENANT_ID:c.source.scope.tenantId,RAG_CORPUS_ID:c.source.scope.corpusId,WEBDAV_USERNAME:c.username,WEBDAV_PASSWORD:c.password};}

test('WebDAV preparation CLI requires paired configured read/observation/href and accepts no secrets/endpoints',()=>{
  for(const args of [['--execute-read'],['--provider','configured'],['--observation','old.json'],['--href','/kb/a.txt'],['--url','https://evil.example'],['--password','PRIVATE'],['--provider','configured','--execute-read','--observation','old.json']])
    assert.throws(()=>parseArguments(['--output','receipt.json',...args]));
});

test('actual default fixture CLI emits a deterministic metadata-only real preparation receipt',async()=>{
  const dir=await directory(),output=path.join(dir,'fixture.json');
  await execute(process.execPath,['scripts/prepare-webdav-document.mjs','--output',output],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin',WEBDAV_PASSWORD:'PRIVATE_ENV'},timeout:15000});
  const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.status,'completed');assert.equal(report.receipt.sourceBytes,42);
  assert.equal(report.receipt.schemaVersion,'webdav-preparation/v1');assert.match(report.receipt.chunkHash,/^sha256:[a-f0-9]{64}$/);
  assert.equal(report.receipt.etagMatched,true);assert.equal(report.receipt.byteLengthMatched,true);assert.equal(report.queueDispatched,false);
  assert.ok(!JSON.stringify(report).includes('Synthetic WebDAV text'));assert.ok(!JSON.stringify(report).includes('PRIVATE_ENV'));
  const options=parseArguments(['--output',path.join(dir,'stable.json')]);
  const pending=runWebDavPreparation(options,{env:new Proxy({},{get(){throw new Error('FIXTURE_MUST_NOT_READ_SOURCE_CREDENTIALS');}})});
  options.provider='configured';options.executeRead=true;options.observation='missing';options.href='https://evil.example/a';
  assert.equal((await pending).receipt.chunkHash,report.receipt.chunkHash);
});

test('configured CLI pins source inputs, verifies local observation and preserves output on reuse/failure',async()=>{
  const dir=await directory(),f=createWebDavFixture(),snapshot=path.join(dir,'observation.json'),output=path.join(dir,'receipt.json');
  await writeFile(snapshot,JSON.stringify(await observeWebDavCollection(f.config,{fetch:f.fetcher})));
  const env=fixtureEnvironment(),args=['--provider','configured','--execute-read','--observation',snapshot,'--href','/kb/example.txt'];let calls=0;
  const options=parseArguments([...args,'--output',output]),pending=runWebDavPreparation(options,{env,fetch:async(url,init)=>{
    calls++;assert.equal(String(url),'https://fixture.example.test/kb/example.txt');assert.equal(init.headers['If-Match'],'"fixture-v1"');return bodyResponse();
  }});env.RAG_WEBDAV_ORIGIN='https://evil.example';env.WEBDAV_PASSWORD='PRIVATE_CHANGED';options.observation='PRIVATE_MISSING';options.href='/elsewhere/a.txt';
  assert.equal((await pending).status,'completed');assert.equal(calls,1);
  const original=await readFile(output,'utf8');await assert.rejects(runWebDavPreparation(parseArguments([...args,'--output',output]),{env:fixtureEnvironment()}),e=>e.code==='WEBDAV_OUTPUT_EXISTS');assert.equal(await readFile(output,'utf8'),original);
  const failed=path.join(dir,'failed.json');await assert.rejects(runWebDavPreparation(parseArguments([...args,'--output',failed]),{env:fixtureEnvironment(),fetch:async()=>new Response('PRIVATE_BODY',{status:412})}),e=>e.code==='WEBDAV_DOCUMENT_CHANGED');
  const failure=JSON.parse(await readFile(failed,'utf8'));assert.equal(failure.receipt,null);assert.equal(failure.checkpointAdvanced,false);assert.ok(!JSON.stringify(failure).includes('PRIVATE_BODY'));
});

test('invalid/oversized input and pre-aborted CLI calls do not read a remote document',async()=>{
  const dir=await directory(),snapshot=path.join(dir,'snapshot.json');
  const args=['--provider','configured','--execute-read','--observation',snapshot,'--href','/kb/example.txt'];
  for(const [name,value] of [['json',Buffer.from('PRIVATE_JSON')],['utf8',Buffer.from([0xff])],['large',Buffer.alloc(1024*1024+1)]]){
    await writeFile(snapshot,value);const output=path.join(dir,name+'.json');let calls=0;
    await assert.rejects(runWebDavPreparation(parseArguments([...args,'--output',output]),{env:fixtureEnvironment(),fetch:async()=>{calls++;return bodyResponse();}}),e=>e.code==='WEBDAV_INPUT_INVALID');
    assert.equal(calls,0);const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.receipt,null);assert.ok(!JSON.stringify(report).includes('PRIVATE_JSON'));
  }
  const controller=new AbortController();controller.abort('PRIVATE_ABORT');
  await assert.rejects(runWebDavPreparation(parseArguments(['--output',path.join(dir,'cancelled.json')]),{signal:controller.signal}),e=>e.code==='WEBDAV_PREPARATION_CANCELLED');
});

test('WebDAV preparation preserves written evidence after sync or partial-write failure',async(t)=>{
  const dir=await directory(),probe=await open(path.join(dir,'probe'),'wx'),prototype=Object.getPrototypeOf(probe);await probe.close();
  const syncOutput=path.join(dir,'sync.json');t.mock.method(prototype,'sync',async()=>{throw new Error('PRIVATE_SYNC');});
  try{await assert.rejects(runWebDavPreparation(parseArguments(['--output',syncOutput])),e=>e.code==='WEBDAV_OUTPUT_FAILED');
    const report=JSON.parse(await readFile(syncOutput,'utf8'));assert.equal(report.status,'completed');assert.ok(report.receipt.chunkHash);
  }finally{t.mock.restoreAll();}
  const partialOutput=path.join(dir,'partial.json');let writes=0;
  t.mock.method(prototype,'writeFile',async function(){writes++;await this.write('PARTIAL_FIXTURE');throw new Error('PRIVATE_WRITE');});
  try{await assert.rejects(runWebDavPreparation(parseArguments(['--output',partialOutput])),e=>e.code==='WEBDAV_OUTPUT_FAILED');
    assert.equal(writes,1);assert.equal(await readFile(partialOutput,'utf8'),'PARTIAL_FIXTURE');
  }finally{t.mock.restoreAll();}
});

test('actual --all fixture CLI produces a complete batch manifest and fixes mode before IO',async()=>{
  const dir=await directory(),output=path.join(dir,'batch.json');
  await execute(process.execPath,['scripts/prepare-webdav-document.mjs','--all','--output',output],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin'},timeout:15000});
  const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.receipt.schemaVersion,'webdav-batch-preparation/v1');assert.equal(report.receipt.fileCount,1);assert.equal(report.receipt.sourceBytes,42);
  assert.deepEqual(report.receipt.unreadCollectionHrefs,['/kb/sub/']);assert.equal(report.receipt.queueDispatched,false);
  const options=parseArguments(['--all','--output',path.join(dir,'stable.json')]),pending=runWebDavPreparation(options);options.all=false;
  assert.equal((await pending).receipt.manifestDigest,report.receipt.manifestDigest);
  assert.throws(()=>parseArguments(['--provider','configured','--execute-read','--all','--observation','o.json','--href','/kb/a.txt','--output','r.json']));
  await assert.rejects(runWebDavPreparation({...parseArguments(['--output',path.join(dir,'bad.json')]),all:'true'}),e=>e.code==='WEBDAV_ARGUMENT_INVALID');
});

test('configured --all prepares the full observed file set and preserves typed aggregate-limit failures',async()=>{
  const dir=await directory(),f=createWebDavFixture(),snapshot=path.join(dir,'snapshot.json');
  const observation=await observeWebDavCollection(f.config,{fetch:f.fetcher});await writeFile(snapshot,JSON.stringify(observation));
  const args=['--all','--provider','configured','--execute-read','--observation',snapshot];let calls=0;
  const success=await runWebDavPreparation(parseArguments([...args,'--output',path.join(dir,'ok.json')]),{env:fixtureEnvironment(),fetch:async()=>{calls++;return bodyResponse();}});
  assert.equal(success.receipt.fileCount,1);assert.equal(calls,1);
  const file=observation.entries.find(x=>x.kind==='file');observation.entries=Array.from({length:65},(_,i)=>({...file,href:'/kb/file-'+i+'.txt'})).sort((a,b)=>a.href<b.href?-1:a.href>b.href?1:0);
  const {digest:ignored,...base}=observation;void ignored;observation.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');
  await writeFile(snapshot,JSON.stringify(observation));const failed=path.join(dir,'limit.json');calls=0;
  await assert.rejects(runWebDavPreparation(parseArguments([...args,'--output',failed]),{env:fixtureEnvironment(),fetch:async()=>{calls++;return bodyResponse();}}),e=>e.code==='WEBDAV_BATCH_LIMIT');
  const report=JSON.parse(await readFile(failed,'utf8'));assert.equal(calls,0);assert.equal(report.receipt,null);assert.equal(report.error.code,'WEBDAV_BATCH_LIMIT');
});

test('configured PDF CLI uses real T06 and records null receipt when a scan requires OCR',async()=>{
  const saved=Object.fromEntries(['RAG_DOCUMENT_PARSER','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'].map(key=>[key,process.env[key]]));
  Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});
  try{
    const dir=await directory(),f=createWebDavFixture();
    for(const [name,pdf,error] of [['native',coordinatePdfFixture(),null],['scan',scanPdfFixture(20),'WEBDAV_PREPARATION_OCR_REQUIRED']]){
      const snapshot=path.join(dir,name+'-observation.json'),output=path.join(dir,name+'.json');
      const observation=await observeWebDavCollection(f.config,{fetch:f.fetcher});
      const file=observation.entries.find(x=>x.kind==='file');file.href='/kb/'+name+'.pdf';file.contentLength=pdf.length;
      observation.entries.sort((a,b)=>a.href<b.href?-1:a.href>b.href?1:0);
      const {digest:ignored,...base}=observation;void ignored;observation.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');
      await writeFile(snapshot,JSON.stringify(observation));let calls=0;
      const pending=runWebDavPreparation(parseArguments(['--provider','configured','--execute-read','--observation',snapshot,'--href',file.href,'--output',output]),{
        env:fixtureEnvironment(),fetch:async(url,init)=>{calls++;assert.equal(new URL(url).pathname,file.href);assert.equal(init.headers.Accept,'application/pdf');
          return new Response(pdf,{headers:{'content-type':'application/pdf',etag:file.etag,'content-length':String(pdf.length)}});}
      });
      if(error)await assert.rejects(pending,e=>e.code===error);else await pending;
      assert.equal(calls,1);const report=JSON.parse(await readFile(output,'utf8'));
      assert.equal(report.queueDispatched,false);assert.equal(report.checkpointAdvanced,false);
      if(error){assert.equal(report.status,'failed');assert.equal(report.receipt,null);assert.equal(report.error.code,error);}
      else{assert.equal(report.status,'completed');assert.equal(report.receipt.sourceByteHash,'sha256:'+createHash('sha256').update(pdf).digest('hex'));
        assert.equal(report.receipt.documentVersion,report.receipt.sourceByteHash);assert.equal(report.receipt.chunkCount,1);assert.equal(report.receipt.ocrState,'not-needed');}
    }
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});

test('delta CLI pairs --delta/--previous and is exclusive with --all and --href',()=>{
  const base=['--output','receipt.json'];
  for(const args of [['--delta'],['--previous','old.json'],['--delta','--previous','old.json','--all'],['--delta','--previous','old.json','--href','/kb/a.txt']])
    assert.throws(()=>parseArguments([...base,...args]),e=>e.code==='WEBDAV_ARGUMENT_INVALID');
  const options=parseArguments([...base,'--delta','--previous','old.json']);assert.equal(options.delta,true);assert.equal(options.previous,'old.json');
});

test('actual fixture delta CLI emits an empty metadata-only selection with a local completed observation report',async()=>{
  const dir=await directory(),f=createWebDavFixture(),previous=path.join(dir,'previous.json'),output=path.join(dir,'delta.json');
  await writeFile(previous,JSON.stringify({schemaVersion:'webdav-sync-report/v1',status:'completed',observation:await observeWebDavCollection(f.config,{fetch:f.fetcher})}));
  await execute(process.execPath,['scripts/prepare-webdav-document.mjs','--delta','--previous',previous,'--output',output],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin'},timeout:15000});
  const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.status,'completed');assert.equal(report.receipt.schemaVersion,'webdav-delta-preparation/v1');
  assert.equal(report.receipt.fileCount,0);assert.equal(report.receipt.contentVerification,'no-selected-files');assert.equal(report.receipt.unchangedMetadataHrefs.length,2);
  assert.equal(report.receipt.baselinePreparationVerified,false);assert.equal(report.checkpointAdvanced,false);
  const options=parseArguments(['--delta','--previous',previous,'--output',path.join(dir,'pinned.json')]);
  const pending=runWebDavPreparation(options,{env:new Proxy({},{get(){throw new Error('FIXTURE_SOURCE_ENV_READ');}})});options.delta=false;options.previous='PRIVATE_MISSING';
  assert.equal((await pending).receipt.manifestDigest,report.receipt.manifestDigest);
});

test('configured delta CLI reads changed files only and refuses invalid baseline before GET',async()=>{
  const dir=await directory(),f=createWebDavFixture(),old=await observeWebDavCollection(f.config,{fetch:f.fetcher}),current=structuredClone(old);
  const file=current.entries.find(x=>x.kind==='file');file.etag='"fixture-v2"';const {digest:ignored,...base}=current;void ignored;current.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');
  const previous=path.join(dir,'previous.json'),snapshot=path.join(dir,'current.json');await writeFile(previous,JSON.stringify(old));await writeFile(snapshot,JSON.stringify(current));
  const args=['--provider','configured','--execute-read','--delta','--previous',previous,'--observation',snapshot];let calls=0;
  const report=await runWebDavPreparation(parseArguments([...args,'--output',path.join(dir,'delta.json')]),{env:fixtureEnvironment(),fetch:async(url,init)=>{
    calls++;assert.equal(new URL(url).pathname,file.href);assert.equal(init.headers['If-Match'],'"fixture-v2"');return new Response(bytes,{headers:{'content-type':'text/plain',etag:'"fixture-v2"','content-length':String(bytes.length)}});
  }});
  assert.equal(calls,1);assert.equal(report.receipt.fileCount,1);assert.deepEqual(report.receipt.changedHrefs,[file.href]);assert.equal(report.receipt.queueDispatched,false);
  await writeFile(previous,'PRIVATE_INVALID_BASELINE');calls=0;const output=path.join(dir,'failed.json');
  await assert.rejects(runWebDavPreparation(parseArguments([...args,'--output',output]),{env:fixtureEnvironment(),fetch:async()=>{calls++;return bodyResponse();}}),e=>e.code==='WEBDAV_INPUT_INVALID');
  assert.equal(calls,0);const failed=JSON.parse(await readFile(output,'utf8'));assert.equal(failed.receipt,null);assert.equal(failed.error.code,'WEBDAV_INPUT_INVALID');assert.ok(!JSON.stringify(failed).includes('PRIVATE_'));
});
