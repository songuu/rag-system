import assert from 'node:assert/strict';
import test from 'node:test';
const { deduplicateParentEvidence } = await import('./parent-evidence.ts');

function parent(id, fields = {}, metadata = {}) {
  return { id, tenantId: 'tenant-a', corpusId: 'corpus-a', documentId: 'doc-a', documentVersion: 'v1',
    content: '父块正文 😀', trustLevel: 'external', laneId: 'document-search', retrievalScore: .8,
    metadata: { chunkProfile: 'parent-child', parentId: 'parent-' + 'a'.repeat(64), startOffset: 4,
      endOffset: 20, publicationGeneration: '2', ...metadata }, ...fields };
}

test('same parent keeps the first ranked child without score sorting or input mutation', () => {
  const first = parent('child-2', { retrievalScore: .3 }), later = parent('child-1', { retrievalScore: .9 });
  const next = parent('other-parent', {}, { parentId: 'parent-' + 'b'.repeat(64) });
  const input = [first, next, later], before = structuredClone(input);
  const result = deduplicateParentEvidence(input);
  assert.deepEqual(result, [first, next]);
  assert.equal(result[0], first);
  assert.deepEqual(input, before);
});

test('document, version, scope, generation and trust identities keep separate parent evidence', () => {
  const first = parent('first');
  const others = [parent('doc', { documentId: 'doc-b' }), parent('version', { documentVersion: 'v2' }),
    parent('tenant', { tenantId: 'tenant-b' }), parent('corpus', { corpusId: 'corpus-b' }),
    parent('generation', {}, { publicationGeneration: '3' }), parent('trust', { trustLevel: 'internal' })];
  assert.deepEqual(deduplicateParentEvidence([first, ...others]), [first, ...others]);
});

test('the same parent ID with different text or raw bounds never merges', () => {
  const first = parent('first');
  const others = [parent('body', { content: '另一段父块正文' }), parent('start', {}, { startOffset: 5 }),
    parent('end', {}, { endOffset: 21 })];
  assert.deepEqual(deduplicateParentEvidence([first, ...others]), [first, ...others]);
});

test('ordinary evidence and incomplete parent contracts remain untouched', () => {
  const malformed = [
    { parentId: undefined }, { parentId: 'parent-' + 'A'.repeat(64) }, { parentId: 'parent-short' },
    { chunkProfile: 'structure-aware' }, { startOffset: undefined }, { endOffset: undefined },
    { startOffset: -1 }, { startOffset: 1.5 }, { startOffset: '4' }, { endOffset: 4 },
    { endOffset: Number.MAX_SAFE_INTEGER + 1 }, { publicationGeneration: {} },
  ];
  for (const metadata of malformed) {
    const pair = [parent('one', {}, metadata), parent('two', {}, metadata)];
    assert.deepEqual(deduplicateParentEvidence(pair), pair, JSON.stringify(metadata));
  }
  for (const fields of [{ metadata: undefined }, { documentId: '' }, { documentVersion: '' }, { content: '' },
    { startOffset: 5, endOffset: 20 }, { startOffset: 4, endOffset: 19 }]) {
    const pair = [parent('one', fields), parent('two', fields)];
    assert.deepEqual(deduplicateParentEvidence(pair), pair);
  }
});

test('matching explicit raw bounds and valid cleaned parent content can merge', () => {
  const first = parent('first', { startOffset: 4, endOffset: 20, content: '清洗后' });
  const second = parent('second', { startOffset: 4, endOffset: 20, content: '清洗后' });
  assert.deepEqual(deduplicateParentEvidence([first, second]), [first]);
  assert.deepEqual(deduplicateParentEvidence([]), []);
});
