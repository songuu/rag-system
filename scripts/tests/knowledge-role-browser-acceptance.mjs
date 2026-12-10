import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const runName = process.argv[2] ?? 't10c2-browser-local'; assert.match(runName, /^t10c2-browser-[a-z0-9]+$/);
const directory = path.resolve('.codex-tmp', runName), fixture = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
const base = new URL(fixture.url); assert.equal(base.hostname, '127.0.0.1'); assert.equal(base.protocol, 'http:');
await writeFile(path.join(directory, 'acceptance-owner.json'), JSON.stringify({ pid: process.pid, runName }), { flag: 'wx' });
const profile = path.join(directory, 'chrome-profile'); await mkdir(profile);
const browser = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
const report = { profile: 't10c2-chrome-workspace-acceptance/v1', status: 'running', fixtureOnly: true, checks: [], screenshots: [],
  pageErrors: [], blockedExternalOrigins: [], nativeDatabase: false, nativeDatabaseScope: 'auth-and-knowledge-config-only', actualNextRoutingAccepted: false, actualParsingOrRetrieval: false, productionActivated: false, externalModelCalled: false };
const tenant = fixture.scope.tenantId, [corpA, corpB] = fixture.scope.corpora;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(operation, label, timeout = 20_000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) { const value = await operation(); if (value) return value; await pause(40); }
  throw Error('Browser acceptance timed out: ' + label);
}
let socket, command, evaluate; let rejectPending = () => {};
try {
  browser.once('error', error => { report.launchError = error.code ?? error.name; });
  const port = await until(async () => { try { return Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); } catch { return 0; } }, 'Chrome debug endpoint');
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(), target = targets.find(value => value.type === 'page');
  assert.ok(target); assert.equal(new URL(target.webSocketDebuggerUrl).hostname, '127.0.0.1');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let nextId = 0; const pending = new Map();
  rejectPending = () => { for(const item of pending.values()){clearTimeout(item.timer);item.reject(Error('Owned Chrome connection closed.'));} pending.clear(); };
  socket.addEventListener('close',rejectPending);
  command = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId, timer = setTimeout(() => { pending.delete(id); reject(Error('Chrome command timed out: ' + method)); }, 20_000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.id) {
      const item = pending.get(message.id); if (!item) return; pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(Error('Chrome protocol rejected: ' + message.error.message)); else item.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') report.pageErrors.push(message.params.exceptionDetails.text);
    else if (message.method === 'Fetch.requestPaused') {
      const request = message.params, origin = new URL(request.request.url).origin, allowed = origin === base.origin;
      if (!allowed) report.blockedExternalOrigins.push(origin);
      void command(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', { requestId: request.requestId,
        ...(!allowed ? { errorReason: 'BlockedByClient' } : {}) }).catch(() => {});
    }
  });
  evaluate = async expression => {
    const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error('Browser expression failed: ' + (result.exceptionDetails.exception?.description ?? result.exceptionDetails.text));
    return result.result.value;
  };
  await command('Page.enable'); await command('Runtime.enable');
  await command('Page.addScriptToEvaluateOnNewDocument',{source:'window.__t10c2DocumentIdentity=crypto.randomUUID();'}); await command('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await command('Emulation.setDeviceMetricsOverride', { width: 1365, height: 1100, deviceScaleFactor: 1, mobile: false });
  report.initialPageFocus = await evaluate('document.hasFocus()');
  await command('Page.bringToFront'); await command('Emulation.setFocusEmulationEnabled', { enabled: true });
  report.testPageFocused = await evaluate('document.hasFocus()');
  // content-visibility:auto can omit an offscreen catalog from innerText.
  // DOM text also catches stale protected content hidden below the viewport.
  const text = () => evaluate('document.body.textContent');
  const stats = () => evaluate("fetch('/__fixture/stats').then(r=>r.json())");
  const control = input => evaluate(`fetch('/__fixture/control',{method:'POST',headers:{'content-type':'application/json','x-t10c2-control':${JSON.stringify(fixture.control)}},body:${JSON.stringify(JSON.stringify(input))}}).then(r=>{if(!r.ok)throw Error('Fixture control rejected');return r.json();})`);
  const selector = 'document.querySelector(\'select[aria-label="当前知识库"]\')';
  const click = async expression => {
    await until(() => evaluate(`(()=>{const e=${expression};return Boolean(e&&!e.disabled&&!e.closest('[inert]')&&e.getClientRects().length);})()`), 'enabled visible click target');
    let lastGeometry,revealed=false,offsetApplied=false;
    const measure=async reveal=>evaluate(`(async()=>{const e=${expression};if(!e||e.disabled||e.closest('[inert]'))return {reason:'unavailable'};
        // A skipped content-visibility article gives its child stale/zero
        // geometry. First reveal the real row, then measure the actual control.
        if(${reveal}){(e.closest('article')??e).scrollIntoView({block:'center',behavior:'instant'});await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);e.scrollIntoView({block:'center',behavior:'instant'});}
        await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
        const first=e.getBoundingClientRect();await new Promise(resolve=>setTimeout(resolve,60));const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);
        const stable=Math.abs(first.y-r.y)<=.5&&Math.abs(first.x-r.x)<=.5&&r.width>0&&r.height>0;
        return {point:stable&&hit&&e.contains(hit)?{x,y}:null,label:e.getAttribute('aria-label')??e.textContent.slice(0,100),rect:{x:r.x,y:r.y,width:r.width,height:r.height},viewport:{width:innerWidth,height:innerHeight},hit:hit?{tag:hit.tagName,aria:hit.getAttribute('aria-label'),text:hit.textContent.slice(0,100)}:null};})()`);
    const point = await until(async()=>{
      lastGeometry=await measure(!revealed);if(lastGeometry.rect)revealed=true;
      if(!lastGeometry.point&&!offsetApplied&&lastGeometry.rect?.width>0&&lastGeometry.hit){
        // Centering a right-hand row action can place it below a fixed helper
        // shortcut. Scroll as a user would; do not hide or alter either node.
        await command('Input.dispatchMouseEvent',{type:'mouseWheel',x:Math.min(400,lastGeometry.viewport.width/2),y:Math.min(lastGeometry.viewport.height-80,Math.max(80,lastGeometry.rect.y)),deltaX:0,deltaY:-180});
        offsetApplied=true;await pause(180);lastGeometry=await measure(false);
      }
      return lastGeometry?.point??null;
    },'stable native click target').catch(error=>{report.clickDiagnostic=lastGeometry;throw error;});
    await command('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  const choose = async corpusId => {
    await until(() => evaluate(`Boolean(${selector}&&!${selector}.disabled)`), 'scope selector enabled');
    await evaluate(`(()=>{const e=${selector};e.value=${JSON.stringify(JSON.stringify([tenant, corpusId]))};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await until(() => evaluate(`Boolean(${selector}&&${selector}.value===${JSON.stringify(JSON.stringify([tenant, corpusId]))}&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]'))`), 'selected ' + corpusId);
  };
  const navigate = async relative => {
    const targetUrl = new URL(relative, base).href; await command('Page.navigate', { url: targetUrl });
    await until(() => evaluate(`location.href===${JSON.stringify(targetUrl)}&&document.readyState==='complete'&&Boolean(window.__t10c2DocumentIdentity)&&Boolean(${selector})&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]')`), 'workspace mounted');
  };
  const screenshot = async name => {
    const captured = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const output = path.join(directory, name + '.png'); await writeFile(output, Buffer.from(captured.data, 'base64'), { flag: 'wx' }); report.screenshots.push(output);
  };
  const focus = () => evaluate("window.dispatchEvent(new Event('focus'))");
  const changeAccount = async account => {
    await control({account}); await focus();
    await until(() => evaluate(`(()=>{const bar=document.querySelector('section[aria-label="当前知识库与权限"]');if(!bar||bar.getAttribute('aria-busy')==='true')return false;const e=${selector};return e?e.value===''&&bar.textContent.includes(${JSON.stringify(fixture.accounts[account].displayName)}):[...bar.querySelectorAll('button')].some(b=>b.textContent==='重新读取授权'&&!b.disabled);})()`), 'principal transition or explicit authorization refresh');
    // An old scoped GET can invalidate a concurrent focus read after the
    // account cookie changes. Recover through the actual read-only UI.
    if (!await evaluate(`Boolean(${selector})`)) await click(`[...document.querySelectorAll('button')].find(e=>e.textContent==='重新读取授权')`);
    await until(() => evaluate(`Boolean(${selector}&&${selector}.value===''&&!${selector}.disabled)`), 'new principal scope selection');
  };

  const button = label => `[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
  const nav = label => `[...document.querySelectorAll('nav[aria-label="知识库工作区"] a')].find(e=>e.textContent.includes(${JSON.stringify(label)}))`;
  const config = 'document.querySelector(\'section[aria-label="知识库配置"]\')';
  const configButton = label => `[...${config}.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
  const lifecycle = 'document.querySelector(\'section[aria-label="文档生命周期"]\')';
  const lifeButton = label => `[...${lifecycle}.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
  const operation = status => `document.querySelector('article[data-operation-status="${status}"]')`;
  const debug = 'document.querySelector(\'section[aria-label="本次检索调试"]\')';
  const task = id => `document.querySelector('article[data-ingestion-task="${id}"]')`;
  const taskButton = (id,prefix) => `${task(id)}?.querySelector('button[aria-label^="${prefix} "]')`;
  const identity = () => evaluate('window.__t10c2DocumentIdentity');
  const scopedUrl = (page,corpus=corpA) => page+'?workspaceId='+encodeURIComponent(tenant)+'&corpusId='+encodeURIComponent(corpus);
  const waitDirectory = (account,corpus) => until(async()=>(await text()).includes(fixture.accounts[account].displayName+' '+corpus+' document'),'scoped directory');
  const fill = async (css,value) => {
    await click(`document.querySelector(${JSON.stringify(css)})`);
    await command('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
    await command('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
    await command('Input.insertText',{text:value});
    await until(()=>evaluate(`document.querySelector(${JSON.stringify(css)})?.value===${JSON.stringify(value)}`),'native input updated');
  };
  const openConfig = async () => {
    if(!await evaluate(`${config}?.querySelector('details')?.open??${config}?.closest('details')?.open??false`)) {
      const summary = `${config}?.querySelector('summary')`;
      if(await evaluate(`Boolean(${summary})&&!${summary}.parentElement.open`))await click(summary);
    }
    await until(()=>evaluate(`Boolean(${configButton('初始化配置草稿')}||${configButton('保存配置草稿')})&&!${config}.querySelector('[aria-busy="true"]')`),'configuration editor ready');
  };
  const unlock = () => until(()=>evaluate(`Boolean(${selector}&&!${selector}.disabled)`),'navigation fence released');
  const blockedLink = async label => {
    const href=await evaluate('location.href'),sentinel=await identity();
    await click(nav(label));await pause(100);
    assert.equal(await evaluate('location.href'),href,'blocked Link navigated');assert.equal(await identity(),sentinel,'blocked Link reloaded document');
  };
  const actualLink = async (expression,pathname,corpus=corpA) => {
    const sentinel=await identity();await click(expression);
    await until(()=>evaluate(`location.pathname===${JSON.stringify(pathname)}&&Boolean(${selector})&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]')`),'real Next Link transition');
    assert.equal(await identity(),sentinel,'Next Link must not reload the document');
    assert.equal(await evaluate(`new URL(location.href).searchParams.get('workspaceId')`),tenant);
    assert.equal(await evaluate(`new URL(location.href).searchParams.get('corpusId')`),corpus);
    await until(async()=>{const value=(await stats()).next;return value.rscResponses.some(item=>item.status===200&&item.contentType?.includes('text/x-component')&&item.bytes>0);},'actual RSC response');
  };
  const stage = (id,value) => until(()=>evaluate(`${task(id)}?.querySelector('[data-stage]')?.dataset.stage===${JSON.stringify(value)}`),'task stage '+value);
  const readTask = async id => {await click(taskButton(id,'核对'));await until(()=>evaluate(`Boolean(${taskButton(id,'核对')})&&!${taskButton(id,'核对')}.disabled`),'task original-ID read');};
  const cancelCount = async id => (await stats()).cancelRequests.filter(item=>item.requestId===id).length;
  const uploadFile = async file => {
    await until(()=>evaluate('Boolean(document.querySelector("input[type=file]"))&&!document.querySelector("input[type=file]").disabled'),'enabled actual file input');
    const document=await command('DOM.getDocument'),input=await command('DOM.querySelector',{nodeId:document.root.nodeId,selector:'input[type="file"]'});
    assert.ok(input.nodeId,'Actual file input is required');await command('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[file]});
  };
  const addTask = async name => {
    const before=await stats(),file=path.join(directory,name+'.txt');await writeFile(file,'Explicit synthetic parser input for '+name,{flag:'wx'});
    await uploadFile(file);await click(button('生成分块预览'));
    await until(()=>evaluate('Boolean(document.querySelector(\'section[aria-label="分块预览"]\'))'),'preview rendered');
    await click(button('确认预览并发布'));
    await until(async()=>(await stats()).uploadRequests.length===before.uploadRequests.length+1,'single upload accepted');
    const after=await stats(),record=after.uploadRequests.at(-1);assert.equal(record.actorId,fixture.accounts.alice.principalId);assert.equal(record.corpusId,corpA);
    await stage(record.requestId,'queued');await unlock();return record.requestId;
  };
  const openDocument = async (account,corpus) => {
    await click(`document.querySelector('button[aria-label="管理 ${fixture.accounts[account].displayName} ${corpus} document 的发布状态"]')`);
    await until(()=>evaluate(`Boolean(${lifecycle}?.querySelector('[data-lifecycle-document="document-${corpus}"]'))&&Boolean(${lifecycle}.querySelector('[data-lifecycle-current]'))`),'lifecycle current document');
  };
  const current = value => until(()=>evaluate(`${lifecycle}?.querySelector('[data-lifecycle-current]')?.textContent===${JSON.stringify(value)}`),'lifecycle '+value);
  const waitOperation = value => until(()=>evaluate(`Boolean(${operation(value)})`),'lifecycle operation '+value);
  const revoke = async () => {await click(lifeButton('撤回文档'));await until(()=>evaluate(`${selector}.disabled`),'withdraw confirmation fence');await click(lifeButton('确认撤回'));};
  const waitDebug = value => until(()=>evaluate(`${debug}?.dataset.debugStatus===${JSON.stringify(value)}`),'debug '+value);
  const fact = (label,region=debug) => evaluate(`(()=>{const e=${region};return e?[...e.querySelectorAll('dt')].find(x=>x.textContent===${JSON.stringify(label)})?.nextElementSibling?.textContent:null;})()`);
  const openDebug = async()=>{if(!await evaluate(`${debug}?.querySelector('details')?.open`))await click(`${debug}.querySelector('summary')`);};
  const search = async value => {await fill('input[aria-label="文档搜索词"]',value);await click(button('搜索文档'));};
  const storage = ()=>evaluate('Object.fromEntries(Object.keys(localStorage).sort().map(k=>[k,localStorage.getItem(k)]))');
  const safeRequest = async (target,{method='GET',body,corpus=corpA,account='alice',csrf=true,token,expectedPrincipalId}={}) => evaluate(`(async()=>{
    const headers={'x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpus)},'x-rag-expected-principal-id':${JSON.stringify(expectedPrincipalId??fixture.accounts[account].principalId)}};
    ${token?`headers.authorization='Bearer '+${JSON.stringify(token)};`:''}
    ${method!=='GET'&&body!==undefined?"headers['content-type']='application/json';":''}
    ${!token&&csrf&&method!=='GET'?"const session=await fetch('/rag-api/auth/session',{cache:'no-store'}).then(r=>r.json());headers['x-rag-csrf-token']=session.csrfToken;":''}
    const response=await fetch(${JSON.stringify(target)},{method:${JSON.stringify(method)},headers,credentials:${JSON.stringify(token?'omit':'same-origin')},${body!==undefined?'body:'+JSON.stringify(JSON.stringify(body))+',':''}cache:'no-store'});
    let value={};try{value=await response.json();}catch{}return{status:response.status,code:value.error?.code??null,role:value.role??null,actorId:value.actorId??null};})()`);
  const expectReply = (reply,status,code=null) => {assert.equal(reply.status,status);assert.equal(reply.code,code);};
  const probe = (capability,options={}) => safeRequest('/__fixture/probe?capability='+capability,options);

  await navigate('/documents');
  await until(()=>evaluate('Boolean(document.querySelector(".fas.fa-project-diagram"))'),'actual shared Font Awesome icon mounted');
  report.localIcon=await evaluate(`(async()=>{await document.fonts.ready;const e=document.querySelector('.fas.fa-project-diagram'),style=getComputedStyle(e,'::before');return{
    fontFamily:style.fontFamily,fontWeight:style.fontWeight,content:style.content,
    faces:[...document.fonts].filter(face=>face.family.includes('Font Awesome 6 Free')).map(face=>({family:face.family,weight:face.weight,status:face.status}))};})()`);
  assert.ok(report.localIcon.fontFamily.includes('Font Awesome 6 Free'),'shared icon must use the local Font Awesome 6 Free face');
  assert.ok(!['none','normal','',"\"\"","''"].includes(report.localIcon.content),'shared icon pseudo-element must contain an actual glyph');
  assert.equal(report.localIcon.fontWeight,'900');
  assert.ok(report.localIcon.faces.some(face=>face.family.includes('Font Awesome 6 Free')&&face.weight==='900'&&face.status==='loaded'),'local solid900 face must actually be loaded');
  await until(async()=>Object.keys((await stats()).next.staticAssets).some(file=>/\.(?:woff2?|ttf)$/.test(file)),'actual same-origin font resource served');
  assert.equal(await evaluate('Boolean(document.querySelector("main"))'),false);assert.equal((await stats()).resources.length,0);
  await navigate(scopedUrl('/document-search','not-granted-corpus')+'&q=T10C2_UNAUTHORIZED_QUERY');
  assert.equal(await evaluate('Boolean(document.querySelector("main"))'),false);assert.equal((await stats()).resources.length,0);
  assert.equal(await evaluate('Boolean(document.querySelector(\'input[aria-label="文档搜索词"]\'))'),false);
  assert.ok((await text()).includes('当前无权访问'));await navigate('/documents');
  await choose(corpA);await waitDirectory('alice',corpA);await openConfig();
  await click(configButton('初始化配置草稿'));await until(async()=>(await stats()).states[corpA].version==='1','PG initialized draft1');
  assert.equal((await stats()).states[corpA].activeRevision,null);
  await fill('input[aria-label="上下文预算（Token）"]','640');await until(()=>evaluate(`${selector}.disabled`),'dirty config fence');await blockedLink('文档搜索');
  await click(configButton('保存配置草稿'));await until(async()=>(await stats()).states[corpA].version==='2','PG saved draft2');await unlock();
  assert.equal((await stats()).states[corpA].activeRevision,null);
  const previewBeforeActivation=path.join(directory,'pre-activation-preview.txt');await writeFile(previewBeforeActivation,'Synthetic preview must be invalidated by config activation.',{flag:'wx'});
  await uploadFile(previewBeforeActivation);await click(button('生成分块预览'));await until(()=>evaluate('Boolean(document.querySelector(\'section[aria-label="分块预览"]\'))'),'preview before activation');
  await click(configButton('激活已保存配置'));await until(async()=>(await stats()).states[corpA].activeRevision==='2','PG activation');
  await until(()=>evaluate('!document.querySelector(\'section[aria-label="分块预览"]\')'),'activation invalidates actual preview');
  await click('document.querySelector(\'button[aria-label="移除 pre-activation-preview.txt"]\')');await unlock();
  assert.equal((await stats()).states[corpA].version,'3');
  report.checks.push('J01-J02: unselected isolation; native PG initialize/save/activate; dirty actual Next Link fence');
  await screenshot('native-config-desktop');

  await control({loseNextConfigAck:true});const beforeLost=(await stats()).configRequests.filter(r=>r.method!=='GET').length;
  await fill('input[aria-label="上下文预算（Token）"]','768');await click(configButton('保存配置草稿'));
  await until(async()=>(await text()).includes('操作结果尚未确认'),'committed config lost ACK');assert.equal(await evaluate(`${selector}.disabled`),true);await blockedLink('文档搜索');
  await click(configButton('读取最新状态'));await unlock();assert.equal((await stats()).states[corpA].version,'4');
  assert.equal((await stats()).configRequests.filter(r=>r.method!=='GET').length,beforeLost+1);
  report.checks.push('J03a: committed PG configuration lost ACK reconciles advanced head without PUT replay');

  const source=path.join(directory,'source-clear.txt');await writeFile(source,'Explicit synthetic file input.',{flag:'wx'});await uploadFile(source);
  await until(()=>evaluate(`${selector}.disabled`),'source fence');await blockedLink('文档搜索');
  await click('document.querySelector(\'button[aria-label="移除 source-clear.txt"]\')');await unlock();
  assert.equal(await evaluate('document.querySelector("input[type=file]").files.length'),0);assert.equal(await evaluate('document.querySelector("input[type=file]").value'),'');
  const normal=await addTask('role-normal');const uploadsBeforeReload=(await stats()).uploadRequests.length;
  const beforeReload=await identity(),reloadUrl=await evaluate('location.href');await navigate(reloadUrl);assert.notEqual(await identity(),beforeReload);await stage(normal,'queued');
  assert.equal((await stats()).uploadRequests.length,uploadsBeforeReload);await click(taskButton(normal,'取消'));await stage(normal,'cancelled');assert.equal(await cancelCount(normal),1);
  for(const [mode,terminal] of [['handoff','prepared'],['failed','failed'],['lost','cancelled']]){
    const id=await addTask('role-'+mode);await control({nextCancel:mode});await click(taskButton(id,'取消'));await stage(id,terminal);assert.equal(await cancelCount(id),1);
    if(terminal!=='cancelled')assert.ok(!(await evaluate(`${task(id)}.textContent`)).includes('已取消'));
  }
  const uncertain=await addTask('role-uncertain');await control({nextCancel:'uncertain'});await click(taskButton(uncertain,'取消'));
  await until(()=>evaluate(`${task(uncertain)}?.textContent.includes('取消结果尚未确认')&&${selector}.disabled`),'cancel unknown durable fence');await blockedLink('文档搜索');
  await navigate(await evaluate('location.href'));await until(()=>evaluate(`${task(uncertain)}?.textContent.includes('取消结果尚未确认')&&${selector}.disabled`),'unknown survives actual reload');
  assert.equal(await cancelCount(uncertain),1);assert.equal(await evaluate(`Boolean(${taskButton(uncertain,'移除')})`),false);
  await control({completeJob:{requestId:uncertain,corpusId:corpA,state:'cancelled',account:'alice'}});await readTask(uncertain);await stage(uncertain,'cancelled');await unlock();assert.equal(await cancelCount(uncertain),1);
  await control({delayNextTaskStatus:true});await click(taskButton(normal,'核对'));
  await until(async()=>{const s=await stats();return s.delayedTaskStatusStarted>s.delayedTaskStatusCompleted;},'old corpus task status pending');
  await choose(corpB);await waitDirectory('alice',corpB);
  await until(async()=>{const s=await stats();return s.delayedTaskStatusCompleted===s.delayedTaskStatusStarted;},'old corpus task status finished');
  assert.ok(!(await text()).includes('role-normal.txt'));await choose(corpA);await waitDirectory('alice',corpA);
  report.checks.push('J04-J06: real File/preview/upload UUID; reload recovery; normal/handoff/failed/lost/unknown cancel reconciles original GET without POST replay');

  await openDocument('alice',corpA);await current('当前已启用');
  await click(lifeButton('撤回文档'));await until(()=>evaluate(`${selector}.disabled`),'withdraw confirm');await click(lifeButton('取消撤回'));await unlock();assert.equal((await stats()).lifecycleAttempts.length,0);
  await revoke();await waitOperation('resolved');await current('当前已撤回');assert.equal((await stats()).lifecycleAttempts.length,1);
  await click(lifeButton('重新启用'));await waitOperation('pending');await unlock();assert.equal((await stats()).lifecycleAttempts.length,2);
  await choose(corpB);await waitDirectory('alice',corpB);await choose(corpA);await waitDirectory('alice',corpA);await waitOperation('pending');await openDocument('alice',corpA);
  await control({publishLifecycle:corpA});await click(`${operation('pending')}.querySelector('button')`);await until(async()=>(await text()).includes('重新启用操作已确认'),'original enable receipt published');await current('当前已启用');
  assert.equal((await stats()).lifecycleAttempts.length,2);
  await control({conflictNextLifecycle:true});await revoke();await waitOperation('rejected');assert.ok((await text()).includes('PUBLICATION_LIFECYCLE_CONFLICT'));assert.equal((await stats()).lifecycleAttempts.length,3);
  await click(lifeButton('刷新文档状态'));await current('当前已启用');
  await control({loseNextLifecycleAck:true,hideNextLifecycleReceipt:true});await revoke();await waitOperation('unknown');await until(()=>evaluate(`${selector}.disabled`),'unknown lifecycle fence');
  await click(lifeButton('关闭详情'));await navigate(await evaluate('location.href'));await waitOperation('unknown');assert.equal((await stats()).lifecycleAttempts.length,4);await until(()=>evaluate(`${selector}.disabled`),'unknown reload lock');await blockedLink('文档搜索');
  await control({revealLifecycleReceipts:true});await click(`${operation('unknown')}.querySelector('button')`);await until(()=>evaluate(`!${operation('unknown')}&&!${selector}.disabled`),'original lifecycle receipt resolves');
  assert.equal((await stats()).lifecycleAttempts.length,4);await openDocument('alice',corpA);await current('当前已撤回');
  await click(`[...${lifecycle}.querySelectorAll('summary')].find(e=>e.textContent==='清理证明（只读）')`);await fill('input[aria-label="已有清理请求 ID"]',(await stats()).cleanupId);
  await click(lifeButton('查询清理证明'));await until(async()=>(await text()).includes('fixture_collection'),'scoped proof blockers');
  assert.ok((await text()).includes('不授予物理删除权限'));assert.ok((await text()).includes('unknown_writer'));assert.equal((await stats()).legacyDeleteAttempts,0);
  await screenshot('native-next-lifecycle-proof');
  // Return the synthetic catalog to enabled; this proves only protocol receipt
  // reconciliation, not an actual parser/index publication.
  await click(lifeButton('重新启用'));await waitOperation('pending');await control({publishLifecycle:corpA});await click(`${operation('pending')}.querySelector('button')`);await current('当前已启用');await unlock();
  report.checks.push('J07-J08: actual lifecycle handler CAS/unknown fences, original enable receipt, read-only blockers; synthetic publication explicitly separated');

  await actualLink('document.querySelector(\'a[aria-label="在 Alice corpus-a document 中搜索"]\')','/document-search');
  await until(()=>evaluate('document.querySelector("#document-scope")?.value===\'document-corpus-a\''),'real document Link preserves document filter');
  assert.equal(await evaluate('document.querySelector(\'input[aria-label="文档搜索词"]\').value'),'');
  const sentinel=await identity(),history=await command('Page.getNavigationHistory');assert.ok(history.currentIndex>0);
  await command('Page.navigateToHistoryEntry',{entryId:history.entries[history.currentIndex-1].id});await until(()=>evaluate("location.pathname==='/documents'&&Boolean(document.querySelector('main'))"),'Next history back');assert.equal(await identity(),sentinel);
  await command('Page.navigateToHistoryEntry',{entryId:history.entries[history.currentIndex].id});await until(()=>evaluate("location.pathname==='/document-search'&&Boolean(document.querySelector('input[aria-label=\"文档搜索词\"]'))"),'Next history forward');assert.equal(await identity(),sentinel);
  const explicit=scopedUrl('/document-search')+'&q=T10C2_INITIAL_QUERY&documentId=document-'+corpA;await navigate(explicit);
  assert.notEqual(await identity(),sentinel);await until(()=>evaluate('document.querySelector(\'input[aria-label="文档搜索词"]\').value===\'T10C2_INITIAL_QUERY\'&&document.querySelector("#document-scope").value===\'document-corpus-a\''),'authorized initial filters');
  const beforeSearchStorage=await storage();await click(button('搜索文档'));await waitDebug('success');await openDebug();
  assert.equal(await fact('当前主体'),fixture.accounts.alice.principalId);assert.equal(await fact('配置一致性'),'一致');assert.equal(await fact('修订',`${debug}.querySelector('section[aria-label="请求时配置"]')`),(await stats()).states[corpA].activeRevision);
  assert.ok(!(await evaluate(`${debug}.textContent`)).includes('T10C2_INITIAL_QUERY'));assert.deepEqual(await storage(),beforeSearchStorage);
  for(const [mode,elapsed,count] of [['missing','未知','1'],['zero','0 ms','0']]){
    await control({searchMode:mode});await search('T10C2_PRIVATE_'+mode);await waitDebug('success');await openDebug();assert.equal(await fact('服务端耗时'),elapsed);assert.equal(await fact('返回证据数'),count);
  }
  await control({searchMode:'mismatch'});await search('T10C2_PRIVATE_MISMATCH');await waitDebug('failed');await openDebug();assert.equal(await fact('配置一致性'),'不一致');
  await control({searchMode:'normal',delayNextSearch:true});await search('T10C2_PRIVATE_CANCEL');await waitDebug('pending');await until(async()=>{const s=await stats();return s.delayedSearchStarted>s.delayedSearchCompleted;},'real HTTP search pending');
  await click(button('取消搜索'));await waitDebug('cancelled');await unlock();await until(async()=>{const s=await stats();return s.delayedSearchCompleted===s.delayedSearchStarted&&s.delayedSearchClosedBeforeReply>0;},'HTTP abort and late response');await waitDebug('cancelled');
  assert.equal((await stats()).activeSearchOverrideAttempts,0);report.actualNextRoutingAccepted=true;
  report.checks.push('J09: true Next Link/RSC and document identity, back/forward/refresh/initial filters, active PG identity, private memory snapshot, unknown/zero/mismatch/cancel');

  // Prepare the second native PG configuration before exercising manual scope
  // and principal transitions, preserving server-active search authority.
  await navigate(scopedUrl('/documents',corpB));await waitDirectory('alice',corpB);await openConfig();await click(configButton('初始化配置草稿'));await until(async()=>(await stats()).states[corpB].version==='1','B draft');await click(configButton('激活已保存配置'));await until(async()=>(await stats()).states[corpB].activeRevision==='1','B active');await unlock();
  await actualLink(nav('文档搜索'),'/document-search',corpB);
  await choose(corpA);await until(()=>evaluate('document.querySelector(\'input[aria-label="文档搜索词"]\').value===\'\'&&document.querySelector("#document-scope").value===\'\''),'manual scope removes old filters');
  await control({delayNextSearch:true});await search('T10C2_OLD_ALICE');await waitDebug('pending');await until(async()=>{const s=await stats();return s.delayedSearchStarted>s.delayedSearchCompleted;},'old principal pending search');
  await changeAccount('bob');await choose(corpB);await until(async()=>{const s=await stats();return s.delayedSearchCompleted===s.delayedSearchStarted;},'old reply completed');assert.ok(!(await text()).includes('T10C2_OLD_ALICE'));
  await search('T10C2_BOB_QUERY');await waitDebug('success');await openDebug();assert.equal(await fact('当前主体'),fixture.accounts.bob.principalId);assert.equal(await fact('知识库'),corpB);
  await navigate(scopedUrl('/documents',corpA));await waitDirectory('bob',corpA);assert.ok(!(await text()).includes('role-normal.txt'));
  await openDocument('bob',corpA);await control({delayNextLifecycleState:true});await click(lifeButton('刷新文档状态'));await until(async()=>{const s=await stats();return s.delayedLifecycleStarted>s.delayedLifecycleCompleted;},'old lifecycle state pending');
  await changeAccount('member');await choose(corpB);await waitDirectory('member',corpB);await until(async()=>{const s=await stats();return s.delayedLifecycleCompleted===s.delayedLifecycleStarted;},'old lifecycle response finished');assert.ok(!(await text()).includes('Bob corpus-a document'));
  assert.equal(await evaluate(`Boolean(${config})`),false);assert.ok(await evaluate('Boolean(document.querySelector("input[type=file]"))'));
  await openDocument('member',corpB);await revoke();await waitOperation('resolved');assert.equal((await stats()).lifecycleAttempts.at(-1).actorId,fixture.accounts.member.principalId);
  const cross=await safeRequest('/rag-api/documents/lifecycle?documentId=document-'+corpA,{account:'member',corpus:corpB});expectReply(cross,404,'PUBLICATION_LIFECYCLE_NOT_FOUND');
  const configBefore=await stats();
  expectReply(await safeRequest('/rag-api/knowledge-bases/'+corpB+'/config',{method:'POST',body:{expectedVersion:'0'},account:'member',corpus:corpB}),403,'RAG_CAPABILITY_FORBIDDEN');
  const configAfterDenied=await stats();assert.equal(configAfterDenied.configRequests.length,configBefore.configRequests.length+1);assert.equal(configAfterDenied.mutations,configBefore.mutations);assert.deepEqual(configAfterDenied.states[corpB],configBefore.states[corpB]);
  const attemptsBeforeCsrf=(await stats()).lifecycleAttempts.length;
  expectReply(await safeRequest('/rag-api/documents/lifecycle',{method:'POST',body:{documentId:'document-'+corpB,requestId:'00000000-0000-4000-8000-000000000888',action:'enable',expectedRevision:'3'},account:'member',corpus:corpB,csrf:false}),403,'RAG_CSRF_FORBIDDEN');assert.equal((await stats()).lifecycleAttempts.length,attemptsBeforeCsrf);
  await changeAccount('viewer');await choose(corpA);await waitDirectory('viewer',corpA);assert.equal(await evaluate('Boolean(document.querySelector("input[type=file]"))'),false);assert.equal(await evaluate('Boolean(document.querySelector("article[data-ingestion-task]"))'),false);assert.equal(await evaluate(`Boolean(${lifecycle})`),false);
  const cancelsBefore=(await stats()).cancelRequests.length;
  expectReply(await safeRequest('/rag-api/documents/publications?action=cancel',{method:'POST',body:{requestId:normal},account:'viewer'}),403,'RAG_CAPABILITY_FORBIDDEN');assert.equal((await stats()).cancelRequests.length,cancelsBefore);
  assert.ok(!(await stats()).includeInactiveReads.some(item=>item.actorId===fixture.accounts.viewer.principalId));
  expectReply(await probe('query',{account:'viewer'}),200);expectReply(await probe('query',{account:'viewer',expectedPrincipalId:fixture.accounts.alice.principalId}),409,'RAG_PRINCIPAL_CHANGED');
  await actualLink(nav('文档搜索'),'/document-search');await search('T10C2_VIEWER_QUERY');await waitDebug('success');await openDebug();assert.equal(await fact('当前主体'),fixture.accounts.viewer.principalId);
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await pause(100);report.mobileViewport=await evaluate('({clientWidth:document.documentElement.clientWidth,scrollWidth:document.documentElement.scrollWidth})');assert.equal(report.mobileViewport.clientWidth,390);assert.ok(report.mobileViewport.scrollWidth<=391);await screenshot('native-next-viewer-mobile');
  await command('Emulation.setDeviceMetricsOverride',{width:1365,height:1100,deviceScaleFactor:1,mobile:false});
  report.checks.push('J10: in-flight scope/principal isolation; member lifecycle and configuration denial; viewer UI/direct HTTP/CSRF denial; fixed390 layout');

  // Exercise the real credentials UI, then use the minted token only in this
  // driver memory. It is never added to a report or captured while visible.
  await control({account:'alice'});await command('Page.navigate',{url:new URL('/auth',base).href});
  await until(()=>evaluate(`Boolean(${button('创建只读凭据')})&&!${button('创建只读凭据')}.disabled`),'actual auth page ready');
  await click(button('创建只读凭据'));await until(()=>evaluate('Boolean(document.querySelector(\'input[aria-label="新 API 凭据"]\'))'),'one-time credential UI');
  const viewerToken=await evaluate('document.querySelector(\'input[aria-label="新 API 凭据"]\').value');assert.ok(typeof viewerToken==='string'&&/^rga_[A-Za-z0-9_-]{43}$/.test(viewerToken),'Expected ephemeral API credential token');
  const viewerCredential=await evaluate("fetch('/rag-api/auth/credentials',{cache:'no-store'}).then(r=>r.json()).then(x=>x.credentials.find(c=>!c.revokedAt))");assert.ok(viewerCredential?.id);
  await click(button('已保存，隐藏凭据'));assert.equal(await evaluate('Boolean(document.querySelector(\'input[aria-label="新 API 凭据"]\'))'),false);
  expectReply(await probe('query',{token:viewerToken}),200);expectReply(await probe('ingest',{token:viewerToken}),403,'RAG_CAPABILITY_FORBIDDEN');expectReply(await probe('query',{token:viewerToken,corpus:corpB}),404,'RAG_CORPUS_FORBIDDEN');expectReply(await probe('manage-runtime'),403,'RAG_CAPABILITY_FORBIDDEN');
  await click(`[...document.querySelectorAll('li')].find(e=>e.textContent.includes(${JSON.stringify(viewerCredential.id.slice(-8))})).querySelector('button')`);
  await until(async()=> (await probe('query',{token:viewerToken})).status===401,'UI revoke key readback');expectReply(await probe('query',{token:viewerToken}),401,'RAG_AUTH_INVALID');
  await screenshot('native-auth-credential-revoked');
  await click(button('退出登录'));await until(()=>evaluate('Boolean(document.querySelector(\'a[href="/rag-api/auth/login"]\'))'),'actual auth logout');
  assert.equal(await evaluate("fetch('/rag-api/auth/session',{cache:'no-store'}).then(r=>r.json()).then(v=>v.authenticated)"),false);
  report.checks.push('actual /auth one-time viewer key, hidden before screenshots; scoped Bearer read, UI revoke and logout; ordinary admin runtime denied');

  await control({account:'member'});await focus();await until(()=>evaluate("[...document.querySelectorAll('h2')].some(e=>e.textContent==='Member')"),'auth account change clears prior account');
  assert.equal(await evaluate('Boolean(document.querySelector(\'input[aria-label="新 API 凭据"]\'))'),false);
  const mint=async role=>evaluate(`(async()=>{const s=await fetch('/rag-api/auth/session',{cache:'no-store'}).then(r=>r.json());const r=await fetch('/rag-api/auth/credentials',{method:'POST',headers:{'content-type':'application/json','x-rag-csrf-token':s.csrfToken},body:JSON.stringify({tenantId:${JSON.stringify(tenant)},corpusId:${JSON.stringify(corpA)},role:${JSON.stringify(role)},expiresInSeconds:3600})});const v=await r.json();return{status:r.status,code:v.error?.code??null,token:v.token??null,id:v.credential?.id??null};})()`);
  const elevated=await mint('admin');expectReply(elevated,403,'RAG_AUTH_INVALID');
  const memberKey=await mint('member');expectReply(memberKey,201);assert.ok(typeof memberKey.token==='string'&&/^rga_[A-Za-z0-9_-]{43}$/.test(memberKey.token),'Expected member fixture key');
  expectReply(await probe('ingest',{token:memberKey.token,account:'member'}),200);
  await navigate(scopedUrl('/documents'));await waitDirectory('member',corpA);assert.ok(await evaluate('Boolean(document.querySelector("input[type=file]"))'));
  await control({access:{account:'member',action:'grant',corpusId:corpA,role:'viewer'}});
  const clamped=await probe('query',{token:memberKey.token,account:'member'});expectReply(clamped,200);assert.equal(clamped.role,'viewer');expectReply(await probe('ingest',{token:memberKey.token,account:'member'}),403,'RAG_CAPABILITY_FORBIDDEN');
  await focus();await until(()=>evaluate(`Boolean(${selector}&&${selector}.value===''&&!${selector}.disabled)`),'same-principal role change clears old workspace');await choose(corpA);await waitDirectory('member',corpA);assert.equal(await evaluate('Boolean(document.querySelector("input[type=file]"))'),false);assert.equal(await evaluate(`Boolean(${lifecycle})`),false);
  await control({access:{account:'member',action:'revoke',corpusId:corpA}});expectReply(await probe('query',{token:memberKey.token,account:'member'}),401,'RAG_AUTH_INVALID');
  await focus();await until(()=>evaluate(`Boolean(${selector}&&${selector}.value===''&&!document.querySelector('main'))`),'ACL removal clears protected workspace without corpus fallback');
  await control({access:{account:'member',action:'grant',corpusId:corpA,role:'member'}});expectReply(await probe('query',{token:memberKey.token,account:'member'}),401,'RAG_AUTH_INVALID');
  report.checks.push('native PG per-request minimum role, rejected over-privileged mint, ACL-delete invalidates key and regrant cannot revive it');

  // Finish the unchanged-head unknown configuration case before disabling the
  // final account. The explicit account control is a security transition, not
  // an ordinary navigation bypass or a retry of the unknown PUT.
  await control({account:'bob'});await navigate(scopedUrl('/documents',corpB));await waitDirectory('bob',corpB);await openConfig();
  const beforeUncommitted=await stats();await control({rejectNextConfigBeforeCommit:true});await fill('input[aria-label="上下文预算（Token）"]','896');await click(configButton('保存配置草稿'));
  await until(async()=>(await text()).includes('操作结果尚未确认'),'uncommitted unknown');await click(configButton('读取最新状态'));await until(async()=>(await text()).includes('当前版本尚未前进'),'same head unknown remains');
  assert.equal(await evaluate(`${selector}.disabled`),true);await blockedLink('文档搜索');assert.equal((await stats()).states[corpB].version,beforeUncommitted.states[corpB].version);assert.equal((await stats()).configRequests.filter(r=>r.method!=='GET').length,beforeUncommitted.configRequests.filter(r=>r.method!=='GET').length+1);
  report.checks.push('J03b: unchanged native PG head stays unknown and blocks real Link without repeating PUT');
  await changeAccount('member');await choose(corpA);await waitDirectory('member',corpA);const disabledKey=await mint('member');expectReply(disabledKey,201);expectReply(await probe('query',{token:disabledKey.token,account:'member'}),200);
  await control({access:{account:'member',action:'disable'}});expectReply(await probe('query',{token:disabledKey.token,account:'member'}),401,'RAG_AUTH_INVALID');expectReply(await probe('query',{account:'member'}),401,'RAG_AUTH_INVALID');
  await focus();await until(()=>evaluate('!document.querySelector("main")&&!document.querySelector(\'input[type="file"]\')'),'disabled account clears protected DOM');
  const sessionAfterDisable=await evaluate("fetch('/rag-api/auth/session',{cache:'no-store'}).then(r=>r.json()).then(v=>({authenticated:v.authenticated}))");assert.equal(sessionAfterDisable.authenticated,false);
  report.checks.push('native PG principal disable invalidates prior session and key; unknown configuration operation is never replayed');
  const final=await stats();assert.equal(final.forbiddenModelWrites,0);assert.equal(final.legacyDeleteAttempts,0);assert.equal(final.activeSearchOverrideAttempts,0);assert.ok(final.nativeAuthAndConfig);assert.equal(final.next.mode,'actual-next-standalone');assert.ok(!final.next.linkAdapterUsed&&!final.next.syntheticFrontend);
  assert.ok(final.resources.every(value=>value.expectedPrincipalId===value.actorId&&value.tenantId===tenant&&[corpA,corpB].includes(value.corpusId)));
  assert.deepEqual(report.pageErrors,[]);assert.deepEqual(report.blockedExternalOrigins,[]);
  report.nativeDatabase=true;report.finalFixtureStats=final;report.status='passed';
}catch(error){
  report.status='failed';report.failure=String(error?.message??'Browser journey failed.').replace(/rg[asl]_[A-Za-z0-9_-]{43}/g,'[redacted]');process.exitCode=1;
  if(evaluate){try{report.visibleText=(await evaluate('document.body.innerText')).replace(/rg[asl]_[A-Za-z0-9_-]{43}/g,'[redacted]');}catch{/* Browser may be closed. */}}
}finally{
  if(command){
    try{await command('Storage.clearDataForOrigin',{origin:base.origin,storageTypes:'all'});await command('Network.clearBrowserCookies');await command('Network.clearBrowserCache');report.browserStorageCleared=true;}catch{report.browserStorageCleared=false;}
    try{await command('Browser.close');}catch{/* Browser may already have exited. */}
  }
  socket?.close();rejectPending();
  if(browser.exitCode===null&&browser.signalCode===null){await Promise.race([new Promise(resolve=>browser.once('exit',resolve)),pause(3000)]);if(browser.exitCode===null&&browser.signalCode===null){browser.kill();await Promise.race([new Promise(resolve=>browser.once('exit',resolve)),pause(3000)]);}}
  report.browserClosed=browser.exitCode!==null||browser.signalCode!==null;
  try{const response=await fetch(new URL('/__fixture/stop',base),{method:'POST',headers:{origin:base.origin,'x-t10c2-control':fixture.control},signal:AbortSignal.timeout(30_000)});report.fixtureStopped=response.ok&&(await response.json()).closed===true;}catch{report.fixtureStopped=false;}
  if(!report.browserClosed||!report.fixtureStopped||!report.browserStorageCleared){report.status='failed';report.failure??='Owned browser, storage or fixture cleanup did not finish.';process.exitCode=1;}
  await writeFile(path.join(directory,'acceptance.json'),JSON.stringify(report,null,2),{flag:'wx'});
  console.log(JSON.stringify({status:report.status,checks:report.checks,screenshots:report.screenshots,browserClosed:report.browserClosed,browserStorageCleared:report.browserStorageCleared,fixtureStopped:report.fixtureStopped}));
}
