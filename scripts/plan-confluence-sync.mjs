#!/usr/bin/env node
import { open } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!path.extname(specifier))return next(specifier+'.ts',context);throw error;}}});
const {observeConfluenceSpace,planConfluenceSync,resolveConfluenceConnector,ConfluenceConnectorError}=await import('../src/lib/documents/confluence-connector.ts');
const {canonicalJson}=await import('../src/lib/rag/eval/canonical-json.ts');
const failure=code=>Object.assign(new Error(code),{code});
export function parseArguments(args){
  const options={provider:'fixture',output:undefined,previous:undefined,executeRead:false,help:false},seen=new Set();
  for(let index=0;index<args.length;index++){
    const flag=args[index];if(seen.has(flag))throw failure('CONFLUENCE_ARGUMENT_INVALID');seen.add(flag);
    if(flag==='--help'||flag==='-h'){options.help=true;continue;}
    if(flag==='--execute-read'){options.executeRead=true;continue;}
    if(!['--provider','--output','--previous'].includes(flag))throw failure('CONFLUENCE_ARGUMENT_INVALID');
    const value=args[++index];if(!value||value.startsWith('--'))throw failure('CONFLUENCE_ARGUMENT_INVALID');options[flag.slice(2)]=value;
  }
  if(options.help)return options;
  if(!options.output||path.extname(options.output)!=='.json'||!['fixture','configured'].includes(options.provider)
    ||(options.provider==='configured')!==options.executeRead)throw failure('CONFLUENCE_ARGUMENT_INVALID');
  options.output=path.resolve(options.output);if(options.previous)options.previous=path.resolve(options.previous);
  return options;
}
export function createConfluenceFixture(){
  const config=resolveConfluenceConnector({RAG_CONFLUENCE_ORIGIN:'https://fixture.atlassian.net',RAG_CONFLUENCE_SPACE_ID:'123',
    RAG_CONFLUENCE_CONNECTOR_ID:'fixture-confluence',RAG_CONFLUENCE_READER_ID:'fixture-reader-v1',RAG_TENANT_ID:'fixture-tenant',RAG_CORPUS_ID:'fixture-corpus',
    CONFLUENCE_EMAIL:'fixture@example.test',CONFLUENCE_API_TOKEN:'fixture-only-token'});
  const pages=['1','2'].map(id=>({id,spaceId:'123',status:'current',title:'Synthetic page '+id,version:{number:1},body:{atlas_doc_format:{representation:'atlas_doc_format',
      value:JSON.stringify({type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'Synthetic connector validation '+id}]}]})}}}));
  const fetcher=async url=>{
    const cursor=new URL(url).searchParams.get('cursor'),page=pages[cursor===null?0:1];
    return Response.json({results:[page],_links:cursor===null?{next:'/wiki/api/v2/spaces/123/pages?cursor=second'}:{}});
  };return {config,fetcher,pages};
}
async function previousObservation(filename){
  if(!filename)return undefined;
  let handle;
  try{
    handle=await open(filename,'r');if(!(await handle.stat()).isFile())throw failure('CONFLUENCE_PREVIOUS_INVALID');
    let size=0;const chunks=[];
    for(;;){const buffer=Buffer.alloc(64*1024);const {bytesRead}=await handle.read(buffer);if(!bytesRead)break;
      size+=bytesRead;if(size>1024*1024)throw failure('CONFLUENCE_PREVIOUS_INVALID');chunks.push(buffer.subarray(0,bytesRead));}
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    return value?.schemaVersion==='confluence-sync-report/v1'&&value.status==='completed'?value.observation:value;
  }catch{throw failure('CONFLUENCE_PREVIOUS_INVALID');}finally{await handle?.close();}
}
export async function runConfluencePlan(options,{env=process.env,fetch:fetcher,signal}={}){
  const {provider,executeRead,output:outputInput,previous:previousInput}=options??{};
  if(!['fixture','configured'].includes(provider)||(provider==='configured')!==executeRead
    ||typeof outputInput!=='string'||path.extname(outputInput)!=='.json'
    ||previousInput!==undefined&&typeof previousInput!=='string')throw failure('CONFLUENCE_ARGUMENT_INVALID');
  // Permission to read must not change while reserving the local output file.
  const output=path.resolve(outputInput),previousPath=previousInput===undefined?undefined:path.resolve(previousInput),environment={...env};
  let handle;try{handle=await open(output,'wx',0o600);}catch(error){throw failure(error?.code==='EEXIST'?'CONFLUENCE_OUTPUT_EXISTS':'CONFLUENCE_OUTPUT_FAILED');}
  let writing=false;
  try{
    const previous=await previousObservation(previousPath);
    if(previous!==undefined)planConfluenceSync(previous); // Validate the baseline before any remote read.
    const selected=provider==='fixture'?createConfluenceFixture():{config:resolveConfluenceConnector(environment),fetcher};
    if(previous!==undefined&&canonicalJson(previous.source)!==canonicalJson(selected.config.source))throw failure('CONFLUENCE_PREVIOUS_INVALID');
    const observation=await observeConfluenceSpace(selected.config,{fetch:selected.fetcher,signal});
    const plan=planConfluenceSync(observation,previous);
    const report={schemaVersion:'confluence-sync-report/v1',status:'completed',provider,observation,plan,
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    writing=true;await handle.writeFile(JSON.stringify(report,null,2)+'\n');await handle.sync();return report;
  }catch(error){
    const code=error instanceof ConfluenceConnectorError?error.code:['CONFLUENCE_PREVIOUS_INVALID'].includes(error?.code)?error.code:writing?'CONFLUENCE_OUTPUT_FAILED':'CONFLUENCE_PLAN_FAILED';
    if(!writing){writing=true;try{await handle.writeFile(JSON.stringify({schemaVersion:'confluence-sync-report/v1',status:'failed',error:{code},observation:null,plan:null,queueDispatched:false,checkpointAdvanced:false,productionCapable:false})+'\n');await handle.sync();}catch{throw failure('CONFLUENCE_OUTPUT_FAILED');}}
    throw failure(code);
  }finally{await handle.close();}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const controller=new AbortController(),abort=()=>controller.abort();process.once('SIGINT',abort);process.once('SIGTERM',abort);
  try{
    const options=parseArguments(process.argv.slice(2));
    if(options.help)process.stdout.write('Usage: node scripts/plan-confluence-sync.mjs --output report.json [--previous prior.json] [--provider configured --execute-read]\nDefault fixture uses no network. This command never publishes, withdraws, or advances a checkpoint.\n');
    else{const report=await runConfluencePlan(options,{signal:controller.signal});process.stdout.write(JSON.stringify({status:report.status,provider:report.provider,pages:report.observation.pages.length,added:report.plan.added.length,changed:report.plan.changed.length,noLongerVisible:report.plan.noLongerVisible.length,dispatchAllowed:false})+'\n');}
  }catch(error){process.stderr.write((error?.code??'CONFLUENCE_PLAN_FAILED')+'\n');process.exitCode=1;}
  finally{process.removeListener('SIGINT',abort);process.removeListener('SIGTERM',abort);}
}
