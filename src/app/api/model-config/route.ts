import { NextRequest } from 'next/server';
import { canRagCapability, resolveRagSecurityContext } from '@/lib/security/request-context';
import { runtimeJson, runtimeSecurityResponse } from '@/lib/security/runtime-response';
import {
  clearModelFactoryCache,
  getConfigSummary,
  getRegisteredModels,
  registerModel,
  reloadModelConfig,
  validateModelConfig,
} from '@/lib/model-config-env';
import type { ModelProvider, ModelType } from '@/lib/model-config-env';
import {
  getEmbeddingConfigSummary,
  validateEmbeddingConfig,
  reloadEmbeddingConfig,
} from '@/lib/embedding-config-env';
import { validateRuntimeModelAllowlistCoherence } from '@/lib/security/request-validation';

/**
 * 获取当前模型配置
 */
export async function GET(request: NextRequest) {
  try {
    const context = await resolveRagSecurityContext(request);
    const canManage = canRagCapability(context, 'manage-runtime');
    const summary = getConfigSummary();
    const validation = validateModelConfig();
    const registeredModels = canManage ? getRegisteredModels() : [];
    
    // 获取独立的 Embedding 配置
    const embeddingConfig = getEmbeddingConfigSummary();
    const embeddingValidation = validateEmbeddingConfig();
    const allowlistValidation = validateRuntimeModelAllowlistCoherence();

    return runtimeJson({
      success: true,
      config: {
        // LLM 配置
        llm: {
          provider: summary.provider,
          model: summary.llmModel,
          reasoningModel: summary.reasoningModel,
          fastModel: summary.fastLlmModel,
          rerankerModel: summary.rerankerModel,
          requestPolicy: summary.requestPolicy,
          reasoningRequestPolicy: summary.reasoningRequestPolicy,
          ...(canManage ? { baseUrl: summary.baseUrl } : {}),
          hasApiKey: summary.hasApiKey,
        },
        // Embedding 配置 (独立)
        embedding: {
          provider: embeddingConfig.provider,
          model: embeddingConfig.model,
          dimension: embeddingConfig.dimension,
          ...(canManage ? { baseUrl: embeddingConfig.baseUrl } : {}),
          hasApiKey: embeddingConfig.hasApiKey,
        },
        // 已注册的动态模型
        registeredModels: registeredModels.map(m => ({
          id: m.id,
          type: m.type,
          provider: m.config.provider,
          modelName: m.config.modelName,
          description: m.description,
          createdAt: m.createdAt,
        })),
      },
      validation: {
        llm: {
          valid: validation.valid,
          errors: validation.errors.filter(e => !e.includes('EMBEDDING')),
        },
        embedding: embeddingValidation,
        overall: {
          valid: validation.valid && embeddingValidation.valid && allowlistValidation.valid,
          // ModelFactory already includes embedding validation in its errors.
          // Keep the explicit embedding payload for the UI, but do not render
          // the same missing provider variable twice in the overall summary.
          errors: [...new Set([
            ...validation.errors,
            ...embeddingValidation.errors,
            ...allowlistValidation.errors,
          ])],
        },
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    const denied = runtimeSecurityResponse(error);
    if (denied) return denied;
    console.error('[Model Config API] Error:', error);
    return runtimeJson(
      {
        success: false,
        error: '获取配置失败',
        details: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}

/**
 * 动态注册模型
 */
export async function POST(request: NextRequest) {
  try {
    await resolveRagSecurityContext(request, { capability: 'manage-runtime' });
    const body = await request.json();
    const { action } = body;

    switch (action) {
      case 'register': {
        const { id, type, config, description } = body;

        if (!id || !type || !config) {
          return runtimeJson(
            { success: false, error: '缺少必要参数: id, type, config' },
            { status: 400 }
          );
        }

        // 验证类型
        if (!['llm', 'embedding', 'reasoning'].includes(type)) {
          return runtimeJson(
            { success: false, error: '无效的模型类型，必须是 llm, embedding 或 reasoning' },
            { status: 400 }
          );
        }

        // 验证提供商
        if (!['ollama', 'openai', 'azure', 'custom'].includes(config.provider)) {
          return runtimeJson(
            { success: false, error: '无效的提供商，必须是 ollama, openai, azure 或 custom' },
            { status: 400 }
          );
        }

        registerModel({
          id,
          type: type as ModelType,
          config: {
            provider: config.provider as ModelProvider,
            modelName: config.modelName,
            apiKey: config.apiKey,
            baseUrl: config.baseUrl,
            temperature: config.temperature,
            maxTokens: config.maxTokens,
            dimension: config.dimension,
            options: config.options,
          },
          description,
        });

        return runtimeJson({
          success: true,
          message: `模型 ${id} 注册成功`,
          model: { id, type, config: { ...config, apiKey: config.apiKey ? '***' : undefined } },
        });
      }

      case 'unregister': {
        const { id } = body;
        if (!id) {
          return runtimeJson(
            { success: false, error: '缺少模型 ID' },
            { status: 400 }
          );
        }

        const deleted = getRegisteredModels().some(m => m.id === id);
        if (!deleted) {
          return runtimeJson(
            { success: false, error: `模型 ${id} 不存在` },
            { status: 404 }
          );
        }

        // 注意：当前实现中 unregister 方法在 ModelRegistry 中是私有的
        // 这里我们返回一个提示
        return runtimeJson({
          success: false,
          error: '暂不支持动态注销模型，请重启服务',
        });
      }

      case 'reload': {
        reloadModelConfig();
        reloadEmbeddingConfig();
        
        const newSummary = getConfigSummary();
        const newEmbeddingConfig = getEmbeddingConfigSummary();
        
        return runtimeJson({
          success: true,
          message: 'LLM 和 Embedding 配置已重新加载',
          config: {
            llm: {
              provider: newSummary.provider,
              model: newSummary.llmModel,
            },
            embedding: newEmbeddingConfig,
          },
        });
      }

      case 'clear-cache': {
        clearModelFactoryCache();
        
        return runtimeJson({
          success: true,
          message: '模型缓存已清空',
        });
      }

      default:
        return runtimeJson(
          { success: false, error: `未知操作: ${action}` },
          { status: 400 }
        );
    }
  } catch (error) {
    const denied = runtimeSecurityResponse(error);
    if (denied) return denied;
    console.error('[Model Config API] Error:', error);
    return runtimeJson(
      {
        success: false,
        error: '操作失败',
        details: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}
