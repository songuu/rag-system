import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as waitForFileRelease } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) {
        return nextResolve(specifier + '.ts', context);
      }
      throw error;
    }
  },
});

const workflow = await import('./durable-workflow.ts');
const retrievalScope = await import('../../security/retrieval-scope.ts');
const sources = {};
for (const [adapter, name] of [['checkpoint', 'durable-file-checkpoint-store'], ['artifact', 'durable-result-artifact-store'], ['rename', 'atomic-file-rename']]) {
  const file = fileURLToPath(new URL(`./${name}.ts`, import.meta.url));
  const code = (await fs.readFile(file, 'utf8')) + (adapter === 'rename' ? '' : '\nexport { replaceBytesAtomically };');
  sources[adapter] = { file, code: ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText };
}
const require = createRequire(import.meta.url);

function loadStore({ rename = fs.rename, wait = async () => {}, platform = 'win32', adapter = 'checkpoint' } = {}) {
  function load(source) {
    const testModule = { exports: {} };
    const factory = vm.runInThisContext('(function(require, module, exports, process) {' + source.code + '\n})', { filename: source.file });
    factory(specifier => {
      if (specifier === 'node:fs/promises') return { ...fs, rename };
      if (specifier === 'node:timers/promises') return { setTimeout: wait };
      if (specifier === './durable-workflow') return workflow;
      if (specifier === './atomic-file-rename') return load(sources.rename);
      if (specifier === '../../security/retrieval-scope') return retrievalScope;
      return require(specifier);
    }, testModule, testModule.exports, { platform });
    return testModule.exports;
  }
  const testModule = load(sources[adapter]);
  if (adapter === 'artifact') {
    const replace = testModule.replaceBytesAtomically;
    testModule.replaceBytesAtomically = (file, bytes, temporary) => replace(file, bytes, temporary, Date.now(), fs.unlink, () => {});
  }
  return testModule;
}

function checkpoint(threadId) {
  return {
    schemaVersion: 'rag-durable-checkpoint-v3',
    checkpointKey: workflow.buildDurableCheckpointKey('windows-rename', threadId, 'tenant-a'),
    generationId: 'generation-a', workflowId: 'windows-rename', workflowVersion: 'v1',
    identity: {
      threadId, tenantId: 'tenant-a', corpusId: 'corpus-a',
      allowedTrustLevels: ['reviewed', 'trusted'], enforceIsolation: true,
      documentId: 'document-a', documentVersion: 'v1',
    },
    idempotencyKey: 'request-a', jobFingerprint: 'a'.repeat(64),
    integrityTag: 'sha256:' + 'b'.repeat(64), job: {}, state: { done: false },
    status: 'pending', nextStepIndex: 0, completedStepIds: [], revision: 0,
    createdAt: '2026-11-09T00:00:00.000Z', updatedAt: '2026-11-09T00:00:00.000Z',
  };
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'rag-checkpoint-rename-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const metadata = path.join(directory, '.checkpoint-metadata-v1');
  await fs.mkdir(metadata);
  return { directory, ledger: path.join(metadata, 'ledger.json'), temporary: path.join(metadata, 'tmp') };
}

const initialSave = { expectedRevision: null, expectedGenerationId: null };

for (const adapter of ['checkpoint', 'artifact']) {
for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`${adapter} retries transient Windows ${code} without removing the visible ledger`, async t => {
    const { ledger, temporary } = await fixture(t);
    await fs.writeFile(ledger, '{"generation":0}');
    const waits = [];
    let failureCount = 0;
    let pendingTemporary;
    const { replaceBytesAtomically } = loadStore({
      adapter,
      async rename(source, target) {
        if (target === ledger && failureCount < 2) {
          pendingTemporary ??= source;
          assert.equal(source, pendingTemporary);
          assert.equal(JSON.parse(await fs.readFile(ledger, 'utf8')).generation, 0);
          failureCount += 1;
          throw Object.assign(new Error('simulated Windows sharing violation'), { code });
        }
        return fs.rename(source, target);
      },
      wait: async delay => { waits.push(delay); },
    });
    await replaceBytesAtomically(ledger, Buffer.from('{"generation":1}'), temporary);
    assert.equal(failureCount, 2);
    assert.deepEqual(waits, [20, 40]);
    assert.equal(JSON.parse(await fs.readFile(ledger, 'utf8')).generation, 1);
    assert.deepEqual(await fs.readdir(temporary), []);
  });
}

test(`${adapter}: persistent Windows access failure is bounded, preserves the ledger, and remains recoverable`, async t => {
  const { ledger, temporary } = await fixture(t);
  await fs.writeFile(ledger, '{"generation":0}');
  const waits = [];
  const failure = Object.assign(new Error('persistent Windows access failure'), { code: 'EPERM' });
  let attempts = 0;
  const { replaceBytesAtomically } = loadStore({
    adapter,
    async rename(source, target) {
      if (target === ledger) { attempts += 1; throw failure; }
      return fs.rename(source, target);
    },
    wait: async delay => { waits.push(delay); },
  });
  const next = Buffer.from('{"generation":1}');
  await assert.rejects(replaceBytesAtomically(ledger, next, temporary), error => error === failure);
  assert.equal(attempts, 8);
  assert.deepEqual(waits, [20, 40, 80, 160, 320, 640, 1280]);
  assert.equal(JSON.parse(await fs.readFile(ledger, 'utf8')).generation, 0);
  assert.deepEqual(await fs.readdir(temporary), []);
  await loadStore({ adapter }).replaceBytesAtomically(ledger, next, temporary);
  assert.equal(JSON.parse(await fs.readFile(ledger, 'utf8')).generation, 1);
});

for (const [platform, code] of [['linux', 'EPERM'], ['darwin', 'EACCES'], ['win32', 'ENOENT'], ['win32', 'ENOSPC']]) {
  test(`${adapter} does not retry ${platform} ${code}`, async t => {
    const { ledger, temporary } = await fixture(t);
    const failure = Object.assign(new Error('nonretryable rename failure'), { code });
    let attempts = 0;
    const { replaceBytesAtomically } = loadStore({
      adapter,
      platform,
      async rename(source, target) {
        if (target === ledger) { attempts += 1; throw failure; }
        return fs.rename(source, target);
      },
      wait: async () => { assert.fail('unexpected retry'); },
    });
    await assert.rejects(replaceBytesAtomically(ledger, Buffer.from('{}'), temporary), error => error === failure);
    assert.equal(attempts, 1);
  });
}
}

test('checkpoint recovers from a real Windows handle held beyond the original retry budget', {
  skip: process.platform !== 'win32', timeout: 20_000,
}, async t => {
  let child;
  let releaseTimer;
  t.after(async () => {
    clearTimeout(releaseTimer);
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close', { signal: AbortSignal.timeout(2_000) });
      try {
        child.kill();
        await closed;
      } finally {
        child.unref();
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
    }
  });
  const { directory, ledger } = await fixture(t);
  const value = checkpoint('native-lock');
  let nativeFailure;
  const { FileDurableCheckpointStore: Store } = loadStore({
    wait: waitForFileRelease,
    async rename(source, target) {
      try {
        return await fs.rename(source, target);
      } catch (error) {
        if (child && target === ledger && !nativeFailure) {
          nativeFailure = error;
          releaseTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.stdin.end('\n');
          }, 1_600);
        }
        throw error;
      }
    },
  });
  await new Store(directory).save(value, initialSave);
  const script = '$stream = [IO.File]::Open($env:RAG_CHECKPOINT_LOCK_TARGET, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite); try { [Console]::WriteLine("LOCK_READY"); [Console]::ReadLine() | Out-Null } finally { $stream.Dispose() }';
  child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, env: { ...process.env, RAG_CHECKPOINT_LOCK_TARGET: ledger },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  await once(child, 'spawn');
  const lines = createInterface({ input: child.stdout });
  const ready = await lines[Symbol.asyncIterator]().next();
  assert.equal(ready.value, 'LOCK_READY', stderr);
  assert.equal((await fs.stat(ledger)).mode & 0o200, 0o200);
  const completed = checkpoint('native-lock-next');
  await new Store(directory).save(completed, initialSave);
  assert.equal(nativeFailure?.code, 'EPERM');
  assert.deepEqual(await new Store(directory).load(completed.checkpointKey), completed);
  assert.deepEqual(await new Store(directory).load(value.checkpointKey), value);
  assert.equal(JSON.parse(await fs.readFile(ledger, 'utf8')).reservationCount, 2);
});

test('failed reservation recovery preserves both the original failure and cleanup context', async t => {
  const { directory } = await fixture(t);
  const { FileDurableCheckpointStore: Store } = loadStore();
  const store = new Store(directory);
  const original = Object.assign(new Error('original reservation rename failure'), { code: 'EPERM' });
  const cleanup = new Error('pending reservation could not be reconciled');
  store.reserveThreadCapacity = async () => { throw original; };
  store.cleanupUnpublishedPendingGeneration = async () => { throw cleanup; };
  await assert.rejects(store.save(checkpoint('reservation-failure-context'), initialSave), error =>
    error.code === 'DURABLE_CHECKPOINT_INTEGRITY'
    && error.cause instanceof AggregateError
    && error.cause.errors[0] === original && error.cause.errors[1] === cleanup);
});

test('a successfully cleaned failed reservation preserves its original error unchanged', async t => {
  const { directory } = await fixture(t);
  const { FileDurableCheckpointStore: Store } = loadStore();
  const store = new Store(directory);
  const original = Object.assign(new Error('reservation denied'), { code: 'EPERM' });
  store.reserveThreadCapacity = async () => { throw original; };
  store.cleanupUnpublishedPendingGeneration = async () => {};
  await assert.rejects(store.save(checkpoint('reservation-original-error'), initialSave), error => error === original);
});
