/**
 * Embedding 模型独立配置系统
 * 
 * 架构设计：将 Embedding 与 LLM 完全解耦
 * 
 * 支持的提供商：
 * 1. ollama - 本地 Ollama 模型
 * 2. siliconflow - 硅基流动云服务 (https://cloud.siliconflow.cn)
 * 3. openai - OpenAI API
 * 4. custom - 自定义 OpenAI 兼容 API
 * 
 * 使用方式：
 * - 通过 EMBEDDING_PROVIDER 环境变量独立控制 Embedding 提供商
 * - 与 MODEL_PROVIDER (LLM) 完全独立
 * - 例如：LLM 用 ollama，Embedding 用 siliconflow
 */

import { OllamaEmbeddings } from '@langchain/ollama';
import { OpenAIEmbeddings } from '@langchain/openai';
import { Embeddings } from '@langchain/core/embeddings';
import { getActiveEmbeddingIndex } from './embedding-index-state';
import { OLLAMA_EMBEDDING_NUM_CTX, resolveOllamaRuntimeSettings } from './ollama-readiness';
import { createProviderAdmissionFetch } from './models/provider-admission';
import { getAskExecutionSignal } from './rag/core/provider-usage-observer';
import {
  SILICONFLOW_MODELS,
  OLLAMA_EMBEDDING_MODELS,
  OPENAI_EMBEDDING_MODELS,
  ALL_EMBEDDING_DIMENSIONS,
  resolveEmbeddingModelDimension,
  loadEmbeddingEnvConfig,
  getEmbeddingEnvState,
  registerEmbeddingCacheClearHook,
  clearEmbeddingFactoryCache,
  getEmbeddingEnvConfig,
  getEmbeddingDimension,
  getEmbeddingProvider,
  selectEmbeddingModelByDimension,
  getAvailableEmbeddingModels,
  getBaseEmbeddingConfigSummary,
  getEmbeddingConfigSummary,
  validateEmbeddingConfig,
  reloadEmbeddingConfig,
  isSiliconFlowProvider,
  isOllamaEmbeddingProvider,
  isOpenAIEmbeddingProvider,
} from './embedding-config-env';
import type {
  EmbeddingProvider,
  EmbeddingModelConfig,
  EmbeddingEnvConfig,
} from './embedding-config-env';

export {
  SILICONFLOW_MODELS,
  OLLAMA_EMBEDDING_MODELS,
  OPENAI_EMBEDDING_MODELS,
  ALL_EMBEDDING_DIMENSIONS,
  resolveEmbeddingModelDimension,
  loadEmbeddingEnvConfig,
  getEmbeddingDimension,
  getEmbeddingProvider,
  selectEmbeddingModelByDimension,
  getEmbeddingConfigSummary,
  validateEmbeddingConfig,
  reloadEmbeddingConfig,
  isSiliconFlowProvider,
  isOllamaEmbeddingProvider,
  isOpenAIEmbeddingProvider,
};
export type {
  EmbeddingProvider,
  EmbeddingModelConfig,
  EmbeddingEnvConfig,
};

// ==================== SiliconFlow 自定义 Embedding 类 ====================

/**
 * SiliconFlow Embedding 实现
 * 直接调用 SiliconFlow API，避免 LangChain OpenAIEmbeddings 的兼容性问题
 */
class SiliconFlowEmbeddings extends Embeddings {
  private apiKey: string;
  private baseUrl: string;
  private model: string;
  private batchSize: number;
  private dimensions?: number;

  constructor(config: {
    apiKey: string;
    baseUrl?: string;
    model?: string;
    batchSize?: number;
    dimensions?: number;
  }) {
    super({});
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl || 'https://api.siliconflow.cn/v1';
    this.model = config.model || 'BAAI/bge-m3';
    this.batchSize = config.batchSize || 32;
    this.dimensions = config.dimensions;
  }

  /**
   * 嵌入文档列表
   */
  async embedDocuments(texts: string[]): Promise<number[][]> {
    const results: number[][] = [];
    
    // 分批处理
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const batchResults = await this.callApi(batch);
      results.push(...batchResults);
    }
    
    return results;
  }

  /**
   * 嵌入单个查询
   */
  async embedQuery(text: string): Promise<number[]> {
    const results = await this.callApi([text]);
    return results[0];
  }

  /**
   * 调用 SiliconFlow API
   */
  private async callApi(inputs: string[]): Promise<number[][]> {
    const url = `${this.baseUrl}/embeddings`;
    
    // 构建请求体 - 仅包含 SiliconFlow 支持的参数
    const body: {
      model: string;
      input: string[];
      encoding_format: 'float';
      dimensions?: number;
    } = {
      model: this.model,
      input: inputs,
      encoding_format: 'float',
    };
    
    // 仅 Qwen3 系列支持 dimensions 参数
    if (this.dimensions && this.model.includes('Qwen3-Embedding')) {
      body.dimensions = this.dimensions;
    }

    console.log(`[SiliconFlow] 请求 ${inputs.length} 个文本, 模型: ${this.model}`);

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[SiliconFlow] API 错误: ${response.status}`, errorText);
      throw new Error(`SiliconFlow API 错误 (${response.status}): ${errorText}`);
    }

    const data: { data: Array<{ index: number; embedding: number[] }> } = await response.json();
    
    // 提取 embedding 向量
    const embeddings = data.data
      .sort((a, b) => a.index - b.index)
      .map((item) => item.embedding);
    
    console.log(`[SiliconFlow] 成功获取 ${embeddings.length} 个向量, 维度: ${embeddings[0]?.length}`);
    
    return embeddings;
  }
}

// ==================== Embedding 工厂类 ====================

/**
 * Embedding 工厂类 - 统一创建和管理 Embedding 模型实例
 */
export class EmbeddingFactory {
  private static instance: EmbeddingFactory;
  private cache: Map<string, Embeddings> = new Map();

  private get envConfig(): EmbeddingEnvConfig {
    return getEmbeddingEnvState().envConfig;
  }
  
  private constructor() {
    registerEmbeddingCacheClearHook(() => this.clearLocalCache());
    console.log(`[EmbeddingFactory] 初始化完成, 当前提供商: ${this.envConfig.EMBEDDING_PROVIDER}`);
  }
  
  static getInstance(): EmbeddingFactory {
    if (!EmbeddingFactory.instance) {
      EmbeddingFactory.instance = new EmbeddingFactory();
    }
    return EmbeddingFactory.instance;
  }

  private clearLocalCache(): void {
    this.cache.clear();
    console.log('[EmbeddingFactory] 缓存已清空');
  }
  
  /**
   * 重新加载配置
   */
  reloadConfig(): void {
    reloadEmbeddingConfig();
  }
  
  /**
   * 获取当前 Embedding 提供商
   */
  getProvider(): EmbeddingProvider {
    return getEmbeddingProvider();
  }
  
  /**
   * 获取当前环境配置
   */
  getEnvConfig(): EmbeddingEnvConfig {
    return getEmbeddingEnvConfig();
  }
  
  /**
   * 创建 Embedding 实例
   * @param modelName 可选的模型名称
   * @param options 额外配置
   */
  createEmbedding(modelName?: string, options: Partial<EmbeddingModelConfig> = {}): Embeddings {
    modelName ||= getActiveEmbeddingIndex()?.model;
    const provider = options.provider || this.envConfig.EMBEDDING_PROVIDER;
    const cacheKey = `${provider}:${modelName || 'default'}:${JSON.stringify(options)}`;
    
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey)!;
    }
    
    let embedding: Embeddings;
    
    switch (provider) {
      case 'ollama':
        embedding = this.createOllamaEmbedding(modelName, options);
        break;
      case 'siliconflow':
        embedding = this.createSiliconFlowEmbedding(modelName, options);
        break;
      case 'openai':
        embedding = this.createOpenAIEmbedding(modelName, options);
        break;
      case 'custom':
        embedding = this.createCustomEmbedding(modelName, options);
        break;
      default:
        throw new Error(`不支持的 Embedding 提供商: ${provider}`);
    }
    
    this.cache.set(cacheKey, embedding);
    return embedding;
  }
  
  /**
   * 创建 Ollama Embedding
   */
  private createOllamaEmbedding(modelName?: string, options: Partial<EmbeddingModelConfig> = {}): OllamaEmbeddings {
    const actualModel = modelName || this.envConfig.OLLAMA_EMBEDDING_MODEL;
    console.log(`[EmbeddingFactory] 创建 Ollama Embedding: ${actualModel}`);
    
    const requestOptions = options.options?.requestOptions;
    const providerFetch = createProviderAdmissionFetch(
      typeof options.options?.fetch === 'function' ? options.options.fetch as typeof fetch : globalThis.fetch,
      { provider: 'ollama', baseUrl: options.baseUrl || this.envConfig.OLLAMA_BASE_URL }
    );
    const boundedFetch: typeof fetch = (input, init) => {
      const timeoutMs = options.requestTimeoutMs ?? Number(process.env.OLLAMA_EMBEDDING_REQUEST_TIMEOUT_MS ?? 30_000);
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300_000) {
        throw new Error('Ollama embedding request timeout must be an integer between 1000 and 300000 ms.');
      }
      // This embedding instance is cached. Resolve the Ask signal at call time,
      // otherwise cancelling one request could poison another request's client.
      const requestSignal = getAskExecutionSignal();
      const inputSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs),
        ...(requestSignal ? [requestSignal] : []), ...(inputSignal ? [inputSignal] : [])]);
      signal.throwIfAborted();
      return providerFetch(input, { ...init, signal });
    };
    return new OllamaEmbeddings({
      baseUrl: options.baseUrl || this.envConfig.OLLAMA_BASE_URL,
      model: actualModel,
      ...options.options,
      fetch: boundedFetch,
      maxRetries: 0,
      // Admission owns concurrency. The SDK's cached single-slot queue resumes
      // later requests in the first request's async context (and cancellation).
      maxConcurrency: Infinity,
      keepAlive: resolveOllamaRuntimeSettings().keepAlive,
      // Match preloading so a short query never allocates the server's huge default KV cache.
      requestOptions: {
        ...(requestOptions && typeof requestOptions === 'object' ? requestOptions : {}),
        numCtx: OLLAMA_EMBEDDING_NUM_CTX,
        num_ctx: OLLAMA_EMBEDDING_NUM_CTX,
      },
    });
  }
  
  /**
   * 创建 SiliconFlow Embedding
   * 使用自定义的 SiliconFlowEmbeddings 类，避免 LangChain 兼容性问题
   * 
   * SiliconFlow API 仅支持以下参数：
   * - model (必填)
   * - input (必填)
   * - encoding_format (可选: float | base64)
   * - dimensions (可选, 仅 Qwen3 系列支持)
   */
  private createSiliconFlowEmbedding(modelName?: string, options: Partial<EmbeddingModelConfig> = {}): Embeddings {
    const actualModel = modelName || this.envConfig.SILICONFLOW_EMBEDDING_MODEL;
    const apiKey = options.apiKey || this.envConfig.SILICONFLOW_API_KEY;
    const baseUrl = options.baseUrl || this.envConfig.SILICONFLOW_BASE_URL;
    
    if (!apiKey) {
      throw new Error(
        'SiliconFlow API Key 未配置。\n' +
        '请设置 SILICONFLOW_API_KEY 环境变量。\n' +
        '获取 API Key: https://cloud.siliconflow.cn/account/ak'
      );
    }
    
    console.log(`[EmbeddingFactory] 创建 SiliconFlow Embedding: ${actualModel}`);
    console.log(`[EmbeddingFactory] Base URL: ${baseUrl}`);
    
    // 使用自定义的 SiliconFlowEmbeddings 类
    return new SiliconFlowEmbeddings({
      apiKey,
      baseUrl,
      model: actualModel,
      batchSize: Math.min(options.batchSize || 32, 32),
      dimensions: options.dimension,
    });
  }
  
  /**
   * 创建 OpenAI Embedding
   */
  private createOpenAIEmbedding(modelName?: string, options: Partial<EmbeddingModelConfig> = {}): OpenAIEmbeddings {
    const actualModel = modelName || this.envConfig.OPENAI_EMBEDDING_MODEL;
    const apiKey = options.apiKey || this.envConfig.OPENAI_API_KEY;
    const baseUrl = options.baseUrl || this.envConfig.OPENAI_BASE_URL;
    
    if (!apiKey) {
      throw new Error(
        'OpenAI API Key 未配置。\n' +
        '请设置 OPENAI_API_KEY 环境变量。'
      );
    }
    
    console.log(`[EmbeddingFactory] 创建 OpenAI Embedding: ${actualModel}`);
    
    return new OpenAIEmbeddings({
      openAIApiKey: apiKey,
      modelName: actualModel,
      configuration: baseUrl ? { baseURL: baseUrl } : undefined,
      ...options.options,
    });
  }
  
  /**
   * 创建自定义 Embedding (OpenAI 兼容 API)
   */
  private createCustomEmbedding(modelName?: string, options: Partial<EmbeddingModelConfig> = {}): OpenAIEmbeddings {
    const actualModel = modelName || this.envConfig.CUSTOM_EMBEDDING_MODEL || 'default';
    const apiKey = options.apiKey || this.envConfig.CUSTOM_EMBEDDING_API_KEY;
    const baseUrl = options.baseUrl || this.envConfig.CUSTOM_EMBEDDING_BASE_URL;
    
    if (!apiKey || !baseUrl) {
      throw new Error(
        '自定义 Embedding API 配置不完整。\n' +
        '请设置 CUSTOM_EMBEDDING_API_KEY 和 CUSTOM_EMBEDDING_BASE_URL 环境变量。'
      );
    }
    
    console.log(`[EmbeddingFactory] 创建自定义 Embedding: ${actualModel} @ ${baseUrl}`);
    
    return new OpenAIEmbeddings({
      openAIApiKey: apiKey,
      modelName: actualModel,
      configuration: {
        baseURL: baseUrl,
      },
      ...options.options,
    });
  }
  
  // ==================== 辅助方法 ====================
  
  /**
   * 获取当前模型的维度
   * - ollama/siliconflow/openai: 从预定义映射表获取
   * - custom: 优先使用 CUSTOM_EMBEDDING_DIMENSION 环境变量
   */
  getModelDimension(modelName?: string): number {
    return getEmbeddingDimension(modelName);
  }
  
  /**
   * 根据维度选择合适的模型
   */
  selectModelByDimension(targetDimension: number): string {
    return selectEmbeddingModelByDimension(targetDimension);
  }
  
  /**
   * 获取可用模型列表
   */
  getAvailableModels(): { model: string; dimension: number; maxTokens?: number }[] {
    return getAvailableEmbeddingModels();
  }
  
  /**
   * 清空缓存
   */
  clearCache(): void {
    clearEmbeddingFactoryCache();
  }
  
  /**
   * 获取配置摘要
   */
  getConfigSummary(): {
    provider: EmbeddingProvider;
    model: string;
    dimension: number;
    baseUrl: string;
    hasApiKey: boolean;
  } {
    return getBaseEmbeddingConfigSummary();
  }
  
  /**
   * 验证配置是否有效
   */
  validateConfig(): { valid: boolean; errors: string[] } {
    return validateEmbeddingConfig();
  }
}

// ==================== 便捷导出函数 ====================

/**
 * 获取全局 Embedding 工厂实例
 */
export function getEmbeddingFactory(): EmbeddingFactory {
  return EmbeddingFactory.getInstance();
}

/**
 * 快捷创建 Embedding 实例
 */
export function createEmbeddingModel(modelName?: string, options?: Partial<EmbeddingModelConfig>): Embeddings {
  return getEmbeddingFactory().createEmbedding(modelName || getActiveEmbeddingIndex()?.model, options);
}
