import type { AgentMemorySnapshot } from './types';
import { estimateTextTokensHeuristic } from './token-budget';

export const SUMMARY_SCHEMA_VERSION = 'context-summary/v1';

export interface CompactionPromptOptions {
  maxSummaryWords?: number;
  maxSummaryTokens?: number;
  mode: 'in_prefix_append' | 'rolling_chunk' | 'server_compaction_bridge';
  chunkIndex?: number;
  totalChunks?: number;
}

/**
 * Generates the deterministic tail prompt appended at the end of an active
 * conversation so the entire preceding prefix hits the provider KV cache.
 */
export function buildCompactionTailPrompt(options: CompactionPromptOptions): string {
  const maxWords = options.maxSummaryWords ?? 600;
  const maxTokens = options.maxSummaryTokens ?? 800;

  const header =
    options.mode === 'server_compaction_bridge'
      ? `系统检测到服务端已完成上下文压缩。为了支持跨模型切换、本地持久化与可观测性，请把你当前掌握的全部重要上下文总结为不超过 ${maxWords} 字（约 ${maxTokens} tokens）的结构化明文摘要。`
      : options.mode === 'rolling_chunk'
      ? `请把以上这段历史对话（分段 ${options.chunkIndex ?? 1}/${options.totalChunks ?? 1}）中的全部重要内容压缩为不超过 ${maxWords} 字（约 ${maxTokens} tokens）的结构化摘要，以便与后续分段无缝合并。`
      : `请把你知道的本对话至今的全部重要内容总结为不超过 ${maxWords} 字（约 ${maxTokens} tokens）的结构化摘要，总结完成后系统将清空当前工作窗口并携带这份摘要继续对话。`;

  return [
    header,
    '',
    '请严格按以下 5 个分段输出（若某项为空写「无」），禁止编造未提及的事实，禁止伪造文档引用编号 [N]：',
    '### 1. 用户目标与硬性约束',
    '（核心任务、格式/语言要求、偏好设定）',
    '### 2. 已确认事实与结论',
    '（已达成共识的结论、关键问答结果、状态变更；如前后有修正，以最新结论为准）',
    '### 3. 关键标识符与定位信息',
    '（文件名、路径、函数/接口名、文档 ID、数字指标、日期、专有名词，方便后续按需回查工作区或数据库）',
    '### 4. 用户纠正与禁区',
    '（用户明确否定、要求避免或纠正过的内容）',
    '### 5. 未完成任务与下一步',
    '（待办事项、悬而未决的问题、当前推进到的步骤）',
    '',
    '提示：原始全量对话仍完整保存在数据库中，无需逐字抄录长文本，但务必保留可检索的关键线索。',
  ].join('\n');
}

export interface SummaryValidationResult {
  valid: boolean;
  reason?: string;
  normalizedText: string;
  estimatedTokens: number;
}

/**
 * Validates model-generated summary quality and bounds before committing an epoch.
 */
export function validateCompactionSummaryOutput(
  rawText: string,
  options: { maxSummaryTokens?: number; stopReason?: string } = {}
): SummaryValidationResult {
  const maxSummaryTokens = options.maxSummaryTokens ?? 1_500;
  const trimmed = rawText.trim();

  if (!trimmed || trimmed.length < 16) {
    return {
      valid: false,
      reason: 'Summary output is empty or too short.',
      normalizedText: trimmed,
      estimatedTokens: estimateTextTokensHeuristic(trimmed),
    };
  }

  if (options.stopReason === 'content_filter') {
    return {
      valid: false,
      reason: 'Summary generation was blocked by content filter.',
      normalizedText: trimmed,
      estimatedTokens: estimateTextTokensHeuristic(trimmed),
    };
  }

  const estimatedTokens = estimateTextTokensHeuristic(trimmed);
  if (estimatedTokens > maxSummaryTokens * 1.5) {
    // Hard safety cap so an overly verbose model cannot blow up the next epoch's Zone 2.
    const ratio = (maxSummaryTokens * 1.1) / estimatedTokens;
    const clipped = `${trimmed.slice(0, Math.max(64, Math.floor(trimmed.length * ratio))).trimEnd()}\n…[摘要超长已按上限截断，完整记录可调用 search_conversation_history 查询]`;
    return {
      valid: true,
      normalizedText: clipped,
      estimatedTokens: estimateTextTokensHeuristic(clipped),
    };
  }

  return {
    valid: true,
    normalizedText: trimmed,
    estimatedTokens,
  };
}

/**
 * Extracts the 5 structured sections from a markdown summary into a machine-readable
 * AgentMemorySnapshot payload (used when idle-TTL compaction exports long-term memory).
 */
export function parseStructuredMemoryFromSummary(
  summaryText: string
): AgentMemorySnapshot['structured'] {
  const sections: AgentMemorySnapshot['structured'] = {
    goalsAndConstraints: [],
    decisionsAndFacts: [],
    identifiersAndRefs: [],
    correctionsAndProhibitions: [],
    openTasks: [],
  };

  let currentKey: keyof AgentMemorySnapshot['structured'] | null = null;
  const lines = summaryText.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^#{1,4}\s*1[\.\s]|用户目标|目标与/.test(line)) {
      currentKey = 'goalsAndConstraints';
      continue;
    }
    if (/^#{1,4}\s*2[\.\s]|已确认事实|事实与结论/.test(line)) {
      currentKey = 'decisionsAndFacts';
      continue;
    }
    if (/^#{1,4}\s*3[\.\s]|关键标识符|定位信息/.test(line)) {
      currentKey = 'identifiersAndRefs';
      continue;
    }
    if (/^#{1,4}\s*4[\.\s]|用户纠正|禁区/.test(line)) {
      currentKey = 'correctionsAndProhibitions';
      continue;
    }
    if (/^#{1,4}\s*5[\.\s]|未完成任务|下一步/.test(line)) {
      currentKey = 'openTasks';
      continue;
    }

    const cleaned = line.replace(/^[-*•]\s*/, '').trim();
    if (!cleaned || cleaned === '无' || cleaned.toLowerCase() === 'none') continue;
    if (currentKey) {
      sections[currentKey].push(cleaned);
    } else {
      sections.decisionsAndFacts.push(cleaned);
    }
  }

  return sections;
}
