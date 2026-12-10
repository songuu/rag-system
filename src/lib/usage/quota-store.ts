import { randomUUID } from 'node:crypto';
import type { PostgresQueryClient, PostgresQueryResult, withPostgresTransaction } from '../postgres/client';
import type { UsageOperationKind } from './usage-ledger';

type PostgresTransactionPool = Parameters<typeof withPostgresTransaction>[0];
export type PostgresQuotaClient = PostgresQueryClient | (PostgresQueryClient & PostgresTransactionPool);

async function runQuery<T>(
  client: PostgresQueryClient,
  text: string,
  values: unknown[],
): Promise<PostgresQueryResult<T>> {
  return client.query<T>(text, values);
}

async function runQuotaTransaction<T>(
  client: PostgresQuotaClient,
  operation: string,
  work: (tx: PostgresQueryClient) => Promise<T>,
): Promise<T> {
  try {
    if (typeof client.withTransaction === 'function') {
      return await client.withTransaction(operation, work);
    }
    if ('connect' in client && typeof client.connect === 'function') {
      const connection = await client.connect();
      try {
        await connection.query('begin');
        const txClient: PostgresQueryClient = {
          async query<R>(sql: string, params: unknown[] = []): Promise<PostgresQueryResult<R>> {
            const res = await connection.query(sql, params);
            return { rows: res.rows as R[], rowCount: res.rowCount };
          },
        };
        const result = await work(txClient);
        await connection.query('commit');
        return result;
      } catch (err) {
        await connection.query('rollback').catch(() => {});
        throw err;
      } finally {
        connection.release();
      }
    }
    throw new QuotaStoreError('QUOTA_POLICY_NOT_FOUND', 503, 'PostgreSQL transaction client is unavailable.', { retryAfterSeconds: 5 });
  } catch (error) {
    const cause = error instanceof Error && 'cause' in error ? (error as { cause?: unknown }).cause : undefined;
    if (cause instanceof QuotaExceededError || cause instanceof QuotaStoreError) {
      throw cause;
    }
    throw error;
  }
}

export type QuotaDimension = 'rpm' | 'tpm' | 'concurrency' | 'storage' | 'cost';
export type ReservationStatus = 'reserved' | 'settled' | 'cancelled' | 'unknown' | 'expired_still_running';

export interface WorkspaceQuotaPolicy {
  readonly tenantId: string;
  readonly queryRpm: number;
  readonly queryTpm: number;
  readonly maxConcurrentJobs: number;
  readonly maxStorageBytes: number;
  readonly monthlyCostMicroUsd: number;
}

export interface BudgetReservationRecord {
  readonly reservationId: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly actorId: string;
  readonly operationKind: UsageOperationKind;
  readonly idempotencyKey: string;
  readonly instanceId: string;
  readonly status: ReservationStatus;
  readonly reservedTokens: number;
  readonly reservedCostMicroUsd: number;
  readonly reservedStorageBytes: number;
  readonly leaseExpiresAt: string;
  readonly computeFinished: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AcquireQuotaInput {
  readonly tenantId: string;
  readonly corpusId: string;
  readonly actorId: string;
  readonly operationKind: UsageOperationKind;
  readonly idempotencyKey: string;
  readonly instanceId: string;
  readonly estimatedTokens: number;
  readonly estimatedCostMicroUsd: number;
  readonly estimatedStorageBytes?: number;
  readonly leaseMs?: number;
}

/** HTTP 429 workspace quota error — distinct from HTTP 503 ProviderAdmissionError. */
export class QuotaExceededError extends Error {
  readonly status = 429;
  readonly code = 'WORKSPACE_QUOTA_EXCEEDED' as const;
  readonly dimension: QuotaDimension;
  readonly retryAfterSeconds: number;
  constructor(dimension: QuotaDimension, retryAfterSeconds: number, message: string) {
    super(message);
    this.name = 'QuotaExceededError';
    this.dimension = dimension;
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

export class QuotaStoreError extends Error {
  readonly status: number;
  readonly code: 'QUOTA_POLICY_NOT_FOUND' | 'QUOTA_RESERVATION_CONFLICT' | 'QUOTA_STORE_UNAVAILABLE';
  readonly retryAfterSeconds?: number;
  constructor(code: QuotaStoreError['code'], status: number, message: string, options?: { retryAfterSeconds?: number; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = 'QuotaStoreError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

export interface QuotaStorePort {
  getPolicy(tenantId: string): Promise<WorkspaceQuotaPolicy | null>;
  acquireReservation(input: AcquireQuotaInput): Promise<BudgetReservationRecord>;
  markLeaseExpiredStillRunning(reservationId: string): Promise<BudgetReservationRecord | null>;
  settleReservation(input: {
    readonly reservationId: string;
    readonly status: 'settled' | 'cancelled' | 'unknown';
    readonly actualCostMicroUsd?: number | null;
    readonly actualStorageBytesDelta?: number;
  }): Promise<BudgetReservationRecord>;
  getActiveConcurrencyCount(tenantId: string): Promise<number>;
}

const DEFAULT_LEASE_MS = 60_000;

/**
 * Shared in-memory quota authority that multiple simulated instances can contend on concurrently.
 * Enforces RPM, TPM, active concurrency (including lease-expired still-running compute!), storage, and monthly cost.
 */
export class InMemoryQuotaStore implements QuotaStorePort {
  private readonly policies = new Map<string, WorkspaceQuotaPolicy>();
  private readonly reservations = new Map<string, BudgetReservationRecord>();
  private readonly byIdempotency = new Map<string, string>();
  private readonly settledCostByTenant = new Map<string, number>();
  private readonly committedStorageByTenant = new Map<string, number>();
  private readonly clock: () => Date;

  constructor(initialPolicies: readonly WorkspaceQuotaPolicy[] = [], clock: () => Date = () => new Date()) {
    this.clock = clock;
    for (const p of initialPolicies) this.policies.set(p.tenantId, Object.freeze({ ...p }));
  }

  setPolicy(policy: WorkspaceQuotaPolicy): void {
    this.policies.set(policy.tenantId, Object.freeze({ ...policy }));
  }

  async getPolicy(tenantId: string): Promise<WorkspaceQuotaPolicy | null> {
    return this.policies.get(tenantId) ?? null;
  }

  async getActiveConcurrencyCount(tenantId: string): Promise<number> {
    let count = 0;
    for (const r of this.reservations.values()) {
      // CRITICAL T13 RULE: lease expiry does NOT release still-running compute!
      if (r.tenantId === tenantId && !r.computeFinished) count += 1;
    }
    return count;
  }

  async acquireReservation(input: AcquireQuotaInput): Promise<BudgetReservationRecord> {
    const policy = this.policies.get(input.tenantId);
    if (!policy) {
      throw new QuotaStoreError('QUOTA_POLICY_NOT_FOUND', 503, 'Workspace quota policy is not configured.', { retryAfterSeconds: 5 });
    }
    const idemKey = `${input.tenantId}:${input.idempotencyKey}`;
    const existingId = this.byIdempotency.get(idemKey);
    if (existingId) {
      const existing = this.reservations.get(existingId)!;
      if (
        existing.corpusId !== input.corpusId
        || existing.operationKind !== input.operationKind
        || existing.reservedTokens !== input.estimatedTokens
        || existing.reservedCostMicroUsd !== input.estimatedCostMicroUsd
      ) {
        throw new QuotaStoreError('QUOTA_RESERVATION_CONFLICT', 409, 'Idempotency key reused with different budget parameters.');
      }
      return existing;
    }

    const now = this.clock();
    const nowMs = now.getTime();
    const windowStartMs = nowMs - 60_000;
    const estStorage = input.estimatedStorageBytes ?? 0;

    let activeCount = 0;
    let windowRequests = 0;
    let windowTokens = 0;
    let inFlightCost = 0;
    let inFlightStorage = 0;

    for (const r of this.reservations.values()) {
      if (r.tenantId !== input.tenantId) continue;
      if (!r.computeFinished) {
        activeCount += 1;
        inFlightCost += r.reservedCostMicroUsd;
        inFlightStorage += r.reservedStorageBytes;
      }
      if (Date.parse(r.createdAt) >= windowStartMs) {
        windowRequests += 1;
        windowTokens += r.reservedTokens;
      }
    }

    if (activeCount + 1 > policy.maxConcurrentJobs) {
      throw new QuotaExceededError('concurrency', 5, 'Workspace concurrency quota exceeded.');
    }
    if (windowRequests + 1 > policy.queryRpm) {
      throw new QuotaExceededError('rpm', 15, 'Workspace RPM quota exceeded.');
    }
    if (windowTokens + input.estimatedTokens > policy.queryTpm) {
      throw new QuotaExceededError('tpm', 20, 'Workspace TPM quota exceeded.');
    }
    const usedStorage = (this.committedStorageByTenant.get(input.tenantId) ?? 0) + inFlightStorage;
    if (estStorage > 0 && usedStorage + estStorage > policy.maxStorageBytes) {
      throw new QuotaExceededError('storage', 60, 'Workspace storage quota exceeded.');
    }
    const usedCost = (this.settledCostByTenant.get(input.tenantId) ?? 0) + inFlightCost;
    if (usedCost + input.estimatedCostMicroUsd > policy.monthlyCostMicroUsd) {
      throw new QuotaExceededError('cost', 60, 'Workspace monthly cost ceiling exceeded.');
    }

    const leaseMs = Math.max(1000, input.leaseMs ?? DEFAULT_LEASE_MS);
    const reservation: BudgetReservationRecord = Object.freeze({
      reservationId: randomUUID(),
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      actorId: input.actorId,
      operationKind: input.operationKind,
      idempotencyKey: input.idempotencyKey,
      instanceId: input.instanceId,
      status: 'reserved',
      reservedTokens: input.estimatedTokens,
      reservedCostMicroUsd: input.estimatedCostMicroUsd,
      reservedStorageBytes: estStorage,
      leaseExpiresAt: new Date(nowMs + leaseMs).toISOString(),
      computeFinished: false,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    this.reservations.set(reservation.reservationId, reservation);
    this.byIdempotency.set(idemKey, reservation.reservationId);
    return reservation;
  }

  async markLeaseExpiredStillRunning(reservationId: string): Promise<BudgetReservationRecord | null> {
    const existing = this.reservations.get(reservationId);
    if (!existing || existing.computeFinished) return existing ?? null;
    // Keep computeFinished = false so concurrency and reserved budget are NOT prematurely released!
    const updated: BudgetReservationRecord = Object.freeze({
      ...existing,
      status: 'expired_still_running',
      updatedAt: this.clock().toISOString(),
    });
    this.reservations.set(reservationId, updated);
    return updated;
  }

  async settleReservation(input: {
    readonly reservationId: string;
    readonly status: 'settled' | 'cancelled' | 'unknown';
    readonly actualCostMicroUsd?: number | null;
    readonly actualStorageBytesDelta?: number;
  }): Promise<BudgetReservationRecord> {
    const existing = this.reservations.get(input.reservationId);
    if (!existing) {
      throw new QuotaStoreError('QUOTA_RESERVATION_CONFLICT', 404, 'Budget reservation not found.');
    }
    if (existing.computeFinished) {
      if (existing.status === input.status) return existing;
      throw new QuotaStoreError('QUOTA_RESERVATION_CONFLICT', 409, 'Budget reservation already settled with different status.');
    }
    const costCharge = input.actualCostMicroUsd !== undefined && input.actualCostMicroUsd !== null
      ? input.actualCostMicroUsd
      : input.status === 'unknown'
        ? existing.reservedCostMicroUsd
        : 0;
    this.settledCostByTenant.set(
      existing.tenantId,
      (this.settledCostByTenant.get(existing.tenantId) ?? 0) + costCharge,
    );
    if (input.actualStorageBytesDelta) {
      this.committedStorageByTenant.set(
        existing.tenantId,
        Math.max(0, (this.committedStorageByTenant.get(existing.tenantId) ?? 0) + input.actualStorageBytesDelta),
      );
    }
    const updated: BudgetReservationRecord = Object.freeze({
      ...existing,
      status: input.status,
      computeFinished: true,
      updatedAt: this.clock().toISOString(),
    });
    this.reservations.set(input.reservationId, updated);
    return updated;
  }
}

interface QuotaRow {
  tenant_id: string;
  query_rpm: number;
  query_tpm: number;
  max_concurrent_jobs: number;
  max_storage_bytes: string | number;
  monthly_cost_micro_usd: string | number;
}

interface ReservationRow {
  reservation_id: string;
  tenant_id: string;
  corpus_id: string;
  actor_id: string;
  operation_kind: UsageOperationKind;
  idempotency_key: string;
  instance_id: string;
  status: ReservationStatus;
  reserved_tokens: string | number;
  reserved_cost_micro_usd: string | number;
  reserved_storage_bytes: string | number;
  lease_expires_at: Date | string;
  compute_finished: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapReservationRow(row: ReservationRow): BudgetReservationRecord {
  const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : String(v));
  return Object.freeze({
    reservationId: row.reservation_id,
    tenantId: row.tenant_id,
    corpusId: row.corpus_id,
    actorId: row.actor_id,
    operationKind: row.operation_kind,
    idempotencyKey: row.idempotency_key,
    instanceId: row.instance_id,
    status: row.status,
    reservedTokens: Number(row.reserved_tokens),
    reservedCostMicroUsd: Number(row.reserved_cost_micro_usd),
    reservedStorageBytes: Number(row.reserved_storage_bytes),
    leaseExpiresAt: iso(row.lease_expires_at),
    computeFinished: Boolean(row.compute_finished),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });
}

export class PostgresQuotaStore implements QuotaStorePort {
  private readonly client: PostgresQuotaClient;
  constructor(client: PostgresQuotaClient) {
    this.client = client;
  }

  async getPolicy(tenantId: string): Promise<WorkspaceQuotaPolicy | null> {
    const res = await runQuery<QuotaRow>(
      this.client,
      'select * from public.workspace_usage_quotas where tenant_id = $1',
      [tenantId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return Object.freeze({
      tenantId: row.tenant_id,
      queryRpm: Number(row.query_rpm),
      queryTpm: Number(row.query_tpm),
      maxConcurrentJobs: Number(row.max_concurrent_jobs),
      maxStorageBytes: Number(row.max_storage_bytes),
      monthlyCostMicroUsd: Number(row.monthly_cost_micro_usd),
    });
  }

  async getActiveConcurrencyCount(tenantId: string): Promise<number> {
    const res = await runQuery<{ count: string }>(
      this.client,
      'select count(*)::text as count from public.workspace_budget_reservations where tenant_id = $1 and compute_finished = false',
      [tenantId],
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  async acquireReservation(input: AcquireQuotaInput): Promise<BudgetReservationRecord> {
    return runQuotaTransaction(this.client, 'acquire workspace budget reservation', async tx => {
      await runQuery(tx, 'select pg_advisory_xact_lock(hashtext($1))', ['quota:' + input.tenantId]);
      const policyRes = await runQuery<QuotaRow>(
        tx,
        'select * from public.workspace_usage_quotas where tenant_id = $1',
        [input.tenantId],
      );
      const policy = policyRes.rows[0];
      if (!policy) {
        throw new QuotaStoreError('QUOTA_POLICY_NOT_FOUND', 503, 'Workspace quota policy is not configured.', { retryAfterSeconds: 5 });
      }
      const existingRes = await runQuery<ReservationRow>(
        tx,
        'select * from public.workspace_budget_reservations where tenant_id = $1 and idempotency_key = $2',
        [input.tenantId, input.idempotencyKey],
      );
      if (existingRes.rows[0]) return mapReservationRow(existingRes.rows[0]);

      const agg = await runQuery<{
        active_count: string;
        window_requests: string;
        window_tokens: string;
        inflight_cost: string;
        inflight_storage: string;
      }>(
        tx,
        `select
           count(*) filter (where compute_finished = false)::text as active_count,
           count(*) filter (where created_at >= clock_timestamp() - interval '1 minute')::text as window_requests,
           coalesce(sum(reserved_tokens) filter (where created_at >= clock_timestamp() - interval '1 minute'), 0)::text as window_tokens,
           coalesce(sum(reserved_cost_micro_usd) filter (where compute_finished = false), 0)::text as inflight_cost,
           coalesce(sum(reserved_storage_bytes) filter (where compute_finished = false), 0)::text as inflight_storage
         from public.workspace_budget_reservations
         where tenant_id = $1`,
        [input.tenantId],
      );
      const ledgerAgg = await runQuery<{ month_cost: string; net_storage: string }>(
        tx,
        `select
           coalesce(sum(coalesce(actual_cost_micro_usd, estimated_cost_micro_usd, 0)) filter (where recorded_at >= date_trunc('month', clock_timestamp())), 0)::text as month_cost,
           coalesce(sum(storage_bytes_delta), 0)::text as net_storage
         from public.workspace_usage_ledger
         where tenant_id = $1`,
        [input.tenantId],
      );
      const a = agg.rows[0];
      const l = ledgerAgg.rows[0];
      const estStorage = input.estimatedStorageBytes ?? 0;

      if (Number(a.active_count) + 1 > Number(policy.max_concurrent_jobs)) {
        throw new QuotaExceededError('concurrency', 5, 'Workspace concurrency quota exceeded.');
      }
      if (Number(a.window_requests) + 1 > Number(policy.query_rpm)) {
        throw new QuotaExceededError('rpm', 15, 'Workspace RPM quota exceeded.');
      }
      if (Number(a.window_tokens) + input.estimatedTokens > Number(policy.query_tpm)) {
        throw new QuotaExceededError('tpm', 20, 'Workspace TPM quota exceeded.');
      }
      if (estStorage > 0 && Number(l.net_storage) + Number(a.inflight_storage) + estStorage > Number(policy.max_storage_bytes)) {
        throw new QuotaExceededError('storage', 60, 'Workspace storage quota exceeded.');
      }
      if (Number(l.month_cost) + Number(a.inflight_cost) + input.estimatedCostMicroUsd > Number(policy.monthly_cost_micro_usd)) {
        throw new QuotaExceededError('cost', 60, 'Workspace monthly cost ceiling exceeded.');
      }

      const reservationId = randomUUID();
      const leaseMs = Math.max(1000, input.leaseMs ?? DEFAULT_LEASE_MS);
      const inserted = await runQuery<ReservationRow>(
        tx,
        `insert into public.workspace_budget_reservations (
           reservation_id, tenant_id, corpus_id, actor_id, operation_kind, idempotency_key,
           instance_id, status, reserved_tokens, reserved_cost_micro_usd, reserved_storage_bytes,
           lease_expires_at, compute_finished
         )
         values ($1::uuid,$2,$3,$4,$5,$6,$7,'reserved',$8,$9,$10,clock_timestamp() + ($11 * interval '1 millisecond'),false)
         returning *`,
        [
          reservationId, input.tenantId, input.corpusId, input.actorId, input.operationKind,
          input.idempotencyKey, input.instanceId, input.estimatedTokens, input.estimatedCostMicroUsd,
          estStorage, leaseMs,
        ],
      );
      return mapReservationRow(inserted.rows[0]);
    });
  }

  async markLeaseExpiredStillRunning(reservationId: string): Promise<BudgetReservationRecord | null> {
    const res = await runQuery<ReservationRow>(
      this.client,
      `update public.workspace_budget_reservations
       set status = 'expired_still_running', updated_at = clock_timestamp()
       where reservation_id = $1::uuid and compute_finished = false
       returning *`,
      [reservationId],
    );
    return res.rows[0] ? mapReservationRow(res.rows[0]) : null;
  }

  async settleReservation(input: {
    readonly reservationId: string;
    readonly status: 'settled' | 'cancelled' | 'unknown';
  }): Promise<BudgetReservationRecord> {
    const res = await runQuery<ReservationRow>(
      this.client,
      `update public.workspace_budget_reservations
       set status = $2, compute_finished = true, updated_at = clock_timestamp()
       where reservation_id = $1::uuid and compute_finished = false
       returning *`,
      [input.reservationId, input.status],
    );
    if (res.rows[0]) return mapReservationRow(res.rows[0]);
    const existing = await runQuery<ReservationRow>(
      this.client,
      'select * from public.workspace_budget_reservations where reservation_id = $1::uuid',
      [input.reservationId],
    );
    if (!existing.rows[0]) throw new QuotaStoreError('QUOTA_RESERVATION_CONFLICT', 404, 'Budget reservation not found.');
    if (existing.rows[0].status !== input.status) {
      throw new QuotaStoreError('QUOTA_RESERVATION_CONFLICT', 409, 'Budget reservation already settled with different status.');
    }
    return mapReservationRow(existing.rows[0]);
  }
}
