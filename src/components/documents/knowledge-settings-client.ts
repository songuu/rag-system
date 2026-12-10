import { ragAuthFetch } from '../../lib/security/auth-client';
import { parseMetadataSchema, parseMetadataFields, parseDeclaredMetadataFilters, type MetadataSchema } from '../../lib/documents/metadata-form-contract';
import type { BuiltinMetadataFilter, MetadataFieldDefinition } from '../../lib/documents/metadata-filter-contract';

export interface KnowledgeSettingsConfiguration extends Readonly<Record<string, unknown>> {
  readonly metadata: Readonly<{ fields: readonly MetadataFieldDefinition[]; filter: readonly BuiltinMetadataFilter[] }>;
}
export interface KnowledgeSettingsRevision {
  readonly revision: string;
  readonly configuration: KnowledgeSettingsConfiguration;
  readonly configDigest: string;
  readonly indexFingerprint: string;
  readonly source?: 'manual' | 'legacy-import';
}
export interface KnowledgeSettingsState {
  readonly version: string;
  readonly active: KnowledgeSettingsRevision | null;
  readonly draft: KnowledgeSettingsRevision | null;
  readonly indexChange: 'unchanged' | 'rebuild-required' | 'unverified';
}
export interface KnowledgeSettingsSession { readonly state: KnowledgeSettingsState }
export type KnowledgeSettingsOperation = 'initialize' | 'import' | 'save' | 'activate';
interface Binding { url: string; scope: string; headers: Readonly<Record<string, string>> }
const sessions = new WeakMap<KnowledgeSettingsSession, Binding>();
const invalid = () => new Error('知识库配置响应无效，请重新读取。');
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
function decimal(value: unknown, zero = false): value is string {
  return typeof value === 'string' && (zero ? /^(0|[1-9][0-9]{0,18})$/ : /^[1-9][0-9]{0,18}$/).test(value)
    && BigInt(value) <= BigInt('9223372036854775807');
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
}
function ordered(value: unknown): unknown {
  return Array.isArray(value) ? value.map(ordered) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, ordered(item)])) : value;
}
export const knowledgeSettingsEqual = (left: unknown, right: unknown) => JSON.stringify(ordered(left)) === JSON.stringify(ordered(right));

function cloneJson(value: unknown, depth = 0): unknown {
  if (depth > 64) throw invalid();
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw invalid(); return value; }
  if (typeof value !== 'object') throw invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Array.isArray(value)) {
    if (Reflect.ownKeys(value).length !== value.length + 1) throw invalid();
    return Array.from({ length: value.length }, (_, index) => {
      const entry = descriptors[index];
      if (!entry || !Object.hasOwn(entry, 'value') || !entry.enumerable) throw invalid();
      return cloneJson(entry.value, depth + 1);
    });
  }
  if (Object.prototype.toString.call(value) !== '[object Object]'
    || Reflect.ownKeys(value).length !== Object.keys(descriptors).length) throw invalid();
  return Object.fromEntries(Object.entries(descriptors).map(([key, entry]) => {
    if (!Object.hasOwn(entry, 'value') || !entry.enumerable) throw invalid();
    return [key, cloneJson(entry.value, depth + 1)];
  }));
}
function snapshotConfiguration(value: unknown): KnowledgeSettingsConfiguration {
  const configuration = object(cloneJson(value)), metadata = object(configuration.metadata);
  if (new TextEncoder().encode(JSON.stringify(configuration)).byteLength > 32 * 1024) {
    throw new Error('配置超过32KiB，请减少字段或过滤条件。');
  }
  const fields = parseMetadataFields(metadata.fields), filter = parseDeclaredMetadataFilters(metadata.filter, fields);
  return freeze({ ...configuration, metadata: { fields, filter } });
}
async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader(); if (!reader) throw invalid();
  const decoder = new TextDecoder(); let bytes = 0, body = '';
  try {
    for (;;) {
      signal.throwIfAborted(); const next = await reader.read(); signal.throwIfAborted();
      if (next.done) break;
      bytes += next.value.byteLength;
      // Two full 32 KiB revisions and their server metadata must fit the reply.
      if (bytes > 128 * 1024) throw invalid();
      body += decoder.decode(next.value, { stream: true });
    }
    body += decoder.decode(); return JSON.parse(body);
  } finally {
    await reader.cancel().catch(() => {}); reader.releaseLock(); signal.throwIfAborted();
  }
}
function revision(value: unknown): KnowledgeSettingsRevision | null {
  if (value === null) return null;
  const record = object(value), configuration = snapshotConfiguration(record.configuration);
  if (!decimal(record.revision)
    || ![record.configDigest, record.indexFingerprint].every(v => typeof v === 'string' && /^sha256:[a-f0-9]{64}$/.test(v))) throw invalid();
  if (record.source !== undefined && record.source !== 'manual' && record.source !== 'legacy-import') throw invalid();
  return { revision: record.revision, configuration,
    configDigest: record.configDigest as string, indexFingerprint: record.indexFingerprint as string,
    ...(record.source === 'manual' || record.source === 'legacy-import' ? { source: record.source } : {}) };
}
function parseState(value: unknown): KnowledgeSettingsState {
  const body = object(value);
  if (!decimal(body.version, true) || !['unchanged', 'rebuild-required', 'unverified'].includes(String(body.indexChange))) throw invalid();
  const active = revision(body.active), draft = revision(body.draft);
  if ([active, draft].some(item => item && BigInt(item.revision) > BigInt(body.version as string))) throw invalid();
  if (active && draft && active.revision === draft.revision && !knowledgeSettingsEqual(active, draft)) throw invalid();
  return freeze({ version: body.version, active, draft, indexChange: body.indexChange as KnowledgeSettingsState['indexChange'] });
}
function issue(state: KnowledgeSettingsState, binding: Binding): KnowledgeSettingsSession {
  const session = Object.freeze({ state }); sessions.set(session, binding); return session;
}
export async function loadKnowledgeSettings(schema: MetadataSchema, fetcher: typeof fetch = ragAuthFetch, signal?: AbortSignal): Promise<KnowledgeSettingsSession | null> {
  const selected = parseMetadataSchema({ success: true, ...schema }); if (!selected.enabled) throw invalid();
  const binding = { url: '/rag-api/knowledge-bases/' + encodeURIComponent(selected.scope.corpusId) + '/config', scope: JSON.stringify(selected.scope),
    headers: Object.freeze({ 'x-rag-workspace-id': selected.scope.tenantId, 'x-rag-corpus-id': selected.scope.corpusId }) };
  const readSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
  readSignal.throwIfAborted();
  try {
    const response = await fetcher(binding.url + '/draft', { headers: binding.headers, cache: 'no-store', redirect: 'error', signal: readSignal });
    if (readSignal.aborted) { void response.body?.cancel().catch(() => {}); readSignal.throwIfAborted(); }
    if (response.status === 403) { void response.body?.cancel().catch(() => {}); return null; }
    if (!response.ok) { void response.body?.cancel().catch(() => {}); throw invalid(); }
    const state = parseState(await readJson(response, readSignal)); readSignal.throwIfAborted(); return issue(state, binding);
  } catch {
    readSignal.throwIfAborted();
    throw new Error('无法读取知识库配置，请稍后刷新。');
  }
}
export class ConfigMutationUnknownError extends Error {
  readonly operation: KnowledgeSettingsOperation;
  readonly expectedVersion: string;
  constructor(operation: KnowledgeSettingsOperation, expectedVersion: string) {
    super('操作结果尚未确认，请读取最新状态；不要重复提交。'); this.name = 'ConfigMutationUnknownError';
    this.operation = operation; this.expectedVersion = expectedVersion;
    Object.freeze(this);
  }
}
export class KnowledgeSettingsHttpError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(({
      KNOWLEDGE_CONFIG_CONFLICT: '配置已被其他操作更新，请刷新后核对。',
      KNOWLEDGE_CONFIG_REINDEX_REQUIRED: '此变更需要重建索引，草稿尚未生效。',
      KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED: '现有资料缺少可验证的配置身份，请先完成重建。',
      KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED: '发布模型身份尚未准备，请模型管理员先准备不可变模型别名，再初始化配置。',
      KNOWLEDGE_CONFIG_UNSUPPORTED: '此草稿包含尚未支持的配置，请核对模型、解析器和执行参数。',
      KNOWLEDGE_CONFIG_INVALID: '配置无效，请检查字段、类型和预算。',
    } as Record<string, string>)[code] ?? '操作未受理，请检查当前权限或配置。');
    this.name = 'KnowledgeSettingsHttpError'; this.code = /^[A-Z0-9_]{1,96}$/.test(code) ? code : 'CONFIGURATION_REJECTED';
  }
}
interface MutationFacts {
  readonly scope: string;
  readonly before: KnowledgeSettingsState;
  readonly configuration?: KnowledgeSettingsConfiguration;
}
const unknownMutations = new WeakMap<ConfigMutationUnknownError, MutationFacts>();
function bindingFor(session: KnowledgeSettingsSession): Binding {
  const binding = sessions.get(session); if (!binding) throw invalid(); return binding;
}
export function knowledgeActivationBlocker(session: KnowledgeSettingsSession): string {
  const { active, draft, indexChange } = session.state;
  if (!draft) return '尚无已保存草稿。';
  if (active?.revision === draft.revision) return '当前草稿已经生效。';
  if (indexChange === 'rebuild-required') return '此草稿需要重建索引，完成重建前不会生效。';
  return '';
}
async function mutate(session: KnowledgeSettingsSession, operation: KnowledgeSettingsOperation,
  configuration: KnowledgeSettingsConfiguration | undefined, fetcher: typeof fetch, signal?: AbortSignal): Promise<KnowledgeSettingsSession> {
  const binding = bindingFor(session); signal?.throwIfAborted();
  const payload = { expectedVersion: session.state.version,
    ...(operation === 'save' ? { configuration } : operation === 'activate' ? { draftRevision: session.state.draft!.revision } : {}) };
  const writeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
  const suffix = operation === 'save' ? '/draft' : operation === 'activate' ? '/activate' : operation === 'import' ? '/import-legacy' : '';
  try {
    const response = await fetcher(binding.url + suffix, { method: operation === 'save' ? 'PUT' : 'POST',
      headers: { ...binding.headers, 'Content-Type': 'application/json' }, cache: 'no-store', redirect: 'error', body: JSON.stringify(payload), signal: writeSignal });
    if (writeSignal.aborted) { void response.body?.cancel().catch(() => {}); writeSignal.throwIfAborted(); }
    if (!response.ok) {
      if ([400, 401, 403, 404, 409, 413, 422, 429].includes(response.status)) {
        let code = 'CONFIGURATION_REJECTED';
        try { const value = object(await readJson(response, writeSignal)), error = object(value.error); if (typeof error.code === 'string') code = error.code; } catch {}
        writeSignal.throwIfAborted(); throw new KnowledgeSettingsHttpError(code);
      }
      void response.body?.cancel().catch(() => {}); throw invalid();
    }
    const state = parseState(await readJson(response, writeSignal));
    if (BigInt(state.version) !== BigInt(session.state.version) + BigInt(1)) throw invalid();
    if (operation === 'activate') {
      if (!knowledgeSettingsEqual(state.active, session.state.draft) || !knowledgeSettingsEqual(state.draft, session.state.draft)
        || state.indexChange !== 'unchanged') throw invalid();
    } else {
      if (!state.draft || state.draft.revision !== state.version || !knowledgeSettingsEqual(state.active, session.state.active)) throw invalid();
      if (operation === 'save' ? !knowledgeSettingsEqual(state.draft.configuration, configuration)
        : state.draft.source !== (operation === 'initialize' ? 'manual' : 'legacy-import')) throw invalid();
    }
    writeSignal.throwIfAborted(); return issue(state, binding);
  } catch (error) {
    if (error instanceof KnowledgeSettingsHttpError) throw error;
    const unknown = new ConfigMutationUnknownError(operation, session.state.version);
    unknownMutations.set(unknown, Object.freeze({ scope: binding.scope, before: session.state, ...(configuration ? { configuration } : {}) }));
    throw unknown;
  }
}
export async function initializeKnowledgeSettings(session: KnowledgeSettingsSession, fetcher: typeof fetch = ragAuthFetch, signal?: AbortSignal): Promise<KnowledgeSettingsSession> {
  bindingFor(session);
  if (session.state.active) throw new Error('知识库已有生效配置，请编辑草稿；无需重新初始化。');
  return mutate(session, 'initialize', undefined, fetcher, signal);
}
export async function importLegacyKnowledgeSettings(session: KnowledgeSettingsSession, fetcher: typeof fetch = ragAuthFetch, signal?: AbortSignal): Promise<KnowledgeSettingsSession> {
  return mutate(session, 'import', undefined, fetcher, signal);
}
export async function saveKnowledgeSettings(session: KnowledgeSettingsSession, configuration: Readonly<Record<string, unknown>>, fetcher: typeof fetch = ragAuthFetch, signal?: AbortSignal): Promise<KnowledgeSettingsSession> {
  bindingFor(session); signal?.throwIfAborted();
  return mutate(session, 'save', snapshotConfiguration(configuration), fetcher, signal);
}
export async function activateKnowledgeSettings(session: KnowledgeSettingsSession, fetcher: typeof fetch = ragAuthFetch, signal?: AbortSignal): Promise<KnowledgeSettingsSession> {
  bindingFor(session); const blocked = knowledgeActivationBlocker(session); if (blocked) throw new Error(blocked);
  return mutate(session, 'activate', session.state.draft!.configuration, fetcher, signal);
}
export function reconcileKnowledgeMutation(session: KnowledgeSettingsSession, error: ConfigMutationUnknownError): 'pending' | 'expected' | 'changed' {
  const binding = bindingFor(session), facts = unknownMutations.get(error);
  if (!facts || binding.scope !== facts.scope) throw invalid();
  if (BigInt(session.state.version) <= BigInt(error.expectedVersion)) return 'pending';
  // A later head rules out the old CAS succeeding in the future, but does not
  // establish which actor/request produced the currently observed state.
  if (error.operation === 'save' && session.state.draft && facts.configuration
    && knowledgeSettingsEqual(session.state.draft.configuration, facts.configuration)
    && knowledgeSettingsEqual(session.state.active, facts.before.active)) return 'expected';
  if (error.operation === 'activate' && knowledgeSettingsEqual(session.state.active, facts.before.draft)
    && knowledgeSettingsEqual(session.state.draft, facts.before.draft)) return 'expected';
  return 'changed';
}
