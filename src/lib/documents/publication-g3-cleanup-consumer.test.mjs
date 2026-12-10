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
  computeG3PermitDigest,
  G3PhysicalCleanupError,
  runG3PhysicalCleanupConsumer,
} = await import('./publication-g3-cleanup-consumer.ts');

const TARGET = Object.freeze({
  tenantId: 'tenant-g3',
  corpusId: 'corpus-g3',
  documentId: 'upload:11111111-1111-4111-8111-111111111111',
  generation: '3',
  manifestDigest: 'sha256:' + 'c'.repeat(64),
  withdrawalRevision: '5',
});

const CANDIDATES = Object.freeze([
  {
    provider: 'elasticsearch',
    backendId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    resourceName: 'rag_doc_g3_es',
    resourceId: 'es-uuid-001',
    state: 'gc_fenced',
    epoch: '1',
    rootCount: 0,
    activeRootCount: 0,
    retainedRootCount: 0,
    pinCount: 0,
    unknownWriterCount: 0,
    blockers: [],
  },
  {
    provider: 'milvus',
    backendId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    resourceName: 'rag_doc_g3_mv',
    resourceId: '450001',
    state: 'gc_fenced',
    epoch: '1',
    rootCount: 0,
    activeRootCount: 0,
    retainedRootCount: 0,
    pinCount: 0,
    unknownWriterCount: 0,
    blockers: [],
  },
]);

function makeProof(overrides = {}) {
  return {
    requestId: '99999999-9999-4999-8999-999999999999',
    tenantId: TARGET.tenantId,
    corpusId: TARGET.corpusId,
    documentId: TARGET.documentId,
    withdrawalRevision: TARGET.withdrawalRevision,
    coverage: 'milvus-elasticsearch-only',
    candidates: CANDIDATES,
    expectedResourceCount: 2,
    blockers: [],
    activeRoots: 0,
    retainedRoots: 0,
    pins: 0,
    unknownWriters: 0,
    eligible: true,
    originalsRetained: true,
    physicalDeletionAuthorized: false,
    ...overrides,
  };
}

function makePermit(overrides = {}) {
  const base = {
    changeOrderId: 'CHG-2026-1208-01',
    environment: 'isolated-sandbox',
    ...TARGET,
    resourceIdentities: CANDIDATES.map(c => ({
      provider: c.provider,
      backendId: c.backendId,
      resourceName: c.resourceName,
      resourceId: c.resourceId,
    })),
    backupSnapshotRef: 'backup-snap-20261208',
    retentionVerifiedUntil: '2026-12-01T00:00:00.000Z',
    approvedBy: 'ops-lead',
    rollbackOwner: 'sre-oncall',
    issuedAt: '2026-12-08T10:00:00.000Z',
    expiresAt: '2026-12-09T10:00:00.000Z',
    ...overrides,
  };
  return { ...base, permitDigest: computeG3PermitDigest(base) };
}

const FIXED_NOW = () => new Date('2026-12-08T12:00:00.000Z');

test('G3 consumer defaults to dry-run read-only mode and never calls provider delete RPCs', async () => {
  let deleteCalls = 0;
  const receipt = await runG3PhysicalCleanupConsumer({
    operator: 'ops-1',
    target: TARGET,
    ports: {
      inspectProof: async () => makeProof(),
      verifyWriterDrainProven: async () => true,
      deleteProviderResourceOnce: async () => { deleteCalls += 1; return { status: 'ok', responseDigest: 'sha256:' + '1'.repeat(64) }; },
      verifyProviderResourceAbsent: async () => true,
      checkSecondaryAssets: async () => ({ retentionSatisfied: true, backupPinCount: 0, activeReferenceCount: 0, graphVersionedDeletionProven: true }),
      now: FIXED_NOW,
    },
  });
  assert.equal(deleteCalls, 0);
  assert.equal(receipt.mode, 'dry-run');
  assert.equal(receipt.overallOutcome, 'dry-run-eligible');
  assert.equal(receipt.originalsRetained, true);
  assert.equal(receipt.headAdvanced, false);
});

test('G3 consumer rejects execution without valid permit, with expired permit, or with proof blockers', async () => {
  const basePorts = {
    inspectProof: async () => makeProof(),
    verifyWriterDrainProven: async () => true,
    deleteProviderResourceOnce: async () => { throw new Error('must not be called'); },
    verifyProviderResourceAbsent: async () => true,
    checkSecondaryAssets: async () => ({ retentionSatisfied: true, backupPinCount: 0, activeReferenceCount: 0, graphVersionedDeletionProven: true }),
    now: FIXED_NOW,
  };
  await assert.rejects(
    () => runG3PhysicalCleanupConsumer({ executePhysicalDelete: true, operator: 'ops-1', target: TARGET, ports: basePorts }),
    err => err instanceof G3PhysicalCleanupError && err.code === 'G3_PERMIT_REQUIRED',
  );
  await assert.rejects(
    () => runG3PhysicalCleanupConsumer({
      executePhysicalDelete: true,
      operator: 'ops-1',
      target: TARGET,
      permit: makePermit({ expiresAt: '2026-12-08T11:00:00.000Z' }),
      ports: basePorts,
    }),
    err => err instanceof G3PhysicalCleanupError && err.code === 'G3_PERMIT_EXPIRED',
  );
  await assert.rejects(
    () => runG3PhysicalCleanupConsumer({
      executePhysicalDelete: true,
      operator: 'ops-1',
      target: TARGET,
      permit: makePermit(),
      ports: { ...basePorts, inspectProof: async () => makeProof({ eligible: false, pins: 1, blockers: ['backup_pin'] }) },
    }),
    err => err instanceof G3PhysicalCleanupError && err.code === 'G3_PRECONDITION_FAILED' && err.blockers.includes('backup_pin'),
  );
});

test('G3 consumer never retries unknown provider RPC, retains identity in reconcile queue, and preserves originals', async () => {
  const callCounts = new Map();
  let secondaryDeleted = false;
  const receipt = await runG3PhysicalCleanupConsumer({
    executePhysicalDelete: true,
    deleteSecondaryAssetsIfCleared: true,
    operator: 'ops-1',
    target: TARGET,
    permit: makePermit(),
    ports: {
      inspectProof: async () => makeProof(),
      verifyWriterDrainProven: async () => true,
      deleteProviderResourceOnce: async target => {
        callCounts.set(target.provider, (callCounts.get(target.provider) ?? 0) + 1);
        if (target.provider === 'milvus') throw new Error('rpc connection reset');
        return { status: 'ok', responseDigest: 'sha256:' + '2'.repeat(64) };
      },
      verifyProviderResourceAbsent: async () => true,
      checkSecondaryAssets: async () => ({ retentionSatisfied: true, backupPinCount: 0, activeReferenceCount: 0, graphVersionedDeletionProven: true }),
      deleteSecondaryAssets: async () => { secondaryDeleted = true; return true; },
      now: FIXED_NOW,
    },
  });
  assert.equal(callCounts.get('elasticsearch'), 1);
  assert.equal(callCounts.get('milvus'), 1);
  assert.equal(receipt.overallOutcome, 'unknown-reconcile-required');
  assert.equal(receipt.reconcileQueue.length, 1);
  assert.equal(receipt.reconcileQueue[0].provider, 'milvus');
  assert.equal(receipt.originalsRetained, true);
  assert.equal(secondaryDeleted, false);
});

test('G3 consumer completes verified delete when all preconditions, single-shot deletes, readbacks, and secondary guards pass', async () => {
  const auditReceipts = [];
  const receipt = await runG3PhysicalCleanupConsumer({
    executePhysicalDelete: true,
    deleteSecondaryAssetsIfCleared: true,
    operator: 'ops-1',
    target: TARGET,
    permit: makePermit(),
    ports: {
      inspectProof: async () => makeProof(),
      verifyWriterDrainProven: async () => true,
      deleteProviderResourceOnce: async () => ({ status: 'ok', responseDigest: 'sha256:' + '3'.repeat(64) }),
      verifyProviderResourceAbsent: async () => true,
      checkSecondaryAssets: async () => ({ retentionSatisfied: true, backupPinCount: 0, activeReferenceCount: 0, graphVersionedDeletionProven: true }),
      deleteSecondaryAssets: async () => true,
      recordAuditReceipt: async r => { auditReceipts.push(r); },
      now: FIXED_NOW,
    },
  });
  assert.equal(receipt.overallOutcome, 'deleted-verified');
  assert.equal(receipt.reconcileQueue.length, 0);
  assert.equal(receipt.secondaryAssetGuardPassed, true);
  assert.equal(receipt.originalsRetained, false);
  assert.equal(auditReceipts.length, 1);
});
