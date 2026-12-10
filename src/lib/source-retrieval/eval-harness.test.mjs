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

const { runProgressiveSourceLifecycleEval } = await import('./eval-harness.ts');

test('T5 eval harness validates cold-file reachability, update freshness, revocation zero-leak, and zero build embeddings', () => {
  const report = runProgressiveSourceLifecycleEval({
    tenantId: 'tenant-eval',
    corpusId: 'corpus-eval',
    actorId: 'eval-admin',
    documents: [
      { sourceId: 'src:hot-1', logicalName: 'core-policy.md', content: '核心审批流程需要双人复核。', isColdFile: false },
      { sourceId: 'src:cold-1', logicalName: 'rare-appendix.md', content: '冷门附录：跨境差旅补贴按日 120 美元核算。', isColdFile: true },
    ],
    cases: [
      { id: 'c1', question: '审批流程要求？', targetSourceId: 'src:hot-1', expectedSubstring: '双人复核', isColdFile: false },
      { id: 'c2', question: '跨境差旅补贴是多少？', targetSourceId: 'src:cold-1', expectedSubstring: '120 美元', isColdFile: true },
    ],
    updateDoc: { sourceId: 'src:hot-1', updatedContent: '核心审批流程已升级为三人复核。' },
    revokeSourceId: 'src:cold-1',
  });

  assert.equal(report.humanGoldVerified, false);
  assert.equal(report.coldFileReachabilityRate, 1);
  assert.equal(report.dynamicUpdateFreshnessPassed, true);
  assert.equal(report.revocationZeroLeakPassed, true);
  assert.equal(report.progressiveMetrics.buildEmbeddingCalls, 0);
  assert.equal(report.progressiveMetrics.updateReembedCostCalls, 0);
  assert.equal(report.progressiveMetrics.hitRate, 1);
});
