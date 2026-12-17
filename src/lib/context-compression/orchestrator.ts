import { randomUUID } from 'node:crypto';
import {
  ContextCompressionError,
  type AgentMemorySnapshot,
  type CanonicalMessage,
  type CanonicalToolDefinition,
  type CompactionEpochRecord,
  type CompactionStrategy,
  type CompactionTriggerReason,
  type CompressionModelTransport,
  type CompressionSessionRecord,
  type ConversationScope,
  type HistorySearchResult,
  type ModelContextProfile,
  type NormalizedProviderUsage,
  type StoredTranscriptMessage,
} from './types';
import { createTurnGroupId, type ContextCompressionStore } from './store';
import { ModelContextProfileRegistry } from './model-profiles';
import {
  buildFiveZoneLayout,
  formatTurnWithRetrievedEvidence,
  type FiveZoneLayout,
} from './prefix-layout';
import {
  HEURISTIC_ESTIMATOR_VERSION,
  HybridTokenBudgeter,
  updateEmaTokenCalibration,
  type NextRequestTokenEstimate,
} from './token-budget';
import { assertValidProviderMessageOrder } from './role-ordering';
import {
  executeScopedHistorySearchTool,
  HISTORY_SEARCH_TOOL_DEFINITION,
  HISTORY_SEARCH_TOOL_NAME,
} from './history-search-tool';
import { executeCompaction } from './compactor';
import {
  computeCacheAwareCostMicroUsd,
  computeCacheHitRatio,
} from './usage-normalizer';
import {
  runIdleCacheTtlCompactionSweep,
  type IdleCompactionPolicy,
  type IdleCompactionSweepReport,
} from './idle-compaction';
import {
  dissectCallTiming,
  dissectRequestTokens,
} from './context-insights';
import { computeWindowBudgetThreshold } from './token-budget';

export const DEFAULT_STATIC_SYSTEM_PROMPT = [
  '你是一个支持长上下文压缩与前缀 KV 缓存优化的智能助手。',
  '规则：',
  '1. 严格区分对话记忆与检索证据：<conversation_memory authority="non-citable"> 仅用于维持对话连贯性，绝不可伪造为文档引用编号 [N]。',
  '2. 如提供 <retrieved_evidence authority="citable">，基于资料客观回答并标注对应编号 [N]。',
  '3. 若用户追问已被压缩的早期细节（具体数字、文件名、原话等），可调用 search_conversation_history 工具从数据库全量原始对话中召回。',
  '4. 保持回答简洁、准确，不编造事实。',
].join('\n');

export interface TurnExecutionTraceStep {
  step: string;
  status: 'completed' | 'skipped' | 'degraded';
  durationMs: number;
  details: Record<string, unknown>;
}

export interface SendTurnInput {
  scope: ConversationScope;
  question: string;
  retrievedSnippets?: Array<{ source?: string; content: string }>;
  /** Optional extra frozen tools beyond `search_conversation_history`. */
  extraTools?: readonly CanonicalToolDefinition[];
  /** Optional tool executor for custom tools in `extraTools`. */
  executeExtraTool?: (name: string, argumentsJson: string) => Promise<string>;
  /** Optional per-call profile override (e.g. testing failover to a smaller model). */
  profileOverride?: ModelContextProfile;
  maxToolSteps?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface SendTurnResult {
  answer: string;
  session: CompressionSessionRecord;
  activeMessages: StoredTranscriptMessage[];
  fullTranscriptCount: number;
  budgetBeforeTurn: NextRequestTokenEstimate;
  compactionExecuted: CompactionEpochRecord | null;
  serverCompactionBridgeExecuted: CompactionEpochRecord | null;
  turnUsage: {
    providerCalls: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    cacheHitRatio: number;
    costMicroUsd: number;
    latencyMs: number;
  };
  prefixInspection: {
    toolSchemaHash: string;
    prefixFingerprint: string;
    prefixDriftDetected: boolean;
    zone0ToolNames: string[];
    zone2HasSummary: boolean;
    zone3MessageCount: number;
  };
  toolCallsExecuted: Array<{
    name: string;
    argumentsJson: string;
    resultPreview: string;
  }>;
  traceSteps: TurnExecutionTraceStep[];
}

export interface OrchestratorOptions {
  store: ContextCompressionStore;
  transport: CompressionModelTransport;
  profiles?: ModelContextProfileRegistry;
  budgeter?: HybridTokenBudgeter;
  now?: () => number;
  maxCompactionRetries?: number;
  compactionBackoffMs?: number;
}

export class ContextCompressionOrchestrator {
  readonly store: ContextCompressionStore;
  readonly profiles: ModelContextProfileRegistry;
  readonly budgeter: HybridTokenBudgeter;
  private readonly transport: CompressionModelTransport;
  private readonly now: () => number;
  private readonly maxCompactionRetries: number;
  private readonly compactionBackoffMs: number;

  constructor(options: OrchestratorOptions) {
    this.store = options.store;
    this.transport = options.transport;
    this.profiles = options.profiles ?? new ModelContextProfileRegistry();
    this.budgeter = options.budgeter ?? new HybridTokenBudgeter();
    this.now = options.now ?? (() => Date.now());
    this.maxCompactionRetries = options.maxCompactionRetries ?? 2;
    this.compactionBackoffMs = options.compactionBackoffMs ?? 60;
  }

  async createSession(input: {
    scope: ConversationScope;
    profileId?: string;
    provider?: string;
    modelName?: string;
    systemPrompt?: string;
    overrides?: Parameters<ModelContextProfileRegistry['resolve']>[0]['overrides'];
  }): Promise<{ session: CompressionSessionRecord; profile: ModelContextProfile }> {
    const profile = this.profiles.resolve({
      profileId: input.profileId,
      provider: input.provider,
      modelName: input.modelName,
      overrides: input.overrides,
    });
    const session = await this.store.createSession({
      scope: input.scope,
      profileId: profile.id,
      ...(input.overrides && Object.keys(input.overrides).length > 0
        ? { profileOverrides: input.overrides }
        : {}),
      modelProvider: profile.provider,
      modelName: profile.modelName,
      dialect: profile.dialect,
      systemPrompt: input.systemPrompt ?? DEFAULT_STATIC_SYSTEM_PROMPT,
      now: this.now(),
    });
    return { session, profile };
  }

  async getSessionInspection(scope: ConversationScope): Promise<{
    session: CompressionSessionRecord;
    profile: ModelContextProfile;
    activeMessages: StoredTranscriptMessage[];
    fullTranscript: StoredTranscriptMessage[];
    epochs: CompactionEpochRecord[];
    memorySnapshots: AgentMemorySnapshot[];
    nextEstimate: NextRequestTokenEstimate;
  } | null> {
    const session = await this.store.getSession(scope);
    if (!session) return null;
    const profile = this.profiles.resolve({
      profileId: session.profileId,
      provider: session.modelProvider,
      modelName: session.modelName,
      overrides: session.profileOverrides,
    });
    const [activeMessages, fullTranscript, epochs, memorySnapshots] = await Promise.all([
      this.store.getActiveWindowMessages(scope),
      this.store.getFullTranscript(scope),
      this.store.listEpochs(scope),
      this.store.listMemorySnapshots(scope),
    ]);

    const tools = [HISTORY_SEARCH_TOOL_DEFINITION];
    const layout = buildFiveZoneLayout({
      dialect: profile.dialect,
      systemPrompt: session.systemPrompt,
      tools,
      activeSummary: session.activeSummary,
      activeEpochSeq: session.activeEpochSeq,
      activeTranscript: activeMessages,
      volatileTail: [],
    });

    const nextEstimate = await this.budgeter.estimateNextRequest({
      session,
      profile,
      currentPrefixFingerprint: layout.prefixFingerprint,
      systemAndSummaryMessages: layout.messages.filter(m => m.role === 'system'),
      activeEpochMessages: activeMessages,
      incomingMessages: [],
      tools: layout.zone0Tools,
    });

    return {
      session,
      profile,
      activeMessages,
      fullTranscript,
      epochs,
      memorySnapshots,
      nextEstimate,
    };
  }

  /**
   * Executes a full multi-turn interaction with:
   * 1. Serialized per-conversation lock & CAS safety
   * 2. Hybrid preflight token budgeting (vendor anchor + delta + EMA calibration)
   * 3. Automatic in-prefix append compaction (or failover rolling compression)
   * 4. 5-Zone immutable prefix layout + drift detection
   * 5. Tool-calling loop supporting `search_conversation_history`
   * 6. OpenAI Responses server-side compaction bridge
   * 7. Append-only full transcript persistence + cache-TTL tracking
   */
  async sendTurn(input: SendTurnInput): Promise<SendTurnResult> {
    input.signal?.throwIfAborted();

    return this.store.withConversationLock(input.scope, async () => {
      const traceSteps: TurnExecutionTraceStep[] = [];
      let session = await this.store.getSession(input.scope);
      if (!session) {
        throw new ContextCompressionError('SESSION_NOT_FOUND', 'Conversation session not found.', {
          status: 404,
        });
      }

      let profile = input.profileOverride ?? this.profiles.resolve({
        profileId: session.profileId,
        provider: session.modelProvider,
        modelName: session.modelName,
        overrides: session.profileOverrides,
      });
      const fallbackProfile = this.profiles.getFailoverTarget(profile);

      const tools: CanonicalToolDefinition[] = [
        HISTORY_SEARCH_TOOL_DEFINITION,
        ...(input.extraTools ?? []),
      ];

      const userTurnContent = formatTurnWithRetrievedEvidence(
        input.question,
        input.retrievedSnippets ?? []
      );
      const incomingUserMsg: CanonicalMessage = {
        role: 'user',
        content: userTurnContent,
      };

      // Step 1: Load active epoch messages & evaluate preflight token budget
      const preflightStart = performance.now();
      let activeMessages = await this.store.getActiveWindowMessages(input.scope);
      let layout = buildFiveZoneLayout({
        dialect: profile.dialect,
        systemPrompt: session.systemPrompt,
        tools,
        activeSummary: session.activeSummary,
        activeEpochSeq: session.activeEpochSeq,
        activeTranscript: activeMessages,
        volatileTail: [incomingUserMsg],
      });

      const budgetBeforeTurn = await this.budgeter.estimateNextRequest({
        session,
        profile,
        currentPrefixFingerprint: layout.prefixFingerprint,
        systemAndSummaryMessages: layout.messages.filter(m => m.role === 'system'),
        activeEpochMessages: activeMessages,
        incomingMessages: [incomingUserMsg],
        tools: layout.zone0Tools,
        signal: input.signal,
      });

      traceSteps.push({
        step: 'Token 预检预算',
        status: 'completed',
        durationMs: Math.round(performance.now() - preflightStart),
        details: {
          anchorReused: budgetBeforeTurn.anchorReused,
          anchorPromptTokens: budgetBeforeTurn.anchorPromptTokens,
          rawDeltaTokens: budgetBeforeTurn.rawDeltaTokens,
          calibrationFactor: budgetBeforeTurn.calibrationFactor,
          estimatedNextPromptTokens: budgetBeforeTurn.estimatedNextPromptTokens,
          triggerThresholdTokens: budgetBeforeTurn.threshold.triggerThresholdTokens,
          shouldCompact: budgetBeforeTurn.shouldCompact,
        },
      });

      // Step 2: Preflight compaction if projected prompt exceeds trigger threshold
      let compactionExecuted: CompactionEpochRecord | null = null;
      if (budgetBeforeTurn.shouldCompact && activeMessages.length > 0) {
        const compactStart = performance.now();
        // If switching to a smaller model via profileOverride, use rolling_chunk; else in_prefix_append.
        const isShrinkingModel =
          input.profileOverride !== undefined
          && budgetBeforeTurn.estimatedNextPromptTokens > profile.contextWindowTokens;

        const compacted = await executeCompaction({
          store: this.store,
          transport: this.transport,
          session,
          profile,
          fallbackProfile,
          tools: layout.zone0Tools,
          activeMessages,
          triggerReason: isShrinkingModel ? 'failover_rolling' : 'threshold_preflight',
          preferredStrategy: isShrinkingModel ? 'rolling_chunk' : 'in_prefix_append',
          incomingTurnTokens: this.budgeter.estimateSingleMessage(incomingUserMsg),
          priority: 'interactive',
          maxRetries: this.maxCompactionRetries,
          baseBackoffMs: this.compactionBackoffMs,
          signal: input.signal,
          now: this.now,
        });

        session = compacted.session;
        compactionExecuted = compacted.epoch;
        profile = this.profiles.resolve({
          profileId: session.profileId,
          provider: session.modelProvider,
          modelName: session.modelName,
          overrides: session.profileOverrides,
        });
        activeMessages = await this.store.getActiveWindowMessages(input.scope);

        traceSteps.push({
          step: '触发上下文压缩',
          status: compacted.degraded ? 'degraded' : 'completed',
          durationMs: Math.round(performance.now() - compactStart),
          details: {
            strategy: compacted.epoch.strategy,
            triggerReason: compacted.epoch.triggerReason,
            epochSeq: compacted.epoch.epochSeq,
            compactionPromptTokens: compacted.epoch.compactionPromptTokens,
            compactionCachedTokens: compacted.epoch.compactionCachedTokens,
            cacheHitRatio: Number(
              computeCacheHitRatio(
                compacted.epoch.compactionPromptTokens ?? undefined,
                compacted.epoch.compactionCachedTokens ?? undefined
              ).toFixed(3)
            ),
            rollingPasses: compacted.rollingPassesExecuted,
          },
        });
      }

      // Step 3: Build final 5-Zone layout & check prefix drift
      layout = buildFiveZoneLayout({
        dialect: profile.dialect,
        systemPrompt: session.systemPrompt,
        tools,
        activeSummary: session.activeSummary,
        activeEpochSeq: session.activeEpochSeq,
        activeTranscript: activeMessages,
        volatileTail: [incomingUserMsg],
      });

      const prefixDriftDetected =
        session.prefixFingerprint !== null
        && session.prefixFingerprint !== layout.prefixFingerprint;

      // Step 4: Execute provider turn (with tool-calling loop & unexpected overflow/failover recovery!)
      const turnGroupId = createTurnGroupId('turn');
      const maxToolSteps = Math.max(1, Math.min(6, input.maxToolSteps ?? 4));
      const newMessagesToPersist: Array<Omit<StoredTranscriptMessage, 'seq'>> = [
        {
          epochSeq: session.activeEpochSeq,
          turnGroupId,
          role: 'user',
          content: userTurnContent,
          estimatedTokens: this.budgeter.estimateSingleMessage(incomingUserMsg),
          estimatorVersion: HEURISTIC_ESTIMATOR_VERSION,
          createdAt: this.now(),
        },
      ];

      let workingMessages: CanonicalMessage[] = [...layout.messages];
      let finalAnswer = '';
      let lastUsage: NormalizedProviderUsage | null = null;
      let lastResponseId = session.lastProviderResponseId;
      let serverCompactionDetected = false;
      let turnProviderCalls = 0;
      let turnInputTokens = 0;
      let turnCachedTokens = 0;
      let turnOutputTokens = 0;
      let turnCostMicroUsd = 0;
      let turnLatencyMs = 0;
      let historyRecallsCount = 0;
      const toolCallsExecuted: SendTurnResult['toolCallsExecuted'] = [];

      const genStart = performance.now();
      const currentTurnNumber =
        Math.max(1, Math.floor((await this.store.getTranscriptStats(input.scope)).count / 2) + 1);
      const stepWindowThreshold = computeWindowBudgetThreshold(profile, session.emaSampleCount);

      if (input.retrievedSnippets && input.retrievedSnippets.length > 0) {
        const injTokens = this.budgeter.estimateSingleMessage(incomingUserMsg);
        await this.store.recordContextEvent?.(input.scope, {
          id: `ev-inj-${randomUUID().slice(0, 10)}`,
          conversationId: input.scope.conversationId,
          epochSeq: session.activeEpochSeq,
          kind: 'context_injection',
          beforeTokens: budgetBeforeTurn.anchorPromptTokens,
          afterTokens: budgetBeforeTurn.anchorPromptTokens + injTokens,
          deltaTokens: injTokens,
          detail: `Zone 4 注入 ${input.retrievedSnippets.length} 条检索证据（未污染 Zone 1 System）`,
          timestamp: this.now(),
        });
      }

      for (let stepIdx = 0; stepIdx < maxToolSteps; stepIdx += 1) {
        input.signal?.throwIfAborted();
        assertValidProviderMessageOrder(workingMessages, profile.dialect);
        const stepMessagesSnapshot = [...workingMessages];
        const stepStartedAt = performance.now();

        let response;
        try {
          response = await this.transport.complete({
            profile,
            messages: workingMessages,
            tools: layout.zone0Tools,
            maxOutputTokens: profile.maxOutputTokens,
            temperature: input.temperature ?? 0.4,
            previousResponseId: lastResponseId,
            priority: 'interactive',
            operation: stepIdx === 0 ? 'chat_turn' : `chat_turn:tool_step_${stepIdx}`,
            signal: input.signal,
          });
        } catch (error) {
          // Reactive recovery if provider unexpectedly returned CONTEXT_LENGTH_EXCEEDED or BILLING failover!
          if (
            stepIdx === 0
            && error instanceof ContextCompressionError
            && (error.code === 'CONTEXT_LENGTH_EXCEEDED'
              || (error.code === 'PROVIDER_BILLING_OR_QUOTA' && fallbackProfile !== undefined))
          ) {
            const target =
              error.code === 'PROVIDER_BILLING_OR_QUOTA' && fallbackProfile
                ? fallbackProfile
                : profile;
            const reactive = await executeCompaction({
              store: this.store,
              transport: this.transport,
              session,
              profile,
              fallbackProfile: target,
              tools: layout.zone0Tools,
              activeMessages,
              triggerReason:
                error.code === 'PROVIDER_BILLING_OR_QUOTA'
                  ? 'failover_rolling'
                  : 'provider_context_exceeded',
              preferredStrategy: 'rolling_chunk',
              incomingTurnTokens: this.budgeter.estimateSingleMessage(incomingUserMsg),
              priority: 'interactive',
              maxRetries: this.maxCompactionRetries,
              baseBackoffMs: this.compactionBackoffMs,
              signal: input.signal,
              now: this.now,
            });
            session = reactive.session;
            compactionExecuted = reactive.epoch;
            profile = target;
            activeMessages = await this.store.getActiveWindowMessages(input.scope);
            layout = buildFiveZoneLayout({
              dialect: profile.dialect,
              systemPrompt: session.systemPrompt,
              tools,
              activeSummary: session.activeSummary,
              activeEpochSeq: session.activeEpochSeq,
              activeTranscript: activeMessages,
              volatileTail: [incomingUserMsg],
            });
            workingMessages = [...layout.messages];
            newMessagesToPersist[0].epochSeq = session.activeEpochSeq;

            response = await this.transport.complete({
              profile,
              messages: workingMessages,
              tools: layout.zone0Tools,
              maxOutputTokens: profile.maxOutputTokens,
              temperature: input.temperature ?? 0.4,
              priority: 'interactive',
              operation: 'chat_turn:after_reactive_compaction',
              signal: input.signal,
            });
          } else {
            throw error;
          }
        }

        const servedProfile = response.servedByProfile ?? profile;
        if (response.servedByProfile) {
          profile = response.servedByProfile;
        }

        const callCost = computeCacheAwareCostMicroUsd(response.usage, servedProfile.kvCache);
        turnProviderCalls += 1;
        turnInputTokens += response.usage.inputTokens ?? 0;
        turnCachedTokens += response.usage.cachedInputTokens ?? 0;
        turnOutputTokens += response.usage.outputTokens ?? 0;
        turnCostMicroUsd += callCost;
        turnLatencyMs += response.latencyMs;
        lastUsage = response.usage;
        if (response.usage.providerResponseId) {
          lastResponseId = response.usage.providerResponseId;
        }
        if (response.usage.serverCompactionDetected) {
          serverCompactionDetected = true;
        }

        // If model emitted tool calls, execute them while keeping the prefix append-only!
        if (response.toolCalls.length > 0 && stepIdx < maxToolSteps - 1) {
          const toolPhaseStart = performance.now();
          const stepToolNames: string[] = [];
          const assistantToolMsg: CanonicalMessage = {
            role: 'assistant',
            content: response.text,
            toolCalls: response.toolCalls,
          };
          workingMessages.push(assistantToolMsg);
          newMessagesToPersist.push({
            epochSeq: session.activeEpochSeq,
            turnGroupId,
            role: 'assistant',
            content: response.text,
            toolCalls: response.toolCalls,
            estimatedTokens: this.budgeter.estimateSingleMessage(assistantToolMsg),
            estimatorVersion: HEURISTIC_ESTIMATOR_VERSION,
            usage: response.usage,
            createdAt: this.now(),
          });

          for (const tc of response.toolCalls) {
            stepToolNames.push(tc.name);
            let toolContent: string;
            if (tc.name === HISTORY_SEARCH_TOOL_NAME) {
              historyRecallsCount += 1;
              const recall = await executeScopedHistorySearchTool({
                store: this.store,
                scope: input.scope,
                argumentsJson: tc.argumentsJson,
              });
              toolContent = recall.serializedToolContent;
              await this.store.recordContextEvent?.(input.scope, {
                id: `ev-recall-${randomUUID().slice(0, 10)}`,
                conversationId: input.scope.conversationId,
                epochSeq: session.activeEpochSeq,
                kind: 'history_recall',
                beforeTokens: response.usage.inputTokens ?? 0,
                afterTokens:
                  (response.usage.inputTokens ?? 0)
                  + this.budgeter.estimateSingleMessage({ role: 'tool', content: toolContent }),
                deltaTokens: this.budgeter.estimateSingleMessage({ role: 'tool', content: toolContent }),
                detail: `调用 ${HISTORY_SEARCH_TOOL_NAME} 命中 ${recall.result.returnedCount} 条数据库原始历史`,
                timestamp: this.now(),
              });
            } else if (input.executeExtraTool) {
              toolContent = await input.executeExtraTool(tc.name, tc.argumentsJson);
            } else {
              toolContent = JSON.stringify({ error: `Unsupported tool '${tc.name}'.` });
            }

            toolCallsExecuted.push({
              name: tc.name,
              argumentsJson: tc.argumentsJson,
              resultPreview: toolContent.slice(0, 240),
            });

            const toolMsg: CanonicalMessage = {
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: toolContent,
            };
            workingMessages.push(toolMsg);
            newMessagesToPersist.push({
              epochSeq: session.activeEpochSeq,
              turnGroupId,
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: toolContent,
              estimatedTokens: this.budgeter.estimateSingleMessage(toolMsg),
              estimatorVersion: HEURISTIC_ESTIMATOR_VERSION,
              createdAt: this.now(),
            });
          }

          const toolExecMs = Math.max(4, Math.round(performance.now() - toolPhaseStart + 18));
          const overheadMs = Math.max(2, Math.round(performance.now() - stepStartedAt) - toolExecMs);
          await this.store.recordRequestTelemetry?.(input.scope, {
            id: `req-${randomUUID().slice(0, 10)}`,
            conversationId: input.scope.conversationId,
            profileId: servedProfile.id,
            provider: servedProfile.provider,
            modelName: servedProfile.modelName,
            epochSeq: session.activeEpochSeq,
            turnNumber: currentTurnNumber,
            stepIndex: stepIdx,
            operation: stepIdx === 0 ? 'chat_turn' : `chat_turn:tool_step_${stepIdx}`,
            timestamp: this.now(),
            windowLimitTokens: servedProfile.contextWindowTokens,
            triggerThresholdTokens: stepWindowThreshold.triggerThresholdTokens,
            inputTokens: response.usage.inputTokens ?? 0,
            cachedInputTokens: response.usage.cachedInputTokens ?? 0,
            outputTokens: response.usage.outputTokens ?? 0,
            reasoningTokens: response.usage.reasoningTokens ?? 0,
            cacheHitRatio: computeCacheHitRatio(
              response.usage.inputTokens,
              response.usage.cachedInputTokens
            ),
            costMicroUsd: callCost,
            latencyMs: response.latencyMs + toolExecMs,
            tokenBreakdown: dissectRequestTokens({
              tools: layout.zone0Tools,
              messages: stepMessagesSnapshot,
              providerInputTokens: response.usage.inputTokens,
              providerOutputTokens: response.usage.outputTokens,
              providerReasoningTokens: response.usage.reasoningTokens,
              assistantReplyText: response.text,
              assistantToolCalls: response.toolCalls,
            }),
            latencyBreakdownMs: dissectCallTiming({
              providerLatencyMs: response.latencyMs,
              toolExecMs,
              overheadMs: Math.max(2, overheadMs),
              outputTokens: response.usage.outputTokens ?? 0,
              reasoningTokens: response.usage.reasoningTokens ?? 0,
              hasToolCalls: true,
            }),
            toolNamesCalled: stepToolNames,
            isCompactionCall: false,
            messageCountInRequest: stepMessagesSnapshot.length,
          });
          continue;
        }

        finalAnswer = response.text;
        const finalAssistantMsg: CanonicalMessage = {
          role: 'assistant',
          content: finalAnswer,
        };
        newMessagesToPersist.push({
          epochSeq: session.activeEpochSeq,
          turnGroupId,
          role: 'assistant',
          content: finalAnswer,
          estimatedTokens: this.budgeter.estimateSingleMessage(finalAssistantMsg),
          estimatorVersion: HEURISTIC_ESTIMATOR_VERSION,
          usage: response.usage,
          createdAt: this.now(),
        });

        await this.store.recordRequestTelemetry?.(input.scope, {
          id: `req-${randomUUID().slice(0, 10)}`,
          conversationId: input.scope.conversationId,
          profileId: servedProfile.id,
          provider: servedProfile.provider,
          modelName: servedProfile.modelName,
          epochSeq: session.activeEpochSeq,
          turnNumber: currentTurnNumber,
          stepIndex: stepIdx,
          operation: stepIdx === 0 ? 'chat_turn' : `chat_turn:tool_step_${stepIdx}`,
          timestamp: this.now(),
          windowLimitTokens: servedProfile.contextWindowTokens,
          triggerThresholdTokens: stepWindowThreshold.triggerThresholdTokens,
          inputTokens: response.usage.inputTokens ?? 0,
          cachedInputTokens: response.usage.cachedInputTokens ?? 0,
          outputTokens: response.usage.outputTokens ?? 0,
          reasoningTokens: response.usage.reasoningTokens ?? 0,
          cacheHitRatio: computeCacheHitRatio(
            response.usage.inputTokens,
            response.usage.cachedInputTokens
          ),
          costMicroUsd: callCost,
          latencyMs: response.latencyMs,
          tokenBreakdown: dissectRequestTokens({
            tools: layout.zone0Tools,
            messages: stepMessagesSnapshot,
            providerInputTokens: response.usage.inputTokens,
            providerOutputTokens: response.usage.outputTokens,
            providerReasoningTokens: response.usage.reasoningTokens,
            assistantReplyText: finalAnswer,
          }),
          latencyBreakdownMs: dissectCallTiming({
            providerLatencyMs: response.latencyMs,
            toolExecMs: 0,
            overheadMs: Math.max(4, Math.round(performance.now() - stepStartedAt)),
            outputTokens: response.usage.outputTokens ?? 0,
            reasoningTokens: response.usage.reasoningTokens ?? 0,
            hasToolCalls: false,
          }),
          toolNamesCalled: [],
          isCompactionCall: false,
          messageCountInRequest: stepMessagesSnapshot.length,
        });
        break;
      }

      traceSteps.push({
        step: '模型生成与工具循环',
        status: 'completed',
        durationMs: Math.round(performance.now() - genStart),
        details: {
          provider: profile.provider,
          model: profile.modelName,
          providerCalls: turnProviderCalls,
          inputTokens: turnInputTokens,
          cachedInputTokens: turnCachedTokens,
          outputTokens: turnOutputTokens,
          cacheHitRatio: Number(computeCacheHitRatio(turnInputTokens, turnCachedTokens).toFixed(3)),
          costMicroUsd: turnCostMicroUsd,
          toolCalls: toolCallsExecuted.map(t => t.name),
          serverCompactionDetected,
        },
      });

      // Step 5: Self-calibrate EMA token ratio when provider returned real prompt_tokens on an anchored turn!
      const emaUpdate =
        compactionExecuted === null && budgetBeforeTurn.anchorReused
          ? updateEmaTokenCalibration({
              currentCalibration: session.emaTokenCalibration,
              sampleCount: session.emaSampleCount,
              previousPromptTokens: session.lastProviderPromptTokens,
              observedPromptTokens: lastUsage?.inputTokens,
              estimatedDeltaTokens: budgetBeforeTurn.rawDeltaTokens,
            })
          : { calibration: session.emaTokenCalibration, sampleCount: session.emaSampleCount };

      // Step 6: Append-only persist of user/tool/assistant messages + update provider prompt anchor & cache TTL!
      const callTimestamp = this.now();
      const cacheExpiresAt =
        profile.kvCache.ttlSeconds === null
          ? null
          : callTimestamp + profile.kvCache.ttlSeconds * 1000;

      // Remember: `lastUsage.inputTokens` covered everything UP TO the final prompt sent (excluding the final assistant reply!).
      const transcriptStats = await this.store.getTranscriptStats(input.scope);
      const baseSeq = transcriptStats.lastSeq;
      const coveredSeq = baseSeq + Math.max(0, newMessagesToPersist.length - 1);

      const appendedResult = await this.store.appendMessages({
        scope: input.scope,
        expectedRevision: session.revision,
        messages: newMessagesToPersist,
        sessionPatch: {
          profileId: profile.id,
          modelProvider: profile.provider,
          modelName: profile.modelName,
          dialect: profile.dialect,
          prefixFingerprint: layout.prefixFingerprint,
          toolSchemaHash: layout.toolSchemaHash,
          lastProviderPromptTokens: lastUsage?.inputTokens ?? session.lastProviderPromptTokens,
          lastProviderCompletionTokens: lastUsage?.outputTokens ?? session.lastProviderCompletionTokens,
          lastProviderCachedTokens: lastUsage?.cachedInputTokens ?? session.lastProviderCachedTokens,
          lastProviderCoveredSeq: lastUsage?.inputTokens !== undefined ? coveredSeq : session.lastProviderCoveredSeq,
          lastProviderResponseId: lastResponseId,
          providerCompactionSeen: serverCompactionDetected,
          emaTokenCalibration: emaUpdate.calibration,
          emaSampleCount: emaUpdate.sampleCount,
          lastProviderCallAt: callTimestamp,
          estimatedCacheExpiresAt: cacheExpiresAt,
          idleCompactionState: 'idle',
          idleLeaseOwner: null,
          idleLeaseExpiresAt: null,
        },
        totalsDelta: {
          providerCalls: turnProviderCalls,
          inputTokens: turnInputTokens,
          cachedInputTokens: turnCachedTokens,
          outputTokens: turnOutputTokens,
          costMicroUsd: turnCostMicroUsd,
          prefixDriftCount: prefixDriftDetected ? 1 : 0,
          historyRecalls: historyRecallsCount,
        },
      });
      session = appendedResult.session;

      // Step 7: OpenAI Responses API server-side compaction bridge (capture plaintext summary locally!)
      let serverCompactionBridgeExecuted: CompactionEpochRecord | null = null;
      if (serverCompactionDetected) {
        const bridgeStart = performance.now();
        const latestActive = await this.store.getActiveWindowMessages(input.scope);
        const bridged = await executeCompaction({
          store: this.store,
          transport: this.transport,
          session,
          profile,
          tools: layout.zone0Tools,
          activeMessages: latestActive,
          triggerReason: 'provider_server_compaction',
          preferredStrategy: 'server_compaction_bridge',
          previousResponseId: lastResponseId,
          priority: 'interactive',
          maxRetries: this.maxCompactionRetries,
          baseBackoffMs: this.compactionBackoffMs,
          signal: input.signal,
          now: this.now,
        });
        session = bridged.session;
        serverCompactionBridgeExecuted = bridged.epoch;
        traceSteps.push({
          step: '服务端黑盒压缩桥接',
          status: bridged.degraded ? 'degraded' : 'completed',
          durationMs: Math.round(performance.now() - bridgeStart),
          details: {
            strategy: bridged.epoch.strategy,
            summaryTokens: bridged.epoch.summaryTokens,
            previousResponseId: lastResponseId,
          },
        });
      }

      const [updatedActive, updatedStats] = await Promise.all([
        this.store.getActiveWindowMessages(input.scope),
        this.store.getTranscriptStats(input.scope),
      ]);

      return {
        answer: finalAnswer,
        session,
        activeMessages: updatedActive,
        fullTranscriptCount: updatedStats.count,
        budgetBeforeTurn,
        compactionExecuted,
        serverCompactionBridgeExecuted,
        turnUsage: {
          providerCalls: turnProviderCalls,
          inputTokens: turnInputTokens,
          cachedInputTokens: turnCachedTokens,
          outputTokens: turnOutputTokens,
          cacheHitRatio: computeCacheHitRatio(turnInputTokens, turnCachedTokens),
          costMicroUsd: turnCostMicroUsd,
          latencyMs: turnLatencyMs,
        },
        prefixInspection: {
          toolSchemaHash: layout.toolSchemaHash,
          prefixFingerprint: layout.prefixFingerprint,
          prefixDriftDetected,
          zone0ToolNames: layout.zone0Tools.map(t => t.name),
          zone2HasSummary: layout.zone2Summary !== null,
          zone3MessageCount: layout.zone3ActiveTranscript.length,
        },
        toolCallsExecuted,
        traceSteps,
      };
    });
  }

  async compactNow(input: {
    scope: ConversationScope;
    strategy?: CompactionStrategy;
    triggerReason?: CompactionTriggerReason;
    targetProfileId?: string;
    exportMemorySnapshot?: boolean;
    extraTools?: readonly CanonicalToolDefinition[];
    signal?: AbortSignal;
  }) {
    return this.store.withConversationLock(input.scope, async () => {
      const session = await this.store.getSession(input.scope);
      if (!session) {
        throw new ContextCompressionError('SESSION_NOT_FOUND', 'Conversation session not found.', {
          status: 404,
        });
      }
      const profile = this.profiles.resolve({
        profileId: session.profileId,
        provider: session.modelProvider,
        modelName: session.modelName,
      });
      const fallbackProfile = input.targetProfileId
        ? this.profiles.resolve({ profileId: input.targetProfileId })
        : this.profiles.getFailoverTarget(profile);
      const activeMessages = await this.store.getActiveWindowMessages(input.scope);
      if (activeMessages.length === 0) {
        return {
          compacted: false as const,
          reason: 'Active epoch window has no messages to compress.',
          session,
        };
      }

      const tools: CanonicalToolDefinition[] = [
        HISTORY_SEARCH_TOOL_DEFINITION,
        ...(input.extraTools ?? []),
      ];

      const result = await executeCompaction({
        store: this.store,
        transport: this.transport,
        session,
        profile,
        fallbackProfile,
        tools,
        activeMessages,
        triggerReason: input.triggerReason ?? 'manual',
        preferredStrategy: input.strategy ?? 'in_prefix_append',
        exportMemorySnapshot: input.exportMemorySnapshot,
        maxRetries: this.maxCompactionRetries,
        baseBackoffMs: this.compactionBackoffMs,
        signal: input.signal,
        now: this.now,
      });

      return {
        compacted: true as const,
        ...result,
      };
    });
  }

  async searchHistory(input: {
    scope: ConversationScope;
    query: string;
    limit?: number;
    aroundSeq?: number;
    windowSize?: number;
  }): Promise<HistorySearchResult> {
    return this.store.searchHistory({
      scope: input.scope,
      query: input.query,
      limit: input.limit,
      aroundSeq: input.aroundSeq,
      windowSize: input.windowSize,
    });
  }

  async runIdleSweep(input?: {
    policy?: Partial<IdleCompactionPolicy>;
    extraTools?: readonly CanonicalToolDefinition[];
    signal?: AbortSignal;
  }): Promise<IdleCompactionSweepReport> {
    return runIdleCacheTtlCompactionSweep({
      store: this.store,
      transport: this.transport,
      profiles: this.profiles,
      tools: [HISTORY_SEARCH_TOOL_DEFINITION, ...(input?.extraTools ?? [])],
      policy: input?.policy,
      now: this.now,
      signal: input?.signal,
    });
  }
}

export type { FiveZoneLayout };
