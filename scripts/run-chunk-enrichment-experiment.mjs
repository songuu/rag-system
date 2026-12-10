#!/usr/bin/env node
import {open} from 'node:fs/promises';
import {registerHooks} from 'node:module';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

registerHooks({resolve(specifier,context,next){
  try{return next(specifier,context);}catch(error){
    if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!path.extname(specifier))return next(specifier+'.ts',context);
    throw error;
  }
}});
const {parseEnrichmentOptions,createEnrichmentSource,runChunkEnrichmentExperiment,ENRICHMENT_EXPERIMENT_VERSION}=await import('../src/lib/documents/chunk-enrichment.ts');
const fixture=fileURLToPath(new URL('../src/lib/documents/fixtures/chunk-enrichment/source.txt',import.meta.url));
const flags={'--keywords':'keywords','--questions':'questions','--max-calls':'maxCalls','--max-output-tokens':'maxOutputTokens',
  '--max-observed-tokens':'maxObservedTokens','--call-timeout-ms':'callTimeoutMs','--timeout-ms':'totalTimeoutMs'};
const fail=code=>Object.assign(new Error(code),{code});
export function parseArguments(args){
  const result={input:fixture,output:undefined,provider:'fixture',execute:false,help:false,options:{}},seen=new Set();
  for(let index=0;index<args.length;index++){
    const flag=args[index];if(seen.has(flag))throw fail('ENRICHMENT_ARGUMENT_INVALID');seen.add(flag);
    if(flag==='--help'||flag==='-h'){result.help=true;continue;}
    if(flag==='--execute'){result.execute=true;continue;}
    if(!['--input','--output','--provider',...Object.keys(flags)].includes(flag))throw fail('ENRICHMENT_ARGUMENT_INVALID');
    const value=args[++index];if(!value||value.startsWith('--'))throw fail('ENRICHMENT_ARGUMENT_INVALID');
    if(Object.hasOwn(flags,flag)){
      if(!/^[0-9]+$/.test(value))throw fail('ENRICHMENT_ARGUMENT_INVALID');
      result.options[flags[flag]]=Number(value);
    }else result[flag.slice(2)]=value;
  }
  if(result.help)return result;
  if(!result.output||!result.output.endsWith('.json')||!['fixture','configured'].includes(result.provider)
    ||(result.provider==='configured')!==result.execute||!['.txt','.md','.markdown'].includes(path.extname(result.input).toLowerCase()))throw fail('ENRICHMENT_ARGUMENT_INVALID');
  result.options=parseEnrichmentOptions(result.options);result.input=path.resolve(result.input);result.output=path.resolve(result.output);
  return result;
}
async function readSource(filename){
  const handle=await open(filename,'r');
  try{
    const stat=await handle.stat();if(!stat.isFile()||stat.size<1||stat.size>2*1024*1024)throw fail('ENRICHMENT_SOURCE_INVALID');
    const bytes=Buffer.alloc(2*1024*1024+1);let length=0;
    while(length<bytes.length){const read=await handle.read(bytes,length,bytes.length-length,null);if(!read.bytesRead)break;length+=read.bytesRead;}
    if(!length||length>2*1024*1024)throw fail('ENRICHMENT_SOURCE_INVALID');
    return bytes.subarray(0,length);
  }finally{await handle.close();}
}
function fixtureClient(options){
  return {async complete(request){
    const {untrustedChunk}=JSON.parse(request.messages[1].content);
    const words=[...new Set(untrustedChunk.match(/[\p{L}\p{N}]{2,24}/gu)??[])];
    return {text:JSON.stringify({keywords:words.slice(0,options.keywords),questions:words.slice(0,options.questions).map(word=>`该片段中“${word}”的相关内容是什么？`)}),
      stopReason:'stop',usage:{measurement:'provider',inputTokenCount:20,outputTokenCount:10}};
  }};
}
/** Operator-only experiment: no application routes, stores, embeddings or indexes. */
export async function runExperiment(options,dependencies={}){
  const {preparePublicationDocument}=await import('../src/lib/documents/publication-preparation.ts');
  const {resolvePublicationPreparationSettings}=await import('../src/lib/documents/preparation-settings.ts');
  const limits=parseEnrichmentOptions(options.options);
  // The first experiment is text-only and cannot silently activate a configured OCR/Docling service.
  if(resolvePublicationPreparationSettings().parser!=='builtin')throw fail('ENRICHMENT_PREPARATION_UNAVAILABLE');
  const prepared=await preparePublicationDocument(await readSource(options.input),path.basename(options.input),{},
    options.signal??new AbortController().signal);
  const source=createEnrichmentSource(prepared);
  let handle;
  try{handle=await (dependencies.openOutput??open)(options.output,'wx',0o600);}catch(error){if(error?.code==='EEXIST')throw fail('ENRICHMENT_OUTPUT_EXISTS');throw fail('ENRICHMENT_OUTPUT_UNAVAILABLE');}
  let executionStarted=false;
  try{
    let report;
    try{
    let model,client;
    if(options.provider==='fixture'){
      model={provider:'fixture',model:'extractive-contract-fixture',revision:'sha256:'+'a'.repeat(64)};client=fixtureClient(limits);
    }else{
      if(options.provider!=='configured'||options.execute!==true)throw fail('ENRICHMENT_ARGUMENT_INVALID');
      const env=dependencies.env??process.env;
      const {resolveRuntimeLlmModel,validateLlmModelSelection}=await import('../src/lib/security/request-validation.ts');
      const name=validateLlmModelSelection(resolveRuntimeLlmModel(env),env),provider=env.MODEL_PROVIDER||'ollama';
      if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(name)||name.includes('://'))throw fail('ENRICHMENT_MODEL_INVALID');
      model={provider,model:name,revision:null};
      const createClient=dependencies.createClient??(await import('../src/lib/model-config.ts')).createTextModelClient;
      client=await createClient(name,{temperature:0,maxTokens:limits.maxOutputTokens,maxRetries:0,requestTimeoutMs:limits.callTimeoutMs,
        ...(options.signal?{requestSignal:options.signal}:{})});
    }
    executionStarted=true;
    report=await runChunkEnrichmentExperiment({source,model,client,options:limits,signal:options.signal});
    }catch(error){
    report={version:ENRICHMENT_EXPERIMENT_VERSION,status:'failed',code:error?.code==='ENRICHMENT_INPUT_INVALID'?error.code:'ENRICHMENT_EXPERIMENT_FAILED',
      productionCapable:false,qualityEvaluated:false,ledgerRecorded:false,providerWorkMayContinue:executionStarted,
      usage:{calls:executionStarted?null:0,inputTokens:null,outputTokens:null,cost:null}};
    }
    // A write/fsync failure must not replace already-written supplier usage
    // with an empty failure record or append another JSON document after it.
    await handle.writeFile(JSON.stringify(report,null,2)+'\n','utf8');await handle.sync();return report;
  }finally{await handle.close();}
}
async function main(){
  const options=parseArguments(process.argv.slice(2));
  if(options.help){console.log('Usage: node scripts/run-chunk-enrichment-experiment.mjs --output NEW.json [--input source.txt] [--keywords 5] [--questions 3] [--max-calls 8] [--max-output-tokens 512] [--max-observed-tokens 100000] [--call-timeout-ms 10000] [--timeout-ms 30000] [--provider configured --execute]\nDefaults to a synthetic fixture. Configured mode uses the admitted runtime model and environment credentials. This is not an online indexing or quality gate.');return;}
  const controller=new AbortController(),stop=()=>controller.abort();
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{
    const report=await runExperiment({...options,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(options.options.totalTimeoutMs+35_000)])});
    console.log(JSON.stringify({productionCapable:false,qualityEvaluated:false,status:report.status??(report.summary.complete?'complete':'incomplete'),
      summary:report.summary,usage:report.usage,sourceBindingDigest:report.sourceBindingDigest}));
    if(report.status==='failed'||!report.summary.complete)process.exitCode=1;
  }finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  main().catch(error=>{const code=typeof error?.code==='string'&&/^ENRICHMENT_[A-Z_]+$/.test(error.code)?error.code:'ENRICHMENT_EXPERIMENT_FAILED';console.error(code);process.exitCode=1;});
}
