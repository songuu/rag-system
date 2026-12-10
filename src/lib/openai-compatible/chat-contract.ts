import { REQUEST_LIMITS } from '../security/request-validation';

/** This service alias selects the server's Ask policy, never a provider model. */
export const CHAT_MODEL_ALIAS = 'rag';

export class ChatCompletionInputError extends Error {
  readonly param: string | null;
  readonly code: string;
  readonly status: number;

  constructor(
    message: string,
    param: string | null,
    code = 'unsupported_parameter',
    status = 422,
  ) {
    super(message);
    this.name = 'ChatCompletionInputError';
    this.param = param;
    this.code = code;
    this.status = status;
  }
}

export function parseChatCompletionRequest(raw: Record<string, unknown>): { question: string; stream:boolean } {
  if (Object.keys(raw).some(key => !['model', 'messages', 'stream', 'n'].includes(key))) {
    throw new ChatCompletionInputError('Only model, messages, stream and n are supported.', null);
  }
  if (raw.model !== CHAT_MODEL_ALIAS) {
    throw new ChatCompletionInputError('Use the service model alias rag.', 'model', 'model_not_found', 404);
  }
  if (raw.stream !== undefined && typeof raw.stream !== 'boolean') {
    throw new ChatCompletionInputError('Stream must be a boolean or omitted.', 'stream');
  }
  if (raw.n !== undefined && raw.n !== 1) {
    throw new ChatCompletionInputError('Only one completion is supported.', 'n');
  }
  if (!Array.isArray(raw.messages) || raw.messages.length !== 1) {
    throw new ChatCompletionInputError('Provide exactly one user text message.', 'messages');
  }
  const message: unknown = raw.messages[0];
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new ChatCompletionInputError('Provide exactly one user text message.', 'messages');
  }
  const item = message as Record<string, unknown>;
  if (Object.keys(item).some(key => !['role', 'content'].includes(key))
    || item.role !== 'user' || typeof item.content !== 'string'
    || !item.content.trim() || item.content.length > REQUEST_LIMITS.questionCharacters) {
    throw new ChatCompletionInputError('The user message must contain 1 to 8000 characters of text and only role and content.', 'messages');
  }
  return { question: item.content.trim(), stream:raw.stream===true };
}

export function createChatCompletion(requestId: string, answer: string, created = Math.floor(Date.now() / 1000)) {
  // Native Ask does not guarantee token counts. Missing usage must stay absent.
  return {
    id: `chatcmpl-${requestId}`,
    object: 'chat.completion' as const,
    created,
    model: CHAT_MODEL_ALIAS,
    choices: [{ index: 0, message: { role: 'assistant' as const, content: answer }, finish_reason: 'stop' as const, logprobs: null }],
  };
}
