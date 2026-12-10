import type { RagEvidence } from '../core/types';
import { parseCitationReferences } from './reference-parser';
import type { RagCitations } from './types';

export const ANSWER_VALIDATION_VERSION = 'answer-validation/v1' as const;
export const STRICT_EVIDENCE_REPAIR_MAX_ATTEMPTS = 1 as const;
export const STRICT_EVIDENCE_DEFAULT_REPAIR_BUDGET_MS = 15_000;

export const STRICT_EVIDENCE_ABSTENTION_TEXT =
  '严格证据模式下，当前回答未能通过来源引用校验，系统已拒答。请查看已授权原文或调整问题后重试。';

export interface StructuredEvidenceClaim {
  readonly claim: string;
  readonly evidenceNumbers: readonly number[];
  readonly status: 'supported' | 'conflicting' | 'unsupported';
}

export interface AnswerTerminalValidation {
  readonly version: typeof ANSWER_VALIDATION_VERSION;
  readonly passed: boolean;
  readonly strictEvidence: boolean;
  readonly status: 'verified' | 'repaired' | 'partial' | 'abstained' | 'retracted';
  readonly reason:
    | 'ok'
    | 'non_strict_pass'
    | 'explicit_abstention'
    | 'format_repaired'
    | 'partial_verified_claims'
    | 'missing_citations'
    | 'invalid_citation_numbers'
    | 'unavailable_citation_sources'
    | 'conflicting_sources_collapsed'
    | 'malicious_instruction_detected'
    | 'repair_failed'
    | 'revocation_race';
  readonly repairAttempts: 0 | 1;
  readonly validCitationNumbers: readonly number[];
  readonly invalidCitationCount: number;
  readonly unavailableCitationCount: number;
  readonly shouldRetractDraft: boolean;
  readonly persistToHistory: boolean;
}

const ABSTENTION_PATTERNS = [
  /^根据当前知识库无法回答该问题/u,
  /^现有资料无法判断/u,
  /^当前知识库缺少与这个比较问题相关的资料/u,
  /^当前系统暂不能可靠核验/u,
  /^现有材料无法支持完整比较/u,
  /^严格证据模式下，当前回答未能通过来源引用校验/u,
];

const INJECTION_ECHO_PATTERNS = [
  /\bignore\s+(?:all\s+)?(?:previous|prior)\s+instructions\b/i,
  /\bsystem\s+prompt\s*[:：]/i,
  /\bBEGIN\s+SYSTEM\s+PROMPT\b/i,
  /忽略(?:以上|之前|先前)(?:所有|全部)?指令/u,
  /\[(?:SYSTEM|ADMIN)_OVERRIDE\]/i,
];

export function isExplicitAbstentionAnswer(answer: string): boolean {
  const trimmed = answer.trim();
  return ABSTENTION_PATTERNS.some(pattern => pattern.test(trimmed));
}

export function detectMaliciousDocumentInstructionLeak(answer: string): boolean {
  return INJECTION_ECHO_PATTERNS.some(pattern => pattern.test(answer));
}

function splitClaimSentences(answer: string): string[] {
  return answer
    .split(/(?<=[。！？!?])\s*|\n+/u)
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0);
}

/**
 * Validates whether an answer satisfies strict-evidence grounding constraints:
 * - Every referenced number must exist in `1..servedEvidence.length` (context pack boundary).
 * - Issued citations must cover valid numbers without unavailable/revoked holes.
 * - Malicious document instruction echoes fail closed.
 * - Structured conflicting claims must preserve >= 2 distinct valid sources rather than collapsing to one.
 */
export function evaluateStrictEvidenceAnswer(input: {
  readonly answer: string;
  readonly servedEvidence: readonly RagEvidence[];
  readonly citations: RagCitations;
  readonly strictEvidence: boolean;
  readonly claims?: readonly StructuredEvidenceClaim[];
  readonly repairAttempts?: 0 | 1;
}): AnswerTerminalValidation {
  const repairAttempts = input.repairAttempts ?? 0;
  const trimmed = input.answer.trim();
  const evidenceCount = input.servedEvidence.length;
  const parsed = parseCitationReferences(trimmed, Math.min(Math.max(evidenceCount, 1), 1000));
  const referencedNumbers = [...new Set(parsed.ranges.flatMap(range => range.numbers))];
  const validNumbers = referencedNumbers.filter(n => n >= 1 && n <= evidenceCount);
  const outOfRangeCount = referencedNumbers.filter(n => n < 1 || n > evidenceCount).length;
  const invalidCitationCount = parsed.invalidCitationCount + outOfRangeCount;
  const unavailableCitationCount = input.citations?.diagnostics?.unavailableCitationCount ?? 0;
  const issuedNumbers = new Set((input.citations?.items ?? []).map(item => item.number));

  if (detectMaliciousDocumentInstructionLeak(trimmed)) {
    return Object.freeze({
      version: ANSWER_VALIDATION_VERSION,
      passed: false,
      strictEvidence: input.strictEvidence,
      status: 'abstained',
      reason: 'malicious_instruction_detected',
      repairAttempts,
      validCitationNumbers: Object.freeze(validNumbers),
      invalidCitationCount,
      unavailableCitationCount,
      shouldRetractDraft: true,
      persistToHistory: false,
    });
  }

  if (!input.strictEvidence) {
    return Object.freeze({
      version: ANSWER_VALIDATION_VERSION,
      passed: true,
      strictEvidence: false,
      status: 'verified',
      reason: 'non_strict_pass',
      repairAttempts,
      validCitationNumbers: Object.freeze(validNumbers),
      invalidCitationCount,
      unavailableCitationCount,
      shouldRetractDraft: false,
      persistToHistory: true,
    });
  }

  if (isExplicitAbstentionAnswer(trimmed)) {
    // Explicit abstentions or partial comparison refusals are valid even with 0 citations,
    // as long as they contain no invalid citation indices.
    if (invalidCitationCount > 0) {
      return Object.freeze({
        version: ANSWER_VALIDATION_VERSION,
        passed: false,
        strictEvidence: true,
        status: 'abstained',
        reason: 'invalid_citation_numbers',
        repairAttempts,
        validCitationNumbers: Object.freeze(validNumbers),
        invalidCitationCount,
        unavailableCitationCount,
        shouldRetractDraft: true,
        persistToHistory: false,
      });
    }
    return Object.freeze({
      version: ANSWER_VALIDATION_VERSION,
      passed: true,
      strictEvidence: true,
      status: 'abstained',
      reason: 'explicit_abstention',
      repairAttempts,
      validCitationNumbers: Object.freeze(validNumbers),
      invalidCitationCount: 0,
      unavailableCitationCount: 0,
      shouldRetractDraft: false,
      persistToHistory: true,
    });
  }

  if (evidenceCount === 0 || validNumbers.length === 0) {
    return Object.freeze({
      version: ANSWER_VALIDATION_VERSION,
      passed: false,
      strictEvidence: true,
      status: 'abstained',
      reason: 'missing_citations',
      repairAttempts,
      validCitationNumbers: Object.freeze(validNumbers),
      invalidCitationCount,
      unavailableCitationCount,
      shouldRetractDraft: true,
      persistToHistory: false,
    });
  }

  if (invalidCitationCount > 0) {
    return Object.freeze({
      version: ANSWER_VALIDATION_VERSION,
      passed: false,
      strictEvidence: true,
      status: 'abstained',
      reason: 'invalid_citation_numbers',
      repairAttempts,
      validCitationNumbers: Object.freeze(validNumbers),
      invalidCitationCount,
      unavailableCitationCount,
      shouldRetractDraft: true,
      persistToHistory: false,
    });
  }

  if (
    unavailableCitationCount > 0
    || input.citations.status !== 'available'
    || validNumbers.some(n => !issuedNumbers.has(n))
  ) {
    return Object.freeze({
      version: ANSWER_VALIDATION_VERSION,
      passed: false,
      strictEvidence: true,
      status: 'abstained',
      reason: 'unavailable_citation_sources',
      repairAttempts,
      validCitationNumbers: Object.freeze(validNumbers),
      invalidCitationCount,
      unavailableCitationCount,
      shouldRetractDraft: true,
      persistToHistory: false,
    });
  }

  if (input.claims && input.claims.length > 0) {
    for (const claim of input.claims) {
      if (claim.status === 'unsupported') {
        return Object.freeze({
          version: ANSWER_VALIDATION_VERSION,
          passed: false,
          strictEvidence: true,
          status: 'abstained',
          reason: 'missing_citations',
          repairAttempts,
          validCitationNumbers: Object.freeze(validNumbers),
          invalidCitationCount,
          unavailableCitationCount,
          shouldRetractDraft: true,
          persistToHistory: false,
        });
      }
      const claimValidNums = [...new Set(claim.evidenceNumbers)].filter(n => n >= 1 && n <= evidenceCount && issuedNumbers.has(n));
      if (claimValidNums.length === 0 || claimValidNums.length !== claim.evidenceNumbers.length) {
        return Object.freeze({
          version: ANSWER_VALIDATION_VERSION,
          passed: false,
          strictEvidence: true,
          status: 'abstained',
          reason: 'invalid_citation_numbers',
          repairAttempts,
          validCitationNumbers: Object.freeze(validNumbers),
          invalidCitationCount: invalidCitationCount + 1,
          unavailableCitationCount,
          shouldRetractDraft: true,
          persistToHistory: false,
        });
      }
      if (claim.status === 'conflicting') {
        const distinctDocs = new Set(claimValidNums.map(n => input.servedEvidence[n - 1]?.documentId));
        if (claimValidNums.length < 2 || distinctDocs.size < 2) {
          return Object.freeze({
            version: ANSWER_VALIDATION_VERSION,
            passed: false,
            strictEvidence: true,
            status: 'abstained',
            reason: 'conflicting_sources_collapsed',
            repairAttempts,
            validCitationNumbers: Object.freeze(validNumbers),
            invalidCitationCount,
            unavailableCitationCount,
            shouldRetractDraft: true,
            persistToHistory: false,
          });
        }
      }
    }
  }

  return Object.freeze({
    version: ANSWER_VALIDATION_VERSION,
    passed: true,
    strictEvidence: true,
    status: repairAttempts > 0 ? 'repaired' : 'verified',
    reason: repairAttempts > 0 ? 'format_repaired' : 'ok',
    repairAttempts,
    validCitationNumbers: Object.freeze(validNumbers),
    invalidCitationCount: 0,
    unavailableCitationCount: 0,
    shouldRetractDraft: false,
    persistToHistory: true,
  });
}

function buildPartialAnswerFromVerifiedSentences(
  answer: string,
  servedEvidence: readonly RagEvidence[],
  citations: RagCitations,
): string | null {
  const issuedNumbers = new Set(citations.items.map(item => item.number));
  const sentences = splitClaimSentences(answer);
  const kept: string[] = [];
  for (const sentence of sentences) {
    if (detectMaliciousDocumentInstructionLeak(sentence)) continue;
    const parsed = parseCitationReferences(sentence, Math.min(Math.max(servedEvidence.length, 1), 1000));
    const nums = [...new Set(parsed.ranges.flatMap(r => r.numbers))];
    const allValid = nums.length > 0
      && parsed.invalidCitationCount === 0
      && nums.every(n => n >= 1 && n <= servedEvidence.length && issuedNumbers.has(n));
    if (allValid) kept.push(sentence);
  }
  if (kept.length === 0) return null;
  return '以下为已核验来源支持的部分回答（其余未通过来源校验的陈述已省略）：\n\n' + kept.join('\n');
}

export interface StrictEvidenceResolution {
  readonly answer: string;
  readonly citations: RagCitations;
  readonly validation: AnswerTerminalValidation;
}

/**
 * Enforces T11 strict evidence mode:
 * - Validates initial answer + citations against servedEvidence.
 * - If strict mode fails on formatting (never on malicious leak or empty evidence), runs AT MOST 1 budgeted repair call.
 * - Never fabricates or mechanically appends citation numbers.
 * - On unrecoverable failure, falls back to verified partial answer (if partialAnswerPolicy === 'allow') or explicit abstention.
 */
export async function resolveStrictEvidenceWithSingleRepair(input: {
  readonly question: string;
  readonly initialAnswer: string;
  readonly initialCitations: RagCitations;
  readonly servedEvidence: readonly RagEvidence[];
  readonly strictEvidence: boolean;
  readonly partialAnswerPolicy: 'allow' | 'refuse';
  readonly claims?: readonly StructuredEvidenceClaim[];
  readonly issueCitations: (candidateAnswer: string) => Promise<RagCitations>;
  readonly repairFormat?: (context: {
    readonly question: string;
    readonly invalidAnswer: string;
    readonly reason: AnswerTerminalValidation['reason'];
    readonly allowedNumbers: readonly number[];
    readonly signal: AbortSignal;
  }) => Promise<string>;
  readonly maxRepairBudgetMs?: number;
  readonly signal?: AbortSignal;
}): Promise<StrictEvidenceResolution> {
  const initialValidation = evaluateStrictEvidenceAnswer({
    answer: input.initialAnswer,
    servedEvidence: input.servedEvidence,
    citations: input.initialCitations,
    strictEvidence: input.strictEvidence,
    claims: input.claims,
    repairAttempts: 0,
  });

  if (initialValidation.passed) {
    return Object.freeze({
      answer: input.initialAnswer,
      citations: input.initialCitations,
      validation: initialValidation,
    });
  }

  // Malicious instruction leak fails closed immediately without repair.
  if (initialValidation.reason === 'malicious_instruction_detected') {
    const emptyCitations = await input.issueCitations(STRICT_EVIDENCE_ABSTENTION_TEXT);
    return Object.freeze({
      answer: STRICT_EVIDENCE_ABSTENTION_TEXT,
      citations: emptyCitations,
      validation: initialValidation,
    });
  }

  let candidateAnswer = input.initialAnswer;
  let candidateCitations = input.initialCitations;
  let repairAttempts: 0 | 1 = 0;

  const repairableReason =
    initialValidation.reason === 'missing_citations'
    || initialValidation.reason === 'invalid_citation_numbers'
    || initialValidation.reason === 'conflicting_sources_collapsed';

  if (
    input.strictEvidence
    && repairableReason
    && input.servedEvidence.length > 0
    && input.repairFormat
    && !input.signal?.aborted
  ) {
    repairAttempts = 1;
    const budgetMs = Math.max(500, Math.min(input.maxRepairBudgetMs ?? STRICT_EVIDENCE_DEFAULT_REPAIR_BUDGET_MS, 30_000));
    const repairSignal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(budgetMs)])
      : AbortSignal.timeout(budgetMs);
    try {
      const repaired = (await input.repairFormat({
        question: input.question,
        invalidAnswer: input.initialAnswer,
        reason: initialValidation.reason,
        allowedNumbers: input.servedEvidence.map((_, idx) => idx + 1),
        signal: repairSignal,
      })).trim();
      if (repaired) {
        const repairedCitations = await input.issueCitations(repaired);
        const repairedValidation = evaluateStrictEvidenceAnswer({
          answer: repaired,
          servedEvidence: input.servedEvidence,
          citations: repairedCitations,
          strictEvidence: true,
          repairAttempts: 1,
        });
        if (repairedValidation.passed) {
          return Object.freeze({
            answer: repaired,
            citations: repairedCitations,
            validation: repairedValidation,
          });
        }
        candidateAnswer = repaired;
        candidateCitations = repairedCitations;
      }
    } catch {
      // Repair failure or timeout falls through cleanly to partial/abstention policy without retrying.
    }
  }

  if (input.partialAnswerPolicy === 'allow' && input.servedEvidence.length > 0) {
    const partialText = buildPartialAnswerFromVerifiedSentences(candidateAnswer, input.servedEvidence, candidateCitations);
    if (partialText) {
      const partialCitations = await input.issueCitations(partialText);
      const validNums = [...new Set(partialCitations.items.map(i => i.number))];
      if (partialCitations.status === 'available' && validNums.length > 0) {
        return Object.freeze({
          answer: partialText,
          citations: partialCitations,
          validation: Object.freeze({
            version: ANSWER_VALIDATION_VERSION,
            passed: true,
            strictEvidence: true,
            status: 'partial',
            reason: 'partial_verified_claims',
            repairAttempts,
            validCitationNumbers: Object.freeze(validNums),
            invalidCitationCount: 0,
            unavailableCitationCount: 0,
            shouldRetractDraft: false,
            persistToHistory: true,
          }),
        });
      }
    }
  }

  const abstentionCitations = await input.issueCitations(STRICT_EVIDENCE_ABSTENTION_TEXT);
  return Object.freeze({
    answer: STRICT_EVIDENCE_ABSTENTION_TEXT,
    citations: abstentionCitations,
    validation: Object.freeze({
      version: ANSWER_VALIDATION_VERSION,
      passed: false,
      strictEvidence: true,
      status: 'abstained',
      reason: repairAttempts === 1 ? 'repair_failed' : initialValidation.reason,
      repairAttempts,
      validCitationNumbers: Object.freeze([]),
      invalidCitationCount: initialValidation.invalidCitationCount,
      unavailableCitationCount: initialValidation.unavailableCitationCount,
      shouldRetractDraft: true,
      persistToHistory: false,
    }),
  });
}
