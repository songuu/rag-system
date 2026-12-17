import type { ModelContextProfile, ProviderDialect } from './types';

/**
 * Built-in context window, KV-cache TTL, and pricing profiles.
 * Prices are in micro-USD per 1M tokens (1 USD = 1_000_000 micro-USD).
 * Note: DeepSeek's documented ~0.02 CNY / 1M cache-hit is ~2_800 micro-USD / 1M.
 */
export const BUILTIN_MODEL_CONTEXT_PROFILES: readonly ModelContextProfile[] = [
  {
    id: 'deepseek-chat-1m',
    provider: 'deepseek',
    modelName: 'deepseek-chat',
    dialect: 'deepseek_chat',
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 8_192,
    summaryReserveTokens: 4_096,
    safetyMarginRatio: 0.08,
    tokenizerDriftMultiplier: 1.12,
    supportsServerCompaction: false,
    kvCache: {
      supportsPrefixCache: true,
      ttlSeconds: 1_800, // DeepSeek disk-offloaded KV cache has long retention
      idleCompressBeforeExpirySeconds: 180,
      inputPriceMicroUsdPer1M: 140_000,
      cachedInputPriceMicroUsdPer1M: 2_800,
      outputPriceMicroUsdPer1M: 280_000,
    },
    failoverTargetId: 'openai-compat-256k',
  },
  {
    id: 'openai-compat-256k',
    provider: 'openai',
    modelName: 'gpt-4.1-mini',
    dialect: 'openai_chat',
    contextWindowTokens: 256_000,
    maxOutputTokens: 4_096,
    summaryReserveTokens: 3_072,
    safetyMarginRatio: 0.08,
    tokenizerDriftMultiplier: 1.0,
    supportsServerCompaction: false,
    kvCache: {
      supportsPrefixCache: true,
      ttlSeconds: 300,
      idleCompressBeforeExpirySeconds: 60,
      inputPriceMicroUsdPer1M: 400_000,
      cachedInputPriceMicroUsdPer1M: 100_000,
      outputPriceMicroUsdPer1M: 1_600_000,
    },
    failoverTargetId: 'ollama-local-32k',
  },
  {
    id: 'openai-responses-codex',
    provider: 'openai',
    modelName: 'gpt-5-codex',
    dialect: 'openai_responses',
    contextWindowTokens: 256_000,
    maxOutputTokens: 8_192,
    summaryReserveTokens: 4_096,
    safetyMarginRatio: 0.08,
    tokenizerDriftMultiplier: 1.0,
    supportsServerCompaction: true,
    kvCache: {
      supportsPrefixCache: true,
      ttlSeconds: null, // Non-expiring cache claimed for Codex sessions
      idleCompressBeforeExpirySeconds: 0,
      inputPriceMicroUsdPer1M: 1_250_000,
      cachedInputPriceMicroUsdPer1M: 125_000,
      outputPriceMicroUsdPer1M: 10_000_000,
    },
    failoverTargetId: 'deepseek-chat-1m',
  },
  {
    id: 'anthropic-compat-200k',
    provider: 'anthropic',
    modelName: 'claude-sonnet-4',
    dialect: 'anthropic_compat',
    contextWindowTokens: 200_000,
    maxOutputTokens: 4_096,
    summaryReserveTokens: 3_072,
    safetyMarginRatio: 0.1,
    tokenizerDriftMultiplier: 1.22,
    supportsServerCompaction: false,
    kvCache: {
      supportsPrefixCache: true,
      ttlSeconds: 300,
      idleCompressBeforeExpirySeconds: 60,
      inputPriceMicroUsdPer1M: 3_000_000,
      cachedInputPriceMicroUsdPer1M: 300_000,
      cacheCreationPriceMicroUsdPer1M: 3_750_000,
      outputPriceMicroUsdPer1M: 15_000_000,
    },
    failoverTargetId: 'openai-compat-256k',
  },
  {
    id: 'ollama-local-32k',
    provider: 'ollama',
    modelName: 'qwen2.5:7b',
    dialect: 'ollama_chat',
    contextWindowTokens: 32_768,
    maxOutputTokens: 2_048,
    summaryReserveTokens: 1_536,
    safetyMarginRatio: 0.1,
    tokenizerDriftMultiplier: 1.15,
    supportsServerCompaction: false,
    kvCache: {
      supportsPrefixCache: true,
      ttlSeconds: 300,
      idleCompressBeforeExpirySeconds: 45,
      inputPriceMicroUsdPer1M: 0,
      cachedInputPriceMicroUsdPer1M: 0,
      outputPriceMicroUsdPer1M: 0,
    },
  },
  {
    id: 'ollama-local-8k',
    provider: 'ollama',
    modelName: 'qwen2.5:0.5b',
    dialect: 'ollama_chat',
    contextWindowTokens: 8_192,
    maxOutputTokens: 1_024,
    summaryReserveTokens: 768,
    safetyMarginRatio: 0.12,
    tokenizerDriftMultiplier: 1.15,
    supportsServerCompaction: false,
    kvCache: {
      supportsPrefixCache: true,
      ttlSeconds: 300,
      idleCompressBeforeExpirySeconds: 45,
      inputPriceMicroUsdPer1M: 0,
      cachedInputPriceMicroUsdPer1M: 0,
      outputPriceMicroUsdPer1M: 0,
    },
  },
  {
    id: 'lab-compact-4k',
    provider: 'simulator',
    modelName: 'sim-kv-4k',
    dialect: 'deepseek_chat',
    contextWindowTokens: 4_000,
    maxOutputTokens: 500,
    summaryReserveTokens: 500,
    safetyMarginRatio: 0.1,
    tokenizerDriftMultiplier: 1.0,
    supportsServerCompaction: false,
    kvCache: {
      supportsPrefixCache: true,
      ttlSeconds: 300,
      idleCompressBeforeExpirySeconds: 60,
      inputPriceMicroUsdPer1M: 140_000,
      cachedInputPriceMicroUsdPer1M: 2_800,
      outputPriceMicroUsdPer1M: 280_000,
    },
    failoverTargetId: 'lab-fallback-1500',
  },
  {
    id: 'lab-fallback-1500',
    provider: 'simulator',
    modelName: 'sim-fallback-1.5k',
    dialect: 'openai_chat',
    contextWindowTokens: 1_500,
    maxOutputTokens: 250,
    summaryReserveTokens: 250,
    safetyMarginRatio: 0.1,
    tokenizerDriftMultiplier: 1.0,
    supportsServerCompaction: false,
    kvCache: {
      supportsPrefixCache: true,
      ttlSeconds: 180,
      idleCompressBeforeExpirySeconds: 45,
      inputPriceMicroUsdPer1M: 400_000,
      cachedInputPriceMicroUsdPer1M: 100_000,
      outputPriceMicroUsdPer1M: 1_600_000,
    },
  },
];

export class ModelContextProfileRegistry {
  private readonly profiles = new Map<string, ModelContextProfile>();

  constructor(initial: readonly ModelContextProfile[] = BUILTIN_MODEL_CONTEXT_PROFILES) {
    for (const profile of initial) {
      this.register(profile);
    }
  }

  register(profile: ModelContextProfile): void {
    validateModelContextProfile(profile);
    this.profiles.set(profile.id, {
      ...profile,
      kvCache: { ...profile.kvCache },
    });
  }

  get(profileId: string): ModelContextProfile | undefined {
    const profile = this.profiles.get(profileId);
    return profile ? { ...profile, kvCache: { ...profile.kvCache } } : undefined;
  }

  list(): ModelContextProfile[] {
    return [...this.profiles.values()].map(profile => ({
      ...profile,
      kvCache: { ...profile.kvCache },
    }));
  }

  resolve(input: {
    profileId?: string;
    provider?: string;
    modelName?: string;
    overrides?: Partial<
      Pick<
        ModelContextProfile,
        | 'contextWindowTokens'
        | 'maxOutputTokens'
        | 'summaryReserveTokens'
        | 'safetyMarginRatio'
        | 'dialect'
        | 'failoverTargetId'
        | 'supportsServerCompaction'
      >
    >;
  }): ModelContextProfile {
    let base: ModelContextProfile | undefined;
    if (input.profileId) {
      base = this.get(input.profileId);
    }
    if (!base && input.modelName) {
      base = this.inferFromModelName(input.provider, input.modelName);
    }
    if (!base) {
      base = this.get('lab-compact-4k')!;
    }

    const merged: ModelContextProfile = {
      ...base,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.modelName ? { modelName: input.modelName } : {}),
      ...(input.overrides?.dialect ? { dialect: input.overrides.dialect } : {}),
      ...(input.overrides?.contextWindowTokens !== undefined
        ? { contextWindowTokens: input.overrides.contextWindowTokens }
        : {}),
      ...(input.overrides?.maxOutputTokens !== undefined
        ? { maxOutputTokens: input.overrides.maxOutputTokens }
        : {}),
      ...(input.overrides?.summaryReserveTokens !== undefined
        ? { summaryReserveTokens: input.overrides.summaryReserveTokens }
        : {}),
      ...(input.overrides?.safetyMarginRatio !== undefined
        ? { safetyMarginRatio: input.overrides.safetyMarginRatio }
        : {}),
      ...(input.overrides?.failoverTargetId !== undefined
        ? { failoverTargetId: input.overrides.failoverTargetId }
        : {}),
      ...(input.overrides?.supportsServerCompaction !== undefined
        ? { supportsServerCompaction: input.overrides.supportsServerCompaction }
        : {}),
      kvCache: { ...base.kvCache },
    };

    // Keep summaryReserveTokens & maxOutputTokens safely inside custom small windows.
    if (merged.maxOutputTokens + merged.summaryReserveTokens >= merged.contextWindowTokens) {
      const cap = Math.max(128, Math.floor(merged.contextWindowTokens * 0.25));
      merged.maxOutputTokens = Math.min(merged.maxOutputTokens, cap);
      merged.summaryReserveTokens = Math.min(merged.summaryReserveTokens, cap);
    }

    validateModelContextProfile(merged);
    return merged;
  }

  getFailoverTarget(profile: ModelContextProfile): ModelContextProfile | undefined {
    if (!profile.failoverTargetId) return undefined;
    return this.get(profile.failoverTargetId);
  }

  private inferFromModelName(provider?: string, modelName?: string): ModelContextProfile {
    const p = (provider ?? '').toLowerCase();
    const m = (modelName ?? '').toLowerCase();
    if (m.includes('deepseek')) return this.get('deepseek-chat-1m')!;
    if (m.includes('codex') || m.includes('gpt-5')) return this.get('openai-responses-codex')!;
    if (m.includes('claude')) return this.get('anthropic-compat-200k')!;
    if (p === 'ollama') {
      const envCtx = Number.parseInt(process.env.OLLAMA_NUM_CTX ?? '', 10);
      const base = m.includes('0.5b') || m.includes('1.5b') || m.includes('3b')
        ? this.get('ollama-local-8k')!
        : this.get('ollama-local-32k')!;
      if (Number.isFinite(envCtx) && envCtx >= 1024) {
        return {
          ...base,
          modelName: modelName || base.modelName,
          contextWindowTokens: envCtx,
        };
      }
      return { ...base, modelName: modelName || base.modelName };
    }
    const dialect: ProviderDialect =
      p === 'anthropic' ? 'anthropic_compat' : p === 'deepseek' ? 'deepseek_chat' : 'openai_chat';
    return {
      ...this.get('openai-compat-256k')!,
      provider: provider || 'openai',
      modelName: modelName || 'gpt-4.1-mini',
      dialect,
    };
  }
}

export function validateModelContextProfile(profile: ModelContextProfile): void {
  if (!profile.id || typeof profile.id !== 'string') {
    throw new Error('ModelContextProfile.id must be a non-empty string.');
  }
  if (!Number.isSafeInteger(profile.contextWindowTokens) || profile.contextWindowTokens < 512) {
    throw new Error(`contextWindowTokens must be an integer >= 512 (got ${profile.contextWindowTokens}).`);
  }
  if (!Number.isSafeInteger(profile.maxOutputTokens) || profile.maxOutputTokens < 32) {
    throw new Error(`maxOutputTokens must be an integer >= 32 (got ${profile.maxOutputTokens}).`);
  }
  if (!Number.isSafeInteger(profile.summaryReserveTokens) || profile.summaryReserveTokens < 64) {
    throw new Error(`summaryReserveTokens must be an integer >= 64 (got ${profile.summaryReserveTokens}).`);
  }
  if (profile.maxOutputTokens + profile.summaryReserveTokens >= profile.contextWindowTokens) {
    throw new Error(
      `maxOutputTokens (${profile.maxOutputTokens}) + summaryReserveTokens (${profile.summaryReserveTokens}) must be < contextWindowTokens (${profile.contextWindowTokens}).`
    );
  }
  if (
    typeof profile.safetyMarginRatio !== 'number'
    || !Number.isFinite(profile.safetyMarginRatio)
    || profile.safetyMarginRatio < 0
    || profile.safetyMarginRatio >= 0.5
  ) {
    throw new Error(`safetyMarginRatio must be in [0, 0.5) (got ${profile.safetyMarginRatio}).`);
  }
}
