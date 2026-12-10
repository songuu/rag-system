import assert from 'node:assert/strict';
import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {parseArguments,runExperiment} from './run-chunk-enrichment-experiment.mjs';
const execute=promisify(execFile),script=fileURLToPath(new URL('./run-chunk-enrichment-experiment.mjs',import.meta.url));
test('CLI has no implicit real model execution and rejects ambiguous options',()=>{
  assert.equal(parseArguments(['--output','report.json']).provider,'fixture');
  for(const args of [[],['--provider','configured','--output','report.json'],['--output','a.json','--output','b.json'],
    ['--keywords','9','--output','x.json'],['--max-calls','33','--output','x.json'],['--provider','http://other','--output','x.json'],
    ['--api-key','secret','--output','x.json'],['--execute','--output','x.json']])assert.throws(()=>parseArguments(args));
});
test('hermetic CLI uses real preparation, emits a comparable candidate and never overwrites',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'chunk-enrichment-')),output=path.join(directory,'report.json');
  // The experiment's own model budget remains 30s; this outer process budget
  // allows the Windows/tsx child to start under a busy full-suite runner.
  const {stdout}=await execute(process.execPath,[script,'--output',output],{timeout:60000});
  const report=JSON.parse(await readFile(output,'utf8'));
  assert.equal(report.productionCapable,false);assert.equal(report.qualityEvaluated,false);assert.equal(report.ledgerRecorded,false);
  assert.equal(report.usage.measurement,'synthetic');assert.equal(report.summary.complete,true);assert.equal(report.usage.cost,null);
  assert.ok(report.chunks.length>1);assert.ok(report.chunks.every(c=>c.status==='generated'&&c.contentHash.startsWith('sha256:')));
  assert.match(stdout,/productionCapable/);assert.equal(JSON.stringify(report).includes('Source fixture for chunk enrichment'),false);
  const before=await readFile(output,'utf8');
  await assert.rejects(execute(process.execPath,[script,'--output',output],{timeout:60000}),error=>error.stderr.includes('ENRICHMENT_OUTPUT_EXISTS'));
  assert.equal(await readFile(output,'utf8'),before);
});
test('configured calls reserve the report before model access and pin common budgets',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'chunk-enrichment-config-')),output=path.join(directory,'report.json');
  const options=parseArguments(['--provider','configured','--execute','--output',output,'--max-output-tokens','128']);let calls=0;
  const result=await runExperiment(options,{env:{MODEL_PROVIDER:'ollama',OLLAMA_LLM_MODEL:'fixture-model',RAG_ALLOWED_LLM_MODELS:'fixture-model'},
    async createClient(model,settings){calls++;assert.equal(model,'fixture-model');assert.equal(settings.maxTokens,128);assert.equal(settings.maxRetries,0);
      assert.equal((await readFile(output,'utf8')),'');
      return {async complete(){return {text:'{"keywords":[],"questions":[]}',stopReason:'stop',usage:{measurement:'unavailable'}};}};
    }});
  assert.equal(calls,1);assert.equal(result.usage.calls,1);assert.equal(result.usage.inputTokens,null);assert.equal(result.summary.complete,false);
  await assert.rejects(runExperiment(options,{createClient(){assert.fail('existing output');}}),error=>error.code==='ENRICHMENT_OUTPUT_EXISTS');
});
test('CLI failure artifacts redact provider errors, secrets and source text',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'chunk-enrichment-failure-')),input=path.join(directory,'secret.txt'),output=path.join(directory,'report.json');
  await writeFile(input,'PRIVATE_SOURCE_CONTENT');
  const result=await runExperiment(parseArguments(['--input',input,'--provider','configured','--execute','--output',output]),{
    env:{MODEL_PROVIDER:'ollama',OLLAMA_LLM_MODEL:'fixture-model'},createClient(){throw new Error('PRIVATE_CREDENTIAL http://user:password@provider');},
  });
  assert.equal(result.status,'failed');assert.equal(result.code,'ENRICHMENT_EXPERIMENT_FAILED');
  const stored=await readFile(output,'utf8');assert.equal(/PRIVATE_|password/.test(stored),false);
});

test('a report fsync failure preserves the written cost observations and never overwrites them',async()=>{
  const writes=[];let closed=false;
  await assert.rejects(runExperiment(parseArguments(['--output','unused.json']),{openOutput:async(_path,mode)=>{
    assert.equal(mode,'wx');return {async writeFile(value){writes.push(value);},async sync(){throw new Error('disk failure');},async close(){closed=true;}};
  }}),/disk failure/);
  assert.equal(writes.length,1);assert.equal(JSON.parse(writes[0]).usage.measurement,'synthetic');assert.ok(closed);
});

test('actual configured factory and Ollama HTTP contract bind output limit and preserve supplier token observations',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'chunk-enrichment-http-')),output=path.join(directory,'report.json'),requests=[];
  const server=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);requests.push({url:req.url,body});
    res.setHeader('content-type','application/json');res.end(JSON.stringify({model:'fixture-model',created_at:'2026-11-10T00:00:00Z',
      message:{role:'assistant',content:'{"keywords":[],"questions":[]}'},done:true,done_reason:'stop',prompt_eval_count:12,eval_count:5,total_duration:1}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    await execute(process.execPath,[script,'--provider','configured','--execute','--max-output-tokens','128','--output',output],{
      timeout:30000,env:{...process.env,MODEL_PROVIDER:'ollama',OLLAMA_BASE_URL:'http://127.0.0.1:'+server.address().port,
        OLLAMA_LLM_MODEL:'fixture-model',RAG_ALLOWED_LLM_MODELS:'fixture-model',RAG_PUBLICATION_PARSER:'builtin'},
    });
    const report=JSON.parse(await readFile(output,'utf8'));assert.equal(report.summary.complete,true);assert.ok(requests.length>1);
    assert.ok(requests.every(req=>req.url==='/api/chat'&&req.body.model==='fixture-model'&&req.body.options.num_predict===128));
    assert.equal(report.usage.calls,requests.length);assert.equal(report.usage.measurement,'provider');
    assert.equal(report.usage.inputTokens,requests.length*12);assert.equal(report.usage.outputTokens,requests.length*5);
    assert.equal(report.model.revision,null);assert.equal(report.modelRevisionVerified,false);assert.equal(report.usage.cost,null);
  }finally{await new Promise(resolve=>server.close(resolve));}
});
