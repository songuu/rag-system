#!/usr/bin/env node
import {open} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createWebDavFixture} from './plan-webdav-sync.mjs';
const {resolveWebDavConnector,observeWebDavCollection,WebDavConnectorError}=await import('../src/lib/documents/webdav-connector.ts');
const {prepareWebDavDocument,prepareWebDavBatch,prepareWebDavDelta,WebDavPreparationError,WebDavBatchPreparationError}=await import('../src/lib/documents/webdav-preparation.ts');
const failure=code=>Object.assign(new Error(code),{code});
function validate(options){
  if(!options||typeof options.output!=='string'||path.extname(options.output)!=='.json'||!['fixture','configured'].includes(options.provider)
    ||(options.provider==='configured')!==options.executeRead
    ||options.all!==undefined&&typeof options.all!=='boolean'
    ||options.delta!==undefined&&typeof options.delta!=='boolean'
    ||options.all&&options.delta
    ||(options.delta===true)!==(options.previous!==undefined)
    ||options.previous!==undefined&&(typeof options.previous!=='string'||!options.previous)
    ||(options.all||options.delta)&&options.href!==undefined
    ||options.provider==='configured'&&(typeof options.observation!=='string'||!options.observation||!options.all&&!options.delta&&(typeof options.href!=='string'||!options.href))
    ||options.provider==='fixture'&&(options.observation!==undefined||options.href!==undefined))throw failure('WEBDAV_ARGUMENT_INVALID');
}
export function parseArguments(args){
  const options={provider:'fixture',executeRead:false},seen=new Set();
  for(let i=0;i<args.length;i++){
    const flag=args[i];if(seen.has(flag))throw failure('WEBDAV_ARGUMENT_INVALID');seen.add(flag);
    if(flag==='--help'||flag==='-h'){options.help=true;continue;}
    if(flag==='--execute-read'){options.executeRead=true;continue;}
    if(flag==='--all'){options.all=true;continue;}
    if(flag==='--delta'){options.delta=true;continue;}
    if(!['--provider','--output','--observation','--href','--previous'].includes(flag))throw failure('WEBDAV_ARGUMENT_INVALID');
    const value=args[++i];if(!value||value.startsWith('--'))throw failure('WEBDAV_ARGUMENT_INVALID');options[flag.slice(2)]=value;
  }
  if(!options.help)validate(options);return options;
}
async function readObservation(filename,signal){
  let handle;try{
    signal?.throwIfAborted();handle=await open(filename,'r');const stat=await handle.stat();if(!stat.isFile()||stat.size>1024*1024)throw failure('WEBDAV_INPUT_INVALID');
    let size=0;const chunks=[];
    for(;;){signal?.throwIfAborted();const buffer=Buffer.alloc(64*1024),{bytesRead}=await handle.read(buffer);if(!bytesRead)break;
      size+=bytesRead;if(size>1024*1024)throw failure('WEBDAV_INPUT_INVALID');chunks.push(buffer.subarray(0,bytesRead));}
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    return value?.schemaVersion==='webdav-sync-report/v1'&&value.status==='completed'?value.observation:value;
  }catch{throw failure('WEBDAV_INPUT_INVALID');}finally{await handle?.close();}
}
export async function runWebDavPreparation(options,{env=process.env,fetch:fetcher,signal}={}){
  const captured={provider:options?.provider,executeRead:options?.executeRead,output:options?.output,observation:options?.observation,href:options?.href,all:options?.all,
    delta:options?.delta,previous:options?.previous};validate(captured);
  const output=path.resolve(captured.output),snapshot=captured.observation===undefined?undefined:path.resolve(captured.observation),
    previousPath=captured.previous===undefined?undefined:path.resolve(captured.previous);
  const environment=captured.provider==='configured'?Object.fromEntries(['RAG_WEBDAV_ORIGIN','RAG_WEBDAV_COLLECTION_PATH','RAG_WEBDAV_CONNECTOR_ID',
    'RAG_WEBDAV_READER_ID','RAG_TENANT_ID','RAG_CORPUS_ID','WEBDAV_USERNAME','WEBDAV_PASSWORD'].map(key=>[key,env[key]])):undefined;
  let handle;try{handle=await open(output,'wx',0o600);}catch(error){throw failure(error?.code==='EEXIST'?'WEBDAV_OUTPUT_EXISTS':'WEBDAV_OUTPUT_FAILED');}
  let writing=false;
  try{
    signal?.throwIfAborted();let config,observation,href,read;
    const previous=previousPath===undefined?undefined:await readObservation(previousPath,signal);
    if(captured.provider==='configured'){
      observation=await readObservation(snapshot,signal);config=resolveWebDavConnector(environment);href=captured.href;read=fetcher;
    }else{
      const fixture=createWebDavFixture();config=fixture.config;observation=await observeWebDavCollection(config,{fetch:fixture.fetcher,signal});href='/kb/example.txt';
      const bytes=Buffer.from('Synthetic WebDAV text evidence.\n'.padEnd(42,'x'));
      read=async()=>new Response(bytes,{headers:{'content-type':'text/plain; charset=utf-8',etag:'"fixture-v1"','content-length':String(bytes.length)}});
    }
    const receipt=captured.delta?await prepareWebDavDelta(config,observation,previous,{fetch:read,signal})
      :captured.all?await prepareWebDavBatch(config,observation,{fetch:read,signal}):(await prepareWebDavDocument(config,observation,href,{fetch:read,signal})).receipt;
    const report={schemaVersion:'webdav-preparation-report/v1',status:'completed',provider:captured.provider,receipt,
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    writing=true;await handle.writeFile(JSON.stringify(report,null,2)+'\n');await handle.sync();return report;
  }catch(error){
    const code=writing?'WEBDAV_OUTPUT_FAILED':signal?.aborted?'WEBDAV_PREPARATION_CANCELLED'
      :error instanceof WebDavConnectorError||error instanceof WebDavPreparationError||error instanceof WebDavBatchPreparationError?error.code
      :error?.code==='WEBDAV_INPUT_INVALID'?error.code:'WEBDAV_PREPARATION_FAILED';
    if(!writing){writing=true;try{await handle.writeFile(JSON.stringify({schemaVersion:'webdav-preparation-report/v1',status:'failed',error:{code},receipt:null,
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false})+'\n');await handle.sync();}catch{throw failure('WEBDAV_OUTPUT_FAILED');}}
    throw failure(code);
  }finally{await handle.close();}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const controller=new AbortController(),abort=()=>controller.abort();process.once('SIGINT',abort);process.once('SIGTERM',abort);
  try{
    const options=parseArguments(process.argv.slice(2));
    if(options.help)process.stdout.write('Usage: node scripts/prepare-webdav-document.mjs --output receipt.json [--all | --delta --previous old.json] [--provider configured --execute-read --observation snapshot.json [--href /collection/file.txt]]\nSupports UTF-8 TXT/Markdown, PDF and DOCX with builtin preparation; OCR is not executed. With --all prepare every observed file; with --delta prepare only added/changed files. Both omit --href. Previous is an observation, not a committed checkpoint or reusable content receipt. Default fixture is offline. No publication, ACL grant, or checkpoint advancement.\n');
    else{const report=await runWebDavPreparation(options,{signal:controller.signal});process.stdout.write(JSON.stringify({status:report.status,provider:report.provider,
      sourceBytes:report.receipt.sourceBytes,chunkCount:report.receipt.chunkCount,chunkHash:report.receipt.chunkHash,
      fileCount:report.receipt.fileCount,manifestDigest:report.receipt.manifestDigest,dispatchAllowed:false})+'\n');}
  }catch(error){process.stderr.write((error?.code??'WEBDAV_PREPARATION_FAILED')+'\n');process.exitCode=1;}
  finally{process.removeListener('SIGINT',abort);process.removeListener('SIGTERM',abort);}
}
