import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
registerHooks({ resolve(s, c, next) {
  if (s === './publication-embedding' && c.parentURL?.endsWith('/ingestion-worker.ts')) return { shortCircuit: true,
    url: 'data:text/javascript,' + encodeURIComponent(`export async function resolvePublicationEmbedding(){return {config:{model:'rag-publication-'+'b'.repeat(64)+':latest',revision:'sha256:'+'a'.repeat(64),dimension:2,indexSchema:'milvus-publication/v1'},async embedDocuments(texts){globalThis.ocrEmbeddingCalls=(globalThis.ocrEmbeddingCalls??0)+1;return texts.map(()=>[1,0]);}};}`) };
  try { return next(s, c); } catch (error) {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s + '.ts', c);
  throw error;
} } });
const { preparePublicationDocument } = await import('./publication-preparation.ts');
const { previewUploadedPublication } = await import('./publication-upload.ts');
const { prepareIngestionPublication } = await import('./ingestion-worker.ts');
const { assertKnowledgePreparationAvailable } = await import('./preparation-settings.ts');
const { createDefaultKnowledgeBaseConfig, assertExecutableKnowledgeConfig, knowledgeConfigDigest, knowledgeIndexFingerprint } = await import('../knowledge/config-schema.ts');
const revision = 'sha256:' + 'a'.repeat(64);
function recipe(enabled = true) {
  const config = createDefaultKnowledgeBaseConfig();
  config.ingestion.parser = 'docling'; config.ingestion.parserRevision = revision; config.ingestion.ocrEnabled = enabled;
  config.embedding.model = 'rag-publication-' + 'b'.repeat(64) + ':latest'; config.embedding.revision = revision; config.embedding.dimension = 2;
  return config;
}
function settings() {
  return { RAG_DOCUMENT_PARSER: 'builtin', RAG_DOCLING_URL: 'http://127.0.0.1:5001', RAG_DOCLING_REVISION: revision, PDF_PARSE_OCR_ENABLED: 'false' };
}
function doclingResponse() {
  return Response.json({ status: 'success', document: { json_content: {
    pages: { '1': { page_no: 1, size: { width: 612, height: 792 } } }, body: { children: [{ $ref: '#/texts/0' }] },
    texts: [{ label: 'text', text: 'SCANNED ALPHA 7319', prov: [{ page_no: 1, bbox: { l: 54, t: 700, r: 320, b: 680, coord_origin: 'BOTTOMLEFT' } }] }],
  } } });
}
async function withSidecar(operation, realFetch) {
  const keys = Object.keys(settings()), before = keys.map(key => process.env[key]), fetch = globalThis.fetch;
  const calls = [];
  Object.assign(process.env, settings());
  globalThis.fetch = async (url, init) => { calls.push(init.body.get('do_ocr')); return realFetch ? realFetch(url, init) : doclingResponse(); };
  try { await operation(calls); } finally {
    globalThis.fetch = fetch;
    keys.forEach((key, index) => { if (before[index] === undefined) delete process.env[key]; else process.env[key] = before[index]; });
  }
}
test('Docling OCR is executable only through the frozen recipe; builtin OCR remains unsupported', () => {
  const enabled = recipe();
  assert.doesNotThrow(() => assertExecutableKnowledgeConfig(enabled));
  assert.doesNotThrow(() => assertKnowledgePreparationAvailable(enabled, settings()));
  const builtin = recipe(); builtin.ingestion.parser = 'builtin';
  assert.throws(() => assertExecutableKnowledgeConfig(builtin), error => error.code === 'KNOWLEDGE_CONFIG_UNSUPPORTED');
  assert.throws(() => assertKnowledgePreparationAvailable(enabled, { ...settings(), RAG_DOCLING_REVISION: 'sha256:' + 'c'.repeat(64) }), error => error.code === 'KNOWLEDGE_CONFIG_UNSUPPORTED');
});
test('OCR changes recipe/hash even when the sidecar returns identical text; default-off identities are stable', async () => {
  await withSidecar(async calls => {
    const bytes = Buffer.from('synthetic PDF identity'), signal = new AbortController().signal;
    const before = await preparePublicationDocument(bytes, 'scan.pdf', {}, signal, recipe(false));
    const enabled = await preparePublicationDocument(bytes, 'scan.pdf', {}, signal, recipe(true));
    const after = await preparePublicationDocument(bytes, 'scan.pdf', {}, signal, recipe(false));
    assert.deepEqual(calls, ['false', 'true', 'false']);
    assert.equal(before.chunkHash, after.chunkHash); assert.equal(before.configurationDigest, after.configurationDigest);
    assert.notEqual(enabled.chunkHash, before.chunkHash); assert.notEqual(enabled.configurationDigest, before.configurationDigest);
    assert.equal(enabled.documentVersion, before.documentVersion); assert.equal(enabled.identityBytes.equals(bytes), true);
    assert.equal(enabled.ocrState, 'requested'); assert.equal(enabled.chunks[0].metadata.ocrState, 'requested');
    for (const chunk of enabled.chunks) assert.doesNotThrow(() => enabled.verifySourceChunk(chunk));
  });
});
test('preview and worker preparation use the same OCR flag, hash and source coordinates', async () => {
  await withSidecar(async calls => {
    const config = recipe(), bytes = Buffer.from('synthetic scan identity');
    const knowledge = { source: 'active', scope: { tenantId: 'test', corpusId: 'test' }, revision: '1', headVersion: '1',
      config, configDigest: knowledgeConfigDigest(config), indexFingerprint: knowledgeIndexFingerprint(config) };
    const preview = await previewUploadedPublication({ requestId: '7c4c948a-c77d-4bb1-a702-27949fc7bf99', filename: 'scan.pdf',
      contentType: 'application/pdf', contentBase64: bytes.toString('base64') }, new AbortController().signal, 30000, knowledge);
    const worker = await preparePublicationDocument(bytes, 'scan.pdf', {}, new AbortController().signal, config);
    assert.deepEqual(calls, ['true', 'true']); assert.equal(preview.ocrState, 'requested');
    assert.equal(preview.chunkHash, worker.chunkHash); assert.equal(preview.configurationDigest, worker.configurationDigest);
    assert.deepEqual(preview.chunks[0].sourceRegions, worker.chunks[0].metadata.sourceRegions);
  });
});
test('actual worker preparation persists OCR provenance and rejects an old preview before embedding', async () => {
  await withSidecar(async () => {
    const config = recipe(), bytes = Buffer.from('%PDF-1.4 synthetic scan identity');
    const knowledge = { source: 'active', scope: { tenantId: 'test', corpusId: 'test' }, revision: '1', headVersion: '1',
      config, configDigest: knowledgeConfigDigest(config), indexFingerprint: knowledgeIndexFingerprint(config) };
    const preview = await previewUploadedPublication({ requestId: '7c4c948a-c77d-4bb1-a702-27949fc7bf99', filename: 'scan.pdf',
      contentType: 'application/pdf', contentBase64: bytes.toString('base64') }, new AbortController().signal, 30000, knowledge);
    const job = { tenantId: 'test', corpusId: 'test', documentId: 'upload:7c4c948a-c77d-4bb1-a702-27949fc7bf99',
      filename: 'scan.pdf', contentType: 'application/pdf', knowledge, expectedChunkHash: preview.chunkHash };
    globalThis.ocrEmbeddingCalls = 0;
    const asset = await prepareIngestionPublication(job, bytes, new AbortController().signal, async () => {});
    assert.equal(globalThis.ocrEmbeddingCalls, 1);
    const chunks = JSON.parse(asset.chunksJson);
    assert.ok(chunks.length > 0);
    for (const chunk of chunks) {
      const metadata = JSON.parse(chunk.metadataJson);
      assert.equal(metadata.ocrState, 'requested'); assert.equal(metadata.preparationHash, preview.chunkHash);
    }
    const noOcr = recipe(false);
    const old = await preparePublicationDocument(bytes, 'scan.pdf', {}, new AbortController().signal, noOcr);
    globalThis.ocrEmbeddingCalls = 0;
    await assert.rejects(prepareIngestionPublication({ ...job, expectedChunkHash: old.chunkHash }, bytes,
      new AbortController().signal, async () => {}), error => error.code === 'PUBLICATION_PREVIEW_CHANGED');
    assert.equal(globalThis.ocrEmbeddingCalls, 0);
    assert.notEqual(knowledgeIndexFingerprint(config), knowledgeIndexFingerprint(noOcr));
  });
});
test('legacy TXT with the PDF OCR flag never claims OCR was requested for plain text', async () => {
  const before = process.env.PDF_PARSE_OCR_ENABLED;
  process.env.PDF_PARSE_OCR_ENABLED = 'true';
  try {
    const result = await preparePublicationDocument(Buffer.from('plain text'), 'plain.txt', {}, new AbortController().signal);
    assert.equal(result.ocrState, 'not-applicable'); assert.equal(result.chunks[0].metadata.ocrState, undefined);
  } finally { if (before === undefined) delete process.env.PDF_PARSE_OCR_ENABLED; else process.env.PDF_PARSE_OCR_ENABLED = before; }
});
test('upload/preview request fields cannot override the frozen OCR recipe', async () => {
  await withSidecar(async calls => {
    const base = { requestId: '7c4c948a-c77d-4bb1-a702-27949fc7bf99', filename: 'scan.pdf', contentType: 'application/pdf', contentBase64: 'YQ==' };
    for (const extra of [{ ocrEnabled: true }, { ingestion: { ocrEnabled: true } }]) {
      await assert.rejects(previewUploadedPublication({ ...base, ...extra }, new AbortController().signal), error => error.code === 'INGESTION_INVALID');
    }
    assert.equal(calls.length, 0);
  });
});
test('legacy global OCR flags do not implicitly enable the new Docling path', async () => {
  await withSidecar(async calls => {
    process.env.RAG_DOCUMENT_PARSER = 'docling'; process.env.PDF_PARSE_OCR_ENABLED = 'true';
    await assert.rejects(preparePublicationDocument(Buffer.from('scan'), 'scan.pdf', {}, new AbortController().signal),
      error => error.code === 'DOCUMENT_OCR_UNSUPPORTED');
    assert.equal(calls.length, 0);
  });
});

test('real isolated OCR output survives preview and the actual Worker asset builder', {
  skip: !process.env.RAG_DOCLING_TEST_CONTAINER_ID, timeout: 120000,
}, async () => {
  const containerId = process.env.RAG_DOCLING_TEST_CONTAINER_ID, imageRevision = process.env.RAG_DOCLING_TEST_REVISION;
  assert.match(containerId, /^[a-f0-9]{64}$/); assert.match(imageRevision ?? '', /^sha256:[a-f0-9]{64}$/);
  const inspected = spawnSync('docker', ['inspect', containerId], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.equal(inspected.status, 0);
  const container = JSON.parse(inspected.stdout)[0], token = container.Config.Labels?.['rag.docling-smoke'];
  assert.match(token ?? '', /^[a-f0-9-]{36}$/);
  assert.equal(container.Name, '/rag-docling-smoke-' + token); assert.equal(container.Id, containerId);
  assert.equal(container.Config.Image, 'quay.io/docling-project/docling-serve-cpu@' + imageRevision);
  assert.equal(container.HostConfig.ReadonlyRootfs, true);
  assert.equal(Object.keys(container.HostConfig.PortBindings ?? {}).length, 0);
  assert.ok(container.Mounts.every(mount => mount.Type === 'tmpfs' && mount.Destination === '/tmp'));
  // Only the HTTP transport is bridged into the isolated network. Preparation,
  // preview, source verification and immutable asset construction run unchanged.
  // Embedding remains a fixture; there are no model or database credentials here.
  const python = "import sys,json,base64,urllib.request,urllib.error\nreq=urllib.request.Request('http://127.0.0.1:5001/v1/convert/file',data=sys.stdin.buffer.read(3*1024*1024),headers={'Content-Type':sys.argv[1]},method='POST')\ntry:\n r=urllib.request.urlopen(req,timeout=25)\nexcept urllib.error.HTTPError as e:\n r=e\nprint(json.dumps({'status':r.code,'body':base64.b64encode(r.read(8*1024*1024+1)).decode('ascii')}))";
  const bridge = async (url, init) => {
    init.signal?.throwIfAborted();
    assert.equal(String(url), 'http://127.0.0.1:5001/v1/convert/file');
    const request = new Request(url, init), body = Buffer.from(await request.arrayBuffer());
    assert.ok(body.byteLength <= 3 * 1024 * 1024);
    const converted = spawnSync('docker', ['exec', '-i', containerId, 'python', '-c', python, request.headers.get('content-type')],
      { input: body, encoding: 'utf8', timeout: 28000, maxBuffer: 12 * 1024 * 1024, windowsHide: true });
    assert.equal(converted.status, 0); init.signal?.throwIfAborted();
    const wire = JSON.parse(converted.stdout);
    return new Response(Buffer.from(wire.body, 'base64'), { status: wire.status, headers: { 'content-type': 'application/json' } });
  };
  const bytes = await readFile(new URL('./fixtures/docling-smoke/scan.pdf', import.meta.url));
  const manifest = JSON.parse(await readFile(new URL('./fixtures/docling-smoke/manifest.json', import.meta.url), 'utf8'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.scan.sha256);
  await withSidecar(async calls => {
    process.env.RAG_DOCLING_REVISION = imageRevision;
    const config = recipe(); config.ingestion.parserRevision = imageRevision;
    const knowledge = { source: 'active', scope: { tenantId: 'test', corpusId: 'test' }, revision: '1', headVersion: '1',
      config, configDigest: knowledgeConfigDigest(config), indexFingerprint: knowledgeIndexFingerprint(config) };
    const input = { requestId: '7c4c948a-c77d-4bb1-a702-27949fc7bf99', filename: 'scan.pdf', contentType: 'application/pdf', contentBase64: bytes.toString('base64') };
    const preview = await previewUploadedPublication(input, new AbortController().signal, 30000, knowledge);
    assert.equal(preview.ocrState, 'requested'); assert.match(preview.chunks.map(chunk => chunk.content).join('\n'), /7319/);
    const job = { tenantId: 'test', corpusId: 'test', documentId: 'upload:' + input.requestId, filename: input.filename,
      contentType: input.contentType, knowledge, expectedChunkHash: preview.chunkHash };
    globalThis.ocrEmbeddingCalls = 0;
    const asset = await prepareIngestionPublication(job, bytes, new AbortController().signal, async () => {});
    assert.equal(asset.sourceBytes.equals(bytes), true); assert.ok(globalThis.ocrEmbeddingCalls > 0);
    for (const chunk of JSON.parse(asset.chunksJson)) {
      const metadata = JSON.parse(chunk.metadataJson);
      assert.equal(metadata.ocrState, 'requested'); assert.equal(metadata.preparationHash, preview.chunkHash);
      assert.equal(metadata.sourceRegions[0].pageNumber, 1);
    }
    globalThis.ocrEmbeddingCalls = 0;
    await assert.rejects(prepareIngestionPublication({ ...job, expectedChunkHash: 'sha256:' + '0'.repeat(64) }, bytes,
      new AbortController().signal, async () => {}), error => error.code === 'PUBLICATION_PREVIEW_CHANGED');
    assert.equal(globalThis.ocrEmbeddingCalls, 0);
    const disabled = structuredClone(knowledge); disabled.config.ingestion.ocrEnabled = false;
    await assert.rejects(previewUploadedPublication(input, new AbortController().signal, 30000, disabled), error => error.code === 'DOCUMENT_OCR_REQUIRED');
    assert.deepEqual(calls, ['true', 'true', 'true', 'false']);
  }, bridge);
});
