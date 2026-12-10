import { randomUUID } from 'node:crypto';
import { PostgresQueryError, queryPostgres, type PostgresQueryClient } from '../postgres/client';
import { assertExecutableKnowledgeConfig, knowledgeConfigDigest, knowledgeIndexFingerprint, knowledgeIndexCompatible, parseKnowledgeBaseConfig } from './config-schema';
import { KnowledgeConfigError, type KnowledgeConfigRevision, type KnowledgeConfigScope, type KnowledgeConfigState, type KnowledgeConfigStore } from './config-store';

interface RevisionRow {
  tenant_id: string; corpus_id: string; revision: string; config_json: unknown;
  config_digest: string; index_fingerprint: string; actor_id: string; source: 'manual' | 'legacy-import'; created_at: string | Date;
}
interface StateRow { version: string; draft_revision: string | null; active_revision: string | null; draft: RevisionRow | null; active: RevisionRow | null }
const STATE_SELECT = `select h.version::text as version,h.draft_revision::text,h.active_revision::text,
  case when d.revision is null then null else to_jsonb(d)||jsonb_build_object('revision',d.revision::text) end as draft,
  case when a.revision is null then null else to_jsonb(a)||jsonb_build_object('revision',a.revision::text) end as active
  from public.knowledge_base_config_heads h
  left join public.knowledge_base_config_revisions d on d.tenant_id=h.tenant_id and d.corpus_id=h.corpus_id and d.revision=h.draft_revision
  left join public.knowledge_base_config_revisions a on a.tenant_id=h.tenant_id and a.corpus_id=h.corpus_id and a.revision=h.active_revision
  where h.tenant_id=$1 and h.corpus_id=$2`;

export class PostgresKnowledgeConfigStore implements KnowledgeConfigStore {
  private readonly client: PostgresQueryClient;
  constructor(client: PostgresQueryClient) {
    if (!client) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE');
    this.client = client;
  }

  async getState(scope: KnowledgeConfigScope): Promise<KnowledgeConfigState> {
    validateScope(scope);
    return this.readState(this.client, scope);
  }

  async saveDraft(scope: KnowledgeConfigScope, input: Parameters<KnowledgeConfigStore['saveDraft']>[1]): Promise<KnowledgeConfigState> {
    validateScope(scope); version(input.expectedVersion); actor(input.actorId);
    if (!['manual', 'legacy-import'].includes(input.source)) throw invalid();
    const config = parseKnowledgeBaseConfig(input.config);
    const configDigest = knowledgeConfigDigest(config), indexFingerprint = knowledgeIndexFingerprint(config);
    return this.transaction('save knowledge configuration draft', async tx => {
      await this.lock(tx, scope);
      await db(tx, `insert into public.knowledge_base_config_heads (tenant_id,corpus_id) values($1,$2) on conflict do nothing`,
        [scope.tenantId, scope.corpusId], 'ensure knowledge configuration head');
      const current = await this.readState(tx, scope, true);
      if (current.version !== input.expectedVersion) throw conflict();
      const revision = increment(current.version);
      await db(tx, `insert into public.knowledge_base_config_revisions
        (tenant_id,corpus_id,revision,config_json,config_digest,index_fingerprint,actor_id,source)
        values($1,$2,$3::bigint,$4::jsonb,$5,$6,$7,$8)`,
      [scope.tenantId, scope.corpusId, revision, JSON.stringify(config), configDigest, indexFingerprint, input.actorId, input.source], 'append knowledge configuration revision');
      const changed = await db(tx, `update public.knowledge_base_config_heads set draft_revision=$4::bigint,version=version+1,updated_at=clock_timestamp()
        where tenant_id=$1 and corpus_id=$2 and version=$3::bigint returning version::text`,
      [scope.tenantId, scope.corpusId, input.expectedVersion, revision], 'advance knowledge configuration draft');
      if (changed.rows.length !== 1) throw conflict();
      await this.audit(tx, scope, 'draft-saved', input.actorId, revision);
      return this.readState(tx, scope);
    });
  }

  async activate(scope: KnowledgeConfigScope, input: Parameters<KnowledgeConfigStore['activate']>[1]): Promise<KnowledgeConfigState> {
    validateScope(scope); version(input.expectedVersion); version(input.draftRevision, false); actor(input.actorId);
    return this.transaction('activate knowledge configuration', async tx => {
      await this.lock(tx, scope);
      const current = await this.readState(tx, scope, true);
      if (current.version !== input.expectedVersion || current.draft?.revision !== input.draftRevision) throw conflict();
      assertExecutableKnowledgeConfig(current.draft.config);
      if (current.active && !knowledgeIndexCompatible(current.active.config,current.draft.config)) {
        throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_REINDEX_REQUIRED');
      }
      if (!current.active) {
        // Environment defaults cannot establish the preparation identity of
        // already published or queued documents. Only a future rebuild proof can.
        const existing = await db<{ present: boolean }>(tx,
          'select public.rag_knowledge_config_has_publications($1,$2) as present', [scope.tenantId, scope.corpusId], 'check knowledge configuration bootstrap');
        if (existing.rows.length !== 1 || typeof existing.rows[0].present !== 'boolean') throw unavailable();
        if (existing.rows[0].present) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED');
      }
      const changed = await db(tx, `update public.knowledge_base_config_heads set active_revision=$4::bigint,version=version+1,updated_at=clock_timestamp()
        where tenant_id=$1 and corpus_id=$2 and version=$3::bigint and draft_revision=$4::bigint returning version::text`,
      [scope.tenantId, scope.corpusId, input.expectedVersion, input.draftRevision], 'advance active knowledge configuration');
      if (changed.rows.length !== 1) throw conflict();
      await this.audit(tx, scope, 'activated', input.actorId, input.draftRevision);
      return this.readState(tx, scope);
    });
  }

  async listRevisions(scope: KnowledgeConfigScope, input: Parameters<KnowledgeConfigStore['listRevisions']>[1]): Promise<readonly KnowledgeConfigRevision[]> {
    validateScope(scope);
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50) throw invalid();
    if (input.beforeRevision !== undefined) version(input.beforeRevision, false);
    const result = await db<RevisionRow>(this.client, `select r.tenant_id,r.corpus_id,r.revision::text,r.config_json,r.config_digest,r.index_fingerprint,r.actor_id,r.source,r.created_at
      from public.knowledge_base_config_revisions r where r.tenant_id=$1 and r.corpus_id=$2
      and ($3::bigint is null or r.revision<$3::bigint) order by r.revision desc limit $4`,
    [scope.tenantId, scope.corpusId, input.beforeRevision ?? null, input.limit], 'list knowledge configuration revisions');
    return result.rows.map(row => readRevision(row, scope));
  }

  async withActiveRevision<T>(scope: KnowledgeConfigScope, expectedActiveRevision: string | null,
    work: (transaction: PostgresQueryClient) => Promise<T>): Promise<T> {
    validateScope(scope); if (expectedActiveRevision !== null) version(expectedActiveRevision, false);
    let callbackFailed = false, callbackError: unknown;
    return this.transaction('fence knowledge configuration publication', async tx => {
        await this.lock(tx, scope);
        const current = await this.readState(tx, scope, true);
        if ((current.active?.revision ?? null) !== expectedActiveRevision) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');
        try { return await work(tx); } catch (error) { callbackFailed = true; callbackError = error; throw error; }
      }, error => callbackFailed && error === callbackError);
  }

  private async readState(client: PostgresQueryClient, scope: KnowledgeConfigScope, locked = false): Promise<KnowledgeConfigState> {
    const result = await db<StateRow>(client, STATE_SELECT + (locked ? ' for update of h' : ''), [scope.tenantId, scope.corpusId], 'read knowledge configuration state');
    if (!result.rows.length) return { version: '0', draft: null, active: null };
    if (result.rows.length !== 1) throw unavailable();
    const row = result.rows[0];
    try {
      const currentVersion = String(row.version); version(currentVersion);
      const draft = row.draft ? readRevision(row.draft, scope) : null;
      const active = row.active ? readRevision(row.active, scope) : null;
      if ((row.draft_revision != null && !draft) || (row.active_revision != null && !active)) throw unavailable();
      if ([draft, active].some(value => value && BigInt(value.revision) > BigInt(currentVersion))) throw unavailable();
      return { version: currentVersion, draft, active };
    } catch (error) { throw unavailable(error); }
  }

  private async lock(client: PostgresQueryClient, scope: KnowledgeConfigScope): Promise<void> {
    await db(client, 'select public.rag_lock_knowledge_config($1,$2,false)',
      [scope.tenantId, scope.corpusId], 'lock knowledge configuration scope');
  }
  private async audit(client: PostgresQueryClient, scope: KnowledgeConfigScope, action: string, actorId: string, revision: string): Promise<void> {
    await db(client, `insert into public.knowledge_base_config_audit_events(id,tenant_id,corpus_id,action,actor_id,revision)
      values($1,$2,$3,$4,$5,$6::bigint)`, [randomUUID(), scope.tenantId, scope.corpusId, action, actorId, revision], 'append knowledge configuration audit');
  }
  private async transaction<T>(operation: string, work: (client: PostgresQueryClient) => Promise<T>, preserve?: (error: unknown) => boolean): Promise<T> {
    if (!this.client.withTransaction) throw unavailable();
    let callbackFailure: unknown;
    try {
      return await this.client.withTransaction(operation, async client => {
        try { return await work(client); }
        catch (error) { callbackFailure = error; throw error; }
      });
    } catch (error) {
      // Only unwrap our callback's exact failure, never an independent COMMIT failure.
      const original = error === callbackFailure ? error
        : error instanceof PostgresQueryError && error.cause === callbackFailure ? callbackFailure : error;
      if (preserve?.(original) || original instanceof KnowledgeConfigError) throw original;
      throw unavailable(error);
    }
  }
}

function readRevision(row: RevisionRow, scope: KnowledgeConfigScope): KnowledgeConfigRevision {
  try {
    if (row.tenant_id !== scope.tenantId || row.corpus_id !== scope.corpusId) throw unavailable();
    const revision = String(row.revision); version(revision, false); actor(row.actor_id);
    if (!['manual', 'legacy-import'].includes(row.source)) throw unavailable();
    const config = parseKnowledgeBaseConfig(row.config_json);
    if (row.config_digest !== knowledgeConfigDigest(config) || row.index_fingerprint !== knowledgeIndexFingerprint(config)) throw unavailable();
    const date = new Date(row.created_at); if (!Number.isFinite(date.getTime())) throw unavailable();
    return { revision, config, configDigest: row.config_digest, indexFingerprint: row.index_fingerprint,
      actorId: row.actor_id, source: row.source, createdAt: date.toISOString() };
  } catch (error) { throw unavailable(error); }
}
async function db<T = Record<string, unknown>>(client: PostgresQueryClient, sql: string, values: unknown[], operation: string) {
  try { return await queryPostgres<T>(client, sql, values, operation); }
  catch (error) {
    if (error instanceof KnowledgeConfigError) throw error;
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === '23503') throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_NOT_FOUND', error);
    if (code === '40001' || code === 'P0001' || code === '23505') throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT', error);
    throw unavailable(error);
  }
}
function validateScope(scope: KnowledgeConfigScope): void {
  if (!scope || ![scope.tenantId, scope.corpusId].every(value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value))) throw invalid();
}
function version(value: string, zero = true): void {
  if (typeof value !== 'string' || !(zero ? /^(0|[1-9][0-9]{0,18})$/ : /^[1-9][0-9]{0,18}$/).test(value)
    || BigInt(value) > BigInt('9223372036854775807')) throw invalid();
}
function increment(value: string): string { const next = (BigInt(value) + BigInt(1)).toString(); version(next, false); return next; }
function actor(value: string): void { if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) throw invalid(); }
function invalid() { return new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID'); }
function conflict() { return new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT'); }
function unavailable(cause?: unknown) { return new KnowledgeConfigError('KNOWLEDGE_CONFIG_UNAVAILABLE', cause); }
