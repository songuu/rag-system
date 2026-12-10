import {AsyncLocalStorage} from 'node:async_hooks';
import {after} from 'next/server';
import type {RetrievalRecordAuthorizationIdentity} from './retrieval-record-authorization';
import type {PublicationSearchObservation} from './publication-search-runtime';
import {retrievalRecordEntrypointEnabled, type RetrievalRecord} from './retrieval-record';
import {admitRetrievalRecord, observeRetrievalRecordHostUnavailable, type RetrievalRecordRuntimeOptions, type SearchRetrievalRecordExecution} from './retrieval-record-runtime';
import {currentAuthorizedEvalRetrievalRecordSample} from './retrieval-record-eval-context';
export {createEvalRetrievalRecordRun, withEvalRetrievalRecordRun, withAuthorizedEvalRetrievalRecordSample} from './retrieval-record-eval-context';

type ConfigIdentity = {source: 'active' | 'legacy'; revision: string | null; configDigest: string; indexFingerprint: string};
export type AskRetrievalRecordTerminal = Readonly<{terminal: RetrievalRecord['terminal']}>;
export interface AskRetrievalRecordPort {
  setConfig(identity: ConfigIdentity): void;
  observe(observation: PublicationSearchObservation): void;
  setResultCount(count: number): void;
}
interface AskState {
  closed: boolean;
  admit(authorization: RetrievalRecordAuthorizationIdentity): AskRetrievalRecordPort | null;
}
const askContext = new AsyncLocalStorage<AskState>();

function copyAuthorization(value: RetrievalRecordAuthorizationIdentity): RetrievalRecordAuthorizationIdentity {
  return Object.freeze({actorId: value.actorId, tenantId: value.tenantId, corpusId: value.corpusId,
    role: value.role, accessMode: value.accessMode, requestId: value.requestId,
    ...(value.apiCredentialId === undefined ? {} : {apiCredentialId: value.apiCredentialId})});
}
function sameAuthorization(a: RetrievalRecordAuthorizationIdentity, b: RetrievalRecordAuthorizationIdentity): boolean {
  return a.actorId === b.actorId && a.tenantId === b.tenantId && a.corpusId === b.corpusId
    && a.accessMode === b.accessMode && a.role === b.role && a.apiCredentialId === b.apiCredentialId;
}
function sameConfig(a: ConfigIdentity, b: ConfigIdentity): boolean {
  return a.source === b.source && a.revision === b.revision && a.configDigest === b.configDigest && a.indexFingerprint === b.indexFingerprint;
}

type TerminalWork = (() => Promise<void>) | null;
/** A host closure contains only this promise; it never retains Request, response or evidence. */
function waitForTerminal(work: Promise<TerminalWork>): () => Promise<void> {
  let invoked = false;
  return async () => {
    if (invoked) return;
    invoked = true;
    const selected = await work;
    if (selected) await selected();
  };
}
/** The owned CLI has no Next request scope; its existing executor deadline settles the promise. */
function scheduleInProcessEval(work: () => Promise<void>): void {void work().catch(() => undefined);}

export function createAskRetrievalRecordLifecycle(input: {correlationRequestId?: string; startedAt: number},
  options: RetrievalRecordRuntimeOptions = {}): {run<T>(work: () => T): T; seal(terminal: AskRetrievalRecordTerminal): void} {
  const parent = askContext.getStore();
  if (parent && !parent.closed) {
    // Internal nesting shares the outer terminal owner instead of writing twice.
    return {run: work => askContext.run(parent, work), seal() {}};
  }
  const binding = currentAuthorizedEvalRetrievalRecordSample();
  let settle!: (work: TerminalWork) => void;
  const work = new Promise<TerminalWork>(resolve => {settle = resolve;});
  let available = retrievalRecordEntrypointEnabled(options.env ?? process.env, binding ? 'eval' : 'ask');
  if (available) {
    try {(options.schedule ?? (binding ? scheduleInProcessEval : after))(waitForTerminal(work));}
    catch {available = false; observeRetrievalRecordHostUnavailable();}
  }
  let execution: SearchRetrievalRecordExecution | null = null;
  let admittedAuthorization: RetrievalRecordAuthorizationIdentity | null = null;
  let port: AskRetrievalRecordPort | null = null;
  let resultCount: number | null = null;
  let invalidated = false;
  const state: AskState = {closed: false, admit(authorization) {
    if (state.closed || !available || invalidated || binding && !sameAuthorization(binding.authorization, authorization)) return null;
    if (port) return admittedAuthorization && sameAuthorization(admittedAuthorization, authorization) ? port : null;
    execution = admitRetrievalRecord({...input, authorization, entrypoint: binding ? 'eval' : 'ask',
      ...(binding ? {evalRunId: binding.runId} : {})}, {...options, schedule: settle});
    if (!execution) return null;
    admittedAuthorization = copyAuthorization(authorization);
    const selected = execution;
    port = Object.freeze({setConfig(identity: ConfigIdentity) {
      if (state.closed || invalidated) return;
      if (binding && !sameConfig(binding.knowledgeConfig, identity)) {invalidated = true; return;}
      selected.setConfig(identity);
    }, observe(observation: PublicationSearchObservation) {
      if (!state.closed && !invalidated) selected.observe(observation);
    }, setResultCount(count: number) {
      if (!state.closed && !invalidated && Number.isSafeInteger(count) && count >= 0 && count <= 2_147_483_647) resultCount = count;
    }});
    return port;
  }};
  return {
    run: task => askContext.run(state, task),
    seal(terminal) {
      if (state.closed) return;
      state.closed = true;
      try {
        if (execution && !invalidated) execution.seal({terminal: terminal.terminal, succeeded: terminal.terminal === 'succeeded',
          resultCount, failureCode: binding ? 'EVAL_FAILED' : 'ASK_FAILED'});
      } finally {
        // Resolution is idempotent. Invalid/absent records release the pre-registered host task.
        settle(null);
      }
    },
  };
}

export function admitCurrentAskRetrievalRecord(input: {authorization: RetrievalRecordAuthorizationIdentity}): AskRetrievalRecordPort | null {
  return askContext.getStore()?.admit(input.authorization) ?? null;
}
