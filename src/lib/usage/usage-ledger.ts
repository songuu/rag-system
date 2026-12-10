import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../rag/eval/canonical-json';
import type { PostgresQueryClient } from '../postgres/client';

export type UsageOperationKind = 'ask' | 'embedding' | 'rerank' | 'ingestion' | 'enrichment' | 'graph' | 'eval';
export type UsageMeasurementKind = 'measured' | 'estimated' | 'unknown';
export type UsageOutcome = 'completed' | 'failed' | 'cancelled' | 'unknown';

export interface UsageLedgerRecordInput {
  readonly ledgerId?: string;
  readonly reservationId: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly actorId: string;
  readonly operationKind: UsageOperationKind;
  readonly measurementKind: UsageMeasurementKind;
  readonly outcome: UsageOutcome;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly storageBytesDelta?: number;
  readonly actualCostMicroUsd: number | null;
  readonly estimatedCostMicroUsd: number | null;
  readonly provider?: string | null;
  readonly model?: string | null;
}

export interface UsageLedgerEntry extends Required<Omit<UsageLedgerRecordInput, 'ledgerId' | 'storageBytesDelta' | 'provider' | 'model'>> {
  readonly ledgerId: string;
  readonly storageBytesDelta: number;
  readonly provider: string | null;
  readonly model: string | null;
  readonly settlementDigest: string;
  readonly recordedAt: string;
}

export interface UsageLedgerSummary {
  readonly tenantId: string;
  readonly totalEntries: number;
  readonly measuredCostMicroUsd: number;
  readonly estimatedCostMicroUsd: number;
  readonly unknownMeasurementCount: number;
  readonly failedOrCancelledCount: number;
  readonly measuredInputTokens: number;
  readonly measuredOutputTokens: number;
  readonly storageBytesNet: number;
}

export class UsageLedgerError extends Error {
  readonly code: 'USAGE_LEDGER_INVALID' | 'USAGE_LEDGER_CONFLICT' | 'USAGE_LEDGER_UNAVAILABLE';
  readonly status: number;
  constructor(code: UsageLedgerError['code'], status: number, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UsageLedgerError';
    this.code = code;
    this.status = status;
  }
}

export interface UsageLedgerPort {
  recordIdempotent(input: UsageLedgerRecordInput): Promise<UsageLedgerEntry>;
  getByReservationId(reservationId: string): Promise<UsageLedgerEntry | null>;
  summarizeTenant(tenantId: string, sinceIso?: string): Promise<UsageLedgerSummary>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function computeSettlementDigest(input: UsageLedgerRecordInput): string {
  const canonical = canonicalJson({
    reservationId: input.reservationId,
    tenantId: input.tenantId,
    corpusId: input.corpusId,
    actorId: input.actorId,
    operationKind: input.operationKind,
    measurementKind: input.measurementKind,
    outcome: input.outcome,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    storageBytesDelta: input.storageBytesDelta ?? 0,
    actualCostMicroUsd: input.actualCostMicroUsd,
    estimatedCostMicroUsd: input.estimatedCostMicroUsd,
    provider: input.provider ?? null,
    model: input.model ?? null,
  });
  return 'sha256:' + createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function validateUsageLedgerInput(input: UsageLedgerRecordInput): { entry: Omit<UsageLedgerEntry, 'recordedAt'> } {
  if (!UUID_RE.test(input.reservationId)) {
    throw new UsageLedgerError('USAGE_LEDGER_INVALID', 400, 'Invalid reservationId.');
  }
  const ledgerId = input.ledgerId ?? randomUUID();
  if (!UUID_RE.test(ledgerId)) {
    throw new UsageLedgerError('USAGE_LEDGER_INVALID', 400, 'Invalid ledgerId.');
  }
  if (!input.tenantId || !input.corpusId || !input.actorId) {
    throw new UsageLedgerError('USAGE_LEDGER_INVALID', 400, 'Scope and actor are required for usage ledger.');
  }
  if (input.measurementKind === 'unknown' && input.actualCostMicroUsd !== null) {
    throw new UsageLedgerError('USAGE_LEDGER_INVALID', 400, 'Unknown measurement must keep actualCostMicroUsd as null.');
  }
  if (input.actualCostMicroUsd !== null && (!Number.isSafeInteger(input.actualCostMicroUsd) || input.actualCostMicroUsd < 0)) {
    throw new UsageLedgerError('USAGE_LEDGER_INVALID', 400, 'actualCostMicroUsd must be a non-negative integer or null.');
  }
  if (input.estimatedCostMicroUsd !== null && (!Number.isSafeInteger(input.estimatedCostMicroUsd) || input.estimatedCostMicroUsd < 0)) {
    throw new UsageLedgerError('USAGE_LEDGER_INVALID', 400, 'estimatedCostMicroUsd must be a non-negative integer or null.');
  }
  const storageBytesDelta = input.storageBytesDelta ?? 0;
  if (!Number.isSafeInteger(storageBytesDelta)) {
    throw new UsageLedgerError('USAGE_LEDGER_INVALID', 400, 'storageBytesDelta must be a safe integer.');
  }
  return {
    entry: {
      ledgerId,
      reservationId: input.reservationId,
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      actorId: input.actorId,
      operationKind: input.operationKind,
      measurementKind: input.measurementKind,
      outcome: input.outcome,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      storageBytesDelta,
      actualCostMicroUsd: input.actualCostMicroUsd,
      estimatedCostMicroUsd: input.estimatedCostMicroUsd,
      provider: input.provider ?? null,
      model: input.model ?? null,
      settlementDigest: computeSettlementDigest(input),
    },
  };
}

export function summarizeLedgerEntries(tenantId: string, entries: readonly UsageLedgerEntry[]): UsageLedgerSummary {
  let measuredCostMicroUsd = 0;
  let estimatedCostMicroUsd = 0;
  let unknownMeasurementCount = 0;
  let failedOrCancelledCount = 0;
  let measuredInputTokens = 0;
  let measuredOutputTokens = 0;
  let storageBytesNet = 0;

  for (const e of entries) {
    if (e.tenantId !== tenantId) continue;
    storageBytesNet += e.storageBytesDelta;
    if (e.outcome === 'failed' || e.outcome === 'cancelled' || e.outcome === 'unknown') {
      failedOrCancelledCount += 1;
    }
    if (e.measurementKind === 'measured') {
      measuredCostMicroUsd += e.actualCostMicroUsd ?? 0;
      measuredInputTokens += e.inputTokens ?? 0;
      measuredOutputTokens += e.outputTokens ?? 0;
    } else if (e.measurementKind === 'estimated') {
      estimatedCostMicroUsd += e.estimatedCostMicroUsd ?? e.actualCostMicroUsd ?? 0;
    } else {
      unknownMeasurementCount += 1;
    }
  }

  return Object.freeze({
    tenantId,
    totalEntries: entries.filter(e => e.tenantId === tenantId).length,
    measuredCostMicroUsd,
    estimatedCostMicroUsd,
    unknownMeasurementCount,
    failedOrCancelledCount,
    measuredInputTokens,
    measuredOutputTokens,
    storageBytesNet,
  });
}

export class InMemoryUsageLedger implements UsageLedgerPort {
  private readonly byReservation = new Map<string, UsageLedgerEntry>();
  private readonly clock: () => Date;
  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  async recordIdempotent(input: UsageLedgerRecordInput): Promise<UsageLedgerEntry> {
    const { entry } = validateUsageLedgerInput(input);
    const existing = this.byReservation.get(entry.reservationId);
    if (existing) {
      if (existing.settlementDigest !== entry.settlementDigest) {
        throw new UsageLedgerError('USAGE_LEDGER_CONFLICT', 409, 'Conflicting ledger settlement replay for reservation.');
      }
      return existing;
    }
    const stored: UsageLedgerEntry = Object.freeze({
      ...entry,
      recordedAt: this.clock().toISOString(),
    });
    this.byReservation.set(stored.reservationId, stored);
    return stored;
  }

  async getByReservationId(reservationId: string): Promise<UsageLedgerEntry | null> {
    return this.byReservation.get(reservationId) ?? null;
  }

  async summarizeTenant(tenantId: string, sinceIso?: string): Promise<UsageLedgerSummary> {
    const sinceMs = sinceIso ? Date.parse(sinceIso) : -Infinity;
    const matched = [...this.byReservation.values()].filter(e => e.tenantId === tenantId && Date.parse(e.recordedAt) >= sinceMs);
    return summarizeLedgerEntries(tenantId, matched);
  }
}

interface LedgerRow {
  ledger_id: string;
  reservation_id: string;
  tenant_id: string;
  corpus_id: string;
  actor_id: string;
  operation_kind: UsageOperationKind;
  measurement_kind: UsageMeasurementKind;
  outcome: UsageOutcome;
  input_tokens: string | number | null;
  output_tokens: string | number | null;
  storage_bytes_delta: string | number;
  actual_cost_micro_usd: string | number | null;
  estimated_cost_micro_usd: string | number | null;
  provider: string | null;
  model: string | null;
  settlement_digest: string;
  recorded_at: Date | string;
}

function mapLedgerRow(row: LedgerRow): UsageLedgerEntry {
  return Object.freeze({
    ledgerId: row.ledger_id,
    reservationId: row.reservation_id,
    tenantId: row.tenant_id,
    corpusId: row.corpus_id,
    actorId: row.actor_id,
    operationKind: row.operation_kind,
    measurementKind: row.measurement_kind,
    outcome: row.outcome,
    inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
    storageBytesDelta: Number(row.storage_bytes_delta),
    actualCostMicroUsd: row.actual_cost_micro_usd === null ? null : Number(row.actual_cost_micro_usd),
    estimatedCostMicroUsd: row.estimated_cost_micro_usd === null ? null : Number(row.estimated_cost_micro_usd),
    provider: row.provider,
    model: row.model,
    settlementDigest: row.settlement_digest,
    recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at),
  });
}

export class PostgresUsageLedger implements UsageLedgerPort {
  private readonly client: PostgresQueryClient;
  constructor(client: PostgresQueryClient) {
    this.client = client;
  }

  async recordIdempotent(input: UsageLedgerRecordInput): Promise<UsageLedgerEntry> {
    const { entry } = validateUsageLedgerInput(input);
    const inserted = await this.client.query<LedgerRow>(
      `insert into public.workspace_usage_ledger (
         ledger_id, reservation_id, tenant_id, corpus_id, actor_id, operation_kind,
         measurement_kind, outcome, input_tokens, output_tokens, storage_bytes_delta,
         actual_cost_micro_usd, estimated_cost_micro_usd, provider, model, settlement_digest
       )
       values ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       on conflict (reservation_id) do nothing
       returning *`,
      [
        entry.ledgerId, entry.reservationId, entry.tenantId, entry.corpusId, entry.actorId, entry.operationKind,
        entry.measurementKind, entry.outcome, entry.inputTokens, entry.outputTokens, entry.storageBytesDelta,
        entry.actualCostMicroUsd, entry.estimatedCostMicroUsd, entry.provider, entry.model, entry.settlementDigest,
      ],
    );
    if (inserted.rows[0]) return mapLedgerRow(inserted.rows[0]);

    const existing = await this.getByReservationId(entry.reservationId);
    if (!existing) {
      throw new UsageLedgerError('USAGE_LEDGER_UNAVAILABLE', 503, 'Usage ledger row could not be confirmed after conflict.');
    }
    if (existing.settlementDigest !== entry.settlementDigest) {
      throw new UsageLedgerError('USAGE_LEDGER_CONFLICT', 409, 'Conflicting ledger settlement replay for reservation.');
    }
    return existing;
  }

  async getByReservationId(reservationId: string): Promise<UsageLedgerEntry | null> {
    const result = await this.client.query<LedgerRow>(
      'select * from public.workspace_usage_ledger where reservation_id = $1::uuid',
      [reservationId],
    );
    return result.rows[0] ? mapLedgerRow(result.rows[0]) : null;
  }

  async summarizeTenant(tenantId: string, sinceIso?: string): Promise<UsageLedgerSummary> {
    const result = await this.client.query<LedgerRow>(
      sinceIso
        ? 'select * from public.workspace_usage_ledger where tenant_id = $1 and recorded_at >= $2::timestamptz'
        : 'select * from public.workspace_usage_ledger where tenant_id = $1',
      sinceIso ? [tenantId, sinceIso] : [tenantId],
    );
    return summarizeLedgerEntries(tenantId, result.rows.map(mapLedgerRow));
  }
}
