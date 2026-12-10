import { canonicalJson, canonicalJsonSha256 } from '../rag/eval/canonical-json';
import { parsePublicationRetrievalPolicy, type PublicationRetrievalPolicy } from '../documents/publication-retrieval-policy';
import { KnowledgeConfigError } from './config-store';
import {parseBuiltinMetadataFilter,BUILTIN_METADATA_TYPES,isCustomMetadataFieldName,type BuiltinMetadataFilter} from '../documents/metadata-filter-contract';

export const DEFAULT_KNOWLEDGE_SEPARATORS: readonly string[] = Object.freeze([
  '\n\n', '\n', '。', '！', '？', '.', '!', '?', '；', ';', ' ', '',
]);

type MetadataType = 'string' | 'number' | 'boolean' | 'date';
type MetadataPrimitive = string | number | boolean | null;
export interface MetadataField { name: string; type: MetadataType; required: boolean }
export type MetadataFilter = BuiltinMetadataFilter;

export interface KnowledgeBaseConfig {
  schemaVersion: 1;
  ingestion: {
    parser: 'builtin' | 'docling'; parserRevision: string | null;
    pdfProvider: 'pdf-parse' | 'liteparse'; ocrEnabled: boolean;
    chunking: {
      mode: 'general' | 'heading' | 'table-row' | 'page' | 'one' | 'parent-child';
      sizeChars: number; overlapChars: number; separators: string[];
      parentChild?: { childSizeChars: number; childOverlapChars: number };
    };
    preprocessing: { normalizeWhitespace: boolean; removeUrls: boolean; removeEmails: boolean };
  };
  metadata: { fields: MetadataField[]; filter: MetadataFilter[] };
  embedding: {
    provider: 'ollama' | 'openai' | 'siliconflow' | 'custom'; model: string;
    revision: string | null; dimension: number; indexSchema: 'milvus-publication/v1';
  };
  retrieval: {
    strategy: 'semantic' | 'keyword' | 'hybrid'; topK: number; policy: PublicationRetrievalPolicy;
    rerank: { enabled: boolean; provider?: string; model?: string };
  };
  answer: {
    model: string; contextTokenBudget: number; maxOutputTokens: number; promptVersion: string;
    strictEvidence: boolean; partialAnswerPolicy: 'allow' | 'refuse'; outputMode: 'validated' | 'stream';
  };
}

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const MAX_JSON_BYTES = 32 * 1024;
const BUILTIN_METADATA: Readonly<Record<string, MetadataType>> = BUILTIN_METADATA_TYPES;

/** Normalize only after canonical JSON has rejected getters, proxies and lossy values. */
export function parseKnowledgeBaseConfig(value: unknown): KnowledgeBaseConfig {
  try {
    const encoded = canonicalJson(value);
    if (Buffer.byteLength(encoded, 'utf8') > MAX_JSON_BYTES) throw invalid();
    const root = object(JSON.parse(encoded), ['schemaVersion', 'ingestion', 'metadata', 'embedding', 'retrieval', 'answer']);
    if (root.schemaVersion !== 1) throw invalid();
    const ingestion = object(root.ingestion, ['parser', 'parserRevision', 'pdfProvider', 'ocrEnabled', 'chunking', 'preprocessing']);
    const chunking = object(ingestion.chunking, ['mode', 'sizeChars', 'overlapChars', 'separators', 'parentChild']);
    const preprocessing = object(ingestion.preprocessing, ['normalizeWhitespace', 'removeUrls', 'removeEmails']);
    const sizeChars = integer(chunking.sizeChars, 100, 4000);
    const overlapChars = integer(chunking.overlapChars, 0, Math.floor(sizeChars / 2));
    const mode = enumeration(chunking.mode, ['general', 'heading', 'table-row', 'page', 'one', 'parent-child']);
    let parentChild: { childSizeChars: number; childOverlapChars: number } | undefined;
    if (chunking.parentChild !== undefined) {
      if (mode !== 'parent-child') throw invalid();
      const recipe = object(chunking.parentChild, ['childSizeChars', 'childOverlapChars']);
      const childSizeChars = integer(recipe.childSizeChars, 16, sizeChars);
      parentChild = { childSizeChars, childOverlapChars: integer(recipe.childOverlapChars, 0, Math.floor(childSizeChars / 2)) };
    }
    const separators = array(chunking.separators, 1, 32).map(item => {
      if (typeof item !== 'string' || item.length > 256 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item)) throw invalid();
      return item;
    });
    if (new Set(separators).size !== separators.length) throw invalid();
    const metadata = parseMetadata(root.metadata);
    const embedding = object(root.embedding, ['provider', 'model', 'revision', 'dimension', 'indexSchema']);
    const retrieval = object(root.retrieval, ['strategy', 'topK', 'policy', 'rerank']);
    const topK = integer(retrieval.topK, 1, 50);
    const rerank = object(retrieval.rerank, ['enabled', 'provider', 'model']);
    const enabled = boolean(rerank.enabled);
    if (!enabled && (rerank.provider !== undefined || rerank.model !== undefined)) throw invalid();
    const retrievalPolicy = parsePublicationRetrievalPolicy(retrieval.policy, topK);
    if (retrievalPolicy.threshold?.stage === 'rerank' && !enabled) throw invalid();
    const answer = object(root.answer, ['model', 'contextTokenBudget', 'maxOutputTokens', 'promptVersion', 'strictEvidence', 'partialAnswerPolicy', 'outputMode']);
    const promptVersion = text(answer.promptVersion, 128);
    if (!/^[a-z][a-z0-9._/-]*$/.test(promptVersion)) throw invalid();
    return {
      schemaVersion: 1,
      ingestion: {
        parser: enumeration(ingestion.parser, ['builtin', 'docling']), parserRevision: nullableDigest(ingestion.parserRevision),
        pdfProvider: enumeration(ingestion.pdfProvider, ['pdf-parse', 'liteparse']), ocrEnabled: boolean(ingestion.ocrEnabled),
        chunking: { mode, sizeChars, overlapChars, separators, ...(parentChild ? { parentChild } : {}) },
        preprocessing: { normalizeWhitespace: boolean(preprocessing.normalizeWhitespace), removeUrls: boolean(preprocessing.removeUrls), removeEmails: boolean(preprocessing.removeEmails) },
      },
      metadata,
      embedding: {
        provider: enumeration(embedding.provider, ['ollama', 'openai', 'siliconflow', 'custom']), model: model(embedding.model),
        revision: nullableDigest(embedding.revision), dimension: integer(embedding.dimension, 1, 65536),
        indexSchema: enumeration(embedding.indexSchema, ['milvus-publication/v1']),
      },
      retrieval: {
        strategy: enumeration(retrieval.strategy, ['semantic', 'keyword', 'hybrid']), topK,
        // Preserve the one production policy authority for weights and score stages.
        policy: retrievalPolicy,
        rerank: enabled ? { enabled, provider: providerName(rerank.provider), model: model(rerank.model) } : { enabled },
      },
      answer: {
        model: model(answer.model), contextTokenBudget: integer(answer.contextTokenBudget, 512, 32000),
        maxOutputTokens: integer(answer.maxOutputTokens, 128, 1024), promptVersion,
        strictEvidence: boolean(answer.strictEvidence), partialAnswerPolicy: enumeration(answer.partialAnswerPolicy, ['allow', 'refuse']),
        outputMode: enumeration(answer.outputMode, ['validated', 'stream']),
      },
    };
  } catch (cause) {
    if (cause instanceof KnowledgeConfigError) throw cause;
    throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID', cause);
  }
}

export function createDefaultKnowledgeBaseConfig(): KnowledgeBaseConfig {
  return {
    schemaVersion: 1,
    ingestion: {
      parser: 'builtin', parserRevision: null, pdfProvider: 'pdf-parse', ocrEnabled: false,
      chunking: { mode: 'general', sizeChars: 500, overlapChars: 50, separators: [...DEFAULT_KNOWLEDGE_SEPARATORS] },
      preprocessing: { normalizeWhitespace: false, removeUrls: false, removeEmails: false },
    },
    metadata: { fields: [], filter: [] },
    embedding: { provider: 'ollama', model: 'nomic-embed-text', revision: null, dimension: 768, indexSchema: 'milvus-publication/v1' },
    retrieval: { strategy: 'hybrid', topK: 3, policy: parsePublicationRetrievalPolicy(undefined, 3), rerank: { enabled: false } },
    answer: { model: 'llama3.1', contextTokenBudget: 4000, maxOutputTokens: 1024, promptVersion: 'milvus-answer/v1',
      strictEvidence: false, partialAnswerPolicy: 'allow', outputMode: 'validated' },
  };
}

export function knowledgeConfigDigest(config: KnowledgeBaseConfig): string {
  return 'sha256:' + canonicalJsonSha256(['knowledge-config/v1', parseKnowledgeBaseConfig(config)]);
}

export function knowledgeIndexFingerprint(config: KnowledgeBaseConfig): string {
  const parsed = parseKnowledgeBaseConfig(config);
  return 'sha256:' + canonicalJsonSha256(['knowledge-index/v1', {
    ingestion: parsed.ingestion, metadata: parsed.metadata, embedding: parsed.embedding,
    lexicalProfile: parsed.retrieval.policy.lexicalProfile,
  }]);
}

/** Keep persisted v1 fingerprints intact. A query-only default filter does not
 * change parsed content, vectors or analyzers; all other index inputs still do. */
export function knowledgeIndexCompatible(before: KnowledgeBaseConfig, after: KnowledgeBaseConfig): boolean {
  const next=parseKnowledgeBaseConfig(after),previous=parseKnowledgeBaseConfig(before);
  return knowledgeIndexFingerprint({...previous,metadata:{...previous.metadata,filter:next.metadata.filter}})===knowledgeIndexFingerprint(next);
}

/** Reuse the schema's exact field/type/operator authority for request filters. */
export function parseKnowledgeMetadataFields(value:unknown):MetadataField[] {
  try {return parseMetadata(JSON.parse(canonicalJson({fields:value,filter:[]}))).fields;}
  catch(cause){throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID',cause);}
}
export function parseKnowledgeMetadataFilter(value: unknown,fields:readonly MetadataField[]=[]): MetadataFilter[] {
  try {
    const encoded=canonicalJson({fields,filter:value});
    if(Buffer.byteLength(encoded,'utf8')>MAX_JSON_BYTES)throw invalid();
    return parseMetadata(JSON.parse(encoded)).filter;
  } catch(cause) {throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID',cause);}
}

/** Valid drafts are not evidence that their requested pipeline is implemented. */
export function assertExecutableKnowledgeConfig(config: KnowledgeBaseConfig): void {
  const parsed = parseKnowledgeBaseConfig(config);
  const { ingestion, embedding, retrieval, answer } = parsed;
  if (
    ingestion.parserRevision === null || ingestion.ocrEnabled && ingestion.parser !== 'docling'
    || ingestion.chunking.mode === 'parent-child' && !ingestion.chunking.parentChild
    || embedding.provider !== 'ollama' || !/^rag-publication-[a-f0-9]{64}(?::latest)?$/.test(embedding.model)
    || embedding.revision === null || retrieval.rerank.enabled && !['siliconflow', 'cohere', 'voyage'].includes(retrieval.rerank.provider ?? '')
    || answer.promptVersion !== 'milvus-answer/v1'
    || answer.outputMode !== 'validated'
  ) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
}

function parseMetadata(value: unknown): KnowledgeBaseConfig['metadata'] {
  const input = object(value, ['fields', 'filter']);
  const types = new Map<string, MetadataType>(Object.entries(BUILTIN_METADATA));
  const fields: MetadataField[] = array(input.fields, 0, 32).map(item => {
    const field = object(item, ['name', 'type', 'required']);
    const name = fieldName(field.name);
    if (!isCustomMetadataFieldName(name) || types.has(name)) throw invalid();
    const type = enumeration(field.type, ['string', 'number', 'boolean', 'date']);
    types.set(name, type);
    return { name, type, required: boolean(field.required) };
  });
  if(!fields.length)return {fields,filter:parseBuiltinMetadataFilter(input.filter)};
  const filter: MetadataFilter[] = array(input.filter, 0, 32).map(item => {
    const entry = object(item, ['field', 'operator', 'value']);
    const field = fieldName(entry.field), type = types.get(field);
    if (!type) throw invalid();
    const operator = enumeration(entry.operator, ['eq', 'in']);
    const value = operator === 'in'
      ? array(entry.value, 1, 64).map(item => metadataValue(item, type)) : metadataValue(entry.value, type);
    return { field, operator, value };
  });
  return { fields, filter };
}

function metadataValue(value: unknown, type: MetadataType): MetadataPrimitive {
  if (value === null) return null;
  if (type === 'boolean') return boolean(value);
  if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) throw invalid();
    return value;
  }
  if (typeof value !== 'string' || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) throw invalid();
  if (type === 'date' && (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)
    || !Number.isFinite(Date.parse(value))
    // Date.parse normalizes February 31; validate the written calendar date
    // independently of a timestamp's timezone before accepting that coercion.
    || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10))) throw invalid();
  return value;
}
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw invalid();
  return value as Record<string, unknown>;
}
function array(value: unknown, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw invalid();
  return value;
}
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
  return value;
}
function boolean(value: unknown): boolean { if (typeof value !== 'boolean') throw invalid(); return value; }
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw invalid();
  return value;
}
function model(value: unknown): string {
  const result = text(value, 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(result) || result.includes('://')) throw invalid();
  return result;
}
function providerName(value: unknown): string {
  const result = text(value, 40);
  if (!/^[a-z][a-z0-9-]*$/.test(result)) throw invalid();
  return result;
}
function fieldName(value: unknown): string {
  const result = text(value, 64);
  if (!/^[a-z][a-z0-9_]*$/.test(result)) throw invalid();
  return result;
}
function nullableDigest(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !DIGEST.test(value)) throw invalid();
  return value;
}
function enumeration<const T extends readonly string[]>(value: unknown, options: T): T[number] {
  if (typeof value !== 'string' || !options.includes(value)) throw invalid();
  return value as T[number];
}
function invalid(): KnowledgeConfigError { return new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID'); }
