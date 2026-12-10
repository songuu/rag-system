import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {lstat,mkdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {validateRetrievalRecordsBrowserOptions} from './retrieval-records-browser-fixture.mjs';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function retrievalWorkspaceOption(tenantId,corpusId){
 for(const id of [tenantId,corpusId])assert.match(id,/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
 return JSON.stringify([tenantId,corpusId]);
}
function closed(value,keys){
 assert.ok(value&&typeof value==='object'&&!Array.isArray(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));
 assert.deepEqual(Reflect.ownKeys(value).sort(),[...keys].sort());
 for(const key of keys)assert.ok('value' in Object.getOwnPropertyDescriptor(value,key));
}
export function validateRetrievalRecordsAcceptanceState(value){
 closed(value,['accounts','cleanupId','control','pid','scope','url']);
 assert.ok(Number.isSafeInteger(value.pid)&&value.pid>0);assert.match(value.control,/^[0-9a-f]{48}$/);assert.match(value.cleanupId,UUID);
 const base=new URL(value.url);assert.equal(base.protocol,'http:');assert.equal(base.hostname,'127.0.0.1');
 assert.equal(base.username,'');assert.equal(base.password,'');assert.equal(base.pathname,'/');assert.equal(base.search,'');assert.equal(base.hash,'');
 assert.ok(Number(base.port)>=49152&&Number(base.port)<=65535);
 closed(value.scope,['tenantId','corpora']);assert.deepEqual(value.scope,{tenantId:'t10c2-browser-tenant',corpora:['corpus-a','corpus-b']});
 closed(value.accounts,['alice','bob','member','viewer']);const principals=new Set();
 for(const [account,identity]of Object.entries(value.accounts)){
  closed(identity,['displayName','principalId','role']);assert.match(identity.principalId,UUID);assert.ok(!principals.has(identity.principalId));principals.add(identity.principalId);
  assert.equal(identity.displayName,account[0].toUpperCase()+account.slice(1));assert.equal(identity.role,['alice','bob'].includes(account)?'admin':account);
 }
 return value;
}

export async function main(args=process.argv.slice(2)){
 assert.equal(args.length,1);const {runName}=validateRetrievalRecordsBrowserOptions({runName:args[0]});
 const directory=path.resolve('.codex-tmp',runName),fixture=validateRetrievalRecordsAcceptanceState(JSON.parse(await readFile(path.join(directory,'state.json'),'utf8')));
 const owner=JSON.parse(await readFile(path.join(directory,'fixture-owner.json'),'utf8'));
 assert.equal(owner.runName,runName);assert.equal(owner.pid,fixture.pid);
 const info=await lstat(directory),stateInfo=await lstat(path.join(directory,'state.json'));
 assert.ok(info.isDirectory()&&!info.isSymbolicLink()&&stateInfo.isFile()&&!stateInfo.isSymbolicLink());
 assert.equal(path.dirname(await realpath(directory)),await realpath(path.resolve('.codex-tmp')));
 const base=new URL(fixture.url),profile=path.join(directory,'chrome-profile');
 await writeFile(path.join(directory,'acceptance-owner.json'),JSON.stringify({pid:process.pid,runName}),{flag:'wx'});await mkdir(profile);
 const browser=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
  '--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking',
  '--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank',
 ],{windowsHide:true,stdio:'ignore'});
 const report={profile:'t10d2b-chrome-records-acceptance/v2',status:'running',checks:[],screenshots:[],pageErrors:[],blockedExternalOrigins:[],
  nativeDatabase:true,nativeDatabaseScope:'auth-knowledge-config-and-retrieval-records',actualNextRoutingAccepted:false,
  actualIndexRetrieval:false,fixedRetrievalOnly:true,externalModelCalled:false,productionActivated:false};
 const tenant=fixture.scope.tenantId,[corpA,corpB]=fixture.scope.corpora,pages=[];
 const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 async function until(work,label,timeout=25000){const end=performance.now()+timeout;while(performance.now()<end){const value=await work();if(value)return value;await pause(40);}throw Error('Records browser timed out: '+label);}
 const panel='document.querySelector(\'section[aria-label="检索记录"]\')';
 const selection='document.querySelector(\'select[aria-label="当前知识库"]\')';
 const button=label=>`[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
 const record=id=>`document.querySelector('article[data-retrieval-execution="${id}"]')`;
 const scoped=(pathname,corpus=corpA)=>pathname+'?workspaceId='+encodeURIComponent(tenant)+'&corpusId='+encodeURIComponent(corpus);
 let primary;
 async function connect(target){
  assert.equal(new URL(target.webSocketDebuggerUrl).hostname,'127.0.0.1');const socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  let sequence=0;const pending=new Map();
  const reject=()=>{for(const value of pending.values()){clearTimeout(value.timer);value.reject(Error('Owned records tab closed.'));}pending.clear();};
  socket.addEventListener('close',reject);
  const command=(method,params={})=>new Promise((resolve,rejectCall)=>{
   const id=++sequence,timer=setTimeout(()=>{pending.delete(id);rejectCall(Error('Chrome command timed out: '+method));},20000);
   pending.set(id,{resolve,reject:rejectCall,timer});socket.send(JSON.stringify({id,method,params}));
  });
  socket.addEventListener('message',event=>{
   const message=JSON.parse(String(event.data));
   if(message.id){const value=pending.get(message.id);if(!value)return;pending.delete(message.id);clearTimeout(value.timer);
    if(message.error)value.reject(Error('Chrome rejected '+message.error.message));else value.resolve(message.result);
   }else if(message.method==='Runtime.exceptionThrown')report.pageErrors.push(message.params.exceptionDetails.text);
   else if(message.method==='Fetch.requestPaused'){
    const request=message.params,origin=new URL(request.request.url).origin,allowed=origin===base.origin;
    if(!allowed)report.blockedExternalOrigins.push(origin);
    void command(allowed?'Fetch.continueRequest':'Fetch.failRequest',{requestId:request.requestId,...(!allowed?{errorReason:'BlockedByClient'}:{})}).catch(()=>{});
   }
  });
  const evaluate=async expression=>{const result=await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
   if(result.exceptionDetails)throw Error('Records browser expression failed: '+result.exceptionDetails.text);return result.result.value;};
  const page={command,evaluate,close(){socket.close();reject();}};pages.push(page);
  await command('Page.enable');await command('Runtime.enable');await command('Network.enable');await command('Fetch.enable',{patterns:[{urlPattern:'*'}]});
  await command('Page.addScriptToEvaluateOnNewDocument',{source:'window.__t10d2aDocumentIdentity=crypto.randomUUID();'});
  await command('Emulation.setDeviceMetricsOverride',{width:1365,height:1100,deviceScaleFactor:1,mobile:false});
  await command('Emulation.setFocusEmulationEnabled',{enabled:true});return page;
 }
 async function navigate(relative){const target=new URL(relative,base).href;await primary.command('Page.navigate',{url:target});
  await until(()=>primary.evaluate(`location.href===${JSON.stringify(target)}&&document.readyState==='complete'&&Boolean(window.__t10d2aDocumentIdentity)&&Boolean(${selection})&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]')`),'actual workspace document');}
 async function click(expression){const position=await until(()=>primary.evaluate(`(async()=>{const e=${expression};if(!e||e.disabled||e.closest('[inert]'))return null;
   e.scrollIntoView({block:'center',behavior:'instant'});await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
   const first=e.getBoundingClientRect();await new Promise(requestAnimationFrame);const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);
   return Math.abs(first.x-r.x)<=.5&&Math.abs(first.y-r.y)<=.5&&r.width&&r.height&&hit&&e.contains(hit)?{x,y}:null;})()`),'visible pointer target');
  await primary.command('Input.dispatchMouseEvent',{type:'mouseMoved',...position});await primary.command('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...position});
  await primary.command('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...position});
 }
 const stats=()=>primary.evaluate("fetch('/__fixture/stats',{cache:'no-store'}).then(r=>r.json())");
 const control=(value,records=false)=>primary.evaluate(`fetch(${JSON.stringify(records?'/__fixture/records-control':'/__fixture/control')},{method:'POST',headers:{'content-type':'application/json','x-t10c2-control':${JSON.stringify(fixture.control)}},body:${JSON.stringify(JSON.stringify(value))}}).then(async r=>{if(!r.ok)throw Error('Owned records fixture control rejected');return r.json();})`);
 const panelText=()=>primary.evaluate(`${panel}?.textContent??''`);
 const ready=()=>until(()=>primary.evaluate(`${panel}?.dataset.retrievalRecordsState==='ready'&&!${panel}.closest('[hidden],[inert]')&&!${button('刷新记录')}?.disabled`),'record page ready');
 const rowIds=()=>primary.evaluate(`[...${panel}.querySelectorAll('article[data-retrieval-execution]')].map(e=>e.dataset.retrievalExecution)`);
 async function screenshot(name){await primary.evaluate(`${panel}.scrollIntoView({block:'center',behavior:'instant'})`);
  const value=await primary.command('Page.captureScreenshot',{format:'png',captureBeyondViewport:false}),output=path.join(directory,name+'.png');
  await writeFile(output,Buffer.from(value.data,'base64'),{flag:'wx'});report.screenshots.push(output);}
 async function search(query){await until(()=>primary.evaluate(`Boolean(document.querySelector('input[aria-label="文档搜索词"]'))&&!document.querySelector('input[aria-label="文档搜索词"]').disabled`),'search input enabled');
  await click('document.querySelector(\'input[aria-label="文档搜索词"]\')');
  await primary.command('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
  await primary.command('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});await primary.command('Input.insertText',{text:query});
  const before=(await stats()).retrievalRecords.requests.filter(item=>item.path==='/rag-api/document-search'&&item.method==='POST').length;
  await click(button('搜索文档'));await until(async()=>(await stats()).retrievalRecords.requests.filter(item=>item.path==='/rag-api/document-search'&&item.method==='POST').length===before+1,'one actual search POST');
  const last=(await stats()).retrievalRecords.requests.filter(item=>item.path==='/rag-api/document-search'&&item.method==='POST').at(-1);assert.match(last.executionId,UUID);return last;
 }
 async function changeAccount(account,corpus=corpA){await control({account});await primary.evaluate("window.dispatchEvent(new Event('focus'))");await navigate(scoped('/document-search',corpus));await ready();}
 try{
  browser.once('error',error=>{report.launchError=error.code??error.name;});
  const port=await until(async()=>{try{return Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{return 0;}},'owned Chrome endpoint');
  assert.ok(Number.isInteger(port)&&port>0&&port<=65535);
  const targets=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();primary=await connect(targets.find(target=>target.type==='page'));
  await primary.command('Page.bringToFront');await navigate(scoped('/documents'));
  const identity=await primary.evaluate('window.__t10d2aDocumentIdentity');
  await click(`[...document.querySelectorAll('nav[aria-label="知识库工作区"] a')].find(e=>e.textContent.includes('文档搜索'))`);
  await until(()=>primary.evaluate("location.pathname==='/document-search'&&Boolean(document.querySelector('input[aria-label=\"文档搜索词\"]'))"),'actual Next search Link');await ready();
  assert.equal(await primary.evaluate('window.__t10d2aDocumentIdentity'),identity);assert.match(await panelText(),/暂无检索记录/);
  await screenshot('records-empty-desktop');report.checks.push('R01 actual standalone Next Link/RSC and independent empty record panel');

  await control({action:'pause',paused:true},true);const success=await search('PRIVATE_RECORD_QUERY_BROWSER');assert.equal(success.state,'scheduled');assert.equal(success.status,200);
  await ready();assert.match(await panelText(),/保存状态尚未确认/);assert.doesNotMatch(await panelText(),/保存成功|已保存|PRIVATE_RECORD_QUERY_BROWSER/);
  const beforeDrain=(await stats()).retrievalRecords.retrievalCalls;
  await control({action:'drain'},true);await click(button('刷新记录'));await ready();
  await until(()=>primary.evaluate(`Boolean(${record(success.executionId)})`),'actual committed execution read');
  assert.match(await panelText(),/搜索成功/);assert.match(await panelText(),/未执行/);
  assert.equal(await primary.evaluate(`[...${record(success.executionId)}.querySelectorAll('dt')].find(e=>e.textContent==='返回证据数')?.nextElementSibling?.textContent`),'0');
  assert.equal((await stats()).retrievalRecords.retrievalCalls,beforeDrain);await screenshot('records-saved-desktop');
  report.checks.push('R02 scheduled is never saved; read-only refresh observes actual committed zero-result and unexecuted embedding metadata');
  await control({action:'pause',paused:false},true);

  for(const [mode,label,code]of [['failed','搜索失败','SEARCH_FAILED'],['timed-out','搜索超时','SEARCH_TIMEOUT'],['cancelled','观察到取消','SEARCH_CANCELLED']]){
   await control({action:'mode',mode},true);const result=await search('PRIVATE_RECORD_'+mode);assert.equal(result.status,503);
   await control({action:'drain'},true);await ready();await click(button('刷新记录'));await ready();
   await until(()=>primary.evaluate(`${record(result.executionId)}?.textContent.includes(${JSON.stringify(code)})`),'fixed server terminal '+mode);
   assert.ok((await panelText()).includes(label));
  }
  await control({action:'mode',mode:'success'},true);report.checks.push('R03 actual server failure/timeout/cancel each persists one fixed terminal without search replay');

  await control({action:'seed',account:'alice',corpusId:corpA,count:21},true);await click(button('刷新记录'));await ready();
  const first=await rowIds();assert.equal(first.length,20);assert.equal(await primary.evaluate(`${button('下一页')}.disabled`),false);
  assert.match(await panelText(),/问答成功/);assert.match(await panelText(),/评测成功/);assert.match(await panelText(),/评测运行 ID/);
  await primary.evaluate(`${panel}.querySelectorAll('article details').forEach(e=>{if(e.parentElement.textContent.includes('评测成功'))e.open=true;})`);
  await screenshot('records-three-entrypoints-desktop');report.checks.push('R04b real v2 metadata page distinguishes search/Ask/eval and shows server eval run UUID; seeded records only');
  await click(button('下一页'));await ready();const second=await rowIds();assert.ok(second.length>0&&second.length<=20);assert.ok(second.every(id=>!first.includes(id)));
  assert.equal(await primary.evaluate(`${button('下一页')}.disabled`),true);await click(button('刷新记录'));await ready();assert.deepEqual(await rowIds(),first);
  report.checks.push('R04 bounded 20-row cursor pagination replaces one page; manual refresh returns to own first page');

  const optionB=retrievalWorkspaceOption(tenant,corpB);
  await primary.evaluate(`${selection}.value=${JSON.stringify(optionB)};${selection}.dispatchEvent(new Event('change',{bubbles:true}));`);
  await until(()=>primary.evaluate(`new URL(location.href).searchParams.get('corpusId')===${JSON.stringify(corpB)}&&${selection}.value===${JSON.stringify(optionB)}`),'actual corpus selection committed');await ready();
  assert.deepEqual(await rowIds(),[]);assert.ok(!(await panelText()).includes(success.executionId));
  const seeded=await control({action:'seed',account:'bob',corpusId:corpB,count:1},true);await changeAccount('bob',corpB);
  assert.deepEqual(await rowIds(),seeded.executionIds);assert.ok(!(await panelText()).includes(success.executionId));
  await changeAccount('viewer',corpA);assert.deepEqual(await rowIds(),[]);
  await control({action:'seed',account:'viewer',corpusId:corpA,count:1},true);await click(button('刷新记录'));await ready();assert.equal((await rowIds()).length,1);
  await changeAccount('alice',corpA);await control({access:{account:'alice',action:'grant',corpusId:corpA,role:'viewer'}});await primary.evaluate("window.dispatchEvent(new Event('focus'))");
  await until(()=>primary.evaluate(`!${panel}`),'role-only identity invalidation removes old protected page');
  await navigate(scoped('/document-search'));await ready();
  // Query metadata filters also use fieldset; identify only the privileged tuning legend.
  assert.equal(await primary.evaluate("[...document.querySelectorAll('fieldset legend')].some(e=>e.textContent==='检索测试台')"),false);
  const roleChecks=await primary.evaluate(`Promise.all(['query','ingest'].map(async capability=>{const response=await fetch('/__fixture/probe?capability='+capability,
    {cache:'no-store',headers:{'x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpA)},'x-rag-expected-principal-id':${JSON.stringify(fixture.accounts.alice.principalId)}}});
    return {capability,status:response.status,body:await response.json()};}))`);
  assert.equal(roleChecks[0].status,200);assert.equal(roleChecks[0].body.role,'viewer');
  assert.equal(roleChecks[1].status,403);assert.equal(roleChecks[1].body.error.code,'RAG_CAPABILITY_FORBIDDEN');
  report.checks.push('R05 native principal/corpus isolation and role-only invalidation; viewer reads own history without ingest elevation');

  const callsBeforeUnavailable=(await stats()).retrievalRecords.retrievalCalls;await control({action:'available',available:false},true);
  await click(button('刷新记录'));await until(()=>primary.evaluate(`${panel}?.dataset.retrievalRecordsState==='unavailable'`),'explicit unavailable state');
  assert.match(await panelText(),/记录暂不可用/);assert.doesNotMatch(await panelText(),/暂无检索记录/);assert.deepEqual(await rowIds(),[]);
  assert.equal((await stats()).retrievalRecords.retrievalCalls,callsBeforeUnavailable);
  await primary.command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await screenshot('records-unavailable-mobile');
  await primary.command('Emulation.setDeviceMetricsOverride',{width:1365,height:1100,deviceScaleFactor:1,mobile:false});
  await control({action:'available',available:true},true);await click(button('刷新记录'));await ready();
  report.checks.push('R06 missing record capability is unavailable rather than empty and cannot re-run retrieval; mobile state captured');

  const privacy=await primary.evaluate(`({panel:${panel}.textContent,local:[...Object.keys(localStorage)].map(k=>[k,localStorage.getItem(k)]),session:[...Object.keys(sessionStorage)].map(k=>[k,sessionStorage.getItem(k)]),links:[...${panel}.querySelectorAll('a')].map(e=>e.href)})`);
  assert.ok(!JSON.stringify(privacy).includes('PRIVATE_RECORD_'));assert.ok(!/rg[asl]_[A-Za-z0-9_-]{43}/.test(JSON.stringify(privacy)));assert.deepEqual(privacy.links,[]);
  const final=await stats();assert.equal(final.next.mode,'actual-next-standalone');assert.ok(!final.next.linkAdapterUsed&&!final.next.syntheticFrontend);
  assert.ok(final.next.rscResponses.some(item=>item.status===200&&item.contentType?.includes('text/x-component')&&item.bytes>0));
  assert.equal(final.native.migrationCount,54);assert.equal(final.nativeRetrievalRecords,true);assert.equal(final.retrievalRecords.nativeRecordStore,true);
  assert.equal(final.retrievalRecords.externalModelCalled,false);assert.equal(final.retrievalRecords.fixedRetrieval,true);
  assert.equal(final.forbiddenModelWrites,0);assert.equal(final.legacyDeleteAttempts,0);
  assert.ok(final.retrievalRecords.requests.filter(item=>item.path.endsWith('/retrieval-records')).every(item=>item.method==='GET'));
  assert.deepEqual(report.pageErrors,[]);assert.deepEqual(report.blockedExternalOrigins,[]);report.finalFixtureStats=final;report.actualNextRoutingAccepted=true;
  report.checks.push('R07 record DOM/storage excludes query/token/trace; actual Next RSC, all 54 migrations and native metadata roles confirmed');report.status='passed';
 }catch(error){report.status='failed';report.failure=String(error?.message??'Records browser failed.').replace(/rg[asl]_[A-Za-z0-9_-]{43}/g,'[redacted]');process.exitCode=1;}
 finally{
  if(primary){try{await primary.command('Storage.clearDataForOrigin',{origin:base.origin,storageTypes:'all'});await primary.command('Network.clearBrowserCookies');await primary.command('Network.clearBrowserCache');report.browserStorageCleared=true;}catch{report.browserStorageCleared=false;}
   try{await primary.command('Browser.close');}catch{/* Protocol may close before its Browser.close receipt. */}}
  for(const page of pages)page.close();
  if(browser.exitCode===null&&browser.signalCode===null){await Promise.race([new Promise(resolve=>browser.once('exit',resolve)),pause(3000)]);
   if(browser.exitCode===null&&browser.signalCode===null){browser.kill();await Promise.race([new Promise(resolve=>browser.once('exit',resolve)),pause(3000)]);}}
  report.browserClosed=browser.exitCode!==null||browser.signalCode!==null;
  if(report.browserClosed){try{
   const current=JSON.parse(await readFile(path.join(directory,'acceptance-owner.json'),'utf8'));assert.equal(current.pid,process.pid);assert.equal(current.runName,runName);
   const root=await realpath(directory),actual=await realpath(profile),profileInfo=await lstat(profile);assert.ok(profileInfo.isDirectory()&&!profileInfo.isSymbolicLink());
   assert.equal(path.dirname(actual),root);assert.equal(path.basename(actual),'chrome-profile');assert.ok(actual.startsWith(root+path.sep));
   await rm(actual,{recursive:true,force:false,maxRetries:5,retryDelay:200});report.browserProfileRemoved=true;
  }catch{report.browserProfileRemoved=false;}}
  try{const stopped=await fetch(new URL('/__fixture/stop',base),{method:'POST',headers:{origin:base.origin,'x-t10c2-control':fixture.control},signal:AbortSignal.timeout(30000)});
   report.fixtureStopped=stopped.ok&&(await stopped.json()).closed===true;}catch{report.fixtureStopped=false;}
  if(!report.browserClosed||!report.browserStorageCleared||!report.browserProfileRemoved||!report.fixtureStopped){report.status='failed';report.failure??='Owned record browser resources did not fully close.';process.exitCode=1;}
  await writeFile(path.join(directory,'acceptance.json'),JSON.stringify(report,null,2),{flag:'wx'});
  console.log(JSON.stringify({status:report.status,checks:report.checks,screenshots:report.screenshots,browserClosed:report.browserClosed,
   browserStorageCleared:report.browserStorageCleared,browserProfileRemoved:report.browserProfileRemoved,fixtureStopped:report.fixtureStopped}));
 }
 return report;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
