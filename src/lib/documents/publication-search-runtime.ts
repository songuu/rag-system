import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Client as ElasticsearchClient } from '@elastic/elasticsearch';
import { MilvusClient } from '@zilliz/milvus2-sdk-node';
import { getPostgresClient } from '../postgres/client';
import type { RagEvidence } from '../rag/core/types';
import type { RagRetrievalScope, RagTrustLevel } from '../security/retrieval-scope';
import type { DocumentSearchRequest } from './document-search-contract';
import { assertPublicationReaderPostgresCapability } from './publication-reader-capability';
import { resolvePublicationEmbedding } from './publication-embedding';
import { retrievePublicationCorpus } from './publication-retrieval';
import { createPublicationReaderClientCache, type PublicationReaderClientLease } from './publication-reader-client-cache';
import { settlePublicationReads } from './publication-parallel-reads';
import { assertPublicationViewCurrent, readPublicationChunk, type PublicationView } from './publication-view';
import { parsePublicationRetrievalPolicy, resolvePublicationRetrievalPolicy, PublicationRetrievalPolicyError, PublicationLexicalProfileUnavailableError, type PublicationRetrievalPolicy } from './publication-retrieval-policy';
import { resolveKnowledgeConfig, knowledgeConfigIdentity, assertKnowledgeConfigEmbedding, type ResolvedKnowledgeConfig } from '../knowledge/config-resolver';
import { KnowledgeConfigError } from '../knowledge/config-store';
import { RequestValidationError } from '../security/request-validation';
import {resolvePublicationMetadataFilter,publicationMetadataFilterDigest} from './publication-metadata-filter';
import { deduplicateParentEvidence } from './parent-evidence';
import { resolvePublicationReranker, rerankPublicationEvidence, PUBLICATION_RERANK_LIMITS, type PublicationRerankDiagnostics } from './publication-rerank';
import { createPublicationCandidateStage, createPublicationSelectionStage, type PublicationCandidateStage } from './publication-candidate-stages';
import type { RagSecurityContext } from '../security/request-context';
import { isCorpusQueryCanaryEnabled, searchCorpusDocuments, type IssuedCorpusAnswerAuthority } from './corpus-query-runtime';

export class PublicationSearchUnavailableError extends Error {
  readonly status = 503;
  readonly code = 'PUBLICATION_READ_UNAVAILABLE';
  readonly phase: string;
  constructor(cause?: unknown, phase = 'configuration') { super('Published document search is unavailable.', { cause }); this.name = 'PublicationSearchUnavailableError'; this.phase = phase; }
}

type ReaderConfig = { node: string; username: string; password: string; caPath?: string; caFingerprint?: string;
  milvusAddress: string; milvusUsername: string; milvusPassword: string };

interface ReaderClients { es: ElasticsearchClient; milvus: MilvusClient }
const readerGlobal = globalThis as typeof globalThis & {
  __ragPublicationReaderClientsV1?: ReturnType<typeof createPublicationReaderClientCache<ReaderClients>>;
};
const readerClients = readerGlobal.__ragPublicationReaderClientsV1 ??= createPublicationReaderClientCache<ReaderClients>({
  maxEntries: 4, idleTimeoutMs: 60_000,
  onCloseError: () => console.warn('[publication-search] failed to close retired reader clients'),
});

export async function closePublicationReaderClients(): Promise<void> {
  await readerClients.close();
}

export async function retryFailedPublicationReaderClosures(): Promise<void> {
  await readerClients.retryFailedClosures();
}

function createReaderClients(config: ReaderConfig, ca?: string) {
  const es = new ElasticsearchClient({ node: config.node, auth: { username: config.username, password: config.password },
    maxRetries: 0, requestTimeout: 10_000, ...(ca ? { tls: { ca } } : { caFingerprint: config.caFingerprint }) });
  let milvus: MilvusClient | undefined;
  let constructionFailure: unknown;
  try {
    milvus = new MilvusClient({ address: config.milvusAddress, username: config.milvusUsername, password: config.milvusPassword,
      maxRetries: 0, isGlobal: false, timeout: 10_000, channelOptions: { 'grpc.enable_retries': 0 } });
  } catch (error) {
    // Return a tracked partial resource: failed cleanup must count against the
    // same capacity limit as a completely constructed client pair.
    constructionFailure = error;
  }
  void milvus?.connectPromise.catch(() => {});
  let esClosed = false, milvusClosed = !milvus;
  return { get value(): ReaderClients {
    if (!milvus) throw new Error('Publication reader construction failed.', { cause: constructionFailure });
    return { es, milvus };
  }, async close() {
    await settlePublicationReads([
      async () => { if (!esClosed) { await es.close(); esClosed = true; } },
      async () => { if (!milvusClosed && milvus) { await milvus.closeConnection(); milvusClosed = true; } },
    ]);
  } };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SAFE_HOSTNAME_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])$/i;

function parseAllowedPublicationHosts(raw: string | undefined): Set<string> | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const hosts = new Set<string>();
  for (const part of trimmed.split(',')) {
    const candidate = part.trim().toLowerCase();
    if (!candidate || candidate.includes('*') || !SAFE_HOSTNAME_PATTERN.test(candidate)) {
      throw new PublicationSearchUnavailableError(new Error('Invalid RAG_PUBLICATION_ALLOWED_HOSTS entry.'));
    }
    hosts.add(candidate);
  }
  return hosts.size > 0 ? hosts : null;
}

function isAllowedPublicationHost(host: string, allowlist: Set<string> | null): boolean {
  const normalized = host.toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  return allowlist !== null && allowlist.has(normalized);
}

/** Private readers use application credentials only; no administrative client
 * or caller-supplied backend object crosses the request boundary. Administrators
 * and the trusted publisher own the deployment and its immutable generations.
 * By default only loopback endpoints are accepted; cloud/container deployments
 * must opt in via explicit hostnames in RAG_PUBLICATION_ALLOWED_HOSTS while
 * retaining mandatory HTTPS + TLS CA/fingerprint validation. */
export function resolvePublicationReaderConfig(env: NodeJS.ProcessEnv = process.env): ReaderConfig {
  const invalid = () => new PublicationSearchUnavailableError(new Error('Invalid publication reader configuration.'));
  const allowlist = parseAllowedPublicationHosts(env.RAG_PUBLICATION_ALLOWED_HOSTS);
  let node: URL;
  try { node = new URL(env.ELASTICSEARCH_URL ?? ''); } catch { throw invalid(); }
  if (node.protocol !== 'https:' || node.username || node.password || node.search || node.hash
    || !['', '/'].includes(node.pathname) || !isAllowedPublicationHost(node.hostname, allowlist)) throw invalid();
  if (node.hostname === 'localhost') node.hostname = '127.0.0.1';
  const username = env.ELASTICSEARCH_USERNAME?.trim() ?? '';
  const password = env.ELASTICSEARCH_PASSWORD ?? '';
  const caPath = env.ELASTICSEARCH_CA_CERT_PATH?.trim();
  const caFingerprint = env.ELASTICSEARCH_CA_FINGERPRINT?.replaceAll(':', '').toLowerCase();
  if (!username || ['elastic', 'pub_writer', 'pub_sealer'].includes(username) || !password
    || (!caPath && !/^[a-f0-9]{64}$/.test(caFingerprint ?? '')) || env.ELASTICSEARCH_API_KEY) throw invalid();
  const provider = env.MILVUS_PROVIDER?.trim().toLowerCase();
  const rawAddress = (provider && provider !== 'local'
    ? env.MILVUS_ADDRESS?.trim() || env.MILVUS_LOCAL_ADDRESS?.trim()
    : env.MILVUS_LOCAL_ADDRESS?.trim()) ?? '';
  const strippedScheme = rawAddress.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const match = /^(\[[0-9a-f:]+\]|[A-Za-z0-9.-]+):([0-9]{1,5})$/i.exec(strippedScheme);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535
    || !isAllowedPublicationHost(match[1], allowlist)) throw invalid();
  const token = env.MILVUS_TOKEN;
  const split = token?.indexOf(':') ?? -1;
  const milvusUsername = env.MILVUS_LOCAL_USERNAME?.trim() || (split > 0 ? token!.slice(0, split) : '');
  const milvusPassword = env.MILVUS_LOCAL_PASSWORD || (split > 0 ? token!.slice(split + 1) : '');
  const providerAllowed = !provider || provider === 'local'
    || (allowlist !== null && (provider === 'cloud' || provider === 'zilliz'));
  if (!milvusUsername || ['root', 'pub_writer'].includes(milvusUsername) || !milvusPassword
    || !providerAllowed
    || (env.MILVUS_DEFAULT_DATABASE && env.MILVUS_DEFAULT_DATABASE !== 'default')) throw invalid();
  const milvusHost = match[1].toLowerCase() === 'localhost' ? '127.0.0.1' : match[1];
  return { node: node.href, username, password, ...(caPath ? { caPath } : { caFingerprint }),
    milvusAddress: `${milvusHost}:${Number(match[2])}`,
    milvusUsername, milvusPassword };
}

export type PublicationSearchObservation =
  | { kind: 'embedding'; executed: boolean }
  | { kind: 'interruption'; reason: 'cancelled' | 'timed-out' }
  | { kind: 'stage'; name: PublicationCandidateStage['stage']; state: PublicationCandidateStage['status'];
      elapsedMs: number | null; inputCount: number | null; outputCount: number | null };
export type PublicationSearchRuntimeInput = DocumentSearchRequest & { scope: RagRetrievalScope; signal?: AbortSignal; knowledgeConfig?: ResolvedKnowledgeConfig; security?: RagSecurityContext;
  onObservation?: (observation: PublicationSearchObservation) => void };
export type PublicationSearchResult = { evidence: RagEvidence[]; diagnostics: {
    status: 'published-view'; mode: 'unified'; viewDigest: string; denseCandidateCount: number; lexicalCandidateCount: number;
    retrievalPolicy?: PublicationRetrievalPolicy; policyDigest?: string;
    knowledgeConfig: ReturnType<typeof knowledgeConfigIdentity>;
    metadataFilterDigest?:string;metadataFilterCount?:number;
    embeddingExecuted?:boolean;
    rerank?: PublicationRerankDiagnostics;
    candidateStages?: PublicationCandidateStage[];
    corpus?: { profile:'corpus-query/v1';rootDigest:string;resourceVectorDigest:string;recipeDigest:string;
      onlineActivationAllowed:false;physicalDeletionAuthorized:false;productionAuthorized:false };
  } };
export type PublicationAnswerRetrieval = { view:PublicationView; result:PublicationSearchResult }
  | { corpus:IssuedCorpusAnswerAuthority; result:PublicationSearchResult };

export function searchPublishedDocuments(input: PublicationSearchRuntimeInput,
  env: NodeJS.ProcessEnv = process.env): Promise<PublicationSearchResult> {
  if (isCorpusQueryCanaryEnabled(env)) return searchCorpusDocuments(input, env).then(value => value.result);
  return executePublicationSearch(input, env);
}

/** Server-only answer context; never spread this view into an HTTP response. */
export async function searchPublishedDocumentsForAnswer(input: PublicationSearchRuntimeInput,
  env: NodeJS.ProcessEnv = process.env): Promise<PublicationAnswerRetrieval> {
  if (isCorpusQueryCanaryEnabled(env)) return searchCorpusDocuments(input, env);
  let issuedView: PublicationView | undefined;
  const result = await executePublicationSearch(input, env, view => {
    if (issuedView) throw new Error('Publication search issued more than one initial view.');
    issuedView = view;
  });
  if (!issuedView || issuedView.digest !== result.diagnostics.viewDigest) {
    throw new PublicationSearchUnavailableError(new Error('Publication search view is unavailable.'), 'published-view-retrieval');
  }
  return { view: issuedView, result };
}

async function executePublicationSearch(input: PublicationSearchRuntimeInput, env: NodeJS.ProcessEnv,
  onIssuedView?: (view: PublicationView) => void): Promise<PublicationSearchResult> {
  let observationOpen = true;
  const observe = (value: PublicationSearchObservation) => {
    if (observationOpen) { try { input.onObservation?.(value); } catch { /* Optional metadata must not alter search. */ } }
  };
  observe({ kind: 'embedding', executed: false });
  if (input.signal?.aborted) { observe({ kind: 'interruption', reason: 'cancelled' }); observationOpen = false; }
  input.signal?.throwIfAborted();
  let lease: PublicationReaderClientLease<ReaderClients> | undefined;
  let phase = 'configuration';
  const timeout = AbortSignal.timeout(30_000);
  const signal = AbortSignal.any([timeout, ...(input.signal ? [input.signal] : [])]);
  const interrupted = () => observe({ kind: 'interruption', reason: input.signal?.aborted ? 'cancelled' : 'timed-out' });
  signal.addEventListener('abort', interrupted, { once: true });
  const work = (async () => {
    try {
    const config = resolvePublicationReaderConfig(env);
    const pg = getPostgresClient();
    if (!pg) throw new Error('Publication authority is unavailable.');
    const knowledgeConfig = input.knowledgeConfig ?? await resolveKnowledgeConfig(input.scope, { client: pg, env });
    if (knowledgeConfig.scope.tenantId !== input.scope.tenantId || knowledgeConfig.scope.corpusId !== input.scope.corpusId) {
      throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID');
    }
    const active = knowledgeConfig.source === 'active' ? knowledgeConfig.config : null;
    const topK = active?.retrieval.topK ?? input.topK;
    const retrievalPolicy = active?.retrieval.policy ?? (input.retrievalPolicy === undefined ? resolvePublicationRetrievalPolicy(env, topK)
      : parsePublicationRetrievalPolicy(input.retrievalPolicy, topK));
    if (active && input.retrievalPolicy !== undefined
      && JSON.stringify(parsePublicationRetrievalPolicy(input.retrievalPolicy, topK)) !== JSON.stringify(retrievalPolicy)) {
      throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
    }
    const metadataFields=active?.metadata.fields??[];
    const metadataFilter=resolvePublicationMetadataFilter(active?.metadata.filter??[],input.metadataFilter??[],metadataFields);
    const reranker = active ? resolvePublicationReranker(active.retrieval.rerank, env) : undefined;
    if (retrievalPolicy?.threshold?.stage === 'rerank' && !reranker) throw new PublicationRetrievalPolicyError();
    const rankingLimit = reranker && retrievalPolicy ? Math.min(PUBLICATION_RERANK_LIMITS.candidates,
      Math.max(topK, retrievalPolicy.denseCandidateK, retrievalPolicy.lexicalCandidateK)) : undefined;
    const effectiveInput = { ...input, topK, strategy: active?.retrieval.strategy ?? input.strategy,
      ...(metadataFilter.length?{metadataFilter,metadataFields}:{}) };
    signal.throwIfAborted();
    phase = 'database-capability';
    await assertPublicationReaderPostgresCapability(pg);
    signal.throwIfAborted();
    phase = 'reader-construction';
    // Read the CA on every acquisition: replacing a file at the same path must
    // not silently reuse an old TLS trust configuration.
    const ca = config.caPath ? await readFile(config.caPath, 'utf8') : undefined;
    signal.throwIfAborted();
    const identity = createHash('sha256').update(JSON.stringify([config, ca ?? null])).digest('hex');
    lease = await readerClients.acquire(identity, () => createReaderClients(config, ca), signal);
    signal.throwIfAborted();
    const { es, milvus } = lease.value;
    // Authenticate the actual ES identity and require a reader-only role.
    phase = 'reader-capability';
    const [authenticated, privileges, milvusProbe] = await settlePublicationReads([
      () => es.security.authenticate(), () => es.security.getUserPrivileges(),
      () => milvus.hasCollection({ collection_name: 'publication_reader_auth_probe' }),
    ]);
    if (authenticated.username !== config.username || !readerOnlyPrivileges(privileges)
      || milvusProbe.status?.error_code !== 'Success') throw new Error('Publication reader capability is unavailable.');
    signal.throwIfAborted();
    phase = 'published-view-retrieval';
    let issuedView: PublicationView | undefined;
    const observed = await retrievePublicationCorpus({ ...effectiveInput, ...(retrievalPolicy ? { retrievalPolicy } : {}),
      ...(rankingLimit ? { rankingLimit } : {}), signal, pg,
      elasticsearch: es as unknown as Parameters<typeof retrievePublicationCorpus>[0]['elasticsearch'], milvus,
      embedding: async (published, query, requestedSignal) => {
        assertKnowledgeConfigEmbedding(knowledgeConfig, [published]);
        const session = await resolvePublicationEmbedding({ model: published.model, revision: published.revision,
          dimension: published.dimension, signal: requestedSignal, scope: input.scope,
          ...(knowledgeConfig.source === 'active' ? { authorizeConfiguredSource: true as const } : {}) });
        if (JSON.stringify(session.config) !== JSON.stringify(published)) throw new Error('Published embedding identity differs.');
        return session.embedQuery(query, requestedSignal, () => observe({ kind: 'embedding', executed: true }));
      } }, view => {
        // Check the authoritative view before the retriever creates query vectors.
        assertKnowledgeConfigEmbedding(knowledgeConfig, view.documents.map(document => document.embedding));
        if (issuedView) throw new Error('Publication search issued more than one initial view.');
        issuedView = view;
        onIssuedView?.(view);
      });
    signal.throwIfAborted();
    phase = 'evidence';
    const presented = presentPublishedEvidence(input.scope, observed);
    const hydrated = await hydrateDuplicateDenseEvidence(presented, observed, issuedView, input.scope, pg, signal);
    let evidence = deduplicateParentEvidence(hydrated);
    const candidateStages = observed.candidateStages ? [...observed.candidateStages, createPublicationSelectionStage('parent-dedup', hydrated, evidence)] : undefined;
    let rerank: PublicationRerankDiagnostics | undefined;
    if (reranker) {
      phase = 'rerank';
      if (!issuedView || issuedView.digest !== observed.viewDigest) throw new Error('Publication rerank view is unavailable.');
      await assertPublicationViewCurrent(issuedView, input.scope, pg);
      signal.throwIfAborted();
      const result = await rerankPublicationEvidence(evidence, input.query, topK, reranker, { signal,
        ...(retrievalPolicy?.threshold?.stage === 'rerank' ? { minimumScore: retrievalPolicy.threshold.value } : {}) });
      signal.throwIfAborted();
      await assertPublicationViewCurrent(issuedView, input.scope, pg);
      signal.throwIfAborted();
      evidence = result.evidence;
      rerank = result.diagnostics;
      candidateStages?.push(result.candidateStage);
    } else {
      candidateStages?.push(createPublicationCandidateStage('rerank', 'disabled', 'provider-relevance', []));
    }
    for (const stage of candidateStages ?? []) observe({ kind: 'stage', name: stage.stage, state: stage.status,
      elapsedMs: null, inputCount: stage.totalCount, outputCount: stage.retainedCount });
    return { evidence, diagnostics: { status: 'published-view' as const, mode: 'unified' as const, viewDigest: observed.viewDigest,
      knowledgeConfig: knowledgeConfigIdentity(knowledgeConfig),
      ...(rerank ? { rerank } : {}),
      ...(candidateStages ? { candidateStages } : {}),
      ...(metadataFilter.length?{metadataFilterDigest:publicationMetadataFilterDigest(metadataFilter,metadataFields),metadataFilterCount:metadataFilter.length}:{}),
      ...(retrievalPolicy ? { retrievalPolicy, policyDigest: 'sha256:' + createHash('sha256').update(JSON.stringify(['publication-retrieval/v1',retrievalPolicy])).digest('hex') } : {}),
      denseCandidateCount: observed.documents.reduce((sum, item) => sum + item.dense.length, 0),
      lexicalCandidateCount: observed.documents.reduce((sum, item) => sum + item.lexical.length, 0) } };
    } catch (error) { lease?.invalidate(); throw error; }
    finally {
      // A cancelled HTTP caller can stop waiting before provider work settles.
      // Keep its lease until that work ends so other requests are not disrupted.
      lease?.release();
    }
  })();
  try { return await abortable(work, signal); }
  catch (error) { lease?.invalidate(); if (error instanceof PublicationRetrievalPolicyError || error instanceof PublicationLexicalProfileUnavailableError || error instanceof KnowledgeConfigError || error instanceof RequestValidationError) throw error;
    throw new PublicationSearchUnavailableError(error, phase); }
  finally { observationOpen = false; signal.removeEventListener('abort', interrupted); }
}

function readerOnlyPrivileges(value: unknown): boolean {
  const privileges = record(value);
  if (!['cluster', 'global', 'applications', 'run_as'].every(key => Array.isArray(privileges[key]) && privileges[key].length === 0)
    || !Array.isArray(privileges.indices) || privileges.indices.length < 1) return false;
  return privileges.indices.every(item => {
    const index = record(item);
    return Array.isArray(index.names) && index.names.length > 0 && index.names.every(name => ['codex-generation-seal-*', 'rag-publication-*'].includes(String(name)))
      && Array.isArray(index.privileges) && index.privileges.includes('read')
      && index.privileges.every(privilege => ['read', 'view_index_metadata'].includes(String(privilege)));
  });
}

function presentPublishedEvidence(scope: RagRetrievalScope, result: Awaited<ReturnType<typeof retrievePublicationCorpus>>): RagEvidence[] {
  return result.ranking.map(rank => {
    const document = result.documents.find(item => item.documentId === rank.documentId && item.generation === rank.generation);
    const lexical = document?.lexical.find(item => item.document.chunk_id === rank.chunkId)?.document;
    const dense = document?.dense.find(item => item.id === rank.chunkId);
    if (!document || !lexical && !dense) throw new Error('Ranked publication evidence is unavailable.');
    const row = record(dense);
    const content = lexical?.content ?? row.content;
    const version = lexical?.document_version ?? row.document_version;
    const trust = lexical?.trust_level ?? row.trust_level;
    if (typeof content !== 'string' || typeof version !== 'string' || typeof trust !== 'string'
      || !scope.allowedTrustLevels.includes(trust as RagTrustLevel)) throw new Error('Ranked publication evidence is unavailable.');
    const chunkIndex = Number(row.chunk_index ?? record(lexical?.metadata).chunkIndex);
    const source = lexical?.source ?? document.sources.find(item => item.chunkId === rank.chunkId)?.source ?? document.originalName ?? document.documentId;
    const metadata = { ...(lexical?.metadata ?? {}) };
    delete metadata.retrievalStages;
    return { id: rank.chunkId, tenantId: scope.tenantId, corpusId: scope.corpusId, documentId: rank.documentId,
      documentVersion: version, content, source, ...(lexical?.page == null ? {} : { page: lexical.page }),
      trustLevel: trust as RagTrustLevel, laneId: 'document-search', retrievalScore: rank.score,
      metadata: { ...metadata, ...(Number.isSafeInteger(chunkIndex) && chunkIndex >= 0 ? { chunkIndex } : {}),
        publicationGeneration: rank.generation, denseMatch: rank.stages ? rank.denseRank !== undefined : Boolean(dense),
        lexicalMatch: rank.stages ? rank.lexicalRank !== undefined : Boolean(lexical), ...(rank.stages ? {retrievalStages:rank.stages} : {}) } };
  });
}

/** Milvus returns parent bodies but no metadata. Only repeated ranked bodies
 * need an on-demand, manifest-verified read to establish their parent identity. */
async function hydrateDuplicateDenseEvidence(evidence: RagEvidence[],
  result: Awaited<ReturnType<typeof retrievePublicationCorpus>>, view: PublicationView | undefined,
  scope: RagRetrievalScope, client: Parameters<typeof readPublicationChunk>[4], signal: AbortSignal): Promise<RagEvidence[]> {
  const groups = new Map<string, number[]>();
  for (let index = 0; index < evidence.length; index++) {
    const item = evidence[index];
    const key = JSON.stringify([item.documentId, item.documentVersion, item.metadata?.publicationGeneration,
      item.trustLevel, createHash('sha256').update(item.content, 'utf8').digest('hex')]);
    const group = groups.get(key) ?? [];
    group.push(index);
    groups.set(key, group);
  }
  const candidates = [...groups.values()].filter(group => group.length > 1).flat().filter(index => {
    const rank = result.ranking[index];
    const document = result.documents.find(item => item.documentId === rank.documentId && item.generation === rank.generation);
    const lexical = document?.lexical.find(item => item.document.chunk_id === rank.chunkId)?.document;
    return !lexical || !lexical.metadata || typeof lexical.metadata !== 'object' || Array.isArray(lexical.metadata);
  }).sort((left, right) => left - right);
  if (!candidates.length) return evidence;
  if (candidates.length > 50 || !view || view.digest !== result.viewDigest) {
    throw new Error('Publication parent metadata exceeds its read budget or has no matching issued view.');
  }
  // Resolve all identities before starting any IO. Provider rows cannot choose
  // a different document, generation, version or chunk index for hydration.
  const selected = candidates.map(index => {
    const item = evidence[index], rank = result.ranking[index];
    const document = view.documents.find(entry => entry.documentId === rank.documentId && entry.generation === rank.generation
      && entry.contentVersion === item.documentVersion);
    const chunk = document?.sourceChunks.find(entry => entry.id === rank.chunkId);
    if (!chunk || !Number.isSafeInteger(chunk.chunkIndex) || chunk.chunkIndex < 0
      || item.metadata?.chunkIndex !== undefined && item.metadata.chunkIndex !== chunk.chunkIndex) {
      throw new Error('Publication parent metadata has no matching issued chunk.');
    }
    return { index, documentId: rank.documentId, chunkIndex: chunk.chunkIndex };
  });
  const hydrated = [...evidence];
  for (const candidate of selected) {
    signal.throwIfAborted();
    const verified = await readPublicationChunk(view, candidate.documentId, candidate.chunkIndex, scope, client);
    signal.throwIfAborted();
    const item = evidence[candidate.index];
    if (verified.content !== item.content) throw new Error('Publication parent metadata body differs from ranked evidence.');
    const metadata = { ...verified.metadata };
    delete metadata.retrievalStages;
    hydrated[candidate.index] = { ...item, metadata: { ...metadata, ...item.metadata, chunkIndex: candidate.chunkIndex } };
  }
  signal.throwIfAborted();
  await assertPublicationViewCurrent(view, scope, client);
  signal.throwIfAborted();
  return hydrated;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('Publication search cancelled or timed out.'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]);
  } finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
}
