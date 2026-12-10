import assert from 'node:assert/strict';
import test from 'node:test';
const instrumentationModule = await import('./instrumentation.ts');
const instrumentation = instrumentationModule.default ?? instrumentationModule;

test('classifies transient PostgreSQL startup errors', () => {
  assert.equal(instrumentation.isTransientPostgresStartupError({ code: '57P03' }), true);
  assert.equal(instrumentation.isTransientPostgresStartupError({ code: '28P01' }), false);
});

test('retries transient hydration and preserves permanent failures', async () => {
  let calls = 0;
  assert.equal(await instrumentation.hydrateEmbeddingIndexAtStartup(async () => {
    calls += 1;
    if (calls < 2) throw Object.assign(new Error('database system is starting up'), { code: '57P03' });
  }, { attempts: 2, delayMs: 0 }), 'hydrated');
  assert.equal(calls, 2);

  await assert.rejects(() => instrumentation.hydrateEmbeddingIndexAtStartup(async () => {
    throw Object.assign(new Error('password authentication failed'), { code: '28P01' });
  }, { attempts: 2, delayMs: 0 }), /password authentication failed/);
});
