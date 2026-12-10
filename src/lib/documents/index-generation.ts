import { createHash } from 'node:crypto';
import { types } from 'node:util';

/** Isolated layout algebra only: it does not authorize or seal a production publication. */
export const INDEX_GENERATION_PROTOTYPE_PROFILE = 'index-layout-prototype/v2:cjk:sha256-docid/v1:bound-ne/v1' as const;
export const INDEX_GENERATION_PROTOTYPE_LIMITS = Object.freeze({ documents: 1000, chunks: 100000, planBytes: 1024 * 1024, filterBytes: 256 * 1024 });
type TrustLevel = 'external' | 'reviewed' | 'trusted' | 'quarantined';
export interface IndexGenerationScope { readonly tenantId: string; readonly corpusId: string }
export interface IndexGenerationEmbedding {
  readonly model: string; readonly revision: string; readonly dimension: number; readonly indexSchema: string;
}
export interface IndexGenerationDocument {
  readonly documentId: string; readonly documentVersion: string;
  /** Prepared asset/recipe payload identity, independent from the original file version. */
  readonly manifestDigest: string; readonly chunkCount: number;
}
export interface IndexGenerationResource {
  readonly shardId: number; readonly generation: string; readonly collectionName: string; readonly indexName: string;
  readonly documentIds: readonly string[]; readonly chunkCount: number; readonly documentDigest: string; readonly reused: boolean;
}
export interface IndexGenerationPlan {
  readonly profile: typeof INDEX_GENERATION_PROTOTYPE_PROFILE; readonly productionCapable: false;
  readonly namespace: string; readonly scope: IndexGenerationScope; readonly generation: string;
  readonly embedding: IndexGenerationEmbedding; readonly shardCount: 1 | 8;
  readonly documents: readonly IndexGenerationDocument[]; readonly resources: readonly IndexGenerationResource[];
  readonly documentCount: number; readonly totalChunks: number; readonly planDigest: string;
}
export interface IndexGenerationPlanInput {
  namespace: string; scope: IndexGenerationScope; generation: string; embedding: IndexGenerationEmbedding;
  documents: readonly IndexGenerationDocument[]; shardCount: 1 | 8; previous?: IndexGenerationPlan;
}
export interface IndexGenerationQueryScope extends IndexGenerationScope { readonly allowedTrustLevels: readonly TrustLevel[] }
export interface IndexGenerationFilter {
  readonly shardId: number; readonly generation: string; readonly collectionName: string; readonly indexName: string;
  readonly milvus: { readonly filter: string; readonly exprValues: {
    readonly tenantId: string; readonly corpusId: string; readonly allowedTrustLevels: readonly TrustLevel[];
    readonly [key: string]: string | readonly string[];
  } };
  readonly elasticsearchQuery: { readonly bool: {
    readonly filter: readonly ({ term: Record<string, string> } | { terms: { trust_level: readonly TrustLevel[] } })[];
    readonly must_not?: readonly { terms: { document_id: readonly string[] } }[];
  } };
}
export class IndexGenerationPrototypeError extends Error {
  readonly code: 'INDEX_GENERATION_INVALID' | 'INDEX_GENERATION_CONFLICT';
  constructor(code: 'INDEX_GENERATION_INVALID' | 'INDEX_GENERATION_CONFLICT') {
    super(code === 'INDEX_GENERATION_INVALID' ? 'Invalid isolated index generation prototype.' : 'Isolated index generation prototype identity conflicts.');
    this.name = 'IndexGenerationPrototypeError'; this.code = code;
  }
}
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const TRUST = new Set<TrustLevel>(['external', 'reviewed', 'trusted', 'quarantined']);
const issued = new WeakSet<object>();
// Physical names omit scope/model: bind each run namespace to those identities before planning reuse.
const namespaceLeases = new Map<string, { identity: string; latestGeneration: string; plans: Map<string, IndexGenerationPlan> }>();
const hash = (value: unknown) => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createIndexGenerationPlan(input: IndexGenerationPlanInput): IndexGenerationPlan {
  const raw = record(input, ['namespace', 'scope', 'generation', 'embedding', 'documents', 'shardCount'], ['previous']);
  if (typeof raw.namespace !== 'string' || !/^t08a_[a-f0-9]{16}$/.test(raw.namespace)) throw invalid();
  const namespace = raw.namespace, scope = parseScope(raw.scope), generation = parseGeneration(raw.generation);
  const embedding = parseEmbedding(raw.embedding);
  if (raw.shardCount !== 1 && raw.shardCount !== 8) throw invalid();
  const shardCount: 1 | 8 = raw.shardCount;
  const documents = array(raw.documents, 1, INDEX_GENERATION_PROTOTYPE_LIMITS.documents).map(value => {
    const document = record(value, ['documentId', 'documentVersion', 'manifestDigest', 'chunkCount']);
    return { documentId: text(document.documentId, 256), documentVersion: digest(document.documentVersion),
      manifestDigest: digest(document.manifestDigest), chunkCount: integer(document.chunkCount, 1, INDEX_GENERATION_PROTOTYPE_LIMITS.chunks) };
  }).sort((left, right) => compare(left.documentId, right.documentId));
  if (new Set(documents.map(document => document.documentId)).size !== documents.length) throw invalid();
  const totalChunks = documents.reduce((sum, document) => sum + document.chunkCount, 0);
  if (totalChunks > INDEX_GENERATION_PROTOTYPE_LIMITS.chunks) throw invalid();
  const identity = hash([INDEX_GENERATION_PROTOTYPE_PROFILE, scope, embedding, shardCount]);
  const previous = raw.previous === undefined ? undefined : previousPlan(raw.previous, namespace, identity, generation);
  const lease = namespaceLeases.get(namespace);
  if (lease && lease.identity !== identity) throw conflict();
  const grouped = new Map<number, IndexGenerationDocument[]>();
  for (const document of documents) {
    const shardId = createHash('sha256').update('index-layout/shard/v1\0' + document.documentId).digest().readUInt32BE(0) % shardCount;
    const group = grouped.get(shardId) ?? []; group.push(document); grouped.set(shardId, group);
  }
  const resources = [...grouped.entries()].sort(([left], [right]) => left - right).map(([shardId, members]) => {
    const documentDigest = hash(['index-layout-resource/v1', identity, shardId, members]);
    const old = previous?.resources.find(resource => resource.shardId === shardId && resource.documentDigest === documentDigest);
    if (old) return { ...old, reused: true };
    const suffix = namespace.slice('t08a_'.length);
    return { shardId, generation, collectionName: `codex_t08a_${suffix}_s${shardId}_g${generation}`,
      indexName: `codex-layout-t08a-${suffix}-s${shardId}-g${generation}`, documentIds: members.map(document => document.documentId),
      chunkCount: members.reduce((sum, document) => sum + document.chunkCount, 0), documentDigest, reused: false };
  });
  const fields = { profile: INDEX_GENERATION_PROTOTYPE_PROFILE, productionCapable: false as const, namespace,
    scope, generation, embedding, shardCount, documents, resources, documentCount: documents.length, totalChunks };
  if (Buffer.byteLength(JSON.stringify(fields), 'utf8') > INDEX_GENERATION_PROTOTYPE_LIMITS.planBytes) throw invalid();
  const planDigest = hash(fields), existing = lease?.plans.get(generation);
  if (existing) {
    if (existing.planDigest !== planDigest) throw conflict();
    return existing;
  }
  if (lease && BigInt(generation) <= BigInt(lease.latestGeneration)) throw conflict();
  const plan: IndexGenerationPlan = deepFreeze({ ...fields, planDigest });
  const owner = lease ?? { identity, latestGeneration: generation, plans: new Map<string, IndexGenerationPlan>() };
  owner.latestGeneration = generation; owner.plans.set(generation, plan); namespaceLeases.set(namespace, owner); issued.add(plan);
  return plan;
}

/** Caller supplies current authorized scope/tombstones, including for old resources.
 * This prototype does not establish authorization, freshness, seals or publication CAS. */
export function buildIndexGenerationFilters(plan: IndexGenerationPlan, scopeInput: IndexGenerationQueryScope,
    withdrawnDocumentIds: readonly string[]): readonly IndexGenerationFilter[] {
  if (!plan || !issued.has(plan)) throw invalid();
  const raw = record(scopeInput, ['tenantId', 'corpusId', 'allowedTrustLevels']);
  const scope = parseScope({ tenantId: raw.tenantId, corpusId: raw.corpusId });
  if (scope.tenantId !== plan.scope.tenantId || scope.corpusId !== plan.scope.corpusId) throw invalid();
  const trust = array(raw.allowedTrustLevels, 1, 4).map(value => {
    if (typeof value !== 'string' || !TRUST.has(value as TrustLevel)) throw invalid();
    return value as TrustLevel;
  });
  const allowedTrustLevels = [...new Set(trust)].sort();
  const withdrawn = new Set(array(withdrawnDocumentIds, 0, INDEX_GENERATION_PROTOTYPE_LIMITS.documents).map(value => text(value, 256)));
  const filters = plan.resources.map(resource => {
    const ids = resource.documentIds.filter(documentId => withdrawn.has(documentId));
    // Decimal generations stay pinned to each physical resource, including reused shards.
    const filter = `tenant_id == {tenantId} && corpus_id == {corpusId} && trust_level in {allowedTrustLevels} && publication_generation == ${resource.generation}`
      + ids.map((_, index) => ` && document_id != {withdrawnDocument${index}}`).join('');
    // Milvus 2.5.10 ignored a templated NOT-IN in differential live tests; bound inequalities preserve exclusion without interpolating identifiers.
    const exprValues = { ...scope, allowedTrustLevels, ...Object.fromEntries(ids.map((id, index) => [`withdrawnDocument${index}`, id])) };
    const elasticsearchQuery: IndexGenerationFilter['elasticsearchQuery'] = { bool: {
      filter: [{ term: { tenant_id: scope.tenantId } }, { term: { corpus_id: scope.corpusId } },
        { terms: { trust_level: allowedTrustLevels } }, { term: { publication_generation: resource.generation } }],
      ...(ids.length ? { must_not: [{ terms: { document_id: ids } }] } : {}),
    } };
    return { shardId: resource.shardId, generation: resource.generation, collectionName: resource.collectionName,
      indexName: resource.indexName, milvus: { filter, exprValues }, elasticsearchQuery };
  });
  if (Buffer.byteLength(JSON.stringify(filters), 'utf8') > INDEX_GENERATION_PROTOTYPE_LIMITS.filterBytes) throw invalid();
  return deepFreeze(filters);
}

function previousPlan(value: unknown, namespace: string, identity: string, generation: string): IndexGenerationPlan {
  if (!value || typeof value !== 'object' || !issued.has(value)) throw invalid();
  const plan = value as IndexGenerationPlan;
  if (plan.namespace !== namespace || hash([plan.profile, plan.scope, plan.embedding, plan.shardCount]) !== identity
    || BigInt(generation) <= BigInt(plan.generation)) throw invalid();
  return plan;
}
function parseScope(value: unknown): IndexGenerationScope {
  const scope = record(value, ['tenantId', 'corpusId']);
  return { tenantId: text(scope.tenantId, 128), corpusId: text(scope.corpusId, 128) };
}
function parseEmbedding(value: unknown): IndexGenerationEmbedding {
  const embedding = record(value, ['model', 'revision', 'dimension', 'indexSchema']);
  return { model: text(embedding.model, 512), revision: digest(embedding.revision),
    dimension: integer(embedding.dimension, 1, 65536), indexSchema: text(embedding.indexSchema, 256) };
}
function parseGeneration(value: unknown): string {
  // Existing publication adapters use JS safe integers. This prototype does not claim full Int64 transport.
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value) || BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid();
  return value;
}
function digest(value: unknown): string {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw invalid(); return value;
}
function text(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)
    || Buffer.byteLength(value, 'utf8') > maxBytes) throw invalid(); return value;
}
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw invalid(); return value;
}
function record(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value) || Object.getOwnPropertySymbols(value).length
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value), names = Object.keys(descriptors);
  if (required.some(key => !Object.hasOwn(descriptors, key))
    || names.some(key => !required.includes(key) && !optional.includes(key) || !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], 'value'))) throw invalid();
  return Object.fromEntries(names.map(key => [key, descriptors[key].value]));
}
function array(value: unknown, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || types.isProxy(value) || value.length < min || value.length > max || Object.getOwnPropertySymbols(value).length) throw invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value), names = Object.keys(descriptors);
  if (names.length !== value.length + 1) throw invalid();
  const result: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const entry = descriptors[String(index)]; if (!entry?.enumerable || !Object.hasOwn(entry, 'value')) throw invalid(); result.push(entry.value);
  }
  return result;
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) deepFreeze(entry); Object.freeze(value);
  }
  return value;
}
function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
function invalid(): IndexGenerationPrototypeError { return new IndexGenerationPrototypeError('INDEX_GENERATION_INVALID'); }
function conflict(): IndexGenerationPrototypeError { return new IndexGenerationPrototypeError('INDEX_GENERATION_CONFLICT'); }
