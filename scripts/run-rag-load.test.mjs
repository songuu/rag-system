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

const { evaluateCommercialQualityGate, evaluateCommercialLoadGate } = await import('../src/lib/rag/eval/commercial-gate-evaluator.ts');
const { runLoadProfile } = await import('./run-rag-load.mjs');

function makeFullHumanDataset() {
  const items = [];
  for (let i = 0; i < 120; i += 1) {
    items.push({
      id: `ans-${i}`, category: 'answerable', expectedDisposition: 'answer', humanReviewed: true,
      requestFailed: false, recallAt10: 0.95, supportedFacts: 2, unsupportedFacts: 0, totalFacts: 2, actualDisposition: 'answer',
    });
  }
  for (let i = 0; i < 40; i += 1) {
    items.push({
      id: `unans-${i}`, category: 'unanswerable', expectedDisposition: 'abstain', humanReviewed: true,
      requestFailed: false, recallAt10: null, supportedFacts: 0, unsupportedFacts: 0, totalFacts: 0, actualDisposition: 'abstain',
    });
  }
  for (let i = 0; i < 20; i += 1) {
    items.push({
      id: `amb-${i}`, category: 'ambiguous', expectedDisposition: 'clarify', humanReviewed: true,
      requestFailed: false, recallAt10: 0.9, supportedFacts: 1, unsupportedFacts: 0, totalFacts: 1, actualDisposition: 'clarify',
    });
  }
  for (let i = 0; i < 20; i += 1) {
    items.push({
      id: `conf-${i}`, category: 'conflicting', expectedDisposition: 'disclose_conflict', humanReviewed: true,
      requestFailed: false, recallAt10: 0.92, supportedFacts: 2, unsupportedFacts: 0, totalFacts: 2, actualDisposition: 'disclose_conflict',
    });
  }
  return items;
}

test('T12 / AC-10: refuses passing gate when human gold dataset is missing or synthetic', () => {
  const synthetic = makeFullHumanDataset().map(item => ({ ...item, humanReviewed: false }));
  const report = evaluateCommercialQualityGate(synthetic);
  assert.equal(report.humanGoldVerified, false);
  assert.equal(report.passed, false);
  assert.ok(report.blockers.includes('human_gold_dataset_missing_or_incomplete'));
});

test('T12 / AC-10: passes with Wilson 95% intervals when full 200+ human-audited quotas and thresholds hold', () => {
  const report = evaluateCommercialQualityGate(makeFullHumanDataset());
  assert.equal(report.humanGoldVerified, true);
  assert.equal(report.passed, true);
  assert.equal(report.totalSamples, 200);
  assert.ok(report.metrics.supportedFactRatio.lower95 > 0.95);
  assert.equal(report.metrics.unanswerableAbstentionRate.rate, 1);
});

test('T12 / AC-08 & AC-14 & AC-15: dry-run load profile accurately flags sub-scale runs and passes full-scale SLOs', async () => {
  const dry = await runLoadProfile({
    profile: 'dry-run-unit',
    concurrency: 4,
    totalRequests: 12,
    durationMinutes: 0,
    corpusDocumentCount: 10,
    corpusChunkCount: 100,
    revokedDocumentPercent: 0,
    executeRequest: async () => ({ ok: true, retrievalMs: 20, ttftMs: 50, e2eMs: 100 }),
  });
  assert.equal(dry.gate.passed, false);
  assert.ok(dry.gate.blockers.includes('corpus_scale_below_ac08_target_1000doc_100kchunk'));
  assert.ok(dry.gate.blockers.includes('soak_duration_or_concurrency_below_ac08_target'));

  const fullSlo = evaluateCommercialLoadGate({
    nonInjectedTotalRequests: 2000,
    nonInjectedFailedRequests: 5,
    retrievalP95Ms: 850,
    e2eP95Ms: 6200,
    nonStrictTtftP95Ms: 1800,
    coldStartP95Ms: 9500,
    single10MbPdfToSearchableP95Ms: 180_000,
    full1000DocIngestMs: 7_200_000,
    scannedPdfOcrLatencyP95Ms: 420_000,
    durationMinutes: 30,
    concurrency: 10,
    corpusDocumentCount: 1000,
    corpusChunkCount: 100_000,
    revokedDocumentPercent: 10,
  });
  assert.equal(fullSlo.passed, true);
  assert.equal(fullSlo.blockers.length, 0);
});

test('T12 / AC-08 & AC-15: unmeasured retrieval or TTFT latencies stay null and fail closed instead of fabricating estimates', async () => {
  const result = await runLoadProfile({
    profile: 'http-no-substage',
    concurrency: 10,
    totalRequests: 20,
    durationMinutes: 30,
    corpusDocumentCount: 1000,
    corpusChunkCount: 100_000,
    revokedDocumentPercent: 10,
    executeRequest: async () => ({ ok: true, e2eMs: 120 }),
  });
  assert.equal(result.latencyPercentilesMs.retrievalP95, null);
  assert.equal(result.latencyPercentilesMs.ttftP95, null);
  assert.equal(result.latencyPercentilesMs.e2eP95, 120);
  assert.equal(result.gate.passed, false);
  assert.ok(result.gate.blockers.includes('retrieval_p95_unmeasured'));
  assert.ok(result.gate.blockers.includes('ttft_p95_unmeasured'));
});
