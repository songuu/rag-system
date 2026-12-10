import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import type { RetrievalRecordAuthorizationIdentity } from './retrieval-record-authorization';
import type { PublicationSearchObservation } from './publication-search-runtime';
import { PostgresRetrievalRecordStore } from './postgres-retrieval-record-store';
import { createRetrievalRecordTransactionRunner } from './retrieval-record-database';
import { isRetrievalExecutionId, parseRetrievalRecord, retrievalRecordEntrypointEnabled, RETRIEVAL_RECORD_STAGE_NAMES,
  RETRIEVAL_RECORD_STAGE_STATES, type RetrievalRecord, type RetrievalRecordStage } from './retrieval-record';

export type RetrievalRecordAuthorization = RetrievalRecordAuthorizationIdentity;
type ConfigIdentity = Pick<RetrievalRecord, 'configSource' | 'configRevision' | 'configDigest' | 'indexFingerprint'>;
export type RetrievalRecordScheduleState = Readonly<{ state: 'scheduled' | 'unavailable' | 'disabled'; executionId?: string }>;
type TerminalInput = { succeeded: boolean; resultCount: number | null; failureCode: RetrievalRecord['code']; terminal?: RetrievalRecord['terminal'] };
type WriteInput = { authorization: RetrievalRecordAuthorization; record: RetrievalRecord };
export interface RetrievalRecordRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  elapsedNow?: () => number;
  schedule?: (work: () => Promise<void>) => void;
  write?: (input: WriteInput) => Promise<unknown>;
}
type Counters = Record<'scheduled' | 'unavailable' | 'writeSucceeded' | 'writeFailed', number>;
const runtimeGlobal = globalThis as typeof globalThis & { __ragRetrievalRecordCountersV1?: Counters };
const counters = runtimeGlobal.__ragRetrievalRecordCountersV1 ??= { scheduled: 0, unavailable: 0, writeSucceeded: 0, writeFailed: 0 };
function increment(name: keyof Counters) { counters[name] = Math.min(Number.MAX_SAFE_INTEGER, counters[name] + 1); }
export function getRetrievalRecordRuntimeCounters(): Readonly<Counters> { return Object.freeze({ ...counters }); }
/** Share a fixed counter with hosts that fail before record admission. */
export function observeRetrievalRecordHostUnavailable(): void {increment('unavailable');}

async function writeTerminal(input: WriteInput): Promise<unknown> {
  return new PostgresRetrievalRecordStore(createRetrievalRecordTransactionRunner()).appendTerminal(input);
}

/** Keep the after closure separate from the request's observer/configuration scope. */
function terminalWrite(input: WriteInput, write: (input: WriteInput) => Promise<unknown>): () => Promise<void> {
  let invoked = false;
  return async () => {
    if (invoked) return;
    invoked = true;
    try { await write(input); increment('writeSucceeded'); }
    catch { increment('writeFailed'); }
  };
}

export interface SearchRetrievalRecordExecution {
  readonly executionId: string;
  setConfig(identity: { source: 'active' | 'legacy'; revision: string | null; configDigest: string; indexFingerprint: string }): void;
  observe(observation: PublicationSearchObservation): void;
  seal(terminal: TerminalInput): RetrievalRecordScheduleState;
}

/** This admission accepts only server-authenticated scalar identity, never a Request/body/response. */
export function admitSearchRetrievalRecord(input: { authorization: RetrievalRecordAuthorization; correlationRequestId?: string; startedAt: number },
  options: RetrievalRecordRuntimeOptions = {}): SearchRetrievalRecordExecution | null {
  return admitRetrievalRecord({...input, entrypoint: 'search'}, options);
}

/** Server-owned entrypoint selection; HTTP callers cannot supply this identity. */
export function admitRetrievalRecord(input: { authorization: RetrievalRecordAuthorization; correlationRequestId?: string; startedAt: number;
  entrypoint: RetrievalRecord['entrypoint']; evalRunId?: string }, options: RetrievalRecordRuntimeOptions = {}): SearchRetrievalRecordExecution | null {
  if (!retrievalRecordEntrypointEnabled(options.env ?? process.env, input.entrypoint) || input.authorization.accessMode !== 'oidc'
    || !isRetrievalExecutionId(input.authorization.actorId)) return null;
  const authorization: RetrievalRecordAuthorization = Object.freeze({ actorId: input.authorization.actorId,
    tenantId: input.authorization.tenantId, corpusId: input.authorization.corpusId, role: input.authorization.role,
    accessMode: input.authorization.accessMode, requestId: input.authorization.requestId,
    ...(input.authorization.apiCredentialId ? { apiCredentialId: input.authorization.apiCredentialId } : {}) });
  const executionId = randomUUID(), startedAt = input.startedAt, now = options.now ?? Date.now;
  const elapsedNow = options.elapsedNow ?? (() => performance.now()), elapsedStartedAt = elapsedNow();
  const correlationRequestId = isRetrievalExecutionId(input.correlationRequestId) ? input.correlationRequestId : null;
  let identity: ConfigIdentity = { configSource: null, configRevision: null, configDigest: null, indexFingerprint: null };
  let embeddingExecuted: boolean | null = null;
  let interruption: 'cancelled' | 'timed-out' | null = null;
  let sealed: RetrievalRecordScheduleState | undefined;
  const stages = new Map<RetrievalRecordStage['name'], RetrievalRecordStage>();
  return {
    executionId,
    setConfig(value) {
      if (!sealed) identity = { configSource: value.source, configRevision: value.revision,
        configDigest: value.configDigest, indexFingerprint: value.indexFingerprint };
    },
    observe(value) {
      if (sealed) return;
      if (value.kind === 'embedding') {
        if (value.executed === true) embeddingExecuted = true;
        else if (value.executed === false && embeddingExecuted === null) embeddingExecuted = false;
      } else if (value.kind === 'interruption') {
        if (interruption === null && (value.reason === 'cancelled' || value.reason === 'timed-out')) interruption = value.reason;
      } else if (value.kind === 'stage' && RETRIEVAL_RECORD_STAGE_NAMES.includes(value.name)
        && RETRIEVAL_RECORD_STAGE_STATES.includes(value.state)) {
        stages.set(value.name, { name: value.name, state: value.state, elapsedMs: value.elapsedMs,
          inputCount: value.inputCount, outputCount: value.outputCount });
      }
    },
    seal(terminal) {
      if (sealed) return sealed;
      // Freeze before handing work to the host: late provider work cannot revise this fact.
      sealed = Object.freeze({ state: 'unavailable', executionId });
      try {
        const endedAt = now(), elapsedMs = elapsedNow() - elapsedStartedAt;
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0) throw new Error('Invalid monotonic record duration.');
        const selected = terminal.terminal ?? interruption ?? (terminal.succeeded ? 'succeeded' : 'failed');
        const prefix = input.entrypoint === 'search' ? 'SEARCH' : input.entrypoint === 'eval' ? 'EVAL' : 'ASK';
        const record = parseRetrievalRecord({ executionId, correlationRequestId, entrypoint: input.entrypoint,
          ...(input.entrypoint === 'eval' ? {evalRunId: input.evalRunId} : {}),
          actorId: authorization.actorId, tenantId: authorization.tenantId, corpusId: authorization.corpusId, ...identity,
          startedAt: new Date(startedAt).toISOString(), endedAt: new Date(endedAt).toISOString(), elapsedMs: Math.round(elapsedMs),
          terminal: selected, code: selected === 'cancelled' ? `${prefix}_CANCELLED` : selected === 'timed-out' ? `${prefix}_TIMEOUT`
            : selected === 'succeeded' ? `${prefix}_OK` : terminal.failureCode,
          resultCount: selected === 'succeeded' ? terminal.resultCount : null, embeddingExecuted, stages: [...stages.values()] });
        const work = terminalWrite({ authorization, record }, options.write ?? writeTerminal);
        (options.schedule ?? after)(work);
        sealed = Object.freeze({ state: 'scheduled', executionId });
        increment('scheduled');
      } catch { increment('unavailable'); }
      return sealed;
    },
  };
}
