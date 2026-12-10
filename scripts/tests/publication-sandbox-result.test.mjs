import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readSandboxResult, writeSandboxResult, sandboxResultPath } from './publication-sandbox-result.mjs';

test('only the owned result file is evidence; stdout logs and success-looking JSON are ignored', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rag-publication-result-'));
  try {
    assert.throws(() => readSandboxResult(folder), { code: 'ENOENT' });
    const moduleUrl = new URL('./publication-sandbox-result.mjs', import.meta.url).href;
    const code = `import {writeSandboxResult} from ${JSON.stringify(moduleUrl)};console.log('[EmbeddingFactory] reloaded');console.log('{"published":false}');writeSandboxResult(${JSON.stringify(folder)},{published:true});console.log('cleanup log');`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(result.status, 0); assert.match(result.stdout, /EmbeddingFactory/);
    assert.deepEqual(readSandboxResult(folder), { published: true });
    assert.throws(() => writeSandboxResult(folder, { published: false }), { code: 'EEXIST' });
    assert.deepEqual(readSandboxResult(folder), { published: true });
  } finally {
    // Remove only this test's fixed file, then its now-empty random directory.
    rmSync(sandboxResultPath(folder), { force: true }); rmdirSync(folder);
  }
});
