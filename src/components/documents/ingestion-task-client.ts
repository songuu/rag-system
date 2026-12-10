import { parsePublicationRecords, type PublicationRecord } from './publication-client';
import type { PublicationStorage } from './publication-storage';
import type {IngestionRetryEligibility} from '../../lib/documents/ingestion-retry-eligibility';
import {createIngestionRecovery,type IngestionRecoveryOptions,type IngestionRecoveryResult} from './ingestion-retry-client';
import {readRetryJournal,type IngestionRecoveryState} from './ingestion-retry-state';
export type {IngestionRecoveryOptions,IngestionRecoveryResult} from './ingestion-retry-client';
export type {IngestionRecoveryState} from './ingestion-retry-state';
import {
  beginCancellation, getCancellationState, parseIngestionTaskStatus, settleCancellation,
  type CancellationState, type IngestionTaskStatus,
} from './ingestion-task-state';

export interface IngestionTaskSnapshot extends IngestionTaskStatus {
  readonly record: PublicationRecord;
  readonly sequence: number;
  readonly recovery?:IngestionRetryEligibility;
}

export interface IngestionCancelResult {
  readonly outcome: 'cancelled' | 'not-cancelled' | 'unknown';
  readonly snapshot?: IngestionTaskSnapshot;
}

export interface IngestionTaskClient {
  read(record: PublicationRecord, signal?: AbortSignal): Promise<IngestionTaskSnapshot>;
  cancel(snapshot: IngestionTaskSnapshot, signal?: AbortSignal): Promise<IngestionCancelResult>;
  cancellation(record: PublicationRecord): CancellationState;
  recovery(record:PublicationRecord):IngestionRecoveryState;
  recover(snapshot:IngestionTaskSnapshot,signal?:AbortSignal):Promise<IngestionRecoveryResult>;
}

export class IngestionTaskReadSupersededError extends Error {
  constructor() { super('已有更新的入库任务核对，此次旧结果已忽略。'); this.name = 'IngestionTaskReadSupersededError'; }
}

const TASK_URL = '/rag-api/documents/publications';
const STATUS_TIMEOUT_MS = 10_000;
const CANCEL_TIMEOUT_MS = 30_000;
const MAX_STATUS_BYTES = 32 * 1024;

function boundedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
}

/** Some test transports and old responses ignore abort. Stop awaiting them as
 * well as forwarding the signal, so they cannot install a late result. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener('abort', aborted);
    signal.addEventListener('abort', aborted, { once: true });
    // Attach both handlers even if invocation synchronously aborted the signal;
    // otherwise a rejected transport promise could become unhandled.
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) aborted();
  });
}

function discardBody(response: Response): void {
  // Cancel bodies we do not trust/use without allowing a non-cooperative body
  // cancellation promise to hold the user action open.
  try { void response.body?.cancel().catch(() => undefined); } catch { /* Already closed or locked. */ }
}

async function statusBody(response: Response, signal: AbortSignal): Promise<unknown> {
  const declared = response.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_STATUS_BYTES)) {
    discardBody(response); throw new Error('入库任务状态响应超出限制。');
  }
  if (!response.body) throw new Error('入库任务状态响应为空。');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_STATUS_BYTES) throw new Error('入库任务状态响应超出限制。');
      text += decoder.decode(chunk.value, { stream: true });
    }
    signal.throwIfAborted();
    return JSON.parse(text + decoder.decode());
  } catch {
    try { void reader.cancel().catch(() => undefined); } catch { /* Preserve the bounded read failure. */ }
    signal.throwIfAborted();
    throw new Error('无法解析原入库任务状态，请稍后核对。');
  } finally { reader.releaseLock(); }
}

export function createIngestionTaskClient({ fetcher, storage,recovery:recoveryOptions }: {
  fetcher: typeof fetch;
  storage: PublicationStorage;
  recovery?:IngestionRecoveryOptions;
}): IngestionTaskClient {
  const identities = new Map<string, Readonly<PublicationRecord>>();
  const sequences = new Map<string, number>();
  const completedSequences = new Map<string, number>();
  const issued = new WeakMap<IngestionTaskSnapshot, { requestId: string; sequence: number; recoveryGeneration?:string }>();
  const cancelling = new Set<string>();
  const recovering=new Set<string>();
  const recoveryEngine=recoveryOptions?createIngestionRecovery(recoveryOptions,{storage,
    cancellationBlocked:record=>cancellation(record).blocked,
    request:async(url,init,signal)=>{
      const response=await abortable(fetcher(url,{...init,signal}),signal);
      try{return {response,body:await statusBody(response,signal)};}
      catch(error){discardBody(response);throw error;}
    },
  }):undefined;

  function identity(input: PublicationRecord): Readonly<PublicationRecord> {
    const record = parsePublicationRecords(JSON.stringify([input]))[0];
    if (!record) throw new Error('入库任务记录无效，请查询原请求。');
    const previous = identities.get(record.requestId);
    if (previous && (previous.documentId !== record.documentId || previous.name !== record.name || previous.createdAt !== record.createdAt)) {
      throw new Error('入库任务标识已绑定其他记录，请查询原请求。');
    }
    const frozen = Object.freeze(record);
    if (!previous) identities.set(record.requestId, frozen);
    return frozen;
  }

  const advance = (requestId: string) => {
    const sequence = (sequences.get(requestId) ?? 0) + 1;
    sequences.set(requestId, sequence);
    return sequence;
  };

  function cancellation(record: PublicationRecord): CancellationState {
    return getCancellationState(storage, identity(record));
  }
  function recovery(record:PublicationRecord):IngestionRecoveryState{
    const checked=identity(record);
    return recoveryEngine?.state(checked)??Object.freeze({...readRetryJournal(storage,checked).state,supported:false});
  }

  async function read(input: PublicationRecord, signal?: AbortSignal): Promise<IngestionTaskSnapshot> {
    const record = identity(input);
    signal?.throwIfAborted();
    // Capture before any HTTP await: a GET completing after another tab's
    // rejection must not authorize a new intent from that earlier user action.
    let recoveryGeneration:string|undefined;
    if(recoveryEngine){try{recoveryGeneration=recoveryEngine.generation(record);}catch{/* An unreadable journal grants no write proof. */}}
    const sequence = advance(record.requestId), statusSignal = boundedSignal(STATUS_TIMEOUT_MS, signal);
    const current = () => {
      statusSignal.throwIfAborted();
      if (sequences.get(record.requestId) !== sequence) throw new IngestionTaskReadSupersededError();
    };
    try {
      const query = new URLSearchParams({ requestId: record.requestId, documentId: record.documentId });
      const response = await abortable(fetcher(`${TASK_URL}?${query}`, { signal: statusSignal, cache: 'no-store' }), statusSignal);
      current();
      if (!response.ok) { discardBody(response); throw new Error('无法读取原入库任务状态。'); }
      const payload = await statusBody(response, statusSignal);
      current();
      const status = parseIngestionTaskStatus(payload, record);
      // Only this observed GET may settle an earlier cancel intent. A POST ACK
      // (including 200 with state failed) never grants that authority.
      settleCancellation(storage, record, status);
      current();
      let recoveryObservation:IngestionRetryEligibility|undefined;
      if(recoveryEngine&&status.ingestionState==='failed'){
        try{recoveryObservation=await recoveryEngine.observe(record,statusSignal,current);}catch{current();}
      }
      current();
      const snapshot = Object.freeze({ ...status, record, sequence,...(recoveryObservation?{recovery:recoveryObservation}:{}) });
      issued.set(snapshot, { requestId: record.requestId, sequence,...(recoveryGeneration===undefined?{}:{recoveryGeneration}) });
      completedSequences.set(record.requestId, sequence);
      return snapshot;
    } catch (error) {
      current();
      if (error instanceof IngestionTaskReadSupersededError) throw error;
      throw new Error('无法核对原入库任务状态，请稍后重试查询。');
    }
  }

  async function cancel(snapshot: IngestionTaskSnapshot, signal?: AbortSignal): Promise<IngestionCancelResult> {
    signal?.throwIfAborted();
    const proof = issued.get(snapshot);
    // An in-flight background read has observed nothing newer. Keep the last
    // completed snapshot usable; a cancel still fences that older read below.
    if (!proof || cancelling.has(proof.requestId) || completedSequences.get(proof.requestId) !== proof.sequence || !snapshot.canCancel) {
      throw new Error('请先读取当前入库任务状态，再申请取消。');
    }
    const record = identity(snapshot.record);
    if(recovering.has(record.requestId)||recoveryEngine&&recovery(record).blocked)throw new Error('恢复结果待核对，请先查询原请求。');
    if (cancellation(record).kind !== 'none') throw new Error('已有取消记录，请核对原任务状态。');
    cancelling.add(record.requestId);
    try {
      const cancelSignal = boundedSignal(CANCEL_TIMEOUT_MS, signal);
      cancelSignal.throwIfAborted();
      if (!beginCancellation(storage, record)) throw new Error('已有取消记录，请核对原任务状态。');
      issued.delete(snapshot);
      advance(record.requestId);
      // The durable intent precedes invocation. Even a transport exception or
      // abort can follow a committed cancellation, so there is no POST retry.
      try {
        cancelSignal.throwIfAborted();
        const response = await abortable(fetcher(`${TASK_URL}?action=cancel`, {
          method: 'POST', cache: 'no-store', signal: cancelSignal,
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: record.requestId }),
        }), cancelSignal);
        discardBody(response);
      } catch { /* Read the original identity once; never infer rollback from an ACK failure. */ }
      if (cancelSignal.aborted) return { outcome: 'unknown' };
      let observed: IngestionTaskSnapshot;
      try { observed = await read(record, cancelSignal); } catch { return { outcome: 'unknown' }; }
      let persisted: CancellationState;
      try { persisted = cancellation(record); } catch { return { outcome: 'unknown', snapshot: observed }; }
      return { outcome: persisted.kind === 'cancelled' || persisted.kind === 'not-cancelled' ? persisted.kind : 'unknown', snapshot: observed };
    } finally { cancelling.delete(record.requestId); }
  }

  async function recover(snapshot:IngestionTaskSnapshot,signal?:AbortSignal):Promise<IngestionRecoveryResult>{
    signal?.throwIfAborted();
    const proof=issued.get(snapshot);
    if(!recoveryEngine||!proof||proof.recoveryGeneration===undefined||completedSequences.get(proof.requestId)!==proof.sequence||recovering.has(proof.requestId)
      ||cancelling.has(proof.requestId)||snapshot.ingestionState!=='failed'||snapshot.stage!=='failed'
      ||snapshot.recovery?.eligibility.allowed!==true)throw new Error('请先读取当前恢复资格，再创建新任务。');
    const record=identity(snapshot.record);
    if(cancellation(record).blocked)throw new Error('取消结果待核对，请先查询原请求。');
    recovering.add(record.requestId);issued.delete(snapshot);advance(record.requestId);
    const operationSignal=boundedSignal(125_000,signal);
    try{return await recoveryEngine.recover(record,operationSignal,()=>operationSignal.throwIfAborted(),proof.recoveryGeneration);}
    finally{recovering.delete(record.requestId);}
  }

  // Construction deliberately performs no storage access; server rendering
  // and scope issuance can supply a lazy browser-storage adapter.
  return Object.freeze({ read, cancel, cancellation,recovery,recover });
}
