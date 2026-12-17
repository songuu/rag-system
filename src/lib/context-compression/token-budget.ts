import { createHash } from 'node:crypto';
import type {
  CanonicalMessage,
  CanonicalToolDefinition,
  CompressionSessionRecord,
  ModelContextProfile,
  StoredTranscriptMessage,
} from './types';

export const HEURISTIC_ESTIMATOR_VERSION = 'script-aware-heuristic/v1';

export interface ProviderTokenCountAdapter {
  name: string;
  countTokens(input: {
    profile: ModelContextProfile;
    messages: CanonicalMessage[];
    tools: CanonicalToolDefinition[];
    signal?: AbortSignal;
  }): Promise<number>;
}

export interface LocalTokenizerAdapter {
  name: string;
  /** Returns token count for a single string (e.g. via tiktoken / gpt-tokenizer). */
  encodeLength(text: string): number;
}

export interface TokenBudgetOptions {
  providerCounter?: ProviderTokenCountAdapter;
  localTokenizer?: LocalTokenizerAdapter;
  /** Maximum cache entries for provider token count results (by content hash). */
  providerCountCacheSize?: number;
}

export interface WindowBudgetThreshold {
  contextWindowTokens: number;
  maxOutputTokens: number;
  summaryReserveTokens: number;
  safetyMarginRatio: number;
  usableWindowTokens: number;
  triggerThresholdTokens: number;
}

export interface NextRequestTokenEstimate {
  /** Authoritative vendor prompt_tokens reused verbatim (0 if no valid anchor). */
  anchorPromptTokens: number;
  anchorReused: boolean;
  /** Raw estimated tokens of unsent messages + incoming turn + tool schemas (when cold). */
  rawDeltaTokens: number;
  /** Calibration multiplier applied to delta (EMA or profile drift multiplier). */
  calibrationFactor: number;
  calibratedDeltaTokens: number;
  /** Total predicted prompt tokens for the upcoming provider call. */
  estimatedNextPromptTokens: number;
  /** Number of unsent messages estimated (excluding anchored history). */
  deltaMessageCount: number;
  /** Active estimation tier used for the delta. */
  estimatorTier: 'provider_count_api' | 'local_tokenizer' | 'script_heuristic';
  threshold: WindowBudgetThreshold;
  shouldCompact: boolean;
  headroomRemainingTokens: number;
  utilizationRatio: number;
}

/**
 * Calibrated zero-dependency script-aware heuristic aligned with empirical bounds:
 * - English / ASCII letters: ~3.5 chars / token
 * - CJK ideographs: ~0.85 chars / token (conservative inside 0.7–1.5 chars/token range)
 * - Punctuation / JSON / code symbols: ~2.5 chars / token
 */
export function estimateTextTokensHeuristic(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  let asciiWordChars = 0;
  let symbolOrOtherChars = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0x3040 && code <= 0x30ff)
    ) {
      cjkChars += 1;
    } else if (
      (code >= 0x30 && code <= 0x39)
      || (code >= 0x41 && code <= 0x5a)
      || (code >= 0x61 && code <= 0x7a)
      || code === 0x20
    ) {
      asciiWordChars += 1;
    } else {
      symbolOrOtherChars += 1;
    }
  }

  return Math.max(
    1,
    Math.ceil(cjkChars / 0.85 + asciiWordChars / 3.5 + symbolOrOtherChars / 2.5)
  );
}

/**
 * Estimates tokens for a single CanonicalMessage including role framing & tool calls.
 */
export function estimateMessageTokens(
  message: Pick<CanonicalMessage, 'role' | 'content' | 'name' | 'toolCalls' | 'toolCallId' | 'toolName'>,
  localTokenizer?: LocalTokenizerAdapter
): number {
  const countText = (text: string): number =>
    localTokenizer ? localTokenizer.encodeLength(text) : estimateTextTokensHeuristic(text);

  // Role + framing overhead (~4 tokens per chat message).
  let total = 4;
  if (message.content) total += countText(message.content);
  if (message.name) total += countText(message.name) + 1;
  if (message.toolCallId) total += countText(message.toolCallId) + 2;
  if (message.toolName) total += countText(message.toolName) + 1;
  if (message.toolCalls && message.toolCalls.length > 0) {
    for (const tc of message.toolCalls) {
      total += 6 + countText(tc.name) + countText(tc.argumentsJson);
    }
  }
  return total;
}

export function estimateToolDefinitionsTokens(
  tools: readonly CanonicalToolDefinition[],
  localTokenizer?: LocalTokenizerAdapter
): number {
  if (tools.length === 0) return 0;
  const serialized = JSON.stringify(tools);
  return (localTokenizer
    ? localTokenizer.encodeLength(serialized)
    : estimateTextTokensHeuristic(serialized)) + tools.length * 8;
}

export function computeWindowBudgetThreshold(
  profile: ModelContextProfile,
  emaSampleCount: number
): WindowBudgetThreshold {
  // Use slightly tighter safety margin before EMA calibration has seen provider feedback.
  const effectiveMargin = emaSampleCount >= 2
    ? profile.safetyMarginRatio
    : Math.min(0.25, Math.max(profile.safetyMarginRatio, 0.12));

  const usableWindowTokens = Math.max(
    128,
    profile.contextWindowTokens - profile.maxOutputTokens - profile.summaryReserveTokens
  );
  const triggerThresholdTokens = Math.max(
    64,
    Math.floor(usableWindowTokens * (1 - effectiveMargin))
  );

  return {
    contextWindowTokens: profile.contextWindowTokens,
    maxOutputTokens: profile.maxOutputTokens,
    summaryReserveTokens: profile.summaryReserveTokens,
    safetyMarginRatio: effectiveMargin,
    usableWindowTokens,
    triggerThresholdTokens,
  };
}

/**
 * Self-calibrating Exponential Moving Average (EMA) update.
 * Compares actual provider prompt token delta against our local estimate so
 * cross-vendor tokenizer drift converges automatically within 2–3 turns.
 */
export function updateEmaTokenCalibration(input: {
  currentCalibration: number;
  sampleCount: number;
  previousPromptTokens: number | null;
  observedPromptTokens: number | undefined;
  estimatedDeltaTokens: number;
  alpha?: number;
}): { calibration: number; sampleCount: number } {
  const {
    currentCalibration,
    sampleCount,
    previousPromptTokens,
    observedPromptTokens,
    estimatedDeltaTokens,
    alpha = 0.35,
  } = input;

  if (
    previousPromptTokens === null
    || observedPromptTokens === undefined
    || estimatedDeltaTokens < 20
  ) {
    return { calibration: currentCalibration, sampleCount };
  }

  const observedDelta = observedPromptTokens - previousPromptTokens;
  if (observedDelta <= 0) {
    return { calibration: currentCalibration, sampleCount };
  }

  const instantRatio = clamp(observedDelta / estimatedDeltaTokens, 0.75, 1.8);
  const nextCalibration = sampleCount === 0
    ? instantRatio
    : clamp(alpha * instantRatio + (1 - alpha) * currentCalibration, 0.75, 1.8);

  return {
    calibration: Number(nextCalibration.toFixed(4)),
    sampleCount: sampleCount + 1,
  };
}

export class HybridTokenBudgeter {
  private readonly providerCounter?: ProviderTokenCountAdapter;
  private readonly localTokenizer?: LocalTokenizerAdapter;
  private readonly countCache = new Map<string, number>();
  private readonly maxCacheEntries: number;

  constructor(options: TokenBudgetOptions = {}) {
    this.providerCounter = options.providerCounter;
    this.localTokenizer = options.localTokenizer;
    this.maxCacheEntries = options.providerCountCacheSize ?? 256;
  }

  estimateSingleMessage(
    message: Pick<CanonicalMessage, 'role' | 'content' | 'name' | 'toolCalls' | 'toolCallId' | 'toolName'>
  ): number {
    return estimateMessageTokens(message, this.localTokenizer);
  }

  /**
   * Predicts the prompt token size of the NEXT provider call WITHOUT re-estimating
   * history already counted by the provider in the current epoch.
   */
  async estimateNextRequest(input: {
    session: CompressionSessionRecord;
    profile: ModelContextProfile;
    currentPrefixFingerprint: string;
    systemAndSummaryMessages: CanonicalMessage[];
    activeEpochMessages: StoredTranscriptMessage[];
    incomingMessages: CanonicalMessage[];
    tools: CanonicalToolDefinition[];
    signal?: AbortSignal;
  }): Promise<NextRequestTokenEstimate> {
    const {
      session,
      profile,
      currentPrefixFingerprint,
      systemAndSummaryMessages,
      activeEpochMessages,
      incomingMessages,
      tools,
      signal,
    } = input;

    const threshold = computeWindowBudgetThreshold(profile, session.emaSampleCount);

    const canReuseAnchor =
      session.lastProviderPromptTokens !== null
      && session.lastProviderPromptTokens > 0
      && session.prefixFingerprint === currentPrefixFingerprint
      && session.lastProviderCoveredSeq >= session.activeWindowStartSeq - 1;

    // 1. Optional Tier A: Provider token counting API (if configured and cold or full count preferred)
    if (this.providerCounter && !canReuseAnchor) {
      const fullMessages: CanonicalMessage[] = [
        ...systemAndSummaryMessages,
        ...activeEpochMessages.map(storedToCanonicalLite),
        ...incomingMessages,
      ];
      const cacheKey = hashTokenCountInput(profile.id, fullMessages, tools);
      let counted = this.countCache.get(cacheKey);
      if (counted === undefined) {
        try {
          counted = await this.providerCounter.countTokens({
            profile,
            messages: fullMessages,
            tools,
            signal,
          });
          this.setCache(cacheKey, counted);
        } catch {
          // Gracefully fall back to local tier if provider count endpoint fails.
          counted = undefined;
        }
      }
      if (counted !== undefined && Number.isFinite(counted) && counted >= 0) {
        const headroomRemainingTokens = threshold.triggerThresholdTokens - counted;
        return {
          anchorPromptTokens: 0,
          anchorReused: false,
          rawDeltaTokens: counted,
          calibrationFactor: 1,
          calibratedDeltaTokens: counted,
          estimatedNextPromptTokens: counted,
          deltaMessageCount: fullMessages.length,
          estimatorTier: 'provider_count_api',
          threshold,
          shouldCompact: counted >= threshold.triggerThresholdTokens,
          headroomRemainingTokens,
          utilizationRatio: counted / profile.contextWindowTokens,
        };
      }
    }

    // 2. Anchor reuse + delta-only estimation (Tier B local tokenizer or Tier C heuristic)
    const estimatorTier: NextRequestTokenEstimate['estimatorTier'] = this.localTokenizer
      ? 'local_tokenizer'
      : 'script_heuristic';

    const calibrationFactor = session.emaSampleCount > 0
      ? session.emaTokenCalibration
      : this.localTokenizer
      ? profile.tokenizerDriftMultiplier
      : 1.0;

    if (canReuseAnchor) {
      const anchorPromptTokens = session.lastProviderPromptTokens!;
      const unsentStored = activeEpochMessages.filter(
        msg => msg.seq > session.lastProviderCoveredSeq
      );

      let rawDeltaTokens = 0;
      for (const msg of unsentStored) {
        rawDeltaTokens += this.localTokenizer
          ? this.estimateSingleMessage(storedToCanonicalLite(msg))
          : msg.estimatedTokens;
      }
      for (const msg of incomingMessages) {
        rawDeltaTokens += this.estimateSingleMessage(msg);
      }

      const calibratedDeltaTokens = Math.ceil(rawDeltaTokens * calibrationFactor);
      const estimatedNextPromptTokens = anchorPromptTokens + calibratedDeltaTokens;
      const headroomRemainingTokens =
        threshold.triggerThresholdTokens - estimatedNextPromptTokens;

      return {
        anchorPromptTokens,
        anchorReused: true,
        rawDeltaTokens,
        calibrationFactor,
        calibratedDeltaTokens,
        estimatedNextPromptTokens,
        deltaMessageCount: unsentStored.length + incomingMessages.length,
        estimatorTier,
        threshold,
        shouldCompact: estimatedNextPromptTokens >= threshold.triggerThresholdTokens,
        headroomRemainingTokens,
        utilizationRatio: estimatedNextPromptTokens / profile.contextWindowTokens,
      };
    }

    // Cold path (first turn of session, new epoch, or prefix changed): estimate full working window.
    let rawDeltaTokens = estimateToolDefinitionsTokens(tools, this.localTokenizer);
    for (const msg of systemAndSummaryMessages) {
      rawDeltaTokens += this.estimateSingleMessage(msg);
    }
    for (const msg of activeEpochMessages) {
      rawDeltaTokens += this.localTokenizer
        ? this.estimateSingleMessage(storedToCanonicalLite(msg))
        : msg.estimatedTokens;
    }
    for (const msg of incomingMessages) {
      rawDeltaTokens += this.estimateSingleMessage(msg);
    }

    const calibratedDeltaTokens = Math.ceil(rawDeltaTokens * calibrationFactor);
    const headroomRemainingTokens =
      threshold.triggerThresholdTokens - calibratedDeltaTokens;

    return {
      anchorPromptTokens: 0,
      anchorReused: false,
      rawDeltaTokens,
      calibrationFactor,
      calibratedDeltaTokens,
      estimatedNextPromptTokens: calibratedDeltaTokens,
      deltaMessageCount:
        systemAndSummaryMessages.length + activeEpochMessages.length + incomingMessages.length,
      estimatorTier,
      threshold,
      shouldCompact: calibratedDeltaTokens >= threshold.triggerThresholdTokens,
      headroomRemainingTokens,
      utilizationRatio: calibratedDeltaTokens / profile.contextWindowTokens,
    };
  }

  private setCache(key: string, value: number): void {
    if (this.countCache.size >= this.maxCacheEntries) {
      const oldest = this.countCache.keys().next().value;
      if (oldest !== undefined) this.countCache.delete(oldest);
    }
    this.countCache.set(key, value);
  }
}

function storedToCanonicalLite(msg: StoredTranscriptMessage): CanonicalMessage {
  return {
    role: msg.role,
    content: msg.content,
    ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
  };
}

function hashTokenCountInput(
  profileId: string,
  messages: readonly CanonicalMessage[],
  tools: readonly CanonicalToolDefinition[]
): string {
  return createHash('sha256')
    .update(JSON.stringify({ profileId, tools, messages }))
    .digest('hex');
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
