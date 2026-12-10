import { createHash } from 'node:crypto';
import { resolvePdfParserProvider, resolveLiteParseOcrEnabled } from '../pdf-parser';
import pdfPackage from '../../../node_modules/pdf-parse/package.json' with { type: 'json' };
import liteparsePackage from '@llamaindex/liteparse/package.json' with { type: 'json' };
import mammothPackage from 'mammoth/package.json' with { type: 'json' };
import xlsxPackage from '../../../node_modules/xlsx/package.json' with { type: 'json' };
import { assertExecutableKnowledgeConfig, type KnowledgeBaseConfig } from '../knowledge/config-schema';
import { KnowledgeConfigError } from '../knowledge/config-store';
import { createDoclingParser } from './layout-parser';

/** Parser revisions describe installed code, not a caller's claim of compatibility. */
export function resolvePublicationPreparationSettings(env: NodeJS.ProcessEnv = process.env) {
  const parser = env.RAG_DOCUMENT_PARSER?.trim() || 'builtin';
  const profile = env.RAG_CHUNK_PROFILE?.trim() || 'general';
  const lexicalProfile = env.RAG_PUBLICATION_LEXICAL_PROFILE?.trim() || 'cjk';
  if (!['builtin', 'docling'].includes(parser) || !['general', 'heading', 'table-row', 'page', 'one'].includes(profile)
    || !['cjk', 'cjk-smartcn'].includes(lexicalProfile)) throw new Error('Invalid publication preparation configuration.');
  const pdfProvider = resolvePdfParserProvider(env.PDF_PARSE_PROVIDER ?? 'pdf-parse');
  const ocrEnabled = resolveLiteParseOcrEnabled(env.PDF_PARSE_OCR_ENABLED ?? 'false');
  const builtinRevision = 'sha256:' + createHash('sha256').update(JSON.stringify(['pipeline/v1', pdfPackage.version,
    liteparsePackage.version, mammothPackage.version, xlsxPackage.version, pdfProvider, ocrEnabled])).digest('hex');
  return { parser: parser as 'builtin' | 'docling', profile: profile as 'general' | 'heading' | 'table-row' | 'page' | 'one',
    lexicalProfile: lexicalProfile as 'cjk' | 'cjk-smartcn', pdfProvider, ocrEnabled, builtinRevision,
    parserRevision: parser === 'builtin' ? builtinRevision : env.RAG_DOCLING_REVISION?.trim() || null };
}

/** A frozen recipe may use only parser code and endpoints available on this server. */
export function assertKnowledgePreparationAvailable(config: KnowledgeBaseConfig, env: NodeJS.ProcessEnv = process.env): void {
  try {
    assertExecutableKnowledgeConfig(config);
    const settings = resolvePublicationPreparationSettings(env);
    if (config.ingestion.pdfProvider !== settings.pdfProvider
      || config.ingestion.parser === 'builtin' && config.ingestion.ocrEnabled !== settings.ocrEnabled
      || config.ingestion.parserRevision !== (config.ingestion.parser === 'builtin' ? settings.builtinRevision : env.RAG_DOCLING_REVISION)) {
      throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
    }
    if (config.ingestion.parser === 'docling') {
      // Construction validates the server endpoint and immutable revision; it performs no IO.
      createDoclingParser({ endpoint: env.RAG_DOCLING_URL || '', revision: config.ingestion.parserRevision!, ocrEnabled: config.ingestion.ocrEnabled });
    }
  } catch (error) {
    if (error instanceof KnowledgeConfigError && error.code === 'KNOWLEDGE_CONFIG_UNSUPPORTED') throw error;
    throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED', error);
  }
}
