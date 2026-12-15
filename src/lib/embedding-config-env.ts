/**
 * Embedding 轻量化环境配置与元数据模块（零 LangChain SDK 依赖）
 *
 * 供健康检查、配置查询、模型列表等读路径直接导入，避免冷启动时加载
 * `@langchain/ollama` / `@langchain/openai` 造成数秒级延迟，同时与
 * `embedding-config.ts` 中的 `EmbeddingFactory` 共享全局配置状态。
 */

import { getActiveEmbeddingIndex } from './embedding-index-state';

// ==================== 类型定义 ====================

/** Embedding 提供商类型 */
export type EmbeddingProvider = 'ollama' | 'siliconflow' | 'openai' | 'custom';

/** Embedding 模型配置 */
export interface EmbeddingModelConfig {
  provider: EmbeddingProvider;
  modelName: string;
  apiKey?: string;
  baseUrl?: string;
  dimension: number;
  maxTokens?: number;
  batchSize?: number;
  /** Per-client Ollama transport budget; ordinary clients keep the environment default. */
  requestTimeoutMs?: number;
  options?: Record<string, unknown>;
}

/** Embedding 环境配置 */
export interface EmbeddingEnvConfig {
  // 主开关：控制使用哪个 Embedding 提供商
  EMBEDDING_PROVIDER: EmbeddingProvider;

  // Ollama Embedding 配置
  OLLAMA_BASE_URL: string;
  OLLAMA_EMBEDDING_MODEL: string;

  // SiliconFlow Embedding 配置
  SILICONFLOW_API_KEY?: string;
  SILICONFLOW_BASE_URL: string;
  SILICONFLOW_EMBEDDING_MODEL: string;

  // OpenAI Embedding 配置
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_EMBEDDING_MODEL: string;

  // 自定义 API 配置
  CUSTOM_EMBEDDING_API_KEY?: string;
  CUSTOM_EMBEDDING_BASE_URL?: string;
  CUSTOM_EMBEDDING_MODEL?: string;
  CUSTOM_EMBEDDING_DIMENSION?: number;  // 自定义模型的维度（仅 custom 提供商使用）
}

// ==================== 常量定义 ====================

/**
 * SiliconFlow 支持的 Embedding 模型
 * 参考: https://docs.siliconflow.cn/cn/api-reference/embeddings/create-embeddings
 */
export const SILICONFLOW_MODELS = {
  // BGE 系列
  'BAAI/bge-large-zh-v1.5': { dimension: 1024, maxTokens: 512 },
  'BAAI/bge-large-en-v1.5': { dimension: 1024, maxTokens: 512 },
  'BAAI/bge-m3': { dimension: 1024, maxTokens: 8192 },
  'Pro/BAAI/bge-m3': { dimension: 1024, maxTokens: 8192 },

  // Qwen3 Embedding 系列 (支持可变维度)
  'Qwen/Qwen3-Embedding-8B': { dimension: 4096, maxTokens: 32768, supportsDimension: true },
  'Qwen/Qwen3-Embedding-4B': { dimension: 2560, maxTokens: 32768, supportsDimension: true },
  'Qwen/Qwen3-Embedding-0.6B': { dimension: 1024, maxTokens: 32768, supportsDimension: true },

  // 网易有道
  'netease-youdao/bce-embedding-base_v1': { dimension: 768, maxTokens: 512 },
} as const;

/** Ollama Embedding 模型维度映射 */
export const OLLAMA_EMBEDDING_MODELS = {
  'nomic-embed-text': { dimension: 768 },
  'nomic-embed-text-v2-moe': { dimension: 768 },
  'bge-m3': { dimension: 1024 },
  'bge-large': { dimension: 1024 },
  'all-minilm': { dimension: 384 },
  'mxbai-embed-large': { dimension: 1024 },
  'snowflake-arctic-embed': { dimension: 1024 },
  'qwen3-embedding': { dimension: 4096 },
  'qwen3-embedding:8b': { dimension: 4096 },
  'qwen3-embedding:4b': { dimension: 2560 },
  'qwen3-embedding:0.6b': { dimension: 1024 },
} as const;

/** OpenAI Embedding 模型维度映射 */
export const OPENAI_EMBEDDING_MODELS = {
  'text-embedding-3-small': { dimension: 1536 },
  'text-embedding-3-large': { dimension: 3072 },
  'text-embedding-ada-002': { dimension: 1536 },
} as const;

/** 所有模型维度映射 (合并) */
export const ALL_EMBEDDING_DIMENSIONS: Record<string, number> = {
  // Ollama
  ...Object.fromEntries(Object.entries(OLLAMA_EMBEDDING_MODELS).map(([k, v]) => [k, v.dimension])),
  // SiliconFlow
  ...Object.fromEntries(Object.entries(SILICONFLOW_MODELS).map(([k, v]) => [k, v.dimension])),
  // OpenAI
  ...Object.fromEntries(Object.entries(OPENAI_EMBEDDING_MODELS).map(([k, v]) => [k, v.dimension])),
};

const NORMALIZED_EMBEDDING_DIMENSIONS = new Map(
  Object.entries(ALL_EMBEDDING_DIMENSIONS).map(([name, dimension]) => [
    name.toLowerCase(),
    dimension,
  ])
);

/**
 * Resolve only dimensions known by the catalog. Ollama appends tags such as
 * `:latest`, while the catalog intentionally stores one entry per model family.
 */
export function resolveEmbeddingModelDimension(modelName: string): number | undefined {
  const normalizedName = modelName.trim();
  if (!normalizedName) return undefined;

  const exactDimension = ALL_EMBEDDING_DIMENSIONS[normalizedName]
    ?? NORMALIZED_EMBEDDING_DIMENSIONS.get(normalizedName.toLowerCase());
  if (exactDimension !== undefined) return exactDimension;

  const nameWithoutTag = normalizedName.replace(/:[^/:]+$/, '');
  return NORMALIZED_EMBEDDING_DIMENSIONS.get(nameWithoutTag.toLowerCase());
}

/** 默认配置 */
const DEFAULT_CONFIG = {
  ollama: {
    model: 'nomic-embed-text',
    baseUrl: 'http://localhost:11434',
  },
  siliconflow: {
    model: 'BAAI/bge-m3',
    baseUrl: 'https://api.siliconflow.cn/v1',
  },
  openai: {
    model: 'text-embedding-3-small',
  },
};

// ==================== 环境变量加载 ====================

/**
 * 从环境变量加载 Embedding 配置
 */
export function loadEmbeddingEnvConfig(): EmbeddingEnvConfig {
  return {
    // 主开关 - 默认使用 ollama，如果设置了 SILICONFLOW_API_KEY 则自动切换
    EMBEDDING_PROVIDER: (process.env.EMBEDDING_PROVIDER as EmbeddingProvider) ||
                        (process.env.SILICONFLOW_API_KEY ? 'siliconflow' : 'ollama'),

    // Ollama
    OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL || DEFAULT_CONFIG.ollama.baseUrl,
    OLLAMA_EMBEDDING_MODEL: process.env.OLLAMA_EMBEDDING_MODEL || DEFAULT_CONFIG.ollama.model,

    // SiliconFlow
    SILICONFLOW_API_KEY: process.env.SILICONFLOW_API_KEY,
    SILICONFLOW_BASE_URL: process.env.SILICONFLOW_BASE_URL || DEFAULT_CONFIG.siliconflow.baseUrl,
    SILICONFLOW_EMBEDDING_MODEL: process.env.SILICONFLOW_EMBEDDING_MODEL || DEFAULT_CONFIG.siliconflow.model,

    // OpenAI
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    OPENAI_EMBEDDING_MODEL: process.env.OPENAI_EMBEDDING_MODEL || DEFAULT_CONFIG.openai.model,

    // Custom
    CUSTOM_EMBEDDING_API_KEY: process.env.CUSTOM_EMBEDDING_API_KEY,
    CUSTOM_EMBEDDING_BASE_URL: process.env.CUSTOM_EMBEDDING_BASE_URL,
    CUSTOM_EMBEDDING_MODEL: process.env.CUSTOM_EMBEDDING_MODEL,
    CUSTOM_EMBEDDING_DIMENSION: process.env.CUSTOM_EMBEDDING_DIMENSION
      ? parseInt(process.env.CUSTOM_EMBEDDING_DIMENSION, 10)
      : undefined,
  };
}

// ==================== 全局共享配置状态 ====================

interface EmbeddingEnvState {
  envConfig: EmbeddingEnvConfig;
  clearCacheHooks: Set<() => void>;
}

const EMBEDDING_ENV_STATE_KEY = '__ragEmbeddingEnvState__';

export function getEmbeddingEnvState(): EmbeddingEnvState {
  const g = globalThis as Record<string, unknown>;
  let state = g[EMBEDDING_ENV_STATE_KEY] as EmbeddingEnvState | undefined;
  if (!state) {
    state = {
      envConfig: loadEmbeddingEnvConfig(),
      clearCacheHooks: new Set(),
    };
    g[EMBEDDING_ENV_STATE_KEY] = state;
  }
  return state;
}

export function registerEmbeddingCacheClearHook(hook: () => void): void {
  getEmbeddingEnvState().clearCacheHooks.add(hook);
}

export function clearEmbeddingFactoryCache(): void {
  for (const hook of getEmbeddingEnvState().clearCacheHooks) {
    hook();
  }
}

export function getEmbeddingEnvConfig(): EmbeddingEnvConfig {
  return { ...getEmbeddingEnvState().envConfig };
}

/**
 * 重新加载 Embedding 配置（同时通知已实例化的 EmbeddingFactory 清空缓存）
 */
export function reloadEmbeddingConfig(): void {
  const state = getEmbeddingEnvState();
  state.envConfig = loadEmbeddingEnvConfig();
  clearEmbeddingFactoryCache();
  console.log(`[EmbeddingFactory] 配置已重新加载, 当前提供商: ${state.envConfig.EMBEDDING_PROVIDER}`);
}

/**
 * 获取当前 Embedding 提供商
 */
export function getEmbeddingProvider(): EmbeddingProvider {
  return getEmbeddingEnvState().envConfig.EMBEDDING_PROVIDER;
}

/**
 * 获取当前 Embedding 模型维度
 * - ollama/siliconflow/openai: 从预定义映射表获取
 * - custom: 优先使用 CUSTOM_EMBEDDING_DIMENSION 环境变量
 */
export function getEmbeddingDimension(modelName?: string): number {
  const active = getActiveEmbeddingIndex();
  if (active && (!modelName || modelName.replace(/:latest$/u, '') === active.model.replace(/:latest$/u, ''))) {
    return active.dimension;
  }
  const envConfig = getEmbeddingEnvState().envConfig;
  const provider = envConfig.EMBEDDING_PROVIDER;
  let actualModel: string;

  if (modelName) {
    actualModel = modelName;
  } else {
    switch (provider) {
      case 'ollama':
        actualModel = envConfig.OLLAMA_EMBEDDING_MODEL;
        break;
      case 'siliconflow':
        actualModel = envConfig.SILICONFLOW_EMBEDDING_MODEL;
        break;
      case 'openai':
        actualModel = envConfig.OPENAI_EMBEDDING_MODEL;
        break;
      case 'custom':
        // 自定义提供商：优先使用环境变量配置的维度
        if (envConfig.CUSTOM_EMBEDDING_DIMENSION) {
          return envConfig.CUSTOM_EMBEDDING_DIMENSION;
        }
        actualModel = envConfig.CUSTOM_EMBEDDING_MODEL || 'default';
        break;
      default:
        actualModel = 'nomic-embed-text';
    }
  }

  // 未知模型保留原有 768D 回退；展示层使用 resolver 区分“未知”和“768D”。
  return resolveEmbeddingModelDimension(actualModel) ?? 768;
}

/**
 * 根据维度选择 Embedding 模型
 */
export function selectEmbeddingModelByDimension(targetDimension: number): string {
  const provider = getEmbeddingEnvState().envConfig.EMBEDDING_PROVIDER;

  let models: Record<string, { dimension: number }>;
  switch (provider) {
    case 'ollama':
      models = OLLAMA_EMBEDDING_MODELS;
      break;
    case 'siliconflow':
      models = SILICONFLOW_MODELS;
      break;
    case 'openai':
      models = OPENAI_EMBEDDING_MODELS;
      break;
    default:
      models = OLLAMA_EMBEDDING_MODELS;
  }

  // 查找完全匹配
  for (const [model, info] of Object.entries(models)) {
    if (info.dimension === targetDimension) {
      return model;
    }
  }

  // 返回默认模型
  switch (provider) {
    case 'ollama':
      return 'nomic-embed-text';
    case 'siliconflow':
      return 'BAAI/bge-m3';
    case 'openai':
      return 'text-embedding-3-small';
    default:
      return 'nomic-embed-text';
  }
}

/**
 * 获取当前提供商可用 Embedding 模型列表
 */
export function getAvailableEmbeddingModels(): { model: string; dimension: number; maxTokens?: number }[] {
  const provider = getEmbeddingEnvState().envConfig.EMBEDDING_PROVIDER;

  switch (provider) {
    case 'ollama':
      return Object.entries(OLLAMA_EMBEDDING_MODELS).map(([model, info]) => ({
        model,
        dimension: info.dimension,
      }));
    case 'siliconflow':
      return Object.entries(SILICONFLOW_MODELS).map(([model, info]) => ({
        model,
        dimension: info.dimension,
        maxTokens: info.maxTokens,
      }));
    case 'openai':
      return Object.entries(OPENAI_EMBEDDING_MODELS).map(([model, info]) => ({
        model,
        dimension: info.dimension,
      }));
    default:
      return [];
  }
}

/**
 * 获取基础 Embedding 配置摘要（不含 active index 覆盖）
 */
export function getBaseEmbeddingConfigSummary(): {
  provider: EmbeddingProvider;
  model: string;
  dimension: number;
  baseUrl: string;
  hasApiKey: boolean;
} {
  const envConfig = getEmbeddingEnvState().envConfig;
  const provider = envConfig.EMBEDDING_PROVIDER;
  let model: string;
  let baseUrl: string;
  let hasApiKey: boolean;

  switch (provider) {
    case 'ollama':
      model = envConfig.OLLAMA_EMBEDDING_MODEL;
      baseUrl = envConfig.OLLAMA_BASE_URL;
      hasApiKey = true; // Ollama 不需要 API Key
      break;
    case 'siliconflow':
      model = envConfig.SILICONFLOW_EMBEDDING_MODEL;
      baseUrl = envConfig.SILICONFLOW_BASE_URL;
      hasApiKey = !!envConfig.SILICONFLOW_API_KEY;
      break;
    case 'openai':
      model = envConfig.OPENAI_EMBEDDING_MODEL;
      baseUrl = envConfig.OPENAI_BASE_URL || 'https://api.openai.com/v1';
      hasApiKey = !!envConfig.OPENAI_API_KEY;
      break;
    case 'custom':
      model = envConfig.CUSTOM_EMBEDDING_MODEL || 'default';
      baseUrl = envConfig.CUSTOM_EMBEDDING_BASE_URL || '';
      hasApiKey = !!envConfig.CUSTOM_EMBEDDING_API_KEY;
      break;
    default:
      model = 'unknown';
      baseUrl = '';
      hasApiKey = false;
  }

  return {
    provider,
    model,
    dimension: getEmbeddingDimension(model),
    baseUrl,
    hasApiKey,
  };
}

/**
 * 获取 Embedding 配置摘要（包含 active index 覆盖）
 */
export function getEmbeddingConfigSummary() {
  const summary = getBaseEmbeddingConfigSummary();
  const active = getActiveEmbeddingIndex();
  return active ? { ...summary, model: active.model, dimension: active.dimension } : summary;
}

/**
 * 验证 Embedding 配置
 */
export function validateEmbeddingConfig(): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const envConfig = getEmbeddingEnvState().envConfig;
  const provider = envConfig.EMBEDDING_PROVIDER;

  switch (provider) {
    case 'siliconflow':
      if (!envConfig.SILICONFLOW_API_KEY) {
        errors.push('SILICONFLOW_API_KEY 环境变量未设置');
      }
      break;
    case 'openai':
      if (!envConfig.OPENAI_API_KEY) {
        errors.push('OPENAI_API_KEY 环境变量未设置');
      }
      break;
    case 'custom':
      if (!envConfig.CUSTOM_EMBEDDING_API_KEY) {
        errors.push('CUSTOM_EMBEDDING_API_KEY 环境变量未设置');
      }
      if (!envConfig.CUSTOM_EMBEDDING_BASE_URL) {
        errors.push('CUSTOM_EMBEDDING_BASE_URL 环境变量未设置');
      }
      break;
    case 'ollama':
      // Ollama 本地服务，不需要 API Key
      break;
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

// ==================== 类型守卫 ====================

/**
 * 检查是否使用 SiliconFlow
 */
export function isSiliconFlowProvider(): boolean {
  return getEmbeddingProvider() === 'siliconflow';
}

/**
 * 检查是否使用本地 Ollama
 */
export function isOllamaEmbeddingProvider(): boolean {
  return getEmbeddingProvider() === 'ollama';
}

/**
 * 检查是否使用 OpenAI
 */
export function isOpenAIEmbeddingProvider(): boolean {
  return getEmbeddingProvider() === 'openai';
}
