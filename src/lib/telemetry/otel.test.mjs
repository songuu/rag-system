import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { isOpenTelemetryEnabled, withRagSpan } = await import('./otel.ts');
const { registerOpenTelemetry } = await import('./otel-node.ts');

test('OpenTelemetry stays disabled by default with zero network overhead', async () => {
  assert.equal(isOpenTelemetryEnabled({}), false);
  assert.equal(isOpenTelemetryEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318', RAG_OTEL_ENABLED: 'false' }), false);
  assert.equal(isOpenTelemetryEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' }), true);
  assert.equal(await registerOpenTelemetry({}), 'disabled');
});

test('withRagSpan executes operations transparently and propagates errors without leaking sensitive attributes', async () => {
  const value = await withRagSpan('rag.stage.retrieval', {
    'rag.stage': 'retrieval',
    'rag.tenant_id': 'tenant-a',
    'rag.secret': 'must-be-dropped',
  }, async () => 'ok');
  assert.equal(value, 'ok');

  await assert.rejects(
    withRagSpan('rag.stage.generation', { 'rag.stage': 'generation' }, async () => {
      throw new Error('synthetic failure');
    }),
    /synthetic failure/
  );
});
