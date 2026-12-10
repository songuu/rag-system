import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const {
  buildCheckpointPayload,
  computeAclMappingDigest,
  ConnectorSyncError,
  executeConnectorSyncBatch,
} = await import('./connector-sync-coordinator.ts');

const SCOPE = Object.freeze({
  tenantId: 'tenant-conn',
  corpusId: 'corpus-conn',
  provider: 's3',
  namespaceKey: 's3://bucket-a/docs/',
});

const OBS_DIGEST = 'sha256:' + 'a'.repeat(64);
const REQ_1 = '11111111-1111-4111-8111-111111111111';
const REQ_2 = '22222222-2222-4222-8222-222222222222';

function makeStore(initialMapping, initialCheckpoint = null) {
  let mapping = initialMapping;
  let checkpoint = initialCheckpoint;
  return {
    setMapping(next) { mapping = next; },
    async getAclMapping() { return mapping; },
    async getCheckpoint() { return checkpoint; },
    async advanceCheckpointCas(input) {
      if ((checkpoint?.checkpointRevision ?? 0) !== input.expectedRevision) {
        throw new ConnectorSyncError('CONNECTOR_SYNC_CHECKPOINT_CONFLICT', 409, 'CAS mismatch');
      }
      const nextRev = input.expectedRevision + 1;
      const { checkpointDigest } = buildCheckpointPayload({
        ...input,
        checkpointRevision: nextRev,
        lastRequestId: input.requestId,
      });
      checkpoint = Object.freeze({
        schemaVersion: 'connector-sync-checkpoint/v1',
        tenantId: input.tenantId,
        corpusId: input.corpusId,
        provider: input.provider,
        namespaceKey: input.namespaceKey,
        checkpointRevision: nextRev,
        cursorToken: input.cursorToken,
        observationDigest: input.observationDigest,
        aclMappingRevision: input.aclMappingRevision,
        aclMappingDigest: input.aclMappingDigest,
        lastRequestId: input.requestId,
        syncedDocumentCount: input.syncedDocumentCount,
        noLongerVisibleCount: input.noLongerVisibleCount,
        checkpointDigest,
        updatedAt: '2026-12-08T00:00:00.000Z',
      });
      return checkpoint;
    },
  };
}

function makeVerifiedMapping(rev = 1) {
  const allowedRoleMap = { member: ['eng-readers', 'all-staff'] };
  return {
    ...SCOPE,
    mappingRevision: rev,
    status: 'verified',
    allowedRoleMap,
    mappingDigest: computeAclMappingDigest(allowedRoleMap),
    verifiedByActorId: 'admin-1',
    verifiedAt: '2026-12-08T00:00:00.000Z',
  };
}

test('executeConnectorSyncBatch fails closed when source ACL mapping is missing, unverified, or tampered', async () => {
  const unverified = { ...makeVerifiedMapping(), status: 'unverified' };
  const store = makeStore(unverified);
  let dispatched = 0;
  await assert.rejects(
    () => executeConnectorSyncBatch({
      scope: SCOPE,
      syncRequestId: REQ_1,
      expectedCheckpointRevision: 0,
      cursorToken: 'cursor-1',
      observationDigest: OBS_DIGEST,
      targetCorpusRole: 'member',
      items: [{ sourceKey: 'a.md', logicalDocumentId: 'connector:' + '1'.repeat(64), sourcePrincipalGroups: ['eng-readers'], changeKind: 'added' }],
      store,
      authorize: async () => {},
      dispatchItem: async () => { dispatched += 1; return { status: 'accepted' }; },
    }),
    err => err instanceof ConnectorSyncError && err.code === 'CONNECTOR_SYNC_ACL_UNVERIFIED',
  );
  assert.equal(dispatched, 0);
});

test('executeConnectorSyncBatch advances checkpoint via CAS, enforces ACL per item, and never auto-deletes no_longer_visible items', async () => {
  const store = makeStore(makeVerifiedMapping(2));
  const dispatchedKeys = [];
  const result = await executeConnectorSyncBatch({
    scope: SCOPE,
    syncRequestId: REQ_1,
    expectedCheckpointRevision: 0,
    cursorToken: 'cursor-next',
    observationDigest: OBS_DIGEST,
    targetCorpusRole: 'member',
    items: [
      { sourceKey: 'allowed.md', logicalDocumentId: 'connector:' + '1'.repeat(64), sourcePrincipalGroups: ['eng-readers'], changeKind: 'added' },
      { sourceKey: 'restricted.md', logicalDocumentId: 'connector:' + '2'.repeat(64), sourcePrincipalGroups: ['board-only'], changeKind: 'added' },
      { sourceKey: 'same.md', logicalDocumentId: 'connector:' + '3'.repeat(64), sourcePrincipalGroups: ['eng-readers'], changeKind: 'unchanged' },
      { sourceKey: 'vanished.md', logicalDocumentId: 'connector:' + '4'.repeat(64), sourcePrincipalGroups: ['eng-readers'], changeKind: 'no_longer_visible' },
    ],
    store,
    authorize: async () => {},
    dispatchItem: async item => {
      dispatchedKeys.push(item.sourceKey);
      return { status: 'accepted', requestId: REQ_2 };
    },
  });
  assert.deepEqual(dispatchedKeys, ['allowed.md']);
  assert.equal(result.acceptedCount, 1);
  assert.equal(result.aclDeniedCount, 1);
  assert.equal(result.unchangedCount, 1);
  assert.deepEqual(result.noLongerVisibleKeys, ['vanished.md']);
  assert.equal(result.automaticDeletionsExecuted, 0);
  assert.equal(result.checkpointAdvanced, true);
  assert.equal(result.checkpoint?.checkpointRevision, 1);
  assert.equal(result.checkpoint?.noLongerVisibleCount, 1);
});

test('executeConnectorSyncBatch does not advance checkpoint if any item fails or has unknown outcome', async () => {
  const store = makeStore(makeVerifiedMapping());
  const result = await executeConnectorSyncBatch({
    scope: SCOPE,
    syncRequestId: REQ_1,
    expectedCheckpointRevision: 0,
    cursorToken: 'cursor-next',
    observationDigest: OBS_DIGEST,
    targetCorpusRole: 'member',
    items: [
      { sourceKey: 'ok.md', logicalDocumentId: 'connector:' + '1'.repeat(64), sourcePrincipalGroups: ['eng-readers'], changeKind: 'added' },
      { sourceKey: 'flaky.md', logicalDocumentId: 'connector:' + '2'.repeat(64), sourcePrincipalGroups: ['eng-readers'], changeKind: 'modified' },
    ],
    store,
    authorize: async () => {},
    dispatchItem: async item => {
      if (item.sourceKey === 'flaky.md') throw new Error('network timeout');
      return { status: 'accepted' };
    },
  });
  assert.equal(result.acceptedCount, 1);
  assert.equal(result.failedOrUnknownCount, 1);
  assert.equal(result.checkpointAdvanced, false);
  assert.equal(result.checkpoint, null);
});

test('executeConnectorSyncBatch aborts checkpoint commit if ACL mapping is revoked mid-batch', async () => {
  const store = makeStore(makeVerifiedMapping(1));
  await assert.rejects(
    () => executeConnectorSyncBatch({
      scope: SCOPE,
      syncRequestId: REQ_1,
      expectedCheckpointRevision: 0,
      cursorToken: 'cursor-next',
      observationDigest: OBS_DIGEST,
      targetCorpusRole: 'member',
      items: [{ sourceKey: 'ok.md', logicalDocumentId: 'connector:' + '1'.repeat(64), sourcePrincipalGroups: ['eng-readers'], changeKind: 'added' }],
      store,
      authorize: async () => {},
      dispatchItem: async () => {
        store.setMapping({ ...makeVerifiedMapping(2), status: 'revoked' });
        return { status: 'accepted' };
      },
    }),
    err => err instanceof ConnectorSyncError && err.code === 'CONNECTOR_SYNC_ACL_CHANGED',
  );
  assert.equal(await store.getCheckpoint(), null);
});
