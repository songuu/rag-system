import { NextRequest, NextResponse } from 'next/server';
import {
  adaptMilvusSearchResultsToEvidence,
  type RagEvidence,
} from '@/lib/rag';
import {
  matchesDocumentFileType,
  parseDocumentSearchRequest,
  presentDocumentSearchEvidence,
} from '@/lib/documents/document-search-contract';
import { applyDocumentTypeToMilvusOptions, DocumentTypeFilterUnavailableError, listDocumentIdsForFileType } from '@/lib/documents/document-type-filter';
import { getElasticsearchClient } from '@/lib/elasticsearch/client';
import {
  assertElasticsearchConfigured,
  getElasticsearchRuntimeConfig,
} from '@/lib/elasticsearch/config';
import { searchElasticsearchLexical } from '@/lib/elasticsearch/lexical-index';
import { getEmbeddingConfigSummary } from '@/lib/embedding-config';
import { hydrateEmbeddingIndex } from '@/lib/embedding-index-persistence';
import { getMilvusInstance, type MilvusConfig } from '@/lib/milvus-client';
import { getMilvusConnectionConfig } from '@/lib/milvus-config';
import { retrieveMilvusElasticsearch } from '@/lib/rag/retrieval/milvus-elasticsearch-fusion';
import {
  isVectorBackendDisabled,
  VECTOR_BACKEND_DISABLED_CODE,
  VECTOR_BACKEND_DISABLED_MESSAGE,
} from '@/lib/rag/vector-backend';
import { assertVectorSearchReady, VectorIndexBuildingError } from '@/lib/rag/vector-ingest-state';
import { redactErrorForLog } from '@/lib/security/error-redaction';
import { getUnifiedPublicationWriteBlock } from '@/lib/security/unified-publication-write-guard';
import { PublicationRetrievalPolicyError, PublicationLexicalProfileUnavailableError, parsePublicationRetrievalPolicy, resolvePublicationRetrievalPolicy } from '@/lib/documents/publication-retrieval-policy';
import { resolveKnowledgeConfig, knowledgeConfigIdentity, assertKnowledgeConfigPrecondition } from '@/lib/knowledge/config-resolver';
import { KnowledgeConfigError } from '@/lib/knowledge/config-store';
import { admitSearchRetrievalRecord, type SearchRetrievalRecordExecution, type RetrievalRecordScheduleState } from '@/lib/documents/retrieval-record-runtime';
import { retrievalRecordsEnabled } from '@/lib/documents/retrieval-record';
import type { PublicationSearchObservation } from '@/lib/documents/publication-search-runtime';
import {
  REQUEST_LIMITS,
  RequestValidationError,
  readJsonObjectWithLimit,
} from '@/lib/security/request-validation';
import {
  RagSecurityError,
  resolveRagSecurityContext,
  assertCapability,
  type RagSecurityContext,
} from '@/lib/security/request-context';
import {
  buildScopedMilvusSearchOptions,
  createRetrievalScope,
  type RagRetrievalScope,
} from '@/lib/security/retrieval-scope';
import {
  generateQueryEmbedding,
  selectModelForCollection,
} from '@/lib/vectorization-utils';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const requestId = resolveRequestId(request);
  const startedAt = Date.now();
  const executionState: { current: SearchRetrievalRecordExecution | null } = { current: null };
  let resultCount: number | null = null;
  let failureCode: 'SEARCH_FAILED' | 'SEARCH_CONFIGURATION_UNAVAILABLE' | 'SEARCH_REJECTED' = 'SEARCH_FAILED';
  const cancelled = () => executionState.current?.observe({ kind: 'interruption', reason: 'cancelled' });
  request.signal.addEventListener('abort', cancelled, { once: true });
  let response: NextResponse;
  try {
    response = await executeDocumentSearch(request, requestId, startedAt, {
      authorized(context) {
        try {
          executionState.current = admitSearchRetrievalRecord({ authorization: { actorId: context.actorId, tenantId: context.tenantId,
            corpusId: context.corpusId, role: context.role, accessMode: context.accessMode, requestId: context.requestId,
            ...(context.apiCredentialId ? { apiCredentialId: context.apiCredentialId } : {}) }, correlationRequestId: requestId, startedAt });
          if (request.signal.aborted) cancelled();
        } catch { /* Optional history cannot reject an authorized search. */ }
      },
      configured(identity) { executionState.current?.setConfig(identity); },
      observed(value) { executionState.current?.observe(value); },
      succeeded(count) { resultCount = count; },
      configurationFailed() { failureCode = 'SEARCH_CONFIGURATION_UNAVAILABLE'; },
    });
  } finally { request.signal.removeEventListener('abort', cancelled); }
  let recordState: RetrievalRecordScheduleState = { state: retrievalRecordsEnabled(process.env) ? 'unavailable' : 'disabled' };
  const execution = executionState.current;
  try { if (execution) recordState = execution.seal({ succeeded: response.ok, resultCount,
    failureCode: response.status < 500 && !response.ok ? 'SEARCH_REJECTED' : failureCode }); }
  catch { recordState = { state: 'unavailable', ...(execution ? { executionId: execution.executionId } : {}) }; }
  response.headers.set('x-rag-retrieval-record-state', recordState.state);
  if (recordState.executionId) response.headers.set('x-rag-retrieval-execution-id', recordState.executionId);
  return response;
}

interface SearchRecordHooks {
  authorized(context: RagSecurityContext): void;
  configured(identity: { source: 'active' | 'legacy'; revision: string | null; configDigest: string; indexFingerprint: string }): void;
  observed(value: PublicationSearchObservation): void;
  succeeded(count: number): void;
  configurationFailed(): void;
}

async function executeDocumentSearch(request: NextRequest, requestId: string, startedAt: number, records: SearchRecordHooks): Promise<NextResponse> {
  try {
    const raw = await readJsonObjectWithLimit(request, REQUEST_LIMITS.askJsonBytes);
    const searchRequest = parseDocumentSearchRequest(raw);
    const securityContext = await resolveRagSecurityContext(request, {
      capability: 'query',
      requestedCorpusId: typeof raw.corpusId === 'string' ? raw.corpusId : undefined,
      requestIdFactory: () => requestId,
    });
    if (searchRequest.retrievalPolicy) {
      await resolveRagSecurityContext(request, { capability: 'manage-runtime',
        requestedCorpusId: securityContext.corpusId, requestIdFactory: () => requestId });
      if (process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() !== 'active') {
        return failureResponse(422, 'PUBLICATION_TUNING_UNAVAILABLE', '检索调参需要统一发布模式。', requestId);
      }
    }
    records.authorized(securityContext);
    if (getUnifiedPublicationWriteBlock()) {
      if (process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() !== 'active') {
        return failureResponse(503, 'PUBLICATION_READ_UNAVAILABLE', '统一发布检索暂不可用。', requestId);
      }
      // The active branch obtains a single PG-issued view and reads only its
      // exact physical generations. Failure never falls back to legacy data.
      const scope = createRetrievalScope({ tenantId: securityContext.tenantId, corpusId: securityContext.corpusId, enforceIsolation: true });
      const knowledgeConfig = await resolveKnowledgeConfig(scope);
      records.configured(knowledgeConfigIdentity(knowledgeConfig));
      assertKnowledgeConfigPrecondition(knowledgeConfig, request.headers.get('x-rag-knowledge-config-revision'));
      const active = knowledgeConfig.source === 'active' ? knowledgeConfig.config.retrieval : null;
      if (active && ((raw.topK !== undefined && raw.topK !== active.topK)
        || (raw.strategy !== undefined && raw.strategy !== active.strategy)
        || (raw.retrieval !== undefined && JSON.stringify(parsePublicationRetrievalPolicy(raw.retrieval, active.topK)) !== JSON.stringify(active.policy)))) {
        throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
      }
      const effective = active ? { ...searchRequest, topK: active.topK, strategy: active.strategy, retrievalPolicy: active.policy } : searchRequest;
      const { searchPublishedDocuments } = await import('@/lib/documents/publication-search-runtime');
      const result = await searchPublishedDocuments({ ...effective, signal: request.signal, scope, knowledgeConfig, security:securityContext,
        onObservation: records.observed });
      records.succeeded(result.evidence.length);
      return NextResponse.json({ success: true, query: searchRequest.query, strategy: effective.strategy,
        knowledgeConfig: knowledgeConfigIdentity(knowledgeConfig),
        results: presentDocumentSearchEvidence(result.evidence, true), count: result.evidence.length,
        diagnostics: result.diagnostics, elapsedMs: Date.now() - startedAt, requestId },
      { headers: { 'Cache-Control': 'no-store' } });
    }
    if(searchRequest.metadataFilter!==undefined){
      return failureResponse(422,'METADATA_FILTER_UNSUPPORTED','元数据过滤需要统一发布模式。',requestId);
    }
    if (isVectorBackendDisabled()) {
      return failureResponse(503, VECTOR_BACKEND_DISABLED_CODE, VECTOR_BACKEND_DISABLED_MESSAGE, requestId);
    }
    assertVectorSearchReady();
    const scope = createRetrievalScope({
      tenantId: securityContext.tenantId,
      corpusId: securityContext.corpusId,
      enforceIsolation: securityContext.enforceIsolation,
    });
    const elasticsearchConfig = getElasticsearchRuntimeConfig();
    assertElasticsearchConfigured(elasticsearchConfig);
    if (searchRequest.strategy === 'keyword' && elasticsearchConfig.mode === 'off') {
      return failureResponse(
        503,
        'ELASTICSEARCH_DISABLED',
        '关键词搜索需要启用 Elasticsearch。',
        requestId
      );
    }

    const fileTypeDocumentIds = searchRequest.fileType
      ? await listDocumentIdsForFileType(scope, searchRequest.fileType, { documentId: searchRequest.documentId })
      : undefined;
    const candidateLimit = Math.min(100, Math.max(searchRequest.topK, searchRequest.topK * 4));
    const retrieveDense = () => retrieveDenseEvidence({
      query: searchRequest.query,
      topK: candidateLimit,
      documentId: searchRequest.documentId,
      fileTypeDocumentIds,
      scope,
      signal: request.signal,
    });
    const retrieveLexical = () => retrieveLexicalEvidence({
      query: searchRequest.query,
      topK: candidateLimit,
      documentId: searchRequest.documentId,
      fileTypeDocumentIds,
      scope,
      signal: request.signal,
    });

    let evidence: RagEvidence[];
    let diagnostics: {
      status: string;
      mode: string;
      denseCandidateCount: number;
      lexicalCandidateCount: number;
      fusedCandidateCount?: number;
      failureCode?: string;
    };
    if (searchRequest.strategy === 'semantic') {
      evidence = await retrieveDense();
      diagnostics = {
        status: 'dense-only',
        mode: elasticsearchConfig.mode,
        denseCandidateCount: evidence.length,
        lexicalCandidateCount: 0,
      };
    } else if (searchRequest.strategy === 'keyword') {
      evidence = await retrieveLexical();
      diagnostics = {
        status: 'lexical-only',
        mode: elasticsearchConfig.mode,
        denseCandidateCount: 0,
        lexicalCandidateCount: evidence.length,
      };
    } else {
      const fused = await retrieveMilvusElasticsearch({
        mode: elasticsearchConfig.mode,
        topK: candidateLimit,
        laneId: 'document-search',
        rankConstant: elasticsearchConfig.rrfRankConstant,
        retrieveDense,
        retrieveLexical,
      });
      evidence = fused.evidence;
      diagnostics = fused.diagnostics;
    }

    const filtered = evidence
      .filter(item => matchesDocumentFileType(item, searchRequest.fileType))
      .slice(0, searchRequest.topK);
    return NextResponse.json({
      success: true,
      query: searchRequest.query,
      strategy: searchRequest.strategy,
      results: presentDocumentSearchEvidence(filtered),
      count: filtered.length,
      diagnostics,
      elapsedMs: Date.now() - startedAt,
      requestId,
    });
  } catch (error) {
    if (error instanceof KnowledgeConfigError && error.status >= 500) records.configurationFailed();
    if (error instanceof KnowledgeConfigError || error instanceof RequestValidationError) return failureResponse(error.status, error.code, error.message, requestId, {'Cache-Control':'no-store'});
    console.error(`[Document Search API] requestId=${requestId}`, redactErrorForLog(error));
    if (error instanceof RagSecurityError) {
      return NextResponse.json({ success: false, ...error.toResponseBody() }, { status: error.status });
    }
    if (error instanceof PublicationRetrievalPolicyError) {
      return failureResponse(error.status, error.code, '检索参数无效或评分阶段尚未支持。', requestId, { 'Cache-Control': 'no-store' });
    }
    if (error instanceof PublicationLexicalProfileUnavailableError) {
      return failureResponse(error.status, error.code, '当前发布版本没有中文分词子字段，请先构建新代际。', requestId, {'Cache-Control':'no-store'});
    }
    if (error instanceof VectorIndexBuildingError) {
      return failureResponse(error.status, error.code, error.message, requestId, {
        'Retry-After': String(error.retryAfterSeconds),
      });
    }
    if (error instanceof DocumentTypeFilterUnavailableError) {
      return failureResponse(error.status, error.code, error.message, requestId);
    }
    if (error && typeof error === 'object' && 'code' in error && error.code === 'PUBLICATION_READ_UNAVAILABLE') {
      return failureResponse(503, 'PUBLICATION_READ_UNAVAILABLE', '统一发布检索暂不可用。', requestId, { 'Cache-Control': 'no-store' });
    }
    if (error instanceof Error && error.message.startsWith('Document search')) {
      return failureResponse(400, 'INVALID_DOCUMENT_SEARCH', error.message, requestId);
    }
    return failureResponse(500, 'DOCUMENT_SEARCH_FAILED', '文档搜索暂不可用。', requestId);
  }
}

/** Read-only capability discovery; contains no backend coordinates or credentials. */
export async function GET(request: NextRequest) {
  const requestId = resolveRequestId(request);
  try {
    const context = await resolveRagSecurityContext(request, { capability: 'query', requestIdFactory: () => requestId });
    const unified = process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() === 'active';
    const knowledgeConfig = unified ? await resolveKnowledgeConfig({ tenantId: context.tenantId, corpusId: context.corpusId }) : null;
    if (knowledgeConfig) assertKnowledgeConfigPrecondition(knowledgeConfig, request.headers.get('x-rag-knowledge-config-revision'));
    const active = knowledgeConfig?.source === 'active' ? knowledgeConfig.config.retrieval : null;
    let canTune = false;
    if (unified && !active) {
      try { assertCapability(context, 'manage-runtime'); canTune = true; }
      catch (error) { if (!(error instanceof RagSecurityError)) throw error; }
    }
    return NextResponse.json({ success: true, unified,
      canTune,
      ...(unified ? { policy: active?.policy ?? resolvePublicationRetrievalPolicy(process.env, 1) ?? parsePublicationRetrievalPolicy({}, 12),
        topK: active?.topK ?? 12, strategy: active?.strategy ?? 'hybrid',
        ...(knowledgeConfig ? { knowledgeConfig: knowledgeConfigIdentity(knowledgeConfig) } : {}) } : {}) },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof KnowledgeConfigError || error instanceof RequestValidationError) return failureResponse(error.status, error.code, error.message, requestId, {'Cache-Control':'no-store'});
    if (error instanceof RagSecurityError) return NextResponse.json({success:false,...error.toResponseBody()}, {status:error.status,headers:{'Cache-Control':'no-store'}});
    return failureResponse(503, 'PUBLICATION_CONFIGURATION_UNAVAILABLE', '检索配置暂不可用。', requestId, {'Cache-Control':'no-store'});
  }
}

async function retrieveDenseEvidence(input: {
  query: string;
  topK: number;
  documentId?: string;
  fileTypeDocumentIds?: string[];
  scope: RagRetrievalScope;
  signal?: AbortSignal;
}): Promise<RagEvidence[]> {
  await hydrateEmbeddingIndex();
  const config = defaultMilvusConfig();
  const milvus = getMilvusInstance(config);
  await milvus.connect();
  await milvus.initializeCollection();
  const dimension = milvus.getConfig().embeddingDimension;
  const embeddingModel = selectModelForCollection(
    dimension,
    getEmbeddingConfigSummary().model
  );
  const embedding = await generateQueryEmbedding(input.query, embeddingModel, {
    signal: input.signal,
  });
  const options = applyDocumentTypeToMilvusOptions(
    buildScopedMilvusSearchOptions(input.scope, { threshold: 0 }), input.fileTypeDocumentIds
  );
  if (input.documentId) {
    options.filter = [options.filter, 'document_id == {documentId}'].filter(Boolean).join(' && ');
    options.exprValues = { ...(options.exprValues ?? {}), documentId: input.documentId };
  }
  const results = await milvus.search(embedding, input.topK, options);
  return adaptMilvusSearchResultsToEvidence(results, {
    laneId: 'document-search',
    scope: input.scope,
  });
}

async function retrieveLexicalEvidence(input: {
  query: string;
  topK: number;
  documentId?: string;
  fileTypeDocumentIds?: string[];
  scope: RagRetrievalScope;
  signal?: AbortSignal;
}): Promise<RagEvidence[]> {
  const config = getElasticsearchRuntimeConfig();
  const client = await getElasticsearchClient(config);
  if (!client) throw Object.assign(new Error('Elasticsearch lexical retrieval is disabled.'), {
    code: 'ELASTICSEARCH_DISABLED',
  });
  return searchElasticsearchLexical({
    client,
    indexName: config.indexName,
    query: input.query,
    topK: input.topK,
    laneId: 'document-search',
    scope: input.scope,
    signal: input.signal,
    documentId: input.documentId,
    documentIds: input.fileTypeDocumentIds,
    includeHighlights: true,
  });
}

function defaultMilvusConfig(): MilvusConfig {
  const config = getMilvusConnectionConfig();
  return {
    address: config.address,
    collectionName: config.defaultCollection,
    embeddingDimension: config.defaultDimension,
    indexType: config.defaultIndexType,
    metricType: config.defaultMetricType,
    token: config.token,
    ssl: config.ssl,
  };
}

function failureResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
  headers?: HeadersInit
) {
  return NextResponse.json({
    success: false,
    error: { code, message },
    requestId,
  }, { status, headers });
}

function resolveRequestId(request: NextRequest): string {
  const supplied = request.headers.get('x-request-id')?.trim();
  return supplied && supplied.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(supplied)
    ? supplied
    : crypto.randomUUID();
}
