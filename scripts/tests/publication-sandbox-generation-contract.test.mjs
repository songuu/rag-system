import assert from 'node:assert/strict';
import test from 'node:test';
import { assertFreshPublishedGeneration } from './publication-sandbox-generation-contract.mjs';

const sample = generation => ({
  document: { documentId: 'fixture', contentVersion: 'same-content', manifestDigest: 'same-asset', generation: String(generation),
    collection: 'collection-' + generation, collectionId: String(100 + generation), indexName: 'index-' + generation, indexUuid: 'uuid-' + generation },
  seals: ['elasticsearch', 'milvus'].map(provider => ({ provider, resource_name: provider + generation, resource_id: provider + '-id-' + generation, provider_manifest_digest: provider + '-manifest-' + generation })),
  graph: { graph_version: 'graph-' + generation, graph_manifest_digest: 'graph-manifest-' + generation },
});

test('reenable requires a newer generation and independent physical identities and manifests', () => {
  const previous = sample(1);
  assert.doesNotThrow(() => assertFreshPublishedGeneration(previous, sample(2)));
  for (const field of ['generation', 'collection', 'collectionId', 'indexName', 'indexUuid']) {
    const next = sample(2); next.document[field] = previous.document[field];
    assert.throws(() => assertFreshPublishedGeneration(previous, next));
  }
  for (const index of [0, 1]) for (const field of ['resource_name', 'resource_id', 'provider_manifest_digest']) {
    const next = sample(2); next.seals[index][field] = previous.seals[index][field];
    assert.throws(() => assertFreshPublishedGeneration(previous, next));
  }
  for (const field of ['graph_version', 'graph_manifest_digest']) {
    const next = sample(2); next.graph[field] = previous.graph[field];
    assert.throws(() => assertFreshPublishedGeneration(previous, next));
  }
  for (const field of ['documentId', 'contentVersion', 'manifestDigest']) {
    const next = sample(2); next.document[field] = 'changed';
    assert.throws(() => assertFreshPublishedGeneration(previous, next));
  }
  for (const field of ['collection', 'collectionId', 'indexName', 'indexUuid']) {
    const next = sample(2); delete next.document[field];
    assert.throws(() => assertFreshPublishedGeneration(previous, next));
  }
  for (const field of ['resource_name', 'resource_id', 'provider_manifest_digest']) {
    const next = sample(2); delete next.seals[0][field];
    assert.throws(() => assertFreshPublishedGeneration(previous, next));
  }
  for (const field of ['graph_version', 'graph_manifest_digest']) {
    const next = sample(2); delete next.graph[field];
    assert.throws(() => assertFreshPublishedGeneration(previous, next));
  }
  for (const seals of [[], [sample(2).seals[0]], [sample(2).seals[0], sample(2).seals[0]]]) {
    const next = sample(2); next.seals = seals;
    assert.throws(() => assertFreshPublishedGeneration(previous, next));
  }
});
