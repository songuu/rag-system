import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { listenOnSafeLoopbackPort } from './safe-loopback-port.mjs';

export { listenOnSafeLoopbackPort };

const ACCOUNTS = ['alice', 'bob', 'member', 'viewer'];
const CORPORA = ['corpus-a', 'corpus-b'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CANCEL_MODES = ['normal', 'handoff', 'failed', 'lost', 'uncertain'];
const SEARCH_MODES = ['normal', 'missing', 'zero', 'mismatch', 'http-error', 'invalid', 'capability-mismatch'];
const TASK_STATES = ['queued', 'running', 'prepared', 'cancelled', 'failed', 'published', 'superseded', 'revoked'];
const BOOLEAN_CONTROLS = ['loseNextConfigAck', 'rejectNextConfigBeforeCommit', 'loseNextUploadAck', 'delayNextSearch',
  'delayNextTaskStatus', 'conflictNextLifecycle', 'loseNextLifecycleAck', 'hideNextLifecycleReceipt',
  'revealLifecycleReceipts', 'delayNextLifecycleState', 'prepared'];
const execFileAsync = promisify(execFile);

export function fixtureDirectory(root, runName) {
  assert.equal(typeof runName, 'string');
  assert.match(runName, /^t10c2-browser-[a-z0-9]+$/);
  const parent = path.resolve(root, '.codex-tmp'), directory = path.resolve(parent, runName);
  assert.equal(path.dirname(directory), parent);
  return directory;
}

async function privateControlPaths(directory) {
  const resolved = path.resolve(directory), runName = path.basename(resolved);
  assert.equal(resolved, fixtureDirectory(process.cwd(), runName));
  const directoryInfo = await lstat(resolved);
  assert.ok(directoryInfo.isDirectory() && !directoryInfo.isSymbolicLink(), 'Owned fixture directory must be a regular directory.');
  assert.equal(path.dirname(await realpath(resolved)), await realpath(path.resolve('.codex-tmp')));
  const ownerFile = path.join(resolved, 'fixture-owner.json'), ownerInfo = await lstat(ownerFile);
  assert.ok(ownerInfo.isFile() && !ownerInfo.isSymbolicLink(), 'Fixture owner evidence must be a regular file.');
  const owner = JSON.parse(await readFile(ownerFile, 'utf8'));
  assert.equal(owner.pid, process.pid, 'Control files must belong to this fixture process.');
  assert.equal(owner.runName, runName, 'Control files must belong to this fixture run.');
  return { pending: path.join(resolved, 'state.pending.json'), state: path.join(resolved, 'state.json') };
}

async function absent(file) {
  try { await lstat(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw Object.assign(Error('Private control state already exists.'), { code: 'EEXIST' });
}

export async function protectPrivateControlFile(file) {
  const files = await privateControlPaths(path.dirname(file));
  assert.equal(path.resolve(file), files.pending);
  const info = await lstat(file);
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.size === 0, 'Only an empty owned pending control file may be protected.');
  if (process.platform !== 'win32') { await chmod(file, 0o600); return; }
  const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const options = { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 16 * 1024 };
  const owner = (await execFileAsync(path.join(system, 'whoami.exe'), [], options)).stdout.trim();
  assert.ok(owner && !/[\r\n]/.test(owner));
  await execFileAsync(path.join(system, 'icacls.exe'), [file, '/inheritance:r', '/grant:r', owner + ':(F)'], options);
}

export async function cleanupPrivateControlFiles({ directory, unlinkFile = unlink }) {
  const files = await privateControlPaths(directory), failures = [];
  for (const [kind, file] of Object.entries(files)) {
    try {
      const info = await lstat(file);
      assert.ok(info.isFile() && !info.isSymbolicLink(), 'Only an owned regular control file may be removed.');
      await unlinkFile(file);
    } catch (error) { if (error.code !== 'ENOENT') failures.push(kind); }
  }
  let remaining = 0;
  for (const [kind, file] of Object.entries(files)) {
    try { await lstat(file); remaining++; }
    catch (error) { if (error.code !== 'ENOENT') { failures.push(kind); remaining++; } }
  }
  return { controlFilesRemaining: remaining, controlCleanupConfirmed: failures.length === 0 && remaining === 0,
    controlCleanupFailures: [...new Set(failures)] };
}

export async function publishPrivateControlState({ directory, state, protect = protectPrivateControlFile }) {
  const files = await privateControlPaths(directory), serialized = JSON.stringify(state);
  assert.ok(typeof serialized === 'string' && Buffer.byteLength(serialized) <= 16 * 1024);
  await absent(files.state); await absent(files.pending);
  let created = false;
  try {
    const file = await open(files.pending, 'wx', 0o600); created = true;
    await file.close();
    // Windows ignores mode0600. No nonce reaches disk before owner-only ACL
    // protection, and the launcher sees state.json only after atomic rename.
    await protect(files.pending);
    const info = await lstat(files.pending);
    assert.ok(info.isFile() && !info.isSymbolicLink());
    await writeFile(files.pending, serialized, { flag: 'r+' });
    await absent(files.state);
    await rename(files.pending, files.state);
    return { stateFile: files.state };
  } catch {
    if (created) await cleanupPrivateControlFiles({ directory }).catch(() => {});
    throw Object.assign(Error('Private control state could not be published.'), { code: 'FIXTURE_CONTROL_STATE_UNAVAILABLE' });
  }
}

export function fixtureCleanupSummary({ failures, controlCleanup, nativeStartupCleanupConfirmed = true, nextStartupCleanupConfirmed = true }) {
  const reasons = [...failures];
  if (nativeStartupCleanupConfirmed === false) reasons.push('native-startup-cleanup-unconfirmed');
  if (nextStartupCleanupConfirmed === false) reasons.push('next-startup-cleanup-unconfirmed');
  if (controlCleanup?.controlCleanupConfirmed !== true || controlCleanup.controlFilesRemaining !== 0) reasons.push('control-files');
  const unique = [...new Set(reasons)];
  return { closed: unique.length === 0, cleanupFailures: unique,
    controlFilesRemaining: controlCleanup?.controlFilesRemaining ?? null,
    nativeStartupCleanupConfirmed: nativeStartupCleanupConfirmed !== false,
    nextStartupCleanupConfirmed: nextStartupCleanupConfirmed !== false,
    startupCleanupConfirmed: nativeStartupCleanupConfirmed !== false && nextStartupCleanupConfirmed !== false };
}

function plainObject(value) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  assert.ok(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  return value;
}

/** Test-only dependency construction; normal C2 handlers remain the default. */
export function validatePublicationDelegate(value) {
  const delegate=plainObject(value),keys=Reflect.ownKeys(delegate);
  assert.equal(keys.length,3);
  for(const key of ['handle','control','stats']){
    const property=Object.getOwnPropertyDescriptor(delegate,key);
    assert.ok(property&&'value' in property&&typeof property.value==='function');
  }
  return delegate;
}

/** Independent record harness port; publication/retry fixtures retain their original delegate. */
export function validateRetrievalRecordsDelegate(value) {
  const delegate=plainObject(value),names=['handle','control','stats','drain','close'];
  assert.equal(Reflect.ownKeys(delegate).length,names.length);
  for(const name of names){const property=Object.getOwnPropertyDescriptor(delegate,name);assert.ok(property&&'value' in property&&typeof property.value==='function');}
  return delegate;
}

export function parseFixtureControl(raw) {
  const value = plainObject(raw);
  const allowed = [...BOOLEAN_CONTROLS, 'account', 'access', 'nextCancel', 'completeJob', 'publishLifecycle', 'searchMode'];
  assert.ok(Object.keys(value).every(key => allowed.includes(key)));
  for (const key of BOOLEAN_CONTROLS) if (value[key] !== undefined) assert.equal(typeof value[key], 'boolean');
  if (value.account !== undefined) assert.ok(ACCOUNTS.includes(value.account));
  if (value.nextCancel !== undefined) assert.ok(CANCEL_MODES.includes(value.nextCancel));
  if (value.searchMode !== undefined) assert.ok(SEARCH_MODES.includes(value.searchMode));
  if (value.publishLifecycle !== undefined) assert.ok(CORPORA.includes(value.publishLifecycle));
  if (value.access !== undefined) {
    const input = plainObject(value.access);
    assert.ok(Object.keys(input).every(key => ['account', 'action', 'corpusId', 'role'].includes(key)));
    assert.ok(ACCOUNTS.includes(input.account));
    assert.ok(['grant', 'revoke', 'disable', 'enable'].includes(input.action));
    if (['grant', 'revoke'].includes(input.action)) assert.ok(CORPORA.includes(input.corpusId));
    else assert.equal(input.corpusId, undefined);
    if (input.action === 'grant') assert.ok(['viewer', 'member', 'admin'].includes(input.role));
    else assert.equal(input.role, undefined);
  }
  if (value.completeJob !== undefined) {
    const input = plainObject(value.completeJob);
    assert.ok(Object.keys(input).every(key => ['requestId', 'corpusId', 'state', 'account'].includes(key)));
    assert.equal(typeof input.requestId, 'string'); assert.match(input.requestId, UUID);
    assert.ok(CORPORA.includes(input.corpusId)); assert.ok(TASK_STATES.includes(input.state));
    if (input.account !== undefined) assert.ok(ACCOUNTS.includes(input.account));
  }
  return structuredClone(value);
}

export function parseFixtureProbe(url) {
  assert.equal(url.searchParams.size, 1);
  assert.deepEqual([...url.searchParams.keys()], ['capability']);
  const capability = url.searchParams.get('capability');
  assert.ok(['query', 'ingest', 'delete-document', 'reindex', 'manage-runtime'].includes(capability));
  return capability;
}

export function syntheticTaskStatus(job) {
  const state = job.state;
  assert.ok(TASK_STATES.includes(state));
  if (state === 'queued' || state === 'running') return { ingestionState: state, queueState: 'queued',
    attemptState: state === 'running' ? 'staging' : 'queued', currentlyActive: false, backendVerified: false };
  if (state === 'failed' || state === 'cancelled') return { ingestionState: state, attemptState: 'failed',
    currentlyActive: false, backendVerified: false, error: { code: state === 'cancelled' ? 'INGESTION_CANCELLED' : 'INGESTION_FAILED' } };
  if (['published', 'superseded', 'revoked'].includes(state)) return { ingestionState: 'prepared', queueState: 'claimed',
    attemptState: state, currentlyActive: state === 'published', backendVerified: false };
  return { ingestionState: 'prepared', state: 'unknown', backendVerified: false };
}

export function publicFixtureFailure() {
  return { status: 500, body: { success: false, error: { code: 'FIXTURE_PROTOCOL_ERROR', message: 'The isolated fixture protocol rejected the request.' } } };
}

export function isFixtureStopMessage(message) {
  try {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
    const prototype = Object.getPrototypeOf(message);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(message);
    if (keys.length !== 1 || keys[0] !== 'type') return false;
    const type = Object.getOwnPropertyDescriptor(message, 'type');
    return Boolean(type && 'value' in type && type.value === 't10c2-stop');
  } catch { return false; }
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function json(response, status, value, headers = {}) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', ...headers });
  response.end(JSON.stringify(value));
}
async function readBytes(source, maximum = 128 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of source ?? []) {
    size += chunk.length;
    assert.ok(size <= maximum, 'Fixture input exceeds its bounded body limit.');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
async function readObject(request, maximum) { return plainObject(JSON.parse((await readBytes(request.body, maximum)).toString('utf8'))); }
function requestHeaders(incoming) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  return headers;
}
async function forwardResponse(outgoing, response) {
  if (outgoing.destroyed) { await response.body?.cancel(); return; }
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}

/** Actual Next, auth and config persistence; explicitly synthetic document engines. */
export async function startKnowledgeRoleBrowserFixture({ runName = 't10c2-browser-local', startNative, startNext, createPublications, createRetrievalRecords } = {}) {
  assert.ok(createPublications===undefined||typeof createPublications==='function');
  assert.ok(createRetrievalRecords===undefined||typeof createRetrievalRecords==='function');
  assert.ok(!createPublications||!createRetrievalRecords,'Distinct fixture slices must not share state delegates.');
  const root = process.cwd(), directory = fixtureDirectory(root, runName);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'fixture-owner.json'), JSON.stringify({ pid: process.pid, runName }), { flag: 'wx' });
  registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !specifier.endsWith('.ts')) return next(specifier + '.ts', context);
      throw error;
    }
  } });
  const control = randomBytes(24).toString('hex');
  const digest = 'b'.repeat(64), alias = 'rag-publication-' + digest + ':latest';
  const cleanupId = '00000000-0000-4000-8000-000000000777';
  const report = { profile: 't10c2-next-role-browser-fixture/v1', startedAtUtc: new Date().toISOString(),
    nativeAuthAndConfig: true, nativeIndexPublication: false, syntheticCatalogParsingIngestionAndRetrieval: true,
    productionActivated: false, externalModelCalled: false, closed: false, resources: [], configRequests: [],
    authRequests: [], denials: [], sessionReads: 0, modelReads: 0, forbiddenModelWrites: 0,
    mutations: 0, activated: 0, previews: 0, ingestionAccepted: 0, searches: 0, activeSearchOverrideAttempts: 0,
    uploadRequests: [], cancelRequests: [], statusReads: [], lifecycleAttempts: [], lifecycleReads: [], includeInactiveReads: [],
    delayedSearchStarted: 0, delayedSearchCompleted: 0, delayedSearchClosedBeforeReply: 0,
    delayedTaskStatusStarted: 0, delayedTaskStatusCompleted: 0, delayedTaskStatusClosed: 0,
    delayedLifecycleStarted: 0, delayedLifecycleCompleted: 0, delayedLifecycleClosed: 0,
    legacyDeleteAttempts: 0, runtimeProbeAttempts: 0, runtimeProbeAuthorized: 0, controlActions: [] };
  const faults = Object.fromEntries(BOOLEAN_CONTROLS.map(key => [key, key === 'prepared']));
  let searchMode = 'normal', nextCancel = 'normal', publicUrl, ready = false, stopping = false, initialCookieIssued = false;
  let native, nextHost, configStore, authHandler, configHandler, lifecycleHandler, fixtureEnv, publicationDelegate, retrievalRecordsDelegate;
  let resolvePrincipalKnowledgeContext, assertCapability, canRagCapability, RagSecurityError, configModule, createLegacyKnowledgeConfig, sessions;
  const jobs = new Map(), lifecycleReceipts = new Map(), hiddenLifecycleReceipts = new Set();
  const lifecycleStates = new Map(CORPORA.map(corpusId => [corpusId, { documentId: 'document-' + corpusId,
    headRevision: '2', revoked: false, enabled: true, lifecycle: 'active', reenableRequestId: null, reenableState: null }]));
  const jobKey = (scope, requestId) => [scope.actorId, scope.corpusId, requestId].join(':');
  const receiptKey = (scope, requestId) => scope.corpusId + ':' + requestId;
  let stopPromise, reportWritten = false, nativeStartupCleanupConfirmed = true, nextStartupCleanupConfirmed = true;
  const server = createServer((incoming, outgoing) => { void handle(incoming, outgoing); });

  function accountFor(principalId) {
    return Object.values(native.accounts).find(value => value.principalId === principalId);
  }
  async function authorize(request, capability, requestedCorpusId) {
    const context = await resolvePrincipalKnowledgeContext(request, native.authStore, {
      env: fixtureEnv, publicUrl, requestId: randomUUID(), requestedCorpusId,
    });
    assertCapability(context, capability);
    assert.ok(report.resources.length < 5000, 'Fixture request inventory exceeded its bound.');
    report.resources.push({ path: new URL(request.url).pathname, method: request.method, capability,
      actorId: context.actorId, tenantId: context.tenantId, corpusId: context.corpusId,
      expectedPrincipalId: request.headers.get('x-rag-expected-principal-id') });
    return context;
  }
  async function schema(scope) {
    assert.equal(scope.tenantId, native.scope.tenantId); assert.ok(CORPORA.includes(scope.corpusId));
    const state = await configStore.getState(scope), config = state.active?.config ?? createLegacyKnowledgeConfig(fixtureEnv);
    return { success: true, enabled: true, scope: { tenantId: scope.tenantId, corpusId: scope.corpusId },
      knowledgeConfig: { source: state.active ? 'active' : 'legacy', revision: state.active?.revision ?? null,
        configDigest: state.active?.configDigest ?? configModule.knowledgeConfigDigest(config),
        indexFingerprint: state.active?.indexFingerprint ?? configModule.knowledgeIndexFingerprint(config) },
      fields: config.metadata.fields, defaultFilterCount: config.metadata.filter.length };
  }
  async function configurationHeads() {
    return Object.fromEntries(await Promise.all(CORPORA.map(async corpusId => {
      const state = await configStore.getState({ tenantId: native.scope.tenantId, corpusId });
      return [corpusId, { version: state.version, draftRevision: state.draft?.revision ?? null, activeRevision: state.active?.revision ?? null }];
    })));
  }
  async function recordHttpFailure(response, pathName) {
    if (response.ok) return;
    let code = 'HTTP_REJECTED';
    try {
      const value = (await response.clone().json())?.error?.code;
      if (typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(value)) code = value;
    } catch { /* No response text is retained in an inventory. */ }
    report.denials.push({ path: pathName, status: response.status, code });
  }
  async function delayResponse(outgoing, kind) {
    report['delayed' + kind + 'Started']++;
    outgoing.once('close', () => {
      if (!outgoing.writableEnded) report[kind === 'Search' ? 'delayedSearchClosedBeforeReply' : 'delayed' + kind + 'Closed']++;
    });
    await pause(1500); report['delayed' + kind + 'Completed']++;
  }
  function catalog(context, includeInactive) {
    const state = lifecycleStates.get(context.corpusId), account = accountFor(context.actorId);
    assert.ok(account && state);
    const visible = state.enabled || includeInactive;
    const document = { id: '00000000-0000-4000-8000-' + (context.corpusId === 'corpus-a' ? '000000000001' : '000000000002'),
      documentId: state.documentId, name: `${account.displayName} ${context.corpusId} document`, contentType: 'text/plain', sourceKind: 'text',
      byteSize: 24, chunkCount: 1, documentVersion: 'sha256:' + 'a'.repeat(64), trustLevel: 'external',
      createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z',
      milvusStatus: state.enabled ? 'ready' : 'disabled', elasticsearchStatus: state.enabled ? 'ready' : 'disabled',
      enabled: state.enabled, lifecycle: state.lifecycle, headRevision: state.headRevision };
    return { success: true, summaryScope: 'page', documents: visible ? [document] : [],
      page: { pageSize: 50, hasMore: false, nextCursor: null }, summary: { documentCount: visible ? 1 : 0,
        enabledDocumentCount: state.enabled ? 1 : 0, disabledDocumentCount: visible && !state.enabled ? 1 : 0,
        chunkCount: visible ? 1 : 0, searchableChunkCount: state.enabled ? 1 : 0, disabledChunkCount: visible && !state.enabled ? 1 : 0,
        byteSize: visible ? 24 : 0, syncedCount: null, lexicalProjectedCount: state.enabled ? 1 : 0, elasticsearchMode: 'active' } };
  }

  const services = {
    async state(scope) {
      const value = lifecycleStates.get(scope.corpusId);
      return value?.documentId === scope.documentId ? structuredClone(value) : undefined;
    },
    async receipt(scope, id, action) {
      const value = lifecycleReceipts.get(receiptKey(scope, id));
      return value?.documentId === scope.documentId && value.action === action && !hiddenLifecycleReceipts.has(receiptKey(scope, id))
        ? structuredClone(value) : undefined;
    },
    async proof(scope, id) {
      if (id !== cleanupId || scope.documentId !== lifecycleStates.get(scope.corpusId)?.documentId) return undefined;
      return { requestId: id, documentId: scope.documentId, coverage: 'index-resources', physicalDeletionAuthorized: false,
        blockers: ['active_root', 'retained_root', 'reader_pin', 'unknown_writer'], resources: [{ provider: 'milvus',
          resourceId: 'fixture_resource', resourceName: 'fixture_collection', state: 'retained', blockers: ['reader_pin'],
          activeRoots: 1, retainedRoots: 1, pins: 2, unknownWriters: 1 }] };
    },
    async withdraw(input) {
      const { scope } = input, state = lifecycleStates.get(scope.corpusId);
      report.lifecycleAttempts.push({ corpusId: scope.corpusId, documentId: scope.documentId, actorId: input.actorId,
        requestId: input.requestId, action: input.action, expectedRevision: input.expectedRevision });
      if (faults.conflictNextLifecycle) { faults.conflictNextLifecycle = false; state.headRevision = String(BigInt(state.headRevision) + 1n); }
      if (state.documentId !== scope.documentId || input.expectedRevision !== state.headRevision) {
        throw Object.assign(Error('Synthetic lifecycle CAS conflict'), { code: 'PUBLICATION_LIFECYCLE_CONFLICT' });
      }
      state.headRevision = String(BigInt(state.headRevision) + 1n); state.enabled = false; state.revoked = true;
      const receipt = { requestId: input.requestId, documentId: scope.documentId, action: input.action,
        expectedRevision: input.expectedRevision, revision: state.headRevision, state: 'revoked', enabled: false,
        cleanupState: 'blocked', physicalDeletionAuthorized: false };
      lifecycleReceipts.set(receiptKey(scope, input.requestId), receipt);
      if (faults.hideNextLifecycleReceipt) { faults.hideNextLifecycleReceipt = false; hiddenLifecycleReceipts.add(receiptKey(scope, input.requestId)); }
      return { ...scope, requestId: input.requestId, action: input.action, expectedRevision: input.expectedRevision,
        withdrawalRevision: state.headRevision, cleanupState: 'blocked', executable: false };
    },
    async reenable(input) {
      const { scope } = input, state = lifecycleStates.get(scope.corpusId);
      report.lifecycleAttempts.push({ corpusId: scope.corpusId, documentId: scope.documentId, actorId: input.actorId,
        requestId: input.requestId, action: 'enable', expectedRevision: input.expectedRevision });
      if (state.documentId !== scope.documentId || input.expectedRevision !== state.headRevision) {
        throw Object.assign(Error('Synthetic reenable CAS conflict'), { code: 'PUBLICATION_REENABLE_CONFLICT' });
      }
      state.headRevision = String(BigInt(state.headRevision) + 1n); state.reenableRequestId = input.requestId; state.reenableState = 'queued';
      const receipt = { requestId: input.requestId, documentId: scope.documentId, action: 'enable', expectedRevision: input.expectedRevision,
        revision: state.headRevision, state: 'queued', enabled: false, cleanupState: null, physicalDeletionAuthorized: false };
      lifecycleReceipts.set(receiptKey(scope, input.requestId), receipt);
      if (faults.hideNextLifecycleReceipt) { faults.hideNextLifecycleReceipt = false; hiddenLifecycleReceipts.add(receiptKey(scope, input.requestId)); }
      return structuredClone(receipt);
    },
  };

  async function stopOwned(outgoing) {
    if (stopPromise) { await stopPromise; return; }
    stopping = true; ready = false;
    stopPromise = (async () => {
      const failures = [];
      try { if (retrievalRecordsDelegate) await retrievalRecordsDelegate.close(); } catch { failures.push('records-close'); }
      try { if (native) report.nativeFacts = await native.facts(); } catch { failures.push('native-facts'); }
      try { if (nextHost) report.nextFacts = nextHost.facts(); } catch { failures.push('next-facts'); }
      try { if (configStore) report.finalStates = await configurationHeads(); } catch { failures.push('config-heads'); }
      try { if (publicationDelegate) report.publications = await publicationDelegate.stats(); } catch { failures.push('publication-facts'); }
      try { if (retrievalRecordsDelegate) report.retrievalRecords = await retrievalRecordsDelegate.stats(); } catch { failures.push('records-facts'); }
      try {
        if (nextHost) { report.nextCleanup = await nextHost.close(); assert.equal(report.nextCleanup.nextClosed, true); }
      } catch { failures.push('next-close'); }
      try {
        if (native) {
          report.postgresCleanup = await native.close();
          assert.equal(report.postgresCleanup.containerRemoved, true); assert.equal(report.postgresCleanup.credentialFilesRemaining, 0);
        }
      } catch { failures.push('postgres-close'); }
      let controlCleanup;
      try { controlCleanup = await cleanupPrivateControlFiles({ directory }); }
      catch { controlCleanup = { controlFilesRemaining: null, controlCleanupConfirmed: false }; }
      report.controlCleanup = controlCleanup;
      const summary = fixtureCleanupSummary({ failures, controlCleanup, nativeStartupCleanupConfirmed, nextStartupCleanupConfirmed });
      const closed = server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve();
      if (outgoing) json(outgoing, summary.closed ? 200 : 500, { closed: summary.closed, controlFilesRemaining: summary.controlFilesRemaining });
      else server.closeAllConnections();
      server.closeIdleConnections();
      await closed;
      Object.assign(report, summary);
      if (!reportWritten) {
        await writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' }); reportWritten = true;
      }
      if (!summary.closed) throw Error('Owned fixture cleanup did not fully complete.');
    })();
    await stopPromise;
  }

  async function handleControl(incoming, outgoing, url) {
    if (url.pathname === '/__fixture/probe') {
      if (incoming.method !== 'GET') { json(outgoing, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }); return; }
      let capability;
      try { capability = parseFixtureProbe(url); } catch { json(outgoing, 400, { error: { code: 'FIXTURE_PROBE_INVALID' } }); return; }
      const context = await authorize({ method: 'GET', url: url.href, headers: requestHeaders(incoming) }, capability);
      json(outgoing, 200, { actorId: context.actorId, tenantId: context.tenantId, corpusId: context.corpusId, role: context.role, capability }); return;
    }
    if (url.pathname === '/__fixture/stats' && incoming.method === 'GET') {
      json(outgoing, 200, { ...report, states: await configurationHeads(), accounts: native.accounts,
        scope: native.scope, cleanupId, next: nextHost.facts(),
        jobs: [...jobs.values()].map(({ actorId, corpusId, requestId, state }) => ({ actorId, corpusId, requestId, state })),
        lifecycleStates: Object.fromEntries(lifecycleStates), native: await native.facts(),
        ...(publicationDelegate?{publications:await publicationDelegate.stats()}:{} ),
        ...(retrievalRecordsDelegate?{retrievalRecords:await retrievalRecordsDelegate.stats()}:{} ) }); return;
    }
    if (incoming.method !== 'POST' || incoming.headers.origin !== publicUrl || incoming.headers['x-t10c2-control'] !== control) {
      json(outgoing, 403, { error: { code: 'FIXTURE_CONTROL_FORBIDDEN' } }); return;
    }
    if (url.pathname === '/__fixture/stop') { await stopOwned(outgoing); return; }
    if(url.pathname==='/__fixture/retry-control'&&publicationDelegate){
      const input=JSON.parse((await readBytes(incoming,4096)).toString('utf8'));
      json(outgoing,200,await publicationDelegate.control(input));return;
    }
    if(url.pathname==='/__fixture/records-control'&&retrievalRecordsDelegate){
      const input=JSON.parse((await readBytes(incoming,4096)).toString('utf8'));
      json(outgoing,200,await retrievalRecordsDelegate.control(input));return;
    }
    if (url.pathname !== '/__fixture/control') { json(outgoing, 404, { error: { code: 'FIXTURE_CONTROL_NOT_FOUND' } }); return; }
    const input = parseFixtureControl(JSON.parse((await readBytes(incoming, 4096)).toString('utf8'))), headers = {};
    for (const key of BOOLEAN_CONTROLS) if (input[key] !== undefined) faults[key] = input[key];
    if (input.account !== undefined) { headers['set-cookie'] = await native.cookieFor(input.account); initialCookieIssued = true; }
    if (input.access !== undefined) await native.changeAccess(input.access);
    if (input.nextCancel !== undefined) nextCancel = input.nextCancel;
    if (input.searchMode !== undefined) searchMode = input.searchMode;
    if (input.revealLifecycleReceipts) hiddenLifecycleReceipts.clear();
    if (input.completeJob) {
      const { requestId, corpusId, state, account } = input.completeJob;
      const matches = [...jobs.values()].filter(job => job.requestId === requestId && job.corpusId === corpusId
        && (!account || job.actorId === native.accounts[account].principalId));
      assert.equal(matches.length, 1); matches[0].state = state;
    }
    if (input.publishLifecycle) {
      const state = lifecycleStates.get(input.publishLifecycle), receipt = lifecycleReceipts.get(input.publishLifecycle + ':' + state.reenableRequestId);
      assert.equal(receipt?.action, 'enable'); state.headRevision = String(BigInt(state.headRevision) + 1n);
      Object.assign(state, { enabled: true, revoked: false, reenableState: 'published' }); Object.assign(receipt, { state: 'published', enabled: true });
    }
    report.controlActions.push(Object.keys(input));
    json(outgoing, 200, { updated: true }, headers);
  }

  async function handle(incoming, outgoing) {
    try {
      if (!publicUrl || incoming.headers.host !== new URL(publicUrl).host) { json(outgoing, 403, { error: { code: 'FIXTURE_HOST_FORBIDDEN' } }); return; }
      if (!ready || stopping) { json(outgoing, 503, { error: { code: 'FIXTURE_NOT_READY' } }); return; }
      const url = new URL(incoming.url, publicUrl);
      if (url.pathname.startsWith('/__fixture/')) { await handleControl(incoming, outgoing, url); return; }
      if (url.pathname === '/api/tags' || url.pathname === '/api/version') {
        assert.equal(incoming.method, 'GET'); report.modelReads++;
        json(outgoing, 200, url.pathname.endsWith('/tags') ? { models: [{ name: 'nomic-embed-text:latest', digest },
          ...(faults.prepared ? [{ name: alias, digest }] : [])] } : { version: '0.15.1' }); return;
      }
      if (!url.pathname.startsWith('/rag-api/')) {
        // Only the real Next production pages/assets are forwarded. No HTML or
        // next/link adapter is manufactured by this fixture.
        if (!initialCookieIssued && ['/documents', '/document-search', '/auth'].includes(url.pathname)
          && !sessions.readRagCookie({ headers: requestHeaders(incoming) }, 'rag-session')) {
          outgoing.setHeader('set-cookie', await native.cookieFor('alice'));
          initialCookieIssued = true;
        }
        if (await nextHost.forward(incoming, outgoing)) return;
        if (url.pathname.startsWith('/api/')) report.forbiddenModelWrites++;
        json(outgoing, 404, { error: { code: 'FIXTURE_ROUTE_NOT_FOUND' } }); return;
      }
      const controller = new AbortController();
      incoming.once('aborted', () => controller.abort());
      outgoing.once('close', () => { if (!outgoing.writableEnded) controller.abort(); });
      const request = new Request(url, { method: incoming.method, headers: requestHeaders(incoming), signal: controller.signal,
        ...(!['GET', 'HEAD'].includes(incoming.method) ? { body: incoming, duplex: 'half' } : {}) });
      if(retrievalRecordsDelegate&&(url.pathname==='/rag-api/document-search'||/^\/rag-api\/knowledge-bases\/[^/]+\/retrieval-records$/.test(url.pathname))){
        const response=await retrievalRecordsDelegate.handle(request);
        await recordHttpFailure(response,url.pathname);await forwardResponse(outgoing,response);
        // Match after(): metadata work begins after the HTTP response has been forwarded.
        void retrievalRecordsDelegate.drain().catch(()=>{});return;
      }
      const authMatch = /^\/rag-api\/auth\/(session|credentials|logout|login|callback)(?:\/([a-f0-9-]{36}))?$/.exec(url.pathname);
      if (authMatch) {
        const operation = authMatch[2] ? 'credential' : authMatch[1];
        if (authMatch[2] && authMatch[1] !== 'credentials') { json(outgoing, 404, { error: { code: 'FIXTURE_ROUTE_NOT_FOUND' } }); return; }
        if (operation === 'session') report.sessionReads++;
        const response = await authHandler(operation, request, authMatch[2]);
        report.authRequests.push({ method: request.method, operation, status: response.status });
        await recordHttpFailure(response, url.pathname); await forwardResponse(outgoing, response); return;
      }
      const configMatch = /^\/rag-api\/knowledge-bases\/([^/]+)\/config(\/draft|\/activate|\/import-legacy|\/revisions)?$/.exec(url.pathname);
      if (configMatch) {
        const operation = configMatch[2] === '/draft' ? 'draft' : configMatch[2] === '/activate' ? 'activate'
          : configMatch[2] === '/import-legacy' ? 'import' : configMatch[2] === '/revisions' ? 'revisions'
            : incoming.method === 'POST' ? 'initialize' : 'active';
        const corpusId = decodeURIComponent(configMatch[1]);
        if (faults.rejectNextConfigBeforeCommit && request.method !== 'GET') {
          await authorize(request, 'reindex', corpusId); faults.rejectNextConfigBeforeCommit = false;
          report.configRequests.push({ method: request.method, corpusId, operation, status: 503, committed: false });
          json(outgoing, 503, { error: { code: 'FIXTURE_UNKNOWN_CONFIG_BEFORE_COMMIT' } }); return;
        }
        const response = await configHandler(operation, corpusId, request);
        report.configRequests.push({ method: request.method, corpusId, operation, status: response.status });
        await recordHttpFailure(response, url.pathname);
        if (faults.loseNextConfigAck && request.method !== 'GET' && response.ok) {
          faults.loseNextConfigAck = false; await response.body?.cancel(); json(outgoing, 503, { error: { code: 'FIXTURE_LOST_CONFIG_ACK' } }); return;
        }
        await forwardResponse(outgoing, response); return;
      }
      if (url.pathname === '/rag-api/documents/lifecycle') {
        const response = await lifecycleHandler(request);
        report.lifecycleReads.push({ method: request.method, corpusId: request.headers.get('x-rag-corpus-id'), status: response.status,
          operation: url.searchParams.has('requestId') ? 'receipt' : url.searchParams.has('cleanupRequestId') ? 'proof' : 'state' });
        await recordHttpFailure(response, url.pathname);
        if (faults.delayNextLifecycleState && request.method === 'GET' && !url.searchParams.has('requestId') && !url.searchParams.has('cleanupRequestId')) {
          faults.delayNextLifecycleState = false; await delayResponse(outgoing, 'Lifecycle');
        }
        if (faults.loseNextLifecycleAck && request.method === 'POST' && response.ok) {
          faults.loseNextLifecycleAck = false; await response.body?.cancel(); json(outgoing, 503, { success: false, error: { code: 'FIXTURE_LOST_LIFECYCLE_ACK' } }); return;
        }
        await forwardResponse(outgoing, response); return;
      }
      if (url.pathname === '/rag-api/documents/metadata-schema') {
        const context = await authorize(request, 'query'); assert.equal(request.method, 'GET');
        json(outgoing, 200, await schema(context)); return;
      }
      if (url.pathname === '/rag-api/documents') {
        const context = await authorize(request, 'query');
        if (request.method !== 'GET') { report.legacyDeleteAttempts++; json(outgoing, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }); return; }
        const includeInactive = url.searchParams.get('includeInactive') === 'true';
        if (includeInactive) { assertCapability(context, 'ingest'); report.includeInactiveReads.push({ actorId: context.actorId, corpusId: context.corpusId }); }
        json(outgoing, 200, catalog(context, includeInactive)); return;
      }
      if (url.pathname === '/rag-api/health') {
        await authorize(request, 'query'); assert.equal(request.method, 'GET');
        json(outgoing, 200, { success: true, elasticsearch: { mode: 'active', connected: true }, modelConfig: { embedding: { model: 'synthetic-inventory' } } }); return;
      }
      if (url.pathname === '/rag-api/documents/publications/preview') {
        const context = await authorize(request, 'ingest'); assert.equal(request.method, 'POST');
        const input = await readObject(request, 128 * 1024), content = Buffer.from(input.contentBase64, 'base64').toString('utf8');
        assert.ok(content.length > 0 && content.length <= 8192); report.previews++;
        json(outgoing, 200, { success: true, chunkHash: 'sha256:' + 'a'.repeat(64), configurationDigest: (await schema(context)).knowledgeConfig.configDigest,
          documentMetadata: input.documentMetadata ?? {}, chunks: [{ content, startOffset: 0, endOffset: content.length }] }); return;
      }
      if (url.pathname === '/rag-api/documents/publications') { await handlePublications(request, outgoing, url); return; }
      if (url.pathname === '/rag-api/document-search') { await handleSearch(request, outgoing); return; }
      if (url.pathname === '/rag-api/__fixture/runtime-probe') {
        report.runtimeProbeAttempts++; await authorize(request, 'manage-runtime'); report.runtimeProbeAuthorized++;
        json(outgoing, 200, { success: true, fixtureOnly: true }); return;
      }
      json(outgoing, 404, { error: { code: 'FIXTURE_ROUTE_NOT_FOUND' } });
    } catch (error) {
      if (RagSecurityError && error instanceof RagSecurityError) {
        report.denials.push({ status: error.status, code: error.code }); json(outgoing, error.status, { success: false, ...error.toResponseBody() });
      } else {
        const failure = publicFixtureFailure(error);
        report.denials.push({ status: failure.status, code: failure.body.error.code, path: new URL(incoming.url, publicUrl).pathname, method: incoming.method });
        json(outgoing, failure.status, failure.body);
      }
    }
  }

  async function handlePublications(request, outgoing, url) {
    const capabilities = request.method === 'GET' && url.searchParams.get('action') === 'capabilities';
    const context = await authorize(request, capabilities ? 'query' : 'ingest');
    if(publicationDelegate){
      const response=await publicationDelegate.handle(request,context);
      assert.ok(response instanceof Response);
      await recordHttpFailure(response,url.pathname);await forwardResponse(outgoing,response);return;
    }
    if (capabilities) { json(outgoing, 200, { success: true, mode: 'unified', acceptsUploads: canRagCapability(context, 'ingest') }); return; }
    if (request.method === 'GET') {
      const requestId = url.searchParams.get('requestId'), job = jobs.get(jobKey(context, requestId));
      report.statusReads.push({ actorId: context.actorId, corpusId: context.corpusId, requestId: UUID.test(requestId ?? '') ? requestId : null });
      const status = job && url.searchParams.get('documentId') === 'upload:' + requestId ? syntheticTaskStatus(job) : { state: 'unknown', backendVerified: false };
      if (faults.delayNextTaskStatus) { faults.delayNextTaskStatus = false; await delayResponse(outgoing, 'TaskStatus'); }
      json(outgoing, 200, { success: true, requestId, status }); return;
    }
    assert.equal(request.method, 'POST');
    if (url.searchParams.get('action') === 'cancel') {
      const input = await readObject(request, 4096); assert.deepEqual(Object.keys(input), ['requestId']);
      assert.equal(typeof input.requestId, 'string'); assert.match(input.requestId, UUID);
      const job = jobs.get(jobKey(context, input.requestId));
      if (!job) { json(outgoing, 404, { success: false, error: { code: 'INGESTION_NOT_FOUND' } }); return; }
      const mode = nextCancel; nextCancel = 'normal';
      report.cancelRequests.push({ actorId: context.actorId, corpusId: context.corpusId, requestId: job.requestId, mode });
      if (mode === 'handoff') job.state = 'prepared';
      if (mode === 'failed') job.state = 'failed';
      if (job.state === 'prepared') { json(outgoing, 409, { success: false, error: { code: 'INGESTION_NOT_CANCELLABLE' } }); return; }
      if (['queued', 'running'].includes(job.state) && mode !== 'uncertain') job.state = 'cancelled';
      if (mode === 'lost' || mode === 'uncertain') { json(outgoing, 503, { success: false, error: { code: 'FIXTURE_LOST_CANCEL_ACK' } }); return; }
      json(outgoing, 200, { success: true, requestId: job.requestId, documentId: 'upload:' + job.requestId, ingestionState: job.state }); return;
    }
    assert.equal(url.searchParams.size, 0);
    const requestId = request.headers.get('x-rag-request-id'); assert.match(requestId ?? '', UUID);
    const bytes = await readBytes(request.body); assert.ok(bytes.length > 0);
    const key = jobKey(context, requestId), existing = jobs.get(key);
    report.uploadRequests.push({ actorId: context.actorId, corpusId: context.corpusId, requestId });
    if (!existing) { jobs.set(key, { actorId: context.actorId, corpusId: context.corpusId, requestId, state: 'queued' }); report.ingestionAccepted++; }
    if (faults.loseNextUploadAck) { faults.loseNextUploadAck = false; json(outgoing, 503, { success: false, error: { code: 'FIXTURE_LOST_UPLOAD_ACK' } }); return; }
    json(outgoing, 202, { success: true, status: 'accepted', requestId, documentId: 'upload:' + requestId, ingestionState: existing?.state ?? 'queued', replayed: Boolean(existing) });
  }

  async function handleSearch(request, outgoing) {
    const context = await authorize(request, 'query'), state = await configStore.getState(context), identity = (await schema(context)).knowledgeConfig;
    const retrieval = state.active?.config.retrieval ?? createLegacyKnowledgeConfig(fixtureEnv).retrieval;
    if (request.method === 'GET') {
      json(outgoing, 200, { success: true, unified: true, canTune: false, policy: retrieval.policy, topK: retrieval.topK,
        strategy: retrieval.strategy, knowledgeConfig: searchMode === 'capability-mismatch' ? { ...identity, revision: '999' } : identity }); return;
    }
    assert.equal(request.method, 'POST'); const input = await readObject(request, 16 * 1024);
    assert.equal(typeof input.query, 'string'); assert.ok(input.query.trim() && input.query.length <= 2000);
    if (state.active && ['topK', 'strategy', 'retrieval'].some(key => input[key] !== undefined)) {
      report.activeSearchOverrideAttempts++; json(outgoing, 422, { success: false, error: { code: 'KNOWLEDGE_CONFIG_UNSUPPORTED' } }); return;
    }
    const mode = searchMode, strategy = state.active ? retrieval.strategy : input.strategy ?? retrieval.strategy;
    report.searches++; const requestId = 'debug:' + context.actorId + ':' + context.corpusId + ':' + report.searches;
    if (faults.delayNextSearch) { faults.delayNextSearch = false; await delayResponse(outgoing, 'Search'); }
    if (mode === 'http-error') { json(outgoing, 503, { success: false, requestId, error: { code: 'SEARCH_UNAVAILABLE', message: 'PRIVATE_FAILURE_BODY' } }); return; }
    if (mode === 'invalid') { if (!outgoing.destroyed) { outgoing.writeHead(200, { 'content-type': 'application/json' }); outgoing.end('{PRIVATE_INVALID_RESPONSE'); } return; }
    const zero = mode === 'zero', account = accountFor(context.actorId), candidate = { documentId: 'document-' + context.corpusId,
      documentVersion: 'sha256:' + 'a'.repeat(64), generation: '1', chunkId: 'PRIVATE_CANDIDATE', score: 0.8, decision: 'retained', position: 1 };
    const stages = [{ stage: 'dense', status: zero ? 'empty' : 'completed', scoreKind: 'cosine', totalCount: zero ? 0 : 1,
      retainedCount: zero ? 0 : 1, omittedCount: 0, candidates: zero ? [] : [candidate] },
    { stage: 'lexical', status: 'disabled', scoreKind: 'bm25', totalCount: 0, retainedCount: 0, omittedCount: 0, candidates: [] },
    { stage: 'fusion', status: zero ? 'empty' : 'completed', scoreKind: 'retrieval', totalCount: zero ? 0 : 1,
      retainedCount: zero ? 0 : 1, omittedCount: 0, candidates: zero ? [] : [candidate] }];
    const diagnostics = mode === 'missing' ? { status: 'published-view', mode: 'unified' } : { status: 'published-view', mode: 'unified',
      denseCandidateCount: zero ? 0 : 1, lexicalCandidateCount: 0, fusedCandidateCount: zero ? 0 : 1,
      retrievalPolicy: retrieval.policy, policyDigest: 'sha256:' + 'c'.repeat(64), candidateStages: stages };
    json(outgoing, 200, { success: true, requestId, query: input.query, strategy,
      knowledgeConfig: mode === 'mismatch' ? { ...identity, revision: '999' } : identity,
      results: zero ? [] : [{ id: 'result-' + context.corpusId, documentId: 'document-' + context.corpusId,
        documentVersion: 'sha256:' + 'a'.repeat(64), title: account.displayName + ' ' + context.corpusId + ' search result',
        snippet: 'PRIVATE_SNIPPET_' + input.query, score: 0.8, trustLevel: 'external', match: strategy }], count: zero ? 0 : 1,
      diagnostics, ...(mode === 'missing' ? {} : { elapsedMs: zero ? 0 : 1 }), privateExtra: { authorization: 'PRIVATE_RESPONSE_CREDENTIAL' } });
  }

  try {
    await listenOnSafeLoopbackPort(server);
    publicUrl = 'http://127.0.0.1:' + server.address().port;
    fixtureEnv = { NODE_ENV: 'test', RAG_UNIFIED_PUBLICATION_MODE: 'active', RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS: 'true',
      RAG_ACCESS_MODE: 'oidc', RAG_DEFAULT_TENANT_ID: 't10c2-browser-tenant', RAG_DEFAULT_CORPUS_ID: 'corpus-a',
      EMBEDDING_PROVIDER: 'ollama', OLLAMA_EMBEDDING_MODEL: 'nomic-embed-text', OLLAMA_BASE_URL: publicUrl,
      MODEL_PROVIDER: 'ollama', OLLAMA_LLM_MODEL: 'llama3.1', RAG_ALLOWED_LLM_MODELS: 'llama3.1', RAG_ALLOWED_EMBEDDING_MODELS: 'nomic-embed-text' };
    Object.assign(process.env, fixtureEnv);
    const [{ startKnowledgeRolePostgres }, { startNextWorkspaceHost }] = await Promise.all([
      import('./knowledge-role-postgres.mjs'), import('./next-workspace-host.mjs'),
    ]);
    try { native = await (startNative ?? startKnowledgeRolePostgres)({ directory }); }
    catch (error) { if (error?.cleanupConfirmed === false) nativeStartupCleanupConfirmed = false; throw error; }
    assert.equal(native.scope.tenantId, fixtureEnv.RAG_DEFAULT_TENANT_ID); assert.deepEqual([...native.scope.corpora], CORPORA);
    const modules = await Promise.all([import('../../src/lib/knowledge/config-http.ts'), import('../../src/lib/knowledge/postgres-config-store.ts'),
      import('../../src/lib/knowledge/config-schema.ts'), import('../../src/lib/security/knowledge-access.ts'),
      import('../../src/lib/security/request-context.ts'), import('../../src/lib/security/session.ts'), import('../../src/lib/knowledge/legacy-config.ts'),
      import('../../src/lib/security/auth-http.ts'), import('../../src/lib/documents/publication-lifecycle-http.ts')]);
    const [{ createKnowledgeConfigHandler }, { PostgresKnowledgeConfigStore }, schemaModule, accessModule, securityModule,
      sessionModule, legacyModule, { createRagAuthHandler }, { createPublicationLifecycleHttpHandler }] = modules;
    configModule = schemaModule; sessions = sessionModule; createLegacyKnowledgeConfig = legacyModule.createLegacyKnowledgeConfig;
    resolvePrincipalKnowledgeContext = accessModule.resolvePrincipalKnowledgeContext;
    ({ assertCapability, canRagCapability, RagSecurityError } = securityModule);
    const actualStore = new PostgresKnowledgeConfigStore(native.appClient);
    configStore = {
      getState: scope => actualStore.getState(scope), listRevisions: (scope, input) => actualStore.listRevisions(scope, input),
      async saveDraft(scope, input) { const result = await actualStore.saveDraft(scope, input); report.mutations++; return result; },
      async activate(scope, input) { const result = await actualStore.activate(scope, input); report.activated++; return result; },
    };
    authHandler = createRagAuthHandler({ store: native.authStore, publicUrl, callbackUrl: publicUrl + '/rag-api/auth/callback', env: fixtureEnv,
      provider: { begin() { throw Error('OIDC network is disabled for this explicitly seeded fixture.'); }, complete() { throw Error('OIDC network is disabled.'); } } });
    configHandler = createKnowledgeConfigHandler({ store: () => configStore, env: fixtureEnv,
      authenticate: (request, options) => authorize(request, options.capability, options.requestedCorpusId) });
    lifecycleHandler = createPublicationLifecycleHttpHandler({ env: fixtureEnv,
      authorize: (request, options) => authorize(request, options.capability, options.requestedCorpusId), services: () => services });
    if(createPublications){
      publicationDelegate=validatePublicationDelegate(await createPublications({native,configStore,env:fixtureEnv,publicUrl,authorize}));
      report.syntheticCatalogParsingIngestionAndRetrieval=false;
      report.syntheticCatalogParsingAndRetrieval=true;
      report.nativeIngestionAndRetry=true;
    }
    if(createRetrievalRecords){
      retrievalRecordsDelegate=validateRetrievalRecordsDelegate(await createRetrievalRecords({native,configStore,env:fixtureEnv,publicUrl}));
      report.nativeRetrievalRecords=true;report.fixedRetrievalOnly=true;
    }
    try { nextHost = await (startNext ?? startNextWorkspaceHost)({ directory }); }
    catch (error) { if (error?.cleanupConfirmed === false) nextStartupCleanupConfirmed = false; throw error; }
    await publishPrivateControlState({ directory, state: { url: publicUrl, pid: process.pid, control,
      scope: native.scope, accounts: native.accounts, cleanupId } });
    ready = true;
    console.log(JSON.stringify({ ready: true, url: publicUrl, pid: process.pid, actualNext: true,
      nativeAuthAndConfig: true, nativeIndexPublication: false, externalModelCalled: false }));
    return { url: publicUrl, directory, close: () => stopOwned() };
  } catch (error) {
    report.startupFailed = true;
    await stopOwned().catch(() => {});
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let fixture, stopRequested = false;
  const stop = () => {
    stopRequested = true;
    if (fixture) void fixture.close().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  process.on('message', message => {
    if (process.connected === true && typeof process.send === 'function' && isFixtureStopMessage(message)) stop();
  });
  process.once('disconnect', stop);
  // The supervisor keeps IPC open while the gateway owns real resources.
  // IPC itself must not keep an otherwise fully closed fixture alive.
  process.channel?.unref();
  try {
    fixture = await startKnowledgeRoleBrowserFixture({ runName: process.argv[2] ?? 't10c2-browser-local' });
    // A signal during awaited PG/Next startup must not disappear merely
    // because the owned handle had not been returned yet.
    if (stopRequested) await fixture.close();
  }
  catch { console.error(JSON.stringify(publicFixtureFailure().body)); process.exitCode = 1; }
}
