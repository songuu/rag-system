import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdir,open,realpath,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import path from 'node:path';
import {promisify} from 'node:util';
import {buildNextHostEnvironment,closeNextWorkspaceChild} from './next-workspace-host.mjs';
import {listenOnSafeLoopbackPort} from './safe-loopback-port.mjs';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms)),execute=promisify(execFile);

/** Disposable real Next HTTP host; this fixture never reads ambient application credentials. */
export async function startRetrievalRecordNextHost({directory}){
 assert.equal(process.env.RAG_RETRIEVAL_RECORDS_NEXT_ALLOW_LOCAL_DRILL,'1');
 const root=await realpath(process.cwd()),owned=await realpath(directory);
 assert.equal(path.dirname(owned),path.join(root,'.codex-tmp'));assert.match(path.basename(owned),/^t10d2b-next-[A-Za-z0-9]+$/);
 const reservation=createServer(),port=await listenOnSafeLoopbackPort(reservation);await new Promise(resolve=>reservation.close(resolve));
 const token=randomBytes(24).toString('hex'),origin='http://127.0.0.1:'+port;
 const routeDirectory=path.join(owned,'app/api/probe');await mkdir(routeDirectory,{recursive:true});
 const source=file=>JSON.stringify(path.relative(routeDirectory,path.join(root,file)).replaceAll('\\','/'));
 const rowsPath=path.join(owned,'terminal-rows.jsonl');
 await writeFile(path.join(owned,'package.json'),JSON.stringify({name:'isolated-retrieval-after-probe',private:true}));
 await writeFile(path.join(owned,'next.config.mjs'),'export default {devIndicators:false,experimental:{externalDir:true},typescript:{ignoreBuildErrors:true}};\n');
 await writeFile(path.join(owned,'app/layout.js'),'export default function Layout({children}) {return <html><body>{children}</body></html>;}\n');
 await writeFile(path.join(owned,'app/page.js'),'export default function Page(){return <p>Local lifecycle fixture</p>;}\n');
 const route=`import {appendFile,readFile} from 'node:fs/promises';
import {createAskRetrievalRecordLifecycle,admitCurrentAskRetrievalRecord} from ${source('src/lib/documents/retrieval-record-execution-context.ts')};
import {getRetrievalRecordRuntimeCounters} from ${source('src/lib/documents/retrieval-record-runtime.ts')};
import {executeAskRequest} from ${source('src/lib/rag/core/request-execution.ts')};
export const runtime='nodejs'; export const dynamic='force-dynamic'; export const maxDuration=10;
const env={RAG_ACCESS_MODE:'oidc',RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_RETRIEVAL_RECORDS_PROFILE:'retrieval-records/v2'};
const auth={actorId:'11111111-1111-4111-8111-111111111111',tenantId:'local-next-fixture',corpusId:'fixture',role:'viewer',accessMode:'oidc',requestId:'local-next'};
const rowFile=${JSON.stringify(rowsPath)},control=${JSON.stringify(token)};
async function writeRecord({record}){await appendFile(rowFile,JSON.stringify(record)+'\\n');}
async function failedWrite(){throw new Error('Fixed write failure');}
export async function GET(request){if(request.headers.get('x-fixture-control')!==control)return new Response(null,{status:404});
 let rows=[];try{rows=(await readFile(rowFile,'utf8')).trim().split('\\n').filter(Boolean).map(row=>JSON.parse(row));}catch(e){if(e.code!=='ENOENT')throw e;}
 return Response.json({rows,counters:getRetrievalRecordRuntimeCounters()},{headers:{'cache-control':'no-store'}});}
export async function POST(request){if(request.headers.get('x-fixture-control')!==control)return new Response(null,{status:404});
 const mode=new URL(request.url).searchParams.get('mode');if(!['success','delayed','invalid','timeout','direct','writefail'].includes(mode))return new Response(null,{status:400});
 const lifecycle=createAskRetrievalRecordLifecycle({startedAt:Date.now(),correlationRequestId:request.headers.get('x-request-id')??undefined},
  {env,write:mode==='writefail'?failedWrite:writeRecord});
 return lifecycle.run(()=>executeAskRequest(request,{requestId:'local-next',budgetMs:mode==='timeout'?30:2000,onTerminal:lifecycle.seal,
  execute:async()=>{if(mode!=='direct'){const port=admitCurrentAskRetrievalRecord({authorization:auth});port?.setResultCount(0);port?.observe({kind:'embedding',executed:false});}
   if(mode==='delayed'||mode==='timeout')await new Promise(resolve=>setTimeout(resolve,300));
   return mode==='invalid'?new Response('invalid-json'):Response.json({success:true,answer:'FIXED_ANSWER'});}}));}
`;
 await writeFile(path.join(routeDirectory,'route.js'),route);
 const environment=buildNextHostEnvironment(process.env,port);
 try{
  const built=await execute(process.execPath,[path.join(root,'node_modules/next/dist/bin/next'),'build',owned,'--webpack'],
   {cwd:root,env:environment,windowsHide:true,timeout:90_000,maxBuffer:2*1024*1024});
  await writeFile(path.join(owned,'next-build.log'),built.stdout+built.stderr);
 }catch(error){await writeFile(path.join(owned,'next-build.log'),String(error.stdout??'')+String(error.stderr??''));throw new Error('Isolated Next production build failed.');}
 const entry=path.join(owned,'host.cjs');
 await writeFile(entry,`const next=require('next'),http=require('node:http');
const app=next({dev:false,dir:__dirname,hostname:'127.0.0.1',port:${port}});const sockets=new Set();let server;
app.prepare().then(()=>{server=http.createServer(app.getRequestHandler());server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});server.listen(${port},'127.0.0.1');}).catch(()=>{process.exitCode=1;});
process.on('message',async message=>{if(message?.type!=='stop'||message.token!==${JSON.stringify(token)})return;try{for(const socket of sockets)socket.destroy();if(server)await new Promise(resolve=>server.close(resolve));await app.close();process.disconnect();}catch{process.exitCode=1;}});
`);
 const log=await open(path.join(owned,'next-host.log'),'wx');
 const child=spawn(process.execPath,[entry],{cwd:root,windowsHide:true,env:environment,stdio:['ignore',log.fd,log.fd,'ipc']});
 let spawnFailed=false,stopPromise;
 child.once('error',()=>{spawnFailed=true;});
 const close=()=>stopPromise??=(async()=>{
  if(child.connected)child.send({type:'stop',token});
  await Promise.race([new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',resolve);}),pause(5000)]);
  const result=await closeNextWorkspaceChild({child,log});
  await assert.rejects(fetch(origin+'/api/probe',{headers:{'x-fixture-control':token},signal:AbortSignal.timeout(1000)}));return result;
 })();
 const facts=async()=>{const response=await fetch(origin+'/api/probe',{headers:{'x-fixture-control':token},signal:AbortSignal.timeout(45_000)});assert.equal(response.status,200);return response.json();};
 const wait=async predicate=>{const end=Date.now()+10_000;while(Date.now()<end){const value=await facts();if(predicate(value))return value;await pause(25);}throw new Error('Next terminal fact was not observed before the local deadline.');};
 try{
  const deadline=Date.now()+60_000;let ready=false;
  while(Date.now()<deadline){if(spawnFailed||child.exitCode!==null||child.signalCode!==null)throw new Error('Owned Next lifecycle host exited before readiness.');
   try{await facts();ready=true;break;}catch{await pause(100);}}
  assert.equal(ready,true,'Owned Next lifecycle host did not become ready.');
  return {facts,close,waitForRows:count=>wait(value=>value.rows.length>=count),waitForCounter:(name,count)=>wait(value=>value.counters[name]>=count),
   ask:(mode,{sse=false,headers={}}={})=>fetch(origin+'/api/probe?mode='+mode,{method:'POST',headers:{'x-fixture-control':token,
    'content-type':'application/json',...(sse?{accept:'text/event-stream'}:{}),...headers},body:JSON.stringify({question:'PRIVATE_QUERY',entrypoint:'eval',evalRunId:'PRIVATE_PARENT'}),signal:AbortSignal.timeout(15_000)})};
 }catch(error){try{await close();}catch{error.cleanupConfirmed=false;}throw error;}
}
