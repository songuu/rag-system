import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const pageSource = await readFile(new URL('../app/page.tsx', import.meta.url), 'utf8');
const parsed = ts.createSourceFile('page.tsx', pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let initializer;
function findRefresh(node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'refreshRuntimeStatus') {
    initializer = node.initializer;
  }
  ts.forEachChild(node, findRefresh);
}
findRefresh(parsed);
assert.ok(initializer, 'The runtime refresh callback must exist');
// Execute the real callback rather than binding its boundary to hook dependency formatting.
const compiled = ts.transpileModule(
  'const refreshRuntimeStatus = ' + initializer.getText(parsed) + '; globalThis.refresh = refreshRuntimeStatus;',
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

test('runtime refresh waits for the Milvus probe before marking status loaded', async t => {
  let release;
  const probe = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const loaded = [];
  let probeStarted = false;
  let settled = false;
  const context = {
    useCallback: callback => callback,
    async checkSystemHealth() { return 'unavailable'; },
    async refreshDocumentCounts() {},
    checkMilvusStatus() { probeStarted = true; return probe; },
    setRuntimeStatusLoaded(value) { loaded.push(value); },
  };
  vm.runInNewContext(compiled, context);
  const pending = context.refresh().then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(probeStarted, true);
  assert.equal(settled, false);
  assert.deepEqual(loaded, []);
  release();
  await pending;
  assert.equal(settled, true);
  assert.deepEqual(loaded, [true]);
});

for (const runtimeStatus of ['unavailable', 'enabled', 'disabled', 'publication']) {
  test('runtime refresh probes Milvus according to explicit mode: ' + runtimeStatus, async () => {
    const calls = { health: 0, counts: 0, milvus: 0, loaded: [] };
    const context = {
      useCallback: callback => callback,
      async checkSystemHealth() { calls.health++; return runtimeStatus; },
      async refreshDocumentCounts() { calls.counts++; },
      async checkMilvusStatus() { calls.milvus++; },
      setRuntimeStatusLoaded(value) { calls.loaded.push(value); },
    };
    vm.runInNewContext(compiled, context);
    await context.refresh();
    // Aggregate health can be unavailable while Milvus itself remains healthy.
    assert.equal(calls.health, 1);
    assert.equal(calls.counts, 1);
    assert.equal(calls.milvus, ['disabled', 'publication'].includes(runtimeStatus) ? 0 : 1);
    assert.deepEqual(calls.loaded, [true]);
  });
}
