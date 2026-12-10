import {
  compareCorpusBuildDocumentIds, corpusBuildFrameHash, parseCorpusBuildMember, summarizeCorpusBuildMembers,
  type CorpusBuildBinding, type CorpusBuildMember, type CorpusBuildScope,
} from './corpus-build-protocol';

export interface CorpusProviderIntent {
  operationId: string;
  reservedName: string;
  backendId: null;
  resourceId: null;
}
export interface CorpusShardIntent {
  shardId: number;
  documentCount: number;
  chunkCount: number;
  inputDigest: string;
  physicalGeneration: string | null;
  milvus: CorpusProviderIntent | null;
  elasticsearch: CorpusProviderIntent | null;
}
export interface CorpusShardIntentPlan extends CorpusBuildScope {
  profile: 'corpus-shard-intents/v1';
  requestId: string;
  buildFence: string;
  attemptId: string;
  state: 'not_dispatched';
  layoutMode: 'document';
  activeRootId: null;
  providerDispatchAllowed: false;
  physicalDeletionAuthorized: false;
  configHeadVersion: string;
  configRevision: string;
  configDigest: string;
  indexFingerprint: string;
  memberDigest: string;
  sourceFingerprint: string;
  layoutDigest: string;
  snapshotDigest: string;
  hashProfile: 'sha256-docid/v1';
  shardCount: 8;
  documentCount: number;
  chunkCount: number;
  planDigest: string;
  shards: CorpusShardIntent[];
}

const PLAN_FIELDS = ['profile', 'requestId', 'tenantId', 'corpusId', 'buildFence', 'attemptId', 'state', 'layoutMode',
  'activeRootId', 'providerDispatchAllowed', 'physicalDeletionAuthorized', 'configHeadVersion', 'configRevision',
  'configDigest', 'indexFingerprint', 'memberDigest', 'sourceFingerprint', 'layoutDigest', 'snapshotDigest',
  'hashProfile', 'shardCount', 'documentCount', 'chunkCount', 'planDigest', 'shards'];
const SHARD_FIELDS = ['shardId', 'documentCount', 'chunkCount', 'inputDigest', 'physicalGeneration', 'milvus', 'elasticsearch'];
const PROVIDER_FIELDS = ['operationId', 'reservedName', 'backendId', 'resourceId'];
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^sha256:[0-9a-f]{64}$/;
const MAX = BigInt('9223372036854775807');
const MAX_DTO_BYTES = 64 * 1024;

/** Input identity intentionally excludes mutable head/xmin revisions and lease ownership. */
export function computeCorpusShardInputDigests(
  scope: CorpusBuildScope, indexFingerprint: string, values: readonly CorpusBuildMember[],
): readonly string[] {
  const tenantId = scopeId(scope.tenantId), corpusId = scopeId(scope.corpusId);
  hash(indexFingerprint);
  const members = checkedMembers(values);
  summarizeCorpusBuildMembers(members);
  return Object.freeze(Array.from({ length: 8 }, (_, shardId) => {
    const selected = members.filter(member => member.shardId === shardId);
    return corpusBuildFrameHash(['corpus-shard/source/v1', tenantId, corpusId, indexFingerprint, String(shardId), String(selected.length),
      ...selected.flatMap(member => [member.documentId, member.documentGeneration, member.assetId, member.contentVersion,
        member.manifestDigest, member.canonicalMetadataDigest, String(member.chunkCount)])]);
  }));
}

/** A checksum binds the whole allocation receipt; it does not grant provider access. */
export function computeCorpusShardIntentPlanDigest(plan: Omit<CorpusShardIntentPlan, 'planDigest'>): string {
  return corpusBuildFrameHash(['corpus-shard-intents/v1', plan.requestId, plan.tenantId, plan.corpusId, plan.buildFence, plan.attemptId,
    plan.configHeadVersion, plan.configRevision, plan.configDigest, plan.indexFingerprint, plan.memberDigest, plan.sourceFingerprint,
    plan.layoutDigest, plan.snapshotDigest, 'sha256-docid/v1', '8', String(plan.documentCount), String(plan.chunkCount),
    ...plan.shards.flatMap(shard => [String(shard.shardId), String(shard.documentCount), String(shard.chunkCount), shard.inputDigest,
      shard.physicalGeneration ?? '', shard.milvus?.operationId ?? '', shard.milvus?.reservedName ?? '',
      shard.elasticsearch?.operationId ?? '', shard.elasticsearch?.reservedName ?? ''])]);
}

export function parseCorpusShardIntentPlan(
  value: unknown, binding: CorpusBuildBinding, buildFence: string,
): CorpusShardIntentPlan {
  dtoBudget(value);
  const row = closed(value, PLAN_FIELDS);
  if (row.profile !== 'corpus-shard-intents/v1' || row.state !== 'not_dispatched' || row.layoutMode !== 'document'
    || row.activeRootId !== null || row.providerDispatchAllowed !== false || row.physicalDeletionAuthorized !== false
    || row.hashProfile !== 'sha256-docid/v1' || row.shardCount !== 8 || row.requestId !== binding.requestId
    || row.tenantId !== binding.scope.tenantId || row.corpusId !== binding.scope.corpusId || row.buildFence !== decimal(buildFence)) {
    throw invalid();
  }
  if (!Array.isArray(row.shards) || row.shards.length !== 8) throw invalid();
  for (let index = 0; index < 8; index++) {
    if (!Object.hasOwn(row.shards, index)) throw invalid();
  }
  const physicalGenerations = new Set<string>(), milvusOperations = new Set<string>(), elasticsearchOperations = new Set<string>();
  const shards = row.shards.map((value, index): CorpusShardIntent => {
    const shard = closed(value, SHARD_FIELDS);
    integer(shard.shardId, index, index);
    const documentCount = integer(shard.documentCount, 0, 1000), chunkCount = integer(shard.chunkCount, documentCount, 13500);
    const inputDigest = hash(shard.inputDigest);
    if ((documentCount === 0) !== (chunkCount === 0)) throw invalid();
    if (documentCount === 0) {
      if (shard.physicalGeneration !== null || shard.milvus !== null || shard.elasticsearch !== null) throw invalid();
      return { shardId: index, documentCount, chunkCount, inputDigest, physicalGeneration: null, milvus: null, elasticsearch: null };
    }
    const physicalGeneration = uuid(shard.physicalGeneration, true);
    const milvus = providerIntent(shard.milvus, physicalGeneration), elasticsearch = providerIntent(shard.elasticsearch, physicalGeneration);
    if (physicalGenerations.has(physicalGeneration) || milvusOperations.has(milvus.operationId)
      || elasticsearchOperations.has(elasticsearch.operationId) || milvus.operationId === elasticsearch.operationId) throw invalid();
    physicalGenerations.add(physicalGeneration); milvusOperations.add(milvus.operationId); elasticsearchOperations.add(elasticsearch.operationId);
    return { shardId: index, documentCount, chunkCount, inputDigest, physicalGeneration, milvus, elasticsearch };
  });
  const documentCount = integer(row.documentCount, 1, 1000), chunkCount = integer(row.chunkCount, documentCount, 100000);
  if (shards.reduce((total, shard) => total + shard.documentCount, 0) !== documentCount
    || shards.reduce((total, shard) => total + shard.chunkCount, 0) !== chunkCount) throw invalid();
  const configHeadVersion = decimal(row.configHeadVersion), configRevision = decimal(row.configRevision);
  if (BigInt(configRevision) > BigInt(configHeadVersion)) throw invalid();
  const result: CorpusShardIntentPlan = {
    profile: 'corpus-shard-intents/v1', requestId: uuid(row.requestId), tenantId: scopeId(row.tenantId), corpusId: scopeId(row.corpusId),
    buildFence: decimal(row.buildFence), attemptId: uuid(row.attemptId, true), state: 'not_dispatched', layoutMode: 'document',
    activeRootId: null, providerDispatchAllowed: false, physicalDeletionAuthorized: false, configHeadVersion, configRevision,
    configDigest: hash(row.configDigest), indexFingerprint: hash(row.indexFingerprint), memberDigest: hash(row.memberDigest),
    sourceFingerprint: hash(row.sourceFingerprint), layoutDigest: hash(row.layoutDigest), snapshotDigest: hash(row.snapshotDigest),
    hashProfile: 'sha256-docid/v1', shardCount: 8, documentCount, chunkCount, planDigest: hash(row.planDigest), shards,
  };
  if (result.planDigest !== computeCorpusShardIntentPlanDigest(result)) throw invalid();
  dtoBudget(result);
  return deepFreeze(result);
}

/** Verify allocation inputs against complete saved members, without reading source bodies. */
export function verifyCorpusShardIntentMembers(plan: CorpusShardIntentPlan, values: readonly CorpusBuildMember[]): true {
  const result = parseCorpusShardIntentPlan(plan, { scope: plan, requestId: plan.requestId }, plan.buildFence);
  const members = checkedMembers(values), summary = summarizeCorpusBuildMembers(members);
  if (result.memberDigest !== summary.memberDigest || result.documentCount !== summary.documentCount || result.chunkCount !== summary.chunkCount) throw invalid();
  const digests = computeCorpusShardInputDigests(result, result.indexFingerprint, members);
  for (let index = 0; index < 8; index++) {
    const shard = result.shards[index], expected = summary.shards[index];
    if (shard.inputDigest !== digests[index] || shard.documentCount !== expected.documentCount || shard.chunkCount !== expected.chunkCount) throw invalid();
  }
  return true;
}

function checkedMembers(values: readonly CorpusBuildMember[]): CorpusBuildMember[] {
  if (!Array.isArray(values) || values.length < 1 || values.length > 1000) throw invalid();
  return values.map(parseCorpusBuildMember).sort((left, right) => compareCorpusBuildDocumentIds(left.documentId, right.documentId));
}
function providerIntent(value: unknown, physicalGeneration: string): CorpusProviderIntent {
  const row = closed(value, PROVIDER_FIELDS), reservedName = 'rag_corpus_' + physicalGeneration.replaceAll('-', '');
  if (row.reservedName !== reservedName || row.backendId !== null || row.resourceId !== null) throw invalid();
  return { operationId: uuid(row.operationId, true), reservedName, backendId: null, resourceId: null };
}
function closed(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== [...fields].sort().join(',')) throw invalid();
  return value as Record<string, unknown>;
}
function scopeId(value: unknown): string { if (typeof value !== 'string' || !SCOPE.test(value)) throw invalid(); return value; }
function hash(value: unknown): string { if (typeof value !== 'string' || !SHA.test(value)) throw invalid(); return value; }
function uuid(value: unknown, v4 = false): string { if (typeof value !== 'string' || !(v4 ? UUID_V4 : UUID).test(value)) throw invalid(); return value; }
function decimal(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > MAX) throw invalid();
  return value;
}
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
  return value;
}
function dtoBudget(value: unknown): void {
  let encoded: string | undefined;
  try { encoded = JSON.stringify(value); } catch { throw invalid(); }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > MAX_DTO_BYTES) throw invalid();
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.freeze(value); for (const child of Object.values(value)) deepFreeze(child); }
  return value;
}
function invalid(): Error { return new Error('Invalid corpus shard intent protocol.'); }
