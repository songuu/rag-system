import type {PublicationCandidateStage} from '../../lib/documents/publication-candidate-stages';

export interface SearchDebugScope {
  readonly mode: 'oidc' | 'legacy';
  readonly principalId: string | null;
  readonly tenantId: string | null;
  readonly corpusId: string | null;
}
export interface SearchDebugConfiguration {
  readonly source: 'active' | 'legacy';
  readonly revision: string | null;
  readonly configDigest: string;
  readonly indexFingerprint: string;
}
export interface SearchDebugContext {
  readonly scope: SearchDebugScope;
  readonly sequence: number;
  readonly configuration: SearchDebugConfiguration | null;
  readonly startedAt: string;
}
export type SearchDebugStatus = 'success' | 'failed' | 'cancelled' | 'timeout';
export type SearchDebugClientFailure = 'configuration-mismatch' | 'invalid-response' | 'transport' | null;
export interface SearchDebugStage {
  readonly stage: PublicationCandidateStage['stage'];
  readonly status: PublicationCandidateStage['status'];
  readonly scoreKind: PublicationCandidateStage['scoreKind'];
  readonly totalCount: number | null;
  readonly retainedCount: number | null;
  readonly omittedCount: number | null;
}
export interface SearchDebugDiagnostics {
  readonly status: string | null;
  readonly mode: string | null;
  readonly denseCandidateCount: number | null;
  readonly lexicalCandidateCount: number | null;
  readonly fusedCandidateCount: number | null;
  readonly failureCode: string | null;
  readonly policyDigest: string | null;
  readonly fusionMode: 'rrf' | 'weighted' | null;
  readonly threshold: Readonly<{stage: 'dense' | 'rerank'; value: number}> | null;
  readonly thresholdRejectedCount: number | null;
}
export interface SearchDebugSnapshot {
  readonly context: SearchDebugContext;
  readonly status: SearchDebugStatus;
  readonly requestId: string | null;
  readonly finishedAt: string;
  readonly httpStatus: number | null;
  readonly configuration: SearchDebugConfiguration | null;
  readonly configurationMatches: boolean | null;
  readonly strategy: 'hybrid' | 'semantic' | 'keyword' | null;
  readonly resultCount: number | null;
  readonly elapsedMs: number | null;
  readonly diagnostics: SearchDebugDiagnostics;
  readonly stages: readonly SearchDebugStage[];
  readonly clientFailure: SearchDebugClientFailure;
}
export interface SearchDebugProjectionOptions {
  readonly status: SearchDebugStatus;
  readonly httpStatus: number | null;
  readonly finishedAt: string;
  readonly clientFailure?: SearchDebugClientFailure;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const MAX_REVISION = BigInt('9223372036854775807');
const MAX_COUNT = 1_000_000;
const MAX_SNAPSHOT_BYTES = 16 * 1024;
const STAGES: readonly SearchDebugStage['stage'][] = ['dense', 'lexical', 'fusion', 'parent-dedup', 'rerank', 'context'];
const SCORE_KINDS: readonly SearchDebugStage['scoreKind'][] = ['cosine', 'bm25', 'rrf', 'weighted', 'retrieval', 'provider-relevance', 'context-selection'];
const DIAGNOSTIC_STATUSES = ['published-view', 'dense-only', 'lexical-only', 'shadow', 'fused', 'degraded'] as const;
const DIAGNOSTIC_MODES = ['off', 'shadow', 'active', 'unified'] as const;

function invalid(): Error { return new Error('检索调试快照的范围、配置或请求信息无效。'); }
function object(value: unknown): object | null {
  try { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null; }
  catch { return null; }
}
/** Read whitelisted data properties only. An unexpected getter must not run
 * merely because the UI is preparing its readonly diagnostic projection. */
function data(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch { return undefined; }
}
function array(value: unknown): unknown[] | null {
  try { return Array.isArray(value) ? value : null; } catch { return null; }
}
function member<T extends string>(value: unknown, choices: readonly T[]): T | null {
  return typeof value === 'string' && choices.includes(value as T) ? value as T : null;
}
function hash(value: unknown): string | null { return typeof value === 'string' && DIGEST.test(value) ? value : null; }
function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT ? value : null;
}
function time(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
    || !Number.isFinite(Date.parse(value))) throw invalid();
  const canonical = value.includes('.') ? value : value.slice(0, -1) + '.000Z';
  if (new Date(value).toISOString() !== canonical) throw invalid();
  return value;
}
function sameConfiguration(a: SearchDebugConfiguration, b: SearchDebugConfiguration): boolean {
  return a.source === b.source && a.revision === b.revision && a.configDigest === b.configDigest && a.indexFingerprint === b.indexFingerprint;
}

/** A complete identity is required. A partial observation grants no revision
 * authority and is represented as unknown rather than filled with defaults. */
export function parseSearchDebugConfiguration(value: unknown): SearchDebugConfiguration | null {
  const input = object(value);
  if (!input) return null;
  const source = member(data(input, 'source'), ['active', 'legacy'] as const), revision = data(input, 'revision');
  const configDigest = hash(data(input, 'configDigest')), indexFingerprint = hash(data(input, 'indexFingerprint'));
  if (!source || !configDigest || !indexFingerprint) return null;
  if (source === 'active') {
    if (typeof revision !== 'string' || !/^[1-9][0-9]{0,18}$/.test(revision) || BigInt(revision) > MAX_REVISION) return null;
  } else if (revision !== null) return null;
  return Object.freeze({source, revision: revision as string | null, configDigest, indexFingerprint});
}

export function captureSearchDebugContext(input: SearchDebugContext): SearchDebugContext {
  const value = object(input), selected = object(data(value, 'scope'));
  if (!value || !selected) throw invalid();
  const mode = member(data(selected, 'mode'), ['oidc', 'legacy'] as const);
  const principalId = data(selected, 'principalId'), tenantId = data(selected, 'tenantId'), corpusId = data(selected, 'corpusId');
  const validId = (id: unknown): id is string => typeof id === 'string' && ID.test(id);
  if (!mode || (mode === 'oidc' ? !validId(principalId) || !validId(tenantId) || !validId(corpusId)
    : principalId !== null || !((tenantId === null && corpusId === null) || (validId(tenantId) && validId(corpusId))))) throw invalid();
  const sequence = data(value, 'sequence'), suppliedConfiguration = data(value, 'configuration');
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) throw invalid();
  const configuration = suppliedConfiguration === null ? null : parseSearchDebugConfiguration(suppliedConfiguration);
  if (suppliedConfiguration !== null && configuration === null) throw invalid();
  return Object.freeze({scope: Object.freeze({mode, principalId: principalId as string | null, tenantId: tenantId as string | null,
    corpusId: corpusId as string | null}), sequence, configuration, startedAt: time(data(value, 'startedAt'))});
}

function threshold(value: unknown): SearchDebugDiagnostics['threshold'] {
  const input = object(value), stage = member(data(input, 'stage'), ['dense', 'rerank'] as const), number = data(input, 'value');
  if (!stage || typeof number !== 'number' || !Number.isFinite(number) || stage === 'dense' && (number < -1 || number > 1)) return null;
  return Object.freeze({stage, value: number});
}
function code(value: unknown): string | null { return typeof value === 'string' && CODE.test(value) ? value : null; }
function stages(value: unknown): readonly SearchDebugStage[] {
  const input = array(value), length = count(data(input, 'length'));
  if (!input || length === null || length > STAGES.length) return Object.freeze([]);
  const result: SearchDebugStage[] = [], seen = new Set<string>();
  for (let index = 0; index < length; index++) {
    const item = object(data(input, String(index))), stage = member(data(item, 'stage'), STAGES);
    const status = member(data(item, 'status'), ['completed', 'disabled', 'empty'] as const), scoreKind = member(data(item, 'scoreKind'), SCORE_KINDS);
    if (!stage || !status || !scoreKind || seen.has(stage)) return Object.freeze([]);
    seen.add(stage);
    const totalCount = count(data(item, 'totalCount')), retained = count(data(item, 'retainedCount')), omitted = count(data(item, 'omittedCount'));
    result.push(Object.freeze({stage, status, scoreKind, totalCount,
      retainedCount: totalCount !== null && retained !== null && retained > totalCount ? null : retained,
      omittedCount: totalCount !== null && omitted !== null && omitted > totalCount ? null : omitted}));
  }
  return Object.freeze(result);
}

export function projectSearchDebugSnapshot(input: SearchDebugContext, payload: unknown, options: SearchDebugProjectionOptions): SearchDebugSnapshot {
  const context = captureSearchDebugContext(input), settings = object(options);
  const requestedStatus = member(data(settings, 'status'), ['success', 'failed', 'cancelled', 'timeout'] as const);
  const httpStatus = data(settings, 'httpStatus'), suppliedFailure = data(settings, 'clientFailure');
  if (!settings || !requestedStatus || !(httpStatus === null || typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599)
    || !(suppliedFailure === undefined || suppliedFailure === null || member(suppliedFailure, ['configuration-mismatch', 'invalid-response', 'transport']))) throw invalid();
  // Cancellation/timeout is a local terminal observation. A late body must not
  // drag an earlier query's server facts into that terminal snapshot.
  const body = requestedStatus === 'cancelled' || requestedStatus === 'timeout' ? null : object(payload);
  const configuration = parseSearchDebugConfiguration(data(body, 'knowledgeConfig'));
  const configurationMatches = context.configuration === null ? null : configuration === null
    ? requestedStatus === 'success' ? false : null : sameConfiguration(context.configuration, configuration);
  const mismatch = requestedStatus === 'success' && configurationMatches === false;
  const diagnostics = object(data(body, 'diagnostics')), policy = object(data(diagnostics, 'retrievalPolicy'));
  const results = array(data(body, 'results')), resultLength = count(data(results, 'length'));
  const elapsed = data(body, 'elapsedMs'), requestId = data(body, 'requestId');
  const snapshot: SearchDebugSnapshot = Object.freeze({
    context, status: mismatch ? 'failed' : requestedStatus,
    requestId: typeof requestId === 'string' && REQUEST_ID.test(requestId) ? requestId : null,
    finishedAt: time(data(settings, 'finishedAt')), httpStatus: httpStatus as number | null, configuration, configurationMatches,
    strategy: member(data(body, 'strategy'), ['hybrid', 'semantic', 'keyword'] as const),
    resultCount: resultLength !== null && resultLength <= 100 ? resultLength : null,
    elapsedMs: typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
    diagnostics: Object.freeze({
      status: member(data(diagnostics, 'status'), DIAGNOSTIC_STATUSES), mode: member(data(diagnostics, 'mode'), DIAGNOSTIC_MODES),
      denseCandidateCount: count(data(diagnostics, 'denseCandidateCount')), lexicalCandidateCount: count(data(diagnostics, 'lexicalCandidateCount')),
      fusedCandidateCount: count(data(diagnostics, 'fusedCandidateCount')),
      failureCode: requestedStatus === 'failed' ? code(data(data(body, 'error'), 'code')) ?? code(data(diagnostics, 'failureCode')) : code(data(diagnostics, 'failureCode')),
      policyDigest: hash(data(diagnostics, 'policyDigest')), fusionMode: member(data(data(policy, 'fusion'), 'mode'), ['rrf', 'weighted'] as const),
      threshold: threshold(data(policy, 'threshold')), thresholdRejectedCount: count(data(data(data(diagnostics, 'rerank'), 'threshold'), 'rejectedCount')),
    }),
    stages: stages(data(diagnostics, 'candidateStages')),
    clientFailure: mismatch ? 'configuration-mismatch' : (suppliedFailure ?? null) as SearchDebugClientFailure,
  });
  if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > MAX_SNAPSHOT_BYTES) throw invalid();
  return snapshot;
}
