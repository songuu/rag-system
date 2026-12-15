import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import type { DataSourceType } from '@/lib/document-pipeline';

type DocumentPipelineModule = typeof import('@/lib/document-pipeline');
let cachedPipelineModule: DocumentPipelineModule | null = null;

async function loadDocumentPipelineModule(): Promise<DocumentPipelineModule> {
  cachedPipelineModule ??= await import('@/lib/document-pipeline');
  return cachedPipelineModule;
}
import { getMilvusConnectionConfig } from '@/lib/milvus-config';
import { hydrateEmbeddingIndex } from '@/lib/embedding-index-persistence';
import {
  REQUEST_LIMITS,
  RequestValidationError,
  publicErrorPayload,
  readJsonObjectWithLimit,
  validateBatchItems,
  validateChunking,
  validateEmbeddingModelSelection,
  resolveRuntimeEmbeddingModel,
  resolveRuntimeEmbeddingProvider,
  validateExternalUrlInput,
  validatePipelineText,
  validateUploadedFiles,
} from '@/lib/security/request-validation';
import {
  RagSecurityError,
  resolveRagSecurityContext,
} from '@/lib/security/request-context';
import {
  createRetrievalScope,
  stampDocumentScope,
} from '@/lib/security/retrieval-scope';
import { redactErrorForLog } from '@/lib/security/error-redaction';
import { toPublicMilvusConfig } from '@/lib/security/public-config';
import { recordPipelineDocumentIfConfigured } from '@/lib/persistence/postgres-pipeline-store';
import {
  enqueueKnowledgeGraphBuildAfterVectorization,
  KnowledgeGraphAutoBuildEnqueueError,
} from '@/lib/knowledge-graph/auto-build';
import type { JsonValue } from '@/lib/persistence/types';
import {
  isVectorBackendDisabled,
  VECTOR_BACKEND_DISABLED_CODE,
  VECTOR_BACKEND_DISABLED_MESSAGE,
} from '@/lib/rag/vector-backend';
import {
  beginVectorIngest,
  getVectorIngestSnapshot,
  VectorIngestBusyError,
  type VectorIngestLease,
} from '@/lib/rag/vector-ingest-state';
import { EmbeddingOutputValidationError } from '@/lib/embedding-batch';
import { ElasticsearchProjectionOutboxError } from '@/lib/elasticsearch/postgres-outbox-store';
import { EbookParseError } from '@/lib/ebook-parser-error';
import { isSameModel } from '@/lib/model-selection';
import { PublicationIngestUnavailableError, resolvePublicationIngestMode } from '@/lib/documents/publication-ingest';

export const runtime = 'nodejs';

class PostgresIngestReconciliationRequiredError extends Error {
  readonly code = 'POSTGRES_INGEST_RECONCILIATION_REQUIRED';
  readonly status = 503;

  constructor(reconciliationId: string, cause: unknown) {
    super(
      `PostgreSQL ingestion requires reconciliation after the vector write. reconciliationId=${reconciliationId}`,
      { cause }
    );
    this.name = 'PostgresIngestReconciliationRequiredError';
  }
}

// 环境变量配置
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
const PIPELINE_INGEST_ACTIONS = new Set([
  'process-text',
  'process-url',
  'process-youtube',
  'batch-process',
]);

// 获取 Milvus 配置（使用统一配置系统）
function getMilvusConfig() {
  const connConfig = getMilvusConnectionConfig();
  return {
    address: connConfig.address,
    collectionName: connConfig.defaultCollection,
    token: connConfig.token,
    ssl: connConfig.ssl,
  };
}

function getPublicMilvusConfig() {
  const connConfig = getMilvusConnectionConfig();
  return toPublicMilvusConfig(
    connConfig as unknown as Record<string, unknown>,
    { provider: connConfig.provider }
  );
}

// POST: 处理文档
export async function POST(request: NextRequest) {
  const requestId = resolvePublicRequestId(request);
  let ingestLease: VectorIngestLease | undefined;
  try {
    const contentType = request.headers.get('content-type') || '';
    
    // 处理 multipart/form-data (文件上传)
    if (contentType.includes('multipart/form-data')) {
      return handleFileUpload(request, requestId);
    }
    
    // 处理 JSON 请求
    const body = await readJsonObjectWithLimit(request, REQUEST_LIMITS.pipelineJsonBytes);
    const { action, ...params } = body;

    if (typeof action !== 'string') {
      return NextResponse.json({
        success: false,
        error: 'action must be a string',
        code: 'INVALID_ACTION',
        requestId,
      }, { status: 400 });
    }

    const securityContext = await resolveRagSecurityContext(request, {
      capability: 'ingest',
      requestedCorpusId: typeof params.corpusId === 'string' ? params.corpusId : undefined,
      requestIdFactory: () => requestId,
    });
    if (isVectorBackendDisabled()) {
      throw new RequestValidationError(
        VECTOR_BACKEND_DISABLED_CODE,
        VECTOR_BACKEND_DISABLED_MESSAGE,
        503
      );
    }
    const retrievalScope = createRetrievalScope({
      tenantId: securityContext.tenantId,
      corpusId: securityContext.corpusId,
      enforceIsolation: securityContext.enforceIsolation,
    });
    const scopeMetadata = stampDocumentScope(
      { createdBy: securityContext.actorId },
      retrievalScope,
      'external'
    );
    if (PIPELINE_INGEST_ACTIONS.has(action)) {
      // Do not let an enabled unified mode silently write through the legacy
      // pipeline while its trusted production publisher is not installed.
        if (resolvePublicationIngestMode() === 'active') throw new PublicationIngestUnavailableError();
      await hydrateEmbeddingIndex();
      ingestLease = beginVectorIngest({
        operationId: requestId,
        collectionName: getMilvusConfig().collectionName,
      });
    }
    
    switch (action) {
      // 处理文本
      case 'process-text': {
        const { text: rawText, source, chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap, embeddingModel } = params;
        const text = validatePipelineText(rawText);
        const sourceName = validateSourceName(source, 'text-input');
        const { chunkSize, chunkOverlap } = validateChunking({ chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap });
        
        console.log(`[Pipeline] process-text with model: ${embeddingModel || resolveRuntimeEmbeddingModel()}`);
        
        // 使用页面选择的模型，如果没有则使用环境变量默认值
        const modelToUse = validatePipelineEmbeddingSelection(embeddingModel);
        
        const { DocumentPipeline } = await loadDocumentPipelineModule();
        const pipeline = new DocumentPipeline({
          chunkSize,
          chunkOverlap,
          embeddingModel: modelToUse,
          ollamaBaseUrl: OLLAMA_BASE_URL,
          milvusConfig: getMilvusConfig(),
        });
        
        const result = await pipeline.processDocument(text, {
          filename: sourceName,
          metadata: scopeMetadata,
          signal: request.signal,
        }, (progress) => ingestLease?.updateStage(progress.stage));
        const persistence = await persistPipelineResult({
          securityContext,
          result,
          originalName: sourceName,
          contentType: 'text/plain; charset=utf-8',
          sourceKind: 'text',
          source: text,
        });
        
        return NextResponse.json({
          success: true,
          ...result,
          embeddingModel: modelToUse,
          ...(persistence.postgresAssetId
            ? { postgresAssetId: persistence.postgresAssetId }
            : {}),
          ...(persistence.graphBuild.enabled
            ? { graphBuild: persistence.graphBuild.job }
            : {}),
        });
      }
      
      // 处理 URL
      case 'process-url': {
        const { url: rawUrl, chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap, embeddingModel } = params;
        const url = validateExternalUrlInput(rawUrl);
        const { chunkSize, chunkOverlap } = validateChunking({ chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap });
        
        console.log(`[Pipeline] process-url with model: ${embeddingModel || resolveRuntimeEmbeddingModel()}`);
        
        // 使用页面选择的模型，如果没有则使用环境变量默认值
        const modelToUse = validatePipelineEmbeddingSelection(embeddingModel);
        
        const { DocumentPipeline } = await loadDocumentPipelineModule();
        const pipeline = new DocumentPipeline({
          chunkSize,
          chunkOverlap,
          embeddingModel: modelToUse,
          ollamaBaseUrl: OLLAMA_BASE_URL,
          milvusConfig: getMilvusConfig(),
        });
        
        const result = await pipeline.processDocument(url, {
          metadata: scopeMetadata,
          signal: request.signal,
        }, (progress) => ingestLease?.updateStage(progress.stage));
        const persistence = await persistPipelineResult({
          securityContext,
          result,
          originalName: url,
          contentType: 'text/uri-list',
          sourceKind: 'url',
        });
        
        return NextResponse.json({
          success: true,
          ...result,
          embeddingModel: modelToUse,
          ...(persistence.postgresAssetId
            ? { postgresAssetId: persistence.postgresAssetId }
            : {}),
          ...(persistence.graphBuild.enabled
            ? { graphBuild: persistence.graphBuild.job }
            : {}),
        });
      }
      
      // 处理 YouTube
      case 'process-youtube': {
        const { videoUrl: rawVideoUrl, chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap, embeddingModel } = params;
        const videoUrl = validateExternalUrlInput(rawVideoUrl, 'videoUrl');
        const { chunkSize, chunkOverlap } = validateChunking({ chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap });
        
        console.log(`[Pipeline] process-youtube with model: ${embeddingModel || resolveRuntimeEmbeddingModel()}`);
        
        // 使用页面选择的模型，如果没有则使用环境变量默认值
        const modelToUse = validatePipelineEmbeddingSelection(embeddingModel);
        
        const { DocumentPipeline } = await loadDocumentPipelineModule();
        const pipeline = new DocumentPipeline({
          chunkSize,
          chunkOverlap,
          embeddingModel: modelToUse,
          ollamaBaseUrl: OLLAMA_BASE_URL,
          milvusConfig: getMilvusConfig(),
        });
        
        const result = await pipeline.processDocument(videoUrl, {
          type: 'youtube',
          metadata: scopeMetadata,
          signal: request.signal,
        }, (progress) => ingestLease?.updateStage(progress.stage));
        const persistence = await persistPipelineResult({
          securityContext,
          result,
          originalName: videoUrl,
          contentType: 'text/uri-list',
          sourceKind: 'youtube',
        });
        
        return NextResponse.json({
          success: true,
          ...result,
          embeddingModel: modelToUse,
          ...(persistence.postgresAssetId
            ? { postgresAssetId: persistence.postgresAssetId }
            : {}),
          ...(persistence.graphBuild.enabled
            ? { graphBuild: persistence.graphBuild.job }
            : {}),
        });
      }
      
      // 预览分块（不存储）
      case 'preview-chunks': {
        const { text: rawText, source, chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap } = params;
        const text = validatePipelineText(rawText);
        const sourceName = validateSourceName(source, 'preview');
        const { chunkSize, chunkOverlap } = validateChunking({ chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap });
        
        const { loadDocument, splitDocument } = await loadDocumentPipelineModule();
        const document = await loadDocument(text, { filename: sourceName });
        const chunks = await splitDocument(document, {
          chunkSize,
          chunkOverlap,
        });
        
        return NextResponse.json({
          success: true,
          totalChunks: chunks.length,
          averageChunkSize: Math.round(chunks.reduce((sum, c) => sum + c.content.length, 0) / chunks.length),
          chunks: chunks.map((chunk, i) => ({
            index: i,
            content: chunk.content,
            length: chunk.content.length,
          })),
        });
      }
      
      // 批量处理
      case 'batch-process': {
        const { items: rawItems, chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap, embeddingModel } = params;
        const items = validateBatchItems(rawItems);
        const { chunkSize, chunkOverlap } = validateChunking({ chunkSize: rawChunkSize, chunkOverlap: rawChunkOverlap });
        
        console.log(`[Pipeline] batch-process with model: ${embeddingModel || resolveRuntimeEmbeddingModel()}`);
        
        // 使用页面选择的模型，如果没有则使用环境变量默认值
        const modelToUse = validatePipelineEmbeddingSelection(embeddingModel);
        
        const { DocumentPipeline } = await loadDocumentPipelineModule();
        const pipeline = new DocumentPipeline({
          chunkSize,
          chunkOverlap,
          embeddingModel: modelToUse,
          ollamaBaseUrl: OLLAMA_BASE_URL,
          milvusConfig: getMilvusConfig(),
        });
        
        const inputs = items.map((item) => {
          const input = [item.content, item.url, item.text].find(
            (value): value is string => typeof value === 'string' && value.trim().length > 0
          )!;
          return {
            input,
            type: validateDataSourceType(item.type),
            filename: typeof item.filename === 'string'
              ? validateSourceName(item.filename, 'document')
              : typeof item.source === 'string'
                ? validateSourceName(item.source, 'document')
                : undefined,
            metadata: scopeMetadata,
            signal: request.signal,
          };
        });
        
        const results = await pipeline.processDocuments(
          inputs,
          (progress) => ingestLease?.updateStage(progress.stage)
        );

        for (let index = 0; index < results.length; index += 1) {
          const result = results[index];
          if (!result.success) continue;
          const item = items[index];
          const input = inputs[index];
          const sourceKind = input.type ?? 'text';
          const persistence = await persistPipelineResult({
            securityContext,
            result,
            originalName: input.filename ?? `batch-document-${index + 1}`,
            contentType: sourceKind === 'url' || sourceKind === 'youtube'
              ? 'text/uri-list'
              : 'text/plain; charset=utf-8',
            sourceKind,
            source: sourceKind === 'url' || sourceKind === 'youtube'
              ? undefined
              : [item.content, item.text].find((value): value is string => typeof value === 'string'),
          });
          if (persistence.postgresAssetId) {
            Object.assign(result, { postgresAssetId: persistence.postgresAssetId });
          }
          if (persistence.graphBuild.enabled) {
            Object.assign(result, { graphBuild: persistence.graphBuild.job });
          }
        }
        
        const successCount = results.filter(r => r.success).length;
        const totalChunks = results.reduce((sum, r) => sum + r.chunks, 0);
        
        return NextResponse.json({
          success: true,
          processed: results.length,
          successful: successCount,
          failed: results.length - successCount,
          totalChunks,
          results: results.map((result) => result.success
            ? result
            : { ...result, error: 'Document processing failed' }),
          embeddingModel: modelToUse,
        });
      }
      
      default:
        return NextResponse.json({
          success: false,
          error: 'Unknown action',
          code: 'UNKNOWN_ACTION',
          requestId,
        }, { status: 400 });
    }
  } catch (error) {
    ingestLease?.fail(error);
    console.error(`[Pipeline API] requestId=${requestId}`, redactErrorForLog(error));
    const mapped = mapPipelineError(error, 'PIPELINE_INTERNAL_ERROR', '文档处理失败', requestId);
    return NextResponse.json({
      success: false,
      error: mapped.body.error.message,
      code: mapped.body.error.code,
      requestId,
    }, {
      status: mapped.status,
      headers: error instanceof VectorIngestBusyError
        ? { 'Retry-After': String(error.retryAfterSeconds) }
        : undefined,
    });
  } finally {
    ingestLease?.release();
  }
}

function validatePipelineEmbeddingSelection(value: unknown): string {
  const activeModel = resolveRuntimeEmbeddingModel();
  const requestedModel = validateEmbeddingModelSelection(value);
  // Uploads must stay in the collection's embedding space. Only the explicit
  // model-switch/reindex workflow may publish a different model and collection.
  if (!isSameModel(requestedModel, activeModel, resolveRuntimeEmbeddingProvider())) {
    throw new RequestValidationError(
      'EMBEDDING_MODEL_REQUIRES_REINDEX',
      '上传模型与当前知识库不一致，请刷新页面使用当前模型；切换嵌入模型需要重建索引。',
      409
    );
  }
  return activeModel;
}

function validateSourceName(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\u0000-\u001f]/.test(value)) {
    throw new RequestValidationError('INVALID_SOURCE_NAME', 'Invalid document source name.', 400);
  }
  return value.trim();
}

function validateDataSourceType(value: unknown): DataSourceType | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const supported: DataSourceType[] = [
    'text', 'pdf', 'docx', 'xlsx', 'csv', 'json', 'markdown', 'epub', 'mobi', 'url', 'youtube', 'raw',
  ];
  if (typeof value !== 'string' || !supported.includes(value as DataSourceType)) {
    throw new RequestValidationError('UNSUPPORTED_SOURCE_TYPE', 'Unsupported document source type.', 400);
  }
  return value as DataSourceType;
}

function mapPipelineError(
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  requestId: string
) {
  if (error instanceof PublicationIngestUnavailableError) {
    return { status: error.status, body: { error: { code: error.code, message: error.message }, requestId } };
  }
  if (error instanceof EbookParseError) {
    return {
      status: error.status,
      body: { error: { code: error.code, message: error.message }, requestId },
    };
  }
  if (error instanceof RagSecurityError) {
    return {
      status: error.status,
      body: {
        error: { code: error.code, message: error.message },
        requestId: error.requestId,
      },
    };
  }
  if (cachedPipelineModule && error instanceof cachedPipelineModule.MilvusHybridIngestOperationalError) {
    return {
      status: error.status,
      body: {
        error: { code: error.code, message: error.message },
        requestId,
      },
    };
  }
  if (error instanceof PostgresIngestReconciliationRequiredError) {
    return {
      status: error.status,
      body: {
        error: { code: error.code, message: error.message },
        requestId,
      },
    };
  }
  if (error instanceof ElasticsearchProjectionOutboxError) {
    return {
      status: 503,
      body: {
        error: { code: error.code, message: error.message },
        requestId,
      },
    };
  }
  if (error instanceof KnowledgeGraphAutoBuildEnqueueError) {
    return {
      status: error.status,
      body: {
        error: { code: error.code, message: error.message },
        requestId,
      },
    };
  }
  if (error instanceof VectorIngestBusyError) {
    return {
      status: error.status,
      body: {
        error: { code: error.code, message: error.message },
        requestId,
      },
    };
  }
  if (error instanceof EmbeddingOutputValidationError) {
    return {
      status: error.status,
      body: {
        error: {
          code: error.code,
          message: 'Embedding provider returned invalid vectors.',
        },
        requestId,
      },
    };
  }
  return publicErrorPayload(error, fallbackCode, fallbackMessage, requestId);
}

// 处理文件上传
async function handleFileUpload(request: NextRequest, requestId: string) {
  let ingestLease: VectorIngestLease | undefined;
  try {
    const securityContext = await resolveRagSecurityContext(request, {
      capability: 'ingest',
      requestedCorpusId: request.headers.get('x-rag-corpus-id') || undefined,
      requestIdFactory: () => requestId,
    });
      if (resolvePublicationIngestMode() === 'active') throw new PublicationIngestUnavailableError();
      await hydrateEmbeddingIndex();
    if (isVectorBackendDisabled()) {
      throw new RequestValidationError(
        VECTOR_BACKEND_DISABLED_CODE,
        VECTOR_BACKEND_DISABLED_MESSAGE,
        503
      );
    }
    const scopeMetadata = stampDocumentScope(
      { createdBy: securityContext.actorId },
      createRetrievalScope({
        tenantId: securityContext.tenantId,
        corpusId: securityContext.corpusId,
        enforceIsolation: securityContext.enforceIsolation,
      }),
      'external'
    );
    const declaredHeader = request.headers.get('content-length');
    if (
      securityContext.enforceIsolation
      && (!declaredHeader || !/^\d+$/.test(declaredHeader))
    ) {
      throw new RequestValidationError(
        'CONTENT_LENGTH_REQUIRED',
        'A valid Content-Length header is required for multipart uploads.',
        411
      );
    }
    const declaredLength = Number(declaredHeader || 0);
    if (declaredLength > REQUEST_LIMITS.totalFileBytes + 1024 * 1024) {
      throw new RequestValidationError('FILES_TOO_LARGE', 'Multipart request is too large.', 413);
    }
    const formData = await request.formData();
    const files = formData.getAll('files') as File[];
    validateUploadedFiles(files);
    const chunkSizeValue = formData.get('chunkSize');
    const chunkOverlapValue = formData.get('chunkOverlap');
    const { chunkSize, chunkOverlap } = validateChunking({
      chunkSize: typeof chunkSizeValue === 'string' && chunkSizeValue ? Number(chunkSizeValue) : undefined,
      chunkOverlap: typeof chunkOverlapValue === 'string' && chunkOverlapValue ? Number(chunkOverlapValue) : undefined,
    });
    const embeddingModel = formData.get('embeddingModel');
    
    console.log(`[Pipeline] handleFileUpload with model: ${embeddingModel || resolveRuntimeEmbeddingModel()}`);
    
    // 普通上传必须沿用活动索引模型，避免页面缓存配置改变现有索引。
    const modelToUse = validatePipelineEmbeddingSelection(
      typeof embeddingModel === 'string' && embeddingModel ? embeddingModel : undefined
    );
    
    const { DocumentPipeline } = await loadDocumentPipelineModule();
    const pipeline = new DocumentPipeline({
      chunkSize,
      chunkOverlap,
      embeddingModel: modelToUse,
      ollamaBaseUrl: OLLAMA_BASE_URL,
      milvusConfig: getMilvusConfig(),
    });
    ingestLease = beginVectorIngest({
      operationId: requestId,
      collectionName: getMilvusConfig().collectionName,
    });
    
    const results = [];
    
    for (const file of files) {
      const filename = file.name;
      const ext = filename.toLowerCase().split('.').pop();
      let processingStage = 'validation';
      
      try {
        const supportedExtensions = new Set([
          'txt', 'pdf', 'docx', 'xlsx', 'xls', 'csv', 'json', 'md', 'markdown', 'epub', 'mobi',
        ]);
        if (!ext || !supportedExtensions.has(ext)) {
          throw new RequestValidationError(
            'UNSUPPORTED_FILE_TYPE',
            'Unsupported file type.',
            400
          );
        }
        // 根据扩展名确定文件类型
        let type: DataSourceType = 'text';
        if (ext === 'pdf') type = 'pdf';
        else if (ext === 'docx') type = 'docx';
        else if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') type = 'xlsx';
        else if (ext === 'json') type = 'json';
        else if (ext === 'md' || ext === 'markdown') type = 'markdown';
        else if (ext === 'epub' || ext === 'mobi') type = ext;
        
        const buffer = Buffer.from(await file.arrayBuffer());
        processingStage = 'loading';
        
        const result = await pipeline.processDocument(buffer, {
          type,
          filename,
          metadata: scopeMetadata,
          sourceContentType: file.type || 'application/octet-stream',
          signal: request.signal,
        }, (progress) => {
          processingStage = progress.stage;
          ingestLease?.updateStage(progress.stage);
        });
        processingStage = 'persistence';
        const persistence = await persistPipelineResult({
          securityContext,
          result,
          originalName: filename,
          contentType: file.type || 'application/octet-stream',
          sourceKind: type,
          source: buffer,
        });
        
        results.push({
          filename,
          ...result,
          success: true,
          ...(persistence.postgresAssetId
            ? { postgresAssetId: persistence.postgresAssetId }
            : {}),
          ...(persistence.graphBuild.enabled
            ? { graphBuild: persistence.graphBuild.job }
            : {}),
        });
      } catch (error) {
        console.error(`[Pipeline API] file processing failed requestId=${requestId} ${JSON.stringify({
          filename, stage: processingStage, error: redactErrorForLog(error),
        })}`);
        if (
          (cachedPipelineModule && error instanceof cachedPipelineModule.MilvusHybridIngestReconciliationRequiredError)
          || error instanceof ElasticsearchProjectionOutboxError
          || error instanceof PostgresIngestReconciliationRequiredError
          || error instanceof KnowledgeGraphAutoBuildEnqueueError
        ) throw error;
        results.push({
          filename,
          success: false,
          error: error instanceof EbookParseError ? error.message : 'File processing failed',
          code: error instanceof EbookParseError ? error.code : 'FILE_PROCESSING_FAILED',
        });
      }
    }
    
    const successCount = results.filter(r => r.success).length;
    const totalChunks = results.reduce((sum, r) => sum + (('chunks' in r && r.chunks) || 0), 0);
    
    return NextResponse.json({
      success: true,
      processed: results.length,
      successful: successCount,
      failed: results.length - successCount,
      totalChunks,
      results,
      embeddingModel: modelToUse,
    });
  } catch (error) {
    ingestLease?.fail(error);
    console.error(`[Pipeline API] file requestId=${requestId}`, redactErrorForLog(error));
    const mapped = mapPipelineError(error, 'FILE_UPLOAD_FAILED', '文件上传处理失败', requestId);
    return NextResponse.json({
      success: false,
      error: mapped.body.error.message,
      code: mapped.body.error.code,
      requestId,
    }, {
      status: mapped.status,
      headers: error instanceof VectorIngestBusyError
        ? { 'Retry-After': String(error.retryAfterSeconds) }
        : undefined,
    });
  } finally {
    ingestLease?.release();
  }
}

// GET: 获取管道信息
export async function GET(request: NextRequest) {
  const requestId = resolvePublicRequestId(request);
  const { searchParams } = new URL(request.url);
  const action = searchParams.get('action') || 'info';
  
  try {
    await resolveRagSecurityContext(request, {
      capability: 'query',
      requestedCorpusId: searchParams.get('corpusId') || undefined,
      requestIdFactory: () => requestId,
    });
    if (isVectorBackendDisabled()) {
      throw new RequestValidationError(
        VECTOR_BACKEND_DISABLED_CODE,
        VECTOR_BACKEND_DISABLED_MESSAGE,
        503
      );
    }
    switch (action) {
      case 'info': {
        await hydrateEmbeddingIndex();
        return NextResponse.json({
          success: true,
          pipeline: {
            name: 'Document Processing Pipeline',
            version: '1.1.0',
            supportedFormats: [
              { type: 'text', extensions: ['.txt'], description: '纯文本文件' },
              { type: 'pdf', extensions: ['.pdf'], description: 'PDF 文档' },
              { type: 'docx', extensions: ['.docx', '.doc'], description: 'Word 文档' },
              { type: 'xlsx', extensions: ['.xlsx', '.xls', '.csv'], description: 'Excel 表格 / CSV' },
              { type: 'markdown', extensions: ['.md', '.markdown'], description: 'Markdown 文档' },
              { type: 'json', extensions: ['.json'], description: 'JSON 数据' },
              { type: 'epub', extensions: ['.epub'], description: 'EPUB 电子书' },
              { type: 'mobi', extensions: ['.mobi'], description: 'MOBI 电子书' },
              { type: 'url', extensions: [], description: '网页 URL' },
              { type: 'youtube', extensions: [], description: 'YouTube 视频' },
            ],
            config: {
              defaultChunkSize: 500,
              defaultChunkOverlap: 50,
              embeddingModel: resolveRuntimeEmbeddingModel(),
              milvus: getPublicMilvusConfig(),
            },
            vectorIngest: getVectorIngestSnapshot(),
          }
        });
      }
      
      default:
        return NextResponse.json({
          success: false,
          error: 'Unknown action',
          code: 'UNKNOWN_ACTION',
          requestId,
        }, { status: 400 });
    }
  } catch (error) {
    console.error(`[Pipeline API] info requestId=${requestId}`, redactErrorForLog(error));
    const mapped = mapPipelineError(error, 'PIPELINE_INFO_FAILED', '无法读取管道信息', requestId);
    return NextResponse.json({
      success: false,
      error: mapped.body.error.message,
      code: mapped.body.error.code,
      requestId,
    }, { status: mapped.status });
  }
}

function resolvePublicRequestId(request: NextRequest): string {
  const supplied = request.headers.get('x-request-id')?.trim();
  return supplied && supplied.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(supplied)
    ? supplied
    : crypto.randomUUID();
}

async function persistPipelineResult(input: {
  securityContext: {
    actorId: string;
    tenantId: string;
    corpusId: string;
  };
  result: {
    documentId: string;
    chunks: number;
    ids: string[];
    metadata: Record<string, unknown>;
    contextualRetrieval?: unknown;
    pdfVisual?: unknown;
  };
  originalName: string;
  contentType: string;
  sourceKind: string;
  source?: string | Buffer;
}) {
  const sourceHash = [
    input.result.metadata.sourceHash,
    input.result.metadata.source_hash,
    input.result.metadata.documentVersion,
    input.result.metadata.document_version,
  ].find((value): value is string => typeof value === 'string' && value.length > 0);
  const reconciliationId = createHash('sha256')
    .update([
      input.securityContext.tenantId,
      input.securityContext.corpusId,
      input.result.documentId,
      sourceHash ?? 'missing-source-hash',
    ].join('\0'))
    .digest('hex')
    .slice(0, 24);
  try {
    if (!sourceHash) {
      throw new Error('Processed document is missing its source hash.');
    }

    const postgresAssetId = await recordPipelineDocumentIfConfigured({
      tenantId: input.securityContext.tenantId,
      corpusId: input.securityContext.corpusId,
      actorId: input.securityContext.actorId,
      documentId: input.result.documentId,
      originalName: input.originalName,
      contentType: input.contentType,
      sourceHash,
      sourceKind: input.sourceKind,
      source: input.source,
      metadata: toJsonRecord({
        document: input.result.metadata,
        chunks: input.result.chunks,
        chunk_ids: input.result.ids,
        contextual_retrieval: input.result.contextualRetrieval ?? null,
        pdf_visual: input.result.pdfVisual ?? null,
      }),
    });
    const graphBuild = await enqueueKnowledgeGraphBuildAfterVectorization({
      tenantId: input.securityContext.tenantId,
      corpusId: input.securityContext.corpusId,
      actorId: input.securityContext.actorId,
      documentId: input.result.documentId,
      documentVersion: sourceHash,
      trustLevel: 'external',
      postgresAssetId,
      chunkCount: input.result.chunks,
      sourceName: input.originalName,
    });
    return { postgresAssetId, graphBuild };
  } catch (error) {
    if (error instanceof KnowledgeGraphAutoBuildEnqueueError) throw error;
    throw new PostgresIngestReconciliationRequiredError(reconciliationId, error);
  }
}

function toJsonRecord(value: unknown): Record<string, JsonValue> {
  const serialized = JSON.stringify(value, (_key, candidate) => (
    candidate === undefined ? null : candidate
  ));
  const parsed = JSON.parse(serialized) as JsonValue;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, JsonValue>
    : {};
}
