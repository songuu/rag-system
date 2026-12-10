import { parsePublicationRecords, publicationPhase, type PublicationPhase, type PublicationRecord } from './publication-client';
import type { PublicationStorage } from './publication-storage';

export type IngestionTaskStage = 'queued' | 'running' | 'prepared' | 'failed' | 'cancelled'
  | 'published' | 'superseded' | 'revoked' | 'unknown';
type IngestionState = 'queued' | 'running' | 'prepared' | 'failed' | 'cancelled';
export interface IngestionTaskStatus {
  readonly requestId: string;
  readonly ingestionState: IngestionState | null;
  readonly stage: IngestionTaskStage;
  readonly phase: PublicationPhase;
  readonly canCancel: boolean;
  readonly errorCode: string | null;
}
export type CancellationState = Readonly<{
  kind: 'none' | 'unknown' | 'cancelled' | 'not-cancelled';
  blocked: boolean;
}>;

const MAX_STATUS_LENGTH = 32 * 1024;
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const CANCELLATION_PREFIX = 'rag.ingestion-cancel.v1:';

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function checkedRecord(input: PublicationRecord): PublicationRecord {
  const value = object(input);
  if (!value || typeof value.createdAt !== 'string' || value.createdAt.length > 64
    || typeof value.requestId !== 'string' || value.requestId.length > 36
    || typeof value.documentId !== 'string' || value.documentId.length > 43
    || typeof value.name !== 'string' || value.name.length > 200) throw new Error('入库任务标识无效，请查询原请求。');
  const record = parsePublicationRecords(JSON.stringify([{
    requestId: value.requestId, documentId: value.documentId, name: value.name, createdAt: value.createdAt, phase: value.phase,
  }]))[0];
  if (!record) throw new Error('入库任务标识无效，请查询原请求。');
  return record;
}

function boundedBody(value: unknown): Record<string, unknown> | null {
  const body = object(value);
  if (!body) return null;
  try {
    if (JSON.stringify(body).length > MAX_STATUS_LENGTH) return null;
  } catch { return null; }
  return body;
}

/** Project only observed stages. The legacy phase remains a separate monotone
 * cache; neither preparation nor an accepted cancellation proves publication. */
export function parseIngestionTaskStatus(payload: unknown, input: PublicationRecord): IngestionTaskStatus {
  const record = checkedRecord(input);
  const unknown = (): IngestionTaskStatus => Object.freeze({ requestId: record.requestId, ingestionState: null,
    stage: 'unknown', phase: 'unknown', canCancel: false, errorCode: null });
  const body = boundedBody(payload), status = object(body?.status);
  if (!body || body.success !== true || body.requestId !== record.requestId || !status || status.backendVerified !== false) return unknown();
  const rawState = status.ingestionState;
  if (rawState !== undefined && !['queued', 'running', 'prepared', 'failed', 'cancelled'].includes(String(rawState))) return unknown();
  const ingestionState = (rawState ?? null) as IngestionState | null;
  let phase: PublicationPhase, stage: IngestionTaskStage;
  if (ingestionState === 'queued' || ingestionState === 'running') {
    if (status.queueState !== 'queued' || status.attemptState !== (ingestionState === 'running' ? 'staging' : 'queued')
      || status.currentlyActive !== false || status.error !== undefined || status.state !== undefined) return unknown();
    phase = 'pending'; stage = ingestionState;
  } else if (ingestionState === 'failed' || ingestionState === 'cancelled') {
    if (status.attemptState !== 'failed' || status.currentlyActive !== false || status.queueState !== undefined || status.state !== undefined) return unknown();
    phase = 'failed'; stage = ingestionState;
  } else if (status.state === 'unknown') {
    if (status.queueState !== undefined || status.attemptState !== undefined || status.currentlyActive !== undefined) return unknown();
    phase = 'unknown'; stage = ingestionState === 'prepared' ? 'prepared' : 'unknown';
  } else {
    if (!['queued', 'claimed', 'cancelled'].includes(String(status.queueState))
      || !['queued', 'staging', 'published', 'failed', 'superseded', 'revoked', null].includes(status.attemptState as string | null)
      || typeof status.currentlyActive !== 'boolean' || status.state !== undefined
      || status.currentlyActive && status.attemptState !== 'published') return unknown();
    phase = publicationPhase(body, record.requestId);
    stage = ['published', 'failed', 'superseded', 'revoked'].includes(phase) ? phase as IngestionTaskStage
      : ingestionState === 'prepared' ? 'prepared' : 'unknown';
  }
  const code = object(status.error)?.code;
  return Object.freeze({ requestId: record.requestId, ingestionState, stage, phase,
    canCancel: ingestionState === 'queued' || ingestionState === 'running',
    errorCode: typeof code === 'string' && SAFE_ERROR_CODE.test(code) ? code : null });
}

function state(kind: CancellationState['kind']): CancellationState { return Object.freeze({ kind, blocked: kind === 'unknown' }); }
function journalIdentity(record: PublicationRecord): string {
  return JSON.stringify({ version: 1, requestId: record.requestId, documentId: record.documentId, createdAt: record.createdAt });
}
function access<T>(operation: string, callback: () => T): T {
  try { return callback(); } catch (cause) { throw new Error(`无法${operation}入库任务的本地取消记录。`, { cause }); }
}
interface Journal { state: CancellationState; corrupt: boolean; canonical: string; key: string }
function journal(storage: PublicationStorage, record: PublicationRecord): Journal {
  const canonical = journalIdentity(record), key = CANCELLATION_PREFIX + record.requestId;
  // Direct keys keep status checks bounded even when the scoped storage view
  // sits over a large browser storage area belonging to many corpora.
  const [intent, cancelled, notCancelled] = access('读取', () => [
    storage.getItem(key + ':intent'), storage.getItem(key + ':resolved:cancelled'), storage.getItem(key + ':resolved:not-cancelled'),
  ]);
  const corrupt = [intent, cancelled, notCancelled].some(value => value !== null && value !== canonical)
    || intent === null && (cancelled !== null || notCancelled !== null) || cancelled !== null && notCancelled !== null;
  return { canonical, key, corrupt, state: corrupt ? state('unknown') : intent === null ? state('none')
    : cancelled !== null ? state('cancelled') : notCancelled !== null ? state('not-cancelled') : state('unknown') };
}

export function getCancellationState(storage: PublicationStorage, input: PublicationRecord): CancellationState {
  return journal(storage, checkedRecord(input)).state;
}

/** A canonical per-job intent survives reload and racing tabs. This deliberately
 * does not claim cross-tab compare-and-swap: the server serializes cancel effects. */
export function beginCancellation(storage: PublicationStorage, input: PublicationRecord): boolean {
  const record = checkedRecord(input), previous = journal(storage, record);
  if (previous.state.kind !== 'none') return false;
  access('保存', () => storage.setItem(previous.key + ':intent', previous.canonical));
  const saved = journal(storage, record);
  if (saved.corrupt || saved.state.kind === 'none') throw new Error('无法保存入库任务的本地取消记录，请查询原请求。');
  return saved.state.kind === 'unknown';
}

/** Called only with the original task's GET observation. A POST acknowledgement
 * and queued/running reads cannot rule out a delayed cancellation commit. */
export function settleCancellation(storage: PublicationStorage, input: PublicationRecord, status: IngestionTaskStatus): CancellationState {
  const record = checkedRecord(input), previous = journal(storage, record);
  if (previous.corrupt || previous.state.kind !== 'unknown' || status.requestId !== record.requestId) return previous.state;
  const terminal = status.ingestionState === 'cancelled' && status.stage === 'cancelled' ? 'cancelled'
    : status.ingestionState === 'prepared' || status.ingestionState === 'failed' && status.stage === 'failed' ? 'not-cancelled' : null;
  if (terminal === null) return previous.state;
  access('保存', () => storage.setItem(`${previous.key}:resolved:${terminal}`, previous.canonical));
  return journal(storage, record).state;
}
