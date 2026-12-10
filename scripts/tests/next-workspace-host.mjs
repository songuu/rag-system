import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {open,readFile,readdir,realpath,stat,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import path from 'node:path';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {listenOnSafeLoopbackPort} from './safe-loopback-port.mjs';

const SYSTEM_ENV=new Set(['PATH','SYSTEMROOT','WINDIR','TEMP','TMP','COMSPEC','PATHEXT','SYSTEMDRIVE','APPDATA','LOCALAPPDATA','USERPROFILE','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMDATA','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE']);
const PAGES=new Set(['/documents','/document-search','/auth','/favicon.ico']);
const CONTENT_TYPES={'.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.ico':'image/x-icon','.svg':'image/svg+xml'};
const ROUTER_HEADERS=['rsc','next-router-state-tree','next-router-prefetch','next-router-segment-prefetch','next-url','accept','accept-language','user-agent','cache-control','pragma','purpose','sec-purpose'];
const RESPONSE_HEADERS=['content-type','cache-control','vary','etag','x-nextjs-cache','x-nextjs-prerender','x-nextjs-stale-time','x-nextjs-postponed','location'];
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function within(base,target){const relative=path.relative(base,target);return relative!==''&&!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative);}

export function buildNextHostEnvironment(source,port){
  assert.ok(Number.isInteger(port)&&port>=49152&&port<=65535,'An owned high loopback port from 49152 to 65535 is required.');
  const env=Object.fromEntries(Object.entries(source).filter(([name])=>SYSTEM_ENV.has(name.toUpperCase())));
  return {...env,NODE_ENV:'production',HOSTNAME:'127.0.0.1',PORT:String(port),NEXT_TELEMETRY_DISABLED:'1',RAG_ACCESS_MODE:'oidc'};
}

export function classifyWorkspaceRequest(rawUrl,method){
  if(!['GET','HEAD'].includes(method)||typeof rawUrl!=='string'||!rawUrl.startsWith('/')||rawUrl.startsWith('//')||/[\\\u0000-\u001f\u007f]/.test(rawUrl))return null;
  let url,decoded;
  try{url=new URL(rawUrl,'http://127.0.0.1');decoded=decodeURIComponent(url.pathname);}catch{return null;}
  if(decoded.includes('%')||/[\\\u0000-\u001f\u007f]/.test(decoded))return null;
  if(PAGES.has(decoded))return {kind:'page',pathname:decoded,target:url.pathname+url.search};
  if(!decoded.startsWith('/_next/static/'))return null;
  const relative=decoded.slice('/_next/static/'.length);
  if(relative.split('/').some(piece=>!piece||piece==='.'||piece==='..')||!CONTENT_TYPES[path.extname(relative).toLowerCase()])return null;
  return {kind:'static',pathname:decoded,relative};
}

export async function verifyNextHostArtifact({artifactDirectory,buildIdPath}){
  const environmentFiles=(await readdir(artifactDirectory)).filter(name=>name==='.env'||name.startsWith('.env.'));
  assert.equal(environmentFiles.length,0,'Next fixture artifact contains ambient environment files.');
  const [rootId,artifactId,server,manifest]=await Promise.all([
    readFile(buildIdPath,'utf8'),readFile(path.join(artifactDirectory,'.next/BUILD_ID'),'utf8'),
    readFile(path.join(artifactDirectory,'server.js')),readFile(path.join(artifactDirectory,'.next/required-server-files.json'),'utf8'),
  ]);
  assert.ok(rootId.trim()&&rootId===artifactId,'Next fixture artifact build identity differs from frontend assets.');
  const config=JSON.parse(manifest).config;
  assert.deepEqual(config.env,{NEXT_PUBLIC_BASE_PATH:''},'Next fixture build must use the existing root-mounted frontend configuration.');
  return {buildId:rootId.trim(),serverSha256:sha(server),requiredServerFilesSha256:sha(Buffer.from(manifest)),environmentFiles:0};
}

export function createNextWorkspaceForwarder({origin,staticDirectory}){
  const upstream=new URL(origin);
  assert.ok(upstream.protocol==='http:'&&upstream.hostname==='127.0.0.1'&&upstream.port&&!upstream.username&&!upstream.password&&!upstream.search&&!upstream.hash&&upstream.pathname==='/','Only an explicit loopback Next origin is allowed.');
  const assetsRoot=path.resolve(staticDirectory);
  const report={pageResponses:[],rscResponses:[],staticAssets:{},apiRequestsForwarded:0};
  async function forward(incoming,outgoing){
    const route=classifyWorkspaceRequest(incoming.url,incoming.method);
    if(!route)return false;
    if(route.kind==='static'){
      try{
        const rootReal=await realpath(assetsRoot),file=await realpath(path.resolve(assetsRoot,route.relative));
        assert.ok(within(rootReal,file),'Static fixture asset escaped its build directory.');
        const info=await stat(file);assert.ok(info.isFile()&&info.size<=8*1024*1024,'Static fixture asset exceeds its explicit bound.');
        const bytes=await readFile(file);assert.ok(Object.keys(report.staticAssets).length<1000||route.relative in report.staticAssets);
        report.staticAssets[route.relative]=sha(bytes);
        outgoing.writeHead(200,{'content-type':CONTENT_TYPES[path.extname(file).toLowerCase()],'cache-control':'public,max-age=31536000,immutable'});
        outgoing.end(incoming.method==='HEAD'?undefined:bytes);
      }catch{
        if(!outgoing.headersSent)outgoing.writeHead(404,{'content-type':'text/plain'});
        outgoing.end('Fixture build asset unavailable.');
      }
      return true;
    }
    const controller=new AbortController();
    const closed=()=>{if(!outgoing.writableEnded)controller.abort();};
    outgoing.once('close',closed);
    try{
      const headers=new Headers();
      for(const name of ROUTER_HEADERS){const value=incoming.headers[name];if(typeof value==='string')headers.set(name,value);}
      const result=await fetch(new URL(route.target,upstream),{method:incoming.method,headers,redirect:'manual',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)])});
      const presented={};for(const name of RESPONSE_HEADERS){const value=result.headers.get(name);if(value!==null)presented[name]=value;}
      if(presented.location){const location=new URL(presented.location,upstream);assert.equal(location.origin,upstream.origin);presented.location=location.pathname+location.search;}
      outgoing.writeHead(result.status,presented);
      let size=0;const digest=createHash('sha256');
      if(result.body){
        const bounded=new Transform({transform(chunk,_encoding,done){size+=chunk.length;if(size>8*1024*1024){done(new Error('Next fixture frontend response exceeded its bound.'));return;}digest.update(chunk);done(null,chunk);}});
        await pipeline(Readable.fromWeb(result.body),bounded,outgoing);
      }else outgoing.end();
      const evidence={path:route.pathname,status:result.status,contentType:result.headers.get('content-type'),routerStatePresent:headers.has('next-router-state-tree'),bytes:size,bodySha256:digest.digest('hex')};
      assert.ok(report.pageResponses.length<500,'Next fixture request inventory exceeded its bound.');
      report.pageResponses.push(evidence);
      if(evidence.contentType?.includes('text/x-component'))report.rscResponses.push(evidence);
    }catch{
      if(!controller.signal.aborted&&!outgoing.destroyed){if(!outgoing.headersSent)outgoing.writeHead(502,{'content-type':'text/plain'});outgoing.end('Isolated Next frontend unavailable.');}
    }finally{outgoing.off('close',closed);}
    return true;
  }
  return {forward,facts:()=>structuredClone(report)};
}

async function reservePort(){
  const server=createServer(),port=await listenOnSafeLoopbackPort(server);
  await new Promise(resolve=>server.close(resolve));return port;
}

export async function closeNextWorkspaceChild({child,log,graceMs=5000,forceMs=3000}){
  try{
    try{
      if(child.exitCode===null&&child.signalCode===null){
        child.kill('SIGTERM');
        if(child.exitCode===null&&child.signalCode===null)await Promise.race([new Promise(resolve=>child.once('exit',resolve)),pause(graceMs)]);
        if(child.exitCode===null&&child.signalCode===null){
          child.kill('SIGKILL');
          if(child.exitCode===null&&child.signalCode===null)await Promise.race([new Promise(resolve=>child.once('exit',resolve)),pause(forceMs)]);
        }
      }
      assert.ok(child.exitCode!==null||child.signalCode!==null,'Owned Next child exit was not observed.');
    }finally{await log.close();}
  }catch{
    const error=new Error('Owned Next fixture resource cleanup could not be confirmed.');
    error.code='T10C2_NEXT_CLEANUP_UNCONFIRMED';error.cleanupConfirmed=false;throw error;
  }
  return {nextClosed:true,cleanupConfirmed:true};
}

export async function startNextWorkspaceHost({directory}){
  let child,log,close,stage='artifact';
  try{
    const root=process.cwd(),scratch=await realpath(path.join(root,'.codex-tmp')),owned=await realpath(directory);
    assert.ok(within(scratch,owned)&&/^t10c2-browser-[a-z0-9]+$/.test(path.basename(owned)),'Next fixture must use an owned T10c2 directory.');
    const artifactDirectory=path.join(root,'.next/standalone');
    const artifact=await verifyNextHostArtifact({artifactDirectory,buildIdPath:path.join(root,'.next/BUILD_ID')});
    const port=await reservePort(),env=buildNextHostEnvironment(process.env,port);
    stage='spawn';log=await open(path.join(owned,'next.log'),'wx');
    child=spawn(process.execPath,[path.join(artifactDirectory,'server.js')],{cwd:artifactDirectory,env,windowsHide:true,stdio:['ignore',log.fd,log.fd]});
    let spawnFailure;child.once('error',error=>{spawnFailure=error.code??'SPAWN_FAILED';});
    let stopPromise;close=()=>stopPromise??=closeNextWorkspaceChild({child,log});
    await writeFile(path.join(owned,'next-owner.json'),JSON.stringify({pid:child.pid??null,ownerPid:process.pid,port,serverPath:path.join(artifactDirectory,'server.js'),serverSha256:artifact.serverSha256}),{flag:'wx'});
    stage='readiness';const origin='http://127.0.0.1:'+port;
    const deadline=Date.now()+30_000;let ready=false;
    while(Date.now()<deadline){
      assert.ok(!spawnFailure&&child.exitCode===null&&child.signalCode===null,'Owned Next child exited before readiness.');
      try{const result=await fetch(origin+'/documents',{signal:AbortSignal.timeout(1500)});const html=await result.text();if(result.status===200&&html.includes('/_next/static/')){ready=true;break;}}catch{/* The fixed loopback child can still be starting. */}
      await pause(100);
    }
    assert.ok(ready,'Owned Next frontend did not become ready within its startup budget.');
    const proxy=createNextWorkspaceForwarder({origin,staticDirectory:path.join(root,'.next/static')});
    return {origin,forward:proxy.forward,facts:()=>({mode:'actual-next-standalone',nextPid:child.pid,environmentNames:Object.keys(env).sort(),linkAdapterUsed:false,syntheticFrontend:false,...artifact,...proxy.facts()}),close};
  }catch{
    let cleanupConfirmed=true;
    try{if(child)await(close?close():closeNextWorkspaceChild({child,log}));else if(log)await log.close();}catch{cleanupConfirmed=false;}
    const error=new Error('Isolated Next fixture startup failed during '+stage+'.');
    error.code=cleanupConfirmed?'T10C2_NEXT_STARTUP_FAILED':'T10C2_NEXT_CLEANUP_UNCONFIRMED';error.cleanupConfirmed=cleanupConfirmed;throw error;
  }
}
