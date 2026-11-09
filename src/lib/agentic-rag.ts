/**
 * Agentic RAG - 基于 LangChain Runnable 的代理化检索增强生成系统
 *
 * 新架构 (按流程图实现):
 * 1. BFF 层语义缓存：命中直接返回
 * 2. 并发执行 (Fan-out)：analyze_query + retrieve_original 并行
 * 3. 决策：需要检索吗？No -> 纯闲聊通道; Yes -> grade_retrieval
 * 4. grade_retrieval：专用 Reranker 模型 (<100ms)，低分触发最大 1 次重试
 * 5. generate：大模型生成，立即触发 SSE 流式输出
 * 6. 异步后台 check_hallucination：发现严重幻觉时发送撤回/修正事件
 *
 * 已更新为使用统一模型配置系统 (model-config.ts)
 */

import type { RunnableConfig } from '@langchain/core/runnables';
import { ChatPromptTemplate } from '@langchain/core/prompts';
import { StringOutputParser } from '@langchain/core/output_parsers';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { Embeddings } from '@langchain/core/embeddings';
import { invokeStructuredJson } from './langchain-structured-output';
import {
  getMilvusInstance,
  type MilvusConfig,
  type MilvusSearchResult,
} from './milvus-client';
import { getMilvusConnectionConfig } from './milvus-config';
import {
  createLLM,
  createEmbedding,
  getModelDimension,
  selectModelByDimension,
  getModelFactory,
  ModelConfig,
} from './model-config';
import { getEmbeddingProvider, getEmbeddingConfigSummary } from './embedding-config';
import { SemanticCache } from './semantic-cache';
import { createAgenticErrorDiagnostic } from './agentic-error-diagnostic';
import {
  applyStatePatch,
  createRunnableStateNode,
} from './rag/core/langchain-state-workflow';
import { resolveLegacyMilvusSearchArguments } from './rag/retrieval/legacy-policy-scope';
import {
  adaptMilvusSearchResultsToEvidence,
  invokeWithValidatedMilvusEvidence,
  LegacyEvidenceValidationError,
} from './rag/retrieval/legacy-evidence-adapter';
import type { RagRetrievalScope } from './security/retrieval-scope';
import {
  describeAgenticModelFailure,
  resolveAgenticGenerationTimeoutMs,
} from './agentic-model-runtime';

// LangSmith 追踪配置
const LANGSMITH_ENABLED = process.env.LANGCHAIN_TRACING_V2 === 'true';
const LANGSMITH_PROJECT = process.env.LANGCHAIN_PROJECT || 'agentic-rag';

function trace(step: string, data: unknown) {
  if (!LANGSMITH_ENABLED) return;
  const timestamp = new Date().toISOString();
  // Request text, retrieved passages, provider errors, and credentials must not
  // be mirrored into process logs. The real tracing integration owns any
  // explicitly configured payload capture; this local breadcrumb is metadata-only.
  void data;
  console.log(
    `[LangSmith Trace] [${timestamp}] project=${LANGSMITH_PROJECT} step=${step}`
  );
}

// ==================== 类型定义 ====================

export interface RetrievedDocument {
  content: string;
  metadata: Record<string, unknown>;
  score: number;
  relevanceScore?: number;
  rerankScore?: number;
}

export interface QueryAnalysis {
  originalQuery: string;
  rewrittenQuery: string;
  intent: 'factual' | 'exploratory' | 'comparison' | 'procedural' | 'greeting' | 'unknown';
  complexity: 'simple' | 'moderate' | 'complex';
  needsRetrieval: boolean;
  keywords: string[];
  confidence: number;
}

export interface RetrievalQuality {
  overallScore: number;
  relevanceScore: number;
  coverageScore: number;
  diversityScore: number;
  isAcceptable: boolean;
  suggestions: string[];
}

export interface HallucinationCheck {
  hasHallucination: boolean;
  confidence: number;
  problematicClaims: string[];
  supportedClaims: string[];
  overallFactualScore: number;
}

export interface SelfReflectionScore {
  documentScores: Array<{
    index: number;
    relevance: number;
    usefulness: number;
    factuality: number;
    overall: number;
    reasoning: string;
  }>;
  queryAlignmentScore: number;
  contextCompleteness: number;
  recommendation: 'use' | 'expand' | 'rewrite' | 'skip';
}

export interface WorkflowStep {
  step: string;
  status: 'pending' | 'running' | 'completed' | 'skipped' | 'error';
  startTime?: number;
  endTime?: number;
  duration?: number;
  input?: unknown;
  output?: unknown;
  error?: string;
  errorDetail?: string;
}

export interface RetrievalGradeResult {
  isRelevant: boolean;
  score: number;
  keywordMatchScore: number;
  semanticScore: number;
  hasAnswerSignals: boolean;
  reasoning: string;
  documentGrades: Array<{
    index: number;
    isRelevant: boolean;
    score: number;
    matchedKeywords: string[];
    reasoning: string;
  }>;
}

export interface AgentState {
  query: string;
  originalQuery: string;
  processedQuery: string;
  topK: number;
  similarityThreshold: number;
  maxRetries: number;

  queryAnalysis?: QueryAnalysis;
  retrievedDocuments: RetrievedDocument[];
  originalQueryResults: RetrievedDocument[];
  processedQueryResults: RetrievedDocument[];
  retrievalQuality?: RetrievalQuality;
  selfReflection?: SelfReflectionScore;
  retrievalGrade?: RetrievalGradeResult;

  context: string;
  answer: string;
  hallucinationCheck?: HallucinationCheck;

  currentStep: string;
  retryCount: number;
  shouldRewrite: boolean;
  shouldRetrieve: boolean;
  gradePassThreshold: number;

  workflowSteps: WorkflowStep[];
  startTime: number;
  endTime?: number;
  totalDuration?: number;
  error?: string;

  debugInfo?: {
    milvusQueryVector?: number[];
    milvusRawScores?: number[];
    embeddingModel?: string;
    collectionDimension?: number;
    semanticCacheHit?: boolean;
  };
}

// ==================== LangChain Runnable 状态定义 ====================

type AgenticWorkflowState = AgentState & {
  /** Runtime-only cancellation context; stripped before returning public state. */
  executionSignal?: AbortSignal;
};

function createAgenticWorkflowState(input: Partial<AgenticWorkflowState>): AgenticWorkflowState {
  const query = input.query ?? input.originalQuery ?? '';

  return {
    query,
    originalQuery: input.originalQuery ?? query,
    processedQuery: input.processedQuery ?? query,
    topK: input.topK ?? 5,
    similarityThreshold: input.similarityThreshold ?? 0.1,
    maxRetries: input.maxRetries ?? 1,
    queryAnalysis: input.queryAnalysis,
    retrievedDocuments: input.retrievedDocuments ?? [],
    originalQueryResults: input.originalQueryResults ?? [],
    processedQueryResults: input.processedQueryResults ?? [],
    retrievalQuality: input.retrievalQuality,
    selfReflection: input.selfReflection,
    retrievalGrade: input.retrievalGrade,
    context: input.context ?? '',
    answer: input.answer ?? '',
    hallucinationCheck: input.hallucinationCheck,
    currentStep: input.currentStep ?? 'start',
    retryCount: input.retryCount ?? 0,
    shouldRewrite: input.shouldRewrite ?? false,
    shouldRetrieve: input.shouldRetrieve ?? true,
    gradePassThreshold: input.gradePassThreshold ?? 0.5,
    workflowSteps: input.workflowSteps ?? [],
    startTime: input.startTime ?? Date.now(),
    endTime: input.endTime,
    totalDuration: input.totalDuration,
    error: input.error,
    debugInfo: input.debugInfo,
    executionSignal: input.executionSignal,
  };
}

function mergeAgenticState(
  state: AgenticWorkflowState,
  patch: Partial<AgenticWorkflowState>
): AgenticWorkflowState {
  return applyStatePatch(state, patch, ['workflowSteps']);
}

function sanitizeAgenticStreamState(state: AgenticWorkflowState): Partial<AgenticWorkflowState> {
  return {
    query: state.query,
    originalQuery: state.originalQuery,
    processedQuery: state.processedQuery,
    topK: state.topK,
    similarityThreshold: state.similarityThreshold,
    maxRetries: state.maxRetries,
    queryAnalysis: state.queryAnalysis,
    retrievedDocuments: state.retrievedDocuments,
    originalQueryResults: state.originalQueryResults,
    processedQueryResults: state.processedQueryResults,
    retrievalQuality: state.retrievalQuality,
    selfReflection: state.selfReflection,
    retrievalGrade: state.retrievalGrade,
    context: state.context,
    answer: state.answer,
    hallucinationCheck: state.hallucinationCheck,
    currentStep: state.currentStep,
    retryCount: state.retryCount,
    shouldRewrite: state.shouldRewrite,
    shouldRetrieve: state.shouldRetrieve,
    gradePassThreshold: state.gradePassThreshold,
    workflowSteps: state.workflowSteps,
    startTime: state.startTime,
    endTime: state.endTime,
    totalDuration: state.totalDuration,
    error: state.error,
  };
}

const QUERY_ANALYSIS_SCHEMA = {
  name: 'AgenticQueryAnalysis',
  schema: {
    type: 'object',
    properties: {
      originalQuery: { type: 'string' },
      rewrittenQuery: { type: 'string' },
      intent: { type: 'string', enum: ['factual', 'exploratory', 'comparison', 'procedural', 'greeting', 'unknown'] },
      complexity: { type: 'string', enum: ['simple', 'moderate', 'complex'] },
      needsRetrieval: { type: 'boolean' },
      keywords: { type: 'array', items: { type: 'string' } },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
    },
    required: ['rewrittenQuery', 'intent', 'complexity', 'needsRetrieval', 'keywords', 'confidence'],
    additionalProperties: false,
  },
};

const RETRIEVAL_GRADE_SCHEMA = {
  name: 'AgenticRetrievalGrade',
  schema: {
    type: 'object',
    properties: {
      overall_score: { type: 'number', minimum: 0, maximum: 1 },
      reasoning: { type: 'string' },
    },
    required: ['overall_score', 'reasoning'],
    additionalProperties: false,
  },
};

const HALLUCINATION_CHECK_SCHEMA = {
  name: 'AgenticHallucinationCheck',
  schema: {
    type: 'object',
    properties: {
      hasHallucination: { type: 'boolean' },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      severity: { type: 'string', enum: ['none', 'mild', 'severe'] },
      correctedAnswer: { type: 'string' },
    },
    required: ['hasHallucination', 'confidence', 'severity', 'correctedAnswer'],
    additionalProperties: false,
  },
};

type RetrievalGradePayload = {
  overallScore: number;
  reasoning: string;
};

type HallucinationPayload = {
  hasHallucination: boolean;
  confidence: number;
  severity: 'none' | 'mild' | 'severe';
  correctedAnswer: string;
};

const DEFAULT_AGENTIC_RECURSION_LIMIT = 30;

function resolveAgenticRecursionLimit(
  config?: RunnableConfig & { recursionLimit?: number }
): number {
  const configuredLimit = config?.recursionLimit;
  if (typeof configuredLimit === 'number' && Number.isFinite(configuredLimit) && configuredLimit > 0) {
    return Math.floor(configuredLimit);
  }

  return DEFAULT_AGENTIC_RECURSION_LIMIT;
}

function createAgenticRecursionLimitPatch(limit: number): Partial<AgenticWorkflowState> {
  const now = Date.now();
  const message = `Agentic RAG recursion limit exceeded (${limit})`;

  return {
    error: message,
    shouldRewrite: false,
    currentStep: 'recursion_limit_exceeded',
    workflowSteps: [{
      step: 'recursion_limit',
      status: 'error',
      startTime: now,
      endTime: now,
      duration: 0,
      error: message,
    }],
  };
}

type AgenticCompiledGraph = {
  invoke(
    input: Partial<AgenticWorkflowState>,
    options?: RunnableConfig & { recursionLimit?: number }
  ): Promise<AgenticWorkflowState>;
  stream(
    input: Partial<AgenticWorkflowState>,
    options?: RunnableConfig & { recursionLimit?: number }
  ): AsyncIterable<Partial<AgenticWorkflowState>>;
};

type MatchingEmbeddings = {
  embeddings: Embeddings;
  modelName: string;
};

function throwIfExecutionAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

function rethrowIfExecutionAborted(error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted) signal.throwIfAborted();
  if (error instanceof Error && error.name === 'AbortError') throw error;
}

function toPublicAgentState(state: AgenticWorkflowState): AgentState {
  const publicState: Partial<AgenticWorkflowState> = { ...state };
  delete publicState.executionSignal;
  return publicState as AgentState;
}

function stripExecutionSignalFromStreamChunk(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripExecutionSignalFromStreamChunk);
  }
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'executionSignal')
      .map(([key, child]) => [key, stripExecutionSignalFromStreamChunk(child)])
  );
}

function toAgenticRetrievedDocuments(
  results: readonly MilvusSearchResult[],
  scope: RagRetrievalScope | undefined,
  querySource: 'original' | 'rewritten'
): RetrievedDocument[] {
  if (!scope) {
    return results.map(result => ({
      content: result.content,
      metadata: { ...result.metadata, id: result.id, querySource },
      score: result.score,
    }));
  }

  return adaptMilvusSearchResultsToEvidence(results, {
    laneId: `agentic-${querySource}`,
    scope,
  }).map((evidence, index) => ({
    content: evidence.content,
    metadata: {
      ...evidence.metadata,
      id: evidence.id,
      querySource,
      tenantId: evidence.tenantId,
      tenant_id: evidence.tenantId,
      corpusId: evidence.corpusId,
      corpus_id: evidence.corpusId,
      documentId: evidence.documentId,
      document_id: evidence.documentId,
      documentVersion: evidence.documentVersion,
      document_version: evidence.documentVersion,
      trustLevel: evidence.trustLevel,
      trust_level: evidence.trustLevel,
    },
    score: evidence.retrievalScore ?? results[index].score,
  }));
}

function toAgenticMilvusResults(
  documents: readonly RetrievedDocument[]
): MilvusSearchResult[] {
  return documents.map(document => ({
    id: typeof document.metadata.id === 'string' ? document.metadata.id : '',
    content: document.content,
    metadata: document.metadata,
    score: document.score,
    distance: 0,
  }));
}

function assertAgenticDocumentsInScope(
  documents: readonly RetrievedDocument[],
  scope: RagRetrievalScope | undefined
): void {
  if (!scope) return;
  adaptMilvusSearchResultsToEvidence(toAgenticMilvusResults(documents), {
    laneId: 'agentic-pre-llm',
    scope,
  });
}

async function invokeAgenticGeneration<T>(
  documents: readonly RetrievedDocument[],
  scope: RagRetrievalScope | undefined,
  invoke: () => Promise<T>
): Promise<T> {
  if (!scope) return invoke();
  return invokeWithValidatedMilvusEvidence(
    toAgenticMilvusResults(documents),
    { laneId: 'agentic-generation', scope },
    invoke
  );
}

// ==================== Agentic RAG 系统类 ====================

export interface AgenticRAGConfig {
  ollamaBaseUrl?: string;
  llmModel?: string;
  embeddingModel?: string;
  /** 小模型/极速 API 用于 analyze_query (~50ms) */
  fastLlmModel?: string;
  /** Reranker 专用模型用于 grade_retrieval (<100ms) */
  rerankerModel?: string;
  /** 主答案生成允许使用长任务超时，避免本地大模型冷启动被通用短超时中止。 */
  generationRequestTimeoutMs?: number;
  milvusConfig?: Partial<MilvusConfig>;
  enableHallucinationCheck?: boolean;
  enableSemanticCache?: boolean;
  semanticCacheConfig?: { maxSize?: number; similarityThreshold?: number };
  onStepUpdate?: (step: WorkflowStep) => void;
  /** 流式生成时每 token 回调 */
  onToken?: (token: string) => void;
  /** 异步幻觉检查发现严重问题时，发送修正事件 */
  onHallucinationCorrection?: (correction: { original: string; corrected: string }) => void;
  modelConfig?: Partial<ModelConfig>;
  /** Server-derived tenant/corpus boundary for every retrieval attempt. */
  retrievalScope?: RagRetrievalScope;
}

function normalizeQueryAnalysisPayload(value: unknown, originalQuery: string): QueryAnalysis {
  const record = toRecord(value);
  const rewrittenQuery = readString(record.rewrittenQuery, originalQuery);
  const intent = readEnum<QueryAnalysis['intent']>(
    record.intent,
    ['factual', 'exploratory', 'comparison', 'procedural', 'greeting', 'unknown'],
    'unknown'
  );
  const complexity = readEnum<QueryAnalysis['complexity']>(
    record.complexity,
    ['simple', 'moderate', 'complex'],
    'moderate'
  );
  const keywords = readStringArray(record.keywords);

  return {
    originalQuery,
    rewrittenQuery,
    intent,
    complexity,
    needsRetrieval: typeof record.needsRetrieval === 'boolean' ? record.needsRetrieval : true,
    keywords: keywords.length > 0 ? keywords : splitKeywords(originalQuery),
    confidence: clampNumber(record.confidence, 0.5),
  };
}

function normalizeRetrievalGradePayload(value: unknown, fallbackScore: number): RetrievalGradePayload {
  const record = toRecord(value);
  return {
    overallScore: clampNumber(record.overall_score ?? record.overallScore ?? record.score, fallbackScore),
    reasoning: readString(record.reasoning, '模型未提供检索评分理由'),
  };
}

function normalizeHallucinationPayload(value: unknown): HallucinationPayload {
  const record = toRecord(value);
  return {
    hasHallucination: record.hasHallucination === true,
    confidence: clampNumber(record.confidence, 0),
    severity: readEnum<HallucinationPayload['severity']>(record.severity, ['none', 'mild', 'severe'], 'none'),
    correctedAnswer: readString(record.correctedAnswer, ''),
  };
}

function enforceGreetingDecision(analysis: QueryAnalysis, query: string): QueryAnalysis {
  if (!isGreetingQuery(query)) return { ...analysis, needsRetrieval: true };
  return {
    ...analysis,
    intent: 'greeting',
    needsRetrieval: false,
  };
}

function isGreetingQuery(query: string): boolean {
  const greetingPatterns = [
    /^(你好|您好|hi|hello|hey|嗨|哈喽)[\s!！。.]*$/i,
    /^(谢谢|感谢|thanks|thank you|thx)[\s!！。.]*$/i,
    /^(再见|拜拜|bye|goodbye)[\s!！。.]*$/i,
    /^(早上好|下午好|晚上好|早安|晚安)[\s!！。.]*$/i,
    /^(好的|ok|okay|没问题|收到)[\s!！。.]*$/i,
  ];
  return greetingPatterns.some((pattern) => pattern.test(query.trim()));
}

function splitKeywords(query: string): string[] {
  return query.split(/\s+/).filter((word) => word.length > 0);
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function readString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function readEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && allowed.includes(value as T) ? value as T : fallback;
}

function clampNumber(value: unknown, fallback: number): number {
  const numberValue = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
  if (!Number.isFinite(numberValue)) return fallback;
  return Math.min(1, Math.max(0, numberValue));
}

export class AgenticRAGSystem {
  private llm: BaseChatModel;
  private fastLlm: BaseChatModel;
  private rerankerLlm: BaseChatModel;
  private embeddings: Embeddings;
  private milvusConfig: MilvusConfig;
  private config: AgenticRAGConfig;
  private graph: AgenticCompiledGraph;
  private requestedEmbeddingModel: string;
  private semanticCache: SemanticCache;
  private llmModelName: string;
  private fastLlmModelName: string;
  private rerankerModelName: string;
  private generationRequestTimeoutMs: number;
  private auxiliaryModelRequestTimeoutMs: number;

  constructor(config: AgenticRAGConfig = {}) {
    const factory = getModelFactory();
    const envConfig = factory.getEnvConfig();

    const {
      llmModel,
      embeddingModel,
      fastLlmModel,
      rerankerModel,
      generationRequestTimeoutMs,
      milvusConfig = {},
      enableHallucinationCheck = true,
      enableSemanticCache: requestedSemanticCache,
      semanticCacheConfig = {},
      modelConfig = {},
    } = config;
    // The legacy SemanticCache has no tenant/corpus identity. Keep it disabled
    // whenever the strangler adapter is executing inside a server scope.
    const enableSemanticCache = config.retrievalScope
      ? false
      : requestedSemanticCache ?? true;

    this.config = {
      ...config,
      enableHallucinationCheck,
      enableSemanticCache,
    };

    const actualLlmModel = llmModel || factory.getConfigSummary().llmModel;
    const actualFastModel = fastLlmModel || envConfig.FAST_LLM_MODEL;
    const actualRerankerModel = rerankerModel || envConfig.RERANKER_MODEL;
    const actualGenerationTimeoutMs = generationRequestTimeoutMs
      ?? modelConfig.requestTimeoutMs
      ?? resolveAgenticGenerationTimeoutMs(
        envConfig.MODEL_REQUEST_TIMEOUT_MS,
        envConfig.REASONING_REQUEST_TIMEOUT_MS
      );
    const llmRequestOptions = factory.getProvider() === 'ollama'
      ? { ...modelConfig.options, keepAlive: 0 }
      : modelConfig.options;

    this.llm = createLLM(actualLlmModel, {
      ...modelConfig,
      options: llmRequestOptions,
      requestTimeoutMs: actualGenerationTimeoutMs,
      temperature: 0,
    });
    this.fastLlm = createLLM(actualFastModel, {
      ...modelConfig,
      options: llmRequestOptions,
      temperature: 0,
    });
    // Retrieval grading is latency-sensitive classification, not deep reasoning.
    this.rerankerLlm = createLLM(actualRerankerModel, {
      ...modelConfig,
      options: llmRequestOptions,
      temperature: 0.1,
    });
    this.llmModelName = actualLlmModel;
    this.fastLlmModelName = actualFastModel;
    this.rerankerModelName = actualRerankerModel;
    this.generationRequestTimeoutMs = actualGenerationTimeoutMs;
    this.auxiliaryModelRequestTimeoutMs = modelConfig.requestTimeoutMs
      ?? envConfig.MODEL_REQUEST_TIMEOUT_MS;

    const embeddingConfig = getEmbeddingConfigSummary();
    const actualEmbeddingModel = embeddingModel || embeddingConfig.model;
    this.requestedEmbeddingModel = actualEmbeddingModel;
    const embeddingRequestOptions = getEmbeddingProvider() === 'ollama'
      ? { ...modelConfig.options, keepAlive: 0 }
      : modelConfig.options;
    this.embeddings = createEmbedding(embeddingModel, {
      ...modelConfig,
      options: embeddingRequestOptions,
    });

    this.semanticCache = new SemanticCache(this.embeddings, {
      ...semanticCacheConfig,
      enabled: enableSemanticCache,
    });

    console.log(`[Agentic RAG] 初始化完成 (新架构):`);
    console.log(`  - LLM: ${actualLlmModel}, Fast: ${actualFastModel}, Reranker: ${actualRerankerModel}`);
    console.log(`  - Embedding: ${getEmbeddingProvider()}, ${embeddingConfig.model}`);
    console.log(`  - 语义缓存: ${enableSemanticCache ? '启用' : '禁用'}`);

    const connConfig = getMilvusConnectionConfig();
    this.milvusConfig = {
      address: milvusConfig.address || connConfig.address,
      collectionName: milvusConfig.collectionName || connConfig.defaultCollection,
      embeddingDimension: milvusConfig.embeddingDimension || connConfig.defaultDimension,
      indexType: milvusConfig.indexType || connConfig.defaultIndexType,
      metricType: milvusConfig.metricType || connConfig.defaultMetricType,
      token: milvusConfig.token || connConfig.token,
      ssl: milvusConfig.ssl !== undefined ? milvusConfig.ssl : connConfig.ssl,
    };

    this.graph = this.buildGraph();
  }

  private async getMatchingEmbeddings(collectionDimension: number): Promise<MatchingEmbeddings> {
    const requestedDimension = getModelDimension(this.requestedEmbeddingModel);
    if (requestedDimension === collectionDimension) {
      return {
        embeddings: this.embeddings,
        modelName: this.requestedEmbeddingModel,
      };
    }
    const matchingModel = selectModelByDimension(collectionDimension);
    return {
      embeddings: createEmbedding(matchingModel),
      modelName: matchingModel,
    };
  }

  // ==================== 节点实现 ====================

  /** 路 A: analyze_query - 小模型/极速 API (~50ms) */
  private async analyzeQuery(state: AgenticWorkflowState): Promise<Partial<AgenticWorkflowState>> {
    const stepStart = Date.now();
    const signal = state.executionSignal;
    throwIfExecutionAborted(signal);

    try {
      const prompt = ChatPromptTemplate.fromTemplate(`
你是一个智能查询分析器。用户查询: {query}

以JSON格式返回（不要包含markdown代码块）:
{{
  "originalQuery": "原始查询",
  "rewrittenQuery": "优化后的查询（适合向量检索）",
  "intent": "factual/exploratory/comparison/procedural/unknown",
  "complexity": "simple/moderate/complex",
  "needsRetrieval": true,
  "keywords": ["关键词1", "关键词2"],
  "confidence": 0.0-1.0
}}

规则: 只有纯粹的问候（如"你好"、"谢谢"）才设 needsRetrieval=false，其余均为 true。
`);

      const messages = await prompt.formatMessages({ query: state.query });
      const { data: structuredAnalysis } = await invokeStructuredJson<QueryAnalysis>({
        model: this.fastLlm,
        input: messages,
        schema: QUERY_ANALYSIS_SCHEMA,
        normalize: (value) => normalizeQueryAnalysisPayload(value, state.query),
        signal,
      });
      const analysis = enforceGreetingDecision(structuredAnalysis, state.query);

      const stepEnd = Date.now();
      trace('analyze_query', { ...analysis, duration: stepEnd - stepStart });

      return {
        queryAnalysis: analysis,
        processedQuery: analysis.rewrittenQuery,
        shouldRetrieve: analysis.needsRetrieval,
        currentStep: 'query_analyzed',
        workflowSteps: [
          {
            step: 'analyze_query',
            status: 'completed',
            startTime: stepStart,
            endTime: stepEnd,
            duration: stepEnd - stepStart,
            input: { query: state.query },
            output: analysis,
          },
        ],
      };
    } catch (error) {
      rethrowIfExecutionAborted(error, signal);
      return {
        processedQuery: state.query,
        shouldRetrieve: true,
        currentStep: 'query_analyzed',
        workflowSteps: [
          {
            step: 'analyze_query',
            status: 'error',
            startTime: stepStart,
            endTime: Date.now(),
            error: 'AGENTIC_ANALYZE_QUERY_FAILED',
            errorDetail: describeAgenticModelFailure(error, {
              modelName: this.fastLlmModelName,
              timeoutMs: this.auxiliaryModelRequestTimeoutMs,
            }),
          },
        ],
      };
    }
  }

  /** 路 B: retrieve_original - 向量库查询 (~200ms)，仅使用原始查询 */
  private async retrieveOriginal(state: AgenticWorkflowState): Promise<Partial<AgenticWorkflowState>> {
    const stepStart = Date.now();
    const query = state.originalQuery || state.query;
    const signal = state.executionSignal;
    throwIfExecutionAborted(signal);

    if (!state.shouldRetrieve) {
      return {
        currentStep: 'retrieved',
        retrievedDocuments: [],
        originalQueryResults: [],
        processedQueryResults: [],
        workflowSteps: [{ step: 'retrieve_original', status: 'skipped', startTime: stepStart, endTime: Date.now() }],
      };
    }

    try {
      const milvus = getMilvusInstance(this.milvusConfig);
      await milvus.connect();
      throwIfExecutionAborted(signal);
      await milvus.initializeCollection();
      throwIfExecutionAborted(signal);

      const stats = await milvus.getCollectionStats();
      throwIfExecutionAborted(signal);
      const collectionDimension = stats?.embeddingDimension || this.milvusConfig.embeddingDimension || 768;
      const { embeddings: matchingEmbeddings, modelName: embeddingModelName } = await this.getMatchingEmbeddings(collectionDimension);
      throwIfExecutionAborted(signal);

      const embedding = await matchingEmbeddings.embedQuery(query);
      throwIfExecutionAborted(signal);
      const searchArguments = resolveLegacyMilvusSearchArguments({
        retrievalScope: this.config.retrievalScope,
        threshold: state.similarityThreshold,
      });
      const results = await milvus.search(
        embedding,
        state.topK,
        searchArguments.options,
        searchArguments.filter
      );
      throwIfExecutionAborted(signal);

      const docs = toAgenticRetrievedDocuments(
        results,
        this.config.retrievalScope,
        'original'
      );

      const stepEnd = Date.now();
      trace('retrieve_original', { count: docs.length, duration: stepEnd - stepStart });

      return {
        retrievedDocuments: docs,
        originalQueryResults: docs,
        processedQueryResults: docs,
        currentStep: 'retrieved',
        debugInfo: {
          embeddingModel: embeddingModelName,
          collectionDimension,
          milvusRawScores: results.map((r) => r.score),
        },
        workflowSteps: [
          {
            step: 'retrieve_original',
            status: 'completed',
            startTime: stepStart,
            endTime: stepEnd,
            duration: stepEnd - stepStart,
            input: { query, topK: state.topK },
            output: { documentCount: docs.length },
          },
        ],
      };
    } catch (error) {
      rethrowIfExecutionAborted(error, signal);
      if (error instanceof LegacyEvidenceValidationError) throw error;
      return {
        retrievedDocuments: [],
        originalQueryResults: [],
        processedQueryResults: [],
        currentStep: 'retrieved',
        workflowSteps: [
          {
            step: 'retrieve_original',
            status: 'error',
            startTime: stepStart,
            endTime: Date.now(),
            error: 'AGENTIC_RETRIEVE_ORIGINAL_FAILED',
          },
        ],
      };
    }
  }

  /** 并发执行 (Fan-out) + 汇聚 (Join): analyze_query || retrieve_original */
  private async fanOutAndJoin(state: AgenticWorkflowState): Promise<Partial<AgenticWorkflowState>> {
    const stepStart = Date.now();
    throwIfExecutionAborted(state.executionSignal);

    const [analysisResult, retrievalResult] = await Promise.all([
      this.analyzeQuery(state),
      this.retrieveOriginal(state),
    ]);

    const merged: Partial<AgenticWorkflowState> = {
      ...analysisResult,
      ...retrievalResult,
      currentStep: 'joined',
      workflowSteps: [
        ...(analysisResult.workflowSteps || []),
        ...(retrievalResult.workflowSteps || []),
        {
          step: 'fan_out_join',
          status: 'completed',
          startTime: stepStart,
          endTime: Date.now(),
          duration: Date.now() - stepStart,
          input: { parallel: true },
          output: {},
        },
      ],
    };

    return merged;
  }

  /** grade_retrieval: 专用 Reranker 模型 (<100ms)，低分触发最大 1 次重试 */
  private async gradeRetrieval(state: AgenticWorkflowState): Promise<Partial<AgenticWorkflowState>> {
    const stepStart = Date.now();
    const MAX_RETRIES = 1;
    const signal = state.executionSignal;
    throwIfExecutionAborted(signal);

    if (state.retrievedDocuments.length === 0) {
      const canRetry = state.retryCount < MAX_RETRIES;
      return {
        retrievalGrade: {
          isRelevant: false,
          score: 0,
          keywordMatchScore: 0,
          semanticScore: 0,
          hasAnswerSignals: false,
          reasoning: '无检索结果',
          documentGrades: [],
        },
        shouldRewrite: canRetry,
        retryCount: state.retryCount + (canRetry ? 1 : 0),
        currentStep: 'graded',
        workflowSteps: [
          {
            step: 'grade_retrieval',
            status: 'completed',
            startTime: stepStart,
            endTime: Date.now(),
            output: { isRelevant: false, retry: canRetry },
          },
        ],
      };
    }

    assertAgenticDocumentsInScope(
      state.retrievedDocuments,
      this.config.retrievalScope
    );

    try {
      const docsForPrompt = state.retrievedDocuments
        .slice(0, 10)
        .map((d, i) => `[Doc${i + 1}] score=${(d.score * 100).toFixed(1)}%\n${d.content.substring(0, 300)}`)
        .join('\n\n');

      const prompt = ChatPromptTemplate.fromTemplate(`
评估以下检索结果与查询的相关性。查询: {query}

文档:
{docs}

返回JSON（不要markdown）:
{{
  "overall_score": 0.0-1.0,
  "reasoning": "简短理由"
}}
`);

      const fallbackScore = state.retrievedDocuments.reduce((sum, doc) => sum + doc.score, 0) / state.retrievedDocuments.length;
      const messages = await prompt.formatMessages({ query: state.query, docs: docsForPrompt });
      const { data: grade } = await invokeStructuredJson<RetrievalGradePayload>({
        model: this.rerankerLlm,
        input: messages,
        schema: RETRIEVAL_GRADE_SCHEMA,
        normalize: (value) => normalizeRetrievalGradePayload(value, fallbackScore),
        signal,
      });
      const overallScore = grade.overallScore;
      const reasoning = grade.reasoning;

      const isRelevant = overallScore >= (state.gradePassThreshold ?? 0.5);
      const canRetry = state.retryCount < MAX_RETRIES;
      const shouldRewrite = !isRelevant && canRetry;

      const stepEnd = Date.now();
      trace('grade_retrieval', { overallScore, isRelevant, duration: stepEnd - stepStart });

      return {
        retrievalGrade: {
          isRelevant,
          score: overallScore,
          keywordMatchScore: overallScore,
          semanticScore: overallScore,
          hasAnswerSignals: isRelevant,
          reasoning,
          documentGrades: state.retrievedDocuments.slice(0, 5).map((_, i) => ({
            index: i,
            isRelevant,
            score: overallScore,
            matchedKeywords: [],
            reasoning,
          })),
        },
        shouldRewrite,
        retryCount: state.retryCount + (shouldRewrite ? 1 : 0),
        currentStep: 'graded',
        workflowSteps: [
          {
            step: 'grade_retrieval',
            status: 'completed',
            startTime: stepStart,
            endTime: stepEnd,
            duration: stepEnd - stepStart,
            output: { overallScore, isRelevant, shouldRewrite },
          },
        ],
      };
    } catch (error) {
      rethrowIfExecutionAborted(error, signal);
      return {
        retrievalGrade: {
          isRelevant: true,
          score: 0.5,
          keywordMatchScore: 0.5,
          semanticScore: 0.5,
          hasAnswerSignals: true,
          reasoning: 'Reranker 出错，默认通过',
          documentGrades: [],
        },
        shouldRewrite: false,
        currentStep: 'graded',
        workflowSteps: [
          {
            step: 'grade_retrieval',
            status: 'error',
            startTime: stepStart,
            endTime: Date.now(),
            error: 'AGENTIC_GRADE_RETRIEVAL_FAILED',
            errorDetail: describeAgenticModelFailure(error, {
              modelName: this.rerankerModelName,
              timeoutMs: this.auxiliaryModelRequestTimeoutMs,
            }),
          },
        ],
      };
    }
  }

  /** 查询重写（用于低分重试，最大 1 次） */
  private async rewriteQuery(state: AgenticWorkflowState): Promise<Partial<AgenticWorkflowState>> {
    const stepStart = Date.now();
    const signal = state.executionSignal;
    throwIfExecutionAborted(signal);

    try {
      const prompt = ChatPromptTemplate.fromTemplate(`
原始查询检索结果不理想，请重写查询以获得更好结果。

原始查询: {query}
检索评估: {feedback}

直接返回重写后的查询（不要解释）:
`);

      const feedback = state.retrievalGrade?.reasoning || '相关性不足';
      const chain = prompt.pipe(this.fastLlm).pipe(new StringOutputParser());
      const rewritten = (await chain.invoke(
        { query: state.query, feedback },
        { signal }
      )).trim();
      throwIfExecutionAborted(signal);

      return {
        queryAnalysis: state.queryAnalysis ? { ...state.queryAnalysis, rewrittenQuery: rewritten } : undefined,
        processedQuery: rewritten,
        shouldRewrite: false,
        currentStep: 'query_rewritten',
        workflowSteps: [
          {
            step: 'rewrite_query',
            status: 'completed',
            startTime: stepStart,
            endTime: Date.now(),
            output: { rewrittenQuery: rewritten },
          },
        ],
      };
    } catch (error) {
      rethrowIfExecutionAborted(error, signal);
      return {
        shouldRewrite: false,
        processedQuery: state.query,
        currentStep: 'query_rewritten',
        workflowSteps: [
          {
            step: 'rewrite_query',
            status: 'error',
            startTime: stepStart,
            endTime: Date.now(),
            error: 'AGENTIC_REWRITE_QUERY_FAILED',
            errorDetail: describeAgenticModelFailure(error, {
              modelName: this.fastLlmModelName,
              timeoutMs: this.auxiliaryModelRequestTimeoutMs,
            }),
          },
        ],
      };
    }
  }

  /** 重写后重新检索（使用重写后的查询） */
  private async retrieveAfterRewrite(state: AgenticWorkflowState): Promise<Partial<AgenticWorkflowState>> {
    const stepStart = Date.now();
    const query = state.processedQuery || state.query;
    const signal = state.executionSignal;
    throwIfExecutionAborted(signal);

    try {
      const milvus = getMilvusInstance(this.milvusConfig);
      await milvus.connect();
      throwIfExecutionAborted(signal);
      await milvus.initializeCollection();
      throwIfExecutionAborted(signal);

      const stats = await milvus.getCollectionStats();
      throwIfExecutionAborted(signal);
      const collectionDimension = stats?.embeddingDimension || this.milvusConfig.embeddingDimension || 768;
      const { embeddings: matchingEmbeddings } = await this.getMatchingEmbeddings(collectionDimension);
      throwIfExecutionAborted(signal);

      const embedding = await matchingEmbeddings.embedQuery(query);
      throwIfExecutionAborted(signal);
      const searchArguments = resolveLegacyMilvusSearchArguments({
        retrievalScope: this.config.retrievalScope,
        threshold: state.similarityThreshold,
      });
      const results = await milvus.search(
        embedding,
        state.topK,
        searchArguments.options,
        searchArguments.filter
      );
      throwIfExecutionAborted(signal);

      const docs = toAgenticRetrievedDocuments(
        results,
        this.config.retrievalScope,
        'rewritten'
      );

      return {
        retrievedDocuments: docs,
        originalQueryResults: state.originalQueryResults || [],
        processedQueryResults: docs,
        currentStep: 'retrieved',
        workflowSteps: [
          {
            step: 'retrieve_after_rewrite',
            status: 'completed',
            startTime: stepStart,
            endTime: Date.now(),
            duration: Date.now() - stepStart,
            output: { documentCount: docs.length },
          },
        ],
      };
    } catch (error) {
      rethrowIfExecutionAborted(error, signal);
      if (error instanceof LegacyEvidenceValidationError) throw error;
      return {
        retrievedDocuments: [],
        currentStep: 'retrieved',
        workflowSteps: [
          {
            step: 'retrieve_after_rewrite',
            status: 'error',
            startTime: stepStart,
            endTime: Date.now(),
            error: 'AGENTIC_RETRIEVE_REWRITE_FAILED',
          },
        ],
      };
    }
  }

  /** generate: 大模型生成，支持流式输出 */
  private async generate(state: AgenticWorkflowState): Promise<Partial<AgenticWorkflowState>> {
    const stepStart = Date.now();
    const isGreeting = !state.shouldRetrieve && state.retrievedDocuments.length === 0;
    const signal = state.executionSignal;
    throwIfExecutionAborted(signal);

    try {
      if (isGreeting) {
        const prompt = ChatPromptTemplate.fromTemplate(`你是一个友好的AI助手。用户说: {question}\n请简短友好地回应:`);
        const chain = prompt.pipe(this.llm).pipe(new StringOutputParser());
        const answer = await chain.invoke({ question: state.query }, { signal });
        throwIfExecutionAborted(signal);

        return {
          context: '（简单问候，无需检索）',
          answer,
          currentStep: 'generated',
          workflowSteps: [
            {
              step: 'generate',
              status: 'completed',
              startTime: stepStart,
              endTime: Date.now(),
              duration: Date.now() - stepStart,
              output: { answerLength: answer.length },
            },
          ],
        };
      }

      const context =
        state.retrievedDocuments.length > 0
          ? state.retrievedDocuments
              .map((d, i) => `[文档${i + 1}]\n${d.content}`)
              .join('\n\n---\n\n')
          : '没有找到相关文档。';

      const prompt = ChatPromptTemplate.fromTemplate(`
你是一个知识库助手。根据以下文档回答用户问题。

【文档】：
{context}

【用户问题】：{question}

【重要】：基于文档回答，引用具体信息。若文档无关则说"未找到相关信息"。使用中文。
`);

      const onToken = this.config.onToken;
      const answer = await invokeAgenticGeneration(
        state.retrievedDocuments,
        this.config.retrievalScope,
        async () => {
          if (onToken) {
            const messages = await prompt.formatMessages({ context, question: state.query });
            const stream = await this.llm.stream(messages, { signal });
            const chunks: string[] = [];
            for await (const chunk of stream) {
              throwIfExecutionAborted(signal);
              const text = chunk.content?.toString() || '';
              if (text) {
                chunks.push(text);
                onToken(text);
              }
            }
            return chunks.join('');
          }

          const chain = prompt.pipe(this.llm).pipe(new StringOutputParser());
          const generatedAnswer = await chain.invoke(
            { context, question: state.query },
            { signal }
          );
          throwIfExecutionAborted(signal);
          return generatedAnswer;
        }
      );

      const stepEnd = Date.now();

      // 异步后台幻觉检查
      if (this.config.enableHallucinationCheck && answer && context !== '没有找到相关文档。') {
        this.runAsyncHallucinationCheck(context, answer, signal);
      }

      return {
        context,
        answer,
        currentStep: 'generated',
        workflowSteps: [
          {
            step: 'generate',
            status: 'completed',
            startTime: stepStart,
            endTime: stepEnd,
            duration: stepEnd - stepStart,
            output: { answerLength: answer.length },
          },
        ],
      };
    } catch (error) {
      rethrowIfExecutionAborted(error, signal);
      if (error instanceof LegacyEvidenceValidationError) throw error;
      return {
        answer: '抱歉，生成答案时发生错误。',
        currentStep: 'generated',
        workflowSteps: [
          {
            step: 'generate',
            status: 'error',
            startTime: stepStart,
            endTime: Date.now(),
            error: 'AGENTIC_GENERATION_FAILED',
            errorDetail: describeAgenticModelFailure(error, {
              modelName: this.llmModelName,
              timeoutMs: this.generationRequestTimeoutMs,
            }),
          },
        ],
      };
    }
  }

  /** 异步后台幻觉检查，发现严重问题时发送修正事件 */
  private async runAsyncHallucinationCheck(
    context: string,
    answer: string,
    signal?: AbortSignal
  ): Promise<void> {
    const onCorrection = this.config.onHallucinationCorrection;
    if (!onCorrection) return;

    try {
      const prompt = ChatPromptTemplate.fromTemplate(`
检查以下答案是否与上下文一致，是否存在幻觉。

【上下文】：{context}

【答案】：{answer}

返回JSON：
{{
  "hasHallucination": true/false,
  "confidence": 0.0-1.0,
  "severity": "none/mild/severe",
  "correctedAnswer": "若严重幻觉则提供修正后的答案，否则为空字符串"
}}
`);

      const messages = await prompt.formatMessages({ context, answer });
      const { data: parsed } = await invokeStructuredJson<HallucinationPayload>({
        model: this.llm,
        input: messages,
        schema: HALLUCINATION_CHECK_SCHEMA,
        normalize: normalizeHallucinationPayload,
        signal,
      });

      if (
        parsed.hasHallucination === true &&
        parsed.severity === 'severe' &&
        parsed.confidence >= 0.8 &&
        parsed.correctedAnswer
      ) {
        onCorrection({ original: answer, corrected: parsed.correctedAnswer });
      }
    } catch {
      // 忽略异步检查错误
    }
  }

  private async finalize(state: AgenticWorkflowState): Promise<Partial<AgenticWorkflowState>> {
    const endTime = Date.now();
    return {
      endTime,
      totalDuration: endTime - state.startTime,
      currentStep: 'completed',
    };
  }

  // ==================== 图构建 ====================

  /**
   * 新架构流程图:
   *
   *  BFF 语义缓存 ──命中──> 直接返回
   *       │ 未命中
   *       v
   *  start ──> fan_out_join (analyze_query || retrieve_original)
   *       │
   *       v
   *  需要检索? ──No──> generate (纯闲聊)
   *       │ Yes
   *       v
   *  grade_retrieval (Reranker <100ms)
   *       │ 低分 ──> rewrite_query ──> retrieve_after_rewrite ──> grade_retrieval (最多1次)
   *       │ 高分
   *       v
   *  generate (大模型) ──> 立即 SSE 流式输出
   *       │
   *       v
   *  异步 check_hallucination ──严重幻觉──> 发送撤回/修正事件
   *       v
   *  finalize ──> done
   */
  private buildGraph(): AgenticCompiledGraph {
    const fanOutJoin = createRunnableStateNode<AgenticWorkflowState>('agentic-rag', 'fan_out_join', this.fanOutAndJoin.bind(this));
    const gradeRetrieval = createRunnableStateNode<AgenticWorkflowState>('agentic-rag', 'grade_retrieval', this.gradeRetrieval.bind(this));
    const rewriteQuery = createRunnableStateNode<AgenticWorkflowState>('agentic-rag', 'rewrite_query', this.rewriteQuery.bind(this));
    const retrieveAfterRewrite = createRunnableStateNode<AgenticWorkflowState>('agentic-rag', 'retrieve_after_rewrite', this.retrieveAfterRewrite.bind(this));
    const generate = createRunnableStateNode<AgenticWorkflowState>('agentic-rag', 'generate', this.generate.bind(this));
    const finalize = createRunnableStateNode<AgenticWorkflowState>('agentic-rag', 'finalize', this.finalize.bind(this));

    const invoke = async (
      input: Partial<AgenticWorkflowState>,
      config?: RunnableConfig & { recursionLimit?: number }
    ): Promise<AgenticWorkflowState> => {
      let state = createAgenticWorkflowState(input);
      const recursionLimit = resolveAgenticRecursionLimit(config);
      let rewriteIterations = 0;

      state = mergeAgenticState(state, await fanOutJoin.invoke(state, config));

      if (state.shouldRetrieve) {
        state = mergeAgenticState(state, await gradeRetrieval.invoke(state, config));

        while (state.shouldRewrite && state.retryCount <= 1) {
          rewriteIterations += 1;
          if (rewriteIterations > recursionLimit) {
            state = mergeAgenticState(state, createAgenticRecursionLimitPatch(recursionLimit));
            break;
          }

          state = mergeAgenticState(state, await rewriteQuery.invoke(state, config));
          state = mergeAgenticState(state, await retrieveAfterRewrite.invoke(state, config));
          state = mergeAgenticState(state, await gradeRetrieval.invoke(state, config));
        }
      }

      state = mergeAgenticState(state, await generate.invoke(state, config));
      return mergeAgenticState(state, await finalize.invoke(state, config));
    };

    return {
      invoke,
      stream: async function* (input, config) {
        let state = createAgenticWorkflowState(input);
        const recursionLimit = resolveAgenticRecursionLimit(config);
        let rewriteIterations = 0;

        state = mergeAgenticState(state, await fanOutJoin.invoke(state, config));
        yield sanitizeAgenticStreamState(state);

        if (state.shouldRetrieve) {
          state = mergeAgenticState(state, await gradeRetrieval.invoke(state, config));
          yield sanitizeAgenticStreamState(state);

          while (state.shouldRewrite && state.retryCount <= 1) {
            rewriteIterations += 1;
            if (rewriteIterations > recursionLimit) {
              state = mergeAgenticState(state, createAgenticRecursionLimitPatch(recursionLimit));
              yield sanitizeAgenticStreamState(state);
              break;
            }

            state = mergeAgenticState(state, await rewriteQuery.invoke(state, config));
            yield sanitizeAgenticStreamState(state);

            state = mergeAgenticState(state, await retrieveAfterRewrite.invoke(state, config));
            yield sanitizeAgenticStreamState(state);

            state = mergeAgenticState(state, await gradeRetrieval.invoke(state, config));
            yield sanitizeAgenticStreamState(state);
          }
        }

        state = mergeAgenticState(state, await generate.invoke(state, config));
        yield sanitizeAgenticStreamState(state);

        state = mergeAgenticState(state, await finalize.invoke(state, config));
        yield sanitizeAgenticStreamState(state);
      },
    };
  }

  // ==================== 公共接口 ====================

  async query(
    question: string,
    options: {
      topK?: number;
      similarityThreshold?: number;
      maxRetries?: number;
      gradePassThreshold?: number;
      skipSemanticCache?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<AgentState> {
    trace('query_start', { question, options });
    throwIfExecutionAborted(options.signal);

    // 1. BFF 层语义缓存检查
    if (this.config.enableSemanticCache && !options.skipSemanticCache) {
      let cacheResult: Awaited<ReturnType<SemanticCache['get']>>;
      try {
        cacheResult = await this.semanticCache.get(question);
      } catch (error) {
        rethrowIfExecutionAborted(error, options.signal);
        if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
        console.error('[Agentic RAG] cache read timed out', createAgenticErrorDiagnostic(error, 'semantic-cache-read'));
        cacheResult = { hit: false };
      }
      throwIfExecutionAborted(options.signal);
      if (cacheResult.hit) {
        trace('semantic_cache_hit', { query: question });
        return {
          query: question,
          originalQuery: question,
          processedQuery: question,
          topK: options.topK || 5,
          similarityThreshold: options.similarityThreshold ?? 0.1,
          maxRetries: options.maxRetries ?? 1,
          gradePassThreshold: options.gradePassThreshold ?? 0.5,
          retrievedDocuments: [],
          originalQueryResults: [],
          processedQueryResults: [],
          context: cacheResult.entry.context,
          answer: cacheResult.entry.answer,
          currentStep: 'completed',
          retryCount: 0,
          shouldRewrite: false,
          shouldRetrieve: true,
          workflowSteps: [{ step: 'semantic_cache', status: 'completed', output: { hit: true } }],
          startTime: Date.now(),
          endTime: Date.now(),
          totalDuration: 0,
          debugInfo: { semanticCacheHit: true },
        } as AgentState;
      }
    }

    const initialState = {
      query: question,
      originalQuery: question,
      processedQuery: question,
      topK: options.topK || 5,
      similarityThreshold: options.similarityThreshold ?? 0.1,
      maxRetries: options.maxRetries ?? 1,
      gradePassThreshold: options.gradePassThreshold ?? 0.5,
      retrievedDocuments: [] as RetrievedDocument[],
      originalQueryResults: [] as RetrievedDocument[],
      processedQueryResults: [] as RetrievedDocument[],
      context: '',
      answer: '',
      currentStep: 'start',
      retryCount: 0,
      shouldRewrite: false,
      shouldRetrieve: true,
      workflowSteps: [] as WorkflowStep[],
      startTime: Date.now(),
      executionSignal: options.signal,
    };

    let failurePhase: 'workflow' | 'semantic-cache-write' = 'workflow';
    try {
      const result = await this.graph.invoke(initialState, {
        recursionLimit: 30,
        signal: options.signal,
      });
      throwIfExecutionAborted(options.signal);

      // 写入语义缓存
      if (this.config.enableSemanticCache && result.answer && !result.error) {
        failurePhase = 'semantic-cache-write';
        try {
          await this.semanticCache.set(question, result.answer, result.context);
        } catch (error) {
          rethrowIfExecutionAborted(error, options.signal);
          if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
          console.error('[Agentic RAG] cache write timed out', createAgenticErrorDiagnostic(error, 'semantic-cache-write'));
        }
        throwIfExecutionAborted(options.signal);
      }

      trace('query_complete', { answerLength: result.answer?.length, totalDuration: result.totalDuration });
      return toPublicAgentState(result);
    } catch (error) {
      rethrowIfExecutionAborted(error, options.signal);
      console.error('[Agentic RAG] query failed', createAgenticErrorDiagnostic(error, failurePhase));
      trace('query_error', { code: 'AGENTIC_QUERY_FAILED' });
      return toPublicAgentState({
        ...initialState,
        error: 'AGENTIC_QUERY_FAILED',
        currentStep: 'error',
        endTime: Date.now(),
        totalDuration: Date.now() - initialState.startTime,
      });
    }
  }

  async *streamQuery(
    question: string,
    options: {
      topK?: number;
      similarityThreshold?: number;
      maxRetries?: number;
      gradePassThreshold?: number;
      skipSemanticCache?: boolean;
      onToken?: (token: string) => void;
      onHallucinationCorrection?: (correction: { original: string; corrected: string }) => void;
      signal?: AbortSignal;
    } = {}
  ): AsyncGenerator<Partial<AgentState>> {
    const mergedConfig = {
      ...this.config,
      onToken: options.onToken ?? this.config.onToken,
      onHallucinationCorrection: options.onHallucinationCorrection ?? this.config.onHallucinationCorrection,
    };
    const prevConfig = this.config;
    this.config = mergedConfig;

    const initialState = {
      query: question,
      originalQuery: question,
      processedQuery: question,
      topK: options.topK || 5,
      similarityThreshold: options.similarityThreshold ?? 0.1,
      maxRetries: options.maxRetries ?? 1,
      gradePassThreshold: options.gradePassThreshold ?? 0.5,
      retrievedDocuments: [] as RetrievedDocument[],
      originalQueryResults: [] as RetrievedDocument[],
      processedQueryResults: [] as RetrievedDocument[],
      context: '',
      answer: '',
      currentStep: 'start',
      retryCount: 0,
      shouldRewrite: false,
      shouldRetrieve: true,
      workflowSteps: [] as WorkflowStep[],
      startTime: Date.now(),
      executionSignal: options.signal,
    };

    try {
      if (this.config.enableSemanticCache && !options.skipSemanticCache) {
        const cacheResult = await this.semanticCache.get(question);
        if (cacheResult.hit) {
          yield stripExecutionSignalFromStreamChunk({
            ...initialState,
            context: cacheResult.entry.context,
            answer: cacheResult.entry.answer,
            currentStep: 'completed',
            debugInfo: { semanticCacheHit: true },
          }) as Partial<AgentState>;
          return;
        }
      }

      for await (const chunk of await this.graph.stream(initialState, {
        recursionLimit: 30,
        signal: options.signal,
      })) {
        throwIfExecutionAborted(options.signal);
        yield stripExecutionSignalFromStreamChunk(chunk) as Partial<AgentState>;
      }
    } finally {
      this.config = prevConfig;
    }
  }
}

export function createAgenticRAG(config?: AgenticRAGConfig): AgenticRAGSystem {
  return new AgenticRAGSystem(config);
}

export default AgenticRAGSystem;
