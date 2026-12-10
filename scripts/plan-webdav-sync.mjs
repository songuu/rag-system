#!/usr/bin/env node
import {open} from 'node:fs/promises';
import {registerHooks} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(s)&&!path.extname(s))return n(s+'.ts',c);throw e;}}});
const {observeWebDavCollection,planWebDavSync,resolveWebDavConnector,WebDavConnectorError}=await import('../src/lib/documents/webdav-connector.ts');
const {canonicalJson}=await import('../src/lib/rag/eval/canonical-json.ts');
const failure=code=>Object.assign(new Error(code),{code});
function validate(options){
  if(!options||!['fixture','configured'].includes(options.provider)||(options.provider==='configured')!==options.executeRead
    ||typeof options.output!=='string'||path.extname(options.output)!=='.json'
    ||options.previous!==undefined&&(typeof options.previous!=='string'||!options.previous))throw failure('WEBDAV_ARGUMENT_INVALID');
}
export function parseArguments(args){
  const options={provider:'fixture',executeRead:false},seen=new Set();
  for(let i=0;i<args.length;i++){
    const flag=args[i];if(seen.has(flag))throw failure('WEBDAV_ARGUMENT_INVALID');seen.add(flag);
    if(flag==='--help'||flag==='-h'){options.help=true;continue;}
    if(flag==='--execute-read'){options.executeRead=true;continue;}
    if(!['--provider','--output','--previous'].includes(flag))throw failure('WEBDAV_ARGUMENT_INVALID');
    const value=args[++i];if(!value||value.startsWith('--'))throw failure('WEBDAV_ARGUMENT_INVALID');options[flag.slice(2)]=value;
  }
  if(!options.help)validate(options);return options;
}
export function createWebDavFixture(){
  const config=resolveWebDavConnector({RAG_WEBDAV_ORIGIN:'https://fixture.example.test',RAG_WEBDAV_COLLECTION_PATH:'/kb/',
    RAG_WEBDAV_CONNECTOR_ID:'fixture-webdav',RAG_WEBDAV_READER_ID:'fixture-reader-v1',RAG_TENANT_ID:'fixture-tenant',RAG_CORPUS_ID:'fixture-corpus',
    WEBDAV_USERNAME:'fixture-reader',WEBDAV_PASSWORD:'fixture-only-token'});
  const xml='<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">'+
    '<d:response><d:href>/kb/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'+
    '<d:response><d:href>/kb/example.txt</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>"fixture-v1"</d:getetag><d:getcontentlength>42</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'+
    '<d:response><d:href>/kb/sub/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>';
  return {config,fetcher:async()=>new Response(xml,{status:207,headers:{'content-type':'application/xml; charset=utf-8'}})};
}
async function previousObservation(filename,signal){
  if(filename===undefined)return undefined;
  let handle;try{
    signal?.throwIfAborted();handle=await open(filename,'r');const stat=await handle.stat();if(!stat.isFile()||stat.size>1024*1024)throw failure('WEBDAV_PREVIOUS_INVALID');
    let size=0;const chunks=[];
    for(;;){signal?.throwIfAborted();const buffer=Buffer.alloc(64*1024),{bytesRead}=await handle.read(buffer);if(!bytesRead)break;
      size+=bytesRead;if(size>1024*1024)throw failure('WEBDAV_PREVIOUS_INVALID');chunks.push(buffer.subarray(0,bytesRead));}
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    return value?.schemaVersion==='webdav-sync-report/v1'&&value.status==='completed'?value.observation:value;
  }catch{throw failure('WEBDAV_PREVIOUS_INVALID');}finally{await handle?.close();}
}
export async function runWebDavPlan(options,{env=process.env,fetch:fetcher,signal}={}){
  const captured={provider:options?.provider,executeRead:options?.executeRead,output:options?.output,previous:options?.previous};validate(captured);
  const output=path.resolve(captured.output),previousPath=captured.previous===undefined?undefined:path.resolve(captured.previous);
  const environment=Object.fromEntries(['RAG_WEBDAV_ORIGIN','RAG_WEBDAV_COLLECTION_PATH','RAG_WEBDAV_CONNECTOR_ID','RAG_WEBDAV_READER_ID',
    'RAG_TENANT_ID','RAG_CORPUS_ID','WEBDAV_USERNAME','WEBDAV_PASSWORD'].map(key=>[key,env[key]]));
  let handle;try{handle=await open(output,'wx',0o600);}catch(error){throw failure(error?.code==='EEXIST'?'WEBDAV_OUTPUT_EXISTS':'WEBDAV_OUTPUT_FAILED');}
  let writing=false;
  try{
    signal?.throwIfAborted();const previous=await previousObservation(previousPath,signal);
    if(previous!==undefined)planWebDavSync(previous);
    const selected=captured.provider==='fixture'?createWebDavFixture():{config:resolveWebDavConnector(environment),fetcher};
    if(previous!==undefined&&canonicalJson(previous.source)!==canonicalJson(selected.config.source))throw failure('WEBDAV_PREVIOUS_INVALID');
    const observation=await observeWebDavCollection(selected.config,{fetch:selected.fetcher,signal}),plan=planWebDavSync(observation,previous);
    const report={schemaVersion:'webdav-sync-report/v1',status:'completed',provider:captured.provider,observation,plan,
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    writing=true;await handle.writeFile(JSON.stringify(report,null,2)+'\n');await handle.sync();return report;
  }catch(error){
    const code=writing?'WEBDAV_OUTPUT_FAILED':signal?.aborted?'WEBDAV_CANCELLED':error instanceof WebDavConnectorError?error.code:
      error?.code==='WEBDAV_PREVIOUS_INVALID'?error.code:'WEBDAV_PLAN_FAILED';
    if(!writing){writing=true;try{await handle.writeFile(JSON.stringify({schemaVersion:'webdav-sync-report/v1',status:'failed',error:{code},observation:null,plan:null,
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false})+'\n');await handle.sync();}catch{throw failure('WEBDAV_OUTPUT_FAILED');}}
    throw failure(code);
  }finally{await handle.close();}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const controller=new AbortController(),abort=()=>controller.abort();process.once('SIGINT',abort);process.once('SIGTERM',abort);
  try{
    const options=parseArguments(process.argv.slice(2));
    if(options.help)process.stdout.write('Usage: node scripts/plan-webdav-sync.mjs --output report.json [--previous prior.json] [--provider configured --execute-read]\nDefault fixture uses no network. Observes direct children only, never downloads documents, publishes, withdraws, or advances a checkpoint.\n');
    else{const report=await runWebDavPlan(options,{signal:controller.signal});process.stdout.write(JSON.stringify({status:report.status,provider:report.provider,
      entries:report.observation.entries.length,added:report.plan.added.length,changed:report.plan.changed.length,noLongerVisible:report.plan.noLongerVisible.length,dispatchAllowed:false})+'\n');}
  }catch(error){process.stderr.write((error?.code??'WEBDAV_PLAN_FAILED')+'\n');process.exitCode=1;}
  finally{process.removeListener('SIGINT',abort);process.removeListener('SIGTERM',abort);}
}
