import { createHash } from 'node:crypto';
import type { PostgresQueryClient } from '../postgres/client';
import type { ResolvedKnowledgeConfig } from '../knowledge/config-resolver';
import { KnowledgeConfigError } from '../knowledge/config-store';
import { RagSecurityError } from '../security/request-context';
import { RequestValidationError, validateEmbeddingModelSelection } from '../security/request-validation';
import { INGESTION_MAX_SOURCE_BYTES, IngestionError, type IngestionJob, type IngestionJobStore } from './ingestion-job-store';
import { assertIngestionAuthorized } from './ingestion-authorization';
import type { PreparedPublicationAsset } from './publication-asset-store';
import { DocumentPreparationError } from './document-preparation-error';
import { SourcePreprocessingError } from './source-preprocessing';
import { executeWithRuntimeBudget } from '../usage/runtime-budget';
import { QuotaExceededError, QuotaStoreError, type QuotaStorePort } from '../usage/quota-store';
import type { UsageLedgerPort } from '../usage/usage-ledger';

export class IngestionPreparationError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, retryable: boolean, cause?: unknown) {
    super('Document preparation did not complete.', { cause });
    this.name = 'IngestionPreparationError'; this.code = code; this.retryable = retryable;
  }
}
export interface IngestionWorkerDependencies {
  store: IngestionJobStore;
  client: PostgresQueryClient;
  env?: NodeJS.ProcessEnv;
  authorize?: typeof assertIngestionAuthorized;
  resolveKnowledge?: (scope: { tenantId: string; corpusId: string }, client: PostgresQueryClient) => Promise<ResolvedKnowledgeConfig>;
  prepare?: (job: IngestionJob, bytes: Buffer, signal: AbortSignal, authorize: () => Promise<void>) => Promise<PreparedPublicationAsset>;
  enqueue?: (requestId: string, asset: PreparedPublicationAsset, client: PostgresQueryClient) => Promise<void>;
  usageBudget?: { readonly quotaStore: QuotaStorePort; readonly ledger: UsageLedgerPort };
}
type Outcome = { state: 'idle' | 'interrupted' | 'lease-lost' | 'prepared' | 'retrying' | 'failed'; requestId?: string; jobId?: string };

/** A process works on one preparation at a time; an uncertain claim or commit stops its caller. */
export async function runIngestionOnce(dependencies: IngestionWorkerDependencies, options: {
  signal?: AbortSignal; leaseSeconds?: number; heartbeatIntervalMs?: number; jobTimeoutMs?: number;
} = {}): Promise<Outcome> {
  const leaseSeconds = options.leaseSeconds ?? 60;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;
  const jobTimeoutMs = options.jobTimeoutMs ?? 8 * 60_000;
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 5 || leaseSeconds > 300
    || !Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1 || heartbeatIntervalMs > leaseSeconds * 500
    || !Number.isInteger(jobTimeoutMs) || jobTimeoutMs < 1 || jobTimeoutMs > 10 * 60_000) throw new IngestionError('INGESTION_INVALID');
  if (options.signal?.aborted) return { state: 'interrupted' };
  const claimed = await dependencies.store.claim({ leaseSeconds });
  if (!claimed) return { state: 'idle' };
  const { job, lease } = claimed;
  const identity = { requestId: job.requestId, jobId: job.id };
  const env = dependencies.env ?? process.env;
  const authorize = dependencies.authorize ?? assertIngestionAuthorized;
  const controller = new AbortController();
  let leaseLost = false, stopped = false, beatTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingBeat: Promise<void> | undefined;
  const onShutdown = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onShutdown, { once: true });
  if (options.signal?.aborted) onShutdown();
  const budget = setTimeout(() => controller.abort(new IngestionPreparationError('INGESTION_PREPARATION_TIMEOUT', true)), jobTimeoutMs);
  const check = () => controller.signal.throwIfAborted();
  const heartbeat = async () => {
    try {
      if (!await dependencies.store.heartbeat(lease, leaseSeconds)) throw new IngestionError('INGESTION_LEASE_LOST');
    } catch (cause) {
      leaseLost = true;
      controller.abort(new IngestionError('INGESTION_LEASE_LOST', { cause }));
    }
  };
  const scheduleBeat = () => {
    if (stopped || controller.signal.aborted) return;
    beatTimer = setTimeout(() => {
      pendingBeat = heartbeat().finally(() => { pendingBeat = undefined; scheduleBeat(); });
    }, heartbeatIntervalMs);
  };
  const stopBeating = async () => {
    stopped = true;
    if (beatTimer) clearTimeout(beatTimer);
    await pendingBeat;
  };
  const checkConfiguration = async (client = dependencies.client) => {
    check();
    if (env.RAG_UNIFIED_PUBLICATION_MODE !== 'active') throw new IngestionPreparationError('INGESTION_PAUSED', true);
    if (job.knowledge.source === 'legacy') validateEmbeddingModelSelection(job.knowledge.config.embedding.model, env);
    const scope = { tenantId: job.tenantId, corpusId: job.corpusId };
    const current = dependencies.resolveKnowledge ? await dependencies.resolveKnowledge(scope, client)
      : await (await import('../knowledge/config-resolver')).resolveKnowledgeConfig(scope, { client, env });
    if (current.scope.tenantId !== job.tenantId || current.scope.corpusId !== job.corpusId
      || current.source !== job.knowledge.source || current.revision !== job.knowledge.revision
      || current.configDigest !== job.knowledge.configDigest || current.indexFingerprint !== job.knowledge.indexFingerprint) {
      throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');
    }
    check();
  };
  const checkAuthorization = async () => {
    check(); await authorize(job, dependencies.client, { env }); check();
  };
  try {
    await heartbeat(); check(); scheduleBeat();
    await checkAuthorization(); await checkConfiguration();
    if (!Number.isSafeInteger(job.sourceBytes) || job.sourceBytes < 1 || job.sourceBytes > INGESTION_MAX_SOURCE_BYTES) {
      throw new IngestionPreparationError('INGESTION_SOURCE_INVALID', false);
    }
    // Buffer only inside this single-job worker, never in the HTTP receiver.
    const bytes = Buffer.allocUnsafe(job.sourceBytes), hash = createHash('sha256');
    let offset = 0;
    for await (const chunk of dependencies.store.readSource(lease)) {
      check();
      if (!(chunk instanceof Uint8Array) || offset + chunk.byteLength > bytes.byteLength) throw new IngestionPreparationError('INGESTION_SOURCE_INVALID', false);
      bytes.set(chunk, offset); offset += chunk.byteLength; hash.update(chunk);
    }
    if (offset !== bytes.length || 'sha256:' + hash.digest('hex') !== job.sourceSha256) throw new IngestionPreparationError('INGESTION_SOURCE_INVALID', false);
    await checkAuthorization();
    const asset = await executeWithRuntimeBudget(
      {
        tenantId: job.tenantId,
        corpusId: job.corpusId,
        actorId: job.actorId,
        operationKind: 'ingestion',
        idempotencyKey: `ingestion:${job.id}:attempt:${job.attempts}`,
        estimatedTokens: Math.max(1, Math.ceil(job.sourceBytes / 4)),
        estimatedStorageBytes: job.sourceBytes,
        postgresClient: dependencies.client,
        env,
        signal: controller.signal,
        ...(dependencies.usageBudget ? { quotaStore: dependencies.usageBudget.quotaStore, ledger: dependencies.usageBudget.ledger } : {}),
      },
      async budgetSignal => {
        const preparedAsset = await (dependencies.prepare ?? prepareIngestionPublication)(
          job,
          bytes,
          budgetSignal ?? controller.signal,
          checkAuthorization,
        );
        return {
          value: preparedAsset,
          usage: {
            measurementKind: 'estimated' as const,
            inputTokens: Math.max(1, Math.ceil(job.sourceBytes / 4)),
            outputTokens: 0,
            actualCostMicroUsd: 0,
            estimatedCostMicroUsd: 0,
            storageBytesDelta: job.sourceBytes,
            model: job.knowledge.config.embedding.model,
          },
        };
      },
    );
    check(); await checkConfiguration();
    // Drain the heartbeat before taking the row lock so it cannot deadlock our handoff.
    await stopBeating(); await heartbeat(); check();
    await dependencies.store.handoff(lease, async (transaction, lockedJob) => {
      check();
      await authorize(lockedJob, transaction, { lock: true, env });
      await checkConfiguration(transaction);
      if (dependencies.enqueue) await dependencies.enqueue(lockedJob.id, asset, transaction);
      else {
        const { PublicationRequestQueue } = await import('./publication-request-queue');
        await new PublicationRequestQueue(transaction).enqueue(lockedJob.id, asset);
      }
      await authorize(lockedJob, transaction, { lock: true, env });
      check();
    });
    return { state: 'prepared', ...identity };
  } catch (error) {
    if (error instanceof IngestionError && error.code === 'INGESTION_UNKNOWN') throw error;
    if (leaseLost || error instanceof IngestionError && error.code === 'INGESTION_LEASE_LOST') return { state: 'lease-lost', ...identity };
    if (options.signal?.aborted) return { state: 'interrupted', ...identity };
    const failure = classifyFailure(controller.signal.aborted ? controller.signal.reason : error);
    await stopBeating();
    if (leaseLost) return { state: 'lease-lost', ...identity };
    const changed = await dependencies.store.retry(lease, { errorCode: failure.code, retryable: failure.retryable,
      delaySeconds: Math.min(300, 5 * 2 ** Math.max(0, job.attempts - 1)) });
    return { state: !changed ? 'lease-lost' : failure.retryable && job.attempts < job.maxAttempts ? 'retrying' : 'failed', ...identity };
  } finally {
    clearTimeout(budget); options.signal?.removeEventListener('abort', onShutdown); await stopBeating();
  }
}

/** Reuse the existing preparation and immutable publication asset contract. */
export async function prepareIngestionPublication(job: IngestionJob, bytes: Buffer, signal: AbortSignal,
  authorize: () => Promise<void>): Promise<PreparedPublicationAsset> {
  const [{ preparePublicationDocument }, { resolvePublicationEmbedding }, { preparePipelinePublication },
    { createRetrievalScope, stampDocumentScope }, { knowledgeConfigIdentity }] = await Promise.all([
    import('./publication-preparation'), import('./publication-embedding'), import('./publication-ingest'),
    import('../security/retrieval-scope'), import('../knowledge/config-resolver'),
  ]);
  const active = job.knowledge.source === 'active' ? job.knowledge.config : undefined;
  const guard = async () => {
    await authorize();
    if (!active) validateEmbeddingModelSelection(job.knowledge.config.embedding.model);
    signal.throwIfAborted();
  };
  await guard();
  const selected = await resolvePublicationEmbedding({ signal,
    ...(active ? { model: active.embedding.model, revision: active.embedding.revision!, dimension: active.embedding.dimension,
      authorizeConfiguredSource: true as const } : { model: job.knowledge.config.embedding.model, dimension: job.knowledge.config.embedding.dimension }) });
  // Legacy needs alias creation once, then the same admitted-source checks as active jobs on every use.
  const embedding = active ? selected : await resolvePublicationEmbedding({ signal, model: selected.config.model,
    revision: selected.config.revision, dimension: selected.config.dimension, authorizeConfiguredSource: true });
  await guard();
  const scope = createRetrievalScope({ tenantId: job.tenantId, corpusId: job.corpusId, enforceIsolation: true });
  const metadata = stampDocumentScope({ documentId: job.documentId, document_id: job.documentId,
    knowledgeConfig: knowledgeConfigIdentity(job.knowledge) }, scope, 'external');
  const prepared = await preparePublicationDocument(bytes, job.filename, metadata, signal, active, job.documentMetadata);
  signal.throwIfAborted();
  if (job.expectedChunkHash && job.expectedChunkHash !== prepared.chunkHash) throw new IngestionPreparationError('PUBLICATION_PREVIEW_CHANGED', false);
  const { PUBLICATION_ASSET_LIMITS } = await import('./publication-asset-store');
  if (prepared.chunks.length > PUBLICATION_ASSET_LIMITS.maxChunks
    || prepared.chunks.length * embedding.config.dimension * 4 > PUBLICATION_ASSET_LIMITS.vectorBytes
    || prepared.identityBytes.byteLength > PUBLICATION_ASSET_LIMITS.sourceBytes) {
    throw new IngestionPreparationError('INGESTION_PREPARATION_LIMIT', false);
  }
  prepared.assertEmbeddingCapacity(embedding.config.dimension);
  const vectors: number[][] = [];
  for (let offset = 0; offset < prepared.chunks.length; offset += 16) {
    await guard();
    const batch = prepared.chunks.slice(offset, offset + 16);
    vectors.push(...await embedding.embedDocuments(batch.map(chunk => chunk.embeddingContent ?? chunk.content), signal));
  }
  await guard();
  try {
    return preparePipelinePublication({ serverMetadata: metadata, documentId: job.documentId, documentVersion: prepared.documentVersion,
      sourceBytes: bytes, sourceIdentityBytes: prepared.identityBytes, originalName: job.filename, contentType: job.contentType,
      sourceKind: prepared.document.metadata.type, documentMetadata:prepared.documentMetadata, embedding: embedding.config, splitter: prepared.splitter,
      lexicalProfile: prepared.lexicalProfile, documents: prepared.chunks.map((chunk, index) => ({ ...chunk, embedding: vectors[index] })) });
  } catch (cause) { throw new IngestionPreparationError('INGESTION_PREPARATION_LIMIT', false, cause); }
}

function classifyFailure(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof DocumentPreparationError) return { code: error.code, retryable: error.retryable };
  if (error instanceof SourcePreprocessingError) return { code: error.code, retryable: false };
  if (error instanceof IngestionPreparationError) return { code: error.code, retryable: error.retryable };
  if (error instanceof RagSecurityError) return { code: 'INGESTION_AUTHORIZATION_REVOKED', retryable: error.status >= 500 };
  if (error instanceof RequestValidationError) return { code: error.code, retryable: false };
  if (error instanceof KnowledgeConfigError) return { code: error.code, retryable: error.code === 'KNOWLEDGE_CONFIG_UNAVAILABLE' };
  if (error instanceof QuotaExceededError) return { code: error.code, retryable: true };
  if (error instanceof QuotaStoreError) return { code: error.code, retryable: true };
  if (error instanceof IngestionError) return { code: error.code, retryable: error.code === 'INGESTION_UNAVAILABLE' };
  return { code: 'INGESTION_PREPARATION_FAILED', retryable: true };
}
