import type { ConversationMessage } from '@/lib/indexeddb';
import type { ChatQueryAnalysis } from '@/lib/rag/chat-types';

export const ASK_SLOW_HINT_MS = 8_000;
export const ANSWER_DRAFT_RENDER_MS = 40;

export interface AnswerDraft {
  controller: AbortController;
  signal: AbortSignal;
  historyRevision: number;
  partition: string;
  text: string;
  timer: number | null;
}

export interface Message extends ConversationMessage {
  retryStatus?: 'failed' | 'retrying';
}

export type ModelWarmupIdentity = Readonly<{
  provider: string | undefined;
  model: string;
  embeddingModel: string;
  attempt: number;
}>;

export type ConversationHistoryMessage = { role: 'user' | 'assistant'; content: string };

export interface ToastItem {
  id: string;
  message: string;
  type: 'success' | 'error' | 'warning' | 'info';
}

export interface CanonicalCreateAgentQueryAnalysis extends ChatQueryAnalysis {
  analysisMode: 'canonical-create-agent';
}

export function appendCompletedTurn(
  history: ConversationHistoryMessage[],
  question: string,
  answer: string
): ConversationHistoryMessage[] {
  // Keep whole turns: truncation could change meaning or leave a misleading answer.
  if (!question.trim() || !answer.trim() || question.length > 1000 || answer.length > 1000) return [];
  const next: ConversationHistoryMessage[] = [
    ...history,
    { role: 'user', content: question },
    { role: 'assistant', content: answer },
  ];
  while (next.length > 8 || next.reduce((sum, item) => sum + item.content.length, 0) > 6000) {
    next.splice(0, 2);
  }
  return next;
}

export function isCanonicalCreateAgentQueryAnalysis(
  value: unknown
): value is CanonicalCreateAgentQueryAnalysis {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as Record<string, unknown>).analysisMode === 'canonical-create-agent'
  );
}

/**
 * Safely extracts displayable text from heterogeneous API/LangChain answer payloads
 * without passing raw objects into React components.
 */
export function safeAnswerString(answer: unknown): string {
  if (typeof answer === 'string') {
    return answer;
  }
  if (answer == null) {
    return '';
  }
  if (typeof answer === 'object' && 'content' in answer) {
    const content = answer.content;
    if (typeof content === 'string') {
      return content;
    }
    if (Array.isArray(content)) {
      return content
        .map(item => (typeof item === 'string' ? item : (item?.text || '')))
        .join('');
    }
  }
  try {
    return JSON.stringify(answer);
  } catch {
    return String(answer);
  }
}
