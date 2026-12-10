import os from 'node:os';
import type { EvalUsageObservation } from '../rag/eval/usage-metering';
import {
  withWorkspaceBudgetReservation,
  type MeasuredWorkUsage,
} from './budget-reservation';
import {
  PostgresQuotaStore,
  QuotaStoreError,
  type PostgresQuotaClient,
  type QuotaStorePort,
} from './quota-store';
import {
  PostgresUsageLedger,
  type UsageLedgerPort,
  type UsageOperationKind,
} from './usage-ledger';

export interface RuntimeBudgetPolicyConfig {
  readonly enabled: boolean;
  readonly instanceId: string;
  readonly inputMicroUsdPerMillionTokens: number;
  readonly outputMicroUsdPerMillionTokens: number;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function resolveRuntimeBudgetConfig(
  env: Record<string, string | undefined> = process.env,
): RuntimeBudgetPolicyConfig {
  const mode = env.RAG_USAGE_QUOTA_MODE?.trim().toLowerCase();
  const host = (env.RAG_INSTANCE_ID || env.HOSTNAME || os.hostname() || 'local').trim();
  const safeInstance = `${host.slice(0, 96)}:${process.pid}`.slice(0, 128);
  return Object.freeze({
    enabled: mode === 'active',
    instanceId: safeInstance,
    inputMicroUsdPerMillionTokens: parseNonNegativeInt(env.RAG_USAGE_INPUT_MICRO_USD_PER_1M, 0),
    outputMicroUsdPerMillionTokens: parseNonNegativeInt(env.RAG_USAGE_OUTPUT_MICRO_USD_PER_1M, 0),
  });
}

export function computeCostMicroUsd(
  inputTokens: number,
  outputTokens: number,
  rates: { readonly inputMicroUsdPerMillionTokens: number; readonly outputMicroUsdPerMillionTokens: number },
): number {
  const inCost = Math.ceil((inputTokens * rates.inputMicroUsdPerMillionTokens) / 1_000_000);
  const outCost = Math.ceil((outputTokens * rates.outputMicroUsdPerMillionTokens) / 1_000_000);
  return Math.max(0, inCost + outCost);
}

/**
 * Converts provider-usage-observer output into honest T13 ledger accounting:
 * - 'provider' => measured tokens and actual cost
 * - 'partial'  => estimated accounting, preserving observed tokens
 * - 'unavailable' / missing => unknown measurement with actualCostMicroUsd = null
 */
export function mapEvalUsageToMeasuredWorkUsage(
  observation: EvalUsageObservation | undefined,
  options: {
    readonly estimatedCostMicroUsd: number;
    readonly storageBytesDelta?: number;
    readonly provider?: string | null;
    readonly model?: string | null;
    readonly rates?: { readonly inputMicroUsdPerMillionTokens: number; readonly outputMicroUsdPerMillionTokens: number };
  },
): MeasuredWorkUsage {
  const rates = options.rates ?? { inputMicroUsdPerMillionTokens: 0, outputMicroUsdPerMillionTokens: 0 };
  if (!observation || observation.tokens.measurement === 'unavailable') {
    return Object.freeze({
      measurementKind: 'unknown',
      inputTokens: null,
      outputTokens: null,
      actualCostMicroUsd: null,
      estimatedCostMicroUsd: options.estimatedCostMicroUsd,
      storageBytesDelta: options.storageBytesDelta ?? 0,
      provider: options.provider ?? null,
      model: options.model ?? null,
    });
  }
  if (
    observation.tokens.measurement === 'provider'
    && typeof observation.tokens.inputTokens === 'number'
    && typeof observation.tokens.outputTokens === 'number'
  ) {
    const inputTokens = observation.tokens.inputTokens;
    const outputTokens = observation.tokens.outputTokens;
    return Object.freeze({
      measurementKind: 'measured',
      inputTokens,
      outputTokens,
      actualCostMicroUsd: computeCostMicroUsd(inputTokens, outputTokens, rates),
      estimatedCostMicroUsd: options.estimatedCostMicroUsd,
      storageBytesDelta: options.storageBytesDelta ?? 0,
      provider: options.provider ?? null,
      model: options.model ?? null,
    });
  }
  return Object.freeze({
    measurementKind: 'estimated',
    inputTokens: observation.tokens.inputTokens ?? null,
    outputTokens: observation.tokens.outputTokens ?? null,
    actualCostMicroUsd: options.estimatedCostMicroUsd,
    estimatedCostMicroUsd: options.estimatedCostMicroUsd,
    storageBytesDelta: options.storageBytesDelta ?? 0,
    provider: options.provider ?? null,
    model: options.model ?? null,
  });
}

export interface RuntimeBudgetExecutionInput {
  readonly tenantId: string;
  readonly corpusId: string;
  readonly actorId: string;
  readonly operationKind: UsageOperationKind;
  readonly idempotencyKey: string;
  readonly estimatedTokens: number;
  readonly estimatedCostMicroUsd?: number;
  readonly estimatedStorageBytes?: number;
  readonly leaseMs?: number;
  readonly signal?: AbortSignal;
  readonly env?: Record<string, string | undefined>;
  readonly postgresClient?: PostgresQuotaClient | null;
  readonly quotaStore?: QuotaStorePort;
  readonly ledger?: UsageLedgerPort;
}

/**
 * Executes an online Ask or background Worker operation under T13 workspace budget enforcement.
 * - Inactive by default unless RAG_USAGE_QUOTA_MODE=active (or explicit ports are injected).
 * - Fail-closed (503) if enabled without an available quota store/PostgreSQL client.
 */
export async function executeWithRuntimeBudget<T>(
  input: RuntimeBudgetExecutionInput,
  work: (signal?: AbortSignal) => Promise<{ readonly value: T; readonly usage?: MeasuredWorkUsage }>,
): Promise<T> {
  const config = resolveRuntimeBudgetConfig(input.env);
  const explicitPorts = Boolean(input.quotaStore && input.ledger);
  if (!config.enabled && !explicitPorts) {
    const plain = await work(input.signal);
    return plain.value;
  }

  let quotaStore = input.quotaStore;
  let ledger = input.ledger;
  if (!quotaStore || !ledger) {
    const hasTx = Boolean(
      input.postgresClient
      && (typeof input.postgresClient.withTransaction === 'function'
        || ('connect' in input.postgresClient && typeof input.postgresClient.connect === 'function')),
    );
    if (!input.postgresClient || !hasTx) {
      throw new QuotaStoreError(
        'QUOTA_POLICY_NOT_FOUND',
        503,
        'Workspace usage quota store is unavailable.',
        { retryAfterSeconds: 5 },
      );
    }
    quotaStore = new PostgresQuotaStore(input.postgresClient);
    ledger = new PostgresUsageLedger(input.postgresClient);
  }

  const estimatedCostMicroUsd = input.estimatedCostMicroUsd
    ?? computeCostMicroUsd(input.estimatedTokens, 0, config);

  const budgeted = await withWorkspaceBudgetReservation(
    {
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      actorId: input.actorId,
      operationKind: input.operationKind,
      idempotencyKey: input.idempotencyKey,
      instanceId: config.instanceId,
      estimatedTokens: Math.max(0, Math.trunc(input.estimatedTokens)),
      estimatedCostMicroUsd: Math.max(0, Math.trunc(estimatedCostMicroUsd)),
      estimatedStorageBytes: Math.max(0, Math.trunc(input.estimatedStorageBytes ?? 0)),
      leaseMs: input.leaseMs,
      signal: input.signal,
      quotaStore,
      ledger,
    },
    (_reservation, signal) => work(signal),
  );
  return budgeted.value;
}
