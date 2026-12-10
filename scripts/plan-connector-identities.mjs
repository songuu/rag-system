#!/usr/bin/env node
import {open} from 'node:fs/promises';
import {registerHooks} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(error){if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(s)&&!path.extname(s))return next(s+'.ts',c);throw error;}}});
const {createConnectorDocumentIdentities,ConnectorIdentityError}=await import('../src/lib/documents/connector-document-identity.ts');
const failure=code=>Object.assign(new Error(code),{code});
function validate(options){
  if(typeof options?.observation!=='string'||!options.observation||typeof options.output!=='string'||path.extname(options.output)!=='.json'
    ||path.resolve(options.observation)===path.resolve(options.output))throw failure('CONNECTOR_IDENTITY_ARGUMENT_INVALID');
}
export function parseArguments(args){
  const options={},seen=new Set();
  for(let index=0;index<args.length;index++){
    const flag=args[index];if(seen.has(flag))throw failure('CONNECTOR_IDENTITY_ARGUMENT_INVALID');seen.add(flag);
    if(flag==='--help'||flag==='-h'){options.help=true;continue;}
    if(!['--observation','--output'].includes(flag))throw failure('CONNECTOR_IDENTITY_ARGUMENT_INVALID');
    const value=args[++index];if(!value||value.startsWith('--'))throw failure('CONNECTOR_IDENTITY_ARGUMENT_INVALID');options[flag.slice(2)]=value;
  }if(!options.help)validate(options);return options;
}
async function readObservation(filename,signal){
  let handle;try{
    signal?.throwIfAborted();handle=await open(filename,'r');const stat=await handle.stat();if(!stat.isFile()||stat.size>1024*1024)throw failure('CONNECTOR_IDENTITY_INPUT_INVALID');
    const chunks=[];let size=0;
    for(;;){signal?.throwIfAborted();const buffer=Buffer.alloc(64*1024),{bytesRead}=await handle.read(buffer);if(!bytesRead)break;size+=bytesRead;if(size>1024*1024)throw failure('CONNECTOR_IDENTITY_INPUT_INVALID');chunks.push(buffer.subarray(0,bytesRead));}
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    const provider=/^(confluence|webdav|s3)-sync-report\/v1$/.exec(value?.schemaVersion??'')?.[1];
    if(provider){if(value.status!=='completed'||value.observation?.schemaVersion!==provider+'-observation/v1')throw failure('CONNECTOR_IDENTITY_INPUT_INVALID');return value.observation;}
    return value;
  }catch{throw failure('CONNECTOR_IDENTITY_INPUT_INVALID');}finally{await handle?.close();}
}
export async function runConnectorIdentityPlan(options,{signal}={}){
  const captured={observation:options?.observation,output:options?.output};validate(captured);
  const input=path.resolve(captured.observation),output=path.resolve(captured.output);
  let handle;try{handle=await open(output,'wx',0o600);}catch(error){throw failure(error?.code==='EEXIST'?'CONNECTOR_IDENTITY_OUTPUT_EXISTS':'CONNECTOR_IDENTITY_OUTPUT_FAILED');}
  let writing=false;
  try{
    signal?.throwIfAborted();const manifest=createConnectorDocumentIdentities(await readObservation(input,signal));signal?.throwIfAborted();
    const report={schemaVersion:'connector-identity-report/v1',status:'completed',manifest,queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    writing=true;await handle.writeFile(JSON.stringify(report,null,2)+'\n');await handle.sync();return report;
  }catch(error){
    const code=writing?'CONNECTOR_IDENTITY_OUTPUT_FAILED':signal?.aborted?'CONNECTOR_IDENTITY_CANCELLED':error instanceof ConnectorIdentityError?error.code:
      error?.code==='CONNECTOR_IDENTITY_INPUT_INVALID'?error.code:'CONNECTOR_IDENTITY_FAILED';
    if(!writing){writing=true;try{await handle.writeFile(JSON.stringify({schemaVersion:'connector-identity-report/v1',status:'failed',error:{code},manifest:null,
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false})+'\n');await handle.sync();}catch{throw failure('CONNECTOR_IDENTITY_OUTPUT_FAILED');}}
    throw failure(code);
  }finally{await handle.close();}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const controller=new AbortController(),abort=()=>controller.abort();process.once('SIGINT',abort);process.once('SIGTERM',abort);
  try{
    const options=parseArguments(process.argv.slice(2));
    if(options.help)process.stdout.write('Usage: node scripts/plan-connector-identities.mjs --observation local-observation.json --output identities.json\nAccepts a complete Confluence/WebDAV/S3 observation or matching completed sync report. Local files only. Logical identities are unbound; they do not authorize T05, persist mappings, publish, delete, or advance checkpoints.\n');
    else{const report=await runConnectorIdentityPlan(options,{signal:controller.signal});process.stdout.write(JSON.stringify({status:report.status,provider:report.manifest.provider,documentCount:report.manifest.documentCount,manifestDigest:report.manifest.manifestDigest,mappingStatus:report.manifest.mappingStatus,dispatchAllowed:false})+'\n');}
  }catch(error){process.stderr.write((error?.code??'CONNECTOR_IDENTITY_FAILED')+'\n');process.exitCode=1;}
  finally{process.removeListener('SIGINT',abort);process.removeListener('SIGTERM',abort);}
}
