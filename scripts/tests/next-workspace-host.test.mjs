import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {EventEmitter} from 'node:events';
import * as cleanupModule from './next-workspace-host.mjs';
import {buildNextHostEnvironment,classifyWorkspaceRequest,createNextWorkspaceForwarder,verifyNextHostArtifact} from './next-workspace-host.mjs';
import {listenOnSafeLoopbackPort} from './safe-loopback-port.mjs';

test('an owned Next child that cannot be stopped explicitly propagates cleanup uncertainty',async()=>{
  const child=new EventEmitter();Object.assign(child,{exitCode:null,signalCode:null,kill(){return false;}});
  let logClosed=false;
  await assert.rejects(cleanupModule.closeNextWorkspaceChild({child,log:{async close(){logClosed=true;}},graceMs:2,forceMs:2}),
    error=>error.code==='T10C2_NEXT_CLEANUP_UNCONFIRMED'&&error.cleanupConfirmed===false);
  assert.ok(logClosed);
});
test('known Next exit closes the parent log and confirms only its owned child',async()=>{
  const child=new EventEmitter();let stops=0,logClosed=false;
  Object.assign(child,{exitCode:null,signalCode:null,kill(){stops++;this.signalCode='SIGTERM';return true;}});
  assert.deepEqual(await cleanupModule.closeNextWorkspaceChild({child,log:{async close(){logClosed=true;}},graceMs:2,forceMs:2}),{nextClosed:true,cleanupConfirmed:true});
  assert.equal(stops,1);assert.ok(logClosed);
});
test('a log-close failure is also an unconfirmed resource cleanup',async()=>{
  await assert.rejects(cleanupModule.closeNextWorkspaceChild({child:{exitCode:0,signalCode:null},log:{async close(){throw Object.assign(new Error('private error'),{code:'EACCES'});}}}),
    error=>error.code==='T10C2_NEXT_CLEANUP_UNCONFIRMED'&&error.cleanupConfirmed===false&&!error.message.includes('private error'));
});

test('Next child environment excludes inherited credentials, loaders and remote service settings',()=>{
  const env=buildNextHostEnvironment({PATH:'fixture-path',SYSTEMROOT:'C:/Windows',POSTGRES_URL:'PRIVATE_DB',OPENAI_API_KEY:'PRIVATE_KEY',NODE_OPTIONS:'--import PRIVATE_LOADER',RAG_ACCESS_MODE:'local-dev',HTTP_PROXY:'PRIVATE_PROXY'},55000);
  assert.equal(env.PATH,'fixture-path');assert.equal(env.NODE_ENV,'production');assert.equal(env.HOSTNAME,'127.0.0.1');assert.equal(env.PORT,'55000');
  for(const name of ['POSTGRES_URL','OPENAI_API_KEY','NODE_OPTIONS','HTTP_PROXY'])assert.ok(!(name in env));
  assert.equal(env.RAG_ACCESS_MODE,'oidc');
  for(const port of [49152,65535])assert.equal(buildNextHostEnvironment({},port).PORT,String(port));
  for(const port of [0,3000,6665,6666,12345,49151,-1,65536,1.1,'55000'])assert.throws(()=>buildNextHostEnvironment({},port));
});
test('gateway only classifies actual frontend reads and rejects API, mutation and traversal targets',()=>{
  assert.equal(classifyWorkspaceRequest('/documents?workspaceId=tenant&corpusId=a','GET')?.kind,'page');
  assert.equal(classifyWorkspaceRequest('/document-search?_rsc=123','GET')?.kind,'page');
  assert.equal(classifyWorkspaceRequest('/auth','HEAD')?.kind,'page');
  assert.equal(classifyWorkspaceRequest('/_next/static/chunks/abc.js','GET')?.kind,'static');
  for(const url of ['/rag-api/documents','/api/auth/session','/','http://foreign.invalid/documents','/_next/static/../../.env','/_next/static/%2e%2e/server.js','/_next/static/chunks/x.map','/_next/static/a%5cb.js','/_next/static/%252e%252e/secret.js'])assert.equal(classifyWorkspaceRequest(url,'GET'),null,url);
  assert.equal(classifyWorkspaceRequest('/documents','POST'),null);
});
test('artifact guard rejects ambient dotenv files and mismatched frontend build IDs before process launch',async()=>{
  const workspace=path.resolve('.codex-tmp');await mkdir(workspace,{recursive:true});
  const directory=await mkdtemp(path.join(workspace,'t10c2-host-guard-'));assert.ok(directory.startsWith(workspace+path.sep));
  try{
    const artifact=path.join(directory,'artifact');await mkdir(path.join(artifact,'.next'),{recursive:true});
    await writeFile(path.join(artifact,'server.js'),'// synthetic guard fixture');await writeFile(path.join(artifact,'.next/BUILD_ID'),'same');
    await writeFile(path.join(artifact,'.next/required-server-files.json'),JSON.stringify({config:{env:{NEXT_PUBLIC_BASE_PATH:''}}}));
    await writeFile(path.join(directory,'BUILD_ID'),'same');
    await writeFile(path.join(artifact,'.env.local'),'PRIVATE_ENV');
    await assert.rejects(verifyNextHostArtifact({artifactDirectory:artifact,buildIdPath:path.join(directory,'BUILD_ID')}),/environment files/i);
    await rm(path.join(artifact,'.env.local'));await writeFile(path.join(directory,'BUILD_ID'),'other');
    await assert.rejects(verifyNextHostArtifact({artifactDirectory:artifact,buildIdPath:path.join(directory,'BUILD_ID')}),/build identity/i);
  }finally{assert.ok(path.resolve(directory).startsWith(workspace+path.sep));await rm(directory,{recursive:true,force:true});}
});
test('real loopback forwarder preserves RSC routing headers, strips credentials and never forwards an API or mutation',async()=>{
  const workspace=path.resolve('.codex-tmp');await mkdir(workspace,{recursive:true});const directory=await mkdtemp(path.join(workspace,'t10c2-host-proxy-'));
  const seen=[];let gateway,upstream;
  try{
    await mkdir(path.join(directory,'chunks'));await writeFile(path.join(directory,'chunks/test.js'),'window.fixtureAsset=true;');
    upstream=createServer((req,res)=>{seen.push({method:req.method,url:req.url,headers:req.headers});res.writeHead(200,{'content-type':req.headers.rsc?'text/x-component':'text/html'});res.end(req.headers.rsc?'FLIGHT fixture':'<html>fixture</html>');});
    await listenOnSafeLoopbackPort(upstream);
    assert.equal(upstream.address().address,'127.0.0.1');assert.ok(upstream.address().port>=49152&&upstream.address().port<=65535);
    const host=createNextWorkspaceForwarder({origin:'http://127.0.0.1:'+upstream.address().port,staticDirectory:directory});
    gateway=createServer((req,res)=>{void host.forward(req,res).then(handled=>{if(!handled){res.writeHead(404);res.end();}}).catch(()=>{res.destroy();});});
    await listenOnSafeLoopbackPort(gateway);
    assert.equal(gateway.address().address,'127.0.0.1');assert.ok(gateway.address().port>=49152&&gateway.address().port<=65535);
    const base='http://127.0.0.1:'+gateway.address().port;
    const response=await fetch(base+'/document-search?q=PRIVATE_QUERY&_rsc=abc',{headers:{rsc:'1','next-router-state-tree':'fixture-tree','next-url':'/documents','cookie':'PRIVATE_COOKIE','authorization':'Bearer PRIVATE_KEY','x-rag-corpus-id':'PRIVATE_CORPUS'}});
    assert.equal(await response.text(),'FLIGHT fixture');assert.equal(seen[0].headers.rsc,'1');assert.equal(seen[0].headers['next-router-state-tree'],'fixture-tree');
    for(const key of ['cookie','authorization','x-rag-corpus-id'])assert.equal(seen[0].headers[key],undefined);
    assert.equal((await fetch(base+'/rag-api/documents')).status,404);assert.equal((await fetch(base+'/documents',{method:'POST'})).status,404);assert.equal(seen.length,1);
    assert.equal(await(await fetch(base+'/_next/static/chunks/test.js')).text(),await readFile(path.join(directory,'chunks/test.js'),'utf8'));
    const facts=host.facts();assert.equal(facts.rscResponses.length,1);assert.ok(facts.rscResponses[0].routerStatePresent);assert.ok(!JSON.stringify(facts).includes('PRIVATE_'));
    assert.equal(Object.keys(facts.staticAssets).length,1);
  }finally{
    for(const server of [gateway,upstream])if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    assert.ok(path.resolve(directory).startsWith(workspace+path.sep));await rm(directory,{recursive:true,force:true});
  }
});
