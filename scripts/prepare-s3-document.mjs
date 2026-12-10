#!/usr/bin/env node
import {open} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createS3Fixture} from './plan-s3-sync.mjs';
const {resolveS3Connector,observeS3Prefix,S3ConnectorError}=await import('../src/lib/documents/s3-connector.ts');
const {prepareS3Document,prepareS3Batch,prepareS3Delta,S3PreparationError,S3BatchPreparationError}=await import('../src/lib/documents/s3-preparation.ts');
const failure=code=>Object.assign(new Error(code),{code});
function validate(options){
  if(!options||typeof options.output!=='string'||path.extname(options.output)!=='.json'||!['fixture','configured'].includes(options.provider)
    ||(options.provider==='configured')!==options.executeRead
    ||options.all!==undefined&&typeof options.all!=='boolean'
    ||options.delta!==undefined&&typeof options.delta!=='boolean'
    ||options.delta&&(options.all||options.key!==undefined)
    ||options.delta&&(typeof options.previous!=='string'||!options.previous)
    ||!options.delta&&options.previous!==undefined
    ||options.all&&options.key!==undefined
    ||options.provider==='configured'&&(typeof options.observation!=='string'||!options.observation||!options.all&&!options.delta&&(typeof options.key!=='string'||!options.key))
    ||options.provider==='fixture'&&(options.observation!==undefined||options.key!==undefined))throw failure('S3_ARGUMENT_INVALID');
}
export function parseArguments(args){
  const options={provider:'fixture',executeRead:false},seen=new Set();
  for(let i=0;i<args.length;i++){
    const flag=args[i];if(seen.has(flag))throw failure('S3_ARGUMENT_INVALID');seen.add(flag);
    if(flag==='--help'||flag==='-h'){options.help=true;continue;}
    if(flag==='--execute-read'){options.executeRead=true;continue;}
    if(flag==='--all'){options.all=true;continue;}
    if(flag==='--delta'){options.delta=true;continue;}
    if(!['--provider','--output','--observation','--key','--previous'].includes(flag))throw failure('S3_ARGUMENT_INVALID');
    const value=args[++i];if(!value||value.startsWith('--'))throw failure('S3_ARGUMENT_INVALID');options[flag.slice(2)]=value;
  }if(!options.help)validate(options);return options;
}
async function readObservation(filename,signal){
  let handle;try{
    signal?.throwIfAborted();handle=await open(filename,'r');const stat=await handle.stat();if(!stat.isFile()||stat.size>1024*1024)throw failure('S3_INPUT_INVALID');
    let size=0;const chunks=[];for(;;){signal?.throwIfAborted();const buffer=Buffer.alloc(64*1024),{bytesRead}=await handle.read(buffer);if(!bytesRead)break;
      size+=bytesRead;if(size>1024*1024)throw failure('S3_INPUT_INVALID');chunks.push(buffer.subarray(0,bytesRead));}
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    return value?.schemaVersion==='s3-sync-report/v1'&&value.status==='completed'?value.observation:value;
  }catch{throw failure('S3_INPUT_INVALID');}finally{await handle?.close();}
}
export async function runS3Preparation(options,{env=process.env,fetch:fetcher,signal}={}){
  const captured={provider:options?.provider,executeRead:options?.executeRead,output:options?.output,observation:options?.observation,key:options?.key,all:options?.all,delta:options?.delta,previous:options?.previous};validate(captured);
  const output=path.resolve(captured.output),snapshot=captured.observation===undefined?undefined:path.resolve(captured.observation),previous=captured.previous===undefined?undefined:path.resolve(captured.previous);
  const environment=captured.provider==='configured'?Object.fromEntries(['RAG_S3_BUCKET','RAG_S3_REGION','RAG_S3_PREFIX','RAG_S3_EXPECTED_BUCKET_OWNER','RAG_S3_CONNECTOR_ID','RAG_S3_READER_ID',
    'RAG_TENANT_ID','RAG_CORPUS_ID','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN'].map(key=>[key,env[key]])):undefined;
  let handle;try{handle=await open(output,'wx',0o600);}catch(error){throw failure(error?.code==='EEXIST'?'S3_OUTPUT_EXISTS':'S3_OUTPUT_FAILED');}
  let writing=false;
  try{
    signal?.throwIfAborted();let config,observation,key,read;
    if(captured.provider==='configured'){observation=await readObservation(snapshot,signal);config=resolveS3Connector(environment);key=captured.key;read=fetcher;}
    else{
      const fixture=createS3Fixture();config=fixture.config;observation=await observeS3Prefix(config,{fetch:fixture.fetcher,signal});key='kb/example.txt';
      const bytes=Buffer.from('Synthetic S3 text evidence.\n'.padEnd(42,'x'));
      read=async()=>new Response(bytes,{headers:{etag:'"fixture-v1"','content-type':'text/plain; charset=utf-8','content-length':String(bytes.length)}});
    }
    const receipt=captured.delta?await prepareS3Delta(config,observation,await readObservation(previous,signal),{fetch:read,signal})
      :captured.all?await prepareS3Batch(config,observation,{fetch:read,signal}):(await prepareS3Document(config,observation,key,{fetch:read,signal})).receipt;
    const report={schemaVersion:'s3-preparation-report/v1',status:'completed',provider:captured.provider,receipt,queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    writing=true;await handle.writeFile(JSON.stringify(report,null,2)+'\n');await handle.sync();return report;
  }catch(error){
    const code=writing?'S3_OUTPUT_FAILED':signal?.aborted?'S3_PREPARATION_CANCELLED':error instanceof S3ConnectorError||error instanceof S3PreparationError||error instanceof S3BatchPreparationError?error.code:error?.code==='S3_INPUT_INVALID'?error.code:'S3_PREPARATION_FAILED';
    if(!writing){writing=true;try{await handle.writeFile(JSON.stringify({schemaVersion:'s3-preparation-report/v1',status:'failed',error:{code},receipt:null,
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false})+'\n');await handle.sync();}catch{throw failure('S3_OUTPUT_FAILED');}}
    throw failure(code);
  }finally{await handle.close();}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const controller=new AbortController(),abort=()=>controller.abort();process.once('SIGINT',abort);process.once('SIGTERM',abort);
  try{
    const options=parseArguments(process.argv.slice(2));
    if(options.help)process.stdout.write('Usage: node scripts/prepare-s3-document.mjs --output receipt.json [--all | --delta --previous old-observation.json] [--provider configured --execute-read --observation snapshot.json [--key prefix/file.txt]]\nWith --all prepare every observed object. With --delta prepare added/changed objects only; --previous requires a complete same-source observation, not a preparation receipt or committed checkpoint. Both omit --key. Unchanged items are not prepared/reused; invisible items are not deleted. Supports builtin UTF-8 TXT/Markdown, PDF and DOCX. No OCR, ranges, version fallback, publication, ACL grant or checkpoint advancement. Default fixture uses no network or source env.\n');
    else{const report=await runS3Preparation(options,{signal:controller.signal});process.stdout.write(JSON.stringify({status:report.status,provider:report.provider,sourceBytes:report.receipt.sourceBytes,chunkCount:report.receipt.chunkCount,chunkHash:report.receipt.chunkHash,objectCount:report.receipt.objectCount,manifestDigest:report.receipt.manifestDigest,dispatchAllowed:false})+'\n');}
  }catch(error){process.stderr.write((error?.code??'S3_PREPARATION_FAILED')+'\n');process.exitCode=1;}
  finally{process.removeListener('SIGINT',abort);process.removeListener('SIGTERM',abort);}
}
