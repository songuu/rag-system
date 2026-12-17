import { randomUUID } from 'node:crypto';
import type { PostgresQueryClient } from '@/lib/postgres/client';
import {
  ContextCompressionError,
  type AgentMemorySnapshot,
  type CanonicalRole,
  type CompactionEpochRecord,
  type CompressionSessionRecord,
  type ContextEventRecord,
  type ConversationScope,
  type HistorySearchHit,
  type HistorySearchResult,
  type RequestTelemetryRecord,
  type StoredTranscriptMessage,
} from './types';
import { estimateTextTokensHeuristic } from './token-budget';

export interface AppendMessagesInput {
  scope: ConversationScope;
  expectedRevision: number;
  messages: Array<Omit<StoredTranscriptMessage, 'seq'>>;
  sessionPatch?: Partial<
    Pick<
      CompressionSessionRecord,
      | 'profileId'
      | 'modelProvider'
      | 'modelName'
      | 'dialect'
      | 'prefixFingerprint'
      | 'toolSchemaHash'
      | 'lastProviderPromptTokens'
      | 'lastProviderCompletionTokens'
      | 'lastProviderCachedTokens'
      | 'lastProviderCoveredSeq'
      | 'lastProviderResponseId'
      | 'providerCompactionSeen'
      | 'emaTokenCalibration'
      | 'emaSampleCount'
      | 'lastProviderCallAt'
      | 'estimatedCacheExpiresAt'
      | 'idleCompactionState'
      | 'idleLeaseOwner'
      | 'idleLeaseExpiresAt'
    >
  >;
  totalsDelta?: Partial<CompressionSessionRecord['totals']>;
}

export interface CommitCompactionInput {
  scope: ConversationScope;
  expectedRevision: number;
  epoch: CompactionEpochRecord;
  nextActiveSummary: string | null;
  nextActiveWindowStartSeq: number;
  /** Optional new profile when failover rolling compaction switched models. */
  nextProfile?: {
    profileId: string;
    modelProvider: string;
    modelName: string;
    dialect: CompressionSessionRecord['dialect'];
  };
  memorySnapshot?: AgentMemorySnapshot;
  totalsDelta?: Partial<CompressionSessionRecord['totals']>;
  now?: number;
}

export interface HistorySearchQuery {
  scope: ConversationScope;
  query: string;
  limit?: number;
  role?: CanonicalRole;
  beforeSeq?: number;
  aroundSeq?: number;
  windowSize?: number;
  maxOutputTokens?: number;
}

export interface ContextCompressionStore {
  createSession(input: {
    scope: ConversationScope;
    profileId: string;
    profileOverrides?: CompressionSessionRecord['profileOverrides'];
    modelProvider: string;
    modelName: string;
    dialect: CompressionSessionRecord['dialect'];
    systemPrompt: string;
    now?: number;
  }): Promise<CompressionSessionRecord>;

  getSession(scope: ConversationScope): Promise<CompressionSessionRecord | null>;
  listSessions(filter?: Partial<Pick<ConversationScope, 'tenantId' | 'corpusId' | 'actorId'>>): Promise<CompressionSessionRecord[]>;
  deleteSession(scope: ConversationScope): Promise<boolean>;

  /** Returns FULL immutable raw transcript (all epochs, ordered by `seq ASC`). */
  getFullTranscript(scope: ConversationScope): Promise<StoredTranscriptMessage[]>;
  /** Lightweight O(1) transcript count & latest seq (avoids cloning full archived history on every turn). */
  getTranscriptStats(scope: ConversationScope): Promise<{ count: number; lastSeq: number }>;
  /** Returns only messages in the active working window (`seq >= session.activeWindowStartSeq`). */
  getActiveWindowMessages(scope: ConversationScope): Promise<StoredTranscriptMessage[]>;

  appendMessages(input: AppendMessagesInput): Promise<{
    session: CompressionSessionRecord;
    appended: StoredTranscriptMessage[];
  }>;

  commitCompactionEpoch(input: CommitCompactionInput): Promise<{
    session: CompressionSessionRecord;
    epoch: CompactionEpochRecord;
  }>;

  listEpochs(scope: ConversationScope): Promise<CompactionEpochRecord[]>;
  listMemorySnapshots(scope: ConversationScope): Promise<AgentMemorySnapshot[]>;

  recordRequestTelemetry?(scope: ConversationScope, record: RequestTelemetryRecord): Promise<void>;
  listRequestTelemetry?(scope: ConversationScope): Promise<RequestTelemetryRecord[]>;
  listAllRequestTelemetry?(
    filter?: Partial<Pick<ConversationScope, 'tenantId' | 'corpusId' | 'actorId'>>
  ): Promise<RequestTelemetryRecord[]>;

  recordContextEvent?(scope: ConversationScope, event: ContextEventRecord): Promise<void>;
  listContextEvents?(scope: ConversationScope): Promise<ContextEventRecord[]>;
  listAllContextEvents?(
    filter?: Partial<Pick<ConversationScope, 'tenantId' | 'corpusId' | 'actorId'>>
  ): Promise<ContextEventRecord[]>;
  listAllEpochs?(
    filter?: Partial<Pick<ConversationScope, 'tenantId' | 'corpusId' | 'actorId'>>
  ): Promise<CompactionEpochRecord[]>;

  searchHistory(input: HistorySearchQuery): Promise<HistorySearchResult>;

  /** Idle TTL Worker lease management. */
  claimIdleCompactionCandidates(input: {
    now: number;
    leaseOwner: string;
    leaseDurationMs: number;
    idleQuietWindowMs: number;
    preExpiryLeadWindowMs: number;
    minMessages: number;
    minTokens: number;
    batchSize: number;
  }): Promise<CompressionSessionRecord[]>;

  releaseIdleLease(input: {
    scope: ConversationScope;
    leaseOwner: string;
    nextState: CompressionSessionRecord['idleCompactionState'];
    now?: number;
  }): Promise<void>;

  /** Executes a serialized critical section per conversation to prevent concurrent interleaving. */
  withConversationLock<T>(scope: ConversationScope, work: () => Promise<T>): Promise<T>;
}

export function scopeKey(scope: ConversationScope): string {
  return `${scope.tenantId}::${scope.corpusId}::${scope.actorId}::${scope.conversationId}`;
}

export function validateConversationId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value)
  ) {
    throw new ContextCompressionError(
      'INVALID_SESSION_ID',
      'Invalid conversationId format.',
      { status: 400 }
    );
  }
}

/**
 * In-memory transactional store enforcing EVERY production invariant:
 * - Strictly append-only `messages` transcript (compression NEVER removes raw messages).
 * - Optimistic CAS (`expectedRevision`) with `CAS_CONFLICT` on concurrent writes.
 * - Per-conversation async mutex lock.
 * - Full-text + CJK-friendly substring search with `aroundSeq` window expansion.
 * - Deep cloning on read/write boundaries so callers cannot accidentally mutate stored state.
 */
export class InMemoryContextCompressionStore implements ContextCompressionStore {
  private readonly sessions = new Map<string, CompressionSessionRecord>();
  private readonly transcripts = new Map<string, StoredTranscriptMessage[]>();
  private readonly epochs = new Map<string, CompactionEpochRecord[]>();
  private readonly memories = new Map<string, AgentMemorySnapshot[]>();
  private readonly requestTelemetry = new Map<string, RequestTelemetryRecord[]>();
  private readonly contextEvents = new Map<string, ContextEventRecord[]>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly maxTelemetryPerSession = 240;
  private readonly maxEventsPerSession = 200;

  async createSession(input: {
    scope: ConversationScope;
    profileId: string;
    profileOverrides?: CompressionSessionRecord['profileOverrides'];
    modelProvider: string;
    modelName: string;
    dialect: CompressionSessionRecord['dialect'];
    systemPrompt: string;
    now?: number;
  }): Promise<CompressionSessionRecord> {
    validateConversationId(input.scope.conversationId);
    const key = scopeKey(input.scope);
    const now = input.now ?? Date.now();
    const record: CompressionSessionRecord = {
      scope: { ...input.scope },
      activeEpochSeq: 1,
      revision: 1,
      profileId: input.profileId,
      ...(input.profileOverrides ? { profileOverrides: clone(input.profileOverrides) } : {}),
      modelProvider: input.modelProvider,
      modelName: input.modelName,
      dialect: input.dialect,
      systemPrompt: input.systemPrompt,
      activeSummary: null,
      activeWindowStartSeq: 1,
      prefixFingerprint: null,
      toolSchemaHash: null,
      lastProviderPromptTokens: null,
      lastProviderCompletionTokens: null,
      lastProviderCachedTokens: null,
      lastProviderCoveredSeq: 0,
      lastProviderResponseId: null,
      providerCompactionSeen: false,
      emaTokenCalibration: 1.0,
      emaSampleCount: 0,
      lastProviderCallAt: null,
      estimatedCacheExpiresAt: null,
      idleCompactionState: 'idle',
      idleLeaseOwner: null,
      idleLeaseExpiresAt: null,
      totals: {
        providerCalls: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        costMicroUsd: 0,
        compactionsCompleted: 0,
        compactionsDegraded: 0,
        prefixDriftCount: 0,
        historyRecalls: 0,
      },
      createdAt: now,
      updatedAt: now,
    };

    this.sessions.set(key, clone(record));
    this.transcripts.set(key, []);
    this.epochs.set(key, []);
    this.memories.set(key, []);
    this.requestTelemetry.set(key, []);
    this.contextEvents.set(key, []);
    return clone(record);
  }

  async getSession(scope: ConversationScope): Promise<CompressionSessionRecord | null> {
    const record = this.sessions.get(scopeKey(scope));
    return record ? clone(record) : null;
  }

  async listSessions(
    filter?: Partial<Pick<ConversationScope, 'tenantId' | 'corpusId' | 'actorId'>>
  ): Promise<CompressionSessionRecord[]> {
    const rows: CompressionSessionRecord[] = [];
    for (const session of this.sessions.values()) {
      if (filter?.tenantId && session.scope.tenantId !== filter.tenantId) continue;
      if (filter?.corpusId && session.scope.corpusId !== filter.corpusId) continue;
      if (filter?.actorId && session.scope.actorId !== filter.actorId) continue;
      rows.push(clone(session));
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async deleteSession(scope: ConversationScope): Promise<boolean> {
    const key = scopeKey(scope);
    const existed = this.sessions.delete(key);
    this.transcripts.delete(key);
    this.epochs.delete(key);
    this.memories.delete(key);
    this.requestTelemetry.delete(key);
    this.contextEvents.delete(key);
    return existed;
  }

  async getFullTranscript(scope: ConversationScope): Promise<StoredTranscriptMessage[]> {
    return clone(this.transcripts.get(scopeKey(scope)) ?? []);
  }

  async getTranscriptStats(scope: ConversationScope): Promise<{ count: number; lastSeq: number }> {
    const list = this.transcripts.get(scopeKey(scope)) ?? [];
    return {
      count: list.length,
      lastSeq: list.length > 0 ? list[list.length - 1].seq : 0,
    };
  }

  async getActiveWindowMessages(scope: ConversationScope): Promise<StoredTranscriptMessage[]> {
    const key = scopeKey(scope);
    const session = this.sessions.get(key);
    if (!session) return [];
    const all = this.transcripts.get(key) ?? [];
    // Messages are strictly append-only with monotonic seq = index + 1; slice directly in O(activeWindow).
    const startIdx = Math.max(0, session.activeWindowStartSeq - 1);
    if (startIdx >= all.length) return [];
    const slice = all[startIdx]?.seq === session.activeWindowStartSeq
      ? all.slice(startIdx)
      : all.filter(m => m.seq >= session.activeWindowStartSeq);
    return clone(slice);
  }

  async appendMessages(input: AppendMessagesInput): Promise<{
    session: CompressionSessionRecord;
    appended: StoredTranscriptMessage[];
  }> {
    const key = scopeKey(input.scope);
    const current = this.sessions.get(key);
    if (!current) {
      throw new ContextCompressionError('SESSION_NOT_FOUND', 'Conversation session not found.', {
        status: 404,
      });
    }
    if (current.revision !== input.expectedRevision) {
      throw new ContextCompressionError(
        'CAS_CONFLICT',
        `Revision mismatch: expected ${input.expectedRevision}, actual ${current.revision}.`,
        { status: 409, retryable: true }
      );
    }

    const transcript = this.transcripts.get(key) ?? [];
    let nextSeq = transcript.length > 0 ? transcript[transcript.length - 1].seq + 1 : 1;
    const appended: StoredTranscriptMessage[] = input.messages.map(item => {
      const stored: StoredTranscriptMessage = {
        ...clone(item),
        seq: nextSeq,
      };
      nextSeq += 1;
      return stored;
    });

    // Strictly append-only write: never mutate or drop prior entries.
    transcript.push(...appended);
    this.transcripts.set(key, transcript);

    const now = Date.now();
    const updated: CompressionSessionRecord = {
      ...clone(current),
      ...(input.sessionPatch ? clone(input.sessionPatch) : {}),
      revision: current.revision + 1,
      updatedAt: now,
      totals: applyTotalsDelta(current.totals, input.totalsDelta),
    };
    this.sessions.set(key, updated);

    return {
      session: clone(updated),
      appended: clone(appended),
    };
  }

  async commitCompactionEpoch(input: CommitCompactionInput): Promise<{
    session: CompressionSessionRecord;
    epoch: CompactionEpochRecord;
  }> {
    const key = scopeKey(input.scope);
    const current = this.sessions.get(key);
    if (!current) {
      throw new ContextCompressionError('SESSION_NOT_FOUND', 'Conversation session not found.', {
        status: 404,
      });
    }
    if (current.revision !== input.expectedRevision) {
      throw new ContextCompressionError(
        'CAS_CONFLICT',
        `Compaction CAS conflict: expected revision ${input.expectedRevision}, actual ${current.revision}.`,
        { status: 409, retryable: true }
      );
    }

    const epochList = this.epochs.get(key) ?? [];
    // Idempotency guard: if this exact idempotencyKey already committed, return existing.
    const existing = epochList.find(e => e.idempotencyKey === input.epoch.idempotencyKey);
    if (existing) {
      return { session: clone(current), epoch: clone(existing) };
    }

    const storedEpoch = clone(input.epoch);
    epochList.push(storedEpoch);
    this.epochs.set(key, epochList);

    if (input.memorySnapshot) {
      const memList = this.memories.get(key) ?? [];
      memList.push(clone(input.memorySnapshot));
      this.memories.set(key, memList);
    }

    const now = input.now ?? Date.now();
    const updated: CompressionSessionRecord = {
      ...clone(current),
      activeEpochSeq: current.activeEpochSeq + 1,
      revision: current.revision + 1,
      activeSummary: input.nextActiveSummary,
      activeWindowStartSeq: input.nextActiveWindowStartSeq,
      ...(input.nextProfile ? { ...input.nextProfile, profileOverrides: undefined } : {}),
      // Reset per-epoch provider prompt anchor because the working window changed to a new epoch!
      prefixFingerprint: null,
      lastProviderPromptTokens: null,
      lastProviderCompletionTokens: null,
      lastProviderCachedTokens: null,
      lastProviderCoveredSeq: Math.max(0, input.nextActiveWindowStartSeq - 1),
      lastProviderResponseId: null,
      providerCompactionSeen: false,
      idleCompactionState:
        input.epoch.triggerReason === 'idle_cache_ttl' ? 'compacted' : 'idle',
      idleLeaseOwner: null,
      idleLeaseExpiresAt: null,
      totals: applyTotalsDelta(current.totals, {
        ...input.totalsDelta,
        compactionsCompleted:
          (input.totalsDelta?.compactionsCompleted ?? 0)
          + (input.epoch.status === 'completed' ? 1 : 0),
        compactionsDegraded:
          (input.totalsDelta?.compactionsDegraded ?? 0)
          + (input.epoch.status === 'degraded_truncated' ? 1 : 0),
      }),
      updatedAt: now,
    };

    this.sessions.set(key, updated);
    return { session: clone(updated), epoch: clone(storedEpoch) };
  }

  async listEpochs(scope: ConversationScope): Promise<CompactionEpochRecord[]> {
    return clone(this.epochs.get(scopeKey(scope)) ?? []);
  }

  async listMemorySnapshots(scope: ConversationScope): Promise<AgentMemorySnapshot[]> {
    return clone(this.memories.get(scopeKey(scope)) ?? []);
  }

  async recordRequestTelemetry(
    scope: ConversationScope,
    record: RequestTelemetryRecord
  ): Promise<void> {
    const key = scopeKey(scope);
    const list = this.requestTelemetry.get(key) ?? [];
    if (list.length >= this.maxTelemetryPerSession) list.shift();
    list.push(clone(record));
    this.requestTelemetry.set(key, list);
  }

  async listRequestTelemetry(scope: ConversationScope): Promise<RequestTelemetryRecord[]> {
    return clone(this.requestTelemetry.get(scopeKey(scope)) ?? []);
  }

  async listAllRequestTelemetry(
    filter?: Partial<Pick<ConversationScope, 'tenantId' | 'corpusId' | 'actorId'>>
  ): Promise<RequestTelemetryRecord[]> {
    const out: RequestTelemetryRecord[] = [];
    for (const [key, session] of this.sessions.entries()) {
      if (filter?.tenantId && session.scope.tenantId !== filter.tenantId) continue;
      if (filter?.corpusId && session.scope.corpusId !== filter.corpusId) continue;
      if (filter?.actorId && session.scope.actorId !== filter.actorId) continue;
      const items = this.requestTelemetry.get(key);
      if (items) out.push(...clone(items));
    }
    return out.sort((a, b) => a.timestamp - b.timestamp);
  }

  async recordContextEvent(scope: ConversationScope, event: ContextEventRecord): Promise<void> {
    const key = scopeKey(scope);
    const list = this.contextEvents.get(key) ?? [];
    if (list.length >= this.maxEventsPerSession) list.shift();
    list.push(clone(event));
    this.contextEvents.set(key, list);
  }

  async listContextEvents(scope: ConversationScope): Promise<ContextEventRecord[]> {
    return clone(this.contextEvents.get(scopeKey(scope)) ?? []);
  }

  async listAllContextEvents(
    filter?: Partial<Pick<ConversationScope, 'tenantId' | 'corpusId' | 'actorId'>>
  ): Promise<ContextEventRecord[]> {
    const out: ContextEventRecord[] = [];
    for (const [key, session] of this.sessions.entries()) {
      if (filter?.tenantId && session.scope.tenantId !== filter.tenantId) continue;
      if (filter?.corpusId && session.scope.corpusId !== filter.corpusId) continue;
      if (filter?.actorId && session.scope.actorId !== filter.actorId) continue;
      const items = this.contextEvents.get(key);
      if (items) out.push(...clone(items));
    }
    return out.sort((a, b) => b.timestamp - a.timestamp);
  }

  async listAllEpochs(
    filter?: Partial<Pick<ConversationScope, 'tenantId' | 'corpusId' | 'actorId'>>
  ): Promise<CompactionEpochRecord[]> {
    const out: CompactionEpochRecord[] = [];
    for (const [key, session] of this.sessions.entries()) {
      if (filter?.tenantId && session.scope.tenantId !== filter.tenantId) continue;
      if (filter?.corpusId && session.scope.corpusId !== filter.corpusId) continue;
      if (filter?.actorId && session.scope.actorId !== filter.actorId) continue;
      const items = this.epochs.get(key);
      if (items) out.push(...clone(items));
    }
    return out;
  }

  async searchHistory(input: HistorySearchQuery): Promise<HistorySearchResult> {
    const key = scopeKey(input.scope);
    const all = this.transcripts.get(key) ?? [];
    const limit = Math.min(20, Math.max(1, input.limit ?? 5));
    const maxOutputTokens = Math.max(120, input.maxOutputTokens ?? 1_200);

    // Optional context window lookup around a specific seq (for zooming into a hit).
    let contextWindow: HistorySearchResult['contextWindow'];
    if (input.aroundSeq !== undefined && Number.isSafeInteger(input.aroundSeq)) {
      const radius = Math.min(5, Math.max(1, input.windowSize ?? 2));
      const slice = all.filter(
        m => m.seq >= input.aroundSeq! - radius && m.seq <= input.aroundSeq! + radius
      );
      contextWindow = slice.map(m => ({
        seq: m.seq,
        role: m.role,
        content: m.content.slice(0, 1200),
        createdAt: m.createdAt,
      }));
    }

    const queryText = input.query.trim();
    const terms = extractSearchTerms(queryText);

    const scored: HistorySearchHit[] = [];
    for (const msg of all) {
      if (input.role && msg.role !== input.role) continue;
      if (input.beforeSeq !== undefined && msg.seq >= input.beforeSeq) continue;

      const searchable = [msg.content, msg.toolName ?? ''].join(' ');
      const score = scoreMessageMatch(searchable, queryText, terms);
      if (score <= 0) continue;

      scored.push({
        seq: msg.seq,
        epochSeq: msg.epochSeq,
        role: msg.role,
        turnGroupId: msg.turnGroupId,
        snippet: extractRelevantSnippet(msg.content, queryText, terms, 320),
        score,
        createdAt: msg.createdAt,
        ...(msg.toolName ? { toolName: msg.toolName } : {}),
      });
    }

    scored.sort((a, b) => b.score - a.score || b.seq - a.seq);

    const hits: HistorySearchHit[] = [];
    let usedTokens = 0;
    let truncatedForBudget = false;

    for (const hit of scored) {
      if (hits.length >= limit) {
        truncatedForBudget = scored.length > hits.length;
        break;
      }
      const hitTokens = estimateTextTokensHeuristic(hit.snippet) + 16;
      if (hits.length > 0 && usedTokens + hitTokens > maxOutputTokens) {
        truncatedForBudget = true;
        break;
      }
      hits.push(hit);
      usedTokens += hitTokens;
    }

    return {
      query: input.query,
      totalMatched: scored.length,
      returnedCount: hits.length,
      truncatedForBudget,
      hits,
      ...(contextWindow ? { contextWindow } : {}),
    };
  }

  async claimIdleCompactionCandidates(input: {
    now: number;
    leaseOwner: string;
    leaseDurationMs: number;
    idleQuietWindowMs: number;
    preExpiryLeadWindowMs: number;
    minMessages: number;
    minTokens: number;
    batchSize: number;
  }): Promise<CompressionSessionRecord[]> {
    const claimed: CompressionSessionRecord[] = [];

    for (const [key, session] of this.sessions.entries()) {
      if (claimed.length >= input.batchSize) break;
      if (session.lastProviderCallAt === null || session.estimatedCacheExpiresAt === null) {
        continue;
      }

      const leaseActive =
        session.idleCompactionState === 'leased'
        && session.idleLeaseExpiresAt !== null
        && session.idleLeaseExpiresAt > input.now;
      if (leaseActive) continue;
      if (session.idleCompactionState === 'compacted') continue;

      const idleDurationMs = input.now - session.lastProviderCallAt;
      const timeUntilExpiryMs = session.estimatedCacheExpiresAt - input.now;

      // Must be quiet long enough AND approaching cache expiry (while cache is still hot!).
      if (idleDurationMs < input.idleQuietWindowMs) continue;
      if (timeUntilExpiryMs > input.preExpiryLeadWindowMs || timeUntilExpiryMs <= 0) continue;

      const activeMsgs = (this.transcripts.get(key) ?? []).filter(
        m => m.seq >= session.activeWindowStartSeq
      );
      if (activeMsgs.length < input.minMessages) continue;

      const activeTokens =
        session.lastProviderPromptTokens
        ?? activeMsgs.reduce((sum, m) => sum + m.estimatedTokens, 0);
      if (activeTokens < input.minTokens) continue;

      session.idleCompactionState = 'leased';
      session.idleLeaseOwner = input.leaseOwner;
      session.idleLeaseExpiresAt = input.now + input.leaseDurationMs;
      session.updatedAt = input.now;
      claimed.push(clone(session));
    }

    return claimed;
  }

  async releaseIdleLease(input: {
    scope: ConversationScope;
    leaseOwner: string;
    nextState: CompressionSessionRecord['idleCompactionState'];
    now?: number;
  }): Promise<void> {
    const session = this.sessions.get(scopeKey(input.scope));
    if (!session) return;
    if (session.idleLeaseOwner !== input.leaseOwner) return;
    session.idleCompactionState = input.nextState;
    session.idleLeaseOwner = null;
    session.idleLeaseExpiresAt = null;
    session.updatedAt = input.now ?? Date.now();
  }

  async withConversationLock<T>(scope: ConversationScope, work: () => Promise<T>): Promise<T> {
    const key = scopeKey(scope);
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(key, tail);

    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.locks.get(key) === tail) {
        this.locks.delete(key);
      }
    }
  }
}

/**
 * PostgreSQL-backed store adapter matching `rag-nextjs` enterprise PG conventions:
 * - Parameterized SQL (`$1, $2...`), strict tenant/corpus/actor/conversation scoping
 * - `pg_advisory_xact_lock` + CAS `WHERE revision = $expected`
 * - Strictly append-only `conversation_messages` (INSERT-only, never UPDATE/DELETE)
 * - Ready to connect to Migration `0058_conversation_context_compression.sql` without
 *   changing a single line of orchestrator or compactor code.
 */
export class PostgresContextCompressionStore implements ContextCompressionStore {
  private readonly db: PostgresQueryClient;

  constructor(db: PostgresQueryClient) {
    this.db = db;
  }

  private async runTx<T>(
    operation: string,
    work: (tx: PostgresQueryClient) => Promise<T>
  ): Promise<T> {
    if (this.db.withTransaction) {
      return this.db.withTransaction(operation, work);
    }
    return work(this.db);
  }

  async createSession(input: {
    scope: ConversationScope;
    profileId: string;
    profileOverrides?: CompressionSessionRecord['profileOverrides'];
    modelProvider: string;
    modelName: string;
    dialect: CompressionSessionRecord['dialect'];
    systemPrompt: string;
    now?: number;
  }): Promise<CompressionSessionRecord> {
    validateConversationId(input.scope.conversationId);
    const now = input.now ?? Date.now();
    const res = await this.db.query<Record<string, unknown>>(
      `insert into public.conversation_sessions (
        tenant_id, corpus_id, actor_id, conversation_id,
        active_epoch_seq, revision, profile_id, model_provider, model_name, dialect,
        system_prompt, active_summary, active_window_start_seq,
        ema_token_calibration, ema_sample_count, idle_compaction_state,
        totals_json, created_at, updated_at
      ) values (
        $1, $2, $3, $4,
        1, 1, $5, $6, $7, $8,
        $9, null, 1,
        1.0, 0, 'idle',
        $10::jsonb, to_timestamp($11 / 1000.0), to_timestamp($11 / 1000.0)
      ) returning *`,
      [
        input.scope.tenantId,
        input.scope.corpusId,
        input.scope.actorId,
        input.scope.conversationId,
        input.profileId,
        input.modelProvider,
        input.modelName,
        input.dialect,
        input.systemPrompt,
        JSON.stringify({
          providerCalls: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          costMicroUsd: 0,
          compactionsCompleted: 0,
          compactionsDegraded: 0,
          prefixDriftCount: 0,
          historyRecalls: 0,
        }),
        now,
      ]
    );
    return mapPgSessionRow(res.rows[0]);
  }

  async getSession(scope: ConversationScope): Promise<CompressionSessionRecord | null> {
    const res = await this.db.query<Record<string, unknown>>(
      `select * from public.conversation_sessions
       where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4`,
      [scope.tenantId, scope.corpusId, scope.actorId, scope.conversationId]
    );
    return res.rows[0] ? mapPgSessionRow(res.rows[0]) : null;
  }

  async listSessions(
    filter?: Partial<Pick<ConversationScope, 'tenantId' | 'corpusId' | 'actorId'>>
  ): Promise<CompressionSessionRecord[]> {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (filter?.tenantId) {
      values.push(filter.tenantId);
      clauses.push(`tenant_id = $${values.length}`);
    }
    if (filter?.corpusId) {
      values.push(filter.corpusId);
      clauses.push(`corpus_id = $${values.length}`);
    }
    if (filter?.actorId) {
      values.push(filter.actorId);
      clauses.push(`actor_id = $${values.length}`);
    }
    const where = clauses.length > 0 ? `where ${clauses.join(' and ')}` : '';
    const res = await this.db.query<Record<string, unknown>>(
      `select * from public.conversation_sessions ${where} order by updated_at desc limit 100`,
      values
    );
    return res.rows.map(mapPgSessionRow);
  }

  async deleteSession(scope: ConversationScope): Promise<boolean> {
    const res = await this.db.query(
      `delete from public.conversation_sessions
       where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4`,
      [scope.tenantId, scope.corpusId, scope.actorId, scope.conversationId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async getFullTranscript(scope: ConversationScope): Promise<StoredTranscriptMessage[]> {
    const res = await this.db.query<Record<string, unknown>>(
      `select * from public.conversation_messages
       where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
       order by message_seq asc`,
      [scope.tenantId, scope.corpusId, scope.actorId, scope.conversationId]
    );
    return res.rows.map(mapPgMessageRow);
  }

  async getTranscriptStats(scope: ConversationScope): Promise<{ count: number; lastSeq: number }> {
    const res = await this.db.query<{ total_count: string | number; max_seq: string | number | null }>(
      `select count(*) as total_count, coalesce(max(message_seq), 0) as max_seq
       from public.conversation_messages
       where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4`,
      [scope.tenantId, scope.corpusId, scope.actorId, scope.conversationId]
    );
    return {
      count: Number(res.rows[0]?.total_count ?? 0),
      lastSeq: Number(res.rows[0]?.max_seq ?? 0),
    };
  }

  async getActiveWindowMessages(scope: ConversationScope): Promise<StoredTranscriptMessage[]> {
    const res = await this.db.query<Record<string, unknown>>(
      `select m.* from public.conversation_messages m
       join public.conversation_sessions s
         on s.tenant_id = m.tenant_id
        and s.corpus_id = m.corpus_id
        and s.actor_id = m.actor_id
        and s.conversation_id = m.conversation_id
       where m.tenant_id = $1 and m.corpus_id = $2 and m.actor_id = $3 and m.conversation_id = $4
         and m.message_seq >= s.active_window_start_seq
       order by m.message_seq asc`,
      [scope.tenantId, scope.corpusId, scope.actorId, scope.conversationId]
    );
    return res.rows.map(mapPgMessageRow);
  }

  async appendMessages(input: AppendMessagesInput): Promise<{
    session: CompressionSessionRecord;
    appended: StoredTranscriptMessage[];
  }> {
    return this.runTx('context_compression_append_messages', async tx => {
      await tx.query(
        `select pg_advisory_xact_lock(hashtext('rag-context-compression'), hashtext($1))`,
        [scopeKey(input.scope)]
      );

      const headRes = await tx.query<Record<string, unknown>>(
        `select * from public.conversation_sessions
         where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
         for update`,
        [
          input.scope.tenantId,
          input.scope.corpusId,
          input.scope.actorId,
          input.scope.conversationId,
        ]
      );
      if (!headRes.rows[0]) {
        throw new ContextCompressionError('SESSION_NOT_FOUND', 'Conversation session not found.', {
          status: 404,
        });
      }
      const current = mapPgSessionRow(headRes.rows[0]);
      if (current.revision !== input.expectedRevision) {
        throw new ContextCompressionError('CAS_CONFLICT', 'Conversation revision conflict.', {
          status: 409,
          retryable: true,
        });
      }

      const seqRes = await tx.query<{ max_seq: string | number | null }>(
        `select coalesce(max(message_seq), 0) as max_seq from public.conversation_messages
         where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4`,
        [
          input.scope.tenantId,
          input.scope.corpusId,
          input.scope.actorId,
          input.scope.conversationId,
        ]
      );
      let nextSeq = Number(seqRes.rows[0]?.max_seq ?? 0) + 1;
      const appended: StoredTranscriptMessage[] = [];

      for (const msg of input.messages) {
        const seq = nextSeq;
        nextSeq += 1;
        await tx.query(
          `insert into public.conversation_messages (
            tenant_id, corpus_id, actor_id, conversation_id,
            message_seq, epoch_seq, turn_group_id, role, content_text,
            tool_calls_json, tool_call_id, tool_name,
            estimated_tokens, token_estimator_version, provider_usage_json, metadata_json, created_at
          ) values (
            $1, $2, $3, $4,
            $5, $6, $7, $8, $9,
            $10::jsonb, $11, $12,
            $13, $14, $15::jsonb, $16::jsonb, to_timestamp($17 / 1000.0)
          )`,
          [
            input.scope.tenantId,
            input.scope.corpusId,
            input.scope.actorId,
            input.scope.conversationId,
            seq,
            msg.epochSeq,
            msg.turnGroupId,
            msg.role,
            msg.content,
            msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
            msg.toolCallId ?? null,
            msg.toolName ?? null,
            msg.estimatedTokens,
            msg.estimatorVersion,
            msg.usage ? JSON.stringify(msg.usage) : null,
            msg.metadata ? JSON.stringify(msg.metadata) : null,
            msg.createdAt,
          ]
        );
        appended.push({ ...clone(msg), seq });
      }

      const patch = input.sessionPatch ?? {};
      const nextTotals = applyTotalsDelta(current.totals, input.totalsDelta);
      const updatedRes = await tx.query<Record<string, unknown>>(
        `update public.conversation_sessions set
           revision = revision + 1,
           profile_id = coalesce($6, profile_id),
           model_provider = coalesce($7, model_provider),
           model_name = coalesce($8, model_name),
           dialect = coalesce($9, dialect),
           prefix_fingerprint = $10,
           tool_schema_hash = $11,
           last_provider_prompt_tokens = $12,
           last_provider_completion_tokens = $13,
           last_provider_cached_tokens = $14,
           last_provider_covered_seq = $15,
           last_provider_response_id = $16,
           provider_compaction_seen = $17,
           ema_token_calibration = $18,
           ema_sample_count = $19,
           last_provider_call_at = case when $20::bigint is null then last_provider_call_at else to_timestamp($20::bigint / 1000.0) end,
           estimated_cache_expires_at = case when $21::bigint is null then null else to_timestamp($21::bigint / 1000.0) end,
           idle_compaction_state = $22,
           totals_json = $23::jsonb,
           updated_at = clock_timestamp()
         where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
           and revision = $5
         returning *`,
        [
          input.scope.tenantId,
          input.scope.corpusId,
          input.scope.actorId,
          input.scope.conversationId,
          input.expectedRevision,
          patch.profileId ?? null,
          patch.modelProvider ?? null,
          patch.modelName ?? null,
          patch.dialect ?? null,
          patch.prefixFingerprint !== undefined ? patch.prefixFingerprint : current.prefixFingerprint,
          patch.toolSchemaHash !== undefined ? patch.toolSchemaHash : current.toolSchemaHash,
          patch.lastProviderPromptTokens !== undefined
            ? patch.lastProviderPromptTokens
            : current.lastProviderPromptTokens,
          patch.lastProviderCompletionTokens !== undefined
            ? patch.lastProviderCompletionTokens
            : current.lastProviderCompletionTokens,
          patch.lastProviderCachedTokens !== undefined
            ? patch.lastProviderCachedTokens
            : current.lastProviderCachedTokens,
          patch.lastProviderCoveredSeq !== undefined
            ? patch.lastProviderCoveredSeq
            : current.lastProviderCoveredSeq,
          patch.lastProviderResponseId !== undefined
            ? patch.lastProviderResponseId
            : current.lastProviderResponseId,
          patch.providerCompactionSeen !== undefined
            ? patch.providerCompactionSeen
            : current.providerCompactionSeen,
          patch.emaTokenCalibration !== undefined
            ? patch.emaTokenCalibration
            : current.emaTokenCalibration,
          patch.emaSampleCount !== undefined ? patch.emaSampleCount : current.emaSampleCount,
          patch.lastProviderCallAt ?? null,
          patch.estimatedCacheExpiresAt !== undefined
            ? patch.estimatedCacheExpiresAt
            : current.estimatedCacheExpiresAt,
          patch.idleCompactionState ?? current.idleCompactionState,
          JSON.stringify(nextTotals),
        ]
      );

      if (!updatedRes.rows[0]) {
        throw new ContextCompressionError('CAS_CONFLICT', 'Conversation revision conflict.', {
          status: 409,
          retryable: true,
        });
      }

      return { session: mapPgSessionRow(updatedRes.rows[0]), appended };
    });
  }

  async commitCompactionEpoch(input: CommitCompactionInput): Promise<{
    session: CompressionSessionRecord;
    epoch: CompactionEpochRecord;
  }> {
    return this.runTx('context_compression_commit_epoch', async tx => {
      await tx.query(
        `select pg_advisory_xact_lock(hashtext('rag-context-compression'), hashtext($1))`,
        [scopeKey(input.scope)]
      );

      const headRes = await tx.query<Record<string, unknown>>(
        `select * from public.conversation_sessions
         where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
         for update`,
        [
          input.scope.tenantId,
          input.scope.corpusId,
          input.scope.actorId,
          input.scope.conversationId,
        ]
      );
      if (!headRes.rows[0]) {
        throw new ContextCompressionError('SESSION_NOT_FOUND', 'Conversation session not found.', {
          status: 404,
        });
      }
      const current = mapPgSessionRow(headRes.rows[0]);
      if (current.revision !== input.expectedRevision) {
        throw new ContextCompressionError('CAS_CONFLICT', 'Compaction CAS conflict.', {
          status: 409,
          retryable: true,
        });
      }

      await tx.query(
        `insert into public.conversation_compaction_epochs (
          tenant_id, corpus_id, actor_id, conversation_id,
          epoch_seq, status, trigger_reason, strategy,
          start_message_seq, end_message_seq, carried_tail_from_seq,
          summary_text, summary_tokens, summary_schema_version,
          source_model_provider, source_model_name,
          compaction_prompt_tokens, compaction_cached_tokens, compaction_output_tokens,
          compaction_cost_micro_usd, attempt_count, idempotency_key,
          created_at, completed_at
        ) values (
          $1, $2, $3, $4,
          $5, $6, $7, $8,
          $9, $10, $11,
          $12, $13, $14,
          $15, $16,
          $17, $18, $19,
          $20, $21, $22,
          to_timestamp($23 / 1000.0), case when $24::bigint is null then null else to_timestamp($24::bigint / 1000.0) end
        ) on conflict (idempotency_key) do nothing`,
        [
          input.scope.tenantId,
          input.scope.corpusId,
          input.scope.actorId,
          input.scope.conversationId,
          input.epoch.epochSeq,
          input.epoch.status,
          input.epoch.triggerReason,
          input.epoch.strategy,
          input.epoch.startMessageSeq,
          input.epoch.endMessageSeq,
          input.epoch.carriedTailFromSeq,
          input.epoch.summaryText,
          input.epoch.summaryTokens,
          input.epoch.summarySchemaVersion,
          input.epoch.sourceProvider,
          input.epoch.sourceModel,
          input.epoch.compactionPromptTokens,
          input.epoch.compactionCachedTokens,
          input.epoch.compactionOutputTokens,
          input.epoch.compactionCostMicroUsd,
          input.epoch.attemptCount,
          input.epoch.idempotencyKey,
          input.epoch.createdAt,
          input.epoch.completedAt,
        ]
      );

      if (input.memorySnapshot) {
        await tx.query(
          `insert into public.conversation_memory_snapshots (
            tenant_id, corpus_id, actor_id, conversation_id,
            epoch_seq, snapshot_id, trigger_reason, summary_text, structured_memory_json, created_at
          ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, to_timestamp($10 / 1000.0))
          on conflict (tenant_id, corpus_id, actor_id, conversation_id, epoch_seq) do nothing`,
          [
            input.scope.tenantId,
            input.scope.corpusId,
            input.scope.actorId,
            input.scope.conversationId,
            input.memorySnapshot.epochSeq,
            input.memorySnapshot.id,
            input.memorySnapshot.triggerReason,
            input.memorySnapshot.summaryText,
            JSON.stringify(input.memorySnapshot.structured),
            input.memorySnapshot.createdAt,
          ]
        );
      }

      const nextTotals = applyTotalsDelta(current.totals, {
        ...input.totalsDelta,
        compactionsCompleted:
          (input.totalsDelta?.compactionsCompleted ?? 0)
          + (input.epoch.status === 'completed' ? 1 : 0),
        compactionsDegraded:
          (input.totalsDelta?.compactionsDegraded ?? 0)
          + (input.epoch.status === 'degraded_truncated' ? 1 : 0),
      });

      const updatedRes = await tx.query<Record<string, unknown>>(
        `update public.conversation_sessions set
           active_epoch_seq = active_epoch_seq + 1,
           revision = revision + 1,
           active_summary = $6,
           active_window_start_seq = $7,
           profile_id = coalesce($8, profile_id),
           model_provider = coalesce($9, model_provider),
           model_name = coalesce($10, model_name),
           dialect = coalesce($11, dialect),
           prefix_fingerprint = null,
           last_provider_prompt_tokens = null,
           last_provider_completion_tokens = null,
           last_provider_cached_tokens = null,
           last_provider_covered_seq = $12,
           last_provider_response_id = null,
           provider_compaction_seen = false,
           idle_compaction_state = $13,
           idle_lease_owner = null,
           idle_lease_expires_at = null,
           totals_json = $14::jsonb,
           updated_at = clock_timestamp()
         where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
           and revision = $5
         returning *`,
        [
          input.scope.tenantId,
          input.scope.corpusId,
          input.scope.actorId,
          input.scope.conversationId,
          input.expectedRevision,
          input.nextActiveSummary,
          input.nextActiveWindowStartSeq,
          input.nextProfile?.profileId ?? null,
          input.nextProfile?.modelProvider ?? null,
          input.nextProfile?.modelName ?? null,
          input.nextProfile?.dialect ?? null,
          Math.max(0, input.nextActiveWindowStartSeq - 1),
          input.epoch.triggerReason === 'idle_cache_ttl' ? 'compacted' : 'idle',
          JSON.stringify(nextTotals),
        ]
      );

      if (!updatedRes.rows[0]) {
        throw new ContextCompressionError('CAS_CONFLICT', 'Compaction CAS conflict.', {
          status: 409,
          retryable: true,
        });
      }

      return { session: mapPgSessionRow(updatedRes.rows[0]), epoch: clone(input.epoch) };
    });
  }

  async listEpochs(scope: ConversationScope): Promise<CompactionEpochRecord[]> {
    const res = await this.db.query<Record<string, unknown>>(
      `select * from public.conversation_compaction_epochs
       where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
       order by epoch_seq asc`,
      [scope.tenantId, scope.corpusId, scope.actorId, scope.conversationId]
    );
    return res.rows.map(mapPgEpochRow);
  }

  async listMemorySnapshots(scope: ConversationScope): Promise<AgentMemorySnapshot[]> {
    const res = await this.db.query<Record<string, unknown>>(
      `select * from public.conversation_memory_snapshots
       where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
       order by epoch_seq asc`,
      [scope.tenantId, scope.corpusId, scope.actorId, scope.conversationId]
    );
    return res.rows.map(mapPgMemoryRow);
  }

  async searchHistory(input: HistorySearchQuery): Promise<HistorySearchResult> {
    const limit = Math.min(20, Math.max(1, input.limit ?? 5));
    const values: unknown[] = [
      input.scope.tenantId,
      input.scope.corpusId,
      input.scope.actorId,
      input.scope.conversationId,
      input.query,
      `%${input.query.replace(/[%_\\]/g, '\\$&')}%`,
    ];
    let extraWhere = '';
    if (input.role) {
      values.push(input.role);
      extraWhere += ` and role = $${values.length}`;
    }
    if (input.beforeSeq !== undefined) {
      values.push(input.beforeSeq);
      extraWhere += ` and message_seq < $${values.length}`;
    }
    values.push(limit);

    const res = await this.db.query<Record<string, unknown>>(
      `select *,
         (ts_rank(search_tsv, plainto_tsquery('simple', $5)) +
          case when content_text ilike $6 escape '\\' then 1.0 else 0.0 end) as match_score
       from public.conversation_messages
       where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
         and (search_tsv @@ plainto_tsquery('simple', $5) or content_text ilike $6 escape '\\')
         ${extraWhere}
       order by match_score desc, message_seq desc
       limit $${values.length}`,
      values
    );

    const hits: HistorySearchHit[] = res.rows.map(row => {
      const msg = mapPgMessageRow(row);
      return {
        seq: msg.seq,
        epochSeq: msg.epochSeq,
        role: msg.role,
        turnGroupId: msg.turnGroupId,
        snippet: msg.content.slice(0, 320),
        score: Number(row.match_score ?? 1),
        createdAt: msg.createdAt,
        ...(msg.toolName ? { toolName: msg.toolName } : {}),
      };
    });

    return {
      query: input.query,
      totalMatched: hits.length,
      returnedCount: hits.length,
      truncatedForBudget: false,
      hits,
    };
  }

  async claimIdleCompactionCandidates(input: {
    now: number;
    leaseOwner: string;
    leaseDurationMs: number;
    idleQuietWindowMs: number;
    preExpiryLeadWindowMs: number;
    minMessages: number;
    minTokens: number;
    batchSize: number;
  }): Promise<CompressionSessionRecord[]> {
    const res = await this.db.query<Record<string, unknown>>(
      `with candidates as (
        select s.tenant_id, s.corpus_id, s.actor_id, s.conversation_id
        from public.conversation_sessions s
        where s.last_provider_call_at is not null
          and s.estimated_cache_expires_at is not null
          and s.idle_compaction_state <> 'compacted'
          and (s.idle_compaction_state <> 'leased' or s.idle_lease_expires_at <= to_timestamp($1 / 1000.0))
          and s.last_provider_call_at <= to_timestamp(($1 - $2) / 1000.0)
          and s.estimated_cache_expires_at > to_timestamp($1 / 1000.0)
          and s.estimated_cache_expires_at <= to_timestamp(($1 + $3) / 1000.0)
          and coalesce(s.last_provider_prompt_tokens, 0) >= $4
        order by s.estimated_cache_expires_at asc
        limit $5
        for update skip locked
      )
      update public.conversation_sessions s set
        idle_compaction_state = 'leased',
        idle_lease_owner = $6,
        idle_lease_expires_at = to_timestamp(($1 + $7) / 1000.0),
        updated_at = clock_timestamp()
      from candidates c
      where s.tenant_id = c.tenant_id
        and s.corpus_id = c.corpus_id
        and s.actor_id = c.actor_id
        and s.conversation_id = c.conversation_id
      returning s.*`,
      [
        input.now,
        input.idleQuietWindowMs,
        input.preExpiryLeadWindowMs,
        input.minTokens,
        input.batchSize,
        input.leaseOwner,
        input.leaseDurationMs,
      ]
    );
    return res.rows.map(mapPgSessionRow);
  }

  async releaseIdleLease(input: {
    scope: ConversationScope;
    leaseOwner: string;
    nextState: CompressionSessionRecord['idleCompactionState'];
  }): Promise<void> {
    await this.db.query(
      `update public.conversation_sessions set
         idle_compaction_state = $5,
         idle_lease_owner = null,
         idle_lease_expires_at = null,
         updated_at = clock_timestamp()
       where tenant_id = $1 and corpus_id = $2 and actor_id = $3 and conversation_id = $4
         and idle_lease_owner = $6`,
      [
        input.scope.tenantId,
        input.scope.corpusId,
        input.scope.actorId,
        input.scope.conversationId,
        input.nextState,
        input.leaseOwner,
      ]
    );
  }

  async withConversationLock<T>(scope: ConversationScope, work: () => Promise<T>): Promise<T> {
    return this.runTx(`lock:${scope.conversationId}`, async tx => {
      await tx.query(
        `select pg_advisory_xact_lock(hashtext('rag-context-compression'), hashtext($1))`,
        [scopeKey(scope)]
      );
      return work();
    });
  }
}

export function createTurnGroupId(prefix = 'tg'): string {
  return `${prefix}-${randomUUID().slice(0, 12)}`;
}

function applyTotalsDelta(
  base: CompressionSessionRecord['totals'],
  delta?: Partial<CompressionSessionRecord['totals']>
): CompressionSessionRecord['totals'] {
  if (!delta) return { ...base };
  return {
    providerCalls: base.providerCalls + (delta.providerCalls ?? 0),
    inputTokens: base.inputTokens + (delta.inputTokens ?? 0),
    cachedInputTokens: base.cachedInputTokens + (delta.cachedInputTokens ?? 0),
    outputTokens: base.outputTokens + (delta.outputTokens ?? 0),
    costMicroUsd: base.costMicroUsd + (delta.costMicroUsd ?? 0),
    compactionsCompleted: base.compactionsCompleted + (delta.compactionsCompleted ?? 0),
    compactionsDegraded: base.compactionsDegraded + (delta.compactionsDegraded ?? 0),
    prefixDriftCount: base.prefixDriftCount + (delta.prefixDriftCount ?? 0),
    historyRecalls: base.historyRecalls + (delta.historyRecalls ?? 0),
  };
}

function extractSearchTerms(query: string): string[] {
  const lower = query.toLowerCase();
  const terms = new Set<string>();
  for (const token of lower.match(/[a-z0-9_./:-]{2,}/g) ?? []) {
    terms.add(token);
  }
  // CJK bi-grams + full continuous runs so Chinese queries match without external segmenter.
  for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    terms.add(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      terms.add(run.slice(i, i + 2));
    }
  }
  return [...terms];
}

function scoreMessageMatch(content: string, rawQuery: string, terms: readonly string[]): number {
  const lower = content.toLowerCase();
  const qLower = rawQuery.toLowerCase();
  let score = 0;
  if (qLower.length > 0 && lower.includes(qLower)) {
    score += 5;
  }
  for (const term of terms) {
    if (lower.includes(term)) {
      score += term.length >= 4 ? 2 : 1;
    }
  }
  return score;
}

function extractRelevantSnippet(
  content: string,
  rawQuery: string,
  terms: readonly string[],
  maxLen: number
): string {
  if (content.length <= maxLen) return content;
  const lower = content.toLowerCase();
  let idx = rawQuery ? lower.indexOf(rawQuery.toLowerCase()) : -1;
  if (idx < 0) {
    for (const term of terms) {
      idx = lower.indexOf(term);
      if (idx >= 0) break;
    }
  }
  if (idx < 0) return `${content.slice(0, maxLen)}…`;
  const start = Math.max(0, idx - Math.floor(maxLen / 3));
  const end = Math.min(content.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${content.slice(start, end)}${end < content.length ? '…' : ''}`;
}

function mapPgSessionRow(row: Record<string, unknown>): CompressionSessionRecord {
  const totals = (row.totals_json ?? {}) as Partial<CompressionSessionRecord['totals']>;
  return {
    scope: {
      tenantId: String(row.tenant_id),
      corpusId: String(row.corpus_id),
      actorId: String(row.actor_id),
      conversationId: String(row.conversation_id),
    },
    activeEpochSeq: Number(row.active_epoch_seq ?? 1),
    revision: Number(row.revision ?? 1),
    profileId: String(row.profile_id ?? 'lab-compact-4k'),
    modelProvider: String(row.model_provider ?? 'simulator'),
    modelName: String(row.model_name ?? 'sim-kv-4k'),
    dialect: (row.dialect as CompressionSessionRecord['dialect']) ?? 'openai_chat',
    systemPrompt: String(row.system_prompt ?? ''),
    activeSummary: row.active_summary ? String(row.active_summary) : null,
    activeWindowStartSeq: Number(row.active_window_start_seq ?? 1),
    prefixFingerprint: row.prefix_fingerprint ? String(row.prefix_fingerprint) : null,
    toolSchemaHash: row.tool_schema_hash ? String(row.tool_schema_hash) : null,
    lastProviderPromptTokens:
      row.last_provider_prompt_tokens !== null && row.last_provider_prompt_tokens !== undefined
        ? Number(row.last_provider_prompt_tokens)
        : null,
    lastProviderCompletionTokens:
      row.last_provider_completion_tokens !== null && row.last_provider_completion_tokens !== undefined
        ? Number(row.last_provider_completion_tokens)
        : null,
    lastProviderCachedTokens:
      row.last_provider_cached_tokens !== null && row.last_provider_cached_tokens !== undefined
        ? Number(row.last_provider_cached_tokens)
        : null,
    lastProviderCoveredSeq: Number(row.last_provider_covered_seq ?? 0),
    lastProviderResponseId: row.last_provider_response_id ? String(row.last_provider_response_id) : null,
    providerCompactionSeen: Boolean(row.provider_compaction_seen),
    emaTokenCalibration: Number(row.ema_token_calibration ?? 1.0),
    emaSampleCount: Number(row.ema_sample_count ?? 0),
    lastProviderCallAt: row.last_provider_call_at ? new Date(String(row.last_provider_call_at)).getTime() : null,
    estimatedCacheExpiresAt: row.estimated_cache_expires_at
      ? new Date(String(row.estimated_cache_expires_at)).getTime()
      : null,
    idleCompactionState:
      (row.idle_compaction_state as CompressionSessionRecord['idleCompactionState']) ?? 'idle',
    idleLeaseOwner: row.idle_lease_owner ? String(row.idle_lease_owner) : null,
    idleLeaseExpiresAt: row.idle_lease_expires_at
      ? new Date(String(row.idle_lease_expires_at)).getTime()
      : null,
    totals: {
      providerCalls: Number(totals.providerCalls ?? 0),
      inputTokens: Number(totals.inputTokens ?? 0),
      cachedInputTokens: Number(totals.cachedInputTokens ?? 0),
      outputTokens: Number(totals.outputTokens ?? 0),
      costMicroUsd: Number(totals.costMicroUsd ?? 0),
      compactionsCompleted: Number(totals.compactionsCompleted ?? 0),
      compactionsDegraded: Number(totals.compactionsDegraded ?? 0),
      prefixDriftCount: Number(totals.prefixDriftCount ?? 0),
      historyRecalls: Number(totals.historyRecalls ?? 0),
    },
    createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : Date.now(),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).getTime() : Date.now(),
  };
}

function mapPgMessageRow(row: Record<string, unknown>): StoredTranscriptMessage {
  return {
    seq: Number(row.message_seq),
    epochSeq: Number(row.epoch_seq),
    turnGroupId: String(row.turn_group_id),
    role: row.role as CanonicalRole,
    content: String(row.content_text ?? ''),
    ...(row.tool_calls_json ? { toolCalls: row.tool_calls_json as StoredTranscriptMessage['toolCalls'] } : {}),
    ...(row.tool_call_id ? { toolCallId: String(row.tool_call_id) } : {}),
    ...(row.tool_name ? { toolName: String(row.tool_name) } : {}),
    estimatedTokens: Number(row.estimated_tokens ?? 0),
    estimatorVersion: String(row.token_estimator_version ?? 'unknown'),
    ...(row.provider_usage_json
      ? { usage: row.provider_usage_json as StoredTranscriptMessage['usage'] }
      : {}),
    ...(row.metadata_json ? { metadata: row.metadata_json as Record<string, unknown> } : {}),
    createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : Date.now(),
  };
}

function mapPgEpochRow(row: Record<string, unknown>): CompactionEpochRecord {
  return {
    epochSeq: Number(row.epoch_seq),
    status: row.status as CompactionEpochRecord['status'],
    triggerReason: row.trigger_reason as CompactionEpochRecord['triggerReason'],
    strategy: row.strategy as CompactionEpochRecord['strategy'],
    startMessageSeq: Number(row.start_message_seq),
    endMessageSeq: Number(row.end_message_seq),
    carriedTailFromSeq:
      row.carried_tail_from_seq !== null && row.carried_tail_from_seq !== undefined
        ? Number(row.carried_tail_from_seq)
        : null,
    summaryText: row.summary_text ? String(row.summary_text) : null,
    summaryTokens: Number(row.summary_tokens ?? 0),
    summarySchemaVersion: String(row.summary_schema_version ?? 'context-summary/v1'),
    sourceProvider: String(row.source_model_provider ?? ''),
    sourceModel: String(row.source_model_name ?? ''),
    compactionPromptTokens:
      row.compaction_prompt_tokens !== null && row.compaction_prompt_tokens !== undefined
        ? Number(row.compaction_prompt_tokens)
        : null,
    compactionCachedTokens:
      row.compaction_cached_tokens !== null && row.compaction_cached_tokens !== undefined
        ? Number(row.compaction_cached_tokens)
        : null,
    compactionOutputTokens:
      row.compaction_output_tokens !== null && row.compaction_output_tokens !== undefined
        ? Number(row.compaction_output_tokens)
        : null,
    compactionCostMicroUsd: Number(row.compaction_cost_micro_usd ?? 0),
    attemptCount: Number(row.attempt_count ?? 1),
    idempotencyKey: String(row.idempotency_key),
    createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : Date.now(),
    completedAt: row.completed_at ? new Date(String(row.completed_at)).getTime() : null,
  };
}

function mapPgMemoryRow(row: Record<string, unknown>): AgentMemorySnapshot {
  return {
    id: String(row.snapshot_id ?? randomUUID()),
    conversationId: String(row.conversation_id),
    epochSeq: Number(row.epoch_seq),
    triggerReason: row.trigger_reason as AgentMemorySnapshot['triggerReason'],
    summaryText: String(row.summary_text ?? ''),
    structured: (row.structured_memory_json ?? {
      goalsAndConstraints: [],
      decisionsAndFacts: [],
      identifiersAndRefs: [],
      correctionsAndProhibitions: [],
      openTasks: [],
    }) as AgentMemorySnapshot['structured'],
    createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : Date.now(),
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
