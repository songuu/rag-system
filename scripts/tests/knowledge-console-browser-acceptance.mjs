import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

// Reuse the installed browser and its native DevTools protocol. No downloaded
// software, user browser profile, external origin or real model is involved.
const runName = process.argv[2] ?? 't10a-browser'; assert.match(runName, /^t10a-browser(?:-[a-z0-9]+)?$/);
const directory = path.resolve('.codex-tmp', runName);
const fixture = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
const base = new URL(fixture.url); assert.equal(base.hostname, '127.0.0.1');
const profile = path.join(directory, 'chrome-profile'); await mkdir(profile, { recursive: true });
const browser = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
const report = { profile: 't10a-chrome-browser-acceptance/v1', status: 'running', fixtureOnly: true, checks: [],
  screenshots: [], pageErrors: [], blockedExternalOrigins: [], productionActivated: false, externalModelCalled: false };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(operation, label, timeout = 15_000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) { const value = await operation(); if (value) return value; await pause(40); }
  throw Error('Browser acceptance timed out: ' + label);
}
let socket, command, evaluate;
try {
  browser.once('error', error => { report.launchError = error.code ?? error.name; });
  const port = await until(async () => { try { return Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); } catch { return 0; } }, 'Chrome debug endpoint');
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const target = targets.find(value => value.type === 'page'); assert.ok(target);
  assert.equal(new URL(target.webSocketDebuggerUrl).hostname, '127.0.0.1');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let nextId = 0; const pending = new Map();
  command = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId, timer = setTimeout(() => { pending.delete(id); reject(Error('Chrome command timed out: ' + method)); }, 15_000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.id) { const item = pending.get(message.id); if (!item) return; pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(Error('Chrome protocol rejected: ' + message.error.message)); else item.resolve(message.result); }
    else if (message.method === 'Runtime.exceptionThrown') report.pageErrors.push(message.params.exceptionDetails.text);
    else if (message.method === 'Fetch.requestPaused') {
      const request = message.params, origin = new URL(request.request.url).origin;
      const allowed = origin === base.origin;
      if (!allowed) report.blockedExternalOrigins.push(origin);
      void command(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', { requestId: request.requestId,
        ...(!allowed ? { errorReason: 'BlockedByClient' } : {}) }).catch(() => {});
    }
  });
  evaluate = async expression => {
    const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error('Browser page expression failed: ' + result.exceptionDetails.text);
    return result.result.value;
  };
  await command('Page.enable'); await command('Runtime.enable');
  await command('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await command('Emulation.setDeviceMetricsOverride', { width: 1365, height: 1100, deviceScaleFactor: 1, mobile: false });
  const configPanel = 'section[aria-label="知识库配置"]';
  const buttonExpression = label => `[...document.querySelectorAll(${JSON.stringify(configPanel + ' button')})].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
  const click = async expression => {
    const point = await evaluate(`(()=>{const e=${expression};if(!e||e.disabled)throw Error('Expected enabled control');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  const clickButton = label => click(buttonExpression(label));
  const text = () => evaluate('document.body.innerText');
  const stats = () => evaluate("fetch('/__fixture/stats').then(r=>r.json())");
  const navigate = async suffix => { const targetUrl = new URL(suffix, base).href; await command('Page.navigate', { url: targetUrl });
    await until(() => evaluate(`location.href===${JSON.stringify(targetUrl)}&&document.readyState==='complete'&&Boolean(document.querySelector(${JSON.stringify(configPanel + ' summary')}))`), 'React settings mounted');
  };
  const open = async () => { await click(`document.querySelector(${JSON.stringify(configPanel + ' summary')})`);
    await until(async () => (await text()).includes('仅知识库管理员') || await evaluate(`Boolean(${buttonExpression('初始化配置草稿')}||${buttonExpression('保存配置草稿')})&&!document.querySelector(${JSON.stringify(configPanel + ' [aria-busy="true"]')})`), 'configuration loaded');
  };
  const fill = async (label, value) => {
    await until(() => evaluate(`Boolean(document.querySelector('input[aria-label='+${JSON.stringify(JSON.stringify(label))}+']')&&!document.querySelector('input[aria-label='+${JSON.stringify(JSON.stringify(label))}+']').disabled)`), 'editable field');
    await evaluate(`(()=>{const e=document.querySelector('input[aria-label='+${JSON.stringify(JSON.stringify(label))}+']');if(!e||e.disabled)throw Error('Expected editable input');e.focus();return document.activeElement===e;})()`);
    await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await command('Input.insertText', { text: value });
    await until(() => evaluate(`Boolean(${buttonExpression('保存配置草稿')}&&!${buttonExpression('保存配置草稿')}.disabled)`), 'edited draft');
  };
  const screenshot = async name => {
    const layout = await command('Page.getLayoutMetrics'), size = layout.cssContentSize;
    const capture = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: size.width, height: Math.min(size.height, 4000), scale: 1 } });
    const file = path.join(directory, name + '.png'); await writeFile(file, Buffer.from(capture.data, 'base64'), { flag: 'wx' }); report.screenshots.push(file);
  };
  await navigate('/?role=admin&reset=1&prepared=1'); await open();
  await clickButton('初始化配置草稿'); await until(async () => (await stats()).version === '1', 'observed initialization draft');
  assert.equal((await stats()).activeRevision, null);
  await until(() => evaluate(`Boolean(${buttonExpression('保存配置草稿')})`), 'draft editor');
  await fill('上下文预算（Token）', '512'); await clickButton('保存配置草稿');
  await until(async () => (await stats()).version === '2', 'draft saved without activation'); assert.equal((await stats()).activeRevision, null);
  await until(() => evaluate(`Boolean(${buttonExpression('激活已保存配置')}&&!${buttonExpression('激活已保存配置')}.disabled)`), 'activation allowed');
  await clickButton('激活已保存配置'); await until(async () => (await stats()).activeRevision === '2', 'saved draft activated');
  await until(async () => (await text()).includes('上传预览已失效'), 'preview invalidated');
  await until(() => evaluate(`(()=>{const values=[...document.querySelectorAll(${JSON.stringify(configPanel + ' dl dd')})].map(e=>e.textContent);return values[0]==='2'&&values[2]==='3'&&!document.querySelector(${JSON.stringify(configPanel + ' [aria-busy="true"]')});})()`), 'active identity shown');
  assert.equal((await stats()).version, '3'); assert.equal((await stats()).forbiddenModelWrites, 0);
  report.checks.push('real Chrome: explicit initialize/save/activate, head3-active2, upload preview invalidation');
  await screenshot('initialized-active-desktop');
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await pause(100); assert.ok(await evaluate('document.documentElement.scrollWidth<=window.innerWidth'), 'mobile horizontal overflow');
  await screenshot('initialized-active-mobile'); report.checks.push('390px responsive layout without horizontal overflow');
  await command('Emulation.setDeviceMetricsOverride', { width: 1365, height: 1100, deviceScaleFactor: 1, mobile: false });
  await navigate('/?role=admin&reset=1&prepared=1&delay=1'); await open();
  await click('document.querySelector(\'section[aria-label="知识库元数据设置"] summary\')');
  await until(() => evaluate('Boolean(document.querySelector(\'section[aria-label="知识库元数据设置"] button\'))'), 'peer settings loaded');
  await clickButton('初始化配置草稿');
  await until(() => evaluate('document.querySelector("#upload").disabled'), 'shared write fence');
  await click('document.querySelector("#schema-refresh")');
  await until(async () => (await stats()).version === '1', 'initialization committed during null schema');
  await until(() => evaluate('!document.querySelector("#upload").disabled'), 'null schema completion released upload fence');
  await until(() => evaluate('Boolean(document.querySelector(\'section[aria-label="知识库元数据设置"] button\')&&!document.querySelector(\'section[aria-label="知识库元数据设置"] button\').disabled)'), 'peer fence released');
  report.checks.push('schema-null loading during a real in-flight write preserves completion and releases both panels');
  const beforeMissing = await stats();
  await navigate('/?role=admin&reset=1&prepared=0'); await open(); await clickButton('初始化配置草稿');
  await until(async () => (await text()).includes('请模型管理员'), 'unprepared identity blocker');
  assert.equal((await stats()).version, '0'); assert.equal((await stats()).mutations, beforeMissing.mutations);
  report.checks.push('unprepared alias blocks initialization without model copy/inference');
  const beforeViewer = await stats(); await navigate('/?role=viewer'); await open();
  await until(async () => (await text()).includes('仅知识库管理员'), 'viewer permission');
  assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(configPanel + ' form')}).length`), 0);
  assert.equal((await stats()).mutations, beforeViewer.mutations); report.checks.push('query-only role receives no mutation form');
  await navigate('/?role=admin&reset=1&prepared=1&lost=1'); await open();
  const beforeUnknown = await stats(); await clickButton('初始化配置草稿');
  await until(async () => (await text()).includes('操作结果尚未确认'), 'unknown committed write');
  assert.equal(await evaluate('document.querySelector("#upload").disabled'), true);
  await clickButton('读取最新状态'); await until(() => evaluate('!document.querySelector("#upload").disabled'), 'unknown readback fence released');
  assert.equal((await stats()).requests.filter(r => r.method === 'POST' && r.operation === 'initialize').length,
    beforeUnknown.requests.filter(r => r.method === 'POST' && r.operation === 'initialize').length + 1);
  report.checks.push('lost initialization acknowledgement reconciles later head without retry');
  await navigate('/?role=admin&reset=1&prepared=1&uncommitted=1'); await open();
  const beforePending = await stats(); await clickButton('初始化配置草稿');
  await until(async () => (await text()).includes('操作结果尚未确认'), 'unknown uncommitted write');
  await clickButton('读取最新状态'); await until(async () => (await text()).includes('当前版本尚未前进'), 'same-head remains unknown');
  assert.equal((await stats()).version, '0'); assert.equal(await evaluate('document.querySelector("#upload").disabled'), true);
  assert.equal((await stats()).requests.filter(r => r.method === 'POST' && r.operation === 'initialize').length,
    beforePending.requests.filter(r => r.method === 'POST' && r.operation === 'initialize').length + 1);
  report.checks.push('same-head unknown write stays fenced and is never resent automatically');
  const csrfStatus = await evaluate(`fetch('/rag-api/knowledge-bases/t10a-browser-corpus/config',{method:'POST',headers:{'content-type':'application/json'},body:'{"expectedVersion":"0"}'}).then(r=>r.status)`);
  assert.equal(csrfStatus, 403); assert.equal((await stats()).forbiddenModelWrites, 0);
  report.checks.push('real cookie POST without CSRF rejected before model observation');
  assert.deepEqual(report.pageErrors, []); assert.deepEqual(report.blockedExternalOrigins, []);
  report.stats = await stats(); report.status = 'passed';
} catch (error) {
  report.status = 'failed'; report.failure = error.message;
  if (evaluate) { try { report.visibleText = await evaluate('document.body.innerText'); } catch {} }
  throw error;
} finally {
  if (command) { try { await command('Browser.close'); } catch {} }
  socket?.close();
  if (browser.exitCode === null) {
    await Promise.race([new Promise(resolve => browser.once('exit', resolve)), pause(3000)]);
    if (browser.exitCode === null) browser.kill();
  }
  report.browserClosed = browser.exitCode !== null || browser.killed;
  await writeFile(path.join(directory, 'acceptance.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ status: report.status, checks: report.checks, screenshots: report.screenshots, browserClosed: report.browserClosed }));
}
