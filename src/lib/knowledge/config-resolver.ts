import { getPostgresClient, type PostgresQueryClient } from '../postgres/client';
import { createRetrievalScope } from '../security/retrieval-scope';
import { resolveRuntimeEmbeddingModel, validateEmbeddingModelSelection, validateLlmModelSelection } from '../security/request-validation';
import { KnowledgeConfigError, type KnowledgeConfigScope, type KnowledgeConfigStore } from './config-store';
import { assertExecutableKnowledgeConfig, knowledgeConfigDigest, knowledgeIndexFingerprint,
  parseKnowledgeBaseConfig, type KnowledgeBaseConfig } from './config-schema';
import { createLegacyKnowledgeConfig } from './legacy-config';

export interface ResolvedKnowledgeConfig {
  readonly scope: Readonly<KnowledgeConfigScope>;
  readonly headVersion: string;
  readonly source: 'active' | 'legacy';
  readonly revision: string | null;
  readonly configDigest: string;
  readonly indexFingerprint: string;
  readonly config: KnowledgeBaseConfig;
}

export async function resolveKnowledgeConfig(scope: KnowledgeConfigScope, options: {
  store?: KnowledgeConfigStore; client?: PostgresQueryClient; env?: NodeJS.ProcessEnv;
} = {}): Promise<ResolvedKnowledgeConfig> {
  createRetrievalScope({ ...scope, enforceIsolation: true });
  const selected = { tenantId: scope.tenantId, corpusId: scope.corpusId };
  let state;
  try {
    let store = options.store;
    if (!store) {
      const client = options.client ?? getPostgresClient();
      if (!client) throw new Error('Configuration authority is unavailable.');
      const { PostgresKnowledgeConfigStore } = await import('./postgres-config-store');
      store = new PostgresKnowledgeConfigStore(client);
    }
    state = await store.getState(selected);
  } catch (error) { throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE', error); }
  if (!state || !/^(0|[1-9][0-9]{0,18})$/.test(state.version)) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE');
  if (state.active) {
    let snapshot: ResolvedKnowledgeConfig;
    try {
      const config = parseKnowledgeBaseConfig(state.active.config);
      assertExecutableKnowledgeConfig(config);
      if (!/^[1-9][0-9]{0,18}$/.test(state.active.revision) || BigInt(state.active.revision) > BigInt(state.version)
        || knowledgeConfigDigest(config) !== state.active.configDigest || knowledgeIndexFingerprint(config) !== state.active.indexFingerprint) {
        throw new Error('Stored configuration identity is invalid.');
      }
      snapshot = freeze({ scope: selected, headVersion: state.version, source: 'active', revision: state.active.revision,
        configDigest: state.active.configDigest, indexFingerprint: state.active.indexFingerprint, config });
    } catch (error) { throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE', error); }
    // Stored configuration never grants an exception to an operator's current model policy.
    assertKnowledgeConfigModelPolicy(snapshot.config, options.env ?? process.env);
    return snapshot;
  }
  // A failed read is never absence. Only this successful, explicit null uses the old deployment settings.
  if (state.active !== null) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE');
  const config = createLegacyKnowledgeConfig(options.env ?? process.env);
  return freeze({ scope: selected, headVersion: state.version, source: 'legacy', revision: null,
    configDigest: knowledgeConfigDigest(config), indexFingerprint: knowledgeIndexFingerprint(config), config });
}

export function assertKnowledgeConfigModelPolicy(config: KnowledgeBaseConfig, env: NodeJS.ProcessEnv = process.env): void {
  validateLlmModelSelection(config.answer.model, env);
  // V1 uses the instance's admitted source; the publication alias is verified against its digest before use.
  validateEmbeddingModelSelection(resolveRuntimeEmbeddingModel(env), env);
}

export function knowledgeConfigIdentity(snapshot: ResolvedKnowledgeConfig) {
  return { source: snapshot.source, revision: snapshot.revision,
    configDigest: snapshot.configDigest, indexFingerprint: snapshot.indexFingerprint };
}

export function assertKnowledgeConfigPrecondition(snapshot: ResolvedKnowledgeConfig, expected: string | null): void {
  if (expected !== null && expected !== (snapshot.revision ?? 'legacy')) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');
}

export function assertKnowledgeConfigEmbedding(snapshot: ResolvedKnowledgeConfig,
  embeddings: readonly { model: string; revision: string; dimension: number; indexSchema: string }[]): void {
  if (snapshot.source !== 'active') return;
  const target = snapshot.config.embedding;
  if (embeddings.some(item => item.model.replace(/:latest$/, '') !== target.model.replace(/:latest$/, '')
    || item.revision !== target.revision || item.dimension !== target.dimension || item.indexSchema !== target.indexSchema)) {
    throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_REINDEX_REQUIRED');
  }
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
