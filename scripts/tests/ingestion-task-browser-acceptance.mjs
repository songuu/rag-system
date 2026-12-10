import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const runName = process.argv[2] ?? 't10b2-browser'; assert.match(runName, /^t10b2-browser(?:-[a-z0-9]+)?$/);
const directory = path.resolve('.codex-tmp', runName), fixture = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
const base = new URL(fixture.url); assert.equal(base.hostname, '127.0.0.1'); assert.equal(base.protocol, 'http:');
await writeFile(path.join(directory, 'acceptance-owner.json'), JSON.stringify({ pid: process.pid, runName }), { flag: 'wx' });
const sampleFile = path.join(directory, 'fixture-upload.txt'); await writeFile(sampleFile, 'Fixture upload body.', { flag: 'wx' });
const profile = path.join(directory, 'chrome-profile'); await mkdir(profile);
const browser = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
const report = { profile: 't10b2-chrome-workspace-acceptance/v1', status: 'running', fixtureOnly: true, checks: [], screenshots: [],
  pageErrors: [], blockedExternalOrigins: [], nativeDatabase: false, actualParsingOrRetrieval: false, productionActivated: false, externalModelCalled: false };
const tenant = 't10b2-browser-tenant', corpA = 'corpus-a', corpB = 'corpus-b';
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
  const control = input => evaluate(`fetch('/__fixture/control',{method:'POST',headers:{'content-type':'application/json','x-t10b2-control':${JSON.stringify(fixture.control)}},body:${JSON.stringify(JSON.stringify(input))}}).then(r=>{if(!r.ok)throw Error('Fixture control rejected');return r.json();})`);
  const selector = 'document.querySelector(\'select[aria-label="当前知识库"]\')';
  const click = async expression => {
    await until(() => evaluate(`(()=>{const e=${expression};return Boolean(e&&!e.disabled&&!e.closest('[inert]')&&e.getClientRects().length);})()`), 'enabled visible click target');
    const point = await evaluate(`(async()=>{const e=${expression};if(!e||e.disabled)throw Error('Expected enabled control');e.scrollIntoView({block:'center',behavior:'instant'});await new Promise(requestAnimationFrame);const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);if(!hit||!e.contains(hit))throw Error('Browser click target is obscured or outside viewport: '+e.tagName);return{x,y};})()`);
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
    await until(() => evaluate(`location.href===${JSON.stringify(targetUrl)}&&document.readyState==='complete'&&Boolean(window.__t10b2)&&Boolean(${selector})&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]')`), 'workspace mounted');
  };
  const screenshot = async name => {
    const captured = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const output = path.join(directory, name + '.png'); await writeFile(output, Buffer.from(captured.data, 'base64'), { flag: 'wx' }); report.screenshots.push(output);
  };
  const waitDirectory = async (account, corpusId) => until(async () => (await text()).includes(`${account} ${corpusId} document`), 'authorized directory');
  const focus = () => evaluate("window.dispatchEvent(new Event('focus'))");

  const taskNames=['normal','running','prepared','failed','cancelled','published','superseded','revoked','lost','uncertain','handoff','racefailed','late'];
  const id=name=>'00000000-0000-4000-8000-'+String(taskNames.indexOf(name)+1).padStart(12,'0');
  const row=name=>`document.querySelector('article[data-ingestion-task="${id(name)}"]')`;
  const rowButton=(name,prefix)=>`${row(name)}?.querySelector('button[aria-label^="${prefix} "]')`;
  const stage=(name,value)=>until(()=>evaluate(`${row(name)}?.querySelector('[data-stage]')?.dataset.stage===${JSON.stringify(value)}`),`${name} stage ${value}`);
  const readTask=async name=>{await click(rowButton(name,'核对'));await until(()=>evaluate(`!${rowButton(name,'核对')}?.disabled`),'task read completed');};
  const cancelCount=async name=>(await stats()).cancelRequests.filter(value=>value.requestId===id(name)).length;
  await navigate('/documents');
  assert.equal(await evaluate('Boolean(document.querySelector("main"))'),false);
  assert.equal((await stats()).resources.length,0);
  assert.deepEqual(await evaluate('window.__t10b2.seedRecords()'),{scopes:4,tasks:13});
  await choose(corpA);await waitDirectory('Alice',corpA);
  await stage('normal','queued');await stage('running','running');
  for(const name of ['prepared','failed','cancelled','published','superseded','revoked']){await readTask(name);await stage(name,name);}
  assert.equal(await evaluate(`Boolean(${rowButton('prepared','取消')})`),false);
  report.checks.push('actual task UI distinguishes queued/running/prepared/failed/cancelled and publication terminals');
  await screenshot('task-stages-desktop');

  await click(rowButton('normal','取消'));await stage('normal','cancelled');
  assert.equal(await cancelCount('normal'),1);
  assert.equal(await evaluate(`Boolean(${rowButton('normal','取消')})`),false);
  report.checks.push('single explicit cancellation is confirmed by original GET before cancelled UI');
  await stage('handoff','queued');await click(rowButton('handoff','取消'));await stage('handoff','prepared');
  assert.equal(await cancelCount('handoff'),1);
  assert.equal(await evaluate(`${row('handoff')}.innerText.includes('已取消')`),false);
  await stage('racefailed','queued');await click(rowButton('racefailed','取消'));await stage('racefailed','failed');
  assert.equal(await evaluate(`${row('racefailed')}.innerText.includes('已取消')`),false);
  report.checks.push('prepared409 and failed200 races reconcile as not cancelled');
  await stage('lost','queued');await click(rowButton('lost','取消'));await stage('lost','cancelled');
  assert.equal(await cancelCount('lost'),1);
  report.checks.push('committed cancellation with lost ACK resolves by GET with no POST replay');

  await stage('uncertain','queued');await click(rowButton('uncertain','取消'));
  await until(()=>evaluate(`${row('uncertain')}.innerText.includes('取消结果尚未确认')&&${selector}.disabled`),'unknown cancellation locks scope');
  assert.equal(await cancelCount('uncertain'),1);
  assert.equal(await evaluate(`${rowButton('uncertain','取消')}.disabled`),true);
  const currentUrl=await evaluate('location.href');await navigate(currentUrl);
  await until(()=>evaluate(`${row('uncertain')}?.innerText.includes('取消结果尚未确认')&&${selector}.disabled`),'durable unknown after reload');
  assert.equal(await cancelCount('uncertain'),1);
  assert.equal(await evaluate(`Boolean(${rowButton('uncertain','移除')})`),false);
  report.checks.push('reload preserves cancellation unknown and blocks repeated cancel, dismissal and normal scope switching');
  await control({releaseUncertain:true});await readTask('uncertain');await stage('uncertain','cancelled');
  await until(()=>evaluate(`!${selector}.disabled`),'terminal read unlocks scope');
  assert.equal(await cancelCount('uncertain'),1);
  report.checks.push('terminal reconciliation releases navigation without resending cancellation');

  await choose(corpB);await waitDirectory('Alice',corpB);await stage('normal','queued');
  assert.doesNotMatch(await text(),/alice-corpus-a-|bob-corpus-/);
  await control({delayNextTaskStatus:true});await click(rowButton('late','核对'));
  await until(async()=>Boolean((await stats()).delayedTaskStatusStarted),'late task status started');
  await control({account:'bob'});await focus();
  await until(()=>evaluate(`Boolean(${selector}&&${selector}.value==='')`),'changed account clears selected scope');
  await choose(corpA);await waitDirectory('Bob',corpA);
  await until(async()=>Boolean((await stats()).delayedTaskStatusCompleted),'old task reply completed');
  assert.doesNotMatch(await text(),/alice-corpus-/);
  report.checks.push('two corpora and account change isolate same-ID task records and fence late old status');

  const beforeCsrf=(await stats()).cancelRequests.length;
  const csrfStatus=await evaluate(`fetch('/rag-api/documents/publications?action=cancel',{method:'POST',headers:{'content-type':'application/json','x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpA)}},body:${JSON.stringify(JSON.stringify({requestId:id('normal')}))}}).then(r=>r.status)`);
  assert.equal(csrfStatus,403);assert.equal((await stats()).cancelRequests.length,beforeCsrf);
  await control({account:'viewer'});await focus();await until(()=>evaluate(`Boolean(${selector}&&${selector}.value==='')`),'viewer identity clear');
  await choose(corpA);await waitDirectory('Viewer',corpA);
  assert.equal(await evaluate('Boolean(document.querySelector("article[data-ingestion-task]"))'),false);
  const viewerStatus=await evaluate(`(async()=>{const s=await fetch('/rag-api/auth/session').then(r=>r.json());return fetch('/rag-api/documents/publications?action=cancel',{method:'POST',headers:{'content-type':'application/json','x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpA)},'x-rag-csrf-token':s.csrfToken},body:${JSON.stringify(JSON.stringify({requestId:id('normal')}))}}).then(r=>r.status);})()`);
  assert.equal(viewerStatus,403);assert.equal((await stats()).cancelRequests.length,beforeCsrf);
  report.checks.push('real Cookie CSRF and viewer authorization reject cancel before any task effect');
  await control({account:'bob'});await focus();await until(()=>evaluate(`Boolean(${selector}&&${selector}.value==='')`),'Bob identity clear');
  await choose(corpB);await waitDirectory('Bob',corpB);await stage('normal','queued');
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await pause(100);assert.ok(await evaluate('document.documentElement.scrollWidth<=window.innerWidth'),'mobile horizontal overflow');
  await screenshot('task-details-mobile');report.checks.push('390px task details have no horizontal overflow');
  report.stats=await stats();assert.equal(report.stats.forbiddenModelWrites,0);
  assert.ok(report.stats.resources.every(r=>r.expectedPrincipalId===r.actorId&&r.tenantId===tenant&&[corpA,corpB].includes(r.corpusId)));
  assert.deepEqual(report.pageErrors,[]);assert.deepEqual(report.blockedExternalOrigins,[]);report.status='passed';
} catch (error) {
  report.status = 'failed'; report.failure = error.message;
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
    const stopped = await fetch(new URL('/__fixture/stop', base), { method: 'POST', headers: { origin: base.origin, 'x-t10b2-control': fixture.control }, signal: AbortSignal.timeout(5000) });
    report.fixtureStopped = stopped.ok && (await stopped.json()).closed === true;
  } catch { report.fixtureStopped = false; }
  if (!report.browserClosed || !report.fixtureStopped) {
    report.status = 'failed'; report.failure ??= 'Owned browser or fixture shutdown was not confirmed.'; process.exitCode = 1;
  }
  await writeFile(path.join(directory, 'acceptance.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ status: report.status, checks: report.checks, screenshots: report.screenshots, browserClosed: report.browserClosed, fixtureStopped: report.fixtureStopped }));
}
