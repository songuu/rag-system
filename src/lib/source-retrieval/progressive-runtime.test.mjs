import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const moduleOf = source => ({ shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` });
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === './source-reader') return moduleOf(`
    export async function readPublishedSourceRanges(input) {
      return { documentId: input.documentId, documentVersion: 'sha256:${'c'.repeat(64)}', source: 'policy.txt',
        sourceTextHash: 'sha256:${'d'.repeat(64)}', parserRevision: 'builtin-document-parser/v1',
        spans: [
          { id: 'source-span:one', tenantId: 'tenant', corpusId: 'corpus', documentId: input.documentId,
            documentVersion: 'sha256:${'c'.repeat(64)}', source: 'policy.txt', content: 'A'.repeat(120),
            sourceTextHash: 'sha256:${'d'.repeat(64)}', parserRevision: 'builtin-document-parser/v1',
            startOffset: 0, endOffset: 120, trustLevel: 'external', laneId: 'progressive-source', metadata: {} },
          { id: 'source-span:two', tenantId: 'tenant', corpusId: 'corpus', documentId: input.documentId,
            documentVersion: 'sha256:${'c'.repeat(64)}', source: 'policy.txt', content: 'B'.repeat(120),
            sourceTextHash: 'sha256:${'d'.repeat(64)}', parserRevision: 'builtin-document-parser/v1',
            startOffset: 120, endOffset: 240, trustLevel: 'external', laneId: 'progressive-source', metadata: {} },
        ] };
    }
  `);
  try { return nextResolve(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
    throw error;
  }
} });

const { runProgressiveSourceRetrieval } = await import('./progressive-runtime.ts');

const digest = `sha256:${'a'.repeat(64)}`;
const view = {
  tenantId: 'tenant', corpusId: 'corpus', digest,
  documents: [{ documentId: 'doc-1', contentVersion: `sha256:${'b'.repeat(64)}`, originalName: 'policy.txt',
    contentType: 'text/plain', sourceKind: 'upload', byteSize: 240, documentMetadata: {},
    milvus: { chunks: [{ trustLevel: 'external' }] } }],
};
const scope = { tenantId: 'tenant', corpusId: 'corpus', enforceIsolation: true, allowedTrustLevels: ['external'] };

test('progressive runtime stops with budget when span limit is reached', async () => {
  const result = await runProgressiveSourceRetrieval({ view, scope, client: {}, request: {
    question: 'policy', budget: { maxDocuments: 1, maxSpans: 1, maxReadTokens: 256, maxSpanCharacters: 256 },
  } });
  assert.equal(result.evidence.length, 1);
  assert.equal(result.diagnostics.stopReason, 'budget');
  assert.equal(result.diagnostics.embeddingExecuted, false);
});

test('progressive runtime rejects a stale discovery epoch before reading', async () => {
  await assert.rejects(() => runProgressiveSourceRetrieval({ view, scope, client: {}, request: {
    question: 'policy', expectedDiscoveryEpoch: `sha256:${'f'.repeat(64)}`,
  } }), error => error?.code === 'SOURCE_EPOCH_CHANGED' && error?.status === 409);
});

test('explicit document selection still reads when navigation cannot fit the card', async () => {
  const largeView = { ...view, documents: [{ ...view.documents[0], originalName: 'x'.repeat(512) }] };
  const result = await runProgressiveSourceRetrieval({ view: largeView, scope, client: {}, request: {
    question: 'policy', documentIds: ['doc-1'], budget: { maxNavigationTokens: 128, maxDocuments: 1, maxSpans: 1, maxReadTokens: 256, maxSpanCharacters: 256 },
  } });
  assert.equal(result.evidence.length, 1);
  assert.equal(result.diagnostics.navigationTruncated, false);
});

test('navigation-only requests report a budget stop when every card is too large', async () => {
  const largeView = { ...view, documents: [{ ...view.documents[0], originalName: 'x'.repeat(512) }] };
  const result = await runProgressiveSourceRetrieval({ view: largeView, scope, client: {}, request: {
    question: 'policy', budget: { maxNavigationTokens: 128, maxDocuments: 1, maxSpans: 1, maxReadTokens: 256, maxSpanCharacters: 256 },
  } });
  assert.equal(result.evidence.length, 0);
  assert.equal(result.diagnostics.stopReason, 'budget');
  assert.equal(result.diagnostics.navigationTruncated, true);
});

test('progressive runtime reports a budget stop when document selection is truncated', async () => {
  const multiView = { ...view, documents: [view.documents[0], { ...view.documents[0], documentId: 'doc-2', originalName: 'second-policy.txt' }] };
  const result = await runProgressiveSourceRetrieval({ view: multiView, scope, client: {}, request: {
    question: 'policy', budget: { maxDocuments: 1, maxSpans: 2, maxReadTokens: 256, maxSpanCharacters: 256 },
  } });
  assert.equal(result.diagnostics.documentsRead, 1);
  assert.equal(result.diagnostics.stopReason, 'budget');
});
