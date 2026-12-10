import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { InMemoryUsageLedger, UsageLedgerError } = await import('./usage-ledger.ts');
const { InMemoryQuotaStore, QuotaExceededError } = await import('./quota-store.ts');
const { classifyCapacityHttpError, withWorkspaceBudgetReservation } = await import('./budget-reservation.ts');
const { ProviderAdmissionError } = await import('../models/provider-admission.ts');

function makePolicy(overrides = {}) {
  return {
    tenantId: 'tenant-t13',
    queryRpm: 10,
    queryTpm: 10_000,
    maxConcurrentJobs: 2,
    maxStorageBytes: 1024 * 1024,
    monthlyCostMicroUsd: 100_000,
    ...overrides,
  };
}

test('T13: dual-instance concurrency obeys workspace limit and returns HTTP 429 with Retry-After', async () => {
  const quotaStore = new InMemoryQuotaStore([makePolicy({ maxConcurrentJobs: 1 })]);
  const ledger = new InMemoryUsageLedger();

  let releaseInstanceA;
  const instanceAGate = new Promise(resolve => { releaseInstanceA = resolve; });

  const instanceAPromise = withWorkspaceBudgetReservation({
    quotaStore,
    ledger,
    tenantId: 'tenant-t13',
    corpusId: 'corpus-1',
    actorId: 'user-1',
    operationKind: 'ask',
    idempotencyKey: 'req-a',
    instanceId: 'web-instance-a',
    estimatedTokens: 500,
    estimatedCostMicroUsd: 500,
  }, async () => {
    await instanceAGate;
    return {
      value: 'ok-a',
      usage: { measurementKind: 'measured', inputTokens: 300, outputTokens: 120, actualCostMicroUsd: 420 },
    };
  });

  // Instance B contends while Instance A holds the single concurrency slot.
  await assert.rejects(
    () => withWorkspaceBudgetReservation({
      quotaStore,
      ledger,
      tenantId: 'tenant-t13',
      corpusId: 'corpus-1',
      actorId: 'user-2',
      operationKind: 'ask',
      idempotencyKey: 'req-b',
      instanceId: 'web-instance-b',
      estimatedTokens: 500,
      estimatedCostMicroUsd: 500,
    }, async () => ({ value: 'should-not-run' })),
    error => {
      const http = classifyCapacityHttpError(error);
      assert.ok(error instanceof QuotaExceededError);
      assert.equal(error.dimension, 'concurrency');
      assert.equal(http?.status, 429);
      assert.ok(http && http.retryAfterSeconds >= 1);
      return true;
    },
  );

  releaseInstanceA();
  const resA = await instanceAPromise;
  assert.equal(resA.value, 'ok-a');
  assert.equal(await quotaStore.getActiveConcurrencyCount('tenant-t13'), 0);
});

test('T13: lease expiry does NOT prematurely free compute quota while work is still running', async () => {
  const quotaStore = new InMemoryQuotaStore([makePolicy({ maxConcurrentJobs: 1 })]);
  const reservation = await quotaStore.acquireReservation({
    tenantId: 'tenant-t13',
    corpusId: 'corpus-1',
    actorId: 'worker-1',
    operationKind: 'ingestion',
    idempotencyKey: 'long-job',
    instanceId: 'worker-a',
    estimatedTokens: 1000,
    estimatedCostMicroUsd: 1000,
    leaseMs: 1000,
  });

  const expired = await quotaStore.markLeaseExpiredStillRunning(reservation.reservationId);
  assert.equal(expired?.status, 'expired_still_running');
  assert.equal(expired?.computeFinished, false);
  assert.equal(await quotaStore.getActiveConcurrencyCount('tenant-t13'), 1);

  await assert.rejects(
    () => quotaStore.acquireReservation({
      tenantId: 'tenant-t13',
      corpusId: 'corpus-1',
      actorId: 'worker-2',
      operationKind: 'ingestion',
      idempotencyKey: 'second-job',
      instanceId: 'worker-b',
      estimatedTokens: 1000,
      estimatedCostMicroUsd: 1000,
    }),
    err => err instanceof QuotaExceededError && err.dimension === 'concurrency',
  );

  await quotaStore.settleReservation({ reservationId: reservation.reservationId, status: 'settled', actualCostMicroUsd: 900 });
  assert.equal(await quotaStore.getActiveConcurrencyCount('tenant-t13'), 0);
});

test('T13: unknown provider usage, cancellation, and disconnect record honest separate billing facts without zeroing unknown cost', async () => {
  const quotaStore = new InMemoryQuotaStore([makePolicy({ maxConcurrentJobs: 4, monthlyCostMicroUsd: 10_000 })]);
  const ledger = new InMemoryUsageLedger();

  // 1. Unknown usage from provider
  const unknownRes = await withWorkspaceBudgetReservation({
    quotaStore,
    ledger,
    tenantId: 'tenant-t13',
    corpusId: 'corpus-1',
    actorId: 'user-1',
    operationKind: 'enrichment',
    idempotencyKey: 'unknown-1',
    instanceId: 'inst-1',
    estimatedTokens: 400,
    estimatedCostMicroUsd: 800,
  }, async () => ({
    value: 'done',
    usage: { measurementKind: 'unknown', inputTokens: null, outputTokens: null, actualCostMicroUsd: null },
  }));
  assert.equal(unknownRes.ledgerEntry.measurementKind, 'unknown');
  assert.equal(unknownRes.ledgerEntry.actualCostMicroUsd, null);

  // 2. Cancelled / disconnected request still leaves an immutable ledger record and frees concurrency after exit
  const controller = new AbortController();
  await assert.rejects(
    () => withWorkspaceBudgetReservation({
      quotaStore,
      ledger,
      tenantId: 'tenant-t13',
      corpusId: 'corpus-1',
      actorId: 'user-1',
      operationKind: 'ask',
      idempotencyKey: 'cancel-1',
      instanceId: 'inst-1',
      estimatedTokens: 400,
      estimatedCostMicroUsd: 800,
      signal: controller.signal,
    }, async () => {
      controller.abort();
      throw new DOMException('Client disconnected', 'AbortError');
    }),
    { name: 'AbortError' },
  );

  // 3. Measured entry
  await withWorkspaceBudgetReservation({
    quotaStore,
    ledger,
    tenantId: 'tenant-t13',
    corpusId: 'corpus-1',
    actorId: 'user-1',
    operationKind: 'ask',
    idempotencyKey: 'measured-1',
    instanceId: 'inst-2',
    estimatedTokens: 300,
    estimatedCostMicroUsd: 300,
  }, async () => ({
    value: 'ok',
    usage: { measurementKind: 'measured', inputTokens: 200, outputTokens: 50, actualCostMicroUsd: 250 },
  }));

  const summary = await ledger.summarizeTenant('tenant-t13');
  assert.equal(summary.totalEntries, 3);
  assert.equal(summary.measuredCostMicroUsd, 250);
  assert.equal(summary.unknownMeasurementCount, 2);
  assert.equal(summary.failedOrCancelledCount, 1);
  assert.equal(await quotaStore.getActiveConcurrencyCount('tenant-t13'), 0);
});

test('T13: ledger settlement replay is idempotent and conflicting replay fails with 409', async () => {
  const ledger = new InMemoryUsageLedger();
  const base = {
    reservationId: '33333333-3333-4333-8333-333333333333',
    tenantId: 'tenant-t13',
    corpusId: 'corpus-1',
    actorId: 'user-1',
    operationKind: 'ask',
    measurementKind: 'measured',
    outcome: 'completed',
    inputTokens: 100,
    outputTokens: 50,
    actualCostMicroUsd: 150,
    estimatedCostMicroUsd: 200,
  };
  const first = await ledger.recordIdempotent(base);
  const replayed = await ledger.recordIdempotent(base);
  assert.equal(replayed.ledgerId, first.ledgerId);

  await assert.rejects(
    () => ledger.recordIdempotent({ ...base, actualCostMicroUsd: 999 }),
    err => err instanceof UsageLedgerError && err.code === 'USAGE_LEDGER_CONFLICT' && err.status === 409,
  );
});

test('T13: distinguishes HTTP 429 workspace quota from HTTP 503 ProviderAdmissionError', () => {
  const quotaErr = classifyCapacityHttpError(new QuotaExceededError('cost', 60, 'Cost ceiling reached'));
  assert.deepEqual(quotaErr, {
    status: 429,
    code: 'WORKSPACE_QUOTA_EXCEEDED',
    retryAfterSeconds: 60,
    message: 'Cost ceiling reached',
  });

  const providerErr = classifyCapacityHttpError(new ProviderAdmissionError('PROVIDER_QUEUE_FULL'));
  assert.equal(providerErr?.status, 503);
  assert.equal(providerErr?.code, 'PROVIDER_QUEUE_FULL');
  assert.equal(providerErr?.retryAfterSeconds, 3);
});
