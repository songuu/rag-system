import assert from 'node:assert/strict';

export function assertFreshPublishedGeneration(previous, next) {
  const nonempty = value => { assert.equal(typeof value, 'string'); assert.ok(value.length > 0); };
  for (const value of [previous, next]) {
    for (const field of ['documentId', 'contentVersion', 'manifestDigest', 'collection', 'collectionId', 'indexName', 'indexUuid']) nonempty(value.document[field]);
    for (const field of ['graph_version', 'graph_manifest_digest']) nonempty(value.graph[field]);
    for (const row of value.seals) for (const field of ['resource_name', 'resource_id', 'provider_manifest_digest']) nonempty(row[field]);
  }
  for (const value of [previous.document.generation, next.document.generation]) assert.match(value, /^[1-9][0-9]*$/);
  assert.ok(BigInt(next.document.generation) > BigInt(previous.document.generation));
  for (const field of ['documentId', 'contentVersion', 'manifestDigest']) assert.equal(next.document[field], previous.document[field]);
  for (const field of ['collection', 'collectionId', 'indexName', 'indexUuid']) assert.notEqual(next.document[field], previous.document[field]);
  for (const value of [previous, next]) assert.deepEqual(value.seals.map(row => row.provider).sort(), ['elasticsearch', 'milvus']);
  for (const row of previous.seals) {
    const fresh = next.seals.find(item => item.provider === row.provider);
    for (const field of ['resource_name', 'resource_id', 'provider_manifest_digest']) assert.notEqual(fresh[field], row[field]);
  }
  for (const field of ['graph_version', 'graph_manifest_digest']) assert.notEqual(next.graph[field], previous.graph[field]);
}
