import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const moduleOf = source => ({ shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` });
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '../document-parser') return moduleOf(`export async function parseDocument(){return {success:true,document:{content:'intro\\n历史说明\\n报销政策适用于员工',metadata:{parseMethod:'fixture'}}};}`);
  if (specifier === '../documents/publication-view') return moduleOf(`export async function readPublicationSource(){return {bytes:globalThis.__sourceReaderFixtureBytes ?? Buffer.from('fixture'),originalName:'policy.txt'};}`);
  try { return nextResolve(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
    throw error;
  }
} });

const { readPublishedSourceRanges } = await import('./source-reader.ts');

const document = { documentId: 'doc-1', contentVersion: `sha256:${'a'.repeat(64)}`, originalName: 'policy.txt', contentType: 'text/plain', sourceKind: 'upload', byteSize: 7, rawDigest: `sha256:${'b'.repeat(64)}`, milvus: { chunks: [{ trustLevel: 'external' }] } };
const view = { tenantId: 'tenant', corpusId: 'corpus', documents: [document] };
const scope = { tenantId: 'tenant', corpusId: 'corpus', enforceIsolation: true, allowedTrustLevels: ['external'] };

test('source reader returns hashed UTF-16 ranges without chunk identity', async () => {
  const result = await readPublishedSourceRanges({ view, scope, client: {}, documentId: 'doc-1', selector: { query: '报销政策适用于哪些员工', maxCharacters: 10 } });
  assert.ok(result.spans.length >= 1);
  assert.match(result.spans[0].id, /^source-span:/);
  assert.equal(result.spans[0].laneId, 'progressive-source');
  assert.ok(result.spans.some(span => /报销政策/.test(span.content)));
  assert.ok(result.spans.some(span => span.startOffset > 0));
  assert.ok(result.spans.every(span => span.endOffset - span.startOffset === span.content.length));
});

test('source reader rejects invalid explicit ranges', async () => {
  await assert.rejects(() => readPublishedSourceRanges({ view, scope, client: {}, documentId: 'doc-1', selector: { startOffset: 10, endOffset: 2, maxCharacters: 40 } }), error => error?.code === 'SOURCE_REQUEST_INVALID');
});

test('source reader fails closed when published metadata has no size', async () => {
  const unknownByteSizeDocument = { ...document, documentId: 'doc-unknown-size', byteSize: null };
  const unknownByteSizeView = { ...view, documents: [unknownByteSizeDocument] };
  await assert.rejects(() => readPublishedSourceRanges({ view: unknownByteSizeView, scope, client: {}, documentId: unknownByteSizeDocument.documentId,
    selector: { query: 'policy', maxCharacters: 40 } }), error => error?.code === 'SOURCE_READ_UNAVAILABLE' && error?.status === 422);
});

test('source reader enforces the byte budget after authority read', async () => {
  globalThis.__sourceReaderFixtureBytes = Buffer.alloc(2 * 1024 * 1024 + 1);
  try {
    await assert.rejects(() => readPublishedSourceRanges({ view, scope, client: {}, documentId: document.documentId,
      selector: { query: 'policy', maxCharacters: 40 } }), error => error?.code === 'SOURCE_BUDGET_EXCEEDED' && error?.status === 413);
  } finally {
    delete globalThis.__sourceReaderFixtureBytes;
  }
});
