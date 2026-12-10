import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import type {RetrievalRecordAuthorizationIdentity} from './retrieval-record-authorization';

export type RetrievalRecordConfigIdentity = {source: 'active' | 'legacy'; revision: string | null; configDigest: string; indexFingerprint: string};
/** Public report labels cannot become authority by copying a UUID. */
export interface EvalRetrievalRecordRun {readonly runId: string}
const issuedRuns = new WeakSet<EvalRetrievalRecordRun>();
const evalRuns = new AsyncLocalStorage<{run: EvalRetrievalRecordRun; active: boolean}>();
interface EvalSample {
  readonly runId: string;
  readonly authorization: RetrievalRecordAuthorizationIdentity;
  readonly knowledgeConfig: RetrievalRecordConfigIdentity;
  active: boolean;
}
const evalSamples = new AsyncLocalStorage<EvalSample>();

export function createEvalRetrievalRecordRun(): EvalRetrievalRecordRun {
  const run = Object.freeze({runId: randomUUID()});
  issuedRuns.add(run);
  return run;
}

/** Close scopes after asynchronous completion so escaped tasks cannot inherit authority. */
function scoped<T>(work: () => T, close: () => void): T {
  try {
    const result = work();
    if (result && typeof (result as {then?: unknown}).then === 'function') {
      return Promise.resolve(result).finally(close) as T;
    }
    close();
    return result;
  } catch (error) {close(); throw error;}
}

export function withEvalRetrievalRecordRun<T>(run: EvalRetrievalRecordRun, work: () => T): T {
  if (!issuedRuns.has(run)) throw new Error('Invalid server-owned eval execution run.');
  const state = {run, active: true};
  return evalRuns.run(state, () => scoped(work, () => {state.active = false;}));
}

/** Only the authenticated in-process eval dispatch calls this port, never a header parser. */
export function withAuthorizedEvalRetrievalRecordSample<T>(input: {authorization: RetrievalRecordAuthorizationIdentity;
  knowledgeConfig: RetrievalRecordConfigIdentity; fallbackRun?: EvalRetrievalRecordRun}, work: () => T): T {
  const currentRun = evalRuns.getStore();
  const run = currentRun?.active ? currentRun.run : input.fallbackRun;
  if (!run || !issuedRuns.has(run)) return work();
  const value = input.authorization;
  const authorization = Object.freeze({actorId: value.actorId, tenantId: value.tenantId, corpusId: value.corpusId,
    role: value.role, accessMode: value.accessMode, requestId: value.requestId,
    ...(value.apiCredentialId === undefined ? {} : {apiCredentialId: value.apiCredentialId})});
  const sample: EvalSample = {runId: run.runId, active: true, authorization,
    knowledgeConfig: Object.freeze({source: input.knowledgeConfig.source, revision: input.knowledgeConfig.revision,
      configDigest: input.knowledgeConfig.configDigest, indexFingerprint: input.knowledgeConfig.indexFingerprint})};
  return evalSamples.run(sample, () => scoped(work, () => {sample.active = false;}));
}

/** Internal scalar snapshot only; no serialized representation can install this scope. */
export function currentAuthorizedEvalRetrievalRecordSample(): Readonly<Omit<EvalSample, 'active'>> | null {
  const sample = evalSamples.getStore();
  return sample?.active ? Object.freeze({runId: sample.runId, authorization: sample.authorization, knowledgeConfig: sample.knowledgeConfig}) : null;
}
