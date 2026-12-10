import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, nextResolve) {
  try { return nextResolve(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !specifier.endsWith('.ts')) return nextResolve(specifier + '.ts', context);
    throw error;
  }
} });
const { parseIngestionTaskStatus, getCancellationState, beginCancellation, settleCancellation } = await import('./ingestion-task-state.ts');
const record = { requestId: '1fdfd827-b0da-4fd1-a99b-2f434e7f473b', documentId: 'upload:1fdfd827-b0da-4fd1-a99b-2f434e7f473b', name: 'a.txt', createdAt: '2026-11-30T00:00:00.000Z', phase: 'pending' };
const prefix = `rag.ingestion-cancel.v1:${record.requestId}`;
const canonical = JSON.stringify({ version: 1, requestId: record.requestId, documentId: record.documentId, createdAt: record.createdAt });
function memoryStorage() {
  const entries = new Map();
  return { get length() { throw new Error('task state must not enumerate storage'); }, key() { throw new Error('must not enumerate'); },
    getItem(key) { return entries.get(key) ?? null; }, setItem(key, value) { entries.set(key, String(value)); }, removeItem(key) { entries.delete(key); } };
}
function payload(ingestionState, extra = {}) {
  const status = ingestionState === 'queued' || ingestionState === 'running'
    ? { ingestionState, queueState: 'queued', attemptState: ingestionState === 'running' ? 'staging' : 'queued', currentlyActive: false, backendVerified: false }
    : ingestionState === 'prepared' ? { ingestionState, state: 'unknown', backendVerified: false }
      : { ingestionState, attemptState: 'failed', currentlyActive: false, backendVerified: false, error: { code: `INGESTION_${ingestionState.toUpperCase()}` } };
  return { success: true, requestId: record.requestId, status: { ...status, ...extra } };
}

test('only complete queued/running observations enable cancellation and freeze projection', () => {
  for (const state of ['queued', 'running']) {
    const projected = parseIngestionTaskStatus(payload(state), record);
    assert.equal(projected.stage, state); assert.equal(projected.ingestionState, state);
    assert.equal(projected.phase, 'pending'); assert.equal(projected.canCancel, true); assert.equal(Object.isFrozen(projected), true);
  }
  for (const value of [null, [], {}, { ...payload('queued'), success: false }, { ...payload('queued'), requestId: 'different' },
    payload('queued', { attemptState: 'published' }), payload('queued', { currentlyActive: true }), payload('running', { queueState: 'claimed' }),
    payload('running', { backendVerified: true }), payload('queued', { backendVerified: undefined }), payload('queued', { attemptState: undefined }),
    payload('running', { error: { code: 'INGESTION_FAILED' } })]) {
    const projected = parseIngestionTaskStatus(value, record);
    assert.equal(projected.stage, 'unknown'); assert.equal(projected.canCancel, false); assert.equal(projected.ingestionState, null);
  }
});

test('ingestion terminals and publication terminals remain distinct without fake preparation success', () => {
  const cancelled = parseIngestionTaskStatus(payload('cancelled'), record);
  assert.equal(cancelled.stage, 'cancelled'); assert.equal(cancelled.phase, 'failed'); assert.equal(cancelled.canCancel, false);
  const failed = parseIngestionTaskStatus(payload('failed'), record);
  assert.equal(failed.stage, 'failed'); assert.equal(failed.errorCode, 'INGESTION_FAILED');
  const prepared = parseIngestionTaskStatus(payload('prepared'), record);
  assert.equal(prepared.stage, 'prepared'); assert.equal(prepared.phase, 'unknown'); assert.equal(prepared.canCancel, false);
  for (const attemptState of ['published', 'superseded', 'revoked', 'failed']) {
    const value = { success: true, requestId: record.requestId, status: { ingestionState: 'prepared', queueState: 'claimed', attemptState, currentlyActive: attemptState === 'published', backendVerified: false } };
    const projected = parseIngestionTaskStatus(value, record);
    assert.equal(projected.stage, attemptState); assert.equal(projected.phase, attemptState); assert.equal(projected.ingestionState, 'prepared');
  }
  const inactive = parseIngestionTaskStatus(payload('prepared', { state: undefined, queueState: 'claimed', attemptState: 'published', currentlyActive: false }), record);
  assert.equal(inactive.phase, 'unknown'); assert.equal(inactive.canCancel, false);
  const legacy = parseIngestionTaskStatus({ success: true, requestId: record.requestId, status: { queueState: 'queued', attemptState: 'queued', currentlyActive: false, backendVerified: false } }, record);
  assert.equal(legacy.phase, 'pending'); assert.equal(legacy.canCancel, false); assert.equal(legacy.ingestionState, null);
});

test('safe bounded error codes never expose server message or oversized payloads', () => {
  const status = parseIngestionTaskStatus(payload('failed', { error: { code: 'INGESTION_FAILED', message: 'private backend token' } }), record);
  assert.equal(status.errorCode, 'INGESTION_FAILED'); assert.equal(JSON.stringify(status).includes('private'), false);
  for (const code of ['unsafe detail', 'A'.repeat(65), '<script>', 12, '']) assert.equal(parseIngestionTaskStatus(payload('failed', { error: { code } }), record).errorCode, null);
  assert.equal(parseIngestionTaskStatus(payload('failed', { surprise: 'x'.repeat(32769) }), record).stage, 'unknown');
  const cyclic = payload('queued'); cyclic.self = cyclic;
  assert.equal(parseIngestionTaskStatus(cyclic, record).stage, 'unknown');
});

test('identity validation rejects mismatched or oversized records before storage access', () => {
  const storage = memoryStorage();
  for (const malformed of [{ ...record, requestId: 'bad' }, { ...record, documentId: 'upload:other' }, { ...record, createdAt: 'x'.repeat(1000) }, { ...record, name: '' }]) {
    assert.throws(() => parseIngestionTaskStatus(payload('queued'), malformed), /任务标识/);
    assert.throws(() => beginCancellation(storage, malformed), /任务标识/);
    assert.throws(() => getCancellationState(storage, malformed), /任务标识/);
  }
});

test('canonical intent persists unknown independently of pending/failed publication and never repeats', () => {
  const storage = memoryStorage(); assert.deepEqual(getCancellationState(storage, record), { kind: 'none', blocked: false });
  assert.equal(beginCancellation(storage, record), true); assert.equal(storage.getItem(`${prefix}:intent`), canonical);
  assert.deepEqual(getCancellationState(storage, { ...record, phase: 'failed' }), { kind: 'unknown', blocked: true });
  assert.equal(beginCancellation(storage, record), false);
  assert.deepEqual(getCancellationState(storage, record), { kind: 'unknown', blocked: true });
});

test('only observed ingestion terminals settle existing intent, never queued, unknown, or ACK-shaped data', () => {
  const storage = memoryStorage();
  assert.deepEqual(settleCancellation(storage, record, parseIngestionTaskStatus(payload('cancelled'), record)), { kind: 'none', blocked: false });
  assert.equal(storage.getItem(`${prefix}:resolved:cancelled`), null);
  beginCancellation(storage, record);
  for (const state of ['queued', 'running']) {
    assert.equal(settleCancellation(storage, record, parseIngestionTaskStatus(payload(state), record)).blocked, true);
  }
  const ack = { success: true, requestId: record.requestId, documentId: record.documentId, ingestionState: 'cancelled' };
  assert.equal(settleCancellation(storage, record, parseIngestionTaskStatus(ack, record)).blocked, true);
  assert.deepEqual(settleCancellation(storage, record, parseIngestionTaskStatus(payload('cancelled'), record)), { kind: 'cancelled', blocked: false });
  assert.equal(storage.getItem(`${prefix}:resolved:cancelled`), canonical);
  assert.equal(beginCancellation(storage, record), false);
});

test('failed/prepared observations resolve as not-cancelled and cannot be relabelled cancelled', () => {
  for (const state of ['failed', 'prepared']) {
    const storage = memoryStorage(); beginCancellation(storage, record);
    assert.deepEqual(settleCancellation(storage, record, parseIngestionTaskStatus(payload(state), record)), { kind: 'not-cancelled', blocked: false });
    assert.equal(storage.getItem(`${prefix}:resolved:not-cancelled`), canonical);
    assert.deepEqual(settleCancellation(storage, record, parseIngestionTaskStatus(payload('cancelled'), record)), { kind: 'not-cancelled', blocked: false });
  }
});

test('corrupt, absent-intent and contradictory journal markers fail closed without repair writes', () => {
  for (const writes of [[['intent', '{bad']], [['intent', canonical.replace(record.documentId, 'different')]],
    [['resolved:cancelled', canonical]], [['intent', canonical], ['resolved:cancelled', 'true']],
    [['intent', canonical], ['resolved:cancelled', canonical], ['resolved:not-cancelled', canonical]]]) {
    const storage = memoryStorage(); for (const [suffix, value] of writes) storage.setItem(`${prefix}:${suffix}`, value);
    assert.deepEqual(getCancellationState(storage, record), { kind: 'unknown', blocked: true });
    assert.equal(beginCancellation(storage, record), false);
    assert.deepEqual(settleCancellation(storage, record, parseIngestionTaskStatus(payload('cancelled'), record)), { kind: 'unknown', blocked: true });
    for (const [suffix, value] of writes) assert.equal(storage.getItem(`${prefix}:${suffix}`), value);
  }
});

test('identity drift for the same UUID blocks rather than adopting another document intent', () => {
  const storage = memoryStorage(); beginCancellation(storage, record);
  const changed = { ...record, createdAt: '2026-11-30T01:00:00.000Z' };
  assert.equal(getCancellationState(storage, changed).blocked, true); assert.equal(beginCancellation(storage, changed), false);
  assert.equal(storage.getItem(`${prefix}:intent`), canonical);
});

test('storage failures carry safe operation context and failed resolution retains unknown', () => {
  const readFailure = memoryStorage(); readFailure.getItem = () => { throw new Error('private storage error'); };
  assert.throws(() => getCancellationState(readFailure, record), error => /读取.*取消记录/.test(error.message) && error.cause?.message === 'private storage error');
  const storage = memoryStorage(); const write = storage.setItem;
  storage.setItem = () => { throw new Error('quota'); };
  assert.throws(() => beginCancellation(storage, record), /保存.*取消记录/);
  storage.setItem = write; beginCancellation(storage, record);
  storage.setItem = () => { throw new Error('quota'); };
  assert.throws(() => settleCancellation(storage, record, parseIngestionTaskStatus(payload('cancelled'), record)), /保存.*取消记录/);
  assert.deepEqual(getCancellationState(storage, record), { kind: 'unknown', blocked: true });
});
