/**
 * 统一模型轻量化环境配置、注册表与校验模块（零 LangChain SDK 依赖）
 *
 * 供健康检查、配置读写、模型列表等轻量路径直接导入，避免冷启动时加载
 * `@langchain/ollama` / `@langchain/openai`，同时与 `model-config.ts` 中的
 * `ModelFactory` 共享全局配置状态和动态模型注册表。
 */

import {
  ALL_EMBEDDING_DIMENSIONS,
  getEmbeddingConfigSummary,
  getEmbeddingDimension,
  selectEmbeddingModelByDimension,
  validateEmbeddingConfig,
} from './embedding-config-env';
import type { EmbeddingProvider } from './embedding-config-env';
import { DEFAULT_RUNTIME_MODELS } from './runtime-config-defaults';

// ==================== 类型定义 ====================

/** 模型提供商 */
export type ModelProvider = 'ollama' | 'openai' | 'azure' | 'custom' | 'openrouter' | 'lemonade';

/** 模型类型 */
export type ModelType = 'llm' | 'embedding' | 'reasoning';

/** 模型配置接口 */
export interface ModelConfig {
  provider: ModelProvider;
  modelName: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  /** Per-provider request deadline. Provider-specific options cannot loosen it. */
  requestTimeoutMs?: number;
  /** Request-owned cancellation for transports that do not forward invoke signals. */
  requestSignal?: AbortSignal;
  /** Transport retries. Workflow/business retries remain caller-owned. */
  maxRetries?: number;
  /** 模型维度 (仅 embedding 模型) */
  dimension?: number;
  /** 额外配置 */
  options?: Record<string, unknown>;
}

/** 环境变量配置 */
export interface EnvConfig {
  // 主开关：控制使用本地还是生产模型
  MODEL_PROVIDER: ModelProvider;

  // 推理模型提供商（独立于 LLM）
  REASONING_PROVIDER: ModelProvider;
  // Latency-sensitive task routing
  FAST_LLM_MODEL: string;
  RERANKER_MODEL: string;

  // Provider request budgets
  MODEL_REQUEST_TIMEOUT_MS: number;
  MODEL_MAX_RETRIES: number;
  REASONING_REQUEST_TIMEOUT_MS: number;
  REASONING_MAX_RETRIES: number;

  // Ollama 配置
  OLLAMA_BASE_URL: string;
  OLLAMA_LLM_MODEL: string;
  OLLAMA_EMBEDDING_MODEL: string;
  OLLAMA_REASONING_MODEL: string;

  // OpenAI 配置
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_LLM_MODEL: string;
  OPENAI_EMBEDDING_MODEL: string;
  OPENAI_REASONING_MODEL: string;

  // OpenRouter 配置（OpenAI-compatible）
  OPENROUTER_API_KEY?: string;
  OPENROUTER_BASE_URL: string;
  OPENROUTER_LLM_MODEL: string;
  OPENROUTER_REASONING_MODEL: string;

  // Lemonade 本地 OpenAI-compatible 配置
  LEMONADE_API_KEY?: string;
  LEMONADE_BASE_URL: string;
  LEMONADE_LLM_MODEL: string;
  LEMONADE_REASONING_MODEL: string;

  // Azure OpenAI 配置
  AZURE_OPENAI_API_KEY?: string;
  AZURE_OPENAI_ENDPOINT?: string;
  AZURE_OPENAI_LLM_DEPLOYMENT?: string;
  AZURE_OPENAI_EMBEDDING_DEPLOYMENT?: string;

  // 自定义 LLM API 配置
  CUSTOM_API_KEY?: string;
  CUSTOM_BASE_URL?: string;
  CUSTOM_LLM_MODEL?: string;
  CUSTOM_EMBEDDING_MODEL?: string;

  // 自定义推理模型 API 配置（独立于 LLM）
  CUSTOM_REASONING_API_KEY?: string;
  CUSTOM_REASONING_BASE_URL?: string;
  CUSTOM_REASONING_MODEL?: string;
}

/** 动态模型注册项 */
export interface DynamicModelEntry {
  id: string;
  type: ModelType;
  config: ModelConfig;
  description?: string;
  createdAt: number;
}

// ==================== 常量定义 ====================

/**
 * 默认模型维度映射
 * @deprecated 请使用 embedding-config.ts 中的 ALL_EMBEDDING_DIMENSIONS
 */
export const MODEL_DIMENSIONS: Record<string, number> = ALL_EMBEDDING_DIMENSIONS;

/** 默认模型配置 */
const DEFAULT_OLLAMA_CONFIG = {
  llm: DEFAULT_RUNTIME_MODELS.llm,
  embedding: DEFAULT_RUNTIME_MODELS.embedding,
  fastLlm: DEFAULT_RUNTIME_MODELS.fastLlm,
  reranker: DEFAULT_RUNTIME_MODELS.reranker,
  reasoning: DEFAULT_RUNTIME_MODELS.reasoning,
};

const DEFAULT_OPENAI_CONFIG = {
  llm: 'gpt-4o-mini',
  embedding: 'text-embedding-3-small',
  reasoning: 'gpt-4o',
};

const DEFAULT_OPENROUTER_CONFIG = {
  llm: 'deepseek/deepseek-v4-flash',
  reasoning: 'deepseek/deepseek-v4-pro',
};

const DEFAULT_LEMONADE_CONFIG = {
  llm: 'Gemma-4-26B-A4B-it-GGUF',
  reasoning: 'Gemma-4-26B-A4B-it-GGUF',
};

// ==================== 环境变量解析 ====================

const MODEL_REQUEST_TIMEOUT_DEFAULT_MS = 30_000;
const REASONING_REQUEST_TIMEOUT_DEFAULT_MS = 90_000;
const MODEL_REQUEST_TIMEOUT_MIN_MS = 1_000;
const MODEL_REQUEST_TIMEOUT_MAX_MS = 300_000;
const MODEL_REQUEST_TOTAL_BUDGET_MAX_MS = 300_000;
const MODEL_MAX_RETRIES_DEFAULT = 0;
const MODEL_MAX_RETRIES_LIMIT = 5;

export interface ModelRequestPolicy {
  timeoutMs: number;
  maxRetries: number;
}

function readBoundedInteger(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  const candidate = value === undefined || value === null || value === ''
    ? fallback
    : value;
  const parsed = typeof candidate === 'number' ? candidate : Number(candidate);
  const safeValue = Number.isSafeInteger(parsed)
    ? parsed
    : Number.isSafeInteger(fallback) ? fallback : minimum;
  return Math.max(minimum, Math.min(maximum, safeValue));
}

export function resolveModelRequestPolicy(
  options: Partial<ModelConfig> = {},
  defaults: ModelRequestPolicy = {
    timeoutMs: MODEL_REQUEST_TIMEOUT_DEFAULT_MS,
    maxRetries: MODEL_MAX_RETRIES_DEFAULT,
  }
): ModelRequestPolicy {
  const timeoutMs = readBoundedInteger(
    options.requestTimeoutMs,
    defaults.timeoutMs,
    MODEL_REQUEST_TIMEOUT_MIN_MS,
    MODEL_REQUEST_TIMEOUT_MAX_MS
  );
  const requestedRetries = readBoundedInteger(
    options.maxRetries,
    defaults.maxRetries,
    0,
    MODEL_MAX_RETRIES_LIMIT
  );
  // LangChain applies timeout per transport attempt. Cap retries so one
  // logical model call cannot exceed the global five-minute transport budget.
  const retriesWithinTotalBudget = Math.max(
    0,
    Math.floor(MODEL_REQUEST_TOTAL_BUDGET_MAX_MS / timeoutMs) - 1
  );
  return {
    timeoutMs,
    maxRetries: Math.min(requestedRetries, retriesWithinTotalBudget),
  };
}

/**
 * Ollama supports fetch injection but no constructor-level request timeout.
 * The timeout signal stays attached while the response body streams, so it
 * bounds slow token streams as well as response headers.
 */
export function createModelRequestTimeoutFetch(
  timeoutMs: number,
  fetchImplementation: typeof fetch = globalThis.fetch,
  requestSignal?: AbortSignal
): typeof fetch {
  const policy = resolveModelRequestPolicy({ requestTimeoutMs: timeoutMs });
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const timeoutSignal = AbortSignal.timeout(policy.timeoutMs);
    const signals = [timeoutSignal];
    if (init?.signal) signals.push(init.signal);
    if (init?.signal === undefined && input instanceof Request) signals.push(input.signal);
    if (requestSignal) signals.push(requestSignal);
    const signal = AbortSignal.any(signals);
    return fetchImplementation(input, { ...init, signal });
  }) as typeof fetch;
}

function resolveDefaultFastModel(provider: ModelProvider): string {
  switch (provider) {
    case 'ollama':
      return DEFAULT_OLLAMA_CONFIG.fastLlm;
    case 'openai':
      return DEFAULT_OPENAI_CONFIG.llm;
    case 'openrouter':
      return DEFAULT_OPENROUTER_CONFIG.llm;
    case 'lemonade':
      return DEFAULT_LEMONADE_CONFIG.llm;
    case 'custom':
      return process.env.CUSTOM_LLM_MODEL || 'default';
    case 'azure':
      return process.env.AZURE_OPENAI_LLM_DEPLOYMENT || '';
  }
}

/**
 * 从环境变量读取配置
 */
export function loadEnvConfig(): EnvConfig {
  // 获取主 LLM 提供商
  const llmProvider = (process.env.MODEL_PROVIDER as ModelProvider) || 'ollama';

  // 推理模型提供商：独立配置，默认跟随 LLM 提供商
  const reasoningProvider = (process.env.REASONING_PROVIDER as ModelProvider) || llmProvider;
  const fastLlmModel = process.env.FAST_LLM_MODEL || resolveDefaultFastModel(llmProvider);
  const modelRequestTimeoutMs = readBoundedInteger(
    process.env.MODEL_REQUEST_TIMEOUT_MS,
    MODEL_REQUEST_TIMEOUT_DEFAULT_MS,
    MODEL_REQUEST_TIMEOUT_MIN_MS,
    MODEL_REQUEST_TIMEOUT_MAX_MS
  );
  const modelMaxRetries = readBoundedInteger(
    process.env.MODEL_MAX_RETRIES,
    MODEL_MAX_RETRIES_DEFAULT,
    0,
    MODEL_MAX_RETRIES_LIMIT
  );
  const reasoningRequestTimeoutMs = readBoundedInteger(
    process.env.REASONING_REQUEST_TIMEOUT_MS,
    REASONING_REQUEST_TIMEOUT_DEFAULT_MS,
    MODEL_REQUEST_TIMEOUT_MIN_MS,
    MODEL_REQUEST_TIMEOUT_MAX_MS
  );
  const reasoningMaxRetries = readBoundedInteger(
    process.env.REASONING_MAX_RETRIES,
    MODEL_MAX_RETRIES_DEFAULT,
    0,
    MODEL_MAX_RETRIES_LIMIT
  );
  const modelRequestPolicy = resolveModelRequestPolicy({
    requestTimeoutMs: modelRequestTimeoutMs,
    maxRetries: modelMaxRetries,
  });
  const reasoningRequestPolicy = resolveModelRequestPolicy(
    {
      requestTimeoutMs: reasoningRequestTimeoutMs,
      maxRetries: reasoningMaxRetries,
    },
    { timeoutMs: REASONING_REQUEST_TIMEOUT_DEFAULT_MS, maxRetries: MODEL_MAX_RETRIES_DEFAULT }
  );

  return {
    // 主开关
    MODEL_PROVIDER: llmProvider,

    // 推理模型提供商（独立）
    REASONING_PROVIDER: reasoningProvider,
    FAST_LLM_MODEL: fastLlmModel,
    RERANKER_MODEL: process.env.RERANKER_MODEL || fastLlmModel,
    MODEL_REQUEST_TIMEOUT_MS: modelRequestPolicy.timeoutMs,
    MODEL_MAX_RETRIES: modelRequestPolicy.maxRetries,
    REASONING_REQUEST_TIMEOUT_MS: reasoningRequestPolicy.timeoutMs,
    REASONING_MAX_RETRIES: reasoningRequestPolicy.maxRetries,

    // Ollama
    OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL || 'http://localhost:11434',
    OLLAMA_LLM_MODEL: process.env.OLLAMA_LLM_MODEL || DEFAULT_OLLAMA_CONFIG.llm,
    OLLAMA_EMBEDDING_MODEL: process.env.OLLAMA_EMBEDDING_MODEL || DEFAULT_OLLAMA_CONFIG.embedding,
    OLLAMA_REASONING_MODEL: process.env.OLLAMA_REASONING_MODEL || DEFAULT_OLLAMA_CONFIG.reasoning,

    // OpenAI
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    OPENAI_LLM_MODEL: process.env.OPENAI_LLM_MODEL || DEFAULT_OPENAI_CONFIG.llm,
    OPENAI_EMBEDDING_MODEL: process.env.OPENAI_EMBEDDING_MODEL || DEFAULT_OPENAI_CONFIG.embedding,
    OPENAI_REASONING_MODEL: process.env.OPENAI_REASONING_MODEL || DEFAULT_OPENAI_CONFIG.reasoning,

    // OpenRouter
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    OPENROUTER_BASE_URL: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
    OPENROUTER_LLM_MODEL: process.env.OPENROUTER_LLM_MODEL || DEFAULT_OPENROUTER_CONFIG.llm,
    OPENROUTER_REASONING_MODEL:
      process.env.OPENROUTER_REASONING_MODEL || DEFAULT_OPENROUTER_CONFIG.reasoning,

    // Lemonade
    LEMONADE_API_KEY: process.env.LEMONADE_API_KEY,
    LEMONADE_BASE_URL: process.env.LEMONADE_BASE_URL || 'http://localhost:13305/v1',
    LEMONADE_LLM_MODEL: process.env.LEMONADE_LLM_MODEL || DEFAULT_LEMONADE_CONFIG.llm,
    LEMONADE_REASONING_MODEL:
      process.env.LEMONADE_REASONING_MODEL || DEFAULT_LEMONADE_CONFIG.reasoning,

    // Azure
    AZURE_OPENAI_API_KEY: process.env.AZURE_OPENAI_API_KEY,
    AZURE_OPENAI_ENDPOINT: process.env.AZURE_OPENAI_ENDPOINT,
    AZURE_OPENAI_LLM_DEPLOYMENT: process.env.AZURE_OPENAI_LLM_DEPLOYMENT,
    AZURE_OPENAI_EMBEDDING_DEPLOYMENT: process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT,

    // Custom LLM
    CUSTOM_API_KEY: process.env.CUSTOM_API_KEY,
    CUSTOM_BASE_URL: process.env.CUSTOM_BASE_URL,
    CUSTOM_LLM_MODEL: process.env.CUSTOM_LLM_MODEL,
    CUSTOM_EMBEDDING_MODEL: process.env.CUSTOM_EMBEDDING_MODEL,

    // Custom Reasoning（独立配置，默认复用 Custom LLM 配置）
    CUSTOM_REASONING_API_KEY: process.env.CUSTOM_REASONING_API_KEY || process.env.CUSTOM_API_KEY,
    CUSTOM_REASONING_BASE_URL: process.env.CUSTOM_REASONING_BASE_URL || process.env.CUSTOM_BASE_URL,
    CUSTOM_REASONING_MODEL: process.env.CUSTOM_REASONING_MODEL || 'deepseek-reasoner',
  };
}

// ==================== 模型注册表 ====================

/**
 * 模型注册表 - 管理动态添加的模型
 */
export class ModelRegistry {
  private static instance: ModelRegistry;
  private models: Map<string, DynamicModelEntry> = new Map();

  private constructor() { }

  static getInstance(): ModelRegistry {
    if (!ModelRegistry.instance) {
      ModelRegistry.instance = new ModelRegistry();
    }
    return ModelRegistry.instance;
  }

  /**
   * 注册新模型
   */
  register(entry: Omit<DynamicModelEntry, 'createdAt'>): void {
    const fullEntry: DynamicModelEntry = {
      ...entry,
      createdAt: Date.now(),
    };
    this.models.set(entry.id, fullEntry);
    console.log(`[ModelRegistry] 已注册模型: ${entry.id} (${entry.type})`);
  }

  /**
   * 注销模型
   */
  unregister(id: string): boolean {
    const deleted = this.models.delete(id);
    if (deleted) {
      console.log(`[ModelRegistry] 已注销模型: ${id}`);
    }
    return deleted;
  }

  /**
   * 获取模型配置
   */
  get(id: string): DynamicModelEntry | undefined {
    return this.models.get(id);
  }

  /**
   * 获取所有模型
   */
  getAll(): DynamicModelEntry[] {
    return Array.from(this.models.values());
  }

  /**
   * 按类型获取模型
   */
  getByType(type: ModelType): DynamicModelEntry[] {
    return this.getAll().filter(m => m.type === type);
  }

  /**
   * 检查模型是否存在
   */
  has(id: string): boolean {
    return this.models.has(id);
  }

  /**
   * 清空注册表
   */
  clear(): void {
    this.models.clear();
    console.log('[ModelRegistry] 已清空所有注册模型');
  }
}

// ==================== 全局共享配置状态 ====================

interface ModelEnvState {
  envConfig: EnvConfig;
  registry: ModelRegistry;
  clearCacheHooks: Set<() => void>;
}

const MODEL_ENV_STATE_KEY = '__ragModelEnvState__';

export function getModelEnvState(): ModelEnvState {
  const g = globalThis as Record<string, unknown>;
  let state = g[MODEL_ENV_STATE_KEY] as ModelEnvState | undefined;
  if (!state) {
    state = {
      envConfig: loadEnvConfig(),
      registry: ModelRegistry.getInstance(),
      clearCacheHooks: new Set(),
    };
    g[MODEL_ENV_STATE_KEY] = state;
  }
  return state;
}

export function registerModelClearCacheHook(hook: () => void): void {
  getModelEnvState().clearCacheHooks.add(hook);
}

export function clearModelFactoryCache(): void {
  const hooks = getModelEnvState().clearCacheHooks;
  if (hooks.size === 0) {
    console.log('[ModelFactory] 模型缓存已清空');
    return;
  }
  for (const hook of hooks) {
    hook();
  }
}

export function reloadModelConfig(): void {
  const state = getModelEnvState();
  state.envConfig = loadEnvConfig();
  clearModelFactoryCache();
  console.log(`[ModelFactory] 配置已重新加载, 当前提供商: ${state.envConfig.MODEL_PROVIDER}`);
}

export function getModelEnvConfig(): EnvConfig {
  return { ...getModelEnvState().envConfig };
}

export function registerModel(entry: Omit<DynamicModelEntry, 'createdAt'>): void {
  getModelEnvState().registry.register(entry);
}

export function getRegisteredModels(): DynamicModelEntry[] {
  return getModelEnvState().registry.getAll();
}

/**
 * 获取模型维度
 * 使用独立的 Embedding 配置系统
 */
export function getModelDimension(modelName?: string): number {
  return getEmbeddingDimension(modelName);
}

/**
 * 根据维度选择模型
 * 使用独立的 Embedding 配置系统
 */
export function selectModelByDimension(dimension: number): string {
  return selectEmbeddingModelByDimension(dimension);
}

/**
 * 获取当前 LLM 提供商
 */
export function getCurrentProvider(): ModelProvider {
  return getModelEnvState().envConfig.MODEL_PROVIDER;
}

/**
 * 获取推理模型提供商
 */
export function getReasoningProvider(): ModelProvider {
  return getModelEnvState().envConfig.REASONING_PROVIDER;
}

/**
 * 获取当前配置摘要
 */
export function getConfigSummary(): {
  provider: ModelProvider;
  llmModel: string;
  fastLlmModel: string;
  rerankerModel: string;
  requestPolicy: ModelRequestPolicy;
  reasoningRequestPolicy: ModelRequestPolicy;
  embeddingModel: string;
  embeddingProvider: EmbeddingProvider;
  reasoningModel: string;
  reasoningProvider: ModelProvider;
  reasoningBaseUrl: string;
  hasReasoningApiKey: boolean;
  baseUrl: string;
  hasApiKey: boolean;
  embeddingConfig: ReturnType<typeof getEmbeddingConfigSummary>;
} {
  const envConfig = getModelEnvState().envConfig;
  const provider = envConfig.MODEL_PROVIDER;
  const reasoningProvider = envConfig.REASONING_PROVIDER;
  const embeddingConfig = getEmbeddingConfigSummary();

  let llmModel = '';
  let baseUrl = '';
  let hasApiKey = false;

  switch (provider) {
    case 'openai':
      llmModel = envConfig.OPENAI_LLM_MODEL;
      baseUrl = envConfig.OPENAI_BASE_URL || 'https://api.openai.com';
      hasApiKey = !!envConfig.OPENAI_API_KEY;
      break;
    case 'custom':
      llmModel = envConfig.CUSTOM_LLM_MODEL || '';
      baseUrl = envConfig.CUSTOM_BASE_URL || '';
      hasApiKey = !!envConfig.CUSTOM_API_KEY;
      break;
    case 'openrouter':
      llmModel = envConfig.OPENROUTER_LLM_MODEL;
      baseUrl = envConfig.OPENROUTER_BASE_URL;
      hasApiKey = !!envConfig.OPENROUTER_API_KEY;
      break;
    case 'lemonade':
      llmModel = envConfig.LEMONADE_LLM_MODEL;
      baseUrl = envConfig.LEMONADE_BASE_URL;
      hasApiKey = true;
      break;
    case 'azure':
      llmModel = envConfig.AZURE_OPENAI_LLM_DEPLOYMENT || '';
      baseUrl = envConfig.AZURE_OPENAI_ENDPOINT || '';
      hasApiKey = !!envConfig.AZURE_OPENAI_API_KEY;
      break;
    case 'ollama':
      llmModel = envConfig.OLLAMA_LLM_MODEL;
      baseUrl = envConfig.OLLAMA_BASE_URL;
      hasApiKey = true;
      break;
  }

  // 获取推理模型配置
  let reasoningModel = '';
  let reasoningBaseUrl = '';
  let hasReasoningApiKey = false;

  switch (reasoningProvider) {
    case 'ollama':
      reasoningModel = envConfig.OLLAMA_REASONING_MODEL;
      reasoningBaseUrl = envConfig.OLLAMA_BASE_URL;
      hasReasoningApiKey = true;
      break;
    case 'openai':
      reasoningModel = envConfig.OPENAI_REASONING_MODEL;
      reasoningBaseUrl = envConfig.OPENAI_BASE_URL || 'https://api.openai.com';
      hasReasoningApiKey = !!envConfig.OPENAI_API_KEY;
      break;
    case 'custom':
      reasoningModel = envConfig.CUSTOM_REASONING_MODEL || '';
      reasoningBaseUrl = envConfig.CUSTOM_REASONING_BASE_URL || '';
      hasReasoningApiKey = !!envConfig.CUSTOM_REASONING_API_KEY;
      break;
    case 'openrouter':
      reasoningModel = envConfig.OPENROUTER_REASONING_MODEL;
      reasoningBaseUrl = envConfig.OPENROUTER_BASE_URL;
      hasReasoningApiKey = !!envConfig.OPENROUTER_API_KEY;
      break;
    case 'lemonade':
      reasoningModel = envConfig.LEMONADE_REASONING_MODEL;
      reasoningBaseUrl = envConfig.LEMONADE_BASE_URL;
      hasReasoningApiKey = true;
      break;
    case 'azure':
      reasoningModel = envConfig.AZURE_OPENAI_LLM_DEPLOYMENT || '';
      reasoningBaseUrl = envConfig.AZURE_OPENAI_ENDPOINT || '';
      hasReasoningApiKey = !!envConfig.AZURE_OPENAI_API_KEY;
      break;
  }

  return {
    provider,
    llmModel,
    fastLlmModel: envConfig.FAST_LLM_MODEL,
    rerankerModel: envConfig.RERANKER_MODEL,
    requestPolicy: {
      timeoutMs: envConfig.MODEL_REQUEST_TIMEOUT_MS,
      maxRetries: provider === 'ollama' ? 0 : envConfig.MODEL_MAX_RETRIES,
    },
    reasoningRequestPolicy: {
      timeoutMs: envConfig.REASONING_REQUEST_TIMEOUT_MS,
      maxRetries: reasoningProvider === 'ollama' ? 0 : envConfig.REASONING_MAX_RETRIES,
    },
    baseUrl,
    hasApiKey,
    embeddingModel: embeddingConfig.model,
    embeddingProvider: embeddingConfig.provider,
    reasoningModel,
    reasoningProvider,
    reasoningBaseUrl,
    hasReasoningApiKey,
    embeddingConfig,
  };
}

/**
 * 验证模型与 Embedding 配置是否有效
 */
export function validateModelConfig(): {
  valid: boolean;
  errors: string[];
  embeddingValidation: ReturnType<typeof validateEmbeddingConfig>;
} {
  const errors: string[] = [];
  const envConfig = getModelEnvState().envConfig;
  const provider = envConfig.MODEL_PROVIDER;

  switch (provider) {
    case 'openai':
      if (!envConfig.OPENAI_API_KEY) {
        errors.push('OPENAI_API_KEY 环境变量未设置');
      }
      break;

    case 'azure':
      if (!envConfig.AZURE_OPENAI_API_KEY) {
        errors.push('AZURE_OPENAI_API_KEY 环境变量未设置');
      }
      if (!envConfig.AZURE_OPENAI_ENDPOINT) {
        errors.push('AZURE_OPENAI_ENDPOINT 环境变量未设置');
      }
      if (!envConfig.AZURE_OPENAI_LLM_DEPLOYMENT) {
        errors.push('AZURE_OPENAI_LLM_DEPLOYMENT 环境变量未设置');
      }
      break;

    case 'custom':
      if (!envConfig.CUSTOM_API_KEY) {
        errors.push('CUSTOM_API_KEY 环境变量未设置');
      }
      if (!envConfig.CUSTOM_BASE_URL) {
        errors.push('CUSTOM_BASE_URL 环境变量未设置');
      }
      break;

    case 'openrouter':
      if (!envConfig.OPENROUTER_API_KEY) {
        errors.push('OPENROUTER_API_KEY 环境变量未设置');
      }
      if (!envConfig.OPENROUTER_BASE_URL) {
        errors.push('OPENROUTER_BASE_URL 环境变量未设置');
      }
      break;

    case 'lemonade':
      if (!envConfig.LEMONADE_BASE_URL) {
        errors.push('LEMONADE_BASE_URL 环境变量未设置');
      }
      break;

    case 'ollama':
      // Ollama 不需要 API Key，但需要确保服务可用
      break;
  }

  // 同时验证 Embedding 配置
  const embeddingValidation = validateEmbeddingConfig();

  return {
    valid: errors.length === 0 && embeddingValidation.valid,
    errors: [...errors, ...embeddingValidation.errors],
    embeddingValidation,
  };
}

// ==================== 类型守卫 ====================

/**
 * 检查是否为 Ollama 提供商
 */
export function isOllamaProvider(): boolean {
  return getCurrentProvider() === 'ollama';
}

/**
 * 检查是否为 OpenAI 提供商
 */
export function isOpenAIProvider(): boolean {
  return getCurrentProvider() === 'openai';
}

/**
 * 检查是否为 Azure OpenAI 提供商
 */
export function isAzureOpenAIProvider(): boolean {
  return getCurrentProvider() === 'azure';
}

/**
 * 检查是否为 Custom API 提供商
 */
export function isCustomAPIProvider(): boolean {
  return getCurrentProvider() === 'custom';
}

/**
 * 检查是否为 Custom 提供商
 */
export function isCustomProvider(): boolean {
  return getCurrentProvider() === 'custom';
}

/**
 * 检查是否为 OpenRouter 提供商
 */
export function isOpenRouterProvider(): boolean {
  return getCurrentProvider() === 'openrouter';
}

/**
 * 检查是否为 Lemonade 提供商
 */
export function isLemonadeProvider(): boolean {
  return getCurrentProvider() === 'lemonade';
}
