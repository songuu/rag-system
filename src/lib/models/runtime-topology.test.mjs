import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateMultiInstanceReadiness } from './runtime-topology.ts';

test('flags process-local blockers by default and passes when cloud-native multi-instance controls are enabled', () => {
  const defaultReport = evaluateMultiInstanceReadiness({});
  assert.equal(defaultReport.readyForMultiInstance, false);
  assert.ok(defaultReport.issues.some(issue => issue.code === 'PROCESS_LOCAL_PROVIDER_ADMISSION'));
  assert.ok(defaultReport.issues.some(issue => issue.code === 'PROCESS_LOCAL_EMBEDDING_REINDEX'));

  const cloudReady = evaluateMultiInstanceReadiness({
    RAG_MULTI_INSTANCE: 'true',
    RAG_UNIFIED_PUBLICATION_MODE: 'active',
    RAG_PROVIDER_GATEWAY_URL: 'https://llm-gateway.internal',
    RAG_PUBLICATION_ALLOWED_HOSTS: 'elasticsearch,milvus',
    RAG_SOURCE_BLOB_STORE: 's3',
  });
  assert.equal(cloudReady.multiInstanceRequested, true);
  assert.equal(cloudReady.readyForMultiInstance, true);
  assert.deepEqual(cloudReady.issues, []);
});
