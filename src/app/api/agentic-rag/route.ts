/**
 * Agentic RAG API 路由
 * 提供代理化工作流的查询接口
 */

import { NextRequest, NextResponse } from 'next/server';
import { createLegacyRagRouteResponse } from '@/lib/security/legacy-route-policy';
import { getUnifiedPublicationWriteBlock } from '@/lib/security/unified-publication-write-guard';
import { AgenticRAGSystem } from '@/lib/agentic-rag';
import {
  AgenticModelUnavailableError,
  discoverInstalledOllamaModels,
  reconcileAgenticOllamaModels,
  type ResolvedAgenticModels,
} from '@/lib/agentic-model-runtime';
import { getEmbeddingConfigSummary } from '@/lib/embedding-config';
import { hydrateEmbeddingIndex } from '@/lib/embedding-index-persistence';
import { getMilvusConnectionConfig } from '@/lib/milvus-config';
import {
  createModelRequestTimeoutFetch,
  getConfigSummary,
  getCurrentProvider,
} from '@/lib/model-config';
import { DEFAULT_RUNTIME_MODELS } from '@/lib/runtime-config-defaults';

const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
const MODEL_DISCOVERY_TIMEOUT_MS = 5_000;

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

// 按配置键缓存实例，避免每次请求重复初始化和丢失语义缓存
const agenticRAGInstances = new Map<string, AgenticRAGSystem>();

function getAgenticRAG(config?: {
  llmModel?: string;
  embeddingModel?: string;
  fastLlmModel?: string;
  rerankerModel?: string;
}): AgenticRAGSystem {
  const milvusConfig = getMilvusConfig();
  const resolvedLlm = config?.llmModel || getConfigSummary().llmModel || DEFAULT_RUNTIME_MODELS.llm;
  const resolvedEmbedding =
    config?.embeddingModel || getEmbeddingConfigSummary().model || DEFAULT_RUNTIME_MODELS.embedding;
  const cacheKey = JSON.stringify([
    resolvedLlm,
    resolvedEmbedding,
    config?.fastLlmModel ?? '',
    config?.rerankerModel ?? '',
    milvusConfig.collectionName,
  ]);
  const existing = agenticRAGInstances.get(cacheKey);
  if (existing) {
    return existing;
  }
  const instance = new AgenticRAGSystem({
    ollamaBaseUrl: OLLAMA_BASE_URL,
    llmModel: resolvedLlm,
    embeddingModel: resolvedEmbedding,
    fastLlmModel: config?.fastLlmModel,
    rerankerModel: config?.rerankerModel,
    milvusConfig,
    enableHallucinationCheck: true,
    enableSemanticCache: true,
  });
  if (agenticRAGInstances.size >= 8) {
    const oldestKey = agenticRAGInstances.keys().next().value;
    if (oldestKey) agenticRAGInstances.delete(oldestKey);
  }
  agenticRAGInstances.set(cacheKey, instance);
  return instance;
}

async function resolveAgenticRuntimeModels(
  requestedLlmModel: string,
  signal: AbortSignal
): Promise<ResolvedAgenticModels> {
  const config = getConfigSummary();

  if (getCurrentProvider() !== 'ollama') {
    return {
      llmModel: requestedLlmModel,
      fastLlmModel: config.fastLlmModel,
      rerankerModel: config.rerankerModel,
      fallbacks: [],
    };
  }

  const installedModels = await discoverInstalledOllamaModels(OLLAMA_BASE_URL, {
    signal,
    fetchImplementation: createModelRequestTimeoutFetch(MODEL_DISCOVERY_TIMEOUT_MS),
  });

  return reconcileAgenticOllamaModels({
    requestedLlmModel,
    configuredFastLlmModel: config.fastLlmModel,
    configuredRerankerModel: config.rerankerModel,
    installedModels,
  });
}

export async function POST(request: NextRequest) {
  const unavailable = createLegacyRagRouteResponse();
  if (unavailable) return unavailable;
  const block = getUnifiedPublicationWriteBlock();
  if (block) return NextResponse.json({ success: false, code: block.code, error: block.message }, { status: block.status });
  try {
    await hydrateEmbeddingIndex();
    const activeEmbeddingDefault = getEmbeddingConfigSummary().model || DEFAULT_RUNTIME_MODELS.embedding;
    const body = await request.json();
    const {
      question,
      topK = 5,
      similarityThreshold = 0.3,
      maxRetries = 1,
      llmModel = getConfigSummary().llmModel || DEFAULT_RUNTIME_MODELS.llm,
      embeddingModel = activeEmbeddingDefault,
      stream = false,
      streamTokens = false,
      skipSemanticCache = false,
    } = body;

    if (!question || typeof question !== 'string') {
      return NextResponse.json(
        { error: '请提供有效的问题' },
        { status: 400 }
      );
    }
    if (!llmModel || typeof llmModel !== 'string') {
      return NextResponse.json(
        { success: false, error: '请提供有效的 LLM 模型' },
        { status: 400 }
      );
    }
    if (!embeddingModel || typeof embeddingModel !== 'string') {
      return NextResponse.json(
        { success: false, error: '请提供有效的 Embedding 模型' },
        { status: 400 }
      );
    }

    const runtimeModels = await resolveAgenticRuntimeModels(llmModel, request.signal);
    for (const fallback of runtimeModels.fallbacks) {
      console.warn(`[Agentic RAG] ${fallback}`);
    }

    console.log(`[Agentic RAG] 查询: "${question}", 模型: LLM=${runtimeModels.llmModel}, Embedding=${embeddingModel}`);

    const agenticRAG = getAgenticRAG({
      llmModel: runtimeModels.llmModel,
      embeddingModel,
      fastLlmModel: runtimeModels.fastLlmModel,
      rerankerModel: runtimeModels.rerankerModel,
    });

    // 流式响应 (SSE 流式输出)
    if (stream) {
      const encoder = new TextEncoder();
      const HALLUCINATION_WAIT_MS = 3000;

      const streamResponse = new ReadableStream({
        async start(controller) {
          const enqueue = (type: string, payload: Record<string, unknown> = {}) => {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type, ...payload })}\n\n`));
          };

          try {
            const generator = agenticRAG.streamQuery(question, {
              topK: parseInt(topK),
              similarityThreshold: parseFloat(similarityThreshold),
              maxRetries: parseInt(maxRetries),
              skipSemanticCache,
              signal: request.signal,
              onToken: streamTokens
                ? (token: string) => enqueue('token', { token })
                : undefined,
              onHallucinationCorrection: (correction) => {
                enqueue('hallucination_correction', {
                  original: correction.original,
                  corrected: correction.corrected,
                });
              },
            });

            for await (const chunk of generator) {
              enqueue('state', { state: chunk });
            }

            // 等待异步幻觉检查可能发送的修正事件
            await new Promise((r) => setTimeout(r, HALLUCINATION_WAIT_MS));
            enqueue('done', {});
            controller.close();
          } catch (error) {
            enqueue('error', {
              error: error instanceof Error ? error.message : String(error),
            });
            controller.close();
          }
        },
      });

      return new Response(streamResponse, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        },
      });
    }

    // 非流式响应
    const result = await agenticRAG.query(question, {
      topK: parseInt(topK),
      similarityThreshold: parseFloat(similarityThreshold),
      maxRetries: parseInt(maxRetries),
      skipSemanticCache,
      signal: request.signal,
    });
    const generationFailure = result.workflowSteps.find(
      step => step.step === 'generate' && step.status === 'error'
    );
    const responseError = result.error
      ?? (generationFailure
        ? generationFailure.error ?? 'AGENTIC_GENERATION_FAILED'
        : undefined);

    return NextResponse.json({
      success: !responseError,
      question,
      answer: result.answer,

      workflow: {
        steps: result.workflowSteps,
        totalDuration: result.totalDuration,
        retryCount: result.retryCount,
      },

      queryAnalysis: result.queryAnalysis,

      retrievalDetails: {
        documents: result.retrievedDocuments.map((doc, i) => ({
          index: i,
          content: doc.content,
          metadata: doc.metadata,
          score: doc.score,
          similarity: doc.score,
          relevanceScore: doc.relevanceScore,
        })),
        retrievalGrade: result.retrievalGrade,
        quality: result.retrievalGrade
          ? {
              overallScore: result.retrievalGrade.score,
              relevanceScore: result.retrievalGrade.semanticScore,
              coverageScore: 1,
              diversityScore: 1,
              isAcceptable: result.retrievalGrade.isRelevant,
              suggestions: result.retrievalGrade.isRelevant ? [] : ['建议重写查询'],
            }
          : undefined,
      },

      debugInfo: result.debugInfo,
      context: result.context,

      models: {
        llm: runtimeModels.llmModel,
        requestedLlm: llmModel,
        embedding: embeddingModel,
        fastLlm: runtimeModels.fastLlmModel,
        reranker: runtimeModels.rerankerModel,
        fallbacks: runtimeModels.fallbacks,
      },

      timestamp: new Date().toISOString(),
      error: responseError,
      errorDetail: generationFailure?.errorDetail,
    });

  } catch (error) {
    console.error('[Agentic RAG Error]:', error);
    if (error instanceof AgenticModelUnavailableError) {
      return NextResponse.json(
        { success: false, code: error.code, error: error.message },
        { status: 400 }
      );
    }
    return NextResponse.json(
      {
        success: false,
        error: 'Agentic RAG 处理失败',
        details: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}

// GET 请求返回系统信息
export async function GET() {
  const unavailable = createLegacyRagRouteResponse();
  if (unavailable) return unavailable;
  const block = getUnifiedPublicationWriteBlock();
  if (block) return NextResponse.json({ success: false, code: block.code, error: block.message }, { status: block.status });
  await hydrateEmbeddingIndex();
  const milvusConfig = getMilvusConfig();
  return NextResponse.json({
    name: 'Agentic RAG System',
    version: '2.0.0',
    description: '基于新架构的代理化检索增强生成系统',
    architecture: {
      bffSemanticCache: 'BFF 层语义缓存，命中直接返回',
      fanOut: '并发执行: analyze_query + retrieve_original',
      gradeRetrieval: 'Reranker 模型评分，最大 1 次重试',
      generate: '大模型生成，立即 SSE 流式输出',
      asyncHallucinationCheck: '异步后台幻觉检查，严重时发送修正事件',
    },
    features: [
      'BFF 语义缓存',
      '并发查询分析与原始检索',
      'Reranker 检索质量评估',
      '最大 1 次重试',
      'SSE 流式输出',
      '异步幻觉检查与修正',
    ],
    workflow: [
      { step: 'semantic_cache', description: 'BFF 层语义缓存检查' },
      { step: 'fan_out_join', description: '并发: analyze_query + retrieve_original' },
      { step: 'grade_retrieval', description: 'Reranker 模型评分' },
      { step: 'rewrite_query', description: '低分时重写查询 (仅 1 次)' },
      { step: 'generate', description: '大模型生成' },
      { step: 'async_hallucination_check', description: '异步幻觉检查' },
    ],
    config: {
      ollamaBaseUrl: OLLAMA_BASE_URL,
      milvusAddress: milvusConfig.address,
      milvusCollection: milvusConfig.collectionName,
    },
  });
}
