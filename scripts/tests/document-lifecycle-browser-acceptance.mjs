import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const runName = process.argv[2] ?? 't10b3-browser'; assert.match(runName, /^t10b3-browser(?:-[a-z0-9]+)?$/);
const directory = path.resolve('.codex-tmp', runName), fixture = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
const base = new URL(fixture.url); assert.equal(base.hostname, '127.0.0.1'); assert.equal(base.protocol, 'http:');
await writeFile(path.join(directory, 'acceptance-owner.json'), JSON.stringify({ pid: process.pid, runName }), { flag: 'wx' });
const sampleFile = path.join(directory, 'fixture-upload.txt'); await writeFile(sampleFile, 'Fixture upload body.', { flag: 'wx' });
const profile = path.join(directory, 'chrome-profile'); await mkdir(profile);
const browser = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
const report = { profile: 't10b3-chrome-workspace-acceptance/v1', status: 'running', fixtureOnly: true, checks: [], screenshots: [],
  pageErrors: [], blockedExternalOrigins: [], nativeDatabase: false, actualParsingOrRetrieval: false, productionActivated: false, externalModelCalled: false };
const tenant = 't10b3-browser-tenant', corpA = 'corpus-a', corpB = 'corpus-b';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(operation, label, timeout = 20_000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) { const value = await operation(); if (value) return value; await pause(40); }
  throw Error('Browser acceptance timed out: ' + label);
}
let socket, command, evaluate;
try {
  browser.once('error', error => { report.launchError = error.code ?? error.name; });
  const port = await until(async () => { try { return Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); } catch { return 0; } }, 'Chrome debug endpoint');
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(), target = targets.find(value => value.type === 'page');
  assert.ok(target); assert.equal(new URL(target.webSocketDebuggerUrl).hostname, '127.0.0.1');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let nextId = 0; const pending = new Map();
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
  await command('Page.enable'); await command('Runtime.enable'); await command('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await command('Emulation.setDeviceMetricsOverride', { width: 1365, height: 1100, deviceScaleFactor: 1, mobile: false });
  report.initialPageFocus = await evaluate('document.hasFocus()');
  await command('Page.bringToFront'); await command('Emulation.setFocusEmulationEnabled', { enabled: true });
  report.testPageFocused = await evaluate('document.hasFocus()');
  // content-visibility:auto can omit an offscreen catalog from innerText.
  // DOM text also catches stale protected content hidden below the viewport.
  const text = () => evaluate('document.body.textContent');
  const stats = () => evaluate("fetch('/__fixture/stats').then(r=>r.json())");
  const control = input => evaluate(`fetch('/__fixture/control',{method:'POST',headers:{'content-type':'application/json','x-t10b3-control':${JSON.stringify(fixture.control)}},body:${JSON.stringify(JSON.stringify(input))}}).then(r=>{if(!r.ok)throw Error('Fixture control rejected');return r.json();})`);
  const selector = 'document.querySelector(\'select[aria-label="当前知识库"]\')';
  const click = async expression => {
    await until(() => evaluate(`(()=>{const e=${expression};return Boolean(e&&!e.disabled&&!e.closest('[inert]')&&e.getClientRects().length);})()`), 'enabled visible click target');
    const point = await until(()=>evaluate(`(async()=>{const e=${expression};if(!e||e.disabled||e.closest('[inert]'))return null;e.scrollIntoView({block:'center',behavior:'instant'});await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);const first=e.getBoundingClientRect();await new Promise(resolve=>setTimeout(resolve,60));const r=e.getBoundingClientRect();if(Math.abs(first.y-r.y)>.5||Math.abs(first.x-r.x)>.5)return null;const x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);return hit&&e.contains(hit)?{x,y}:null;})()`),'stable native click target');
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
    await until(() => evaluate(`location.href===${JSON.stringify(targetUrl)}&&document.readyState==='complete'&&Boolean(window.__t10b3)&&Boolean(${selector})&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]')`), 'workspace mounted');
  };
  const screenshot = async name => {
    const captured = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const output = path.join(directory, name + '.png'); await writeFile(output, Buffer.from(captured.data, 'base64'), { flag: 'wx' }); report.screenshots.push(output);
  };
  const waitDirectory = async (account, corpusId) => until(async () => (await text()).includes(`${account} ${corpusId} document`), 'authorized directory');
  const focus = () => evaluate("window.dispatchEvent(new Event('focus'))");

  const panel='document.querySelector(\'section[aria-label="文档生命周期"]\')';
  const panelButton=label=>`[...${panel}.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
  const openDocument=async(account,corpus)=>{
    await click(`document.querySelector('button[aria-label="管理 ${account} ${corpus} document 的发布状态"]')`);
    await until(()=>evaluate(`Boolean(${panel}?.querySelector('[data-lifecycle-document="document-${corpus}"]'))`),'selected lifecycle document committed');
    await until(()=>evaluate(`Boolean(${panel}?.querySelector('[data-lifecycle-current]'))`),'current document state loaded');
  };
  const currentState=value=>until(()=>evaluate(`${panel}?.querySelector('[data-lifecycle-current]')?.textContent===${JSON.stringify(value)}`),'current '+value);
  const operation=status=>`document.querySelector('article[data-operation-status="${status}"]')`;
  const waitOperation=status=>until(()=>evaluate(`Boolean(${operation(status)})`),'operation '+status);
  const attempts=async()=>(await stats()).lifecycleAttempts.length;
  const revoke=async()=>{await click(panelButton('撤回文档'));await until(()=>evaluate(`${selector}.disabled`),'confirmation navigation lock');await click(panelButton('确认撤回'));};
  const fill=async(css,value)=>{
    await click(`document.querySelector(${JSON.stringify(css)})`);
    await command('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
    await command('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
    await command('Input.insertText',{text:value});await until(()=>evaluate(`document.querySelector(${JSON.stringify(css)}).value===${JSON.stringify(value)}`),'proof request identity');
  };
  await navigate('/documents');
  await evaluate(`(()=>{window.__lifecycleClicks=[];document.addEventListener('click',event=>{const e=event.target.closest('button');if(e&&window.__lifecycleClicks.length<100)window.__lifecycleClicks.push({label:e.textContent,aria:e.getAttribute('aria-label'),inert:Boolean(e.closest('[inert]'))});},true);})()`);
  assert.equal(await evaluate('Boolean(document.querySelector("main"))'),false);assert.equal((await stats()).resources.length,0);
  await choose(corpA);await waitDirectory('Alice',corpA);await openDocument('Alice',corpA);await currentState('当前已启用');
  await click(panelButton('撤回文档'));await until(()=>evaluate(`${selector}.disabled`),'confirmation locks scope');
  await click(panelButton('取消撤回'));await until(()=>evaluate(`!${selector}.disabled`),'cancel confirmation unlocks scope');assert.equal(await attempts(),0);
  await revoke();await waitOperation('resolved');await currentState('当前已撤回');assert.equal(await attempts(),1);
  assert.ok((await text()).includes('Alice corpus-a document'));assert.equal(await evaluate(`Boolean(document.querySelector('button[aria-label="删除 Alice corpus-a document"]'))`),false);
  report.checks.push('actual unified directory includes inactive rows and explicit confirmed withdrawal without legacy DELETE');

  await click(panelButton('重新启用'));await waitOperation('pending');await until(()=>evaluate(`!${selector}.disabled`),'accepted enable permits leaving');
  assert.equal(await attempts(),2);assert.equal(await evaluate(`${operation('pending')}.textContent.includes('重新启用操作已确认')`),false);
  await choose(corpB);await waitDirectory('Alice',corpB);assert.equal(await evaluate(`Boolean(${panel})`),false);
  await choose(corpA);await waitDirectory('Alice',corpA);await waitOperation('pending');await openDocument('Alice',corpA);
  await control({publishLifecycle:corpA});
  await click(`${operation('pending')}.querySelector('button')`);
  await until(async()=>(await text()).includes('重新启用操作已确认'),'GET confirms published enable');await currentState('当前已启用');assert.equal(await attempts(),2);
  report.checks.push('202 enable stays pending, survives scope leave and resolves only from original GET receipt');

  await control({conflictNextLifecycle:true});await revoke();await waitOperation('rejected');
  assert.ok((await text()).includes('PUBLICATION_LIFECYCLE_CONFLICT'));assert.equal(await attempts(),3);
  await click(panelButton('刷新文档状态'));await currentState('当前已启用');
  report.checks.push('real handler CAS409 retains request identity, refreshes state and performs no automatic replay');

  await control({loseNextLifecycleAck:true,hideNextLifecycleReceipt:true});await revoke();await waitOperation('unknown');
  await until(()=>evaluate(`${selector}.disabled`),'unknown lifecycle blocks scope');assert.equal(await attempts(),4);
  await click(panelButton('关闭详情'));await until(()=>evaluate(`${selector}.disabled&&!${panel}.querySelector('[data-lifecycle-document]')`),'closing details retains unknown lock');
  const beforeReload=await evaluate('location.href');await navigate(beforeReload);await waitOperation('unknown');
  await until(()=>evaluate(`${selector}.disabled`),'reload retains unknown lock');assert.equal(await attempts(),4);
  await control({revealLifecycleReceipts:true});await click(`${operation('unknown')}.querySelector('button')`);
  await until(()=>evaluate(`!${operation('unknown')}&&!${selector}.disabled`),'original receipt reconciles unknown');assert.equal(await attempts(),4);
  report.checks.push('lost ACK plus unknown GET persists across close/reload, locks scope, and reconciles without POST retry');

  await openDocument('Alice',corpA);await currentState('当前已撤回');
  await click(`[...${panel}.querySelectorAll('summary')].find(e=>e.textContent==='清理证明（只读）')`);
  await fill('input[aria-label="已有清理请求 ID"]','00000000-0000-4000-8000-000000000777');
  await click(panelButton('查询清理证明'));await until(async()=>(await text()).includes('fixture_collection'),'scoped cleanup proof');
  assert.ok((await text()).includes('不授予物理删除权限'));assert.ok((await text()).includes('unknown_writer'));assert.ok((await text()).includes('读取 pin'));
  assert.equal(await attempts(),4);assert.equal((await stats()).lifecycleAttempts.some(value=>value.action==='delete'),false);
  await screenshot('lifecycle-proof-desktop');report.checks.push('read-only cleanup proof shows root/pin/writer blockers and never issues delete or claims physical cleanup');

  await choose(corpB);await waitDirectory('Alice',corpB);await openDocument('Alice',corpB);
  assert.doesNotMatch(await text(),/Alice corpus-a document|撤回操作已确认|PUBLICATION_LIFECYCLE_CONFLICT/);
  await control({delayNextLifecycleState:true});await click(panelButton('刷新文档状态'));
  await until(async()=>(await stats()).delayedLifecycleStarted===1,'old state read started');assert.equal((await stats()).delayedLifecycleCompleted,0);
  await control({account:'bob'});await focus();await until(()=>evaluate(`Boolean(${selector}&&${selector}.value==='')`),'Bob clears selection');
  await choose(corpA);await waitDirectory('Bob',corpA);await until(async()=>(await stats()).delayedLifecycleCompleted===1,'old reply completed');
  assert.doesNotMatch(await text(),/Alice corpus-|PUBLICATION_LIFECYCLE_CONFLICT|撤回操作已确认/);
  report.checks.push('two corpora and two accounts isolate lifecycle journals and reject a genuinely in-flight old state reply');

  await control({account:'member'});await focus();await until(()=>evaluate(`Boolean(${selector}&&${selector}.value==='')`),'member clears selection');
  await choose(corpB);await waitDirectory('Member',corpB);await openDocument('Member',corpB);await revoke();await waitOperation('resolved');
  assert.equal(await attempts(),5);assert.equal((await stats()).lifecycleAttempts.at(-1).actorId,'member');
  const cross=await evaluate(`fetch('/rag-api/documents/lifecycle?documentId=document-corpus-a',{headers:{'x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpB)},'x-rag-expected-principal-id':'member'}}).then(async r=>({status:r.status,body:await r.text()}))`);
  assert.equal(cross.status,404);assert.doesNotMatch(cross.body,/fixture_collection|Alice|Bob/);
  report.checks.push('member can withdraw with current permissions while wrong-corpus document reads return404');
  const beforeDenied=await attempts();
  const csrf=await evaluate(`fetch('/rag-api/documents/lifecycle',{method:'POST',headers:{'content-type':'application/json','x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpB)}},body:JSON.stringify({documentId:'document-corpus-b',requestId:'00000000-0000-4000-8000-000000000888',action:'enable',expectedRevision:'3'})}).then(r=>r.status)`);assert.equal(csrf,403);assert.equal(await attempts(),beforeDenied);
  await control({account:'viewer'});await focus();await until(()=>evaluate(`Boolean(${selector}&&${selector}.value==='')`),'viewer clears selection');await choose(corpB);
  await until(()=>evaluate('Boolean(document.querySelector("main"))'),'viewer directory mounted');
  assert.equal(await evaluate(`Boolean(${panel})`),false);assert.ok((await text()).includes('当前为只读权限'));
  const denied=await evaluate(`(async()=>{const session=await fetch('/rag-api/auth/session').then(r=>r.json());return fetch('/rag-api/documents/lifecycle',{method:'POST',headers:{'content-type':'application/json','x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpB)},'x-rag-csrf-token':session.csrfToken},body:JSON.stringify({documentId:'document-corpus-b',requestId:'00000000-0000-4000-8000-000000000889',action:'enable',expectedRevision:'3'})}).then(r=>r.status);})()`);
  assert.equal(denied,403);assert.equal(await attempts(),beforeDenied);assert.equal((await stats()).includeInactiveReads.some(item=>item.actorId==='viewer'),false);
  report.checks.push('real Cookie CSRF and viewer authorization refuse lifecycle writes; viewer never requests inactive directory');

  await control({account:'member'});await focus();await until(()=>evaluate(`Boolean(${selector}&&${selector}.value==='')`),'member restores selection');await choose(corpB);await waitDirectory('Member',corpB);await openDocument('Member',corpB);
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await pause(100);
  assert.ok(await evaluate('document.documentElement.scrollWidth<=window.innerWidth'),'mobile horizontal overflow');await screenshot('lifecycle-mobile');report.checks.push('390px lifecycle controls and operation identities have no horizontal overflow');
  report.stats=await stats();assert.equal(report.stats.forbiddenModelWrites,0);assert.equal(report.stats.lifecycleAttempts.some(value=>value.action==='delete'),false);
  assert.ok(report.stats.resources.every(value=>value.expectedPrincipalId===value.actorId&&value.tenantId===tenant&&[corpA,corpB].includes(value.corpusId)));
  assert.deepEqual(report.pageErrors,[]);assert.deepEqual(report.blockedExternalOrigins,[]);report.status='passed';
} catch (error) {
  report.status = 'failed'; report.failure = error.message;
  if(evaluate){try{report.nativeClickTrace=await evaluate('window.__lifecycleClicks??[]');}catch{/* Preserve the original failure. */}}
  if (evaluate) { try { report.visibleText = await evaluate('document.body.innerText'); } catch { /* A failed browser can no longer expose DOM. */ } }
  if (evaluate) { try { report.uiDiagnostic = await evaluate(`({focused:document.hasFocus(),busy:document.querySelector('section[aria-label="当前知识库与权限"]')?.getAttribute('aria-busy'),details:[...document.querySelectorAll('details')].map(e=>({open:e.open,inert:Boolean(e.closest('[inert]')),summary:e.querySelector('summary')?.textContent}))})`); } catch { /* Diagnostics cannot replace the original failure. */ } }
  throw error;
} finally {
  if (command) { try { await command('Browser.close'); } catch { /* The browser can already have exited. */ } }
  socket?.close();
  if (browser.exitCode === null && browser.signalCode === null) {
    await Promise.race([new Promise(resolve => browser.once('exit', resolve)), pause(3000)]);
    if (browser.exitCode === null && browser.signalCode === null) {
      browser.kill(); await Promise.race([new Promise(resolve => browser.once('exit', resolve)), pause(3000)]);
    }
  }
  report.browserClosed = browser.exitCode !== null || browser.signalCode !== null;
  try {
    const stopped = await fetch(new URL('/__fixture/stop', base), { method: 'POST', headers: { origin: base.origin, 'x-t10b3-control': fixture.control }, signal: AbortSignal.timeout(5000) });
    report.fixtureStopped = stopped.ok && (await stopped.json()).closed === true;
  } catch { report.fixtureStopped = false; }
  if (!report.browserClosed || !report.fixtureStopped) {
    report.status = 'failed'; report.failure ??= 'Owned browser or fixture shutdown was not confirmed.'; process.exitCode = 1;
  }
  await writeFile(path.join(directory, 'acceptance.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ status: report.status, checks: report.checks, screenshots: report.screenshots, browserClosed: report.browserClosed, fixtureStopped: report.fixtureStopped }));
}
