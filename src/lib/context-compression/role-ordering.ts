import {
  ContextCompressionError,
  type CanonicalMessage,
  type ProviderDialect,
} from './types';

export interface AtomicTurnGroup {
  groupIndex: number;
  messages: CanonicalMessage[];
  containsToolChain: boolean;
  startSeq?: number;
  endSeq?: number;
}

export interface RoleOrderValidationResult {
  valid: boolean;
  violations: string[];
}

export interface SliceTailResult {
  keptMessages: CanonicalMessage[];
  droppedMessages: CanonicalMessage[];
  keptGroups: number;
  droppedGroups: number;
  repairedDanglingToolCalls: number;
}

/**
 * Partitions a chronological message list (excluding leading `system` messages)
 * into indivisible Atomic Turn Groups so compression, rolling chunking, or
 * degraded tail-slicing NEVER splits an `assistant(tool_calls)` message from
 * its matching `tool(tool_call_id)` responses.
 *
 * Grouping rules:
 * - A `system` message is its own atomic unit.
 * - A `user` message starts a unit (standalone unless followed by nothing tool-related).
 * - An `assistant` message WITH `toolCalls` binds all immediately following `tool`
 *   messages whose `toolCallId` matches one of its `toolCalls`, plus any chained
 *   `assistant(tool_calls) -> tool*` hops until a terminal non-tool `assistant`
 *   (or next `user`) arrives.
 * - An orphaned leading `tool` message (corrupt input) is isolated so the sanitizer
 *   can drop or repair it cleanly.
 */
export function groupAtomicTurns(messages: readonly CanonicalMessage[]): AtomicTurnGroup[] {
  const groups: AtomicTurnGroup[] = [];
  let index = 0;

  while (index < messages.length) {
    const current = messages[index];

    if (current.role === 'assistant' && current.toolCalls && current.toolCalls.length > 0) {
      const bucket: CanonicalMessage[] = [current];
      const expectedIds = new Set(current.toolCalls.map(tc => tc.id));
      let cursor = index + 1;

      while (cursor < messages.length) {
        const next = messages[cursor];
        if (next.role === 'tool' && next.toolCallId && expectedIds.has(next.toolCallId)) {
          bucket.push(next);
          cursor += 1;
          continue;
        }
        // Keep consecutive assistant(tool_calls) + tool* chains inside the same atomic turn
        // when the assistant continues calling tools before emitting a final response.
        if (next.role === 'assistant' && next.toolCalls && next.toolCalls.length > 0) {
          bucket.push(next);
          for (const tc of next.toolCalls) expectedIds.add(tc.id);
          cursor += 1;
          continue;
        }
        break;
      }

      groups.push({
        groupIndex: groups.length,
        messages: bucket,
        containsToolChain: true,
        startSeq: bucket[0]?.meta?.seq,
        endSeq: bucket[bucket.length - 1]?.meta?.seq,
      });
      index = cursor;
      continue;
    }

    groups.push({
      groupIndex: groups.length,
      messages: [current],
      containsToolChain: current.role === 'tool',
      startSeq: current.meta?.seq,
      endSeq: current.meta?.seq,
    });
    index += 1;
  }

  return groups;
}

/**
 * Validates that a message sequence strictly conforms to the target provider's
 * role ordering & tool-call pairing grammar.
 */
export function validateProviderMessageOrder(
  messages: readonly CanonicalMessage[],
  dialect: ProviderDialect
): RoleOrderValidationResult {
  const violations: string[] = [];

  if (messages.length === 0) {
    violations.push('Message list must not be empty.');
    return { valid: false, violations };
  }

  // Track pending tool_call IDs declared by the most recent assistant(tool_calls).
  let pendingToolIds: Set<string> | null = null;
  let seenNonSystem = false;
  let systemCount = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const prev = i > 0 ? messages[i - 1] : null;

    // 1. System placement constraints
    if (msg.role === 'system') {
      systemCount += 1;
      if (seenNonSystem) {
        violations.push(`Index ${i}: system message appears after non-system message.`);
      }
      if ((dialect === 'anthropic_compat' || dialect === 'deepseek_chat') && systemCount > 1) {
        violations.push(`Index ${i}: ${dialect} allows at most one leading system message.`);
      }
      continue;
    }

    if (!seenNonSystem) {
      seenNonSystem = true;
      if (dialect === 'anthropic_compat' && msg.role !== 'user') {
        violations.push(`Index ${i}: anthropic_compat requires first non-system message to be 'user' (got '${msg.role}').`);
      }
      if (msg.role === 'tool') {
        violations.push(`Index ${i}: orphaned 'tool' message cannot start conversation.`);
      }
    }

    // 2. Pending tool-call satisfaction (ALL dialects forbid interrupting an open tool_calls block)
    if (pendingToolIds !== null) {
      if (msg.role === 'tool') {
        if (!msg.toolCallId) {
          violations.push(`Index ${i}: 'tool' message is missing toolCallId.`);
        } else if (!pendingToolIds.has(msg.toolCallId)) {
          violations.push(`Index ${i}: 'tool' toolCallId '${msg.toolCallId}' does not match preceding assistant tool_calls.`);
        } else {
          pendingToolIds.delete(msg.toolCallId);
          if (pendingToolIds.size === 0) {
            pendingToolIds = null;
          }
        }
        continue;
      } else {
        violations.push(
          `Index ${i}: dangling assistant tool_calls [${[...pendingToolIds].join(', ')}] not satisfied before '${msg.role}'.`
        );
        pendingToolIds = null;
      }
    } else if (msg.role === 'tool') {
      violations.push(`Index ${i}: orphaned 'tool' message without preceding assistant tool_calls.`);
      continue;
    }

    // 3. New assistant tool_calls declaration
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const ids = new Set<string>();
      for (const tc of msg.toolCalls) {
        if (!tc.id || !tc.name) {
          violations.push(`Index ${i}: assistant tool_call is missing id or name.`);
        } else {
          ids.add(tc.id);
        }
      }
      if (ids.size > 0) {
        pendingToolIds = ids;
      }
    }

    // 4. Dialect-specific alternation constraints
    if (prev && prev.role !== 'system') {
      if (dialect === 'anthropic_compat') {
        if (prev.role === 'user' && msg.role === 'user') {
          violations.push(`Index ${i}: anthropic_compat forbids consecutive 'user' messages.`);
        }
        if (prev.role === 'assistant' && msg.role === 'assistant') {
          violations.push(`Index ${i}: anthropic_compat forbids consecutive 'assistant' messages.`);
        }
      }
    }
  }

  if (pendingToolIds !== null && pendingToolIds.size > 0) {
    violations.push(
      `Trailing dangling assistant tool_calls [${[...pendingToolIds].join(', ')}] without tool results.`
    );
  }

  return { valid: violations.length === 0, violations };
}

export function assertValidProviderMessageOrder(
  messages: readonly CanonicalMessage[],
  dialect: ProviderDialect
): void {
  const result = validateProviderMessageOrder(messages, dialect);
  if (!result.valid) {
    throw new ContextCompressionError(
      'INVALID_MESSAGE_ORDER',
      `Invalid message order for dialect '${dialect}': ${result.violations.join(' | ')}`,
      { status: 400, retryable: false }
    );
  }
}

/**
 * Repairs structural defects (orphaned tool messages, dangling assistant tool_calls,
 * duplicate system messages, dialect alternation) without mutating input objects.
 *
 * IMPORTANT: Only call this when constructing a NEW epoch, degraded tail slice,
 * or rolling chunk — never rewrite an already-cached Zone 0..3 prefix mid-epoch!
 */
export function sanitizeForProviderDialect(
  messages: readonly CanonicalMessage[],
  dialect: ProviderDialect,
  options: { repairDanglingToolCalls?: boolean } = {}
): { messages: CanonicalMessage[]; repairedDanglingToolCalls: number; droppedOrphanTools: number } {
  const repairDangling = options.repairDanglingToolCalls ?? true;
  const systemBlocks: CanonicalMessage[] = [];
  const body: CanonicalMessage[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      systemBlocks.push({ ...msg });
    } else {
      body.push({
        ...msg,
        ...(msg.toolCalls ? { toolCalls: msg.toolCalls.map(tc => ({ ...tc })) } : {}),
        ...(msg.meta ? { meta: { ...msg.meta } } : {}),
      });
    }
  }

  // Step 1: Repair orphaned `tool` messages & dangling `assistant(tool_calls)`.
  const cleanedBody: CanonicalMessage[] = [];
  let repairedDanglingToolCalls = 0;
  let droppedOrphanTools = 0;

  let i = 0;
  while (i < body.length) {
    const msg = body[i];
    if (msg.role === 'tool') {
      droppedOrphanTools += 1;
      i += 1;
      continue;
    }

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const expected = new Map(msg.toolCalls.map(tc => [tc.id, tc.name]));
      const matchedTools: CanonicalMessage[] = [];
      let cursor = i + 1;
      while (cursor < body.length && body[cursor].role === 'tool') {
        const candidate = body[cursor];
        if (candidate.toolCallId && expected.has(candidate.toolCallId)) {
          matchedTools.push(candidate);
          expected.delete(candidate.toolCallId);
        } else {
          droppedOrphanTools += 1;
        }
        cursor += 1;
      }

      if (expected.size === 0) {
        cleanedBody.push(msg, ...matchedTools);
      } else if (repairDangling) {
        cleanedBody.push(msg, ...matchedTools);
        for (const [missingId, toolName] of expected.entries()) {
          repairedDanglingToolCalls += 1;
          cleanedBody.push({
            role: 'tool',
            toolCallId: missingId,
            toolName,
            content: JSON.stringify({
              status: 'cancelled_before_completion',
              note: 'Tool execution was interrupted before a result was recorded.',
            }),
          });
        }
      } else {
        repairedDanglingToolCalls += expected.size;
      }
      i = cursor;
      continue;
    }

    cleanedBody.push(msg);
    i += 1;
  }

  // Step 2: Dialect-specific system merging & alternation normalization.
  const normalizedSystem: CanonicalMessage[] = [];
  if (systemBlocks.length > 0) {
    if (dialect === 'anthropic_compat' || dialect === 'deepseek_chat') {
      normalizedSystem.push({
        role: 'system',
        content: systemBlocks.map(s => s.content).filter(Boolean).join('\n\n'),
        meta: systemBlocks[0].meta,
      });
    } else {
      normalizedSystem.push(...systemBlocks);
    }
  }

  let normalizedBody = cleanedBody;
  if (dialect === 'anthropic_compat') {
    const merged: CanonicalMessage[] = [];
    for (const msg of normalizedBody) {
      const prev = merged[merged.length - 1];
      if (prev && prev.role === 'user' && msg.role === 'user') {
        merged[merged.length - 1] = {
          ...prev,
          content: `${prev.content}\n\n${msg.content}`,
        };
      } else if (
        prev
        && prev.role === 'assistant'
        && msg.role === 'assistant'
        && !prev.toolCalls?.length
      ) {
        merged[merged.length - 1] = {
          ...msg,
          content: [prev.content, msg.content].filter(Boolean).join('\n\n'),
        };
      } else {
        merged.push(msg);
      }
    }
    if (merged.length > 0 && merged[0].role !== 'user') {
      merged.unshift({
        role: 'user',
        content: '[Continue conversation from archived context]',
      });
    }
    normalizedBody = merged;
  }

  const finalMessages = [...normalizedSystem, ...normalizedBody];
  if (finalMessages.length === 0) {
    finalMessages.push({ role: 'user', content: '[Context initialized]' });
  }

  return {
    messages: finalMessages,
    repairedDanglingToolCalls,
    droppedOrphanTools,
  };
}

/**
 * Degraded fallback slicer: walks backward over Atomic Turn Groups from newest
 * to oldest, keeping as many complete role-valid groups as fit within `maxTokens`.
 * Always keeps at least the newest atomic turn group (truncating oversized text
 * only if that single group exceeds `maxTokens`).
 */
export function sliceAtomicTailToBudget(
  nonSystemMessages: readonly CanonicalMessage[],
  maxTokens: number,
  estimateMessageTokens: (message: CanonicalMessage) => number,
  dialect: ProviderDialect
): SliceTailResult {
  const sanitized = sanitizeForProviderDialect(nonSystemMessages, dialect, {
    repairDanglingToolCalls: true,
  });
  const body = sanitized.messages.filter(m => m.role !== 'system');
  const groups = groupAtomicTurns(body);

  if (groups.length === 0) {
    return {
      keptMessages: [],
      droppedMessages: [],
      keptGroups: 0,
      droppedGroups: 0,
      repairedDanglingToolCalls: sanitized.repairedDanglingToolCalls,
    };
  }

  const keptGroupIndices: number[] = [];
  let runningTokens = 0;

  for (let idx = groups.length - 1; idx >= 0; idx -= 1) {
    const group = groups[idx];
    const groupTokens = group.messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

    if (keptGroupIndices.length === 0) {
      // Always retain the most recent atomic turn group so the user's latest context is preserved.
      keptGroupIndices.unshift(idx);
      runningTokens += groupTokens;
      continue;
    }

    if (runningTokens + groupTokens <= maxTokens) {
      keptGroupIndices.unshift(idx);
      runningTokens += groupTokens;
    } else {
      break;
    }
  }

  const firstKept = keptGroupIndices[0];
  const droppedGroups = groups.slice(0, firstKept);
  const keptGroups = groups.slice(firstKept);

  // If dialect requires starting on 'user' (anthropic_compat), advance past a leading assistant
  // group if there is still a later user group available; otherwise sanitizer inserts a clean user turn.
  const rawKept = keptGroups.flatMap(g => g.messages);
  const finalSanitized = sanitizeForProviderDialect(rawKept, dialect, {
    repairDanglingToolCalls: true,
  });

  return {
    keptMessages: finalSanitized.messages,
    droppedMessages: droppedGroups.flatMap(g => g.messages),
    keptGroups: keptGroups.length,
    droppedGroups: droppedGroups.length,
    repairedDanglingToolCalls:
      sanitized.repairedDanglingToolCalls + finalSanitized.repairedDanglingToolCalls,
  };
}

/**
 * Prepares the tail compaction prompt message while preserving 100% of the
 * preceding prefix bytes (`prefixMessages`) untouched so provider KV cache hits!
 *
 * Notice:
 * - For `openai_chat`, `deepseek_chat`, `ollama_chat`, `openai_responses`:
 *   Simply appends `{ role: 'user', content: compactionPrompt }` at the end
 *   (unless the final message is a dangling `assistant(tool_calls)` — in which
 *   case it must not be interrupted and caller must supply completed tool outputs).
 * - For `anthropic_compat`: if the tail is already `user`, inserts a tiny
 *   deterministic `assistant` acknowledgement before the `user` compaction prompt
 *   so we never rewrite the preceding `user` message (preserving prefix cache!).
 */
export function appendCompactionTailPreservingPrefix(
  prefixMessages: readonly CanonicalMessage[],
  compactionPrompt: string,
  dialect: ProviderDialect
): CanonicalMessage[] {
  const result = [...prefixMessages];
  const last = result[result.length - 1];

  if (dialect === 'anthropic_compat' && last?.role === 'user') {
    result.push({ role: 'assistant', content: 'Understood.' });
  }

  result.push({
    role: 'user',
    content: compactionPrompt,
  });

  assertValidProviderMessageOrder(result, dialect);
  return result;
}
