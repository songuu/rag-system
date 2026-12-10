import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const runName = process.argv[2] ?? 't10b1-browser'; assert.match(runName, /^t10b1-browser(?:-[a-z0-9]+)?$/);
const directory = path.resolve('.codex-tmp', runName), fixture = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
const base = new URL(fixture.url); assert.equal(base.hostname, '127.0.0.1'); assert.equal(base.protocol, 'http:');
await writeFile(path.join(directory, 'acceptance-owner.json'), JSON.stringify({ pid: process.pid, runName }), { flag: 'wx' });
const sampleFile = path.join(directory, 'fixture-upload.txt'); await writeFile(sampleFile, 'Fixture upload body.', { flag: 'wx' });
const profile = path.join(directory, 'chrome-profile'); await mkdir(profile);
const browser = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
const report = { profile: 't10b1-chrome-workspace-acceptance/v1', status: 'running', fixtureOnly: true, checks: [], screenshots: [],
  pageErrors: [], blockedExternalOrigins: [], nativeDatabase: false, actualParsingOrRetrieval: false, productionActivated: false, externalModelCalled: false };
const tenant = 't10b1-browser-tenant', corpA = 'corpus-a', corpB = 'corpus-b';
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
  const configPanel = 'section[aria-label="知识库配置"]';
  const buttons = (label, scope = 'document') => `[...${scope}.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
  const configButton = label => buttons(label, `document.querySelector(${JSON.stringify(configPanel)})`);
  const text = () => evaluate('document.body.innerText');
  const stats = () => evaluate("fetch('/__fixture/stats').then(r=>r.json())");
  const control = input => evaluate(`fetch('/__fixture/control',{method:'POST',headers:{'content-type':'application/json','x-t10b1-control':${JSON.stringify(fixture.control)}},body:${JSON.stringify(JSON.stringify(input))}}).then(r=>{if(!r.ok)throw Error('Fixture control rejected');return r.json();})`);
  const selector = 'document.querySelector(\'select[aria-label="当前知识库"]\')';
  const click = async expression => {
    await until(() => evaluate(`(()=>{const e=${expression};return Boolean(e&&!e.disabled&&!e.closest('[inert]')&&e.getClientRects().length);})()`), 'enabled visible click target');
    const point = await evaluate(`(async()=>{const e=${expression};if(!e||e.disabled)throw Error('Expected enabled control');e.scrollIntoView({block:'center',behavior:'instant'});await new Promise(requestAnimationFrame);const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);if(!hit||!e.contains(hit))throw Error('Browser click target is obscured or outside viewport: '+e.tagName);return{x,y};})()`);
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  const clickButton = label => click(buttons(label));
  const choose = async corpusId => {
    await until(() => evaluate(`Boolean(${selector}&&!${selector}.disabled)`), 'scope selector enabled');
    await evaluate(`(()=>{const e=${selector};e.value=${JSON.stringify(JSON.stringify([tenant, corpusId]))};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await until(() => evaluate(`Boolean(${selector}&&${selector}.value===${JSON.stringify(JSON.stringify([tenant, corpusId]))}&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]'))`), 'selected ' + corpusId);
  };
  const navigate = async relative => {
    const targetUrl = new URL(relative, base).href; await command('Page.navigate', { url: targetUrl });
    await until(() => evaluate(`location.href===${JSON.stringify(targetUrl)}&&document.readyState==='complete'&&Boolean(window.__t10b1)&&Boolean(${selector})&&!document.querySelector('section[aria-label="当前知识库与权限"][aria-busy="true"]')`), 'workspace mounted');
  };
  const fill = async (css, value) => {
    await until(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(css)})&&!document.querySelector(${JSON.stringify(css)}).disabled)`), 'editable ' + css);
    await evaluate(`document.querySelector(${JSON.stringify(css)}).focus()`);
    await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await command('Input.insertText', { text: value });
    await until(() => evaluate(`document.querySelector(${JSON.stringify(css)}).value===${JSON.stringify(value)}`), 'input value installed');
  };
  const openConfig = async () => {
    await click(`document.querySelector(${JSON.stringify(configPanel + ' summary')})`);
    await until(() => evaluate(`Boolean(${configButton('初始化配置草稿')}||${configButton('保存配置草稿')})&&!document.querySelector(${JSON.stringify(configPanel + ' [aria-busy="true"]')})`), 'configuration loaded');
  };
  const uploadFile = async files => {
    const doc = await command('DOM.getDocument'); const input = await command('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type="file"]' });
    assert.ok(input.nodeId); await command('DOM.setFileInputFiles', { nodeId: input.nodeId, files });
  };
  const screenshot = async name => {
    const captured = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const output = path.join(directory, name + '.png'); await writeFile(output, Buffer.from(captured.data, 'base64'), { flag: 'wx' }); report.screenshots.push(output);
  };
  const waitDirectory = async (account, corpusId) => until(async () => (await text()).includes(`${account} ${corpusId} document`), 'authorized directory');
  const focus = () => evaluate("window.dispatchEvent(new Event('focus'))");

  await navigate('/documents');
  assert.equal(await evaluate('Boolean(document.querySelector("main"))'), false);
  assert.equal((await stats()).resources.length, 0);
  assert.doesNotMatch(await text(), /Alice corpus-|Bob corpus-|task\.txt/);
  report.checks.push('unselected two-corpus account exposes no protected workspace DOM or resource requests');
  assert.deepEqual(await evaluate('window.__t10b1.seedRecords()'), { scopes: 4 });
  await choose(corpA); await waitDirectory('Alice', corpA);
  await until(async () => (await text()).includes('alice-corpus-a-task.txt'), 'Alice A scoped task');
  assert.doesNotMatch(await text(), /alice-corpus-b-task|bob-corpus-|unowned-v2-task/);
  await openConfig(); await choose(corpB); await waitDirectory('Alice', corpB);
  await until(async () => (await text()).includes('alice-corpus-b-task.txt'), 'Alice B scoped task');
  assert.doesNotMatch(await text(), /alice-corpus-a-task|bob-corpus-|unowned-v2-task/);
  await choose(corpA); await waitDirectory('Alice', corpA); await openConfig();
  report.checks.push('Alice corpus A/B actual catalog/schema/config and published same-ID task storage remain isolated');

  await click(configButton('初始化配置草稿')); await until(async () => (await stats()).states[corpA].version === '1', 'initialized draft');
  assert.equal((await stats()).states[corpA].activeRevision, null);
  await fill('input[aria-label="上下文预算（Token）"]', '640');
  await until(() => evaluate(`${selector}.disabled`), 'configuration dirty blocks scope switch');
  const beforeBlockedNav = await evaluate('location.href');
  await click("[...document.querySelectorAll('nav[aria-label=\"知识库工作区\"] a')].find(a=>a.textContent.includes('文档搜索'))");
  assert.equal(await evaluate('location.href'), beforeBlockedNav);
  await click(configButton('保存配置草稿')); await until(async () => (await stats()).states[corpA].version === '2', 'draft saved');
  assert.equal((await stats()).states[corpA].activeRevision, null);
  await until(() => evaluate(`!${selector}.disabled`), 'saved draft unlocks scope');
  await click(configButton('激活已保存配置')); await until(async () => (await stats()).states[corpA].activeRevision === '2', 'draft activated');
  await until(() => evaluate(`!${selector}.disabled`), 'activation reconciled');
  assert.equal((await stats()).states[corpA].version, '3');
  await screenshot('workspace-config-desktop');
  report.checks.push('actual config initialize/save/activate, dirty navigation fence and head3-active2');

  await control({ loseNextConfigAck: true }); const beforeLost = (await stats()).configRequests.filter(r => r.method === 'PUT' || r.method === 'POST').length;
  await fill('input[aria-label="上下文预算（Token）"]', '768'); await click(configButton('保存配置草稿'));
  await until(async () => (await text()).includes('操作结果尚未确认'), 'lost config acknowledgement');
  assert.equal(await evaluate(`${selector}.disabled`), true);
  await click(configButton('读取最新状态')); await until(() => evaluate(`!${selector}.disabled`), 'unknown write reconciled');
  assert.equal((await stats()).states[corpA].version, '4');
  assert.equal((await stats()).configRequests.filter(r => r.method === 'PUT' || r.method === 'POST').length, beforeLost + 1);
  report.checks.push('lost config ACK keeps selection fenced, then later-head readback unlocks without resending');

  await uploadFile([sampleFile]); await until(() => evaluate(`${selector}.disabled`), 'selected source blocks scope switch');
  await click("document.querySelector('button[aria-label=\"移除 fixture-upload.txt\"]')");
  await until(() => evaluate(`!${selector}.disabled`), 'source clear unlocks selection');
  assert.equal(await evaluate('document.querySelector("input[type=file]").value'), '');
  assert.equal(await evaluate('document.querySelector("input[type=file]").files.length'), 0);
  await uploadFile([sampleFile]);
  await clickButton('生成分块预览');
  await until(() => evaluate('Boolean(document.querySelector(\'section[aria-label="分块预览"]\'))'), 'real client preview rendered');
  assert.equal(await evaluate(`${selector}.disabled`), true);
  await clickButton('确认预览并发布'); await until(async () => (await stats()).ingestionAccepted === 1, 'synthetic upload accepted');
  await until(() => evaluate(`!${selector}.disabled`), 'accepted pending upload permits switch');
  assert.equal((await stats()).previews, 1);
  report.checks.push('real File input, source-clear fence, preview/confirm client and durable scoped accepted-request record');

  const href = await evaluate("[...document.querySelectorAll('a[aria-label]')].find(a=>a.getAttribute('aria-label')==='在 Alice corpus-a document 中搜索').getAttribute('href')");
  const linked = new URL(href, base); assert.equal(linked.searchParams.get('workspaceId'), tenant); assert.equal(linked.searchParams.get('corpusId'), corpA);
  assert.equal(linked.searchParams.get('documentId'), 'document-' + corpA);
  const navHref = await evaluate("[...document.querySelectorAll('nav[aria-label=\"知识库工作区\"] a')].find(a=>a.textContent.includes('文档搜索')).getAttribute('href')");
  assert.equal(new URL(navHref, base).searchParams.get('corpusId'), corpA);
  linked.searchParams.set('q', 'initial-alice-query'); await navigate(linked.pathname + linked.search);
  await until(() => evaluate("document.querySelector('input[aria-label=\"文档搜索词\"]').value==='initial-alice-query'"), 'initial scoped query');
  assert.equal(await evaluate("document.querySelector('#document-scope').value"), 'document-' + corpA);
  await clickButton('搜索文档'); await until(async () => (await text()).includes('Alice corpus-a search result'), 'active-config synthetic search');
  assert.equal((await stats()).activeSearchOverrideAttempts, 0);
  await choose(corpB); await until(() => evaluate("document.querySelector('input[aria-label=\"文档搜索词\"]').value===''&&document.querySelector('#document-scope').value===''"), 'manual switch clears initial query and document');
  report.checks.push('navigation and document links carry verified scope; active search sends no overrides; manual switch clears initial filters');

  await fill('input[aria-label="文档搜索词"]', 'slow-alice-query'); await control({ delayNextSearch: true }); await clickButton('搜索文档');
  await until(async () => (await stats()).delayedSearchStarted === 1, 'delayed search began');
  await control({ account: 'bob' }); await focus();
  await until(() => evaluate(`Boolean(${selector}&&${selector}.value===''&&!document.querySelector('main'))`), 'account change clears old workspace');
  assert.doesNotMatch(await text(), /slow-alice-query|alice-corpus-|Alice corpus-/);
  await choose(corpA);
  await until(() => evaluate("[...document.querySelectorAll('#document-scope option')].some(e=>e.textContent==='Bob corpus-a document')"), 'Bob scoped search directory');
  await until(async () => (await stats()).delayedSearchCompleted === 1, 'old synthetic backend completed after close');
  assert.ok((await stats()).delayedSearchClosedBeforeReply >= 1);
  assert.doesNotMatch(await text(), /slow-alice-query|Alice corpus-a search result/);
  report.checks.push('Cookie account change plus focus clears/aborts old search and old backend completion cannot populate the new workspace');

  await navigate('/documents?workspaceId=' + tenant + '&corpusId=' + corpA); await waitDirectory('Bob', corpA);
  await until(async () => (await text()).includes('bob-corpus-a-task.txt'), 'Bob A task');
  assert.doesNotMatch(await text(), /alice-corpus-|bob-corpus-b-task|unowned-v2-task|fixture-upload\.txt/);
  await choose(corpB); await waitDirectory('Bob', corpB);
  await until(async () => (await text()).includes('bob-corpus-b-task.txt'), 'Bob B task');
  assert.doesNotMatch(await text(), /alice-corpus-|bob-corpus-a-task|unowned-v2-task/);
  report.checks.push('two users by two corpora keep the same persisted request ID and file labels isolated');

  await control({ account: 'viewer' }); await focus();
  await until(() => evaluate(`Boolean(${selector}&&${selector}.value===''&&!document.querySelector('main'))`), 'viewer account clears Bob workspace');
  await choose(corpA); await waitDirectory('Viewer', corpA);
  assert.equal(await evaluate('Boolean(document.querySelector("input[type=file]"))'), false);
  assert.equal(await evaluate('Boolean(document.querySelector(\'section[aria-label="文档发布请求"]\'))'), false);
  assert.equal(await evaluate(`Boolean(${buttons('生成分块预览')}||${buttons('保存配置草稿')})`), false);
  assert.doesNotMatch(await text(), /alice-corpus-.*task|bob-corpus-.*task|unowned-v2-task/);
  report.checks.push('query-only role reads its catalog without upload/config mutation controls or inherited ingestion cache');

  await control({ account: 'alice' }); await focus(); await until(() => evaluate(`Boolean(${selector}&&${selector}.value==='')`), 'Alice reselected explicitly');
  await choose(corpA); await waitDirectory('Alice', corpA);
  const beforeCsrf = await stats();
  const csrfStatus = await evaluate(`fetch('/rag-api/knowledge-bases/${corpA}/config',{method:'POST',headers:{'content-type':'application/json','x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpA)},'x-rag-expected-principal-id':'alice'},body:'{"expectedVersion":"4"}'}).then(r=>r.status)`);
  assert.equal(csrfStatus, 403); assert.equal((await stats()).modelReads, beforeCsrf.modelReads); assert.equal((await stats()).mutations, beforeCsrf.mutations);
  report.checks.push('real Cookie POST missing CSRF is refused before model observation or configuration persistence');
  const beforeToctou = (await stats()).ingestionAccepted;
  const changed = await evaluate(`(async()=>{const original=await fetch('/rag-api/auth/session').then(r=>r.json());
await fetch('/__fixture/control',{method:'POST',headers:{'content-type':'application/json','x-t10b1-control':${JSON.stringify(fixture.control)}},body:'{"account":"bob"}'});
const r=await fetch('/rag-api/documents/publications',{method:'POST',headers:{'content-type':'text/plain','x-rag-workspace-id':${JSON.stringify(tenant)},'x-rag-corpus-id':${JSON.stringify(corpA)},'x-rag-expected-principal-id':original.principal.id,'x-rag-csrf-token':original.csrfToken},body:'blocked old operation'});const payload=await r.json();
const wrongSession=await fetch('/rag-api/auth/session',{headers:{'x-rag-expected-principal-id':original.principal.id}});const latest=await fetch('/rag-api/auth/session').then(r=>r.json());return{status:r.status,code:payload.error?.code,sessionStatus:wrongSession.status,authenticated:latest.authenticated,principalId:latest.principal?.id};})()`);
  assert.deepEqual(changed, { status: 409, code: 'RAG_PRINCIPAL_CHANGED', sessionStatus: 409, authenticated: true, principalId: 'bob' });
  assert.equal((await stats()).ingestionAccepted, beforeToctou);
  report.checks.push('real session-to-resource account race returns expected-principal409, performs no upload, and preserves the new Cookie');
  await focus(); await until(() => evaluate(`Boolean(${selector}&&${selector}.value==='')`), 'Bob selection refreshed'); await choose(corpA); await waitDirectory('Bob', corpA);
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await waitDirectory('Bob', corpA);
  await pause(100); assert.ok(await evaluate('document.documentElement.scrollWidth<=window.innerWidth'), 'mobile horizontal overflow');
  await screenshot('workspace-isolation-mobile'); report.checks.push('390px actual full-workspace layout has no horizontal overflow');
  report.stats = await stats();
  assert.equal(report.stats.forbiddenModelWrites, 0); assert.equal(report.stats.activeSearchOverrideAttempts, 0);
  assert.ok(report.stats.resources.every(r => r.expectedPrincipalId === r.actorId && r.tenantId === tenant && [corpA, corpB].includes(r.corpusId)));
  assert.deepEqual(report.pageErrors, []); assert.deepEqual(report.blockedExternalOrigins, []); report.status = 'passed';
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
    const stopped = await fetch(new URL('/__fixture/stop', base), { method: 'POST', headers: { origin: base.origin, 'x-t10b1-control': fixture.control }, signal: AbortSignal.timeout(5000) });
    report.fixtureStopped = stopped.ok && (await stopped.json()).closed === true;
  } catch { report.fixtureStopped = false; }
  if (!report.browserClosed || !report.fixtureStopped) {
    report.status = 'failed'; report.failure ??= 'Owned browser or fixture shutdown was not confirmed.'; process.exitCode = 1;
  }
  await writeFile(path.join(directory, 'acceptance.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ status: report.status, checks: report.checks, screenshots: report.screenshots, browserClosed: report.browserClosed, fixtureStopped: report.fixtureStopped }));
}
