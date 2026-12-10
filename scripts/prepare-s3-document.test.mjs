import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,readFile,open} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {parseArguments,runS3Preparation} from './prepare-s3-document.mjs';
import {createS3Fixture,runS3Plan} from './plan-s3-sync.mjs';
import {coordinatePdfFixture,scanPdfFixture} from '../src/lib/rag/citations/fixtures/coordinate-pdf.mjs';
const {observeS3Prefix}=await import('../src/lib/documents/s3-connector.ts');
const directory=()=>mkdtemp(path.join(os.tmpdir(),'s3-preparation-')),execute=promisify(execFile),bytes=Buffer.from('Synthetic S3 text evidence.\n'.padEnd(42,'x'));
const response=()=>new Response(bytes,{headers:{etag:'"fixture-v1"','content-type':'text/plain; charset=utf-8','content-length':'42'}});
function environment(){const c=createS3Fixture().config;return {RAG_S3_BUCKET:c.source.bucket,RAG_S3_REGION:c.source.region,RAG_S3_PREFIX:c.source.prefix,RAG_S3_EXPECTED_BUCKET_OWNER:c.source.expectedBucketOwner,RAG_S3_CONNECTOR_ID:c.source.connectorId,RAG_S3_READER_ID:c.source.readerId,RAG_TENANT_ID:c.source.scope.tenantId,RAG_CORPUS_ID:c.source.scope.corpusId,AWS_ACCESS_KEY_ID:c.accessKeyId,AWS_SECRET_ACCESS_KEY:c.secretAccessKey};}

test('S3 preparation CLI requires paired configured read/observation/key and accepts no arbitrary source or credentials',()=>{
  for(const args of [['--execute-read'],['--provider','configured'],['--observation','old.json'],['--key','kb/a.txt'],['--provider','configured','--execute-read','--observation','old.json'],['--url','https://evil.example'],['--secret','PRIVATE'],['--delta']])
    assert.throws(()=>parseArguments(['--output','receipt.json',...args]),e=>e.code==='S3_ARGUMENT_INVALID');
});

test('actual fixture CLI uses real deterministic preparation and cannot switch provider/options after first IO',async()=>{
  const dir=await directory(),output=path.join(dir,'first.json');
  await execute(process.execPath,['scripts/prepare-s3-document.mjs','--output',output],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin',AWS_SECRET_ACCESS_KEY:'PRIVATE_ENV'},timeout:15000});
  const first=JSON.parse(await readFile(output,'utf8'));assert.equal(first.status,'completed');assert.equal(first.receipt.schemaVersion,'s3-preparation/v1');assert.equal(first.receipt.sourceBytes,42);assert.match(first.receipt.chunkHash,/^sha256:[a-f0-9]{64}$/);assert.ok(!JSON.stringify(first).includes('Synthetic S3'));assert.ok(!JSON.stringify(first).includes('PRIVATE_'));
  const options=parseArguments(['--output',path.join(dir,'stable.json')]),pending=runS3Preparation(options,{env:new Proxy({},{get(){throw new Error('FIXTURE_ENV_READ');}})});options.provider='configured';options.observation='PRIVATE_MISSING';options.key='other/key';
  assert.deepEqual((await pending).receipt,first.receipt);await assert.rejects(runS3Preparation(parseArguments(['--output',output])),e=>e.code==='S3_OUTPUT_EXISTS');
});

test('configured preparation reads exactly one signed key, captures source env and records safe null receipts on failure',async()=>{
  const dir=await directory(),f=createS3Fixture(),snapshot=path.join(dir,'observation.json'),output=path.join(dir,'receipt.json');
  await writeFile(snapshot,JSON.stringify({schemaVersion:'s3-sync-report/v1',status:'completed',observation:await observeS3Prefix(f.config,{fetch:f.fetcher})}));
  const args=['--provider','configured','--execute-read','--observation',snapshot,'--key','kb/example.txt'];let calls=0;const env=environment();
  const pending=runS3Preparation(parseArguments([...args,'--output',output]),{env,fetch:async(url,init)=>{calls++;assert.equal(new URL(url).pathname,'/kb/example.txt');assert.equal(init.headers['if-match'],'"fixture-v1"');assert.equal(init.headers['x-amz-expected-bucket-owner'],'123456789012');return response();}});env.RAG_S3_BUCKET='other-bucket';env.AWS_SECRET_ACCESS_KEY='PRIVATE_CHANGED';
  assert.equal((await pending).status,'completed');assert.equal(calls,1);
  const failed=path.join(dir,'failed.json');await assert.rejects(runS3Preparation(parseArguments([...args,'--output',failed]),{env:environment(),fetch:async()=>new Response('PRIVATE_BODY',{status:412})}),e=>e.code==='S3_DOCUMENT_CHANGED');
  const report=JSON.parse(await readFile(failed,'utf8'));assert.equal(report.receipt,null);assert.equal(report.checkpointAdvanced,false);assert.ok(!JSON.stringify(report).includes('PRIVATE_'));
});

test('bad local input and pre-cancelled preparation do not issue a remote GET',async()=>{
  const dir=await directory(),snapshot=path.join(dir,'snapshot.json');
  for(const [name,content] of [['json','PRIVATE_JSON'],['utf8',Buffer.from([0xff])],['large',Buffer.alloc(1024*1024+1)]]){
    await writeFile(snapshot,content);let calls=0;const output=path.join(dir,name+'.json');
    await assert.rejects(runS3Preparation(parseArguments(['--provider','configured','--execute-read','--observation',snapshot,'--key','kb/example.txt','--output',output]),{env:environment(),fetch:async()=>{calls++;return response();}}),e=>e.code==='S3_INPUT_INVALID');assert.equal(calls,0);assert.equal(JSON.parse(await readFile(output,'utf8')).receipt,null);
  }
  const controller=new AbortController();controller.abort('PRIVATE_CANCEL');await assert.rejects(runS3Preparation(parseArguments(['--output',path.join(dir,'cancel.json')]),{signal:controller.signal}),e=>e.code==='S3_PREPARATION_CANCELLED');
});

test('S3 preparation preserves evidence on fsync and partial-write failures',async(t)=>{
  const dir=await directory(),probe=await open(path.join(dir,'probe'),'wx'),prototype=Object.getPrototypeOf(probe);await probe.close();
  const output=path.join(dir,'sync.json');t.mock.method(prototype,'sync',async()=>{throw new Error('PRIVATE_SYNC');});
  try{await assert.rejects(runS3Preparation(parseArguments(['--output',output])),e=>e.code==='S3_OUTPUT_FAILED');assert.equal(JSON.parse(await readFile(output,'utf8')).status,'completed');}finally{t.mock.restoreAll();}
  let writes=0;const partial=path.join(dir,'partial.json');t.mock.method(prototype,'writeFile',async function(){writes++;await this.write('PARTIAL');throw new Error('PRIVATE_WRITE');});
  try{await assert.rejects(runS3Preparation(parseArguments(['--output',partial])),e=>e.code==='S3_OUTPUT_FAILED');assert.equal(writes,1);assert.equal(await readFile(partial,'utf8'),'PARTIAL');}finally{t.mock.restoreAll();}
});

test('configured PDF CLI prepares native pages and preserves typed scan OCR failure without partial receipt',async()=>{
  const dir=await directory(),f=createS3Fixture(),saved=Object.fromEntries(['RAG_DOCUMENT_PARSER','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'].map(k=>[k,process.env[k]]));Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});
  try{for(const [name,body,error] of [['native',coordinatePdfFixture(),null],['scan',scanPdfFixture(20),'S3_PREPARATION_OCR_REQUIRED']]){
    const observed=await observeS3Prefix(f.config,{fetch:async()=>{const r=await f.fetcher();return new Response((await r.text()).replace('kb%2Fexample.txt','kb%2F'+name+'.pdf').replace('<Size>42</Size>','<Size>'+body.length+'</Size>'),{headers:{'content-type':'application/xml'}});}});
    const snapshot=path.join(dir,name+'-observation.json'),output=path.join(dir,name+'.json');await writeFile(snapshot,JSON.stringify(observed));
    const pending=runS3Preparation(parseArguments(['--provider','configured','--execute-read','--observation',snapshot,'--key','kb/'+name+'.pdf','--output',output]),{env:environment(),fetch:async()=>new Response(body,{headers:{etag:'"fixture-v1"','content-type':'application/pdf','content-length':String(body.length)}})});
    if(error)await assert.rejects(pending,e=>e.code===error);else await pending;
    const report=JSON.parse(await readFile(output,'utf8'));if(error){assert.equal(report.receipt,null);assert.equal(report.error.code,error);}else{assert.equal(report.receipt.sourceBytes,body.length);assert.equal(report.receipt.chunkCount,1);assert.equal(report.receipt.ocrState,'not-needed');}
  }}finally{for(const [k,v] of Object.entries(saved)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});

test('preparation fixture ignores auto SDK defaults and checksum env without any implicit network',async()=>{
  const dir=await directory(),output=path.join(dir,'tripwire.json');
  const code=`import assert from 'node:assert/strict';import http from 'node:http';import https from 'node:https';import {syncBuiltinESMExports} from 'node:module';let n=0;const deny=()=>{n++;throw new Error('NETWORK_DENIED');};http.request=deny;https.request=deny;http.get=deny;https.get=deny;globalThis.fetch=deny;syncBuiltinESMExports();
    const {runS3Preparation,parseArguments}=await import(${JSON.stringify(new URL('./prepare-s3-document.mjs',import.meta.url).href)});const report=await runS3Preparation(parseArguments(['--output',${JSON.stringify(output)}]));assert.equal(report.status,'completed');
    const batch=await runS3Preparation(parseArguments(['--all','--output',${JSON.stringify(output+'-all.json')}]));assert.equal(batch.receipt.objectCount,1);
    const {runS3Plan}=await import(${JSON.stringify(new URL('./plan-s3-sync.mjs',import.meta.url).href)});await runS3Plan({provider:'fixture',executeRead:false,output:${JSON.stringify(output+'-old.json')}});
    const delta=await runS3Preparation(parseArguments(['--delta','--previous',${JSON.stringify(output+'-old.json')},'--output',${JSON.stringify(output+'-delta.json')}]));assert.equal(delta.receipt.objectCount,0);assert.equal(n,0);`;
  const probeEnv={...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin',AWS_DEFAULTS_MODE:'auto',AWS_CONFIG_FILE:path.join(dir,'absent-config'),AWS_SHARED_CREDENTIALS_FILE:path.join(dir,'absent-credentials'),AWS_RESPONSE_CHECKSUM_VALIDATION:'WHEN_SUPPORTED',AWS_ENDPOINT_URL_S3:'https://unexpected.example'};for(const k of ['AWS_RETRY_MODE','AWS_EXECUTION_ENV','AWS_EC2_METADATA_DISABLED'])delete probeEnv[k];
  await execute(process.execPath,['--input-type=module','-e',code],{cwd:process.cwd(),env:probeEnv,timeout:15000});
});

test('actual --all CLI emits complete preparation manifest and captures mode before first IO',async()=>{
  const dir=await directory(),output=path.join(dir,'all.json');
  await execute(process.execPath,['scripts/prepare-s3-document.mjs','--all','--output',output],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin'},timeout:15000});
  const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.receipt.schemaVersion,'s3-batch-preparation/v1');assert.equal(report.receipt.objectCount,1);assert.equal(report.receipt.sourceBytes,42);assert.deepEqual(report.receipt.unreadPrefixKeys,['kb/sub/']);assert.equal(report.receipt.unreadPrefixMarkerKey,null);assert.equal(report.checkpointAdvanced,false);
  const options=parseArguments(['--all','--output',path.join(dir,'stable.json')]),pending=runS3Preparation(options,{env:new Proxy({},{get(){throw new Error('FIXTURE_SOURCE_ENV');}})});options.all=false;
  assert.equal((await pending).receipt.manifestDigest,report.receipt.manifestDigest);
  assert.throws(()=>parseArguments(['--all','--provider','configured','--execute-read','--observation','o.json','--key','kb/a.txt','--output','r.json']),e=>e.code==='S3_ARGUMENT_INVALID');
  await assert.rejects(runS3Preparation({...parseArguments(['--output',path.join(dir,'invalid.json')]),all:'true'}),e=>e.code==='S3_ARGUMENT_INVALID');
});

test('configured --all preserves typed aggregate limits and later-file null failure receipt',async()=>{
  const {createHash}=await import('node:crypto'),{canonicalJson}=await import('../src/lib/rag/eval/canonical-json.ts');
  const dir=await directory(),f=createS3Fixture(),snapshot=path.join(dir,'snapshot.json'),observation=await observeS3Prefix(f.config,{fetch:f.fetcher}),args=['--provider','configured','--execute-read','--all','--observation',snapshot];
  await writeFile(snapshot,JSON.stringify(observation));let calls=0;
  const report=await runS3Preparation(parseArguments([...args,'--output',path.join(dir,'ok.json')]),{env:environment(),fetch:async()=>{calls++;return response();}});assert.equal(report.receipt.objectCount,1);assert.equal(calls,1);
  const template=observation.entries.find(x=>x.kind==='object');
  const writeObjects=async count=>{observation.entries=Array.from({length:count},(_,i)=>({...template,key:'kb/file-'+String(i).padStart(3,'0')+'.txt'}));const {digest:ignored,...base}=observation;void ignored;observation.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');await writeFile(snapshot,JSON.stringify(observation));};
  await writeObjects(65);calls=0;const limited=path.join(dir,'limit.json');await assert.rejects(runS3Preparation(parseArguments([...args,'--output',limited]),{env:environment(),fetch:async()=>{calls++;return response();}}),e=>e.code==='S3_BATCH_LIMIT');assert.equal(calls,0);assert.equal(JSON.parse(await readFile(limited,'utf8')).receipt,null);
  await writeObjects(2);calls=0;const failed=path.join(dir,'failed-batch.json');await assert.rejects(runS3Preparation(parseArguments([...args,'--output',failed]),{env:environment(),fetch:async()=>++calls===2?new Response('PRIVATE_STALE',{status:412}):response()}),e=>e.code==='S3_DOCUMENT_CHANGED');assert.equal(calls,2);const failure=JSON.parse(await readFile(failed,'utf8'));assert.equal(failure.receipt,null);assert.equal(failure.error.code,'S3_DOCUMENT_CHANGED');assert.ok(!JSON.stringify(failure).includes('PRIVATE_'));
});

test('delta CLI requires a previous observation and excludes ambiguous all/key modes',async()=>{
  for(const args of [['--delta'],['--previous','old.json'],['--delta','--previous','old.json','--all'],['--delta','--previous','old.json','--key','kb/a.txt'],['--delta','--previous','old.json','--provider','configured','--execute-read'],['--delta','--delta','--previous','old.json']])
    assert.throws(()=>parseArguments(['--output','r.json',...args]),e=>e.code==='S3_ARGUMENT_INVALID');
  const dir=await directory();
  for(const extra of [{delta:'true',previous:'old.json'},{delta:true,previous:''},{delta:true,previous:42}])await assert.rejects(runS3Preparation({provider:'fixture',executeRead:false,output:path.join(dir,'bad.json'),...extra}),e=>e.code==='S3_ARGUMENT_INVALID');
  assert.equal(parseArguments(['--delta','--previous','old.json','--provider','configured','--execute-read','--observation','current.json','--output','r.json']).key,undefined);
});

test('actual delta CLI accepts an observation report, performs zero work for unchanged metadata and captures mode/paths',async()=>{
  const dir=await directory(),previous=path.join(dir,'old.json'),output=path.join(dir,'delta.json');
  const old=await runS3Plan({provider:'fixture',executeRead:false,output:previous});
  await execute(process.execPath,['scripts/prepare-s3-document.mjs','--delta','--previous',previous,'--output',output],{cwd:process.cwd(),env:{...process.env,NODE_NO_WARNINGS:'1',RAG_DOCUMENT_PARSER:'builtin'},timeout:15000});
  const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.receipt.schemaVersion,'s3-delta-preparation/v1');assert.equal(report.receipt.baselineDigest,old.observation.digest);assert.equal(report.receipt.contentVerification,'no-selected-objects');assert.equal(report.receipt.objectCount,0);assert.equal(report.receipt.baselinePreparationVerified,false);assert.equal(report.receipt.unchangedDisposition,'not-prepared-or-reused');
  const options=parseArguments(['--delta','--previous',previous,'--output',path.join(dir,'stable.json')]),pending=runS3Preparation(options,{env:new Proxy({},{get(){throw new Error('FIXTURE_SOURCE_ENV');}})});options.delta=false;options.all=true;options.previous='PRIVATE_MISSING';options.output='PRIVATE_OUTPUT';
  assert.equal((await pending).receipt.manifestDigest,report.receipt.manifestDigest);
});

test('configured delta reads only changed keys; invalid baselines and stale objects yield safe null receipts',async()=>{
  const {createHash}=await import('node:crypto'),{canonicalJson}=await import('../src/lib/rag/eval/canonical-json.ts');
  const dir=await directory(),f=createS3Fixture(),observation=await observeS3Prefix(f.config,{fetch:f.fetcher}),snapshot=path.join(dir,'current.json'),previous=path.join(dir,'old.json');
  await writeFile(snapshot,JSON.stringify(observation));const old=structuredClone(observation);old.entries.find(x=>x.kind==='object').etag='"old"';const {digest:ignored,...base}=old;void ignored;old.digest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');await writeFile(previous,JSON.stringify(old));
  const args=['--delta','--previous',previous,'--provider','configured','--execute-read','--observation',snapshot];let calls=0;
  const options=parseArguments([...args,'--output',path.join(dir,'ok.json')]),env=environment(),pending=runS3Preparation(options,{env,fetch:async(url,init)=>{calls++;assert.equal(new URL(url).pathname,'/kb/example.txt');assert.equal(init.headers['if-match'],'"fixture-v1"');return response();}});env.RAG_S3_BUCKET='other-bucket';options.observation='PRIVATE_MISSING';
  const ok=await pending;assert.equal(ok.receipt.objectCount,1);assert.deepEqual(ok.receipt.changedKeys,['kb/example.txt']);assert.equal(calls,1);
  const failed=path.join(dir,'stale.json');await assert.rejects(runS3Preparation(parseArguments([...args,'--output',failed]),{env:environment(),fetch:async()=>new Response('PRIVATE_BODY',{status:412})}),e=>e.code==='S3_DOCUMENT_CHANGED');assert.equal(JSON.parse(await readFile(failed,'utf8')).receipt,null);
  for(const [name,value] of [['preparation',ok],['tampered',{...old,digest:'bad'}],['absent',null]]){
    await writeFile(previous,JSON.stringify(value));calls=0;const output=path.join(dir,name+'.json');
    await assert.rejects(runS3Preparation(parseArguments([...args,'--output',output]),{env:environment(),fetch:async()=>{calls++;return response();}}),e=>e.code==='S3_INVALID_SNAPSHOT');assert.equal(calls,0);const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.receipt,null);assert.ok(!JSON.stringify(report).includes('PRIVATE_'));
  }
});
