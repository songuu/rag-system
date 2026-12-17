import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import {
  canRagCapability,
  RagSecurityError,
  resolveRagSecurityContext,
  type RagSecurityContext,
} from '@/lib/security/request-context';
import { loadEnvConfig } from '@/lib/model-config-env';
import type { ObservedAskRecord } from '@/lib/rag/core/provider-usage-observer';
import type {
  CompactionStrategy,
  CompressionModelTransport,
  ContextCompressionError,
  ConversationScope,
  ModelContextProfile,
} from '@/lib/context-compression';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type CompressionModule = typeof import('@/lib/context-compression');

let compressionModulePromise: Promise<CompressionModule> | null = null;
async function loadCompressionModule(): Promise<CompressionModule> {
  // Lazy-load after legacy route policy guard so disabled environments incur zero runtime imports.
  if (!compressionModulePromise) {
    compressionModulePromise = import('@/lib/context-compression');
  }
  return compressionModulePromise;
}

interface LabRuntimeState {
  store: InstanceType<CompressionModule['InMemoryContextCompressionStore']>;
  profiles: InstanceType<CompressionModule['ModelContextProfileRegistry']>;
  simulator: InstanceType<CompressionModule['KvCachePrefixTrieSimulator']>;
  virtualClockOffsetMs: number;
  sessionModes: Map<string, 'simulator' | 'live'>;
}

const globalRegistry = globalThis as typeof globalThis & {
  __ragContextCompressionLabV3?: LabRuntimeState;
};

async function getLabRuntime(): Promise<{ mod: CompressionModule; state: LabRuntimeState }> {
  const mod = await loadCompressionModule();
  const existing = globalRegistry.__ragContextCompressionLabV3;
  // Re-initialize cleanly if Next.js HMR updated store/simulator prototypes in a long-lived dev server.
  const isCompatible =
    existing !== undefined
    && typeof existing.store?.getTranscriptStats === 'function'
    && typeof existing.store?.listAllRequestTelemetry === 'function'
    && typeof existing.store?.listAllContextEvents === 'function'
    && typeof existing.store?.withConversationLock === 'function'
    && typeof existing.simulator?.complete === 'function';

  if (!isCompatible) {
    const state: LabRuntimeState = {
      store: new mod.InMemoryContextCompressionStore(),
      profiles: new mod.ModelContextProfileRegistry(),
      simulator: null as unknown as InstanceType<CompressionModule['KvCachePrefixTrieSimulator']>,
      virtualClockOffsetMs: 0,
      sessionModes: new Map(),
    };
    state.simulator = new mod.KvCachePrefixTrieSimulator({
      now: () => Date.now() + state.virtualClockOffsetMs,
    });
    globalRegistry.__ragContextCompressionLabV3 = state;
  }
  return { mod, state: globalRegistry.__ragContextCompressionLabV3! };
}

function resolveLabScope(security: RagSecurityContext, conversationId: string): ConversationScope {
  if (!security.enforceIsolation) {
    return {
      tenantId: 'local-dev',
      corpusId: 'context-management-lab',
      actorId: 'local-operator',
      conversationId,
    };
  }
  return {
    tenantId: security.tenantId,
    corpusId: security.corpusId,
    actorId: security.actorId,
    conversationId,
  };
}

function resolveLabScopeFilter(
  security: RagSecurityContext,
  includeAllActorsInCorpus: boolean
): { tenantId: string; corpusId: string; actorId?: string } {
  if (!security.enforceIsolation) {
    return { tenantId: 'local-dev', corpusId: 'context-management-lab' };
  }
  return includeAllActorsInCorpus
    ? { tenantId: security.tenantId, corpusId: security.corpusId }
    : { tenantId: security.tenantId, corpusId: security.corpusId, actorId: security.actorId };
}

function sessionModeKey(scope: ConversationScope): string {
  return `${scope.tenantId}:${scope.corpusId}:${scope.actorId}:${scope.conversationId}`;
}

function filterAskRecordsForSecurity(
  security: RagSecurityContext,
  records: ObservedAskRecord[]
): ObservedAskRecord[] {
  if (!security.enforceIsolation) return records;
  return records.filter(
    record => record.tenantId === security.tenantId && record.corpusId === security.corpusId
  );
}

function noStoreJson(body: unknown, status = 200): Response {
  return NextResponse.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function buildLiveTransport(
  mod: CompressionModule,
  profile: ModelContextProfile
): CompressionModelTransport {
  const env = loadEnvConfig();
  const provider = profile.provider.toLowerCase();

  if (provider === 'ollama' || (provider !== 'deepseek' && provider !== 'openai' && env.MODEL_PROVIDER === 'ollama')) {
    return mod.createOllamaChatTransport({
      baseUrl: env.OLLAMA_BASE_URL || 'http://localhost:11434',
    });
  }

  if (env.MODEL_PROVIDER === 'custom' && env.CUSTOM_BASE_URL) {
    return mod.createOpenAiCompatTransport({
      baseUrl: env.CUSTOM_BASE_URL,
      apiKey: env.CUSTOM_API_KEY,
    });
  }

  if (env.MODEL_PROVIDER === 'openrouter') {
    return mod.createOpenAiCompatTransport({
      baseUrl: env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
      apiKey: env.OPENROUTER_API_KEY,
    });
  }

  if (env.MODEL_PROVIDER === 'lemonade') {
    return mod.createOpenAiCompatTransport({
      baseUrl: env.LEMONADE_BASE_URL || 'http://localhost:8000/api/v1',
      apiKey: env.LEMONADE_API_KEY,
    });
  }

  const baseUrl =
    env.OPENAI_BASE_URL
    || (provider === 'deepseek' ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1');
  return mod.createOpenAiCompatTransport({
    baseUrl,
    apiKey: env.OPENAI_API_KEY || env.CUSTOM_API_KEY,
  });
}

function resolveTransportForCall(input: {
  mod: CompressionModule;
  state: LabRuntimeState;
  mode: 'simulator' | 'live';
  profile: ModelContextProfile;
  simulateBillingFailover?: boolean;
  simulateServerCompaction?: boolean;
  simulateCompactionFailure?: boolean;
}): CompressionModelTransport {
  const { mod, state, mode, profile } = input;
  const nowFn = () => Date.now() + state.virtualClockOffsetMs;

  if (mode === 'live') {
    const primary = buildLiveTransport(mod, profile);
    const fallbackProfile = state.profiles.getFailoverTarget(profile);
    if (fallbackProfile) {
      const fallback = buildLiveTransport(mod, fallbackProfile);
      return mod.createFailoverTransport({ primary, fallback, fallbackProfile });
    }
    return primary;
  }

  // Simulator mode: supports one-off fault injection while sharing the persistent Prefix-Trie cache!
  if (
    !input.simulateBillingFailover
    && !input.simulateServerCompaction
    && !input.simulateCompactionFailure
  ) {
    return state.simulator;
  }

  let localCallIndex = 0;
  return {
    async complete(req) {
      localCallIndex += 1;
      if (input.simulateBillingFailover && localCallIndex === 1) {
        throw new mod.ContextCompressionError(
          'PROVIDER_BILLING_OR_QUOTA',
          'Simulated 402 Insufficient Balance on primary large-context model.',
          { status: 402, retryable: false }
        );
      }
      if (input.simulateCompactionFailure && req.operation.startsWith('context_compaction')) {
        throw new mod.ContextCompressionError(
          'PROVIDER_TRANSIENT_FAILURE',
          'Simulated 503 upstream compaction service outage.',
          { status: 503, retryable: true }
        );
      }
      const response = await state.simulator.complete(req);
      if (input.simulateServerCompaction && localCallIndex === 1) {
        return {
          ...response,
          usage: {
            ...response.usage,
            providerResponseId: response.usage.providerResponseId ?? `resp_sim_${nowFn()}`,
            serverCompactionDetected: true,
            serverCompactionOpaqueItem: {
              type: 'compaction',
              encrypted_content: `enc_opaque_${nowFn()}`,
            },
          },
        };
      }
      return response;
    },
  };
}

function requireConversationId(mod: CompressionModule, value: unknown): string {
  const assertId: CompressionModule['validateConversationId'] = mod.validateConversationId;
  assertId(value);
  return value;
}

function errorResponse(mod: CompressionModule | null, error: unknown): Response {
  if (error instanceof RagSecurityError) {
    return noStoreJson(error.toResponseBody(), error.status);
  }
  if (mod && error instanceof mod.ContextCompressionError) {
    const err = error as ContextCompressionError;
    return noStoreJson({ success: false, code: err.code, error: err.message }, err.status);
  }
  return noStoreJson(
    {
      success: false,
      error: error instanceof Error ? error.message : '未知错误',
    },
    500
  );
}

export async function GET(request: Request) {
  let mod: CompressionModule | null = null;
  try {
    const security = await resolveRagSecurityContext(request, { capability: 'query' });
    const canManageRuntime = canRagCapability(security, 'manage-runtime');
    const readOnlyMode = !canManageRuntime;

    const runtimeCtx = await getLabRuntime();
    mod = runtimeCtx.mod;
    const { state } = runtimeCtx;
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') ?? 'sessions';
    const sessionId = searchParams.get('sessionId');
    const scopeFilter = resolveLabScopeFilter(security, canManageRuntime);

    switch (action) {
      case 'profiles': {
        const configuredProvider = canManageRuntime
          ? (() => {
              const env = loadEnvConfig();
              return {
                provider: env.MODEL_PROVIDER,
                llmModel:
                  env.MODEL_PROVIDER === 'ollama'
                    ? env.OLLAMA_LLM_MODEL
                    : env.MODEL_PROVIDER === 'custom'
                    ? env.CUSTOM_LLM_MODEL || env.OPENAI_LLM_MODEL
                    : env.MODEL_PROVIDER === 'openrouter'
                    ? env.OPENROUTER_LLM_MODEL
                    : env.OPENAI_LLM_MODEL,
              };
            })()
          : undefined;
        return noStoreJson({
          success: true,
          profiles: state.profiles.list(),
          ...(configuredProvider ? { configuredProvider } : {}),
          readOnlyMode,
          accessMode: security.accessMode,
          virtualClockOffsetSeconds: Math.round(state.virtualClockOffsetMs / 1000),
        });
      }

      case 'sessions': {
        const sessions = await state.store.listSessions(scopeFilter);
        return noStoreJson({
          success: true,
          readOnlyMode,
          accessMode: security.accessMode,
          sessions: sessions.map(s => ({
            ...s,
            transportMode: state.sessionModes.get(sessionModeKey(s.scope)) ?? 'simulator',
          })),
          count: sessions.length,
        });
      }

      case 'session': {
        if (!sessionId) {
          return noStoreJson(
            { success: false, code: 'INVALID_SESSION_ID', error: '缺少 sessionId' },
            400
          );
        }
        const validSessionId = requireConversationId(mod, sessionId);
        const scope = resolveLabScope(security, validSessionId);
        const orchestrator = new mod.ContextCompressionOrchestrator({
          store: state.store,
          transport: state.simulator,
          profiles: state.profiles,
          now: () => Date.now() + state.virtualClockOffsetMs,
        });
        const inspection = await orchestrator.getSessionInspection(scope);
        if (!inspection) {
          return noStoreJson(
            { success: false, code: 'SESSION_NOT_FOUND', error: '会话不存在' },
            404
          );
        }
        return noStoreJson({
          success: true,
          ...inspection,
          readOnlyMode,
          transportMode: state.sessionModes.get(sessionModeKey(scope)) ?? 'simulator',
          recentSimulatorCalls: canManageRuntime ? state.simulator.recordedCalls.slice(-15) : [],
        });
      }

      case 'search-history': {
        if (!sessionId) {
          return noStoreJson(
            { success: false, code: 'INVALID_SESSION_ID', error: '缺少 sessionId' },
            400
          );
        }
        const validSessionId = requireConversationId(mod, sessionId);
        const query = (searchParams.get('query') ?? '').trim();
        const limit = Number.parseInt(searchParams.get('limit') ?? '5', 10);
        const aroundSeqRaw = searchParams.get('aroundSeq');
        const aroundSeq = aroundSeqRaw ? Number.parseInt(aroundSeqRaw, 10) : undefined;
        const result = await state.store.searchHistory({
          scope: resolveLabScope(security, validSessionId),
          query,
          limit: Number.isFinite(limit) ? limit : 5,
          ...(aroundSeq !== undefined && Number.isFinite(aroundSeq) ? { aroundSeq } : {}),
        });
        return noStoreJson({ success: true, result });
      }

      case 'insights': {
        const rangeParam = searchParams.get('range');
        const range =
          rangeParam === 'today' || rangeParam === '7d' || rangeParam === '30d' || rangeParam === 'all'
            ? rangeParam
            : '30d';
        const sourceParam = searchParams.get('source');
        const source: 'all' | 'ask' | 'lab' =
          sourceParam === 'ask' || sourceParam === 'lab' || sourceParam === 'all'
            ? sourceParam
            : 'all';
        const selectedDate = searchParams.get('date') || null;
        const [{ listObservedAskTelemetry }, labSessions, labRequests, labEvents, labEpochs] =
          await Promise.all([
            import('@/lib/rag/core/provider-usage-observer'),
            state.store.listSessions(scopeFilter),
            state.store.listAllRequestTelemetry(scopeFilter),
            state.store.listAllContextEvents(scopeFilter),
            state.store.listAllEpochs(scopeFilter),
          ]);

        const askRecords = filterAskRecordsForSecurity(security, listObservedAskTelemetry());
        const askDataset = mod.convertObservedAskRecordsToDataset(askRecords, state.profiles);

        const sessions =
          source === 'ask'
            ? askDataset.sessions
            : source === 'lab'
              ? labSessions
              : [...askDataset.sessions, ...labSessions];
        const requests =
          source === 'ask'
            ? askDataset.requests
            : source === 'lab'
              ? labRequests
              : [...askDataset.requests, ...labRequests];
        const events =
          source === 'ask'
            ? askDataset.events
            : source === 'lab'
              ? labEvents
              : [...askDataset.events, ...labEvents];
        const epochs =
          source === 'ask'
            ? askDataset.epochs
            : source === 'lab'
              ? labEpochs
              : [...askDataset.epochs, ...labEpochs];

        const insights = mod.buildCrossSessionInsights({
          sessions,
          requests,
          events,
          epochs,
          range,
          selectedDate,
          now: Date.now() + state.virtualClockOffsetMs,
        });
        const mergedSessions = [
          ...(source !== 'lab'
            ? askDataset.sessions.map(s => ({
                ...s,
                source: 'ask_live' as const,
                askMeta: askDataset.sessionMetaById.get(s.scope.conversationId),
                transportMode: 'live' as const,
              }))
            : []),
          ...(source !== 'ask'
            ? labSessions.map(s => ({
                ...s,
                source: 'compression_lab' as const,
                transportMode: state.sessionModes.get(sessionModeKey(s.scope)) ?? 'simulator',
              }))
            : []),
        ].sort((a, b) => b.updatedAt - a.updatedAt);

        return noStoreJson({
          success: true,
          readOnlyMode,
          accessMode: security.accessMode,
          localDevDetailCapture: !security.enforceIsolation,
          source,
          sourceCounts: {
            all: askDataset.sessions.length + labSessions.length,
            ask: askDataset.sessions.length,
            lab: labSessions.length,
            askRequests: askRecords.length,
          },
          insights,
          sessions: mergedSessions,
        });
      }

      case 'session-dissection': {
        if (!sessionId) {
          return noStoreJson(
            { success: false, code: 'INVALID_SESSION_ID', error: '缺少 sessionId' },
            400
          );
        }
        const validSessionId = requireConversationId(mod, sessionId);
        const scope = resolveLabScope(security, validSessionId);
        const session = await state.store.getSession(scope);
        if (!session) {
          const { listObservedAskTelemetry, getLocalDevAskInspectionDetails } = await import(
            '@/lib/rag/core/provider-usage-observer'
          );
          const askRecords = filterAskRecordsForSecurity(security, listObservedAskTelemetry());
          const askDissection = mod.buildObservedAskSessionDissection(
            validSessionId,
            askRecords,
            state.profiles,
            !security.enforceIsolation
              ? { getRecordDetails: getLocalDevAskInspectionDetails }
              : undefined
          );
          if (askDissection) {
            const askDataset = mod.convertObservedAskRecordsToDataset(askRecords, state.profiles);
            return noStoreJson({
              success: true,
              readOnlyMode,
              accessMode: security.accessMode,
              localDevDetailCapture: !security.enforceIsolation,
              source: 'ask_live',
              askMeta: askDataset.sessionMetaById.get(validSessionId),
              dissection: askDissection,
            });
          }
          return noStoreJson(
            { success: false, code: 'SESSION_NOT_FOUND', error: '会话不存在', readOnlyMode },
            404
          );
        }
        const profile = state.profiles.resolve({
          profileId: session.profileId,
          provider: session.modelProvider,
          modelName: session.modelName,
          overrides: session.profileOverrides,
        });
        const [activeMessages, requests, events, epochs] = await Promise.all([
          state.store.getActiveWindowMessages(scope),
          state.store.listRequestTelemetry(scope),
          state.store.listContextEvents(scope),
          state.store.listEpochs(scope),
        ]);
        const threshold = mod.computeWindowBudgetThreshold(profile, session.emaSampleCount);
        const dissection = mod.buildSessionContextDissection({
          session,
          profile,
          tools: [mod.HISTORY_SEARCH_TOOL_DEFINITION],
          activeMessages,
          requests,
          events,
          epochs,
          triggerThresholdTokens: threshold.triggerThresholdTokens,
        });
        return noStoreJson({
          success: true,
          readOnlyMode,
          accessMode: security.accessMode,
          localDevDetailCapture: !security.enforceIsolation,
          source: 'compression_lab',
          dissection,
        });
      }

      default:
        return noStoreJson({ success: false, error: '未知操作' }, 400);
    }
  } catch (error) {
    return errorResponse(mod, error);
  }
}

export async function POST(request: Request) {
  let mod: CompressionModule | null = null;
  try {
    const security = await resolveRagSecurityContext(request, { capability: 'manage-runtime' });
    const body = (await request.json()) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action : '';
    const runtimeCtx = await getLabRuntime();
    mod = runtimeCtx.mod;
    const { state } = runtimeCtx;
    const nowFn = () => Date.now() + state.virtualClockOffsetMs;

    switch (action) {
      case 'create-session': {
        const rawSessionId =
          typeof body.sessionId === 'string' && body.sessionId.trim()
            ? body.sessionId.trim()
            : `cmp-${randomUUID().slice(0, 12)}`;
        const sessionId = requireConversationId(mod, rawSessionId);

        const transportMode: 'simulator' | 'live' =
          body.transportMode === 'live' ? 'live' : 'simulator';
        const profileId =
          typeof body.profileId === 'string' && body.profileId.trim()
            ? body.profileId.trim()
            : transportMode === 'live'
            ? undefined
            : 'lab-compact-4k';

        const overrides: Parameters<typeof state.profiles.resolve>[0]['overrides'] = {};
        if (typeof body.contextWindowTokens === 'number' && Number.isSafeInteger(body.contextWindowTokens)) {
          overrides.contextWindowTokens = body.contextWindowTokens;
        }
        if (typeof body.failoverTargetId === 'string' && body.failoverTargetId.trim()) {
          overrides.failoverTargetId = body.failoverTargetId.trim();
        }

        const env = loadEnvConfig();
        const liveModelName =
          typeof body.modelName === 'string' && body.modelName.trim()
            ? body.modelName.trim()
            : env.MODEL_PROVIDER === 'ollama'
            ? env.OLLAMA_LLM_MODEL
            : env.MODEL_PROVIDER === 'custom'
            ? env.CUSTOM_LLM_MODEL || env.OPENAI_LLM_MODEL
            : env.OPENAI_LLM_MODEL;

        const orchestrator = new mod.ContextCompressionOrchestrator({
          store: state.store,
          transport: state.simulator,
          profiles: state.profiles,
          now: nowFn,
        });

        const scope = resolveLabScope(security, sessionId);
        const created = await orchestrator.createSession({
          scope,
          profileId,
          provider: transportMode === 'live' ? env.MODEL_PROVIDER : undefined,
          modelName: transportMode === 'live' ? liveModelName : undefined,
          systemPrompt:
            typeof body.systemPrompt === 'string' && body.systemPrompt.trim()
              ? body.systemPrompt.trim()
              : undefined,
          overrides,
        });

        state.sessionModes.set(sessionModeKey(scope), transportMode);
        const inspection = await orchestrator.getSessionInspection(scope);

        return NextResponse.json({
          success: true,
          ...created,
          inspection,
          transportMode,
        });
      }

      case 'send-turn': {
        const sessionId = requireConversationId(mod, body.sessionId);
        const question = typeof body.question === 'string' ? body.question.trim() : '';
        if (!question) {
          return NextResponse.json({ success: false, error: '缺少 question' }, { status: 400 });
        }

        const scope = resolveLabScope(security, sessionId);
        const existing = await state.store.getSession(scope);
        if (!existing) {
          return NextResponse.json(
            { success: false, code: 'SESSION_NOT_FOUND', error: '会话不存在' },
            { status: 404 }
          );
        }

        const mode: 'simulator' | 'live' =
          body.transportMode === 'live' || body.transportMode === 'simulator'
            ? body.transportMode
            : state.sessionModes.get(sessionModeKey(scope)) ?? 'simulator';
        const profile = state.profiles.resolve({
          profileId: existing.profileId,
          provider: existing.modelProvider,
          modelName: existing.modelName,
          overrides: existing.profileOverrides,
        });

        const transport = resolveTransportForCall({
          mod,
          state,
          mode,
          profile,
          simulateBillingFailover: body.simulateBillingFailover === true,
          simulateServerCompaction: body.simulateServerCompaction === true,
          simulateCompactionFailure: body.simulateCompactionFailure === true,
        });

        const orchestrator = new mod.ContextCompressionOrchestrator({
          store: state.store,
          transport,
          profiles: state.profiles,
          now: nowFn,
          maxCompactionRetries: body.simulateCompactionFailure === true ? 1 : 2,
          compactionBackoffMs: 10,
        });

        const result = await orchestrator.sendTurn({
          scope,
          question,
          retrievedSnippets: Array.isArray(body.retrievedSnippets)
            ? (body.retrievedSnippets as Array<{ source?: string; content: string }>)
            : undefined,
          signal: request.signal,
        });

        const inspection = await orchestrator.getSessionInspection(scope);
        return NextResponse.json({
          success: true,
          turn: result,
          inspection,
          transportMode: mode,
        });
      }

      case 'compact': {
        const sessionId = requireConversationId(mod, body.sessionId);
        const scope = resolveLabScope(security, sessionId);
        const existing = await state.store.getSession(scope);
        if (!existing) {
          return NextResponse.json(
            { success: false, code: 'SESSION_NOT_FOUND', error: '会话不存在' },
            { status: 404 }
          );
        }

        const strategy =
          body.strategy === 'in_prefix_append'
          || body.strategy === 'rolling_chunk'
          || body.strategy === 'server_compaction_bridge'
          || body.strategy === 'fallback_tail_slice'
            ? (body.strategy as CompactionStrategy)
            : 'in_prefix_append';

        const mode: 'simulator' | 'live' =
          body.transportMode === 'live' || body.transportMode === 'simulator'
            ? body.transportMode
            : state.sessionModes.get(sessionModeKey(scope)) ?? 'simulator';
        const profile = state.profiles.resolve({
          profileId: existing.profileId,
          provider: existing.modelProvider,
          modelName: existing.modelName,
          overrides: existing.profileOverrides,
        });
        const transport = resolveTransportForCall({
          mod,
          state,
          mode,
          profile,
          simulateCompactionFailure: body.simulateCompactionFailure === true,
        });

        const orchestrator = new mod.ContextCompressionOrchestrator({
          store: state.store,
          transport,
          profiles: state.profiles,
          now: nowFn,
          maxCompactionRetries: body.simulateCompactionFailure === true ? 1 : 2,
          compactionBackoffMs: 10,
        });

        const result = await orchestrator.compactNow({
          scope,
          strategy,
          triggerReason:
            strategy === 'rolling_chunk'
              ? 'failover_rolling'
              : strategy === 'server_compaction_bridge'
              ? 'provider_server_compaction'
              : 'manual',
          targetProfileId:
            typeof body.targetProfileId === 'string' ? body.targetProfileId : undefined,
          exportMemorySnapshot: body.exportMemorySnapshot === true,
          signal: request.signal,
        });

        const inspection = await orchestrator.getSessionInspection(scope);
        return NextResponse.json({
          success: true,
          compaction: result,
          inspection,
        });
      }

      case 'idle-sweep': {
        const advanceSec =
          typeof body.simulateAdvanceSeconds === 'number' && Number.isFinite(body.simulateAdvanceSeconds)
            ? Math.max(0, Math.min(86_400, body.simulateAdvanceSeconds))
            : 0;
        if (advanceSec > 0) {
          state.virtualClockOffsetMs += Math.round(advanceSec * 1000);
        }

        const orchestrator = new mod.ContextCompressionOrchestrator({
          store: state.store,
          transport: state.simulator,
          profiles: state.profiles,
          now: () => Date.now() + state.virtualClockOffsetMs,
        });

        const report = await orchestrator.runIdleSweep({
          policy: {
            idleQuietWindowMs:
              typeof body.idleQuietWindowMs === 'number' ? body.idleQuietWindowMs : 120_000,
            preExpiryLeadWindowMs:
              typeof body.preExpiryLeadWindowMs === 'number' ? body.preExpiryLeadWindowMs : 90_000,
            minMessages: typeof body.minMessages === 'number' ? body.minMessages : 2,
            minTokens: typeof body.minTokens === 'number' ? body.minTokens : 50,
            alwaysExportAgentMemory: body.alwaysExportAgentMemory !== false,
          },
          signal: request.signal,
        });

        return NextResponse.json({
          success: true,
          report,
          virtualClockOffsetSeconds: Math.round(state.virtualClockOffsetMs / 1000),
        });
      }

      case 'benchmark': {
        const profileId =
          typeof body.profileId === 'string' && body.profileId.trim()
            ? body.profileId.trim()
            : 'lab-compact-4k';
        const turns =
          typeof body.turns === 'number' && Number.isSafeInteger(body.turns) ? body.turns : 14;
        const profile = state.profiles.resolve({ profileId });
        const report = await mod.runFourStrategyKvCacheBenchmark({
          profile,
          turns,
          turnPayloadRepeat: 4,
        });
        return NextResponse.json({ success: true, report });
      }

      case 'seed-insights-demo': {
        // Run 4 real multi-day, multi-strategy sessions through the real orchestrator so the
        // dsh-context Insights Dashboard & Session Dissector populate with authentic telemetry.
        const baseNow = Date.now() + state.virtualClockOffsetMs;
        const DAY = 86_400_000;
        const createdIds: string[] = [];

        // 1. DeepSeek 1M (custom 2.8k window) — 7 turns across 9 days ago with RAG injection, auto-compaction & tool recall
        {
          let simClock = baseNow - 9 * DAY;
          const sid = `insight-deepseek-${randomUUID().slice(0, 6)}`;
          const sim = new mod.KvCachePrefixTrieSimulator({ now: () => simClock });
          const orch = new mod.ContextCompressionOrchestrator({
            store: state.store,
            transport: sim,
            profiles: state.profiles,
            now: () => simClock,
          });
          const scope = resolveLabScope(security, sid);
          await orch.createSession({
            scope,
            profileId: 'deepseek-chat-1m',
            overrides: { contextWindowTokens: 2_800, maxOutputTokens: 250, summaryReserveTokens: 350 },
          });
          state.sessionModes.set(sid, 'simulator');
          const prompts = [
            '架构约束：必须采用 PostgreSQL 持久化对话全量历史，代号 DSH-2026-CORE，关键文件 src/lib/context-compression/compactor.ts。',
            '分析前缀 KV 缓存从第 0 个 token 逐位严格匹配的机制，说明为什么动态改工具定义会导致缓存命中归零。',
            '详细设计 5-Zone 不可变前缀分区：Zone 0 工具冻结、Zone 1 静态 System、Zone 2 Epoch 摘要、Zone 3 只追加对话、Zone 4 检索证据。',
            '结合增量 Token 预算器说明为何复用厂商 prompt_tokens 锚点 + EMA 自校准可以精准预留摘要空间。',
            '请分析 1M 窗口到阈值后尾部追加一句话总结并在事务内切换新 Epoch 的完整状态流转。',
            '请帮我查一下最早历史原话里 DSH-2026-CORE 的具体约束是什么？',
          ];
          for (let i = 0; i < prompts.length; i += 1) {
            simClock += 12_000;
            await orch.sendTurn({
              scope,
              question: prompts[i] + ' 补充技术背景细节。'.repeat(12),
              retrievedSnippets:
                i === 1 || i === 2
                  ? [
                      {
                        source: 'docs/kv-cache-architecture.md',
                        content:
                          'DeepSeek 缓存命中价格约 0.02 元 / 1M token；前缀缓存从第 0 位严格匹配，工具定义改变会使命中归零。'.repeat(
                            3
                          ),
                      },
                    ]
                  : undefined,
            });
          }
          createdIds.push(sid);
        }

        // 2. 402 Billing Failover -> Rolling Chunk (5 days ago)
        {
          let simClock = baseNow - 5 * DAY;
          const sid = `insight-failover-${randomUUID().slice(0, 6)}`;
          const sim = new mod.KvCachePrefixTrieSimulator({
            now: () => simClock,
            script: {
              failOnCall: new Map([
                [
                  4,
                  new mod.ContextCompressionError(
                    'PROVIDER_BILLING_OR_QUOTA',
                    '402 Insufficient Balance',
                    { status: 402 }
                  ),
                ],
              ]),
            },
          });
          const orch = new mod.ContextCompressionOrchestrator({
            store: state.store,
            transport: sim,
            profiles: state.profiles,
            now: () => simClock,
          });
          const scope = resolveLabScope(security, sid);
          await orch.createSession({ scope, profileId: 'lab-compact-4k' });
          state.sessionModes.set(sid, 'simulator');
          for (let i = 1; i <= 4; i += 1) {
            simClock += 15_000;
            await orch.sendTurn({
              scope,
              question: `Failover 演练轮次 ${i}：探讨 1M 模型欠费切换到 256k 兜底模型时的 [a,b,c,d]->[ab,c,d] 滚动压缩策略。${'详细论证。'.repeat(10)}`,
            });
          }
          createdIds.push(sid);
        }

        // 3. OpenAI Responses API Server Compaction Bridge (2 days ago)
        {
          let simClock = baseNow - 2 * DAY;
          const sid = `insight-responses-${randomUUID().slice(0, 6)}`;
          const sim = new mod.KvCachePrefixTrieSimulator({
            now: () => simClock,
            script: { serverCompactionOnCall: new Set([3]) },
          });
          const orch = new mod.ContextCompressionOrchestrator({
            store: state.store,
            transport: sim,
            profiles: state.profiles,
            now: () => simClock,
          });
          const scope = resolveLabScope(security, sid);
          await orch.createSession({ scope, profileId: 'openai-responses-codex' });
          state.sessionModes.set(sid, 'simulator');
          for (let i = 1; i <= 3; i += 1) {
            simClock += 10_000;
            await orch.sendTurn({
              scope,
              question: `Responses API 第 ${i} 轮：验证服务端黑盒加密压缩后的明文自持摘要桥接与跨厂商迁移能力。${'协议细节。'.repeat(8)}`,
            });
          }
          createdIds.push(sid);
        }

        // 4. Today's active session + Idle TTL pre-expiry compaction -> Agent Memory
        {
          let simClock = baseNow - 300_000;
          const sid = `insight-today-${randomUUID().slice(0, 6)}`;
          const sim = new mod.KvCachePrefixTrieSimulator({ now: () => simClock });
          const orch = new mod.ContextCompressionOrchestrator({
            store: state.store,
            transport: sim,
            profiles: state.profiles,
            now: () => simClock,
          });
          const scope = resolveLabScope(security, sid);
          await orch.createSession({
            scope,
            profileId: 'openai-compat-256k',
            overrides: { contextWindowTokens: 3_000, maxOutputTokens: 300, summaryReserveTokens: 400 },
          });
          state.sessionModes.set(sid, 'simulator');
          await orch.sendTurn({
            scope,
            question: '今天的知识库问答：总结 RAG 证据引用边界与对话历史非引用标记（non-citable）的隔离方案，编号 RAG-MEM-101。' + '说明细节。'.repeat(12),
            retrievedSnippets: [
              {
                source: 'strict-evidence-policy.ts',
                content: '严格证据模式要求所有 [N] 编号必须对应本轮 servedEvidence，对话摘要必须显式标注 authority=non-citable。',
              },
            ],
          });
          simClock += 15_000;
          await orch.sendTurn({
            scope,
            question: '请进一步确认空闲缓存 TTL 到期前 60 秒触发后台热压缩并沉淀为 Agent Memory 快照的经济收益模型。' + '细节分析。'.repeat(12),
          });
          simClock += 245_000;
          await orch.runIdleSweep({
            policy: {
              idleQuietWindowMs: 120_000,
              preExpiryLeadWindowMs: 90_000,
              minMessages: 2,
              minTokens: 50,
              alwaysExportAgentMemory: true,
            },
          });
          simClock += 10_000;
          await orch.sendTurn({
            scope,
            question: '帮我查一下最早历史里的 RAG-MEM-101 原话是什么？',
          });
          createdIds.push(sid);
        }

        const scopeFilter = resolveLabScopeFilter(security, true);
        const [sessions, requests, events, epochs] = await Promise.all([
          state.store.listSessions(scopeFilter),
          state.store.listAllRequestTelemetry(scopeFilter),
          state.store.listAllContextEvents(scopeFilter),
          state.store.listAllEpochs(scopeFilter),
        ]);
        const insights = mod.buildCrossSessionInsights({
          sessions,
          requests,
          events,
          epochs,
          range: '30d',
          now: baseNow,
        });
        return noStoreJson({
          success: true,
          createdSessionIds: createdIds,
          insights,
          sessions: sessions.map(s => ({
            ...s,
            transportMode: state.sessionModes.get(sessionModeKey(s.scope)) ?? 'simulator',
          })),
        });
      }

      case 'delete-session': {
        const sessionId = requireConversationId(mod, body.sessionId);
        const scope = resolveLabScope(security, sessionId);
        const deleted = await state.store.deleteSession(scope);
        state.sessionModes.delete(sessionModeKey(scope));
        return noStoreJson({ success: deleted });
      }

      default:
        return noStoreJson({ success: false, error: '未知操作' }, 400);
    }
  } catch (error) {
    return errorResponse(mod, error);
  }
}

export async function DELETE(request: Request) {
  let mod: CompressionModule | null = null;
  try {
    const security = await resolveRagSecurityContext(request, { capability: 'manage-runtime' });
    const runtimeCtx = await getLabRuntime();
    mod = runtimeCtx.mod;
    const { state } = runtimeCtx;
    const { searchParams } = new URL(request.url);
    const sessionId = requireConversationId(mod, searchParams.get('sessionId'));
    const scope = resolveLabScope(security, sessionId);
    const deleted = await state.store.deleteSession(scope);
    state.sessionModes.delete(sessionModeKey(scope));
    return noStoreJson({ success: deleted });
  } catch (error) {
    return errorResponse(mod, error);
  }
}
