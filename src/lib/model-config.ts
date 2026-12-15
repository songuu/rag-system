/**
 * 统一模型配置系统
 * 
 * 支持通过环境变量控制使用本地 Ollama 或生产 API (OpenAI/Azure/其他)
 * 
 * 架构设计：
 * 1. ModelProvider: 模型提供商枚举 (ollama, openai, azure, custom)
 * 2. ModelType: 模型类型枚举 (llm, embedding, reasoning)
 * 3. ModelConfig: 模型配置接口
 * 4. ModelFactory: 模型工厂类，统一创建模型实例
 * 5. ModelRegistry: 模型注册表，支持动态添加模型
 * 
 * 注意：Embedding 已独立到 embedding-config.ts
 * - LLM 提供商由 MODEL_PROVIDER 控制
 * - Embedding 提供商由 EMBEDDING_PROVIDER 控制
 * - 两者完全解耦，可独立配置
 */

import { ChatOllama, OllamaEmbeddings } from '@langchain/ollama';
import { AzureChatOpenAI, ChatOpenAI } from '@langchain/openai';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { Embeddings } from '@langchain/core/embeddings';

// 导入独立的 Embedding 配置系统
import { getEmbeddingFactory } from './embedding-config';
import type { EmbeddingModelConfig } from './embedding-config-env';
import {
  MODEL_DIMENSIONS,
  resolveModelRequestPolicy,
  createModelRequestTimeoutFetch,
  loadEnvConfig,
  getModelEnvState,
  registerModelClearCacheHook,
  clearModelFactoryCache,
  reloadModelConfig,
  getModelEnvConfig,
  registerModel,
  getRegisteredModels,
  getModelDimension,
  selectModelByDimension,
  getCurrentProvider,
  getReasoningProvider,
  getConfigSummary,
  validateModelConfig,
  isOllamaProvider,
  isOpenAIProvider,
  isAzureOpenAIProvider,
  isCustomAPIProvider,
  isCustomProvider,
  isOpenRouterProvider,
  isLemonadeProvider,
} from './model-config-env';
import type {
  ModelProvider,
  ModelType,
  ModelConfig,
  EnvConfig,
  DynamicModelEntry,
  ModelRequestPolicy,
} from './model-config-env';
import { resolveOllamaRuntimeSettings } from './ollama-readiness';
import { createLangChainTextModelClient } from './models/langchain-text-model';
import type { TextModelClient } from './models/text-model';
import { createProviderAdmissionFetch } from './models/provider-admission';

export {
  MODEL_DIMENSIONS,
  resolveModelRequestPolicy,
  createModelRequestTimeoutFetch,
  loadEnvConfig,
  getModelDimension,
  selectModelByDimension,
  getCurrentProvider,
  getReasoningProvider,
  getConfigSummary,
  validateModelConfig,
  isOllamaProvider,
  isOpenAIProvider,
  isAzureOpenAIProvider,
  isCustomAPIProvider,
  isCustomProvider,
  isOpenRouterProvider,
  isLemonadeProvider,
};
export type {
  ModelProvider,
  ModelType,
  ModelConfig,
  EnvConfig,
  DynamicModelEntry,
  ModelRequestPolicy,
};

/** 模型实例缓存 */
interface ModelCache {
  llm: Map<string, BaseChatModel>;
  embedding: Map<string, Embeddings>;
  reasoning: Map<string, BaseChatModel>;
}

// ==================== 模型工厂 ====================

/**
 * 模型工厂类 - 统一创建和管理模型实例
 */
export class ModelFactory {
  private static instance: ModelFactory;
  private cache: ModelCache = {
    llm: new Map(),
    embedding: new Map(),
    reasoning: new Map(),
  };

  private get envConfig(): EnvConfig {
    return getModelEnvState().envConfig;
  }

  private constructor() {
    registerModelClearCacheHook(() => this.clearLocalCache());
    console.log(`[ModelFactory] 初始化完成, 当前提供商: ${this.envConfig.MODEL_PROVIDER}`);
  }

  static getInstance(): ModelFactory {
    if (!ModelFactory.instance) {
      ModelFactory.instance = new ModelFactory();
    }
    return ModelFactory.instance;
  }

  private clearLocalCache(): void {
    this.cache.llm.clear();
    this.cache.embedding.clear();
    this.cache.reasoning.clear();
    console.log('[ModelFactory] 模型缓存已清空');
  }

  /**
   * 重新加载环境配置
   */
  reloadConfig(): void {
    reloadModelConfig();
  }

  /**
   * 获取当前提供商
   */
  getProvider(): ModelProvider {
    return getCurrentProvider();
  }

  /**
   * 获取当前环境配置
   */
  getEnvConfig(): EnvConfig {
    return getModelEnvConfig();
  }

  /**
   * 动态注册模型
   */
  registerModel(entry: Omit<DynamicModelEntry, 'createdAt'>): void {
    registerModel(entry);
  }

  /**
   * 获取已注册的模型列表
   */
  getRegisteredModels(): DynamicModelEntry[] {
    return getRegisteredModels();
  }

  // ==================== LLM 模型 ====================

  /**
   * 创建 LLM 模型实例
   * @param modelName 可选的模型名称，不提供则使用环境变量配置
   * @param options 额外配置选项。options.provider 可用于 OpenMAIC per-stage 路由。
   */
  createLLM(modelName?: string, options: Partial<ModelConfig> = {}): BaseChatModel {
    if (options.maxTokens !== undefined
      && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 1 || options.maxTokens > 65_536)) {
      throw new Error('Model maxTokens must be an integer between 1 and 65536.');
    }
    const provider = options.provider || this.envConfig.MODEL_PROVIDER;
    const cacheKey = `${provider}:${modelName || 'default'}:${JSON.stringify(options)}`;

    // 检查缓存
    // AbortSignal serializes to {}, so request-owned models must never enter
    // the shared cache or inherit another request's cancellation lifecycle.
    if (!options.requestSignal && this.cache.llm.has(cacheKey)) {
      return this.cache.llm.get(cacheKey)!;
    }

    let llm: BaseChatModel;

    switch (provider) {
      case 'ollama':
        llm = this.createOllamaLLM(modelName, options);
        break;
      case 'openai':
        llm = this.createOpenAILLM(modelName, options);
        break;
      case 'azure':
        llm = this.createAzureLLM(modelName, options);
        break;
      case 'custom':
        llm = this.createCustomLLM(modelName, options);
        break;
      case 'openrouter':
        llm = this.createOpenRouterLLM(modelName, options);
        break;
      case 'lemonade':
        llm = this.createLemonadeLLM(modelName, options);
        break;
      default:
        throw new Error(`不支持的模型提供商: ${provider}`);
    }

    if (!options.requestSignal) this.cache.llm.set(cacheKey, llm);
    return llm;
  }

  private createOllamaLLM(modelName?: string, options: Partial<ModelConfig> = {}): ChatOllama {
    const actualModel = modelName || this.envConfig.OLLAMA_LLM_MODEL;
    const extra = (options.options || {}) as Record<string, unknown>;
    const runtimeSettings = resolveOllamaRuntimeSettings();
    const requestPolicy = resolveModelRequestPolicy(options, {
      timeoutMs: this.envConfig.MODEL_REQUEST_TIMEOUT_MS,
      maxRetries: this.envConfig.MODEL_MAX_RETRIES,
    });
    // 提供合理的默认 num_ctx，避免上下文不足导致 prompt 截断重算
    const numCtx = typeof extra.num_ctx === 'number'
      ? extra.num_ctx
      : typeof extra.numCtx === 'number'
        ? extra.numCtx
        : runtimeSettings.numCtx;
    console.log(`[ModelFactory] 创建 Ollama LLM: ${actualModel} (num_ctx=${numCtx}${extra.format ? `, format=${extra.format}` : ''})`);

    return new ChatOllama({
      ...extra,
      // The common output budget must take precedence over provider extras.
      ...(options.maxTokens === undefined ? {} : { numPredict: options.maxTokens }),
      baseUrl: options.baseUrl || this.envConfig.OLLAMA_BASE_URL,
      model: actualModel,
      temperature: options.temperature ?? 0.7,
      numCtx,
      keepAlive: runtimeSettings.keepAlive,
      maxRetries: 0,
      fetch: createModelRequestTimeoutFetch(requestPolicy.timeoutMs, createProviderAdmissionFetch(globalThis.fetch, {
        provider: 'ollama', baseUrl: options.baseUrl || this.envConfig.OLLAMA_BASE_URL,
      }), options.requestSignal),
    });
  }

  private createOpenAILLM(modelName?: string, options: Partial<ModelConfig> = {}): ChatOpenAI {
    const actualModel = modelName || this.envConfig.OPENAI_LLM_MODEL;
    const apiKey = options.apiKey || this.envConfig.OPENAI_API_KEY;
    const baseURL = options.baseUrl || this.envConfig.OPENAI_BASE_URL;
    const requestPolicy = resolveModelRequestPolicy(options, {
      timeoutMs: this.envConfig.MODEL_REQUEST_TIMEOUT_MS,
      maxRetries: this.envConfig.MODEL_MAX_RETRIES,
    });

    if (!apiKey) {
      throw new Error('OpenAI API Key 未配置。请设置 OPENAI_API_KEY 环境变量。');
    }

    console.log(`[ModelFactory] 创建 OpenAI LLM: ${actualModel}`);

    return new ChatOpenAI({
      ...options.options,
      apiKey,
      modelName: actualModel,
      temperature: options.temperature ?? 0.7,
      maxTokens: options.maxTokens,
      configuration: baseURL ? { baseURL } : undefined,
      timeout: requestPolicy.timeoutMs,
      maxRetries: requestPolicy.maxRetries,
    });
  }

  private createAzureLLM(modelName?: string, options: Partial<ModelConfig> = {}): AzureChatOpenAI {
    const deployment = modelName || this.envConfig.AZURE_OPENAI_LLM_DEPLOYMENT;
    const apiKey = options.apiKey || this.envConfig.AZURE_OPENAI_API_KEY;
    const endpoint = options.baseUrl || this.envConfig.AZURE_OPENAI_ENDPOINT;
    const requestPolicy = resolveModelRequestPolicy(options, {
      timeoutMs: this.envConfig.MODEL_REQUEST_TIMEOUT_MS,
      maxRetries: this.envConfig.MODEL_MAX_RETRIES,
    });

    if (!apiKey || !endpoint || !deployment) {
      throw new Error(
        'Azure OpenAI 配置不完整。请设置 AZURE_OPENAI_API_KEY、AZURE_OPENAI_ENDPOINT 和 AZURE_OPENAI_LLM_DEPLOYMENT。'
      );
    }

    console.log(`[ModelFactory] 创建 Azure OpenAI LLM: ${deployment}`);

    return new AzureChatOpenAI({
      ...options.options,
      azureOpenAIApiKey: apiKey,
      azureOpenAIEndpoint: endpoint,
      azureOpenAIApiDeploymentName: deployment,
      temperature: options.temperature ?? 0.7,
      maxTokens: options.maxTokens,
      timeout: requestPolicy.timeoutMs,
      maxRetries: requestPolicy.maxRetries,
    });
  }

  private createCustomLLM(modelName?: string, options: Partial<ModelConfig> = {}): ChatOpenAI {
    const actualModel = modelName || this.envConfig.CUSTOM_LLM_MODEL || 'default';
    const apiKey = options.apiKey || this.envConfig.CUSTOM_API_KEY;
    const baseUrl = options.baseUrl || this.envConfig.CUSTOM_BASE_URL;
    const requestPolicy = resolveModelRequestPolicy(options, {
      timeoutMs: this.envConfig.MODEL_REQUEST_TIMEOUT_MS,
      maxRetries: this.envConfig.MODEL_MAX_RETRIES,
    });

    if (!apiKey || !baseUrl) {
      throw new Error('自定义 API 配置不完整。请设置 CUSTOM_API_KEY 和 CUSTOM_BASE_URL。');
    }

    // Base URLs may identify private infrastructure; never emit them in logs.
    console.log(`[ModelFactory] 创建自定义 LLM: ${actualModel}`);

    // 使用 OpenAI 兼容 API
    return new ChatOpenAI({
      ...options.options,
      apiKey,
      model: actualModel,
      temperature: options.temperature ?? 0.7,
      maxTokens: options.maxTokens,
      configuration: {
        baseURL: baseUrl,
      },
      timeout: requestPolicy.timeoutMs,
      maxRetries: requestPolicy.maxRetries,
    });
  }

  private createOpenRouterLLM(modelName?: string, options: Partial<ModelConfig> = {}): ChatOpenAI {
    const actualModel = modelName || this.envConfig.OPENROUTER_LLM_MODEL;
    const apiKey = options.apiKey || this.envConfig.OPENROUTER_API_KEY;
    const baseUrl = options.baseUrl || this.envConfig.OPENROUTER_BASE_URL;

    if (!apiKey) {
      throw new Error('OpenRouter API Key 未配置。请设置 OPENROUTER_API_KEY 环境变量。');
    }

    console.log(`[ModelFactory] 创建 OpenRouter LLM: ${actualModel}`);

    return this.createOpenAICompatibleLLM({
      label: 'OpenRouter',
      modelName: actualModel,
      apiKey,
      baseUrl,
      temperature: options.temperature ?? 0.7,
      maxTokens: options.maxTokens,
      options: options.options,
      requestTimeoutMs: options.requestTimeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  private createLemonadeLLM(modelName?: string, options: Partial<ModelConfig> = {}): ChatOpenAI {
    const actualModel = modelName || this.envConfig.LEMONADE_LLM_MODEL;
    const apiKey = options.apiKey || this.envConfig.LEMONADE_API_KEY || 'lemonade';
    const baseUrl = options.baseUrl || this.envConfig.LEMONADE_BASE_URL;

    console.log(`[ModelFactory] 创建 Lemonade LLM: ${actualModel} @ ${baseUrl}`);

    return this.createOpenAICompatibleLLM({
      label: 'Lemonade',
      modelName: actualModel,
      apiKey,
      baseUrl,
      temperature: options.temperature ?? 0.7,
      maxTokens: options.maxTokens,
      options: options.options,
      requestTimeoutMs: options.requestTimeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  private createOpenAICompatibleLLM({
    label,
    modelName,
    apiKey,
    baseUrl,
    temperature,
    maxTokens,
    options,
    requestTimeoutMs,
    maxRetries,
  }: {
    label: string;
    modelName: string;
    apiKey: string;
    baseUrl: string;
    temperature: number;
    maxTokens?: number;
    options?: Record<string, unknown>;
    requestTimeoutMs?: number;
    maxRetries?: number;
  }): ChatOpenAI {
    if (!baseUrl) {
      throw new Error(`${label} Base URL 未配置。`);
    }

    const requestPolicy = resolveModelRequestPolicy(
      { requestTimeoutMs, maxRetries },
      {
        timeoutMs: this.envConfig.MODEL_REQUEST_TIMEOUT_MS,
        maxRetries: this.envConfig.MODEL_MAX_RETRIES,
      }
    );
    return new ChatOpenAI({
      ...options,
      apiKey,
      model: modelName,
      temperature,
      maxTokens,
      configuration: {
        baseURL: baseUrl,
      },
      timeout: requestPolicy.timeoutMs,
      maxRetries: requestPolicy.maxRetries,
    });
  }

  // ==================== Embedding 模型 ====================

  /**
   * 创建 Embedding 模型实例
   * 
   * 注意：Embedding 现在使用独立配置系统 (embedding-config.ts)
   * - Embedding 提供商由 EMBEDDING_PROVIDER 环境变量控制
   * - 与 LLM 提供商 (MODEL_PROVIDER) 完全解耦
   * 
   * @param modelName 可选的模型名称
   * @param options 额外配置选项
   */
  createEmbedding(modelName?: string, options: Partial<ModelConfig> = {}): Embeddings {
    // 委托给独立的 Embedding 配置系统
    const embeddingFactory = getEmbeddingFactory();

    // 转换配置格式
    const embeddingOptions: Partial<EmbeddingModelConfig> = {
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      dimension: options.dimension,
      requestTimeoutMs: options.requestTimeoutMs,
      options: options.options,
    };

    return embeddingFactory.createEmbedding(modelName, embeddingOptions);
  }

  // ==================== Reasoning 模型 ====================

  /**
   * 获取推理模型提供商
   */
  getReasoningProvider(): ModelProvider {
    return this.envConfig.REASONING_PROVIDER;
  }

  /**
   * 创建推理模型实例 (用于复杂推理任务)
   * 使用独立的 REASONING_PROVIDER 配置
   * @param modelName 可选的模型名称
   * @param options 额外配置选项
   */
  createReasoningModel(modelName?: string, options: Partial<ModelConfig> = {}): BaseChatModel {
    // 使用独立的推理模型提供商
    const provider = this.envConfig.REASONING_PROVIDER;
    const cacheKey = `reasoning:${provider}:${modelName || 'default'}:${JSON.stringify(options)}`;

    if (this.cache.reasoning.has(cacheKey)) {
      return this.cache.reasoning.get(cacheKey)!;
    }

    const requestPolicy = resolveModelRequestPolicy(options, {
      timeoutMs: this.envConfig.REASONING_REQUEST_TIMEOUT_MS,
      maxRetries: this.envConfig.REASONING_MAX_RETRIES,
    });
    // 推理模型通常需要更低的 temperature
    const reasoningOptions = {
      ...options,
      temperature: options.temperature ?? 0,
      requestTimeoutMs: requestPolicy.timeoutMs,
      maxRetries: requestPolicy.maxRetries,
    };

    let model: BaseChatModel;

    switch (provider) {
      case 'ollama':
        const ollamaModel = modelName || this.envConfig.OLLAMA_REASONING_MODEL;
        console.log(`[ModelFactory] 创建 Ollama 推理模型: ${ollamaModel}`);
        model = this.createOllamaLLM(ollamaModel, reasoningOptions);
        break;

      case 'openai':
        const openaiModel = modelName || this.envConfig.OPENAI_REASONING_MODEL;
        console.log(`[ModelFactory] 创建 OpenAI 推理模型: ${openaiModel}`);
        model = this.createOpenAILLM(openaiModel, reasoningOptions);
        break;

      case 'azure':
        // Azure 使用 LLM 部署
        console.log(`[ModelFactory] 创建 Azure 推理模型`);
        model = this.createAzureLLM(modelName, reasoningOptions);
        break;

      case 'custom':
        // 使用独立的 Custom Reasoning 配置
        const customModel = modelName || this.envConfig.CUSTOM_REASONING_MODEL;
        const apiKey = this.envConfig.CUSTOM_REASONING_API_KEY;
        const baseUrl = this.envConfig.CUSTOM_REASONING_BASE_URL;
        
        if (!apiKey || !baseUrl) {
          throw new Error('[ModelFactory] Custom Reasoning 需要配置 CUSTOM_REASONING_API_KEY 和 CUSTOM_REASONING_BASE_URL');
        }

        console.log(`[ModelFactory] 创建 Custom 推理模型: ${customModel} @ ${baseUrl}`);
        model = new ChatOpenAI({
          ...reasoningOptions.options,
          apiKey: apiKey,
          model: customModel,
          temperature: reasoningOptions.temperature,
          maxTokens: reasoningOptions.maxTokens,
          configuration: {
            baseURL: baseUrl,
          },
          timeout: requestPolicy.timeoutMs,
          maxRetries: requestPolicy.maxRetries,
        });
        break;

      case 'openrouter': {
        const openRouterModel = modelName || this.envConfig.OPENROUTER_REASONING_MODEL;
        const apiKey = reasoningOptions.apiKey || this.envConfig.OPENROUTER_API_KEY;
        const baseUrl = reasoningOptions.baseUrl || this.envConfig.OPENROUTER_BASE_URL;

        if (!apiKey) {
          throw new Error('[ModelFactory] OpenRouter Reasoning 需要配置 OPENROUTER_API_KEY');
        }

        console.log(`[ModelFactory] 创建 OpenRouter 推理模型: ${openRouterModel}`);
        model = this.createOpenAICompatibleLLM({
          label: 'OpenRouter Reasoning',
          modelName: openRouterModel,
          apiKey,
          baseUrl,
          temperature: reasoningOptions.temperature,
          maxTokens: reasoningOptions.maxTokens,
          options: reasoningOptions.options,
          requestTimeoutMs: requestPolicy.timeoutMs,
          maxRetries: requestPolicy.maxRetries,
        });
        break;
      }

      case 'lemonade': {
        const lemonadeModel = modelName || this.envConfig.LEMONADE_REASONING_MODEL;
        const apiKey = reasoningOptions.apiKey || this.envConfig.LEMONADE_API_KEY || 'lemonade';
        const baseUrl = reasoningOptions.baseUrl || this.envConfig.LEMONADE_BASE_URL;

        console.log(`[ModelFactory] 创建 Lemonade 推理模型: ${lemonadeModel} @ ${baseUrl}`);
        model = this.createOpenAICompatibleLLM({
          label: 'Lemonade Reasoning',
          modelName: lemonadeModel,
          apiKey,
          baseUrl,
          temperature: reasoningOptions.temperature,
          maxTokens: reasoningOptions.maxTokens,
          options: reasoningOptions.options,
          requestTimeoutMs: requestPolicy.timeoutMs,
          maxRetries: requestPolicy.maxRetries,
        });
        break;
      }

      default:
        throw new Error(`不支持的推理模型提供商: ${provider}`);
    }

    this.cache.reasoning.set(cacheKey, model);
    return model;
  }

  // ==================== 辅助方法 ====================

  /**
   * 获取模型维度
   * 使用独立的 Embedding 配置系统
   */
  getModelDimension(modelName?: string): number {
    return getModelDimension(modelName);
  }

  /**
   * 根据维度选择合适的模型
   * 使用独立的 Embedding 配置系统
   */
  selectModelByDimension(dimension: number): string {
    return selectModelByDimension(dimension);
  }

  /**
   * 清空模型缓存
   */
  clearCache(): void {
    clearModelFactoryCache();
  }

  /**
   * 获取当前配置摘要
   */
  getConfigSummary() {
    return getConfigSummary();
  }

  /**
   * 验证配置是否有效
   */
  validateConfig() {
    return validateModelConfig();
  }
}

// ==================== 便捷导出函数 ====================

/**
 * 获取全局模型工厂实例
 */
export function getModelFactory(): ModelFactory {
  return ModelFactory.getInstance();
}

/**
 * 快捷创建 LLM
 */
export function createLLM(modelName?: string, options?: Partial<ModelConfig>): BaseChatModel {
  return getModelFactory().createLLM(modelName, options);
}

/** Text-only consumers share the existing model policy without depending on LangChain. */
export function createTextModelClient(modelName?: string, options?: Partial<ModelConfig>): TextModelClient {
  return createLangChainTextModelClient(createLLM(modelName, options));
}

/**
 * 快捷创建 Embedding
 */
export function createEmbedding(modelName?: string, options?: Partial<ModelConfig>): Embeddings {
  return getModelFactory().createEmbedding(modelName, options);
}

/**
 * 快捷创建推理模型
 */
export function createReasoningModel(modelName?: string, options?: Partial<ModelConfig>): BaseChatModel {
  return getModelFactory().createReasoningModel(modelName, options);
}

// ==================== 原有兼容层 ====================

/**
 * 兼容旧版 OllamaEmbeddings 导出
 * @deprecated 请使用 createEmbedding()
 */
export function getOllamaEmbeddings(modelName?: string): OllamaEmbeddings {
  const factory = getModelFactory();
  if (factory.getProvider() !== 'ollama') {
    console.warn('[ModelFactory] 当前提供商不是 Ollama，但请求了 OllamaEmbeddings');
  }
  return factory.createEmbedding(modelName) as OllamaEmbeddings;
}

/**
 * 兼容旧版 ChatOllama 导出
 * @deprecated 请使用 createLLM()
 */
export function getChatOllama(modelName?: string): ChatOllama {
  const factory = getModelFactory();
  if (factory.getProvider() !== 'ollama') {
    console.warn('[ModelFactory] 当前提供商不是 Ollama，但请求了 ChatOllama');
  }
  return factory.createLLM(modelName) as ChatOllama;
}
