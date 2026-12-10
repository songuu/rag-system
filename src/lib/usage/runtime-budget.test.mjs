import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  executeWithRuntimeBudget,
  mapEvalUsageToMeasuredWorkUsage,
  resolveRuntimeBudgetConfig,
} = await import('./runtime-budget.ts');
const { InMemoryQuotaStore, QuotaExceededError, QuotaStoreError } = await import('./quota-store.ts');
const { InMemoryUsageLedger } = await import('./usage-ledger.ts');
const { classifyCapacityHttpError } = await import('./budget-reservation.ts');
const { ProviderAdmissionError } = await import('../models/provider-admission.ts');
const {
  captureAskProviderUsage,
  observeProviderInvocation,
  peekCurrentAskProviderUsage,
} = await import('../rag/core/provider-usage-observer.ts');

test('runtime budget is transparent when RAG_USAGE_QUOTA_MODE is not active', async () => {
  const cfg = resolveRuntimeBudgetConfig({});
  assert.equal(cfg.enabled, false);
  const value = await executeWithRuntimeBudget(
    {
      tenantId: 'tenant-a',
      corpusId: 'corpus-a',
      actorId: 'actor-1',
      operationKind: 'ask',
      idempotencyKey: 'req-1',
      estimatedTokens: 500,
      env: {},
      postgresClient: null,
    },
    async () => ({ value: 'ok' }),
  );
  assert.equal(value, 'ok');
});

test('runtime budget fails closed (503) when active without a transaction-capable postgres client', async () => {
  await assert.rejects(
    executeWithRuntimeBudget(
      {
        tenantId: 'tenant-a',
        corpusId: 'corpus-a',
        actorId: 'actor-1',
        operationKind: 'ask',
        idempotencyKey: 'req-missing-db',
        estimatedTokens: 500,
        env: { RAG_USAGE_QUOTA_MODE: 'active' },
        postgresClient: null,
      },
      async () => ({ value: 'never' }),
    ),
    err => err instanceof QuotaStoreError && err.status === 503,
  );
});

test('capacity error classification cleanly distinguishes 429 workspace quota vs 503 provider saturation', () => {
  const quotaErr = classifyCapacityHttpError(new QuotaExceededError('rpm', 15, 'RPM exceeded'));
  assert.equal(quotaErr?.status, 429);
  assert.equal(quotaErr?.retryAfterSeconds, 15);
  assert.equal(quotaErr?.code, 'WORKSPACE_QUOTA_EXCEEDED');

  const admissionErr = classifyCapacityHttpError(new ProviderAdmissionError('PROVIDER_QUEUE_FULL'));
  assert.equal(admissionErr?.status, 503);
  assert.equal(admissionErr?.retryAfterSeconds, 3);
  assert.equal(admissionErr?.code, 'PROVIDER_QUEUE_FULL');
});

test('mapEvalUsageToMeasuredWorkUsage separates measured, estimated, and unknown accounting honestly', () => {
  const rates = { inputMicroUsdPerMillionTokens: 1_000_000, outputMicroUsdPerMillionTokens: 2_000_000 };
  const measured = mapEvalUsageToMeasuredWorkUsage(
    {
      tokens: { measurement: 'provider', inputTokens: 500, outputTokens: 250 },
      calls: { generation: 1, embedding: 1, rerank: 0 },
      latencyMs: { total: 100, generation: 80, rerank: 0 },
    },
    { estimatedCostMicroUsd: 1200, model: 'qwen', rates },
  );
  assert.equal(measured.measurementKind, 'measured');
  assert.equal(measured.inputTokens, 500);
  assert.equal(measured.outputTokens, 250);
  assert.equal(measured.actualCostMicroUsd, 1000);

  const partial = mapEvalUsageToMeasuredWorkUsage(
    {
      tokens: { measurement: 'partial', inputTokens: 300 },
      calls: { generation: 1, embedding: 0, rerank: 0 },
      latencyMs: { total: 90, generation: 90, rerank: 0 },
    },
    { estimatedCostMicroUsd: 900, model: 'qwen', rates },
  );
  assert.equal(partial.measurementKind, 'estimated');
  assert.equal(partial.inputTokens, 300);
  assert.equal(partial.outputTokens, null);

  const unknown = mapEvalUsageToMeasuredWorkUsage(
    {
      tokens: { measurement: 'unavailable' },
      calls: { generation: 1, embedding: 0, rerank: 0 },
      latencyMs: { total: 50, generation: 50, rerank: 0 },
    },
    { estimatedCostMicroUsd: 800, model: 'qwen', rates },
  );
  assert.equal(unknown.measurementKind, 'unknown');
  assert.equal(unknown.actualCostMicroUsd, null);
  assert.equal(unknown.estimatedCostMicroUsd, 800);
});

test('executeWithRuntimeBudget enforces concurrency quota (429) and records settled & failed usage entries', async () => {
  const quotaStore = new InMemoryQuotaStore();
  quotaStore.setPolicy({
    tenantId: 'tenant-live',
    queryRpm: 10,
    queryTpm: 10000,
    maxConcurrentJobs: 1,
    maxStorageBytes: 10_000_000,
    monthlyCostMicroUsd: 500_000,
  });
  const ledger = new InMemoryUsageLedger();

  let releaseFirst;
  const firstHold = new Promise(resolve => { releaseFirst = resolve; });

  const firstRun = executeWithRuntimeBudget(
    {
      tenantId: 'tenant-live',
      corpusId: 'corpus-1',
      actorId: 'actor-1',
      operationKind: 'ask',
      idempotencyKey: 'ask:1',
      estimatedTokens: 1000,
      estimatedCostMicroUsd: 500,
      quotaStore,
      ledger,
    },
    async () => {
      await firstHold;
      return {
        value: 'done-1',
        usage: {
          measurementKind: 'measured',
          inputTokens: 400,
          outputTokens: 100,
          actualCostMicroUsd: 350,
          estimatedCostMicroUsd: 500,
        },
      };
    },
  );

  // While firstRun holds the single concurrency slot, secondRun must receive 429 QuotaExceededError.
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(
    executeWithRuntimeBudget(
      {
        tenantId: 'tenant-live',
        corpusId: 'corpus-1',
        actorId: 'actor-2',
        operationKind: 'ask',
        idempotencyKey: 'ask:2',
        estimatedTokens: 500,
        estimatedCostMicroUsd: 200,
        quotaStore,
        ledger,
      },
      async () => ({ value: 'blocked' }),
    ),
    err => err instanceof QuotaExceededError && err.status === 429 && err.dimension === 'concurrency',
  );

  releaseFirst();
  assert.equal(await firstRun, 'done-1');

  // After completion, a failing execution still records an unknown-cost ledger entry and releases concurrency.
  await assert.rejects(
    executeWithRuntimeBudget(
      {
        tenantId: 'tenant-live',
        corpusId: 'corpus-1',
        actorId: 'actor-2',
        operationKind: 'ingestion',
        idempotencyKey: 'ing:3',
        estimatedTokens: 500,
        estimatedCostMicroUsd: 200,
        quotaStore,
        ledger,
      },
      async () => {
        throw new Error('upstream provider dropped');
      },
    ),
    /upstream provider dropped/,
  );

  const summary = await ledger.summarizeTenant('tenant-live');
  assert.equal(summary.totalEntries, 2);
  assert.equal(summary.measuredCostMicroUsd, 350);
  assert.equal(summary.unknownMeasurementCount, 1);
  assert.equal(summary.failedOrCancelledCount, 1);
  assert.equal(await quotaStore.getActiveConcurrencyCount('tenant-live'), 0);
});

test('peekCurrentAskProviderUsage settles real measured tokens inside an active captureAskProviderUsage scope', async () => {
  const quotaStore = new InMemoryQuotaStore();
  quotaStore.setPolicy({
    tenantId: 'tenant-measured',
    queryRpm: 10,
    queryTpm: 10000,
    maxConcurrentJobs: 2,
    maxStorageBytes: 10_000_000,
    monthlyCostMicroUsd: 500_000,
  });
  const ledger = new InMemoryUsageLedger();
  const rates = { inputMicroUsdPerMillionTokens: 1_000_000, outputMicroUsdPerMillionTokens: 2_000_000 };

  await captureAskProviderUsage(async () =>
    executeWithRuntimeBudget(
      {
        tenantId: 'tenant-measured',
        corpusId: 'corpus-1',
        actorId: 'actor-1',
        operationKind: 'ask',
        idempotencyKey: 'ask:live-measured',
        estimatedTokens: 1000,
        estimatedCostMicroUsd: 500,
        quotaStore,
        ledger,
      },
      async () => {
        await observeProviderInvocation('generation', async () => ({
          content: 'ok',
          usage_metadata: { input_tokens: 600, output_tokens: 200 },
        }));
        const live = peekCurrentAskProviderUsage();
        return {
          value: Response.json({ success: true }),
          usage: mapEvalUsageToMeasuredWorkUsage(live, {
            estimatedCostMicroUsd: 500,
            model: 'qwen',
            rates,
          }),
        };
      },
    ),
  );

  const summary = await ledger.summarizeTenant('tenant-measured');
  assert.equal(summary.totalEntries, 1);
  assert.equal(summary.measuredInputTokens, 600);
  assert.equal(summary.measuredOutputTokens, 200);
  assert.equal(summary.measuredCostMicroUsd, 1000);
  assert.equal(summary.unknownMeasurementCount, 0);
});
