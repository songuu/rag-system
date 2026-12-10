import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('native child loads real publisher dependencies before safely rejecting a non-opt-in invocation', () => {
  const env = { ...process.env };
  delete env.RAG_PUBLICATION_PREFLIGHT_ALLOW_LOCAL_DRILL;
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./publication-sandbox-preflight-child.mjs', import.meta.url))], {
    env, encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  // Node can append a typeless-package warning after the safe JSON diagnostic.
  assert.deepEqual(JSON.parse(result.stderr.split(/\r?\n/).find(line => line.startsWith('{"stage":'))), { stage: 'fresh-config' });
});
