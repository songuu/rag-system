import { createHash, randomUUID } from 'node:crypto';
import { PostgresQueryError, queryPostgres, type PostgresQueryClient } from '../postgres/client';
import { knowledgeConfigDigest, knowledgeIndexFingerprint, parseKnowledgeBaseConfig } from '../knowledge/config-schema';
import { KnowledgeConfigError } from '../knowledge/config-store';
import { assertKnowledgeConfigPrecondition } from '../knowledge/config-resolver';
import { PostgresKnowledgeConfigStore } from '../knowledge/postgres-config-store';
import { canonicalJsonSha256 } from '../rag/eval/canonical-json';
import { RequestValidationError } from '../security/request-validation';
import { parseDocumentMetadata } from './document-metadata';
import { PublicationRequestQueue } from './publication-request-queue';
import { INGESTION_MAX_SOURCE_BYTES, INGESTION_SOURCE_CHUNK_BYTES, IngestionError,
  type AcceptIngestionInput, type IngestionJob, type IngestionJobStore, type IngestionLease, type IngestionScope } from './ingestion-job-store';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SELECT_JOB = `select j.*,u.byte_size as source_bytes,u.chunk_count as source_chunks,u.raw_sha256 as source_sha256
  from public.ingestion_jobs j join public.ingestion_uploads u on u.upload_id=j.upload_id`;
type Row = Record<string, unknown>;

/** The accepted source and job commit together; providers never run here. */
export class PostgresIngestionJobStore implements IngestionJobStore {
  private readonly client: PostgresQueryClient;
  constructor(client: PostgresQueryClient) { if (!client) throw unavailable(); this.client = client; }

  async accept(input: AcceptIngestionInput): Promise<{ job: IngestionJob; replayed: boolean }> {
    validateInput(input);
    input = { ...input,scope:{...input.scope},requestId:input.requestId.toLowerCase(),
      ...(input.apiCredentialId===undefined?{}:{apiCredentialId:input.apiCredentialId.toLowerCase()}),
      knowledge:readIngestionKnowledge(input.knowledge,input.scope),documentMetadata:parseDocumentMetadata(input.documentMetadata) };
    // Sub-chunk network progress may not issue SQL. Cover the HTTP upload's
    // total budget plus its acceptance fence and COMMIT without nesting a transaction.
    return this.transaction('accept ingestion source', tx => acceptIngestionInTransaction(tx, input), input.requestId, false, 150000);
  }

  async get(scope: IngestionScope, requestId: string): Promise<IngestionJob | null> {
    validateScope(scope); uuid(requestId);
    return this.transaction('read ingestion status',async tx => {
      const result = await db<Row>(tx, SELECT_JOB + ' where j.tenant_id=$1 and j.corpus_id=$2 and j.request_id=$3::uuid',
        [scope.tenantId,scope.corpusId,requestId]);
      if (result.rows.length > 1) throw unavailable();
      return result.rows.length ? readIngestionJobRow(result.rows[0]) : null;
    });
  }

  async claim(input: { leaseSeconds: number }): Promise<{ job: IngestionJob; lease: IngestionLease } | null> {
    seconds(input.leaseSeconds);
    return this.transaction('claim ingestion job', async tx => {
      // Crashes consume bounded attempts. Exhausted expired leases are terminal,
      // rather than an invisible running job that can never be claimed again.
      await db(tx, `with exhausted as (select id from public.ingestion_jobs where status='running'
        and lease_expires_at<=clock_timestamp() and attempts>=max_attempts for update skip locked limit 100)
        update public.ingestion_jobs j set status='failed',error_code='INGESTION_ATTEMPTS_EXHAUSTED',
        lease_token=null,lease_expires_at=null,updated_at=clock_timestamp()
        from exhausted e where j.id=e.id and j.lease_expires_at<=clock_timestamp() and j.attempts>=j.max_attempts`, []);
      const token = randomUUID();
      const result = await db<Row>(tx, `with candidate as (
        select id from public.ingestion_jobs where attempts<max_attempts and
          ((status='queued' and next_attempt_at<=clock_timestamp()) or (status='running' and lease_expires_at<=clock_timestamp()))
        order by next_attempt_at,created_at,id for update skip locked limit 1)
        update public.ingestion_jobs j set status='running',attempts=j.attempts+1,lease_generation=j.lease_generation+1,
          lease_token=$1::uuid,lease_expires_at=clock_timestamp()+$2*interval '1 second',error_code=null,updated_at=clock_timestamp()
        from candidate c where j.id=c.id returning j.id,j.tenant_id,j.corpus_id,j.lease_generation::text`, [token,input.leaseSeconds]);
      if (!result.rows.length) return null;
      if (result.rows.length !== 1) throw unavailable();
      const row = result.rows[0], job = await this.getRequired(tx, String(row.id));
      return { job, lease: { jobId: job.id, tenantId: job.tenantId, corpusId: job.corpusId,
        token, generation: String(row.lease_generation) } };
    });
  }

  async heartbeat(lease: IngestionLease, leaseSeconds: number): Promise<boolean> {
    validateLease(lease); seconds(leaseSeconds);
    return this.transaction('renew ingestion lease',async tx => {
      if (!await this.lockLeaseRow(tx,lease)) return false;
      const result = await db(tx, `update public.ingestion_jobs set lease_expires_at=clock_timestamp()+$6*interval '1 second',updated_at=clock_timestamp()
        where ${LEASE_WHERE} returning id`, [...leaseValues(lease),leaseSeconds]);
      return result.rows.length === 1;
    });
  }

  async *readSource(lease: IngestionLease): AsyncIterable<Uint8Array> {
    validateLease(lease); const hash = createHash('sha256'); let size = 0;
    const job = await this.getLeased(lease);
    for (let index = 0; index < job.sourceChunks; index++) {
      const result = await this.transaction('read ingestion source chunk',tx => db<Row>(tx, `select c.data from public.ingestion_upload_chunks c
        join public.ingestion_jobs j on j.upload_id=c.upload_id
        where ${leaseWhere('j.')}
        and c.chunk_index=$6`, [...leaseValues(lease),index]));
      if (result.rows.length !== 1 || !(result.rows[0].data instanceof Uint8Array)) throw lost();
      const chunk = Buffer.from(result.rows[0].data);
      if (!chunk.length || chunk.length > INGESTION_SOURCE_CHUNK_BYTES) throw unavailable();
      size += chunk.length; if (size > job.sourceBytes) throw unavailable();
      hash.update(chunk); yield chunk;
    }
    if (size !== job.sourceBytes || 'sha256:' + hash.digest('hex') !== job.sourceSha256) throw unavailable();
    await this.getLeased(lease);
  }

  async retry(lease: IngestionLease, input: { errorCode: string; retryable: boolean; delaySeconds: number }): Promise<boolean> {
    validateLease(lease);
    if (!/^[A-Z][A-Z0-9_]{0,79}$/.test(input.errorCode) || typeof input.retryable !== 'boolean'
      || !Number.isInteger(input.delaySeconds) || input.delaySeconds < 0 || input.delaySeconds > 3600) throw invalid();
    return this.transaction('finish ingestion attempt',async tx => {
    if (!await this.lockLeaseRow(tx,lease)) return false;
    const result = await db(tx, `update public.ingestion_jobs set
      status=case when $6 and attempts<max_attempts then 'queued' else 'failed' end,
      next_attempt_at=clock_timestamp()+$7*interval '1 second',error_code=$8,
      lease_token=null,lease_expires_at=null,updated_at=clock_timestamp() where ${LEASE_WHERE} returning id`,
    [...leaseValues(lease),input.retryable,input.delaySeconds,input.errorCode]);
    return result.rows.length === 1;
    });
  }

  async cancel(scope: IngestionScope, requestId: string): Promise<IngestionJob | null> {
    validateScope(scope); uuid(requestId);
    return this.transaction('cancel ingestion job', async tx => {
      const result = await db<Row>(tx, SELECT_JOB + ' where j.tenant_id=$1 and j.corpus_id=$2 and j.request_id=$3::uuid for update of j',
        [scope.tenantId,scope.corpusId,requestId]);
      if (!result.rows.length) return null;
      const job = readIngestionJobRow(result.rows[0]);
      if (job.state === 'prepared') throw new IngestionError('INGESTION_NOT_CANCELLABLE');
      if (job.state === 'queued' || job.state === 'running') await db(tx, `update public.ingestion_jobs set status='cancelled',lease_token=null,
        lease_expires_at=null,error_code=null,updated_at=clock_timestamp() where id=$1::uuid`, [job.id]);
      return this.getRequired(tx, job.id);
    }, requestId);
  }

  async handoff(lease: IngestionLease, work: (transaction: PostgresQueryClient, job: IngestionJob) => Promise<void>): Promise<IngestionJob> {
    validateLease(lease); let requestId: string | undefined;
    return this.transaction('handoff ingestion publication', async tx => {
      await lockConfig(tx, lease);
      const job = await this.getLeased(lease, tx, true); requestId = job.requestId;
      await assertConfig(tx, lease, job.knowledge);
      await work(tx, job);
      const result = await db(tx, `update public.ingestion_jobs set status='prepared',lease_token=null,lease_expires_at=null,
        error_code=null,updated_at=clock_timestamp() where ${LEASE_WHERE} returning id`, leaseValues(lease));
      if (result.rows.length !== 1) throw lost();
      return this.getRequired(tx, job.id);
    }, () => requestId, true);
  }

  private async getRequired(client: PostgresQueryClient, id: string): Promise<IngestionJob> {
    const result = await db<Row>(client, SELECT_JOB + ' where j.id=$1::uuid', [id]);
    if (result.rows.length !== 1) throw unavailable();
    return readIngestionJobRow(result.rows[0]);
  }
  private async getLeased(lease: IngestionLease, client = this.client, lock = false): Promise<IngestionJob> {
    if (client===this.client) return this.transaction('inspect ingestion lease',tx => this.getLeased(lease,tx,lock));
    if (lock && !await this.lockLeaseRow(client,lease)) throw lost();
    // A row-only locker can release without producing a new tuple. Check the
    // DB clock in a fresh statement after taking its lock, not before waiting.
    const result = await db<Row>(client, SELECT_JOB + ' where ' + leaseWhere('j.'), leaseValues(lease));
    if (result.rows.length !== 1) throw lost();
    return readIngestionJobRow(result.rows[0]);
  }
  private async lockLeaseRow(client: PostgresQueryClient, lease: IngestionLease): Promise<boolean> {
    const result=await db(client,`select id from public.ingestion_jobs where id=$1::uuid and tenant_id=$2 and corpus_id=$3
      and lease_token=$4::uuid and lease_generation=$5::bigint and status='running' for update`,leaseValues(lease));
    return result.rows.length===1;
  }
  private async transaction<T>(operation: string, work: (client: PostgresQueryClient) => Promise<T>, requestId?: string | (() => string | undefined), preserveCallback = false, idleTimeoutMs: 20000 | 150000 = 20000): Promise<T> {
    if (!this.client.withTransaction) throw unavailable();
    let callbackFailure: unknown, callbackFailed = false, callbackSucceeded = false;
    try {
      return await this.client.withTransaction(operation, async tx => {
        await db(tx, "select set_config('statement_timeout','15000',true),set_config('lock_timeout','5000',true),set_config('idle_in_transaction_session_timeout',$1,true)", [String(idleTimeoutMs)]);
        try { const value = await work(tx); callbackSucceeded = true; return value; }
        catch (error) { callbackFailed = true; callbackFailure = error; throw error; }
      });
    } catch (error) {
      const exact = callbackFailed && (error === callbackFailure || error instanceof PostgresQueryError && error.cause === callbackFailure);
      if (exact && (preserveCallback || callbackFailure instanceof IngestionError || callbackFailure instanceof KnowledgeConfigError || callbackFailure instanceof RequestValidationError)) throw callbackFailure;
      if (callbackSucceeded) throw new IngestionError('INGESTION_UNKNOWN', { cause: error,
        requestId: typeof requestId === 'function' ? requestId() : requestId });
      throw unavailable(error);
    }
  }
}

/** Internal composition port: callers own one outer transaction and all admission locks. */
export async function acceptIngestionInTransaction(tx: PostgresQueryClient, input: AcceptIngestionInput): Promise<{job: IngestionJob; replayed: boolean}> {
  const uploadId = randomUUID();
  input.signal?.throwIfAborted();
  await db(tx, `insert into public.ingestion_uploads(upload_id,tenant_id,corpus_id) values($1::uuid,$2,$3)`,
    [uploadId, input.scope.tenantId, input.scope.corpusId]);
  const hash = createHash('sha256'); let size = 0, count = 0, used = 0;
  let pending = Buffer.allocUnsafe(INGESTION_SOURCE_CHUNK_BYTES);
  const flush = async () => {
    input.signal?.throwIfAborted();
    await db(tx, `insert into public.ingestion_upload_chunks(upload_id,chunk_index,data) values($1::uuid,$2,$3::bytea)`,
      [uploadId, count++, Buffer.from(pending.subarray(0, used))]);
    pending = Buffer.allocUnsafe(INGESTION_SOURCE_CHUNK_BYTES); used = 0;
  };
  for await (const chunk of input.source) {
    input.signal?.throwIfAborted();
    if (!(chunk instanceof Uint8Array)) throw invalid();
    size += chunk.byteLength;
    if (size > INGESTION_MAX_SOURCE_BYTES) throw new IngestionError('INGESTION_TOO_LARGE');
    hash.update(chunk);
    for (let offset = 0; offset < chunk.byteLength;) {
      const take = Math.min(chunk.byteLength - offset, pending.byteLength - used);
      pending.set(chunk.subarray(offset, offset + take), used); used += take; offset += take;
      if (used === pending.byteLength) await flush();
    }
  }
  if (!size) throw invalid();
  if (used) await flush();
  const sourceHash = 'sha256:' + hash.digest('hex');
  await db(tx, `update public.ingestion_uploads set byte_size=$2,chunk_count=$3,raw_sha256=$4 where upload_id=$1::uuid`,
    [uploadId, size, count, sourceHash]);
  // Lock only after the body has settled. All acceptance and publication
  // fences share this exact database key and lock order.
  await lockConfig(tx, input.scope);
  const existing = await db<Row>(tx, SELECT_JOB + ' where j.tenant_id=$1 and j.corpus_id=$2 and j.request_id=$3::uuid for update of j',
    [input.scope.tenantId, input.scope.corpusId, input.requestId]);
  const digest = inputDigest(input, sourceHash);
  if (existing.rows.length) {
    if (existing.rows.length !== 1 || existing.rows[0].input_digest !== digest) throw new IngestionError('INGESTION_CONFLICT');
    const job = readIngestionJobRow(existing.rows[0]);
    await db(tx, 'delete from public.ingestion_uploads where upload_id=$1::uuid', [uploadId]);
    return { job, replayed: true };
  }
  const previous = await new PublicationRequestQueue(tx).state(input.requestId,
    { ...input.scope, documentId: 'upload:' + input.requestId });
  if (previous !== 'not_observed') throw new IngestionError('INGESTION_CONFLICT');
  assertKnowledgeConfigPrecondition(input.knowledge,input.expectedKnowledgeRevision??null);
  await assertConfig(tx, input.scope, input.knowledge);
  // Replays retain their original frozen schema. Only a fresh job is
  // validated against the newly selected configuration after the replay fence.
  const documentMetadata=parseDocumentMetadata(input.documentMetadata,input.knowledge.source==='active'?input.knowledge.config.metadata.fields:[]);
  const id = randomUUID();
  await db(tx, `insert into public.ingestion_jobs
    (id,tenant_id,corpus_id,request_id,document_id,upload_id,filename,content_type,expected_chunk_hash,
     input_digest,actor_id,access_mode,submitted_role,api_credential_id,knowledge_json,document_metadata)
    values($1::uuid,$2,$3,$4::uuid,$5,$6::uuid,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb)`,
  [id,input.scope.tenantId,input.scope.corpusId,input.requestId,'upload:' + input.requestId,uploadId,input.filename,input.contentType,
    input.expectedChunkHash ?? null,digest,input.actorId,input.accessMode,input.role,input.apiCredentialId ?? null,JSON.stringify(input.knowledge),JSON.stringify(documentMetadata)]);
  return { job: await readAcceptedIngestionJob(tx, id), replayed: false };
}

export async function readAcceptedIngestionJob(client: PostgresQueryClient, id: string): Promise<IngestionJob> {
  const result=await db<Row>(client,SELECT_JOB+' where j.id=$1::uuid',[id]);
  if(result.rows.length!==1)throw unavailable();
  return readIngestionJobRow(result.rows[0]);
}

function leaseWhere(prefix='') {
  return `${prefix}id=$1::uuid and ${prefix}tenant_id=$2 and ${prefix}corpus_id=$3 and ${prefix}lease_token=$4::uuid
    and ${prefix}lease_generation=$5::bigint and ${prefix}status='running' and ${prefix}lease_expires_at>clock_timestamp()`;
}
const LEASE_WHERE = leaseWhere();
const leaseValues = (lease: IngestionLease) => [lease.jobId,lease.tenantId,lease.corpusId,lease.token,lease.generation];
async function lockConfig(client: PostgresQueryClient, scope: IngestionScope) {
  await db(client,'select public.rag_lock_knowledge_config($1,$2,false)',[scope.tenantId,scope.corpusId]);
}
async function assertConfig(client: PostgresQueryClient, scope: IngestionScope, knowledge: IngestionJob['knowledge']) {
  const state = await new PostgresKnowledgeConfigStore(client).getState(scope);
  if ((state.active?.revision ?? null) !== knowledge.revision
    || state.active && state.active.configDigest !== knowledge.configDigest) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CHANGED');
}
function inputDigest(input: AcceptIngestionInput, sourceHash: string) {
  const base=['ingestion-input/v1',input.scope,input.requestId,input.filename,input.contentType,
    input.expectedChunkHash ?? null,sourceHash,input.actorId,input.accessMode,input.role,input.apiCredentialId ?? null];
  const values=parseDocumentMetadata(input.documentMetadata);
  return 'sha256:' + canonicalJsonSha256(Object.keys(values).length?['ingestion-input/v2',base,values]:base);
}
export function readIngestionJobRow(row: Row): IngestionJob {
  try {
    const scope = { tenantId: String(row.tenant_id), corpusId: String(row.corpus_id) }; validateScope(scope);
    const knowledge = readIngestionKnowledge(row.knowledge_json, scope);
      const values=parseDocumentMetadata(row.document_metadata,knowledge.source==='active'?knowledge.config.metadata.fields:[]);
    const job: IngestionJob = { ...scope,id:String(row.id),requestId:String(row.request_id),documentId:String(row.document_id),
        ...(Object.keys(values).length?{documentMetadata:values}:{}),
      filename:String(row.filename),contentType:String(row.content_type),expectedChunkHash:row.expected_chunk_hash as string | null,
      actorId:String(row.actor_id),accessMode:row.access_mode as IngestionJob['accessMode'],role:row.submitted_role as IngestionJob['role'],
      ...(row.api_credential_id === null ? {} : {apiCredentialId:String(row.api_credential_id)}),knowledge,
      sourceSha256:String(row.source_sha256),sourceBytes:Number(row.source_bytes),sourceChunks:Number(row.source_chunks),
      state:row.status as IngestionJob['state'],attempts:Number(row.attempts),maxAttempts:Number(row.max_attempts),
      errorCode:row.error_code as string | null,createdAt:timestamp(row.created_at),updatedAt:timestamp(row.updated_at) };
    uuid(job.id);uuid(job.requestId);
    if (job.documentId !== 'upload:' + job.requestId || !DIGEST.test(job.sourceSha256)
      || !Number.isSafeInteger(job.sourceBytes) || job.sourceBytes<1 || job.sourceBytes>INGESTION_MAX_SOURCE_BYTES
      || job.sourceChunks !== Math.ceil(job.sourceBytes/INGESTION_SOURCE_CHUNK_BYTES)
      || !['queued','running','prepared','failed','cancelled'].includes(job.state)
      || !Number.isInteger(job.attempts) || job.attempts<0 || job.attempts>3 || job.maxAttempts!==3
      || job.errorCode!==null && !/^[A-Z][A-Z0-9_]{0,79}$/.test(job.errorCode)) throw unavailable();
    validateMetadata(job);return job;
  } catch (error) { throw unavailable(error); }
}
function timestamp(value: unknown): string {
  // node-postgres returns Date; String(Date) silently discards milliseconds.
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}
export function readIngestionKnowledge(value: unknown, scope: IngestionScope): IngestionJob['knowledge'] {
  if (!value || typeof value!=='object') throw invalid();
  const snapshot = value as IngestionJob['knowledge'];
  const config = parseKnowledgeBaseConfig(snapshot.config);
  if (snapshot.scope?.tenantId!==scope.tenantId || snapshot.scope?.corpusId!==scope.corpusId
    || !/^(0|[1-9][0-9]{0,18})$/.test(snapshot.headVersion)
    || !['active','legacy'].includes(snapshot.source) || (snapshot.source==='legacy' ? snapshot.revision!==null : !/^[1-9][0-9]{0,18}$/.test(snapshot.revision ?? ''))
    || snapshot.configDigest!==knowledgeConfigDigest(config) || snapshot.indexFingerprint!==knowledgeIndexFingerprint(config)) throw invalid();
  return structuredClone({scope:{...scope},headVersion:snapshot.headVersion,source:snapshot.source,revision:snapshot.revision,
    configDigest:snapshot.configDigest,indexFingerprint:snapshot.indexFingerprint,config});
}
function validateInput(input: AcceptIngestionInput) {
  if (!input || typeof input!=='object') throw invalid();
  validateScope(input.scope);uuid(input.requestId);validateMetadata(input);readIngestionKnowledge(input.knowledge,input.scope);
  if (!input.source || typeof input.source[Symbol.asyncIterator]!=='function') throw invalid();
}
function validateMetadata(input: Pick<AcceptIngestionInput,'filename'|'contentType'|'actorId'|'accessMode'|'role'|'apiCredentialId'> & {expectedChunkHash?:string|null}) {
  if (typeof input.filename!=='string' || !input.filename || input.filename!==input.filename.trim() || input.filename.length>200
    || /[\\/\u0000-\u001f\u007f]/.test(input.filename) || !/\.(txt|md|markdown|pdf|docx|xlsx|csv|json)$/i.test(input.filename)
    || typeof input.contentType!=='string' || !input.contentType || input.contentType!==input.contentType.trim()
    || input.contentType.length>200 || /[\u0000-\u001f\u007f]/.test(input.contentType)
    || typeof input.actorId!=='string' || !input.actorId || input.actorId!==input.actorId.trim() || input.actorId.length>256
    || /[\u0000-\u001f\u007f]/.test(input.actorId) || !['local-dev','single-tenant-token','oidc'].includes(input.accessMode)
    || !['owner','admin','member'].includes(input.role)
    || input.expectedChunkHash!==undefined && input.expectedChunkHash!==null && !DIGEST.test(input.expectedChunkHash)) throw invalid();
  if (input.apiCredentialId!==undefined) uuid(input.apiCredentialId);
}
function validateScope(scope: IngestionScope) {
  if (!scope || ![scope.tenantId,scope.corpusId].every(value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value))) throw invalid();
}
function uuid(value: string) { if (typeof value!=='string' || !UUID.test(value)) throw invalid(); }
function seconds(value: number) { if (!Number.isInteger(value) || value<5 || value>300) throw invalid(); }
function validateLease(lease: IngestionLease) {
  validateScope(lease);uuid(lease.jobId);uuid(lease.token);
  if (typeof lease.generation!=='string' || !/^[1-9][0-9]{0,18}$/.test(lease.generation) || BigInt(lease.generation)>BigInt('9223372036854775807')) throw invalid();
}
async function db<T=Record<string,unknown>>(client: PostgresQueryClient, sql: string, values: unknown[]) {
  return queryPostgres<T>(client,sql,values,'ingestion job storage');
}
function invalid() { return new IngestionError('INGESTION_INVALID'); }
function unavailable(cause?: unknown) { return new IngestionError('INGESTION_UNAVAILABLE',{cause}); }
function lost() { return new IngestionError('INGESTION_LEASE_LOST'); }
