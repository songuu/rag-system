import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(specifier, context, nextResolve) {
  try { return nextResolve(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
    throw error;
  }
} });
const { advanceExplorationState, createExplorationState, explorationDigest } = await import('./exploration-state.ts');

const epoch = `sha256:${'e'.repeat(64)}`;

test('exploration state advances with CAS and bounded history', () => {
  const state = createExplorationState({ tenantId: 't', corpusId: 'c', actorId: 'a', conversationId: 'q', discoveryEpoch: epoch });
  const next = advanceExplorationState(state, { expectedTurnRevision: 0, discoveryEpoch: epoch, readDocumentIds: ['d'],
    readRanges: [{ documentId: 'd', startOffset: 0, endOffset: 4, sourceTextHash: epoch }], unresolved: ['missing'], stopReason: 'sufficient' });
  assert.equal(next.turnRevision, 1);
  assert.deepEqual(next.readDocumentIds, ['d']);
  assert.match(explorationDigest(next), /^sha256:/);
  assert.throws(() => advanceExplorationState(next, { expectedTurnRevision: 0, discoveryEpoch: epoch, readDocumentIds: [], readRanges: [], unresolved: [], stopReason: 'no_gain' }), /EXPLORATION_CONFLICT/);
  assert.throws(() => advanceExplorationState(next, { expectedTurnRevision: 1, discoveryEpoch: `sha256:${'f'.repeat(64)}`, readDocumentIds: [], readRanges: [], unresolved: [], stopReason: 'source_changed' }), /SOURCE_EPOCH_CHANGED/);
});
