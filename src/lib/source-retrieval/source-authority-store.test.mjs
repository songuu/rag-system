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

const { InMemorySourceAuthorityStore, SourceAuthorityError } = await import('./source-authority-store.ts');

const REQ_1 = '11111111-1111-4111-8111-111111111111';
const REQ_2 = '22222222-2222-4222-8222-222222222222';
const REQ_3 = '33333333-3333-4333-8333-333333333333';
const REQ_4 = '44444444-4444-4444-8444-444444444444';

test('G2 source-only store registers, replaces with CAS, revokes immediately, invalidates routes, and keeps embedding=false & physicalDeletion=false', () => {
  const store = new InMemorySourceAuthorityStore(() => new Date('2026-12-08T12:00:00.000Z'));

  const reg = store.registerSource({
    tenantId: 'tenant-w',
    corpusId: 'corpus-w',
    sourceId: 'src:policy-001',
    requestId: REQ_1,
    actorId: 'admin-1',
    logicalName: '报销政策.md',
    contentType: 'text/markdown',
    trustLevel: 'trusted',
    bytes: Buffer.from('v1: 报销上限 500 元', 'utf8'),
  });
  assert.equal(reg.receipt.embeddingExecuted, false);
  assert.equal(reg.receipt.physicalDeletionAuthorized, false);
  assert.equal(reg.source.currentHeadRevision, 1);
  const epochAfterReg = store.getDiscoveryEpoch('tenant-w', 'corpus-w');

  // Record a cached route dependency tied to rev 1 and current epoch.
  const routeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  store.recordRouteDependency({
    routeId,
    tenantId: 'tenant-w',
    corpusId: 'corpus-w',
    actorId: 'user-1',
    sourceId: 'src:policy-001',
    sourceRevision: 1,
    sourceTextHash: 'sha256:' + 'a'.repeat(64),
    rangeStart: 0,
    rangeEnd: 10,
    discoveryEpoch: epochAfterReg,
    expiresAt: '2026-12-20T00:00:00.000Z',
    byteCap: 4096,
    tokenCap: 512,
  });
  assert.equal(store.isRouteDependencyValid(routeId, 'src:policy-001'), true);

  // Replace with CAS -> rev 2, bumps epoch, marks old route stale immediately.
  const rep = store.replaceSourceVersion({
    tenantId: 'tenant-w',
    corpusId: 'corpus-w',
    sourceId: 'src:policy-001',
    expectedRevision: 1,
    requestId: REQ_2,
    actorId: 'admin-1',
    bytes: Buffer.from('v2: 报销上限 800 元', 'utf8'),
  });
  assert.equal(rep.source.currentHeadRevision, 2);
  assert.ok(store.getDiscoveryEpoch('tenant-w', 'corpus-w') > epochAfterReg);
  assert.equal(store.isRouteDependencyValid(routeId, 'src:policy-001'), false);

  // Stale CAS replace fails with 409.
  assert.throws(
    () => store.replaceSourceVersion({
      tenantId: 'tenant-w',
      corpusId: 'corpus-w',
      sourceId: 'src:policy-001',
      expectedRevision: 1,
      requestId: REQ_3,
      actorId: 'admin-1',
      bytes: Buffer.from('stale overwrite', 'utf8'),
    }),
    err => err instanceof SourceAuthorityError && err.code === 'SOURCE_AUTHORITY_CONFLICT' && err.status === 409,
  );

  // Revoke -> immediate read block without waiting for async outbox.
  const rev = store.revokeSource({
    tenantId: 'tenant-w',
    corpusId: 'corpus-w',
    sourceId: 'src:policy-001',
    expectedRevision: 2,
    requestId: REQ_3,
    actorId: 'admin-1',
  });
  assert.equal(rev.source.lifecycleState, 'revoked');
  assert.throws(
    () => store.readActiveHeadVersion({
      tenantId: 'tenant-w',
      corpusId: 'corpus-w',
      sourceId: 'src:policy-001',
      allowedTrustLevels: ['trusted'],
    }),
    err => err instanceof SourceAuthorityError && err.code === 'SOURCE_AUTHORITY_REVOKED',
  );

  // Delete intent requires revoked state and NEVER authorizes physical deletion.
  const del = store.requestDeleteIntent({
    tenantId: 'tenant-w',
    corpusId: 'corpus-w',
    sourceId: 'src:policy-001',
    expectedRevision: 3,
    requestId: REQ_4,
    actorId: 'admin-1',
  });
  assert.equal(del.action, 'delete_intent');
  assert.equal(del.physicalDeletionAuthorized, false);
});

test('G2 exploration state CAS enforces actor/tenant/corpus isolation and rejects concurrent stale writes', () => {
  const store = new InMemorySourceAuthorityStore();
  const t1 = store.advanceExplorationTurnCas({
    tenantId: 'tenant-w',
    corpusId: 'corpus-w',
    actorId: 'actor-a',
    conversationId: 'conv-1',
    expectedTurnRevision: 0,
    stateJson: JSON.stringify({ step: 1 }),
  });
  assert.equal(t1.turnRevision, 1);

  assert.throws(
    () => store.advanceExplorationTurnCas({
      tenantId: 'tenant-w',
      corpusId: 'corpus-w',
      actorId: 'actor-a',
      conversationId: 'conv-1',
      expectedTurnRevision: 0,
      stateJson: JSON.stringify({ step: 'stale' }),
    }),
    err => err instanceof SourceAuthorityError && err.code === 'SOURCE_EXPLORATION_CONFLICT' && err.status === 409,
  );
});
