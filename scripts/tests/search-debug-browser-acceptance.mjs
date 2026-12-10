import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const runName = process.argv[2] ?? 't10c1-browser'; assert.match(runName, /^t10c1-browser(?:-[a-z0-9]+)?$/);
const directory = path.resolve('.codex-tmp', runName), fixture = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
const base = new URL(fixture.url); assert.equal(base.hostname, '127.0.0.1'); assert.equal(base.protocol, 'http:');
await writeFile(path.join(directory, 'acceptance-owner.json'), JSON.stringify({ pid: process.pid, runName }), { flag: 'wx' });
const profile = path.join(directory, 'chrome-profile'); await mkdir(profile);
const browser = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
const report = { profile: 't10c1-chrome-workspace-acceptance/v1', status: 'running', fixtureOnly: true, checks: [], screenshots: [],
  pageErrors: [], blockedExternalOrigins: [], nativeDatabase: false, actualParsingOrRetrieval: false, productionActivated: false, externalModelCalled: false };
const tenant = 't10c1-browser-tenant', corpA = 'corpus-a', corpB = 'corpus-b';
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
  const control = input => evaluate(`fetch('/__fixture/control',{method:'POST',headers:{'content-type':'application/json','x-t10c1-control':${JSON.stringify(fixture.control)}},body:${JSON.stringify(JSON.stringify(input))}}).then(r=>{if(!r.ok)throw Error('Fixture control rejected');return r.json();})`);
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
    await until(() => evaluate(`location.href===${JSON.stringify(targetUrl)}&&document.readyState==='complete'&&Boolean(window.__t10c1)&&Boolean(${selector})&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]')`), 'workspace mounted');
  };
  const screenshot = async name => {
    const captured = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const output = path.join(directory, name + '.png'); await writeFile(output, Buffer.from(captured.data, 'base64'), { flag: 'wx' }); report.screenshots.push(output);
  };
  const focus = () => evaluate("window.dispatchEvent(new Event('focus'))");
  const changeAccount = async account => {
    await control({account}); await focus();
    await until(() => evaluate(`(()=>{const bar=document.querySelector('section[aria-label="当前知识库与权限"]');if(!bar||bar.getAttribute('aria-busy')==='true')return false;const e=${selector};return e?e.value===''&&bar.textContent.includes(${JSON.stringify(account==='bob'?'Bob':'Viewer')}):[...bar.querySelectorAll('button')].some(b=>b.textContent==='重新读取授权'&&!b.disabled);})()`), 'principal transition or explicit authorization refresh');
    // An old scoped GET can invalidate a concurrent focus read after the
    // account cookie changes. Recover through the actual read-only UI.
    if (!await evaluate(`Boolean(${selector})`)) await click(`[...document.querySelectorAll('button')].find(e=>e.textContent==='重新读取授权')`);
    await until(() => evaluate(`Boolean(${selector}&&${selector}.value===''&&!${selector}.disabled)`), 'new principal scope selection');
  };

  const panel = 'document.querySelector(\'section[aria-label="本次检索调试"]\')';
  const button = label => `[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
  const fact = (label, region = panel) => evaluate(`(()=>{const p=${region};return p?[...p.querySelectorAll('dt')].find(e=>e.textContent===${JSON.stringify(label)})?.nextElementSibling?.textContent:null;})()`);
  const waitStatus = status => until(() => evaluate(`${panel}?.dataset.debugStatus===${JSON.stringify(status)}`), 'debug status ' + status);
  const query = async value => {
    await click('document.querySelector(\'input[aria-label="文档搜索词"]\')');
    await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2 });
    await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 });
    await command('Input.insertText', { text: value });
    await click(button('搜索文档'));
  };
  const openSnapshot = async () => {
    if (!await evaluate(`${panel}?.querySelector('details')?.open`)) await click(`${panel}.querySelector('summary')`);
  };
  const assertPrivate = async queryText => {
    const value = await evaluate(`${panel}?.textContent??''`);
    for (const secret of [queryText, 'PRIVATE_SNIPPET', 'PRIVATE_CANDIDATE', 'PRIVATE_RESPONSE_CREDENTIAL', 'PRIVATE_FAILURE_BODY', 'PRIVATE_INVALID_RESPONSE']) assert.ok(!value.includes(secret), 'debug projection leaked ' + secret);
  };
  await navigate('/document-search');
  assert.equal(await evaluate("Boolean(document.querySelector('input[aria-label=\"文档搜索词\"]'))"), false);
  assert.equal((await stats()).searches, 0);
  await choose(corpA);
  await query('PRIVATE_QUERY_NORMAL'); await waitStatus('success'); await openSnapshot();
  assert.equal(await fact('当前主体'), 'alice'); assert.equal(await fact('工作区'), tenant); assert.equal(await fact('知识库'), corpA);
  assert.equal(await fact('配置一致性'), '一致'); assert.equal(await fact('服务端耗时'), '1 ms'); assert.equal(await fact('返回证据数'), '1');
  assert.equal(await fact('语义候选'), '1'); assert.equal(await fact('融合方式'), 'RRF');
  assert.equal(await fact('修订', `${panel}.querySelector('section[aria-label="请求时配置"]')`), '1');
  await assertPrivate('PRIVATE_QUERY_NORMAL');
  assert.equal(await evaluate(`${panel}.querySelectorAll('tbody tr').length`), 3);
  await screenshot('desktop-debug'); report.checks.push('actual component and authorized active configuration; safe scalar snapshot and independent stage counts');

  await control({ searchMode: 'missing' }); await query('PRIVATE_QUERY_MISSING'); await waitStatus('success'); await openSnapshot();
  assert.equal(await fact('服务端耗时'), '未知'); assert.equal(await fact('语义候选'), '未知');
  await control({ searchMode: 'zero' }); await query('PRIVATE_QUERY_ZERO'); await waitStatus('success'); await openSnapshot();
  assert.equal(await fact('服务端耗时'), '0 ms'); assert.equal(await fact('返回证据数'), '0'); assert.equal(await fact('语义候选'), '0');
  report.checks.push('missing metrics remain unknown; explicit zero remains zero');

  for (const mode of ['http-error', 'invalid']) {
    await control({ searchMode: mode }); await query('PRIVATE_QUERY_FAILURE'); await waitStatus('failed'); await openSnapshot();
    await assertPrivate('PRIVATE_QUERY_FAILURE');
    assert.ok(!(await text()).includes(mode === 'http-error' ? 'PRIVATE_FAILURE_BODY' : 'PRIVATE_INVALID_RESPONSE'));
  }
  report.checks.push('HTTP and malformed-response failures retain safe terminal snapshots');

  await control({ searchMode: 'mismatch' }); await query('PRIVATE_QUERY_MISMATCH'); await waitStatus('failed'); await openSnapshot();
  assert.equal(await fact('配置一致性'), '不一致');
  assert.equal(await fact('修订', `${panel}.querySelector('section[aria-label="请求时配置"]')`), '1');
  assert.equal(await fact('修订', `${panel}.querySelector('section[aria-label="响应配置"]')`), '999');
  assert.ok(!(await text()).includes('PRIVATE_SNIPPET_PRIVATE_QUERY_MISMATCH'));
  await control({ searchMode: 'capability-mismatch' }); await click(button('刷新字段'));
  await until(async () => (await text()).includes('检索配置身份与当前字段不一致'), 'GET configuration mismatch');
  assert.equal(await evaluate(`Boolean(${panel})`), false);
  assert.equal(await evaluate(`Boolean((${button('搜索文档')})?.disabled)`), true);
  await control({ searchMode: 'normal' }); await click(button('刷新字段'));
  await query('PRIVATE_QUERY_BEFORE_CANCEL'); await waitStatus('success');
  const oldId = await fact('服务端请求 ID');
  await control({ delayNextSearch: true }); await query('PRIVATE_QUERY_CANCEL'); await waitStatus('pending');
  assert.ok(!(await evaluate(`${panel}.textContent`)).includes(oldId));
  await until(async () => { const s = await stats(); return s.delayedSearchStarted > s.delayedSearchCompleted; }, 'in-flight cancelled request');
  await click(button('取消搜索')); await waitStatus('cancelled');
  assert.equal(await evaluate(`${selector}.disabled`), false);
  await until(async () => { const s = await stats(); return s.delayedSearchCompleted === s.delayedSearchStarted && s.delayedSearchClosedBeforeReply >= 1; }, 'cancelled connection and delayed completion');
  await waitStatus('cancelled'); report.checks.push('GET/POST configuration mismatch fences results; explicit cancel aborts HTTP and ignores late completion');

  await control({ delayNextSearch: true }); await query('PRIVATE_QUERY_OLD_ALICE'); await waitStatus('pending');
  await until(async () => { const s = await stats(); return s.delayedSearchStarted > s.delayedSearchCompleted; }, 'in-flight old principal request');
  await changeAccount('bob');
  await until(() => evaluate(`Boolean(${selector}&&${selector}.value===''&&!${selector}.disabled)`), 'new principal requires explicit scope');
  assert.equal(await evaluate(`Boolean(${panel})`), false);
  await choose(corpB);
  await until(async () => { const s = await stats(); return s.delayedSearchCompleted === s.delayedSearchStarted; }, 'old principal delayed completion');
  assert.ok(!(await text()).includes('PRIVATE_QUERY_OLD_ALICE'));
  await query('PRIVATE_QUERY_BOB'); await waitStatus('success'); await openSnapshot();
  assert.equal(await fact('当前主体'), 'bob'); assert.equal(await fact('知识库'), corpB);
  await choose(corpA); assert.equal(await evaluate(`Boolean(${panel})`), false);
  report.checks.push('principal and corpus transitions discard previous snapshot and late response');

  await changeAccount('viewer');
  await until(() => evaluate(`Boolean(${selector}&&${selector}.value===''&&!${selector}.disabled)`), 'viewer scope selection');
  await choose(corpA); await query('PRIVATE_QUERY_VIEWER'); await waitStatus('success'); await openSnapshot();
  assert.equal(await fact('当前主体'), 'viewer');
  const beforeDenied = (await stats()).searches;
  assert.equal(await evaluate(`fetch('/rag-api/document-search',{method:'POST',headers:{'content-type':'application/json','x-rag-tenant-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpA)},'x-rag-expected-principal-id':'viewer'},body:JSON.stringify({query:'negative missing csrf'})}).then(r=>r.status)`), 403);
  assert.equal((await stats()).searches, beforeDenied);
  assert.equal(await evaluate('localStorage.length'), 0);
  await navigate('/document-search'); await choose(corpA); assert.equal(await evaluate(`Boolean(${panel})`), false);
  await query('PRIVATE_QUERY_MOBILE'); await waitStatus('success'); await openSnapshot(); await assertPrivate('PRIVATE_QUERY_MOBILE');
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await pause(150); await screenshot('mobile-debug');
  report.mobileViewport = await evaluate(`({deviceWidth:screen.width,innerWidth,clientWidth:document.documentElement.clientWidth,scrollWidth:document.documentElement.scrollWidth,
    debugWidth:${panel}.getBoundingClientRect().width,overflow:[...document.querySelectorAll('body *')].filter(e=>e.getBoundingClientRect().right>391).slice(0,20).map(e=>({tag:e.tagName,className:e.className,width:e.getBoundingClientRect().width,right:e.getBoundingClientRect().right}))})`);
  assert.equal(report.mobileViewport.clientWidth, 390, 'mobile layout viewport changed');
  // Mobile innerWidth may grow with overflowing content; use the configured
  // layout viewport so overflow cannot turn its own assertion into a pass.
  assert.ok(report.mobileViewport.scrollWidth <= 391, 'mobile page exceeds configured 390px viewport');
  report.checks.push('viewer query and CSRF enforcement; reload clears memory-only snapshot; mobile layout');
  const final = await stats();
  assert.equal(final.forbiddenModelWrites, 0); assert.equal(final.mutations, 0); assert.equal(final.activated, 0);
  assert.equal(final.activeSearchOverrideAttempts, 0);
  assert.ok(final.resources.every(item => item.expectedPrincipalId === item.actorId));
  assert.deepEqual(report.pageErrors, []); assert.deepEqual(report.blockedExternalOrigins, []);
  report.searches = final.searches; report.sessionReads = final.sessionReads; report.status = 'passed';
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
    const stopped = await fetch(new URL('/__fixture/stop', base), { method: 'POST', headers: { origin: base.origin, 'x-t10c1-control': fixture.control }, signal: AbortSignal.timeout(5000) });
    report.fixtureStopped = stopped.ok && (await stopped.json()).closed === true;
  } catch { report.fixtureStopped = false; }
  if (!report.browserClosed || !report.fixtureStopped) {
    report.status = 'failed'; report.failure ??= 'Owned browser or fixture shutdown was not confirmed.'; process.exitCode = 1;
  }
  await writeFile(path.join(directory, 'acceptance.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ status: report.status, checks: report.checks, screenshots: report.screenshots, browserClosed: report.browserClosed, fixtureStopped: report.fixtureStopped }));
}
