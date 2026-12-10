#!/usr/bin/env node
import {open} from 'node:fs/promises';
import {registerHooks} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(s)&&!path.extname(s))return n(s+'.ts',c);throw e;}}});
const {resolveS3Connector,observeS3Prefix,planS3Sync,S3ConnectorError}=await import('../src/lib/documents/s3-connector.ts');
const {canonicalJson}=await import('../src/lib/rag/eval/canonical-json.ts');
const failure=code=>Object.assign(new Error(code),{code});
function validate(options){
  if(!options||!['fixture','configured'].includes(options.provider)||(options.provider==='configured')!==options.executeRead
    ||typeof options.output!=='string'||path.extname(options.output)!=='.json'
    ||options.previous!==undefined&&(typeof options.previous!=='string'||!options.previous))throw failure('S3_ARGUMENT_INVALID');
}
export function parseArguments(args){
  const options={provider:'fixture',executeRead:false},seen=new Set();
  for(let i=0;i<args.length;i++){
    const flag=args[i];if(seen.has(flag))throw failure('S3_ARGUMENT_INVALID');seen.add(flag);
    if(flag==='--help'||flag==='-h'){options.help=true;continue;}
    if(flag==='--execute-read'){options.executeRead=true;continue;}
    if(!['--provider','--output','--previous'].includes(flag))throw failure('S3_ARGUMENT_INVALID');
    const value=args[++i];if(!value||value.startsWith('--'))throw failure('S3_ARGUMENT_INVALID');options[flag.slice(2)]=value;
  }if(!options.help)validate(options);return options;
}
export function createS3Fixture(){
  const config=resolveS3Connector({RAG_S3_BUCKET:'fixture-bucket',RAG_S3_REGION:'us-east-1',RAG_S3_PREFIX:'kb/',RAG_S3_EXPECTED_BUCKET_OWNER:'123456789012',
    RAG_S3_CONNECTOR_ID:'fixture-s3',RAG_S3_READER_ID:'fixture-reader-v1',RAG_TENANT_ID:'fixture-tenant',RAG_CORPUS_ID:'fixture-corpus',AWS_ACCESS_KEY_ID:'AKIAFIXTUREKEY1234567',AWS_SECRET_ACCESS_KEY:'fixture-only-secret'});
  const xml='<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>fixture-bucket</Name><Prefix>kb%2F</Prefix><Delimiter>%2F</Delimiter><EncodingType>url</EncodingType><MaxKeys>20</MaxKeys><KeyCount>2</KeyCount><IsTruncated>false</IsTruncated>'+
    '<Contents><Key>kb%2Fexample.txt</Key><LastModified>2026-11-22T00:00:00.000Z</LastModified><ETag>"fixture-v1"</ETag><Size>42</Size><StorageClass>STANDARD</StorageClass></Contents><CommonPrefixes><Prefix>kb%2Fsub%2F</Prefix></CommonPrefixes></ListBucketResult>';
  return {config,fetcher:async()=>new Response(xml,{headers:{'content-type':'application/xml'}})};
}
async function previousObservation(filename,signal){
  if(filename===undefined)return undefined;
  let handle;try{
    signal?.throwIfAborted();handle=await open(filename,'r');const stat=await handle.stat();if(!stat.isFile()||stat.size>1024*1024)throw failure('S3_PREVIOUS_INVALID');
    let size=0;const chunks=[];
    for(;;){signal?.throwIfAborted();const buffer=Buffer.alloc(64*1024),{bytesRead}=await handle.read(buffer);if(!bytesRead)break;
      size+=bytesRead;if(size>1024*1024)throw failure('S3_PREVIOUS_INVALID');chunks.push(buffer.subarray(0,bytesRead));}
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    return value?.schemaVersion==='s3-sync-report/v1'&&value.status==='completed'?value.observation:value;
  }catch{throw failure('S3_PREVIOUS_INVALID');}finally{await handle?.close();}
}
export async function runS3Plan(options,{env=process.env,fetch:fetcher,signal}={}){
  const captured={provider:options?.provider,executeRead:options?.executeRead,output:options?.output,previous:options?.previous};validate(captured);
  const output=path.resolve(captured.output),previousPath=captured.previous===undefined?undefined:path.resolve(captured.previous);
  const environment=captured.provider==='configured'?Object.fromEntries(['RAG_S3_BUCKET','RAG_S3_REGION','RAG_S3_PREFIX','RAG_S3_EXPECTED_BUCKET_OWNER','RAG_S3_CONNECTOR_ID','RAG_S3_READER_ID',
    'RAG_TENANT_ID','RAG_CORPUS_ID','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN'].map(key=>[key,env[key]])):undefined;
  let handle;try{handle=await open(output,'wx',0o600);}catch(error){throw failure(error?.code==='EEXIST'?'S3_OUTPUT_EXISTS':'S3_OUTPUT_FAILED');}
  let writing=false;
  try{
    signal?.throwIfAborted();const previous=await previousObservation(previousPath,signal);
    const selected=captured.provider==='fixture'?createS3Fixture():{config:resolveS3Connector(environment),fetcher};
    if(previous!==undefined){try{planS3Sync(previous);if(canonicalJson(previous.source)!==canonicalJson(selected.config.source))throw failure('S3_PREVIOUS_INVALID');}catch{throw failure('S3_PREVIOUS_INVALID');}}
    const observation=await observeS3Prefix(selected.config,{fetch:selected.fetcher,signal}),plan=planS3Sync(observation,previous);
    const report={schemaVersion:'s3-sync-report/v1',status:'completed',provider:captured.provider,observation,plan,queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    writing=true;await handle.writeFile(JSON.stringify(report,null,2)+'\n');await handle.sync();return report;
  }catch(error){
    const code=writing?'S3_OUTPUT_FAILED':signal?.aborted?'S3_CANCELLED':error instanceof S3ConnectorError?error.code:error?.code==='S3_PREVIOUS_INVALID'?error.code:'S3_PLAN_FAILED';
    if(!writing){writing=true;try{await handle.writeFile(JSON.stringify({schemaVersion:'s3-sync-report/v1',status:'failed',error:{code},observation:null,plan:null,
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false})+'\n');await handle.sync();}catch{throw failure('S3_OUTPUT_FAILED');}}
    throw failure(code);
  }finally{await handle.close();}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const controller=new AbortController(),abort=()=>controller.abort();process.once('SIGINT',abort);process.once('SIGTERM',abort);
  try{
    const options=parseArguments(process.argv.slice(2));
    if(options.help)process.stdout.write('Usage: node scripts/plan-s3-sync.mjs --output report.json [--previous prior.json] [--provider configured --execute-read]\nDefault fixture uses no network or source env. AWS regional general-purpose buckets only. Lists direct children, never reads object bodies, publishes, withdraws or advances a checkpoint.\n');
    else{const report=await runS3Plan(options,{signal:controller.signal});process.stdout.write(JSON.stringify({status:report.status,provider:report.provider,
      entries:report.observation.entries.length,added:report.plan.added.length,changed:report.plan.changed.length,noLongerVisible:report.plan.noLongerVisible.length,dispatchAllowed:false})+'\n');}
  }catch(error){process.stderr.write((error?.code??'S3_PLAN_FAILED')+'\n');process.exitCode=1;}
  finally{process.removeListener('SIGINT',abort);process.removeListener('SIGTERM',abort);}
}
