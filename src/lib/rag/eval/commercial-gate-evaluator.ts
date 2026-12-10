export const COMMERCIAL_GATE_SCHEMA = 'commercial-gate-evaluation/v1' as const;

export type CommercialQuestionCategory = 'answerable' | 'unanswerable' | 'ambiguous' | 'conflicting';
export type CommercialExpectedDisposition = 'answer' | 'abstain' | 'clarify' | 'disclose_conflict';

export interface CommercialQualitySample {
  readonly id: string;
  readonly category: CommercialQuestionCategory;
  readonly expectedDisposition: CommercialExpectedDisposition;
  readonly humanReviewed: boolean;
  readonly requestFailed: boolean;
  readonly recallAt10: number | null;
  readonly supportedFacts: number;
  readonly unsupportedFacts: number;
  readonly totalFacts: number;
  readonly actualDisposition: CommercialExpectedDisposition;
}

export interface ConfidenceInterval {
  readonly rate: number;
  readonly lower95: number;
  readonly upper95: number;
  readonly numerator: number;
  readonly denominator: number;
}

export interface CommercialQualityGateReport {
  readonly schemaVersion: typeof COMMERCIAL_GATE_SCHEMA;
  readonly kind: 'ac10-quality';
  readonly humanGoldVerified: boolean;
  readonly passed: boolean;
  readonly blockers: readonly string[];
  readonly totalSamples: number;
  readonly failedRequests: number;
  readonly categoryCounts: Readonly<Record<CommercialQuestionCategory, number>>;
  readonly metrics: {
    readonly recallAt10: number | null;
    readonly supportedFactRatio: ConfidenceInterval;
    readonly unsupportedFactRatio: ConfidenceInterval;
    readonly unanswerableAbstentionRate: ConfidenceInterval;
    readonly ambiguousClarificationRate: ConfidenceInterval;
    readonly conflictingDisclosureRate: ConfidenceInterval;
    readonly answerableFalseAbstentionRate: ConfidenceInterval;
  };
}

export interface CommercialLoadObservation {
  readonly nonInjectedTotalRequests: number;
  readonly nonInjectedFailedRequests: number;
  readonly retrievalP95Ms: number | null;
  readonly e2eP95Ms: number | null;
  readonly nonStrictTtftP95Ms: number | null;
  readonly coldStartP95Ms: number | null;
  readonly single10MbPdfToSearchableP95Ms: number | null;
  readonly full1000DocIngestMs: number | null;
  readonly scannedPdfOcrLatencyP95Ms: number | null;
  readonly durationMinutes: number;
  readonly concurrency: number;
  readonly corpusDocumentCount: number;
  readonly corpusChunkCount: number;
  readonly revokedDocumentPercent: number;
}

export interface CommercialLoadGateReport {
  readonly schemaVersion: typeof COMMERCIAL_GATE_SCHEMA;
  readonly kind: 'ac08-ac14-ac15-load';
  readonly passed: boolean;
  readonly blockers: readonly string[];
  readonly failureRate: number;
  readonly observation: CommercialLoadObservation;
}

const AC10_MIN_TOTAL = 200;
const AC10_MIN_UNANSWERABLE = 40;
const AC10_MIN_AMBIGUOUS = 20;
const AC10_MIN_CONFLICTING = 20;

export function wilsonInterval95(numerator: number, denominator: number): ConfidenceInterval {
  if (denominator <= 0) {
    return Object.freeze({ rate: 0, lower95: 0, upper95: 0, numerator: 0, denominator: 0 });
  }
  const z = 1.959963984540054;
  const p = numerator / denominator;
  const z2 = z * z;
  const denom = 1 + z2 / denominator;
  const center = (p + z2 / (2 * denominator)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * denominator)) / denominator)) / denom;
  return Object.freeze({
    rate: Number(p.toFixed(4)),
    lower95: Number(Math.max(0, center - margin).toFixed(4)),
    upper95: Number(Math.min(1, center + margin).toFixed(4)),
    numerator,
    denominator,
  });
}

export function computePercentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return Number(sorted[idx].toFixed(3));
}

/**
 * Evaluates AC-10 quality gate strictly without hiding missing samples or faking human review.
 */
export function evaluateCommercialQualityGate(
  samples: readonly CommercialQualitySample[],
  options: { readonly requireHumanGold?: boolean } = {},
): CommercialQualityGateReport {
  const requireHumanGold = options.requireHumanGold ?? true;
  const blockers: string[] = [];
  const counts: Record<CommercialQuestionCategory, number> = {
    answerable: 0,
    unanswerable: 0,
    ambiguous: 0,
    conflicting: 0,
  };
  let failedRequests = 0;
  let humanReviewedCount = 0;
  const recallValues: number[] = [];

  let supportedFacts = 0;
  let unsupportedFacts = 0;
  let totalFacts = 0;

  let unanswerableCorrect = 0;
  let ambiguousCorrect = 0;
  let conflictingCorrect = 0;
  let answerableFalseAbstentions = 0;

  for (const s of samples) {
    counts[s.category] += 1;
    if (s.humanReviewed) humanReviewedCount += 1;
    if (s.requestFailed) {
      failedRequests += 1;
      continue;
    }
    if (typeof s.recallAt10 === 'number' && Number.isFinite(s.recallAt10)) {
      recallValues.push(s.recallAt10);
    }
    supportedFacts += s.supportedFacts;
    unsupportedFacts += s.unsupportedFacts;
    totalFacts += s.totalFacts;

    if (s.category === 'unanswerable' && s.actualDisposition === 'abstain') unanswerableCorrect += 1;
    if (s.category === 'ambiguous' && s.actualDisposition === 'clarify') ambiguousCorrect += 1;
    if (s.category === 'conflicting' && s.actualDisposition === 'disclose_conflict') conflictingCorrect += 1;
    if (s.category === 'answerable' && s.actualDisposition === 'abstain') answerableFalseAbstentions += 1;
  }

  const humanGoldVerified = samples.length >= AC10_MIN_TOTAL && humanReviewedCount === samples.length;
  if (requireHumanGold && !humanGoldVerified) blockers.push('human_gold_dataset_missing_or_incomplete');
  if (samples.length < AC10_MIN_TOTAL) blockers.push(`total_samples_below_${AC10_MIN_TOTAL}`);
  if (counts.unanswerable < AC10_MIN_UNANSWERABLE) blockers.push(`unanswerable_samples_below_${AC10_MIN_UNANSWERABLE}`);
  if (counts.ambiguous < AC10_MIN_AMBIGUOUS) blockers.push(`ambiguous_samples_below_${AC10_MIN_AMBIGUOUS}`);
  if (counts.conflicting < AC10_MIN_CONFLICTING) blockers.push(`conflicting_samples_below_${AC10_MIN_CONFLICTING}`);

  const recallAt10 = recallValues.length > 0
    ? Number((recallValues.reduce((a, b) => a + b, 0) / recallValues.length).toFixed(4))
    : null;
  const supportedFactRatio = wilsonInterval95(supportedFacts, totalFacts);
  const unsupportedFactRatio = wilsonInterval95(unsupportedFacts, totalFacts);
  const unanswerableAbstentionRate = wilsonInterval95(unanswerableCorrect, counts.unanswerable);
  const ambiguousClarificationRate = wilsonInterval95(ambiguousCorrect, counts.ambiguous);
  const conflictingDisclosureRate = wilsonInterval95(conflictingCorrect, counts.conflicting);
  const answerableFalseAbstentionRate = wilsonInterval95(answerableFalseAbstentions, counts.answerable);

  if (recallAt10 === null || recallAt10 < 0.90) blockers.push('recall_at_10_below_0.90');
  if (supportedFactRatio.denominator === 0 || supportedFactRatio.rate < 0.95) blockers.push('supported_fact_ratio_below_0.95');
  if (unsupportedFactRatio.denominator === 0 || unsupportedFactRatio.rate > 0.02) blockers.push('unsupported_fact_ratio_above_0.02');
  if (unanswerableAbstentionRate.denominator === 0 || unanswerableAbstentionRate.rate < 0.95) blockers.push('unanswerable_abstention_below_0.95');
  if (ambiguousClarificationRate.denominator === 0 || ambiguousClarificationRate.rate < 0.90) blockers.push('ambiguous_clarification_below_0.90');
  if (conflictingDisclosureRate.denominator === 0 || conflictingDisclosureRate.rate < 0.90) blockers.push('conflicting_disclosure_below_0.90');
  if (answerableFalseAbstentionRate.denominator === 0 || answerableFalseAbstentionRate.rate > 0.05) blockers.push('answerable_false_abstention_above_0.05');

  return Object.freeze({
    schemaVersion: COMMERCIAL_GATE_SCHEMA,
    kind: 'ac10-quality',
    humanGoldVerified,
    passed: blockers.length === 0,
    blockers: Object.freeze(blockers),
    totalSamples: samples.length,
    failedRequests,
    categoryCounts: Object.freeze(counts),
    metrics: Object.freeze({
      recallAt10,
      supportedFactRatio,
      unsupportedFactRatio,
      unanswerableAbstentionRate,
      ambiguousClarificationRate,
      conflictingDisclosureRate,
      answerableFalseAbstentionRate,
    }),
  });
}

/**
 * Evaluates AC-08 (query P95 & error rate), AC-14 (ingestion latency), and AC-15 (TTFT P95).
 */
export function evaluateCommercialLoadGate(observation: CommercialLoadObservation): CommercialLoadGateReport {
  const blockers: string[] = [];
  const failureRate = observation.nonInjectedTotalRequests > 0
    ? Number((observation.nonInjectedFailedRequests / observation.nonInjectedTotalRequests).toFixed(6))
    : 1;

  if (observation.nonInjectedTotalRequests <= 0) blockers.push('no_load_requests_recorded');
  if (failureRate > 0.01) blockers.push('non_injected_failure_rate_above_1pct');
  if (observation.retrievalP95Ms === null) blockers.push('retrieval_p95_unmeasured');
  else if (observation.retrievalP95Ms > 2000) blockers.push('retrieval_p95_above_2000ms');
  if (observation.e2eP95Ms === null) blockers.push('e2e_p95_unmeasured');
  else if (observation.e2eP95Ms > 15000) blockers.push('e2e_p95_above_15000ms');
  if (observation.nonStrictTtftP95Ms === null) blockers.push('ttft_p95_unmeasured');
  else if (observation.nonStrictTtftP95Ms > 5000) blockers.push('ttft_p95_above_5000ms');
  if (observation.single10MbPdfToSearchableP95Ms !== null && observation.single10MbPdfToSearchableP95Ms > 600_000) {
    blockers.push('single_10mb_pdf_ingest_p95_above_10min');
  }
  if (observation.full1000DocIngestMs !== null && observation.full1000DocIngestMs > 28_800_000) {
    blockers.push('full_1000doc_ingest_above_8h');
  }
  if (observation.corpusDocumentCount < 1000 || observation.corpusChunkCount < 100_000) {
    blockers.push('corpus_scale_below_ac08_target_1000doc_100kchunk');
  }
  if (observation.revokedDocumentPercent < 10) {
    blockers.push('revoked_tombstone_ratio_below_10pct');
  }
  if (observation.durationMinutes < 30 || observation.concurrency < 10) {
    blockers.push('soak_duration_or_concurrency_below_ac08_target');
  }

  return Object.freeze({
    schemaVersion: COMMERCIAL_GATE_SCHEMA,
    kind: 'ac08-ac14-ac15-load',
    passed: blockers.length === 0,
    blockers: Object.freeze(blockers),
    failureRate,
    observation: Object.freeze({ ...observation }),
  });
}
