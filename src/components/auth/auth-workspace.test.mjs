import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

const require = createRequire(import.meta.url);
const compiled = await build({ entryPoints: [fileURLToPath(new URL('./AuthWorkspace.tsx', import.meta.url))], bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false });
const session = actor => ({ enabled: true, authenticated: true, csrfToken: 'a'.repeat(43), principal: { id: `actor-${actor}`, displayName: `User ${actor}` }, knowledgeBases: [{ tenantId: `tenant-${actor}`, corpusId: `corpus-${actor}`, role: 'viewer' }] });

async function mounted(fetchImpl, run) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/auth' });
  const keys = ['window', 'document', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, fetch: fetchImpl, IS_REACT_ACT_ENVIRONMENT: true });
  const componentModule = { exports: {} };
  new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(name => name === 'next/link'
    ? { __esModule: true, default: props => React.createElement('a', { href: props.href }, props.children) }
    : require(name), componentModule, componentModule.exports);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.getElementById('root'));
  const container = document.getElementById('root');
  const flush = () => act(async () => { await new Promise(setImmediate); });
  const until = async predicate => { for (let i = 0; i < 40 && !predicate(); i += 1) await flush(); assert.ok(predicate(), 'UI did not reach the expected state'); };
  try {
    await act(async () => root.render(React.createElement(componentModule.exports.default)));
    await run({ container, dom, flush, until, async click(text) {
      const button = [...container.querySelectorAll('button')].find(item => item.textContent === text);
      assert.ok(button);
      await act(async () => button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    } });
  } finally {
    await act(async () => root.unmount()); dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
}

test('an A-to-B refresh clears the previous account key and knowledge selection before loading B credentials', async () => {
  let actor = 'A';
  let releasePost;
  const oldKey = 'raw-key-created-for-A';
  await mounted(async (url, init) => {
    if (String(url).endsWith('/auth/session')) return Response.json(session(actor));
    if (init?.method === 'POST') return new Promise(resolve => { releasePost = () => resolve(Response.json({ token: oldKey })); });
    return Response.json({ credentials: [] });
  }, async ui => {
    await ui.until(() => ui.container.textContent.includes('User A'));
    await ui.click('创建只读凭据');
    await ui.until(() => Boolean(releasePost));
    actor = 'B';
    await act(async () => releasePost());
    await ui.until(() => ui.container.textContent.includes('User B'));
    await ui.flush();
    assert.equal(ui.container.querySelector('input[aria-label="新 API 凭据"]'), null);
    assert.equal(ui.container.querySelector('select').value, 'tenant-B/corpus-B');
    assert.equal(ui.container.textContent.includes('corpus-A'), false);
  });
});

test('a stale A refresh cannot overwrite the newer B identity after the tab regains focus', async () => {
  let releaseOld;
  let requests = 0;
  await mounted(async url => {
    if (String(url).endsWith('/auth/session')) {
      requests += 1;
      if (requests === 1) return new Promise(resolve => { releaseOld = () => resolve(Response.json(session('A'))); });
      return Response.json(session('B'));
    }
    return Response.json({ credentials: [] });
  }, async ui => {
    await ui.until(() => Boolean(releaseOld));
    await act(async () => ui.dom.window.dispatchEvent(new ui.dom.window.Event('focus')));
    await ui.until(() => ui.container.textContent.includes('User B'));
    await act(async () => releaseOld());
    await ui.flush();
    assert.equal(ui.container.textContent.includes('User A'), false);
    assert.equal(ui.container.querySelector('select').value, 'tenant-B/corpus-B');
  });
});

test('the same account can save a newly issued key once and explicitly hide it', async () => {
  const key = 'raw-key-created-for-A';
  await mounted(async (url, init) => String(url).endsWith('/auth/session') ? Response.json(session('A'))
    : init?.method === 'POST' ? Response.json({ token: key }) : Response.json({ credentials: [] }), async ui => {
    await ui.until(() => ui.container.textContent.includes('User A'));
    await ui.click('创建只读凭据');
    await ui.until(() => ui.container.querySelector('input')?.value === key);
    await ui.flush();
    assert.equal(ui.container.querySelector('input').value, key);
    await ui.click('已保存，隐藏凭据');
    assert.equal(ui.container.querySelector('input'), null);
  });
});
