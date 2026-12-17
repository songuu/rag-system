import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildContentAddressedObjectKey,
  readSourceBlobWithIntegrity,
  resolveSourceBlobOffloadConfig,
  storeSourceBlobWithOffload,
} from './source-blob-offload.ts';

test('defaults to postgres inline storage and requires bucket when s3 offload is selected', () => {
  const defaultCfg = resolveSourceBlobOffloadConfig({});
  assert.equal(defaultCfg.backend, 'postgres');
  assert.throws(() => resolveSourceBlobOffloadConfig({ RAG_SOURCE_BLOB_STORE: 's3' }), /RAG_SOURCE_BLOB_S3_BUCKET/);
  const s3Cfg = resolveSourceBlobOffloadConfig({
    RAG_SOURCE_BLOB_STORE: 's3',
    RAG_SOURCE_BLOB_S3_BUCKET: 'rag-blobs',
    RAG_SOURCE_BLOB_S3_THRESHOLD_BYTES: '16',
  });
  assert.equal(s3Cfg.backend, 's3');
  assert.equal(s3Cfg.bucket, 'rag-blobs');
  assert.equal(s3Cfg.thresholdBytes, 16);
});

test('offloads payloads above threshold to S3 with content-addressed key and verifies sha256 on readback', async () => {
  const objects = new Map();
  const s3Port = {
    async putObject({ bucket, key, body }) { objects.set(`${bucket}/${key}`, Buffer.from(body)); },
    async getObject({ bucket, key }) { return objects.get(`${bucket}/${key}`); },
  };
  const config = resolveSourceBlobOffloadConfig({
    RAG_SOURCE_BLOB_STORE: 's3',
    RAG_SOURCE_BLOB_S3_BUCKET: 'corpus-blobs',
    RAG_SOURCE_BLOB_S3_THRESHOLD_BYTES: '10',
  });

  const small = await storeSourceBlobWithOffload({
    tenantId: 'tenant-1', corpusId: 'corpus-1', contentType: 'text/plain',
    bytes: Buffer.from('tiny'), config, s3Port,
  });
  assert.equal(small.storage, 'postgres');
  assert.equal(objects.size, 0);

  const largePayload = Buffer.from('large-pdf-document-payload-for-s3-offload');
  const offloaded = await storeSourceBlobWithOffload({
    tenantId: 'tenant-1', corpusId: 'corpus-1', contentType: 'application/pdf',
    bytes: largePayload, config, s3Port,
  });
  assert.equal(offloaded.storage, 's3');
  assert.equal(offloaded.bucket, 'corpus-blobs');
  assert.ok(offloaded.objectKey.startsWith('rag-source-blobs/v1/tenant-1/corpus-1/'));
  assert.equal(objects.size, 1);

  const readBack = await readSourceBlobWithIntegrity({ pointer: offloaded, config, s3Port });
  assert.deepEqual(readBack, largePayload);

  // Tampered S3 bytes must fail closed.
  objects.set(`${offloaded.bucket}/${offloaded.objectKey}`, Buffer.from('tampered-bytes-of-different-content-length'));
  await assert.rejects(
    readSourceBlobWithIntegrity({ pointer: offloaded, config, s3Port }),
    /integrity check failed/
  );
});

test('rejects unsafe tenant/corpus path traversal segments in object keys', () => {
  assert.throws(() => buildContentAddressedObjectKey({
    prefix: 'p', tenantId: '../escape', corpusId: 'c', sha256Hex: 'a'.repeat(64),
  }), /Invalid S3 key segment/);
});
