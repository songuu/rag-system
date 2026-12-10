import { PostgresQueryError, queryPostgres, type PostgresQueryClient } from '../postgres/client';
import type { RagTrustLevel } from '../security/retrieval-scope';
import type { PublicationScope } from './publication-control-cas';

export interface PublicationLifecycleScope extends PublicationScope {
  enforceIsolation: boolean;
  allowedTrustLevels: readonly RagTrustLevel[];
}
export type PublicationWithdrawalAction = 'revoke' | 'delete';
export interface PublicationWithdrawalInput {
  scope: PublicationLifecycleScope;
  requestId: string;
  expectedRevision: string;
  actorId: string;
  action: PublicationWithdrawalAction;
}
export interface PublicationWithdrawalReceipt extends PublicationScope {
  requestId: string;
  expectedRevision: string;
  withdrawalRevision: string;
  action: PublicationWithdrawalAction;
  cleanupState: 'pending_reference_proof' | null;
  executable: false;
}
type ErrorCode = 'PUBLICATION_LIFECYCLE_INVALID' | 'PUBLICATION_LIFECYCLE_NOT_FOUND' | 'PUBLICATION_LIFECYCLE_CONFLICT'
  | 'PUBLICATION_LIFECYCLE_UNKNOWN' | 'PUBLICATION_LIFECYCLE_UNAVAILABLE';
export class PublicationLifecycleError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly requestId?: string;
  constructor(code: ErrorCode, message: string, status: number, options: { requestId?: string; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = 'PublicationLifecycleError'; this.code = code; this.status = status; this.requestId = options.requestId;
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_BIGINT = BigInt('9223372036854775807');
const TRUST = new Set<RagTrustLevel>(['trusted','reviewed','external','quarantined']);
const RECEIPT_FIELDS = ['requestId','tenantId','corpusId','documentId','expectedRevision','withdrawalRevision','action','cleanupState','executable'].sort();

/** Server authorization must establish management capability and scope before this adapter is called. */
export class PostgresPublicationLifecycleStore {
  private readonly client: PostgresQueryClient;
  constructor(client: PostgresQueryClient) { this.client = client; }

  /** Commits a visibility fence and intent only. No physical resource deletion is authorized. */
  async requestWithdrawal(input: PublicationWithdrawalInput): Promise<Readonly<PublicationWithdrawalReceipt>> {
    const scope = checkedScope(input?.scope);
    const requestId = checkedRequest(input?.requestId);
    const revision = checkedRevision(input?.expectedRevision);
    const actorId = checkedText(input?.actorId, 256);
    const action = checkedAction(input?.action);
    try {
      const result = await queryPostgres<{ result: unknown }>(this.client,
        'select public.rag_request_publication_withdrawal($1::uuid,$2,$3,$4,$5::bigint,$6,$7,$8::text[]) as result',
        [requestId,scope.tenantId,scope.corpusId,scope.documentId,revision,actorId,action,[...scope.allowedTrustLevels]],
        'withdraw publication and persist blocked cleanup intent');
      if (result.rows.length !== 1) throw new Error('Withdrawal receipt cardinality is invalid.');
      return checkedReceipt(result.rows[0]?.result, scope, requestId, { revision, action });
    } catch (cause) {
      if (cause instanceof PostgresQueryError) {
        if (cause.code === '22023') throw invalid();
        if (cause.code === 'P0002') throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_NOT_FOUND','Publication document is unavailable in the authorized scope.',404);
        if (cause.code === 'P0001' || cause.code === '23505') throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_CONFLICT','Publication revision or withdrawal request identity changed.',409);
      }
      throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_UNKNOWN',
        'Publication withdrawal outcome is unknown; inspect this request before retrying with another identity.',503,{ requestId, cause });
    }
  }

  /** An absent receipt does not prove that a concurrent mutation cannot still commit. */
  async readRequest(input: { scope: PublicationLifecycleScope; requestId: string }): Promise<Readonly<PublicationWithdrawalReceipt> | undefined> {
    const scope = checkedScope(input?.scope), requestId = checkedRequest(input?.requestId);
    try {
      const result = await queryPostgres<{ result: unknown }>(this.client,
        'select public.rag_read_publication_withdrawal($1::uuid,$2,$3,$4,$5::text[]) as result',
        [requestId,scope.tenantId,scope.corpusId,scope.documentId,[...scope.allowedTrustLevels]],
        'read scoped publication withdrawal receipt');
      if (result.rows.length !== 1) throw new Error('Withdrawal receipt cardinality is invalid.');
      if (result.rows[0]?.result === null) return undefined;
      return checkedReceipt(result.rows[0]?.result, scope, requestId);
    } catch (cause) {
      if (cause instanceof PostgresQueryError && cause.code === '22023') throw invalid();
      throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_UNAVAILABLE','Publication withdrawal status could not be verified.',503,{requestId,cause});
    }
  }
}
function checkedScope(value: PublicationLifecycleScope): PublicationLifecycleScope {
  if (!value || value.enforceIsolation !== true || typeof value.tenantId !== 'string' || typeof value.corpusId !== 'string'
    || !SCOPE.test(value.tenantId) || !SCOPE.test(value.corpusId)
    || !Array.isArray(value.allowedTrustLevels) || value.allowedTrustLevels.length < 1 || value.allowedTrustLevels.length > 4
    || value.allowedTrustLevels.some(level => !TRUST.has(level)) || new Set(value.allowedTrustLevels).size !== value.allowedTrustLevels.length) throw invalid();
  return {tenantId:value.tenantId,corpusId:value.corpusId,documentId:checkedText(value.documentId,256),enforceIsolation:true,allowedTrustLevels:[...value.allowedTrustLevels]};
}
function checkedText(value: string, maximum: number): string {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) throw invalid();
  return value;
}
function checkedRequest(value: string): string { if (typeof value !== 'string' || !UUID.test(value)) throw invalid(); return value.toLowerCase(); }
function checkedRevision(value: string): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > MAX_BIGINT) throw invalid(); return value;
}
function checkedAction(value: string): PublicationWithdrawalAction { if (value !== 'revoke' && value !== 'delete') throw invalid(); return value; }
function checkedReceipt(value: unknown, scope: PublicationScope, requestId: string,
  expected?: {revision: string; action: PublicationWithdrawalAction}): Readonly<PublicationWithdrawalReceipt> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== RECEIPT_FIELDS.join(',')) throw new Error('Invalid withdrawal receipt shape.');
  const row = value as Record<string,unknown>;
  const revision = checkedRevision(row.expectedRevision as string), withdrawn = checkedRevision(row.withdrawalRevision as string), action = checkedAction(row.action as string);
  if (row.requestId !== requestId || row.tenantId !== scope.tenantId || row.corpusId !== scope.corpusId || row.documentId !== scope.documentId
    || BigInt(withdrawn) !== BigInt(revision) + BigInt(1) || row.executable !== false
    || row.cleanupState !== (action === 'delete' ? 'pending_reference_proof' : null)
    || expected && (revision !== expected.revision || action !== expected.action)) throw new Error('Withdrawal receipt does not match the authorized request.');
  return Object.freeze({requestId,tenantId:scope.tenantId,corpusId:scope.corpusId,documentId:scope.documentId,
    expectedRevision:revision,withdrawalRevision:withdrawn,action,cleanupState:action==='delete'?'pending_reference_proof':null,executable:false});
}
function invalid() { return new PublicationLifecycleError('PUBLICATION_LIFECYCLE_INVALID','Publication withdrawal parameters are invalid.',400); }
