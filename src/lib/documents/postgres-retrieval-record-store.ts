import {queryPostgres, type PostgresQueryClient} from '../postgres/client';
import {RagSecurityError} from '../security/request-context';
import {assertRetrievalRecordAuthorized, type RetrievalRecordAuthorizationIdentity} from './retrieval-record-authorization';
import type {RetrievalRecordTransactionRunner} from './retrieval-record-database';
import {decodeRetrievalRecordCursor, encodeRetrievalRecordCursor, isRetrievalExecutionId, parseRetrievalRecord,
  parseRetrievalRecordPage, requireRetrievalRecordProfile, RETRIEVAL_RECORD_LIMITS, RetrievalRecordError,
  retrievalRecordEntrypointEnabled, retrievalRecordPageSize, type RetrievalRecord, type RetrievalRecordPage, type RetrievalRecordScope} from './retrieval-record';

const COLUMNS = ['execution_id','correlation_request_id','entrypoint','actor_id','tenant_id','corpus_id','config_source',
  'config_revision','config_digest','index_fingerprint','started_at','ended_at','elapsed_ms','terminal','code','result_count',
  'embedding_executed','stage_names','stage_states','stage_elapsed_ms','stage_input_counts','stage_output_counts','eval_run_id'] as const;
const SELECT = 'select ' + COLUMNS.map(name => name === 'config_revision' ? 'config_revision::text as config_revision' : name).join(',')
  + ' from public.retrieval_records';
const OWN = 'actor_id=$1 and tenant_id=$2 and corpus_id=$3';
const VISIBLE = OWN + ' and expires_at>clock_timestamp()';
const COLUMN_TYPES = ['uuid','uuid','text','text','text','text','text','bigint','text','text','timestamptz','timestamptz',
  'integer','text','text','integer','boolean','text[]','text[]','integer[]','integer[]','integer[]','uuid'];
export const RETRIEVAL_RECORD_APP_CAPABILITY_SQL = `
with expected(name,kind,appendable) as(values ${[...COLUMNS, 'recorded_at', 'expires_at'].map((name,index) =>
  "('" + name + "','" + (COLUMN_TYPES[index] ?? 'timestamptz') + "'," + (index < COLUMNS.length) + ')').join(',')}),
target as(select c.* from pg_catalog.pg_class c where c.oid=pg_catalog.to_regclass('public.retrieval_records'))
select exists(select 1 from target c where c.relkind='r' and not c.relrowsecurity
 and current_user=session_user and not pg_catalog.pg_has_role(current_user,c.relowner,'MEMBER')
 and pg_catalog.has_table_privilege(current_user,c.oid,'DELETE')
 and not pg_catalog.has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,TRUNCATE,REFERENCES,TRIGGER')
 and (select count(*) from pg_catalog.pg_attribute a where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped)=25
 and not exists(select 1 from expected e left join pg_catalog.pg_attribute a on a.attrelid=c.oid and a.attname=e.name and a.attnum>0 and not a.attisdropped
  where a.attnum is null or a.atttypid<>pg_catalog.to_regtype(e.kind)
   or not pg_catalog.has_column_privilege(current_user,c.oid,a.attnum,'SELECT')
   or pg_catalog.has_column_privilege(current_user,c.oid,a.attnum,'INSERT') is distinct from e.appendable
   or pg_catalog.has_column_privilege(current_user,c.oid,a.attnum,'UPDATE,REFERENCES'))
 and exists(select 1 from pg_catalog.pg_trigger t join pg_catalog.pg_proc p on p.oid=t.tgfoid
  where t.tgrelid=c.oid and not t.tgisinternal and t.tgname='retrieval_records_terminal_identity' and t.tgenabled='O'
   and t.tgtype=23 and t.tgqual is null and t.tgnargs=0
   and p.oid=pg_catalog.to_regprocedure('public.rag_keep_retrieval_record()') and not p.prosecdef
   and p.proconfig @> array['search_path=pg_catalog'])
 and (select count(*) from pg_catalog.pg_constraint k where k.conrelid=c.oid and k.convalidated
   and k.conname in ('retrieval_records_configuration','retrieval_records_terminal','retrieval_records_time',
    'retrieval_records_entrypoint','retrieval_records_eval_run'))=5
) as retrieval_records_ready`;
interface RecordInput { authorization: RetrievalRecordAuthorizationIdentity; record: RetrievalRecord }
interface ListInput { authorization: RetrievalRecordAuthorizationIdentity; pageSize?: number; cursor?: string; focusExecutionId?: string }

export class PostgresRetrievalRecordStore {
  private readonly run: RetrievalRecordTransactionRunner;
  private readonly options: {env?: NodeJS.ProcessEnv};
  constructor(run: RetrievalRecordTransactionRunner, options: {env?: NodeJS.ProcessEnv} = {}) {
    this.run = run; this.options = options;
  }

  async appendTerminal(input: RecordInput): Promise<{status: 'recorded' | 'replayed'; executionId: string}> {
    const env = this.options.env ?? process.env;
    requireRetrievalRecordProfile(env);
    const record = parseRetrievalRecord(input.record), identity = authorization(input.authorization), owner = scope(identity);
    if (!retrievalRecordEntrypointEnabled(env, record.entrypoint)) throw new RetrievalRecordError();
    if (!owns(record, owner)) throw new RetrievalRecordError('INVALID_RETRIEVAL_RECORD_REQUEST');
    return this.transaction('write', async client => {
      await assertRetrievalRecordAuthorized(identity, client, {env});
      await assertMetadataCapability(client);
      // The metadata-only lock never participates in config/publication lock order.
      await db(client, "select pg_advisory_xact_lock(hashtextextended(jsonb_build_array('retrieval-records/v1',$1::text,$2::text,$3::text)::text,0))", values(owner));
      const prior = await readExecution(client, owner, record.executionId);
      if (prior !== null) return replay(prior, record);
      await db(client, `delete from public.retrieval_records where execution_id in
        (select execution_id from public.retrieval_records where ${OWN} and expires_at<=clock_timestamp()
        order by expires_at,execution_id limit 1000)`, values(owner));
      const inserted = await db<{execution_id: string}>(client, `insert into public.retrieval_records (${COLUMNS.join(',')})
        values (${COLUMNS.map((_, index) => '$' + (index + 1)).join(',')}) on conflict (execution_id) do nothing returning execution_id`,
      recordValues(record));
      if (inserted.rows.length !== 1) {
        const existing = await readExecution(client, owner, record.executionId);
        if (existing === null) throw new RetrievalRecordError();
        return replay(existing, record);
      }
      if (inserted.rows[0]?.execution_id !== record.executionId) throw new RetrievalRecordError();
      // Under the same-scope lock, ordinary traffic can exceed the cap by only one.
      // The larger bounded batch also repairs modest pre-existing fixture/import excess.
      await db(client, `delete from public.retrieval_records where execution_id in
        (select execution_id from public.retrieval_records where ${OWN}
        order by ended_at desc,execution_id desc offset 1000 limit 1001)`, values(owner));
      const overflow = await db(client, `select execution_id from public.retrieval_records where ${OWN}
        order by ended_at desc,execution_id desc offset 1000 limit 1`, values(owner));
      if (overflow.rows.length !== 0) throw new RetrievalRecordError();
      return {status: 'recorded' as const, executionId: record.executionId};
    });
  }

  async listOwn(input: ListInput): Promise<RetrievalRecordPage> {
    const env = this.options.env ?? process.env;
    requireRetrievalRecordProfile(env);
    const identity = authorization(input.authorization), owner = scope(identity), pageSize = retrievalRecordPageSize(input.pageSize);
    if (input.focusExecutionId !== undefined && (input.cursor !== undefined || !isRetrievalExecutionId(input.focusExecutionId))) {
      throw new RetrievalRecordError('INVALID_RETRIEVAL_RECORD_REQUEST');
    }
    const position = input.cursor === undefined ? null : decodeRetrievalRecordCursor(input.cursor, owner, pageSize);
    return this.transaction('read', async client => {
      await assertRetrievalRecordAuthorized(identity, client, {env});
      await assertMetadataCapability(client);
      if (input.focusExecutionId !== undefined) {
        const found = await readExecution(client, owner, input.focusExecutionId);
        return parseRetrievalRecordPage({records: found === null ? [] : [found], nextCursor: null, hasMore: false,
          focus: {executionId: input.focusExecutionId, state: found === null ? 'not-observed' : 'observed'}}, owner, pageSize);
      }
      const result = await db<Record<string, unknown>>(client, SELECT + ` where ${VISIBLE}
        and ($4::timestamptz is null or (ended_at,execution_id)<($4::timestamptz,$5::uuid))
        order by ended_at desc,execution_id desc limit $6`,
      [...values(owner), position?.endedAt ?? null, position?.executionId ?? null, pageSize + 1]);
      if (!Array.isArray(result.rows) || result.rows.length > pageSize + 1) throw new RetrievalRecordError();
      const records = result.rows.map(row => readRow(row, owner));
      // Validate the extra row too: a malformed lookahead must not become a valid cursor.
      for (let index = 0; index < records.length; index++) {
        const prior = index === 0 ? position : records[index - 1];
        if (prior && compare(records[index], prior) >= 0) throw new RetrievalRecordError();
      }
      const hasMore = records.length > pageSize, page = records.slice(0, pageSize), last = page.at(-1);
      const nextCursor = hasMore && last ? encodeRetrievalRecordCursor(owner, pageSize, {endedAt: last.endedAt, executionId: last.executionId}) : null;
      try { return parseRetrievalRecordPage({records: page, nextCursor, hasMore, focus: null}, owner, pageSize); }
      catch { throw new RetrievalRecordError(); }
    });
  }

  private async transaction<T>(kind: 'write' | 'read', work: (client: PostgresQueryClient) => Promise<T>): Promise<T> {
    try { return await this.run(kind, work); }
    catch (error) {
      if (error instanceof RagSecurityError || error instanceof RetrievalRecordError) throw error;
      throw new RetrievalRecordError();
    }
  }
}

function authorization(input: RetrievalRecordAuthorizationIdentity): RetrievalRecordAuthorizationIdentity {
  if (!input) throw new RetrievalRecordError('INVALID_RETRIEVAL_RECORD_REQUEST');
  return Object.freeze({actorId: input.actorId, tenantId: input.tenantId, corpusId: input.corpusId,
    accessMode: input.accessMode, role: input.role, requestId: input.requestId,
    ...(input.apiCredentialId === undefined ? {} : {apiCredentialId: input.apiCredentialId})});
}
function scope(identity: RetrievalRecordAuthorizationIdentity): RetrievalRecordScope {
  return {actorId: identity.actorId, tenantId: identity.tenantId, corpusId: identity.corpusId};
}
function values(owner: RetrievalRecordScope): unknown[] { return [owner.actorId, owner.tenantId, owner.corpusId]; }
function owns(record: RetrievalRecord, owner: RetrievalRecordScope): boolean {
  return record.actorId === owner.actorId && record.tenantId === owner.tenantId && record.corpusId === owner.corpusId;
}
function replay(prior: RetrievalRecord, requested: RetrievalRecord): {status: 'replayed'; executionId: string} {
  if (JSON.stringify(prior) !== JSON.stringify(requested)) throw new RetrievalRecordError();
  return {status: 'replayed', executionId: prior.executionId};
}
function recordValues(record: RetrievalRecord): unknown[] {
  return [record.executionId, record.correlationRequestId, record.entrypoint, record.actorId, record.tenantId, record.corpusId,
    record.configSource, record.configRevision, record.configDigest, record.indexFingerprint, record.startedAt, record.endedAt,
    record.elapsedMs, record.terminal, record.code, record.resultCount, record.embeddingExecuted,
    record.stages.map(stage => stage.name), record.stages.map(stage => stage.state), record.stages.map(stage => stage.elapsedMs),
    record.stages.map(stage => stage.inputCount), record.stages.map(stage => stage.outputCount), record.evalRunId ?? null];
}
async function readExecution(client: PostgresQueryClient, owner: RetrievalRecordScope, executionId: string): Promise<RetrievalRecord | null> {
  const result = await db<Record<string, unknown>>(client, SELECT + ` where ${VISIBLE} and execution_id=$4::uuid`, [...values(owner), executionId]);
  if (!Array.isArray(result.rows) || result.rows.length > 1) throw new RetrievalRecordError();
  return result.rows.length === 0 ? null : readRow(result.rows[0], owner);
}
function readRow(row: Record<string, unknown>, owner: RetrievalRecordScope): RetrievalRecord {
  try {
    if (!row || typeof row !== 'object' || Object.keys(row).sort().join(',') !== [...COLUMNS].sort().join(',')) throw new Error('Unexpected projection.');
    const names = row.stage_names, states = row.stage_states, elapsed = row.stage_elapsed_ms, inputs = row.stage_input_counts, outputs = row.stage_output_counts;
    if (![names, states, elapsed, inputs, outputs].every(Array.isArray)) throw new Error('Stage projection differs.');
    const stageNames = names as unknown[], stageStates = states as unknown[], stageElapsed = elapsed as unknown[],
      stageInputs = inputs as unknown[], stageOutputs = outputs as unknown[];
    if (stageNames.length > RETRIEVAL_RECORD_LIMITS.stages || [stageStates, stageElapsed, stageInputs, stageOutputs].some(array => array.length !== stageNames.length)) throw new Error('Stage projection differs.');
    const record = parseRetrievalRecord({executionId: row.execution_id, correlationRequestId: row.correlation_request_id, entrypoint: row.entrypoint,
      evalRunId: row.eval_run_id,
      actorId: row.actor_id, tenantId: row.tenant_id, corpusId: row.corpus_id, configSource: row.config_source, configRevision: row.config_revision,
      configDigest: row.config_digest, indexFingerprint: row.index_fingerprint, startedAt: date(row.started_at), endedAt: date(row.ended_at),
      elapsedMs: row.elapsed_ms, terminal: row.terminal, code: row.code, resultCount: row.result_count, embeddingExecuted: row.embedding_executed,
      stages: stageNames.map((name, index) => ({name, state: stageStates[index], elapsedMs: stageElapsed[index], inputCount: stageInputs[index], outputCount: stageOutputs[index]}))});
    if (!owns(record, owner)) throw new Error('Projection ownership differs.');
    return record;
  } catch { throw new RetrievalRecordError(); }
}
function date(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  throw new RetrievalRecordError();
}
function compare(a: {endedAt: string; executionId: string}, b: {endedAt: string; executionId: string}): number {
  return a.endedAt < b.endedAt ? -1 : a.endedAt > b.endedAt ? 1 : a.executionId < b.executionId ? -1 : a.executionId > b.executionId ? 1 : 0;
}
function db<T = Record<string, unknown>>(client: PostgresQueryClient, sql: string, parameters: unknown[] = []) {
  return queryPostgres<T>(client, sql, parameters, 'read or append safe retrieval metadata');
}
async function assertMetadataCapability(client: PostgresQueryClient): Promise<void> {
  const result = await db<{retrieval_records_ready: boolean}>(client, RETRIEVAL_RECORD_APP_CAPABILITY_SQL);
  if (result.rows.length !== 1 || result.rows[0]?.retrieval_records_ready !== true) throw new RetrievalRecordError();
}
