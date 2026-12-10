import { createDefaultKnowledgeBaseConfig, parseKnowledgeBaseConfig } from './config-schema';
import { parsePublicationRetrievalPolicy, resolvePublicationRetrievalPolicy } from '../documents/publication-retrieval-policy';
import { resolvePublicationPreparationSettings } from '../documents/preparation-settings';
import { resolveRuntimeEmbeddingModel, resolveRuntimeEmbeddingProvider, resolveRuntimeLlmModel } from '../security/request-validation';
import { resolveEmbeddingModelDimension } from '../embedding-config';
import { getActiveEmbeddingIndex } from '../embedding-index-state';

/** An explicit allowlist prevents environment secrets or service URLs becoming configuration JSON. */
export function createLegacyKnowledgeConfig(env: NodeJS.ProcessEnv = process.env) {
  const config = createDefaultKnowledgeBaseConfig();
  const preparation = resolvePublicationPreparationSettings(env);
  config.ingestion = { ...config.ingestion, parser: preparation.parser, parserRevision: preparation.parserRevision,
    pdfProvider: preparation.pdfProvider, ocrEnabled: preparation.ocrEnabled,
    chunking: { ...config.ingestion.chunking, mode: preparation.profile } };
  const activeIndex = env === process.env ? getActiveEmbeddingIndex() : undefined;
  const provider = activeIndex?.provider ?? resolveRuntimeEmbeddingProvider(env);
  const model = resolveRuntimeEmbeddingModel(env);
  const dimension = activeIndex?.dimension ?? (provider === 'custom' && env.CUSTOM_EMBEDDING_DIMENSION
    ? Number(env.CUSTOM_EMBEDDING_DIMENSION) : resolveEmbeddingModelDimension(model) ?? 768);
  config.embedding = { ...config.embedding, provider: provider as typeof config.embedding.provider, model, dimension };
  config.answer.model = resolveRuntimeLlmModel(env);
  config.retrieval.policy = resolvePublicationRetrievalPolicy(env, config.retrieval.topK)
    ?? parsePublicationRetrievalPolicy({ lexicalProfile: preparation.lexicalProfile }, config.retrieval.topK);
  return parseKnowledgeBaseConfig(config);
}
