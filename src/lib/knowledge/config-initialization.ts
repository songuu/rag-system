import { parseKnowledgeBaseConfig, type KnowledgeBaseConfig } from './config-schema';
import type { KnowledgeConfigScope } from './config-store';
import { KnowledgeConfigError } from './config-store';
import { createLegacyKnowledgeConfig } from './legacy-config';
import { assertKnowledgeConfigModelPolicy } from './config-resolver';
import { assertKnowledgePreparationAvailable, resolvePublicationPreparationSettings } from '../documents/preparation-settings';
import { createRetrievalScope, type RagRetrievalScope } from '../security/retrieval-scope';
import { RequestValidationError } from '../security/request-validation';

interface InitializationEmbeddingInput {
  model: string; dimension: number; revision?: string; authorizeConfiguredSource?: true;
  allowAliasCreation: false; scope: RagRetrievalScope; signal: AbortSignal;
}

export interface KnowledgeInitializationOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  resolveEmbedding?: (input: InitializationEmbeddingInput) => Promise<{
    config: { model: string; revision: string | null; dimension: number; indexSchema: string };
  }>;
}

/** Initialization binds existing identities; knowledge-admin permission never
 * grants model creation, downloads or inference. The ordinary publisher keeps
 * its separate alias-creation path. */
export async function prepareInitialKnowledgeConfig(base: KnowledgeBaseConfig, scope: KnowledgeConfigScope,
  options: KnowledgeInitializationOptions = {}): Promise<KnowledgeBaseConfig> {
  const budget = options.timeoutMs ?? 30_000;
  if (!Number.isInteger(budget) || budget <= 0 || budget > 30_000) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID');
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
  const deadline = performance.now() + budget;
  const assertActive = () => {
    // Timer callbacks cannot run while a synchronous adapter blocks the event
    // loop. A late result must not start another observation or become a draft.
    if (performance.now() >= deadline) controller.abort();
    signal.throwIfAborted();
  };
  const timer = setTimeout(() => controller.abort(), budget);
  let abort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([interrupted, Promise.resolve().then(async () => {
      assertActive();
      const env = options.env ?? process.env;
      const config = parseKnowledgeBaseConfig(base);
      const deployed = createLegacyKnowledgeConfig(env);
      if (deployed.embedding.provider !== 'ollama') throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
      assertKnowledgeConfigModelPolicy(config, env);
      const selectedScope = createRetrievalScope({ ...scope, enforceIsolation: true });
      const assertSourceUnchanged = () => {
        if (JSON.stringify(createLegacyKnowledgeConfig(env).embedding) !== JSON.stringify(deployed.embedding)) {
          throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');
        }
        assertKnowledgeConfigModelPolicy(config, env);
        assertActive();
      };
      const resolve: NonNullable<KnowledgeInitializationOptions['resolveEmbedding']> = options.resolveEmbedding
        ?? (async input => (await import('../documents/publication-embedding')).resolvePublicationEmbedding(input));
      assertActive();
      const observed = await resolve({ model: deployed.embedding.model, dimension: deployed.embedding.dimension,
        allowAliasCreation: false, scope: selectedScope, signal });
      assertSourceUnchanged();
      const { model, revision, dimension, indexSchema } = observed.config;
      if (indexSchema !== 'milvus-publication/v1') throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
      config.embedding = { provider: 'ollama', model, revision, dimension, indexSchema };
      const preparation = resolvePublicationPreparationSettings(env);
      config.ingestion.parserRevision = config.ingestion.parser === 'builtin' ? preparation.builtinRevision
        : env.RAG_DOCLING_REVISION?.trim() || null;
      assertKnowledgePreparationAvailable(config, env);
      if (!revision) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
      const verified = await resolve({ model, revision, dimension, allowAliasCreation: false,
        authorizeConfiguredSource: true, scope: selectedScope, signal });
      assertSourceUnchanged();
      if (verified.config.model !== model || verified.config.revision !== revision
        || verified.config.dimension !== dimension || verified.config.indexSchema !== indexSchema) {
        throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');
      }
      assertKnowledgePreparationAvailable(config, env);
      const prepared = parseKnowledgeBaseConfig(config);
      assertActive();
      return prepared;
    })]);
  } catch (error) {
    if (error instanceof KnowledgeConfigError || error instanceof RequestValidationError) throw error;
    if (error && typeof error === 'object' && 'code' in error && error.code === 'PUBLICATION_EMBEDDING_ALIAS_UNAVAILABLE') {
      throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED');
    }
    throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE', error);
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
  }
}
