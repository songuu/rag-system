/** Shared closed DTO. This module must remain browser safe and accept no request/evidence objects. */
export const RETRIEVAL_RECORD_LIMITS = Object.freeze({ rows: 1000, retentionDays: 7, recordBytes: 16_384,
  pageBytes: 2_097_152, stages: 6, defaultPageSize: 20, maxPageSize: 100, writeMs: 500, readMs: 1000, connectMs: 100 });
export const RETRIEVAL_RECORD_STAGE_NAMES = ['dense', 'lexical', 'fusion', 'parent-dedup', 'rerank', 'context'] as const;
export const RETRIEVAL_RECORD_STAGE_STATES = ['completed', 'disabled', 'empty'] as const;
export const RETRIEVAL_RECORD_TERMINALS = ['succeeded', 'failed', 'timed-out', 'cancelled'] as const;
export const RETRIEVAL_RECORD_ENTRYPOINTS = ['search', 'ask', 'eval'] as const;
export const RETRIEVAL_RECORD_CODES = ['SEARCH_OK', 'SEARCH_FAILED', 'SEARCH_TIMEOUT', 'SEARCH_CANCELLED', 'SEARCH_CONFIGURATION_UNAVAILABLE', 'SEARCH_REJECTED',
  'ASK_OK', 'ASK_FAILED', 'ASK_TIMEOUT', 'ASK_CANCELLED', 'EVAL_OK', 'EVAL_FAILED', 'EVAL_TIMEOUT', 'EVAL_CANCELLED'] as const;
export interface RetrievalRecordScope { readonly actorId: string; readonly tenantId: string; readonly corpusId: string }
export interface RetrievalRecordStage {
  readonly name: typeof RETRIEVAL_RECORD_STAGE_NAMES[number]; readonly state: typeof RETRIEVAL_RECORD_STAGE_STATES[number];
  readonly elapsedMs: number | null; readonly inputCount: number | null; readonly outputCount: number | null;
}
export interface RetrievalRecord extends RetrievalRecordScope {
  readonly executionId: string; readonly correlationRequestId: string | null; readonly entrypoint: typeof RETRIEVAL_RECORD_ENTRYPOINTS[number];
  readonly evalRunId?: string;
  readonly configSource: 'active' | 'legacy' | null; readonly configRevision: string | null;
  readonly configDigest: string | null; readonly indexFingerprint: string | null;
  readonly startedAt: string; readonly endedAt: string; readonly elapsedMs: number;
  readonly terminal: typeof RETRIEVAL_RECORD_TERMINALS[number]; readonly code: typeof RETRIEVAL_RECORD_CODES[number];
  readonly resultCount: number | null; readonly embeddingExecuted: boolean | null; readonly stages: readonly RetrievalRecordStage[];
}
export interface RetrievalRecordPage {
  readonly records: readonly RetrievalRecord[]; readonly nextCursor: string | null; readonly hasMore: boolean;
  readonly focus: Readonly<{ executionId: string; state: 'observed' | 'not-observed' }> | null;
}
export class RetrievalRecordError extends Error {
  readonly code: 'RETRIEVAL_RECORDS_UNAVAILABLE' | 'INVALID_RETRIEVAL_RECORD_REQUEST'; readonly status: number;
  constructor(code: RetrievalRecordError['code'] = 'RETRIEVAL_RECORDS_UNAVAILABLE', status?: number, options?: ErrorOptions) {
    super(code === 'INVALID_RETRIEVAL_RECORD_REQUEST' ? '检索记录请求无效。' : '记录暂不可用。', options);
    this.name = 'RetrievalRecordError'; this.code = code; this.status = status ?? (code === 'INVALID_RETRIEVAL_RECORD_REQUEST' ? 400 : 503);
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MAX_INTEGER = 2_147_483_647;
const recordKeys = ['executionId','correlationRequestId','entrypoint','actorId','tenantId','corpusId','configSource','configRevision',
  'configDigest','indexFingerprint','startedAt','endedAt','elapsedMs','terminal','code','resultCount','embeddingExecuted','stages'];

export function retrievalRecordsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.RAG_ACCESS_MODE || env.RAG_AUTH_MODE || '').trim().toLowerCase() === 'oidc'
    && env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() === 'active'
    && (env.RAG_RETRIEVAL_RECORDS_PROFILE === 'search-records/v1' || env.RAG_RETRIEVAL_RECORDS_PROFILE === 'retrieval-records/v2');
}
/** The original switch never silently opts an installation into Ask/eval writes. */
export function retrievalRecordEntrypointEnabled(env: Readonly<Record<string, string | undefined>>, entrypoint: unknown): boolean {
  return retrievalRecordsEnabled(env) && (entrypoint === 'search'
    || env.RAG_RETRIEVAL_RECORDS_PROFILE === 'retrieval-records/v2' && (entrypoint === 'ask' || entrypoint === 'eval'));
}
export function requireRetrievalRecordProfile(env: Readonly<Record<string, string | undefined>>): void {
  if (!retrievalRecordsEnabled(env)) throw new RetrievalRecordError();
}
export function retrievalRecordPageSize(value: unknown = RETRIEVAL_RECORD_LIMITS.defaultPageSize): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > RETRIEVAL_RECORD_LIMITS.maxPageSize) invalid();
  return value;
}
export function isRetrievalExecutionId(value: unknown): value is string { return typeof value === 'string' && UUID.test(value); }

/** Reject unknown fields rather than retaining an accidental raw fallback. */
export function parseRetrievalRecord(value: unknown): RetrievalRecord {
  const row = object(value, recordKeys, ['evalRunId']);
  if (!isRetrievalExecutionId(row.executionId) || (row.correlationRequestId !== null && !isRetrievalExecutionId(row.correlationRequestId))) invalid();
  const entrypoint = enumeration(row.entrypoint, RETRIEVAL_RECORD_ENTRYPOINTS);
  if (entrypoint === 'eval' ? !isRetrievalExecutionId(row.evalRunId)
    : Object.hasOwn(row, 'evalRunId') && row.evalRunId !== null) invalid();
  const scope = parseScope(row);
  const startedAt = timestamp(row.startedAt), endedAt = timestamp(row.endedAt);
  if (endedAt < startedAt) invalid();
  const terminal = enumeration(row.terminal, RETRIEVAL_RECORD_TERMINALS), code = enumeration(row.code, RETRIEVAL_RECORD_CODES);
  const prefix = entrypoint.toUpperCase();
  if (!code.startsWith(prefix + '_') || (terminal === 'succeeded') !== (code === prefix + '_OK')
    || (terminal === 'timed-out') !== (code === prefix + '_TIMEOUT') || (terminal === 'cancelled') !== (code === prefix + '_CANCELLED')) invalid();
  const resultCount = nullableCount(row.resultCount);
  if (terminal === 'succeeded' ? resultCount === null : resultCount !== null) invalid();
  if (row.embeddingExecuted !== null && typeof row.embeddingExecuted !== 'boolean') invalid();
  const configSource = row.configSource === null ? null : enumeration(row.configSource, ['active','legacy'] as const);
  const configRevision = row.configRevision;
  if (configSource === null) {
    if (configRevision !== null || row.configDigest !== null || row.indexFingerprint !== null) invalid();
  } else {
    if (typeof row.configDigest !== 'string' || !DIGEST.test(row.configDigest) || typeof row.indexFingerprint !== 'string' || !DIGEST.test(row.indexFingerprint)) invalid();
    if (configSource === 'active') {
      if (typeof configRevision !== 'string' || !/^[1-9][0-9]{0,18}$/.test(configRevision) || BigInt(configRevision) > BigInt('9223372036854775807')) invalid();
    } else if (configRevision !== null) invalid();
  }
  if (!Array.isArray(row.stages) || row.stages.length > RETRIEVAL_RECORD_LIMITS.stages) invalid();
  const seen = new Set<string>();
  const stages = row.stages.map(value => {
    const stage = object(value, ['name','state','elapsedMs','inputCount','outputCount']);
    const name = enumeration(stage.name, RETRIEVAL_RECORD_STAGE_NAMES);
    if (seen.has(name)) invalid(); seen.add(name);
    return Object.freeze({ name, state: enumeration(stage.state, RETRIEVAL_RECORD_STAGE_STATES), elapsedMs: nullableCount(stage.elapsedMs),
      inputCount: nullableCount(stage.inputCount), outputCount: nullableCount(stage.outputCount) });
  });
  const result: RetrievalRecord = { executionId: row.executionId as string, correlationRequestId: row.correlationRequestId as string | null,
    entrypoint, ...scope, configSource, configRevision: configRevision as string | null,
    configDigest: row.configDigest as string | null, indexFingerprint: row.indexFingerprint as string | null,
    startedAt, endedAt, elapsedMs: count(row.elapsedMs), terminal, code, resultCount,
    embeddingExecuted: row.embeddingExecuted as boolean | null, stages: Object.freeze(stages),
    ...(entrypoint === 'eval' ? { evalRunId: row.evalRunId as string } : {}) };
  if (bytes(result) > RETRIEVAL_RECORD_LIMITS.recordBytes) invalid();
  return Object.freeze(result);
}

interface CursorPosition { readonly endedAt: string; readonly executionId: string }
export function encodeRetrievalRecordCursor(scope: RetrievalRecordScope, pageSize: number, position: CursorPosition): string {
  const owner = parseScope(scope), size = retrievalRecordPageSize(pageSize);
  if (!isRetrievalExecutionId(position.executionId)) invalid();
  const payload = JSON.stringify({ v:1, ...owner, pageSize:size, endedAt:timestamp(position.endedAt), executionId:position.executionId });
  return btoa(payload).replaceAll('+','-').replaceAll('/','_').replace(/=+$/, '');
}
export function decodeRetrievalRecordCursor(cursor: string, scope: RetrievalRecordScope, pageSize: number): CursorPosition {
  try {
    if (typeof cursor !== 'string' || cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) invalid();
    const raw = atob(cursor.replaceAll('-','+').replaceAll('_','/'));
    const value = object(JSON.parse(raw), ['v','actorId','tenantId','corpusId','pageSize','endedAt','executionId']);
    const owner = parseScope(scope);
    if (value.v !== 1 || value.pageSize !== retrievalRecordPageSize(pageSize) || value.actorId !== owner.actorId
      || value.tenantId !== owner.tenantId || value.corpusId !== owner.corpusId) invalid();
    const position = { endedAt:timestamp(value.endedAt), executionId: value.executionId as string };
    if (encodeRetrievalRecordCursor(owner,pageSize,position) !== cursor) invalid();
    return Object.freeze(position);
  } catch { throw new RetrievalRecordError('INVALID_RETRIEVAL_RECORD_REQUEST'); }
}

export function parseRetrievalRecordPage(value: unknown, scope: RetrievalRecordScope, pageSize: number = RETRIEVAL_RECORD_LIMITS.defaultPageSize): RetrievalRecordPage {
  const page = object(value, ['records','nextCursor','hasMore','focus']), owner = parseScope(scope), size = retrievalRecordPageSize(pageSize);
  if (!Array.isArray(page.records) || page.records.length > size || typeof page.hasMore !== 'boolean'
    || (page.nextCursor !== null && typeof page.nextCursor !== 'string') || page.hasMore !== (page.nextCursor !== null)) invalid();
  const seen = new Set<string>(); let previous: RetrievalRecord | undefined;
  const records = page.records.map(value => {
    const record = parseRetrievalRecord(value);
    if (record.actorId !== owner.actorId || record.tenantId !== owner.tenantId || record.corpusId !== owner.corpusId || seen.has(record.executionId)) invalid();
    if (previous && (record.endedAt > previous.endedAt || (record.endedAt === previous.endedAt && record.executionId >= previous.executionId))) invalid();
    previous = record; seen.add(record.executionId); return record;
  });
  if (page.nextCursor !== null) {
    const position = decodeRetrievalRecordCursor(page.nextCursor as string, owner, size), last = records.at(-1);
    if (!last || position.executionId !== last.executionId || position.endedAt !== last.endedAt || records.length !== size) invalid();
  }
  let focus: RetrievalRecordPage['focus'] = null;
  if (page.focus !== null) {
    const selected = object(page.focus, ['executionId','state']);
    if (!isRetrievalExecutionId(selected.executionId)) invalid();
    const state = enumeration(selected.state, ['observed','not-observed'] as const);
    if (state === 'not-observed' && seen.has(selected.executionId as string)) invalid();
    focus = Object.freeze({ executionId:selected.executionId as string, state });
  }
  const result = { records:Object.freeze(records), nextCursor:page.nextCursor as string | null, hasMore:page.hasMore as boolean, focus };
  if (bytes(result) > RETRIEVAL_RECORD_LIMITS.pageBytes) invalid();
  return Object.freeze(result);
}

function parseScope(value: RetrievalRecordScope | Record<string,unknown>): RetrievalRecordScope {
  if (!isRetrievalExecutionId(value.actorId) || typeof value.tenantId !== 'string' || !SCOPE.test(value.tenantId)
    || typeof value.corpusId !== 'string' || !SCOPE.test(value.corpusId)) invalid();
  return { actorId:value.actorId as string, tenantId:value.tenantId as string, corpusId:value.corpusId as string };
}
function object(value: unknown, keys: readonly string[], optionalKeys: readonly string[] = []): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const record = value as Record<string,unknown>, actual = Object.keys(record);
  if (keys.some(key => !Object.hasOwn(record, key)) || actual.some(key => !keys.includes(key) && !optionalKeys.includes(key))) invalid();
  return record;
}
function enumeration<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) invalid(); return value as T;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) invalid();
  const date = new Date(value as string);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) invalid(); return value as string;
}
function count(value: unknown): number { if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_INTEGER) invalid(); return value as number; }
function nullableCount(value: unknown): number | null { return value === null ? null : count(value); }
function bytes(value: unknown): number { return new TextEncoder().encode(JSON.stringify(value)).byteLength; }
function invalid(): never { throw new RetrievalRecordError('INVALID_RETRIEVAL_RECORD_REQUEST'); }
