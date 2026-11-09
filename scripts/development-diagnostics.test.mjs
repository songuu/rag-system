import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { collectDiagnosticRoutes, createDevelopmentDiagnostics } from './development-diagnostics.mjs';
import { developmentDiagnosticNodeOptions } from './start-local-dev.mjs';

test('diagnostics preserve safe errors and failed requests without leaking input', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rag-dev-diag-'));
  try {
    const file = path.join(dir, 'diagnostics.log');
    const token = 'test-auth-token';
    const event = payload => `[rag-dev-request] ${JSON.stringify({ token, ...payload })}\n`;
    const log = createDevelopmentDiagnostics({ file, routes: ['/rag-api/model-warmup'], token });
    log.write('stdout', Buffer.from(event({ type: 'request', method: 'GET', path: '/rag-api/model-warmup', status: 500 })));
    log.write('stderr', Buffer.from(event({ type: 'error', name: 'SyntaxError', reason: 'unexpected-end-json', frames: ['JSON.parse (<anonymous>)', 'node_modules/next/dist/server/load.js:54:12', 'src/app/api/route.ts:12:4'] })));
    log.write('stdout', Buffer.from(event({ type: 'request', method: 'POST', path: '/rag-api/user-secret-token', status: 403 })));
    log.write('stdout', Buffer.from('⨯ Error: api-key=secret\n    at secret (src/foo.ts:1:1)\n[rag-dev-request] {"token":"forged","type":"request","method":"GET","path":"/rag-api/model-warmup","status":500}\n'));
    await log.close();
    const text = await readFile(file, 'utf8');
    assert.match(text, /GET \/rag-api\/model-warmup 500/);
    assert.match(text, /POST \/\[redacted\] 403/);
    assert.match(text, /SyntaxError: Unexpected end of JSON input/);
    assert.match(text, /at JSON\.parse \(<anonymous>\)/);
    assert.match(text, /at node_modules\/next\/dist\/server\/load\.js:54:12/);
    assert.match(text, /at src\/app\/api\/route\.ts:12:4/);
    assert.doesNotMatch(text, /secret|token=|password=|api-key| 200 /);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('diagnostics handle UTF-8 chunk boundaries, final partial lines and bounded files', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rag-dev-diag-'));
  try {
    const file = path.join(dir, 'diagnostics.log');
    const token = 'test-auth-token';
    const event = payload => `[rag-dev-request] ${JSON.stringify({ token, ...payload })}\n`;
    const log = createDevelopmentDiagnostics({ file, routes: ['/rag-api/model-warmup'], token, maxBytes: 512 });
    const bytes = Buffer.from(event({ type: 'error', name: 'SyntaxError', reason: 'unexpected-end-json', frames: ['JSON.parse (<anonymous>)'] }));
    log.write('stderr', bytes.subarray(0, 1)); log.write('stderr', bytes.subarray(1));
    for (let i = 0; i < 20; i++) log.write('stdout', Buffer.from(event({ type: 'request', method: 'GET', path: '/rag-api/model-warmup', status: 500 })));
    log.write('stderr', Buffer.from(event({ type: 'error', name: 'SyntaxError', frames: ['JSON.parse (<anonymous>)'] }).trimEnd()));
    await log.close();
    const text = await readFile(file, 'utf8');
    assert.ok(Buffer.byteLength(text) <= 512);
    assert.match(text, /at JSON\.parse/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('diagnostics write failures warn without rejecting shutdown', async () => {
  const warnings = [];
  const token = 'test-auth-token';
  const log = createDevelopmentDiagnostics({ file: path.join(tmpdir(), 'missing-parent-rag-diag', 'nested', 'x'), token, warn: message => warnings.push(message) });
  log.write('stderr', Buffer.from(`[rag-dev-request] ${JSON.stringify({ token, type: 'error', name: 'SyntaxError' })}\n`));
  await log.close();
  assert.equal(warnings.length, 1);
});

test('diagnostics report overflow once without unbounded buffering', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rag-dev-diag-'));
  try {
    const token = 'test-auth-token'; const warnings = [];
    const log = createDevelopmentDiagnostics({ file: path.join(dir, 'diagnostics.log'), token, warn: value => warnings.push(value) });
    const event = Buffer.from(`[rag-dev-request] ${JSON.stringify({ token, type: 'error', name: 'Error' })}\n`);
    for (let i = 0; i < 300; i++) log.write('stderr', event);
    await log.close();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /部分事件未记录/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('terminal forwarding never exposes a partial authenticated event', async () => {
  const forwarded = [];
  const token = 'test-auth-token';
  const log = createDevelopmentDiagnostics({ file: path.join(tmpdir(), 'unused-rag-diagnostics.log'), token, forward: (_name, text) => forwarded.push(text) });
  log.write('stdout', Buffer.from('[rag-dev-request] ordinary user text\n'));
  log.write('stdout', Buffer.from(`[rag-dev-request] {"token":"${token}","type":`));
  await log.close();
  assert.deepEqual(forwarded, ['[rag-dev-request] ordinary user text\n']);
});

test('Node preload compatibility preserves an existing --require with spaces', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rag preload '));
  try {
    const prior = path.join(dir, 'existing hook.cjs');
    await writeFile(prior, 'globalThis.priorHookLoaded = true;');
    const existing = `--require=${JSON.stringify(prior.replaceAll('\\', '/'))}`;
    const preload = path.resolve('scripts/development-diagnostics-preload.cjs');
    const options = developmentDiagnosticNodeOptions(existing, preload);
    assert.match(options, /--import="file:\/\//);
    assert.equal(developmentDiagnosticNodeOptions(`${existing} --import=file:///existing.mjs`, preload), null);
    const child = spawn(process.execPath, ['-e', `const u=require('next/dist/server/lib/utils'); const v=u.getParsedNodeOptions(); process.exit(globalThis.priorHookLoaded && v.require && v.import ? 0 : 9)`], { env: { ...process.env, NODE_OPTIONS: options }, stdio: 'ignore', windowsHide: true });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Next framework HTML failure is captured before route handling', { timeout: 120_000 }, async () => {
  const tempRoot = path.resolve('.codex-tmp');
  await mkdir(tempRoot, { recursive: true });
  const dir = await mkdtemp(path.join(tempRoot, 'diagnostics-test-'));
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  let child;
  try {
    await mkdir(path.join(dir, 'src/app/api/model-warmup'), { recursive: true });
    await writeFile(path.join(dir, 'src/app/api/model-warmup/route.js'), `export function GET(req) { if (new URL(req.url).searchParams.has('trigger')) { const error = new Error('private-token\\n    at node:leaked_secret:1:1'); console.error(error); const fake = new Error('safe'); fake.stack = 'safe\\n    at node:leaked_secret:2:1'; console.error(fake); } return Response.json({success:true}); }`);
    await mkdir(path.join(dir, 'src/app/api/end-test'), { recursive: true });
    await writeFile(path.join(dir, 'src/app/api/end-test/route.js'), 'export function GET() { setTimeout(() => process.exit(0), 50); return Response.json({success:true}); }');
    const token = 'integration-test-token';
    const file = path.join(dir, 'diagnostics.log');
    const diagnostics = createDevelopmentDiagnostics({ file, token, routes: collectDiagnosticRoutes(dir), root: dir });
    const preload = path.resolve('scripts/development-diagnostics-preload.cjs');
    child = spawn(process.execPath, [path.resolve('node_modules/next/dist/bin/next'), 'dev', dir, '--webpack', '--port', String(port)], { cwd: process.cwd(), env: { ...process.env, RAG_DEV_DIAGNOSTICS_PORT: String(port), RAG_DEV_DIAGNOSTICS_ROOT: dir, RAG_DEV_DIAGNOSTICS_TOKEN: token, NODE_OPTIONS: developmentDiagnosticNodeOptions('', preload) }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const stopped = once(child, 'close');
    let output = '';
    for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => { output += chunk.toString(); diagnostics.write(name, chunk); });
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 60_000;
    while (!output.includes('Ready in')) { if (child.exitCode !== null) throw new Error('Next fixture exited'); if (Date.now() > deadline) throw new Error('Next fixture did not start'); await new Promise(resolve => setTimeout(resolve, 100)); }
    const good = await fetch(`${base}/api/model-warmup`);
    assert.equal(good.status, 200);
    assert.equal((await fetch(`${base}/api/model-warmup?trigger=1`)).status, 200);
    const manifest = path.join(dir, '.next/dev/server/next-font-manifest.json');
    const original = await readFile(manifest);
    let bad;
    try { await writeFile(manifest, ''); bad = await fetch(`${base}/api/model-warmup?token=secret`); }
    finally { await writeFile(manifest, original); }
    assert.equal(bad.status, 500);
    assert.match(bad.headers.get('content-type'), /text\/html/);
    await fetch(`${base}/api/end-test`);
    await stopped; child = undefined;
    await diagnostics.close();
    const result = await readFile(file, 'utf8');
    assert.match(result, /GET \/api\/model-warmup 500/);
    assert.match(result, /SyntaxError: Unexpected end of JSON input/);
    assert.match(result, /at JSON\.parse \(<anonymous>\)/);
    assert.doesNotMatch(result, /secret|integration-test-token|private-token|leaked_secret/);
  } finally {
    if (child && child.exitCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      else child.kill('SIGTERM');
      await once(child, 'close').catch(() => {});
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  }
});
