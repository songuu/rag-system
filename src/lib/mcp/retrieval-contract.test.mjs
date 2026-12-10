import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSearchArguments, projectSearchResults, RETRIEVAL_TOOL } from './retrieval-contract.ts';

test('tool schema and parser share a strict query/limit contract', () => {
  assert.deepEqual(parseSearchArguments({ query: ' q ' }), { query: 'q', limit: 10 });
  assert.equal(parseSearchArguments({ query: 'q', limit: 1.5 }), null);
  assert.equal(parseSearchArguments({ query: 'q', authorization: 'secret' }), null);
  assert.equal(parseSearchArguments({ query: ['q'] }), null);
  assert.equal(RETRIEVAL_TOOL.inputSchema.additionalProperties, false);
});
test('public projection bounds source text and drops diagnostics, metadata and model settings', () => {
  const item = { id: 'chunk', documentId: 'doc', title: 't'.repeat(1500), snippet: 's'.repeat(9000),
    score: 0.5, page: 3, trustLevel: 'external', metadata: { secret: 'private' }, stages: { private: 'private' } };
  const projected = projectSearchResults({ success: true, results: [item, item], model: 'private' }, 1);
  assert.equal(projected.results.length, 1); assert.equal(projected.count, 1);
  assert.equal(projected.results[0].title.length, 512); assert.equal(projected.results[0].snippet.length, 1000);
  assert.equal(JSON.stringify(projected).includes('private'), false);
  for (const trustLevel of ['trusted', 'reviewed', 'external']) {
    assert.equal(projectSearchResults({ success: true, results: [{ ...item, trustLevel }] }, 1).results[0].trustLevel, trustLevel);
  }
  for (const change of [{ trustLevel: 'forged' }, { trustLevel: 'quarantined' }, { page: 0 }, { score: NaN }, { id: '' }, { snippet: null }]) {
    assert.throws(() => projectSearchResults({ success: true, results: [{ ...item, ...change }] }, 1));
  }
  assert.deepEqual(projectSearchResults({ success: true, results: [] }, 10), { results: [], count: 0 });
});
