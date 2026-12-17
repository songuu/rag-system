import type { ContextCompressionStore } from './store';
import type {
  CanonicalRole,
  CanonicalToolDefinition,
  ConversationScope,
  HistorySearchResult,
} from './types';

export const HISTORY_SEARCH_TOOL_NAME = 'search_conversation_history';

/**
 * Frozen Zone 0 tool schema.
 * Note: tenantId / corpusId / actorId / conversationId are NEVER exposed as tool
 * parameters — they are bound server-side via closure to prevent cross-session leakage.
 */
export const HISTORY_SEARCH_TOOL_DEFINITION: CanonicalToolDefinition = {
  name: HISTORY_SEARCH_TOOL_NAME,
  description:
    '搜索当前会话保存在数据库中的完整原始对话历史（包含已被上下文压缩归档的较早轮次）。当摘要省略了具体数字、文件名、参数或用户原话时调用。',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: '要检索的关键词、专有名词、文件名、数字或问题线索。',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 10,
        description: '最多返回的命中条数，默认 5。',
      },
      role: {
        type: 'string',
        enum: ['user', 'assistant', 'tool'],
        description: '可选：按消息角色过滤。',
      },
      beforeSeq: {
        type: 'integer',
        minimum: 1,
        description: '可选：只搜索序号小于该值的更早消息。',
      },
      aroundSeq: {
        type: 'integer',
        minimum: 1,
        description: '可选：展开指定序号附近前后若干条原始上下文。',
      },
      windowSize: {
        type: 'integer',
        minimum: 1,
        maximum: 4,
        description: '配合 aroundSeq 使用的上下文半径，默认 2。',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

export interface ScopedHistorySearchToolArgs {
  query: string;
  limit?: number;
  role?: CanonicalRole;
  beforeSeq?: number;
  aroundSeq?: number;
  windowSize?: number;
}

export function parseHistorySearchToolArgs(rawArgsJson: string): ScopedHistorySearchToolArgs {
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(rawArgsJson);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Tool arguments must be a JSON object.');
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { query: rawArgsJson.trim() };
  }

  const query = typeof parsed.query === 'string' ? parsed.query.trim() : '';
  const limit =
    typeof parsed.limit === 'number' && Number.isSafeInteger(parsed.limit)
      ? Math.min(10, Math.max(1, parsed.limit))
      : 5;
  const role =
    parsed.role === 'user' || parsed.role === 'assistant' || parsed.role === 'tool'
      ? parsed.role
      : undefined;
  const beforeSeq =
    typeof parsed.beforeSeq === 'number' && Number.isSafeInteger(parsed.beforeSeq) && parsed.beforeSeq >= 1
      ? parsed.beforeSeq
      : undefined;
  const aroundSeq =
    typeof parsed.aroundSeq === 'number' && Number.isSafeInteger(parsed.aroundSeq) && parsed.aroundSeq >= 1
      ? parsed.aroundSeq
      : undefined;
  const windowSize =
    typeof parsed.windowSize === 'number' && Number.isSafeInteger(parsed.windowSize)
      ? Math.min(4, Math.max(1, parsed.windowSize))
      : undefined;

  return {
    query,
    limit,
    ...(role ? { role } : {}),
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    ...(aroundSeq !== undefined ? { aroundSeq } : {}),
    ...(windowSize !== undefined ? { windowSize } : {}),
  };
}

/**
 * Executes a scoped history lookup and formats the tool payload wrapped in a
 * `non-citable` envelope with bounded token output so history recall never
 * pollutes RAG document citations or blows up the active context window.
 */
export async function executeScopedHistorySearchTool(input: {
  store: ContextCompressionStore;
  scope: ConversationScope;
  argumentsJson: string;
  maxOutputTokens?: number;
}): Promise<{ result: HistorySearchResult; serializedToolContent: string }> {
  const args = parseHistorySearchToolArgs(input.argumentsJson);
  const result = await input.store.searchHistory({
    scope: input.scope,
    query: args.query,
    limit: args.limit,
    role: args.role,
    beforeSeq: args.beforeSeq,
    aroundSeq: args.aroundSeq,
    windowSize: args.windowSize,
    maxOutputTokens: input.maxOutputTokens ?? 1_000,
  });

  const payload = {
    authority: 'non-citable',
    tool: HISTORY_SEARCH_TOOL_NAME,
    query: result.query,
    totalMatched: result.totalMatched,
    returnedCount: result.returnedCount,
    truncatedForBudget: result.truncatedForBudget,
    hits: result.hits.map(h => ({
      seq: h.seq,
      epochSeq: h.epochSeq,
      role: h.role,
      score: h.score,
      snippet: h.snippet,
    })),
    ...(result.contextWindow ? { contextWindow: result.contextWindow } : {}),
  };

  return {
    result,
    serializedToolContent: `<conversation_history_recall authority="non-citable">\n${JSON.stringify(payload, null, 2)}\n</conversation_history_recall>`,
  };
}
