import { ProviderAdmissionError } from '../models/provider-admission';
import {
  QuotaExceededError,
  type AcquireQuotaInput,
  type BudgetReservationRecord,
  type QuotaStorePort,
} from './quota-store';
import type {
  UsageLedgerEntry,
  UsageLedgerPort,
  UsageMeasurementKind,
} from './usage-ledger';

export interface MeasuredWorkUsage {
  readonly measurementKind: UsageMeasurementKind;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly actualCostMicroUsd: number | null;
  readonly estimatedCostMicroUsd?: number | null;
  readonly storageBytesDelta?: number;
  readonly provider?: string | null;
  readonly model?: string | null;
}

export interface BudgetedExecutionResult<T> {
  readonly value: T;
  readonly reservation: BudgetReservationRecord;
  readonly ledgerEntry: UsageLedgerEntry;
}

/**
 * Classifies capacity errors cleanly per commercial error contract:
 * - Workspace quota exceeded => HTTP 429 + Retry-After
 * - Provider admission saturation / dependency unavailable => HTTP 503 + Retry-After
 */
export function classifyCapacityHttpError(error: unknown): {
  readonly status: 429 | 503;
  readonly code: string;
  readonly retryAfterSeconds: number;
  readonly message: string;
} | null {
  if (error instanceof QuotaExceededError) {
    return Object.freeze({
      status: 429,
      code: error.code,
      retryAfterSeconds: error.retryAfterSeconds,
      message: error.message,
    });
  }
  if (error instanceof ProviderAdmissionError) {
    return Object.freeze({
      status: 503,
      code: error.code,
      retryAfterSeconds: error.retryAfterSeconds,
      message: error.message,
    });
  }
  return null;
}

/**
 * Executes work under an authoritative cross-instance workspace budget reservation:
 * - Reserves quota atomically before calling `work`.
 * - If lease expires while compute is still running, marks `expired_still_running` without freeing compute quota.
 * - On completion, failure, cancellation, or disconnect, records an immutable idempotent usage ledger row
 *   and settles the reservation ONLY after `work` has actually exited.
 */
export async function withWorkspaceBudgetReservation<T>(
  input: AcquireQuotaInput & {
    readonly quotaStore: QuotaStorePort;
    readonly ledger: UsageLedgerPort;
    readonly signal?: AbortSignal;
  },
  work: (reservation: BudgetReservationRecord, signal?: AbortSignal) => Promise<{
    readonly value: T;
    readonly usage?: MeasuredWorkUsage;
  }>,
): Promise<BudgetedExecutionResult<T>> {
  input.signal?.throwIfAborted();
  const reservation = await input.quotaStore.acquireReservation(input);
  const leaseMs = Math.max(1000, input.leaseMs ?? 60_000);
  let finished = false;

  const leaseTimer = setTimeout(() => {
    if (!finished) {
      void input.quotaStore.markLeaseExpiredStillRunning(reservation.reservationId).catch(() => {});
    }
  }, leaseMs);
  leaseTimer.unref?.();

  try {
    const result = await work(reservation, input.signal);
    finished = true;
    clearTimeout(leaseTimer);

    const usage = result.usage;
    const measurementKind: UsageMeasurementKind = usage?.measurementKind ?? 'unknown';
    const actualCostMicroUsd = measurementKind === 'unknown' ? null : (usage?.actualCostMicroUsd ?? null);
    const estimatedCostMicroUsd = usage?.estimatedCostMicroUsd ?? input.estimatedCostMicroUsd;
    const storageBytesDelta = usage?.storageBytesDelta ?? input.estimatedStorageBytes ?? 0;

    const ledgerEntry = await input.ledger.recordIdempotent({
      reservationId: reservation.reservationId,
      tenantId: reservation.tenantId,
      corpusId: reservation.corpusId,
      actorId: reservation.actorId,
      operationKind: reservation.operationKind,
      measurementKind,
      outcome: 'completed',
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      storageBytesDelta,
      actualCostMicroUsd,
      estimatedCostMicroUsd,
      provider: usage?.provider ?? null,
      model: usage?.model ?? null,
    });

    const settled = await input.quotaStore.settleReservation({
      reservationId: reservation.reservationId,
      status: measurementKind === 'unknown' ? 'unknown' : 'settled',
      actualCostMicroUsd,
      actualStorageBytesDelta: storageBytesDelta,
    });

    return Object.freeze({
      value: result.value,
      reservation: settled,
      ledgerEntry,
    });
  } catch (error) {
    finished = true;
    clearTimeout(leaseTimer);

    const isCancelled = Boolean(
      input.signal?.aborted
      || (error instanceof Error && error.name === 'AbortError'),
    );
    const outcome = isCancelled ? 'cancelled' : 'failed';
    const settlementStatus = isCancelled ? 'cancelled' : 'unknown';

    // Failed/cancelled/disconnected provider calls still record an idempotent ledger entry with unknown actual cost.
    await input.ledger.recordIdempotent({
      reservationId: reservation.reservationId,
      tenantId: reservation.tenantId,
      corpusId: reservation.corpusId,
      actorId: reservation.actorId,
      operationKind: reservation.operationKind,
      measurementKind: 'unknown',
      outcome,
      inputTokens: null,
      outputTokens: null,
      storageBytesDelta: 0,
      actualCostMicroUsd: null,
      estimatedCostMicroUsd: input.estimatedCostMicroUsd,
      provider: null,
      model: null,
    }).catch(() => {});

    await input.quotaStore.settleReservation({
      reservationId: reservation.reservationId,
      status: settlementStatus,
      actualCostMicroUsd: null,
      actualStorageBytesDelta: 0,
    }).catch(() => {});

    throw error;
  }
}
