import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {lstat,mkdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {validateRetryBrowserOptions} from './ingestion-retry-browser-fixture.mjs';

const {runName}=validateRetryBrowserOptions({runName:process.argv[2]});
const directory=path.resolve('.codex-tmp',runName),fixture=JSON.parse(await readFile(path.join(directory,'state.json'),'utf8'));
const fixtureOwner=JSON.parse(await readFile(path.join(directory,'fixture-owner.json'),'utf8'));
assert.equal(fixtureOwner.runName,runName);assert.equal(fixtureOwner.pid,fixture.pid);
assert.ok(Number.isSafeInteger(fixture.pid)&&fixture.pid>0);
const directoryInfo=await lstat(directory),stateInfo=await lstat(path.join(directory,'state.json'));
assert.ok(directoryInfo.isDirectory()&&!directoryInfo.isSymbolicLink());assert.ok(stateInfo.isFile()&&!stateInfo.isSymbolicLink());
assert.equal(path.dirname(await realpath(directory)),await realpath(path.resolve('.codex-tmp')));
const base=new URL(fixture.url);assert.equal(base.protocol,'http:');assert.equal(base.hostname,'127.0.0.1');
assert.equal(base.username,'');assert.equal(base.password,'');assert.ok(Number(base.port)>=49152);
const profile=path.join(directory,'chrome-profile');
await writeFile(path.join(directory,'acceptance-owner.json'),JSON.stringify({pid:process.pid,runName}),{flag:'wx'});await mkdir(profile);
const browser=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
  '--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking',
  '--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank',
],{windowsHide:true,stdio:'ignore'});
const report={profile:'t10d1b-chrome-retry-acceptance/v1',status:'running',checks:[],screenshots:[],pageErrors:[],blockedExternalOrigins:[],
  nativeDatabase:true,nativeDatabaseScope:'auth-knowledge-config-ingestion-retry-and-queue',actualNextRoutingAccepted:false,
  nativeIndexPublication:false,actualParsingOrRetrieval:false,externalModelCalled:false,productionActivated:false};
const tenant=fixture.scope.tenantId,[corpA,corpB]=fixture.scope.corpora,pages=[];
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(work,label,timeout=25000){const end=performance.now()+timeout;while(performance.now()<end){const value=await work();if(value)return value;await pause(40);}throw Error('Retry browser timed out: '+label);}
let primary,port;
async function connect(target){
  assert.equal(new URL(target.webSocketDebuggerUrl).hostname,'127.0.0.1');
  const socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  let id=0;const pending=new Map(),qualificationRequests=new Map(),qualificationFinished=new Map();
  const reject=()=>{for(const item of pending.values()){clearTimeout(item.timer);item.reject(Error('Owned retry tab closed.'));}pending.clear();};
  socket.addEventListener('close',reject);
  const command=(method,params={})=>new Promise((resolve,rejectCall)=>{
    const sequence=++id,timer=setTimeout(()=>{pending.delete(sequence);rejectCall(Error('Chrome command timed out: '+method));},20000);
    pending.set(sequence,{resolve,reject:rejectCall,timer});socket.send(JSON.stringify({id:sequence,method,params}));
  });
  socket.addEventListener('message',event=>{
    const message=JSON.parse(String(event.data));
    if(message.id){const item=pending.get(message.id);if(!item)return;pending.delete(message.id);clearTimeout(item.timer);
      if(message.error)item.reject(Error('Chrome rejected '+message.error.message));else item.resolve(message.result);}
    else if(message.method==='Runtime.exceptionThrown')report.pageErrors.push(message.params.exceptionDetails.text);
    else if(message.method==='Network.requestWillBeSent'){
      const url=new URL(message.params.request.url);
      if(url.origin===base.origin&&url.pathname==='/rag-api/documents/publications'&&url.searchParams.get('action')==='retry-eligibility')
        qualificationRequests.set(message.params.requestId,url.searchParams.get('parentRequestId'));
    }else if(['Network.loadingFinished','Network.loadingFailed'].includes(message.method)&&qualificationRequests.has(message.params.requestId)){
      const parent=qualificationRequests.get(message.params.requestId);qualificationRequests.delete(message.params.requestId);
      qualificationFinished.set(parent,(qualificationFinished.get(parent)??0)+1);
    }
    else if(message.method==='Fetch.requestPaused'){
      const request=message.params,origin=new URL(request.request.url).origin,allowed=origin===base.origin;
      if(!allowed)report.blockedExternalOrigins.push(origin);
      void command(allowed?'Fetch.continueRequest':'Fetch.failRequest',{requestId:request.requestId,...(!allowed?{errorReason:'BlockedByClient'}:{})}).catch(()=>{});
    }
  });
  const evaluate=async expression=>{const result=await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if(result.exceptionDetails)throw Error('Retry browser expression failed: '+(result.exceptionDetails.exception?.description??result.exceptionDetails.text));return result.result.value;};
  const page={targetId:target.id,command,evaluate,qualificationFinished,close(){socket.close();reject();}};pages.push(page);
  await command('Page.enable');await command('Runtime.enable');await command('Network.enable');await command('Fetch.enable',{patterns:[{urlPattern:'*'}]});
  await command('Page.addScriptToEvaluateOnNewDocument',{source:'window.__t10d1bDocumentIdentity=crypto.randomUUID();'});
  await command('Emulation.setDeviceMetricsOverride',{width:1365,height:1100,deviceScaleFactor:1,mobile:false});
  await command('Emulation.setFocusEmulationEnabled',{enabled:true});return page;
}
const selector='document.querySelector(\'select[aria-label="当前知识库"]\')';
const task=id=>`document.querySelector('article[data-ingestion-task="${id}"]')`;
const button=label=>`[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
const taskButton=(id,prefix)=>`${task(id)}?.querySelector('button[aria-label^="${prefix} "]')`;
const scoped=(pathname,corpus=corpA)=>pathname+'?workspaceId='+encodeURIComponent(tenant)+'&corpusId='+encodeURIComponent(corpus);
async function navigate(page,relative){const target=new URL(relative,base).href;await page.command('Page.navigate',{url:target});
  await until(()=>page.evaluate(`location.href===${JSON.stringify(target)}&&document.readyState==='complete'&&Boolean(window.__t10d1bDocumentIdentity)&&Boolean(${selector})&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]')`),'actual workspace document');}
async function point(page,expression){return until(()=>page.evaluate(`(async()=>{const e=${expression};if(!e||e.disabled||e.closest('[inert]'))return null;
  e.scrollIntoView({block:'center',behavior:'instant'});await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
  const first=e.getBoundingClientRect();await new Promise(requestAnimationFrame);
  const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);
  return Math.abs(first.x-r.x)<=.5&&Math.abs(first.y-r.y)<=.5&&r.width&&r.height&&hit&&e.contains(hit)?{x,y}:null;})()`),'visible native pointer target');}
async function dispatch(page,position){await page.command('Input.dispatchMouseEvent',{type:'mouseMoved',...position});
  await page.command('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...position});
  await page.command('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...position});}
async function click(page,expression){await dispatch(page,await point(page,expression));}
const stats=page=>page.evaluate("fetch('/__fixture/stats',{cache:'no-store'}).then(r=>r.json())");
const control=(page,input,retry=false)=>page.evaluate(`fetch(${JSON.stringify(retry?'/__fixture/retry-control':'/__fixture/control')},{method:'POST',headers:{'content-type':'application/json','x-t10c2-control':${JSON.stringify(fixture.control)}},body:${JSON.stringify(JSON.stringify(input))}}).then(async r=>{if(!r.ok)throw Error('Owned fixture control rejected');return r.json();})`);
async function readTask(page,id){await click(page,taskButton(id,'核对'));await until(()=>page.evaluate(`Boolean(${taskButton(id,'核对')})&&!${taskButton(id,'核对')}.disabled`),'completed task read');}
const text=page=>page.evaluate('document.body.textContent');
async function waitStage(page,id,value){await until(()=>page.evaluate(`${task(id)}?.querySelector('[data-stage]')?.dataset.stage===${JSON.stringify(value)}`),'task stage '+value);}
function physical(principal,corpus,logical){return 'rag.document-publication.v3:'+encodeURIComponent(JSON.stringify([principal,tenant,corpus]))+':'+JSON.stringify(logical);}
async function seed(page,{account='alice',corpusId=corpA,mode='failed',label}){
  const seeded=await control(page,{action:'seed',account,corpusId,mode,label},true),record=seeded.record;
  const identityKey=physical(fixture.accounts[account].principalId,corpusId,'rag.document-publication.v2:'+record.requestId);
  const phaseKey=physical(fixture.accounts[account].principalId,corpusId,'rag.document-publication.v2:'+record.requestId+':phase:'+record.phase);
  // A prior accepted local record is the starting state of these recovery journeys.
  await page.evaluate(`localStorage.setItem(${JSON.stringify(identityKey)},${JSON.stringify(JSON.stringify({...record,phase:'unknown'}))});localStorage.setItem(${JSON.stringify(phaseKey)},'true');`);
  await navigate(page,scoped('/documents',corpusId));await readTask(page,record.requestId);return record;
}
async function linked(page,id){return until(async()=>{const state=(await stats(page)).publications;return state.links.find(item=>item.parentRequestId===id);},'one immutable retry link');}
async function screenshot(page,name,id){if(id)await page.evaluate(`${task(id)}?.scrollIntoView({block:'center',behavior:'instant'})`);
  const captured=await page.command('Page.captureScreenshot',{format:'png',captureBeyondViewport:false}),output=path.join(directory,name+'.png');
  await writeFile(output,Buffer.from(captured.data,'base64'),{flag:'wx'});report.screenshots.push(output);}
async function request(page,target,{method='GET',body,account='alice',corpus=corpA}={}){
  return page.evaluate(`(async()=>{const headers={'x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpus)},'x-rag-expected-principal-id':${JSON.stringify(fixture.accounts[account].principalId)}};
    ${method!=='GET'?"const s=await fetch('/rag-api/auth/session',{cache:'no-store'}).then(r=>r.json());headers['x-rag-csrf-token']=s.csrfToken;headers['content-type']='application/json';":''}
    const r=await fetch(${JSON.stringify(target)},{method:${JSON.stringify(method)},headers,cache:'no-store',${body!==undefined?'body:'+JSON.stringify(JSON.stringify(body))+',':''}});
    return {status:r.status,body:await r.json()};})()`);
}
async function changeAccount(page,account,corpus=corpA){await control(page,{account});await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await navigate(page,scoped('/documents',corpus));await until(async()=>(await text(page)).includes(fixture.accounts[account].displayName+' '+corpus+' document'),'new actual principal scope');}

try{
  browser.once('error',error=>{report.launchError=error.code??error.name;});
  port=await until(async()=>{try{return Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{return 0;}},'owned Chrome endpoint');
  assert.ok(Number.isInteger(port)&&port>0&&port<=65535);
  const targets=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();primary=await connect(targets.find(value=>value.type==='page'));
  await primary.command('Page.bringToFront');await navigate(primary,scoped('/documents'));
  await until(async()=>(await text(primary)).includes('Alice '+corpA+' document'),'actual Alice directory');
  assert.equal(await primary.evaluate("typeof navigator.locks?.request==='function'"),true);
  report.webLocksNative=true;

  // Actual file input / preview / source acceptance precedes the deliberate preparation failure.
  const sourceFile=path.join(directory,'retry-upload.txt');await writeFile(sourceFile,'Explicit local retry browser source',{flag:'wx'});
  const dom=await primary.command('DOM.getDocument'),fileInput=await primary.command('DOM.querySelector',{nodeId:dom.root.nodeId,selector:'input[type=file]'});
  assert.ok(fileInput.nodeId);await primary.command('DOM.setFileInputFiles',{nodeId:fileInput.nodeId,files:[sourceFile]});
  await click(primary,button('生成分块预览'));await until(()=>primary.evaluate('Boolean(document.querySelector(\'section[aria-label="分块预览"]\'))'),'synthetic preview shown');
  await click(primary,button('确认预览并发布'));await until(async()=>(await stats(primary)).publications.uploads.length===1,'actual original upload accepted');
  let current=(await stats(primary)).publications,parent=current.uploads[0];
  await control(primary,{action:'fail',account:'alice',corpusId:corpA,requestId:parent.requestId},true);await readTask(primary,parent.requestId);await waitStage(primary,parent.requestId,'failed');
  const parentBefore=(await stats(primary)).publications.jobs.find(item=>item.requestId===parent.requestId);
  await until(()=>primary.evaluate(`Boolean(${taskButton(parent.requestId,'恢复')})&&!${taskButton(parent.requestId,'恢复')}.disabled`),'qualified failed recovery button');
  const action=await point(primary,taskButton(parent.requestId,'恢复'));await dispatch(primary,action);
  // The same native control is clicked again immediately; its handler must fence the second dispatch.
  await primary.command('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...action});await primary.command('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...action});
  const firstLink=await linked(primary,parent.requestId);await until(()=>primary.evaluate(`Boolean(${task(firstLink.retryRequestId)})`),'canonical child enters original task list');
  current=(await stats(primary)).publications;assert.equal(current.retryPosts.filter(item=>item.parentRequestId===parent.requestId).length,1);
  assert.deepEqual(current.jobs.find(item=>item.requestId===parent.requestId),parentBefore);assert.equal(current.jobs.find(item=>item.requestId===firstLink.retryRequestId).state,'queued');
  assert.equal(await primary.evaluate(`${task(firstLink.retryRequestId)}?.querySelector('time')?.dateTime`),current.jobs.find(item=>item.requestId===firstLink.retryRequestId).createdAt);
  assert.equal(await primary.evaluate(`${task(parent.requestId)}?.querySelector('[data-stage]')?.dataset.stage`),'failed');
  assert.equal(await primary.evaluate(`${task(parent.requestId)}?.textContent.includes('新任务 ID：')`),true);
  const oldCancel=await request(primary,'/rag-api/documents/publications?action=cancel',{method:'POST',body:{requestId:parent.requestId}});assert.equal(oldCancel.status,200);assert.equal(oldCancel.body.ingestionState,'failed');
  assert.equal((await stats(primary)).publications.jobs.find(item=>item.requestId===firstLink.retryRequestId).state,'queued');
  await screenshot(primary,'retry-success-desktop',parent.requestId);report.checks.push('J01 actual File/source/PG recovery, doubleclick single POST, canonical child tracking, failed parent and old cancel isolation');

  const raced=await seed(primary,{label:'two-tabs'}),created=await primary.command('Target.createTarget',{url:'about:blank'});
  const secondTarget=await until(async()=>(await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(item=>item.id===created.targetId),'second owned tab');
  const secondary=await connect(secondTarget);await navigate(secondary,scoped('/documents'));await readTask(secondary,raced.requestId);
  const points=await Promise.all([point(primary,taskButton(raced.requestId,'恢复')),point(secondary,taskButton(raced.requestId,'恢复'))]);
  await Promise.all([dispatch(primary,points[0]),dispatch(secondary,points[1])]);const racedLink=await linked(primary,raced.requestId);
  await until(()=>primary.evaluate(`Boolean(${task(racedLink.retryRequestId)})`),'first tab tracks shared child');await readTask(secondary,raced.requestId);
  await until(()=>secondary.evaluate(`Boolean(${task(racedLink.retryRequestId)})`),'second tab tracks the same canonical child');
  current=(await stats(primary)).publications;assert.equal(current.links.filter(item=>item.parentRequestId===raced.requestId).length,1);assert.equal(current.retryPosts.filter(item=>item.parentRequestId===raced.requestId).length,1);
  await primary.command('Target.closeTarget',{targetId:secondary.targetId});secondary.close();report.checks.push('J02 two real same-origin tabs share native Web Lock and durable pair; one HTTP POST and one PG child');

  for(const [mode,needle,stage,reason]of [['missing-source','原文件','failed','SOURCE_UNAVAILABLE'],['configuration-changed','配置已变化','failed','CONFIGURATION_CHANGED'],['bound','其他处理关联','failed','NOT_ELIGIBLE'],['prepared','已交接发布','prepared','NOT_FAILED']]){
    const item=await seed(primary,{label:mode,mode});await waitStage(primary,item.requestId,stage);
    await until(()=>primary.evaluate(`${task(item.requestId)}?.textContent.includes(${JSON.stringify(needle)})`),'fixed eligibility reason '+mode);
    const eligibility=await request(primary,'/rag-api/documents/publications?action=retry-eligibility&parentRequestId='+item.requestId);
    assert.equal(eligibility.status,200);assert.deepEqual(eligibility.body.eligibility,{allowed:false,reason});
    assert.equal(await primary.evaluate(`Boolean(${taskButton(item.requestId,'恢复')})`),false);
    assert.equal((await stats(primary)).publications.retryPosts.filter(value=>value.parentRequestId===item.requestId).length,0);
  }
  report.checks.push('J03 source missing, changed configuration, connector binding and real prepared handoff reject before recovery dispatch');

  const uncertain=await seed(primary,{label:'unknown'});await control(primary,{action:'fault',loseAck:true,hideReceipt:true},true);
  await click(primary,taskButton(uncertain.requestId,'恢复'));
  await until(()=>primary.evaluate(`${task(uncertain.requestId)}?.textContent.includes('恢复结果尚未确认')&&${selector}.disabled`),'committed ACK loss keeps unknown fence');
  const uncertainPost=(await stats(primary)).publications.retryPosts.find(item=>item.parentRequestId===uncertain.requestId);assert.ok(uncertainPost);
  const unknownQualifications=(await stats(primary)).publications.eligibilityReads.filter(item=>item.parentRequestId===uncertain.requestId).length;
  const locationBefore=await primary.evaluate('location.href'),identityBefore=await primary.evaluate('window.__t10d1bDocumentIdentity');
  await click(primary,`[...document.querySelectorAll('nav[aria-label="知识库工作区"] a')].find(e=>e.textContent.includes('文档搜索'))`);
  assert.equal(await primary.evaluate('location.href'),locationBefore);assert.equal(await primary.evaluate('window.__t10d1bDocumentIdentity'),identityBefore);
  await navigate(primary,scoped('/documents'));await until(()=>primary.evaluate(`${task(uncertain.requestId)}?.textContent.includes('恢复结果尚未确认')&&${selector}.disabled`),'unknown survives actual reload');
  await readTask(primary,uncertain.requestId);assert.equal((await stats(primary)).publications.retryPosts.filter(item=>item.parentRequestId===uncertain.requestId).length,1);
  assert.equal((await stats(primary)).publications.eligibilityReads.filter(item=>item.parentRequestId===uncertain.requestId).length,unknownQualifications);
  await screenshot(primary,'retry-unknown-desktop',uncertain.requestId);
  await control(primary,{action:'fault',revealReceipts:true},true);await readTask(primary,uncertain.requestId);
  await until(()=>primary.evaluate(`Boolean(${task(uncertainPost.retryRequestId)})&&!${selector}.disabled`),'original pair readback recovers canonical child');
  current=(await stats(primary)).publications;assert.equal(current.retryPosts.filter(item=>item.parentRequestId===uncertain.requestId).length,1);
  assert.ok(current.retryReads.filter(item=>item.parentRequestId===uncertain.requestId).every(item=>item.retryRequestId===uncertainPost.retryRequestId));
  report.checks.push('J04 real COMMIT then lost ACK, hidden original-pair reads, actual reload and blocked Link, reveal reconciles without POST replay');

  const corrupt=await seed(primary,{label:'corrupt'}),beforeCorrupt=(await stats(primary)).publications.retryPosts.length;
  const corruptKey=physical(fixture.accounts.alice.principalId,corpA,'rag.ingestion-retry.v1:'+corrupt.requestId+':current');
  await primary.evaluate(`localStorage.setItem(${JSON.stringify(corruptKey)},'{');`);await navigate(primary,scoped('/documents'));
  await until(()=>primary.evaluate(`${task(corrupt.requestId)}?.textContent.includes('恢复记录无法可靠读取')&&${selector}.disabled`),'corrupt journal remains blocked');
  assert.equal(await primary.evaluate(`Boolean(${taskButton(corrupt.requestId,'恢复')})`),false);assert.equal((await stats(primary)).publications.retryPosts.length,beforeCorrupt);
  await primary.command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await screenshot(primary,'retry-mobile-corrupt',corrupt.requestId);
  await primary.command('Emulation.setDeviceMetricsOverride',{width:1365,height:1100,deviceScaleFactor:1,mobile:false});
  // Explicit test-origin cleanup separates journeys; this is not a product escape from unknown.
  await primary.command('Storage.clearDataForOrigin',{origin:base.origin,storageTypes:'local_storage'});await navigate(primary,scoped('/documents'));
  report.checks.push('J05 damaged storage retains parent and navigation fence with no POST; responsive mobile state captured');

  await changeAccount(primary,'bob',corpB);assert.equal(await primary.evaluate(`Boolean(${task(parent.requestId)})`),false);
  const bob=await seed(primary,{account:'bob',corpusId:corpB,label:'bob-b'});await click(primary,taskButton(bob.requestId,'恢复'));await linked(primary,bob.requestId);
  assert.equal((await stats(primary)).publications.retryPosts.find(item=>item.parentRequestId===bob.requestId).actorId,fixture.accounts.bob.principalId);
  await changeAccount(primary,'viewer',corpA);assert.equal(await primary.evaluate('Boolean(document.querySelector("input[type=file]"))'),false);assert.equal(await primary.evaluate('Boolean(document.querySelector("article[data-ingestion-task]"))'),false);
  await changeAccount(primary,'member',corpA);const member=await seed(primary,{account:'member',corpusId:corpA,label:'member'});await click(primary,taskButton(member.requestId,'恢复'));await linked(primary,member.requestId);
  report.checks.push('J06 two actual principals/two corpora remain isolated; viewer has no recovery controls and member/admin can submit own failed recovery');

  const keyParent=await seed(primary,{account:'member',label:'credential'});
  const credential=await primary.evaluate(`(async()=>{const session=await fetch('/rag-api/auth/session',{cache:'no-store'}).then(r=>r.json());
    const created=await fetch('/rag-api/auth/credentials',{method:'POST',headers:{'content-type':'application/json','x-rag-csrf-token':session.csrfToken},body:JSON.stringify({tenantId:${JSON.stringify(tenant)},corpusId:${JSON.stringify(corpA)},role:'member',expiresInSeconds:3600})});
    const value=await created.json();if(created.status!==201)throw Error('Owned credential creation rejected');
    const headers={authorization:'Bearer '+value.token,'x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpA)},'x-rag-expected-principal-id':${JSON.stringify(fixture.accounts.member.principalId)}};
    const target='/rag-api/documents/publications?action=retry-eligibility&parentRequestId='+${JSON.stringify(keyParent.requestId)};
    const before=await fetch(target,{headers,credentials:'omit',cache:'no-store'});await before.body?.cancel();
    const revoked=await fetch('/rag-api/auth/credentials/'+value.credential.id,{method:'DELETE',headers:{'x-rag-csrf-token':session.csrfToken}});await revoked.body?.cancel();
    const after=await fetch(target,{headers,credentials:'omit',cache:'no-store'});await after.body?.cancel();
    return{before:before.status,revoked:revoked.status,after:after.status};})()`);
  assert.equal(credential.before,200);assert.ok([200,204].includes(credential.revoked));assert.equal(credential.after,401);
  await control(primary,{action:'fault',delayEligibility:true},true);const beforeDelay=(await stats(primary)).publications.delayedEligibilityStarted;
  const beforeReplies=primary.qualificationFinished.get(keyParent.requestId)??0;
  await click(primary,taskButton(keyParent.requestId,'核对'));await until(async()=>(await stats(primary)).publications.delayedEligibilityStarted>beforeDelay,'real eligible response held');
  await control(primary,{access:{account:'member',action:'grant',corpusId:corpA,role:'viewer'}});await primary.evaluate("window.dispatchEvent(new Event('focus'))");
  await until(async()=>(await stats(primary)).publications.delayedEligibilityCompleted>beforeDelay,'held response completed after role change');
  await until(()=>primary.qualificationFinished.get(keyParent.requestId)>beforeReplies,'held browser fetch completed or aborted');
  await until(()=>primary.evaluate('!document.querySelector("article[data-ingestion-task]")&&!document.querySelector("input[type=file]")'),'late reply cannot restore protected controls');
  await navigate(primary,scoped('/documents'));assert.equal(await primary.evaluate('Boolean(document.querySelector("article[data-ingestion-task]"))'),false);
  report.checks.push('J07 native API credential revocation denies new qualification; late eligible reply after member downgrade cannot restore protected controls');

  await changeAccount(primary,'alice',corpA);const sentinel=await primary.evaluate('window.__t10d1bDocumentIdentity');
  await click(primary,`[...document.querySelectorAll('nav[aria-label="知识库工作区"] a')].find(e=>e.textContent.includes('文档搜索'))`);
  await until(()=>primary.evaluate("location.pathname==='/document-search'&&Boolean(document.querySelector('input[aria-label=\"文档搜索词\"]'))"),'actual Next search Link');
  assert.equal(await primary.evaluate('window.__t10d1bDocumentIdentity'),sentinel);
  await until(async()=>(await stats(primary)).next.rscResponses.some(item=>item.status===200&&item.contentType?.includes('text/x-component')&&item.bytes>0),'actual RSC response');
  const final=await stats(primary);assert.equal(final.next.mode,'actual-next-standalone');assert.ok(!final.next.linkAdapterUsed&&!final.next.syntheticFrontend);
  assert.equal(final.native.migrationCount,53);assert.equal(final.publications.externalModelCalled,false);assert.equal(final.publications.nativeIngestionAndRetry,true);
  assert.equal(final.forbiddenModelWrites,0);assert.equal(final.legacyDeleteAttempts,0);
  assert.ok(final.resources.every(item=>item.expectedPrincipalId===item.actorId&&item.tenantId===tenant&&[corpA,corpB].includes(item.corpusId)));
  assert.deepEqual(report.pageErrors,[]);assert.deepEqual(report.blockedExternalOrigins,[]);report.actualNextRoutingAccepted=true;report.finalFixtureStats=final;
  report.checks.push('J08 actual standalone Next Link/RSC retains document identity; native recovery and synthetic catalog/preview are explicitly separated');report.status='passed';
}catch(error){
  report.status='failed';report.failure=String(error?.message??'Retry browser failed.').replace(/rg[asl]_[A-Za-z0-9_-]{43}/g,'[redacted]');process.exitCode=1;
  if(primary)try{report.visibleText=(await text(primary)).replace(/rg[asl]_[A-Za-z0-9_-]{43}/g,'[redacted]');}catch{/* A failed tab may already be gone. */}
}finally{
  if(primary){
    try{await primary.command('Storage.clearDataForOrigin',{origin:base.origin,storageTypes:'all'});await primary.command('Network.clearBrowserCookies');await primary.command('Network.clearBrowserCache');report.browserStorageCleared=true;}catch{report.browserStorageCleared=false;}
    try{await primary.command('Browser.close');}catch{/* Closing Chrome may close the protocol socket first. */}
  }
  for(const page of pages)page.close();
  if(browser.exitCode===null&&browser.signalCode===null){await Promise.race([new Promise(resolve=>browser.once('exit',resolve)),pause(3000)]);
    if(browser.exitCode===null&&browser.signalCode===null){browser.kill();await Promise.race([new Promise(resolve=>browser.once('exit',resolve)),pause(3000)]);}}
  report.browserClosed=browser.exitCode!==null||browser.signalCode!==null;
  if(report.browserClosed){
    try{const owner=JSON.parse(await readFile(path.join(directory,'acceptance-owner.json'),'utf8'));assert.equal(owner.pid,process.pid);assert.equal(owner.runName,runName);
      const root=await realpath(directory),actual=await realpath(profile),info=await lstat(profile);assert.ok(info.isDirectory()&&!info.isSymbolicLink());
      assert.equal(path.dirname(actual),root);assert.equal(path.basename(actual),'chrome-profile');assert.ok(actual.startsWith(root+path.sep));
      await rm(actual,{recursive:true,force:false,maxRetries:5,retryDelay:200});report.browserProfileRemoved=true;
    }catch{report.browserProfileRemoved=false;}
  }
  try{const stopped=await fetch(new URL('/__fixture/stop',base),{method:'POST',headers:{origin:base.origin,'x-t10c2-control':fixture.control},signal:AbortSignal.timeout(30000)});
    report.fixtureStopped=stopped.ok&&(await stopped.json()).closed===true;}catch{report.fixtureStopped=false;}
  if(!report.browserClosed||!report.browserStorageCleared||!report.browserProfileRemoved||!report.fixtureStopped){report.status='failed';report.failure??='Owned retry resources did not fully close.';process.exitCode=1;}
  await writeFile(path.join(directory,'acceptance.json'),JSON.stringify(report,null,2),{flag:'wx'});
  console.log(JSON.stringify({status:report.status,checks:report.checks,screenshots:report.screenshots,browserClosed:report.browserClosed,
    browserStorageCleared:report.browserStorageCleared,browserProfileRemoved:report.browserProfileRemoved,fixtureStopped:report.fixtureStopped}));
}
