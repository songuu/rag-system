import { createHash } from 'node:crypto';
import type {
  CanonicalMessage,
  CanonicalToolDefinition,
  ProviderDialect,
  StoredTranscriptMessage,
} from './types';

export interface FiveZoneLayout {
  /** Zone 0: Canonical sorted, frozen tool definitions (must never change mid-epoch). */
  zone0Tools: CanonicalToolDefinition[];
  /** Zone 1: Byte-immutable static system prompt. */
  zone1System: CanonicalMessage;
  /** Zone 2: Optional pinned epoch summary (non-citable conversation memory). */
  zone2Summary: CanonicalMessage | null;
  /** Zone 3: Append-only active epoch transcript messages. */
  zone3ActiveTranscript: CanonicalMessage[];
  /** Zone 4: Volatile tail (current user turn, RAG context, or compaction prompt). */
  zone4VolatileTail: CanonicalMessage[];
  /** Combined ordered messages ready for provider dispatch. */
  messages: CanonicalMessage[];
  /** SHA-256 of canonical Zone 0 tools alone (detects hidden tool-definition cache busting!). */
  toolSchemaHash: string;
  /** SHA-256 of canonical Zone 0 + Zone 1 + Zone 2 (immutable prefix anchor for the epoch). */
  prefixFingerprint: string;
  /** Canonical serialized representation of the immutable prefix (Z0 + Z1 + Z2 + Z3). */
  canonicalPrefixPayload: string;
}

/**
 * Deterministic recursive key-sorting JSON serializer so tool schemas and
 * messages produce identical bytes across requests (preventing accidental
 * KV-cache invalidation from object property reordering).
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJsonStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonStringify(v)}`)
    .join(',')}}`;
}

/**
 * Freezes and sorts tool definitions deterministically for Zone 0.
 * Never reorder, add, or drop tools mid-epoch: vendors place tool definitions
 * at the very beginning of the KV prefix, so even one changed byte zeroes hit rate.
 */
export function canonicalizeToolDefinitions(
  tools: readonly CanonicalToolDefinition[]
): { tools: CanonicalToolDefinition[]; toolSchemaHash: string } {
  const sorted = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: JSON.parse(canonicalJsonStringify(tool.parameters)) as Record<string, unknown>,
    }));

  const toolSchemaHash = createHash('sha256')
    .update(canonicalJsonStringify(sorted))
    .digest('hex');

  return { tools: sorted, toolSchemaHash };
}

/**
 * Formats Zone 2 (pinned epoch summary) explicitly marked as non-citable
 * conversation memory so RAG strict-evidence citations never conflate
 * prior chat summaries with retrieved corpus documents.
 */
export function formatEpochSummaryBlock(summaryText: string, epochSeq: number): string {
  return [
    `<conversation_memory authority="non-citable" epoch="${epochSeq}">`,
    '以下为较早对话轮次的压缩摘要（完整原始记录保存在数据库中，如需核实细节请调用 search_conversation_history 工具）。',
    '注意：本块仅用于保持对话连贯性，不能作为知识库文档引用编号 [N] 的出处。',
    '',
    summaryText.trim(),
    '</conversation_memory>',
  ].join('\n');
}

/**
 * Formats retrieved RAG context inside Zone 4 (the current turn's user payload),
 * keeping Zone 1 (system prompt) 100% static so RAG retrieval never busts KV cache!
 */
export function formatTurnWithRetrievedEvidence(
  question: string,
  retrievedSnippets: readonly { source?: string; content: string }[]
): string {
  if (retrievedSnippets.length === 0) return question;
  const blocks = retrievedSnippets
    .map((doc, idx) => `[${idx + 1}]${doc.source ? ` (${doc.source})` : ''}\n${doc.content}`)
    .join('\n\n');
  return [
    '<retrieved_evidence authority="citable">',
    blocks,
    '</retrieved_evidence>',
    '',
    question,
  ].join('\n');
}

/**
 * Builds the 5-Zone KV-cache-friendly prompt layout.
 *
 * Notice how dialect differences for Zone 2 are handled deterministically:
 * - `openai_chat`, `openai_responses`, `ollama_chat`: Zone 2 can live as a dedicated
 *   pinned `system` message right after Zone 1, keeping Zone 1 verbatim.
 * - `deepseek_chat`, `anthropic_compat`: only 1 leading `system` message is allowed,
 *   so Zone 1 + Zone 2 are combined into the single immutable leading `system` message
 *   (still byte-immutable for the entire duration of the epoch!).
 */
export function buildFiveZoneLayout(input: {
  dialect: ProviderDialect;
  systemPrompt: string;
  tools: readonly CanonicalToolDefinition[];
  activeSummary: string | null;
  activeEpochSeq: number;
  activeTranscript: readonly StoredTranscriptMessage[];
  volatileTail: readonly CanonicalMessage[];
}): FiveZoneLayout {
  const { tools: zone0Tools, toolSchemaHash } = canonicalizeToolDefinitions(input.tools);

  const zone1System: CanonicalMessage = {
    role: 'system',
    content: input.systemPrompt,
  };

  const zone2Summary: CanonicalMessage | null =
    input.activeSummary && input.activeSummary.trim().length > 0
      ? {
          role: 'system',
          content: formatEpochSummaryBlock(input.activeSummary, input.activeEpochSeq),
          meta: { isEpochSummary: true, authority: 'non-citable' },
        }
      : null;

  const zone3ActiveTranscript: CanonicalMessage[] = input.activeTranscript.map(msg => ({
    role: msg.role,
    content: msg.content,
    ...(msg.toolCalls ? { toolCalls: msg.toolCalls.map(tc => ({ ...tc })) } : {}),
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
    meta: {
      seq: msg.seq,
      turnGroupId: msg.turnGroupId,
    },
  }));

  const zone4VolatileTail = input.volatileTail.map(msg => ({
    ...msg,
    ...(msg.toolCalls ? { toolCalls: msg.toolCalls.map(tc => ({ ...tc })) } : {}),
  }));

  // Combine Zone 1 + Zone 2 according to dialect system-message grammar.
  const leadingSystemMessages: CanonicalMessage[] = [];
  if (zone2Summary && (input.dialect === 'anthropic_compat' || input.dialect === 'deepseek_chat')) {
    leadingSystemMessages.push({
      role: 'system',
      content: `${zone1System.content}\n\n${zone2Summary.content}`,
      meta: { isEpochSummary: true },
    });
  } else {
    leadingSystemMessages.push(zone1System);
    if (zone2Summary) leadingSystemMessages.push(zone2Summary);
  }

  const messages: CanonicalMessage[] = [
    ...leadingSystemMessages,
    ...zone3ActiveTranscript,
    ...zone4VolatileTail,
  ];

  // Fingerprint covers Z0 + Z1 + Z2 (epoch-immutable prefix header).
  const prefixFingerprint = createHash('sha256')
    .update(
      canonicalJsonStringify({
        dialect: input.dialect,
        tools: zone0Tools,
        leadingSystem: leadingSystemMessages.map(stripMeta),
      })
    )
    .digest('hex');

  // Full prefix payload (Z0 + Z1 + Z2 + Z3) used to verify byte-exact prefix invariance
  // across consecutive turns and during in-prefix append compaction!
  const canonicalPrefixPayload = canonicalJsonStringify({
    tools: zone0Tools,
    messages: [...leadingSystemMessages, ...zone3ActiveTranscript].map(stripMeta),
  });

  return {
    zone0Tools,
    zone1System,
    zone2Summary,
    zone3ActiveTranscript,
    zone4VolatileTail,
    messages,
    toolSchemaHash,
    prefixFingerprint,
    canonicalPrefixPayload,
  };
}

/**
 * Serializes an outbound request into a deterministic token-unit stream
 * (tool definitions at position 0, followed by each message in order) for
 * byte-exact KV-cache prefix overlap verification & simulation.
 */
export function serializeRequestForPrefixComparison(
  tools: readonly CanonicalToolDefinition[],
  messages: readonly CanonicalMessage[]
): string[] {
  const units: string[] = [];
  if (tools.length > 0) {
    // Vendors place tool definitions at the very beginning of the context prefix.
    const serializedTools = canonicalJsonStringify(tools);
    units.push(...tokenizeDeterministicUnits(`__TOOLS__:${serializedTools}`));
  }
  for (const msg of messages) {
    const clean = stripMeta(msg);
    units.push(...tokenizeDeterministicUnits(`__MSG__:${canonicalJsonStringify(clean)}`));
  }
  return units;
}

/**
 * Computes exact longest common prefix ratio between two consecutive requests.
 * Matches how real LLM KV prefix caches work: starts at unit 0 and stops at
 * the VERY FIRST mismatch!
 */
export function computeExactPrefixOverlap(
  previousUnits: readonly string[],
  currentUnits: readonly string[]
): { matchedUnits: number; currentTotalUnits: number; hitRatio: number; firstMismatchIndex: number } {
  const limit = Math.min(previousUnits.length, currentUnits.length);
  let matchedUnits = 0;
  while (matchedUnits < limit && previousUnits[matchedUnits] === currentUnits[matchedUnits]) {
    matchedUnits += 1;
  }
  return {
    matchedUnits,
    currentTotalUnits: currentUnits.length,
    hitRatio: currentUnits.length > 0 ? matchedUnits / currentUnits.length : 0,
    firstMismatchIndex: matchedUnits,
  };
}

function stripMeta(msg: CanonicalMessage): Record<string, unknown> {
  return {
    role: msg.role,
    content: msg.content,
    ...(msg.name ? { name: msg.name } : {}),
    ...(msg.toolCalls && msg.toolCalls.length > 0 ? { toolCalls: msg.toolCalls } : {}),
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
  };
}

/**
 * Splits a canonical string into deterministic BPE-like token units
 * (word tokens, CJK characters, and grouped JSON/punctuation tokens — closely
 * matching real OpenAI/DeepSeek token density for prefix-radix simulation).
 */
export function tokenizeDeterministicUnits(text: string): string[] {
  if (!text) return [];
  const matches = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[A-Za-z0-9_]+|[^\sA-Za-z0-9_\u4e00-\u9fff]{1,3}/g);
  return matches ?? [];
}
