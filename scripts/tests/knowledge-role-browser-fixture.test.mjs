import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import {
  fixtureDirectory, parseFixtureControl, parseFixtureProbe, publicFixtureFailure,
  syntheticTaskStatus, publishPrivateControlState, protectPrivateControlFile,
  cleanupPrivateControlFiles, fixtureCleanupSummary, startKnowledgeRoleBrowserFixture,
  isFixtureStopMessage, listenOnSafeLoopbackPort,
  validatePublicationDelegate,
  validateRetrievalRecordsDelegate,
} from './knowledge-role-browser-fixture.mjs';

const execFileAsync = promisify(execFile);
test('independent retrieval-record delegate has only bounded handle/control/stats/drain/close functions',()=>{
 const delegate={handle:async()=>Response.json({success:true}),control:async()=>({updated:true}),stats:async()=>({nativeRecordStore:true}),drain:async()=>{},close:async()=>{}};
 assert.equal(validateRetrievalRecordsDelegate(delegate),delegate);
 for(const input of [null,[],{}, {...delegate,sql:async()=>{}},{...delegate,close:null},Object.create(delegate)])assert.throws(()=>validateRetrievalRecordsDelegate(input));
 const accessor={...delegate};Object.defineProperty(accessor,'handle',{enumerable:true,get(){assert.fail('delegate accessor must not run');}});assert.throws(()=>validateRetrievalRecordsDelegate(accessor));
});
test('optional publication delegate is a bounded callable port without accessor or extra authority', () => {
  const delegate={handle:async()=>Response.json({success:true}),control:async()=>({updated:true}),stats:async()=>({nativeIngestion:true})};
  assert.equal(validatePublicationDelegate(delegate),delegate);
  for(const value of [null,[],{}, {...delegate,databaseUrl:'postgresql://unavailable.invalid/x'}, {...delegate,handle:1},
    Object.create({handle:delegate.handle,control:delegate.control,stats:delegate.stats})])assert.throws(()=>validatePublicationDelegate(value));
  const getter={...delegate};Object.defineProperty(getter,'handle',{get(){assert.fail('delegate getter must not run');},enumerable:true});
  assert.throws(()=>validatePublicationDelegate(getter));
});
function listeningServer(outcomes = []) {
  const server = new EventEmitter();
  server.attempts = [];
  server.listen = options => {
    server.attempts.push({ options, errorListeners: server.listenerCount('error'), listeningListeners: server.listenerCount('listening') });
    const outcome = outcomes.shift();
    if (outcome?.synchronous) throw outcome.error;
    queueMicrotask(() => { if (outcome) server.emit('error', outcome); else server.emit('listening'); });
    return server;
  };
  return server;
}

test('safe loopback listener binds high ports directly and ignores ambient host and port', async () => {
  const before = { PORT: process.env.PORT, HOSTNAME: process.env.HOSTNAME };
  process.env.PORT = '6666'; process.env.HOSTNAME = '0.0.0.0';
  try {
    for (let sample = 0; sample < 8; sample++) {
      const server = listeningServer(), port = await listenOnSafeLoopbackPort(server);
      assert.ok(Number.isInteger(port) && port >= 49152 && port <= 65535);
      assert.deepEqual(server.attempts.map(value => value.options), [{ port, host: '127.0.0.1', exclusive: true }]);
      assert.equal(server.listenerCount('error'), 0); assert.equal(server.listenerCount('listening'), 0);
    }
    for (const port of [49152, 65535]) assert.equal(await listenOnSafeLoopbackPort(listeningServer(), { selectPort: () => port }), port);
    for (const port of [0, 6666, 49151, 65536, 49152.5, NaN, '55000']) {
      const server = listeningServer();
      await assert.rejects(listenOnSafeLoopbackPort(server, { selectPort: () => port }), { code: 'T10C2_FIXTURE_PORT_INVALID' });
      assert.equal(server.attempts.length, 0);
      assert.equal(server.listenerCount('error'), 0); assert.equal(server.listenerCount('listening'), 0);
    }
  } finally {
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test('safe loopback listener retries only occupied binds and preserves other listeners', async () => {
  const occupied = () => Object.assign(Error('port occupied'), { code: 'EADDRINUSE' });
  const server = listeningServer([occupied(), occupied()]), errors = [], listening = [];
  const otherError = error => errors.push(error.code), otherListening = () => listening.push(true);
  server.on('error', otherError); server.on('listening', otherListening);
  let selected = 54999;
  assert.equal(await listenOnSafeLoopbackPort(server, { selectPort: () => ++selected }), 55002);
  assert.deepEqual(server.attempts.map(value => value.options.port), [55000, 55001, 55002]);
  assert.ok(server.attempts.every(value => value.errorListeners === 2 && value.listeningListeners === 2));
  assert.deepEqual(server.listeners('error'), [otherError]); assert.deepEqual(server.listeners('listening'), [otherListening]);
  assert.deepEqual(errors, ['EADDRINUSE', 'EADDRINUSE']); assert.equal(listening.length, 1);
});

test('safe loopback listener stops after eight collisions and removes every attempt listener', async () => {
  const server = listeningServer(Array.from({ length: 8 }, () => Object.assign(Error('occupied'), { code: 'EADDRINUSE' })));
  let selections = 0;
  await assert.rejects(listenOnSafeLoopbackPort(server, { selectPort: () => 55000 + selections++ }), error => {
    assert.equal(error.code, 'T10C2_FIXTURE_PORTS_EXHAUSTED'); assert.equal(error.cause.code, 'EADDRINUSE');
    assert.match(error.message, /127\.0\.0\.1/); assert.match(error.message, /8/); return true;
  });
  assert.equal(selections, 8); assert.equal(server.attempts.length, 8);
  assert.ok(server.attempts.every(value => value.errorListeners === 1 && value.listeningListeners === 1));
  assert.equal(server.listenerCount('error'), 0); assert.equal(server.listenerCount('listening'), 0);
});

test('safe loopback listener fails other errors immediately including synchronous listen throws', async () => {
  for (const synchronous of [false, true]) {
    const failure = Object.assign(Error('PRIVATE_LISTEN_FAILURE'), { code: 'EACCES' });
    const server = listeningServer([synchronous ? { synchronous: true, error: failure } : failure]);
    let selections = 0;
    await assert.rejects(listenOnSafeLoopbackPort(server, { selectPort: () => { selections++; return 55000; } }), error => {
      assert.equal(error.code, 'T10C2_FIXTURE_LISTEN_FAILED'); assert.equal(error.cause, failure);
      assert.match(error.message, /127\.0\.0\.1:55000/); assert.ok(!error.message.includes('PRIVATE')); return true;
    });
    assert.equal(selections, 1); assert.equal(server.attempts.length, 1);
    assert.equal(server.listenerCount('error'), 0); assert.equal(server.listenerCount('listening'), 0);
  }
});

async function removeTestDirectory(directory) {
  await cleanupPrivateControlFiles({ directory });
  for (const name of ['fixture-owner.json', 'report.json']) {
    try { await unlink(path.join(directory, name)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { await rmdir(directory); return; } catch (error) {
      if (error.code !== 'EBUSY' && error.code !== 'EPERM' || attempt === 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)));
    }
  }
}
async function ownedDirectory(t) {
  const runName = 't10c2-browser-state' + randomBytes(8).toString('hex');
  const directory = fixtureDirectory(process.cwd(), runName);
  await mkdir(path.dirname(directory), { recursive: true });
  await mkdir(directory);
  await writeFile(path.join(directory, 'fixture-owner.json'), JSON.stringify({ pid: process.pid, runName }), { flag: 'wx' });
  t.after(() => removeTestDirectory(directory));
  return { directory, runName };
}

test('fixture directory accepts only a dedicated T10c2 run under the workspace', () => {
  const root = path.resolve('.');
  assert.equal(fixtureDirectory(root, 't10c2-browser-v1'), path.join(root, '.codex-tmp', 't10c2-browser-v1'));
  for (const value of ['../other', 't10c2-browser/other', 't10c2-browser-../x', 't10c1-browser', '', 't10c2-browser', 't10c2-browser-Upper']) {
    assert.throws(() => fixtureDirectory(root, value));
  }
});

test('control accepts explicit known account, scope and fault enums only', () => {
  const input = { account: 'member', access: { account: 'alice', action: 'grant', corpusId: 'corpus-a', role: 'viewer' }, nextCancel: 'lost' };
  assert.deepEqual(parseFixtureControl(input), input);
  for (const value of [null, [], { account: 'foreign' }, { arbitrary: true }, { delayNextSearch: 'true' },
    { access: { account: 'alice', action: 'grant', corpusId: 'foreign', role: 'admin' } },
    { access: { account: 'alice', action: 'grant', corpusId: 'corpus-a', role: 'owner' } },
    { access: { account: 'alice', action: 'disable', corpusId: 'corpus-a' } },
    { access: { account: 'alice', action: 'grant', corpusId: 'corpus-a', role: 'viewer', systemAdministrator: true } },
    { nextCancel: 'published' }, { searchMode: ['normal'] }, { completeJob: { requestId: 'not-a-uuid', corpusId: 'corpus-a', state: 'cancelled' } },
    { completeJob: { requestId: '00000000-0000-4000-8000-000000000001', corpusId: 'corpus-a', state: 'arbitrary' } },
    { publishLifecycle: 'foreign' }]) assert.throws(() => parseFixtureControl(value));
});

test('control parsing takes a new copy and does not keep mutable caller state', () => {
  const input = { access: { account: 'bob', action: 'revoke', corpusId: 'corpus-b' } };
  const result = parseFixtureControl(input);
  input.access.corpusId = 'foreign';
  assert.equal(result.access.corpusId, 'corpus-b');
});

test('read-only fixture probe permits only one explicit existing capability', () => {
  assert.equal(parseFixtureProbe(new URL('http://127.0.0.1/__fixture/probe?capability=query')), 'query');
  for (const query of ['', '?capability=owner', '?capability=manage-knowledge', '?capability=query&capability=ingest', '?capability=query&scope=foreign']) {
    assert.throws(() => parseFixtureProbe(new URL('http://127.0.0.1/__fixture/probe' + query)));
  }
});

test('synthetic task state is explicit about no verified backend or publication', () => {
  assert.deepEqual(syntheticTaskStatus({ state: 'queued' }), { ingestionState: 'queued', queueState: 'queued', attemptState: 'queued', currentlyActive: false, backendVerified: false });
  assert.equal(syntheticTaskStatus({ state: 'running' }).attemptState, 'staging');
  assert.equal(syntheticTaskStatus({ state: 'cancelled' }).error.code, 'INGESTION_CANCELLED');
  assert.equal(syntheticTaskStatus({ state: 'prepared' }).backendVerified, false);
  assert.equal(syntheticTaskStatus({ state: 'published' }).currentlyActive, true);
  assert.throws(() => syntheticTaskStatus({ state: 'unverified-arbitrary-state' }));
});

test('public protocol failures never include raw message, body or connection text', () => {
  const failure = publicFixtureFailure(Object.assign(Error('postgresql://private:password@host/db PRIVATE_BODY'), { code: 'PRIVATE_DSN' }));
  assert.equal(failure.status, 500);
  assert.equal(failure.body.error.code, 'FIXTURE_PROTOCOL_ERROR');
  assert.ok(!JSON.stringify(failure).includes('password'));
  assert.ok(!JSON.stringify(failure).includes('PRIVATE_BODY'));
});

test('IPC stop accepts only one plain data-only message and ignores malformed input', () => {
  assert.equal(isFixtureStopMessage({ type: 't10c2-stop' }), true);
  assert.equal(isFixtureStopMessage(Object.assign(Object.create(null), { type: 't10c2-stop' })), true);
  for (const value of [null, [], 't10c2-stop', { type: 'stop' }, { type: 't10c2-stop', command: 'other' },
    Object.create({ type: 't10c2-stop' }), new Date()]) assert.equal(isFixtureStopMessage(value), false);
  let getterRead = false;
  const accessor = Object.defineProperty({}, 'type', { enumerable: true, get() { getterRead = true; return 't10c2-stop'; } });
  assert.equal(isFixtureStopMessage(accessor), false);
  assert.equal(getterRead, false);
});

test('private state is empty until permissions are protected and only complete JSON is published', async t => {
  const { directory } = await ownedDirectory(t), control = randomBytes(24).toString('hex');
  let protectedEmptyFile = false;
  await publishPrivateControlState({ directory, state: { control, url: 'http://127.0.0.1:3210' }, protect: async pending => {
    assert.equal((await readFile(pending)).length, 0);
    await assert.rejects(lstat(path.join(directory, 'state.json')), { code: 'ENOENT' });
    await protectPrivateControlFile(pending); protectedEmptyFile = true;
  } });
  assert.equal(protectedEmptyFile, true);
  const actual = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
  assert.ok(actual.control === control && actual.url === 'http://127.0.0.1:3210', 'Published private JSON differs.');
  await assert.rejects(lstat(path.join(directory, 'state.pending.json')), { code: 'ENOENT' });
});

test('real published state has owner-only Windows ACL or mode0600', async t => {
  const { directory } = await ownedDirectory(t);
  await publishPrivateControlState({ directory, state: { control: randomBytes(24).toString('hex') } });
  const file = path.join(directory, 'state.json');
  if (process.platform === 'win32') {
    const windows = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    const owner = (await execFileAsync(path.join(windows, 'whoami.exe'), [], { encoding: 'utf8', windowsHide: true })).stdout.trim();
    const acl = (await execFileAsync(path.join(windows, 'icacls.exe'), [file], { encoding: 'utf8', windowsHide: true })).stdout;
    assert.ok(acl.toLowerCase().includes(owner.toLowerCase() + ':(f)'), 'Current owner needs full access.');
    assert.ok(!acl.includes('(I)'), 'Private control file must not inherit broad access.');
    assert.equal(acl.split(/\r?\n/).filter(line => /:\([A-Z,]+\)/.test(line)).length, 1, 'Private control file has unexpected access entries.');
  } else assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('permission failure publishes no nonce and removes the empty pending file', async t => {
  const { directory } = await ownedDirectory(t);
  await assert.rejects(publishPrivateControlState({ directory, state: { control: randomBytes(24).toString('hex') },
    protect: async pending => { assert.equal((await readFile(pending)).length, 0); throw Error('permission setup failed'); } }));
  await assert.rejects(lstat(path.join(directory, 'state.pending.json')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(directory, 'state.json')), { code: 'ENOENT' });
});

test('an existing private state cannot be overwritten by a repeated publication', async t => {
  const { directory } = await ownedDirectory(t), control = randomBytes(24).toString('hex');
  await publishPrivateControlState({ directory, state: { control } });
  await assert.rejects(publishPrivateControlState({ directory, state: { control: randomBytes(24).toString('hex') } }), { code: 'EEXIST' });
  assert.ok(JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8')).control === control, 'Existing private state changed.');
});

test('control cleanup verifies run ownership before touching a file', async t => {
  const { directory } = await ownedDirectory(t), owner = path.join(directory, 'fixture-owner.json');
  await writeFile(path.join(directory, 'state.pending.json'), '');
  const original = await readFile(owner);
  await writeFile(owner, JSON.stringify({ pid: process.pid + 1, runName: path.basename(directory) }));
  try {
    await assert.rejects(cleanupPrivateControlFiles({ directory }));
    assert.equal((await stat(path.join(directory, 'state.pending.json'))).isFile(), true);
  } finally { await writeFile(owner, original); }
});

test('failed control deletion leaves evidence and cannot produce closed true', async t => {
  const { directory } = await ownedDirectory(t);
  await publishPrivateControlState({ directory, state: { control: randomBytes(24).toString('hex') } });
  const cleanup = await cleanupPrivateControlFiles({ directory, unlinkFile: async file => {
    if (path.basename(file) === 'state.json') throw Object.assign(Error('delete denied'), { code: 'EACCES' });
    await unlink(file);
  } });
  assert.equal(cleanup.controlFilesRemaining, 1);
  assert.equal(cleanup.controlCleanupConfirmed, false);
  assert.equal(fixtureCleanupSummary({ failures: [], controlCleanup: cleanup, nativeStartupCleanupConfirmed: true, nextStartupCleanupConfirmed: true }).closed, false);
  const completed = await cleanupPrivateControlFiles({ directory });
  assert.equal(completed.controlFilesRemaining, 0);
  assert.equal(fixtureCleanupSummary({ failures: [], controlCleanup: completed, nativeStartupCleanupConfirmed: true, nextStartupCleanupConfirmed: true }).closed, true);
});

test('native startup rejection with unconfirmed cleanup cannot report successful fixture closure', async t => {
  const runName = 't10c2-browser-startfail' + randomBytes(8).toString('hex');
  const directory = fixtureDirectory(process.cwd(), runName);
  t.after(() => removeTestDirectory(directory));
  await assert.rejects(startKnowledgeRoleBrowserFixture({ runName,
    startNative: async () => { throw Object.assign(Error('native startup failed'), { cleanupConfirmed: false }); },
    startNext: async () => { throw Error('Next must not start after native failure.'); } }), error => error.cleanupConfirmed === false);
  const report = JSON.parse(await readFile(path.join(directory, 'report.json'), 'utf8'));
  assert.equal(report.startupFailed, true); assert.equal(report.closed, false);
  assert.equal(report.nativeStartupCleanupConfirmed, false); assert.equal(report.startupCleanupConfirmed, false);
  assert.equal(report.controlFilesRemaining, 0);
  assert.ok(report.cleanupFailures.includes('native-startup-cleanup-unconfirmed'));
});

test('Next startup rejection with no handle cannot hide unconfirmed cleanup behind a successful PG close', async t => {
  const runName = 't10c2-browser-nextfail' + randomBytes(8).toString('hex');
  const directory = fixtureDirectory(process.cwd(), runName); let nativeClosed = 0;
  t.after(() => removeTestDirectory(directory));
  await assert.rejects(startKnowledgeRoleBrowserFixture({ runName, startNative: async () => ({
    scope: { tenantId: 't10c2-browser-tenant', corpora: ['corpus-a', 'corpus-b'] },
    authStore: {}, appClient: { query: async () => ({ rows: [] }) },
    facts: async () => ({ fixtureOnly: true }),
    close: async () => { nativeClosed++; return { containerRemoved: true, credentialFilesRemaining: 0 }; },
  }), startNext: async () => { throw Object.assign(Error('Next startup failed'), { cleanupConfirmed: false }); } }),
  error => error.cleanupConfirmed === false);
  const report = JSON.parse(await readFile(path.join(directory, 'report.json'), 'utf8'));
  assert.equal(nativeClosed, 1); assert.equal(report.postgresCleanup.containerRemoved, true);
  assert.equal(report.closed, false);
  assert.equal(report.nativeStartupCleanupConfirmed, true); assert.equal(report.nextStartupCleanupConfirmed, false);
  assert.equal(report.startupCleanupConfirmed, false);
  assert.equal(report.controlFilesRemaining, 0);
  assert.ok(report.cleanupFailures.includes('next-startup-cleanup-unconfirmed'));
});
