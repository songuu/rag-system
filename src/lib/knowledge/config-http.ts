import { randomUUID } from 'node:crypto';
import { resolveRagSecurityContext, RagSecurityError } from '../security/request-context';
import { readJsonObjectWithLimit, RequestValidationError } from '../security/request-validation';
import { getPostgresClient } from '../postgres/client';
import { assertExecutableKnowledgeConfig, knowledgeIndexCompatible, parseKnowledgeBaseConfig, type KnowledgeBaseConfig } from './config-schema';
import { KnowledgeConfigError, type KnowledgeConfigRevision, type KnowledgeConfigStore, type KnowledgeConfigScope } from './config-store';
import { assertKnowledgeConfigModelPolicy, knowledgeConfigIdentity, resolveKnowledgeConfig } from './config-resolver';
import { createLegacyKnowledgeConfig } from './legacy-config';
import { assertKnowledgePreparationAvailable } from '../documents/preparation-settings';

type Operation = 'active' | 'draft' | 'activate' | 'import' | 'revisions' | 'initialize';
export interface KnowledgeConfigHttpDependencies {
  authenticate?: typeof resolveRagSecurityContext;
  store?: () => KnowledgeConfigStore | Promise<KnowledgeConfigStore>;
  env?: NodeJS.ProcessEnv;
  prepareInitialization?: (config: KnowledgeBaseConfig,
    scope: KnowledgeConfigScope, signal: AbortSignal) => Promise<KnowledgeBaseConfig>;
}
const METHODS: Record<Operation, readonly string[]> = {
  active: ['GET'], draft: ['GET', 'PUT'], activate: ['POST'], import: ['POST'], revisions: ['GET'], initialize: ['POST'],
};
const HEADERS = { 'cache-control': 'private, no-store', vary: 'Cookie, Authorization, x-rag-workspace-id, x-rag-corpus-id',
  'x-content-type-options': 'nosniff' };

export function createKnowledgeConfigHandler(dependencies: KnowledgeConfigHttpDependencies = {}) {
  return async (operation: Operation, corpusId: string, request: Request): Promise<Response> => {
    const requestId = randomUUID();
    if (!METHODS[operation].includes(request.method)) return json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'This method is not supported.', requestId } },
      405, { allow: METHODS[operation].join(', ') });
    const env = dependencies.env ?? process.env;
    try {
      const context = await (dependencies.authenticate ?? resolveRagSecurityContext)(request, {
        // Reindex is the existing knowledge-admin capability, without instance-wide model administration.
        capability: operation === 'active' ? 'query' : 'reindex', requestedCorpusId: corpusId,
        env, requestIdFactory: () => requestId,
      });
      const scope = { tenantId: context.tenantId, corpusId: context.corpusId };
      const store = dependencies.store ? await dependencies.store() : await defaultStore();
      if (operation === 'active') {
        const snapshot = await resolveKnowledgeConfig(scope, { store, env });
        return json({ ...knowledgeConfigIdentity(snapshot), version: snapshot.headVersion, configuration: snapshot.config });
      }
      if (operation === 'revisions') {
        const params = new URL(request.url).searchParams;
        if ([...params.keys()].some(key => !['limit', 'beforeRevision'].includes(key))
          || [...new Set(params.keys())].some(key => params.getAll(key).length !== 1)) throw invalid();
        const raw = params.get('limit') ?? '20';
        if (!/^[1-9][0-9]?$/.test(raw) || Number(raw) > 50) throw invalid();
        const before = params.get('beforeRevision');
        return json({ revisions: (await store.listRevisions(scope, { limit: Number(raw),
          ...(before === null ? {} : { beforeRevision: decimal(before, false) }) })).map(presentRevision) });
      }
      if (operation === 'draft' && request.method === 'GET') return json(presentState(await store.getState(scope)));

      const body = await readJsonObjectWithLimit(request, 36 * 1024);
      if (operation === 'initialize') {
        keys(body, ['expectedVersion']);
        if (env.RAG_UNIFIED_PUBLICATION_MODE !== 'active') throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
        const expectedVersion = decimal(body.expectedVersion);
        const state = await store.getState(scope);
        // Reject stale/active callers before contacting the model inventory.
        if (state.version !== expectedVersion || state.active) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT');
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
        signal.throwIfAborted();
        const base = state.draft?.config ?? createLegacyKnowledgeConfig(env);
        const configuration = dependencies.prepareInitialization
          ? await dependencies.prepareInitialization(base, scope, signal)
          : await (await import('./config-initialization')).prepareInitialKnowledgeConfig(base, scope, { env, signal });
        signal.throwIfAborted();
        const parsed = parseKnowledgeBaseConfig(configuration);
        assertKnowledgePreparationAvailable(parsed, env);
        assertKnowledgeConfigModelPolicy(parsed, env);
        const saved = await store.saveDraft(scope, { expectedVersion, config: parsed, source: 'manual', actorId: context.actorId });
        signal.throwIfAborted();
        return json(presentState(saved));
      }
      if (operation === 'activate') {
        keys(body, ['expectedVersion', 'draftRevision']);
        if (env.RAG_UNIFIED_PUBLICATION_MODE !== 'active') throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNSUPPORTED');
        const expectedVersion = decimal(body.expectedVersion), draftRevision = decimal(body.draftRevision, false);
        const state = await store.getState(scope);
        if (state.version !== expectedVersion || state.draft?.revision !== draftRevision) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT');
        assertExecutableKnowledgeConfig(state.draft.config);
        assertKnowledgeConfigModelPolicy(state.draft.config, env);
        if (!state.active) assertKnowledgePreparationAvailable(state.draft.config, env);
        return json(presentState(await store.activate(scope, { expectedVersion, draftRevision, actorId: context.actorId })));
      }
      if (operation === 'import') {
        keys(body, ['expectedVersion']);
        return json(presentState(await store.saveDraft(scope, { expectedVersion: decimal(body.expectedVersion),
          config: createLegacyKnowledgeConfig(env), source: 'legacy-import', actorId: context.actorId })));
      }
      keys(body, ['expectedVersion', 'configuration']);
      return json(presentState(await store.saveDraft(scope, { expectedVersion: decimal(body.expectedVersion),
        config: parseKnowledgeBaseConfig(body.configuration), source: 'manual', actorId: context.actorId })));
    } catch (error) {
      if (error instanceof RagSecurityError) return json(error.toResponseBody(), error.status);
      if (error instanceof KnowledgeConfigError || error instanceof RequestValidationError) {
        return json({ error: { code: error.code, message: error.message, requestId } }, error.status);
      }
      const unavailable = new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE');
      return json({ error: { code: unavailable.code, message: unavailable.message, requestId } }, unavailable.status);
    }
  };
}

export const handleKnowledgeConfigRequest = createKnowledgeConfigHandler();

async function defaultStore(): Promise<KnowledgeConfigStore> {
  const client = getPostgresClient();
  if (!client) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE');
  const { PostgresKnowledgeConfigStore } = await import('./postgres-config-store');
  return new PostgresKnowledgeConfigStore(client);
}
function presentRevision(value: KnowledgeConfigRevision) {
  return { revision: value.revision, configDigest: value.configDigest, indexFingerprint: value.indexFingerprint,
    configuration: parseKnowledgeBaseConfig(value.config), actorId: value.actorId, source: value.source, createdAt: value.createdAt };
}
function presentState(state: Awaited<ReturnType<KnowledgeConfigStore['getState']>>) {
  return { version: state.version, draft: state.draft ? presentRevision(state.draft) : null,
    active: state.active ? presentRevision(state.active) : null,
    indexChange: !state.active ? 'unverified' : state.draft && !knowledgeIndexCompatible(state.active.config,state.draft.config)
      ? 'rebuild-required' : 'unchanged' };
}
function decimal(value: unknown, zero = true): string {
  if (typeof value !== 'string' || !(zero ? /^(0|[1-9][0-9]{0,18})$/ : /^[1-9][0-9]{0,18}$/).test(value)
    || BigInt(value) > BigInt('9223372036854775807')) throw invalid();
  return value;
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key)) || allowed.some(key => !Object.hasOwn(value, key))) throw invalid();
}
function invalid() { return new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID'); }
function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { ...HEADERS, ...headers } });
}
