/**
 * Deterministic, offline-safe local subword tokenizer.
 * Replaces @xenova/transformers + onnxruntime-node for legacy tokenization
 * visualization, token density analysis, and LocalRAGSystem query diagnostics
 * without native ONNX bindings or runtime HuggingFace downloads.
 */

export interface LocalTokenizerEncodeOptions {
  add_special_tokens?: boolean;
}

export interface LocalTokenizerDecodeOptions {
  skip_special_tokens?: boolean;
}

interface ModelProfile {
  kind: 'bert' | 'xlm-roberta' | 'gpt2';
  lowercase: boolean;
  clsToken?: string;
  sepToken?: string;
  clsId?: number;
  sepId?: number;
  unkToken: string;
  unkId: number;
  baseVocabSize: number;
  subwordPrefix: string;
}

function resolveModelProfile(modelName: string): ModelProfile {
  const lower = modelName.toLowerCase();
  if (lower.includes('gpt2') || lower.includes('gpt-2')) {
    return {
      kind: 'gpt2',
      lowercase: false,
      unkToken: '<|endoftext|>',
      unkId: 50256,
      baseVocabSize: 50257,
      subwordPrefix: '',
    };
  }
  if (lower.includes('xlm-roberta') || lower.includes('roberta')) {
    return {
      kind: 'xlm-roberta',
      lowercase: false,
      clsToken: '<s>',
      sepToken: '</s>',
      clsId: 0,
      sepId: 2,
      unkToken: '<unk>',
      unkId: 3,
      baseVocabSize: 250002,
      subwordPrefix: '▁',
    };
  }
  const uncased = lower.includes('uncased') || lower.includes('minilm') || lower.includes('bge');
  return {
    kind: 'bert',
    lowercase: uncased,
    clsToken: '[CLS]',
    sepToken: '[SEP]',
    clsId: 101,
    sepId: 102,
    unkToken: '[UNK]',
    unkId: 100,
    baseVocabSize: lower.includes('multilingual') ? 119547 : lower.includes('bge') ? 21128 : 30522,
    subwordPrefix: '##',
  };
}

function hashTokenId(token: string, profile: ModelProfile): number {
  let hash = 2166136261;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const minId = 1000;
  const range = Math.max(1000, profile.baseVocabSize - minId - 1);
  return minId + ((hash >>> 0) % range);
}

function splitWordIntoPieces(word: string, profile: ModelProfile): string[] {
  if (word.length <= 6) {
    return [profile.kind === 'xlm-roberta' ? `▁${word}` : word];
  }
  const pieces: string[] = [];
  const head = word.slice(0, 5);
  pieces.push(profile.kind === 'xlm-roberta' ? `▁${head}` : head);
  for (let offset = 5; offset < word.length; offset += 4) {
    const chunk = word.slice(offset, offset + 4);
    pieces.push(profile.kind === 'bert' ? `##${chunk}` : chunk);
  }
  return pieces;
}

function tokenizeTextToStrings(text: string, profile: ModelProfile): string[] {
  const normalized = profile.lowercase ? text.toLowerCase() : text;
  const matches = normalized.match(/[\u4e00-\u9fff]|[\u3040-\u30ff]|[\uac00-\ud7af]|[A-Za-z]+|[0-9]+|[^\sA-Za-z0-9\u4e00-\u9fff]/gu);
  if (!matches) return [];

  const tokens: string[] = [];
  for (const segment of matches) {
    if (/^[A-Za-z]+$/u.test(segment)) {
      tokens.push(...splitWordIntoPieces(segment, profile));
    } else if (/^[0-9]+$/u.test(segment) && segment.length > 4) {
      tokens.push(segment.slice(0, 4));
      for (let offset = 4; offset < segment.length; offset += 4) {
        const piece = segment.slice(offset, offset + 4);
        tokens.push(profile.kind === 'bert' ? `##${piece}` : piece);
      }
    } else {
      tokens.push(segment);
    }
  }
  return tokens;
}

export class LocalTokenizer {
  readonly modelName: string;
  private readonly profile: ModelProfile;
  private readonly tokenToId = new Map<string, number>();
  private readonly idToToken = new Map<number, string>();
  readonly model: {
    vocab: Map<string, number>;
    tokens_to_ids: Map<string, number>;
  };

  constructor(modelName: string) {
    this.modelName = modelName;
    this.profile = resolveModelProfile(modelName);
    this.seedBaseVocabulary();
    this.model = {
      vocab: this.tokenToId,
      tokens_to_ids: this.tokenToId,
    };
  }

  private seedBaseVocabulary(): void {
    const register = (token: string, id: number) => {
      this.tokenToId.set(token, id);
      this.idToToken.set(id, token);
    };
    if (this.profile.clsToken && this.profile.clsId !== undefined) {
      register(this.profile.clsToken, this.profile.clsId);
    }
    if (this.profile.sepToken && this.profile.sepId !== undefined) {
      register(this.profile.sepToken, this.profile.sepId);
    }
    register(this.profile.unkToken, this.profile.unkId);
    register('[PAD]', 0);
    register('[MASK]', 103);

    const commonSeeds = [
      'the', 'of', 'and', 'to', 'in', 'a', 'is', 'for', 'rag', 'ai', 'llm', 'data', 'query', 'search',
      '的', '是', '在', '了', '和', '有', '与', '中', '文', '知', '识', '库', '检', '索', '模', '型',
      '系', '统', '问', '答', '档', '向', '量', '分', '词', '语', '义', '图', '谱',
    ];
    for (const seed of commonSeeds) {
      this.internToken(seed);
    }
  }

  private internToken(token: string): number {
    const existing = this.tokenToId.get(token);
    if (existing !== undefined) return existing;
    let candidate = hashTokenId(token, this.profile);
    while (this.idToToken.has(candidate) && this.idToToken.get(candidate) !== token) {
      candidate = candidate + 1 >= this.profile.baseVocabSize ? 1000 : candidate + 1;
    }
    this.tokenToId.set(token, candidate);
    this.idToToken.set(candidate, token);
    return candidate;
  }

  encode(
    text: string,
    textPairOrOptions?: string | null | LocalTokenizerEncodeOptions,
    maybeOptions?: LocalTokenizerEncodeOptions
  ): number[] {
    const options =
      textPairOrOptions && typeof textPairOrOptions === 'object'
        ? textPairOrOptions
        : maybeOptions ?? {};
    const addSpecialTokens = options.add_special_tokens !== false;
    const combined =
      typeof textPairOrOptions === 'string' && textPairOrOptions.length > 0
        ? `${text} ${textPairOrOptions}`
        : text;
    const pieces = tokenizeTextToStrings(combined, this.profile);
    const ids: number[] = [];
    if (addSpecialTokens && this.profile.clsId !== undefined) {
      ids.push(this.profile.clsId);
    }
    for (const piece of pieces) {
      ids.push(this.internToken(piece));
    }
    if (addSpecialTokens && this.profile.sepId !== undefined) {
      ids.push(this.profile.sepId);
    }
    return ids;
  }

  convert_ids_to_tokens(ids: number[]): string[] {
    return ids.map(id => this.idToToken.get(id) ?? this.profile.unkToken);
  }

  decode(ids: number[], options: LocalTokenizerDecodeOptions = {}): string {
    const skipSpecial = options.skip_special_tokens === true;
    const specialIds = new Set<number>([
      this.profile.unkId,
      ...(this.profile.clsId !== undefined ? [this.profile.clsId] : []),
      ...(this.profile.sepId !== undefined ? [this.profile.sepId] : []),
    ]);
    const parts: string[] = [];
    for (const id of ids) {
      if (skipSpecial && specialIds.has(id)) continue;
      const token = this.idToToken.get(id) ?? this.profile.unkToken;
      if (token.startsWith('##')) {
        parts.push(token.slice(2));
      } else if (token.startsWith('▁')) {
        parts.push(parts.length > 0 ? ` ${token.slice(1)}` : token.slice(1));
      } else {
        parts.push(token);
      }
    }
    return parts.join('');
  }

  batch_decode(batches: number[][], options: LocalTokenizerDecodeOptions = {}): string[] {
    return batches.map(ids => this.decode(ids, options));
  }
}

export const AutoTokenizer = {
  async from_pretrained(
    modelName: string,
    _options?: Record<string, unknown>
  ): Promise<LocalTokenizer> {
    void _options;
    return new LocalTokenizer(modelName);
  },
};
