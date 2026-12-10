import { createHash } from 'node:crypto';
import { queryPostgres, type PostgresQueryClient } from '../postgres/client';
import type { ElasticsearchRolloutMode } from '../elasticsearch/config';
import type { RagRetrievalScope, RagTrustLevel } from '../security/retrieval-scope';
import type { DocumentIndexStatus } from './document-catalog';
import type { PublicationCatalogDocument, PublicationCatalogPage, PublicationCatalogSummary } from './publication-catalog-contract';
export type { PublicationCatalogDocument, PublicationCatalogPage, PublicationCatalogSummary } from './publication-catalog-contract';

export class PublicationCatalogError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: 'DOCUMENT_CATALOG_INVALID' | 'DOCUMENT_CATALOG_UNAVAILABLE', status: number, cause?: unknown) {
    super(code === 'DOCUMENT_CATALOG_INVALID' ? 'Document catalog pagination is invalid.' : 'Document catalog summaries are unavailable.', { cause });
    this.name = 'PublicationCatalogError'; this.code = code; this.status = status;
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TRUST = new Set(['trusted', 'reviewed', 'external', 'quarantined']);
const STATUS = new Set<DocumentIndexStatus>(['ready', 'pending', 'failed', 'disabled', 'unknown', 'stale']);
const MAX_REVISION = BigInt('9223372036854775807');
const FIELDS = ['id','document_id','name','content_type','source_kind','byte_size','chunk_count','document_version','trust_level',
  'created_at','updated_at','milvus_status','elasticsearch_status','enabled','lifecycle','head_revision'].sort().join(',');

interface CatalogInput {
  scope: RagRetrievalScope;
  pageSize?: number;
  cursor?: string;
  includeInactive?: boolean;
  signal?: AbortSignal;
}

/** A cursor is an ordering position bound to this request context, not a capability. */
export async function readPublicationCatalogPage(client: PostgresQueryClient, input: CatalogInput): Promise<PublicationCatalogPage> {
  const scope = checkedScope(input?.scope), pageSize = input.pageSize ?? 50, includeInactive = input.includeInactive ?? false;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200 || typeof includeInactive !== 'boolean') throw invalid();
  const context = createHash('sha256').update(JSON.stringify({ tenantId: scope.tenantId, corpusId: scope.corpusId,
    trust: scope.allowedTrustLevels, pageSize, includeInactive })).digest('hex');
  const after = input.cursor === undefined ? null : readCursor(input.cursor, context);
  input.signal?.throwIfAborted();
  try {
    const result = await queryPostgres<Record<string, unknown>>(client,
      'select * from public.rag_read_publication_catalog_page($1,$2,$3::text[],$4::integer,$5::uuid,$6::boolean)',
      [scope.tenantId,scope.corpusId,scope.allowedTrustLevels,pageSize,after,includeInactive], 'read bounded publication catalog page');
    input.signal?.throwIfAborted();
    if (!Array.isArray(result.rows) || result.rows.length > pageSize + 1) throw new Error('Catalog page cardinality differs.');
    const documents = result.rows.map(row => checkedDocument(row, scope));
    let previous = after;
    for (const document of documents) {
      if (previous !== null && document.id <= previous) throw new Error('Catalog ordering position is not increasing.');
      if (!includeInactive && (!document.enabled || document.lifecycle !== 'active'
        || document.milvusStatus !== 'ready' || document.elasticsearchStatus !== 'ready')) throw new Error('Inactive catalog document escaped visibility filtering.');
      previous = document.id;
    }
    const hasMore = documents.length > pageSize;
    const pageDocuments = hasMore ? documents.slice(0,pageSize) : documents;
    return { documents: pageDocuments, page: { pageSize, hasMore,
      nextCursor: hasMore ? writeCursor(pageDocuments[pageDocuments.length-1].id, context) : null } };
  } catch (cause) {
    input.signal?.throwIfAborted();
    if (cause instanceof PublicationCatalogError) throw cause;
    throw new PublicationCatalogError('DOCUMENT_CATALOG_UNAVAILABLE',503,cause);
  }
}

export function summarizePublicationCatalog(documents: readonly PublicationCatalogDocument[], elasticsearchMode: ElasticsearchRolloutMode): PublicationCatalogSummary {
  const summary: PublicationCatalogSummary = { documentCount: documents.length, enabledDocumentCount: 0, disabledDocumentCount: 0,
    chunkCount: 0, searchableChunkCount: 0, disabledChunkCount: 0, byteSize: 0, syncedCount: null, lexicalProjectedCount: 0, elasticsearchMode };
  for (const document of documents) {
    summary.byteSize = add(summary.byteSize, document.byteSize);
    summary.chunkCount = addKnown(summary.chunkCount, document.chunkCount);
    if (document.enabled && document.lifecycle === 'active') {
      summary.enabledDocumentCount++; summary.searchableChunkCount = addKnown(summary.searchableChunkCount, document.chunkCount);
    } else {
      summary.disabledDocumentCount++; summary.disabledChunkCount = addKnown(summary.disabledChunkCount, document.chunkCount);
    }
    if (document.elasticsearchStatus === 'ready') summary.lexicalProjectedCount++;
  }
  return summary;
}
function add(a: number, b: number): number {
  const result = a+b;
  if (!Number.isSafeInteger(a) || a<0 || !Number.isSafeInteger(b) || b<0 || !Number.isSafeInteger(result))
    throw new PublicationCatalogError('DOCUMENT_CATALOG_UNAVAILABLE',503);
  return result;
}
function addKnown(a: number | null, b: number | null): number | null { return a===null || b===null ? null : add(a,b); }
function checkedScope(scope: RagRetrievalScope): RagRetrievalScope {
  if (!scope || scope.enforceIsolation !== true || typeof scope.tenantId!=='string' || typeof scope.corpusId!=='string' || !SCOPE.test(scope.tenantId) || !SCOPE.test(scope.corpusId)
    || !Array.isArray(scope.allowedTrustLevels) || scope.allowedTrustLevels.length < 1 || scope.allowedTrustLevels.length > 4
    || scope.allowedTrustLevels.some(level=>!TRUST.has(level)) || new Set(scope.allowedTrustLevels).size !== scope.allowedTrustLevels.length) throw invalid();
  return { tenantId: scope.tenantId, corpusId: scope.corpusId, enforceIsolation:true, allowedTrustLevels:[...scope.allowedTrustLevels].sort() };
}
function writeCursor(after: string, context: string): string { return Buffer.from(JSON.stringify({ version:1, context, after })).toString('base64url'); }
function readCursor(value: string, context: string): string {
  if (typeof value !== 'string' || value.length<1 || value.length>512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
  try {
    const bytes = Buffer.from(value,'base64url');
    if (bytes.length>256 || bytes.toString('base64url')!==value) throw invalid();
    const decoded = new TextDecoder('utf-8',{fatal:true}).decode(bytes), row = JSON.parse(decoded);
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.version!==1 || row.context!==context
      || typeof row.after!=='string' || !UUID.test(row.after) || decoded!==JSON.stringify({version:1,context,after:row.after})) throw invalid();
    return row.after;
  } catch { throw invalid(); }
}
function checkedDocument(row: Record<string,unknown>, scope: RagRetrievalScope): PublicationCatalogDocument {
  if (!row || typeof row!=='object' || Object.keys(row).sort().join(',')!==FIELDS || typeof row.id!=='string' || !UUID.test(row.id)
    || typeof row.enabled!=='boolean' || !['active','deleting'].includes(String(row.lifecycle))
    || !TRUST.has(String(row.trust_level)) || !scope.allowedTrustLevels.includes(row.trust_level as RagTrustLevel)
    || !STATUS.has(row.milvus_status as DocumentIndexStatus) || !STATUS.has(row.elasticsearch_status as DocumentIndexStatus)
    || row.head_revision!==null && (typeof row.head_revision!=='string' || !/^(0|[1-9][0-9]{0,18})$/.test(row.head_revision) || BigInt(row.head_revision)>MAX_REVISION)
    || row.enabled && (row.lifecycle!=='active' || row.head_revision===null)) throw new Error('Invalid catalog summary projection.');
  const createdAt = date(row.created_at), updatedAt = date(row.updated_at);
  if (Date.parse(updatedAt)<Date.parse(createdAt)) throw new Error('Catalog timestamps are inconsistent.');
  return { id:row.id, documentId:text(row.document_id,256), name:text(row.name,1024), contentType:text(row.content_type,255),
    sourceKind:text(row.source_kind,64), byteSize:integer(row.byte_size), chunkCount:row.chunk_count===null?null:integer(row.chunk_count),
    documentVersion:text(row.document_version,256), trustLevel:row.trust_level as RagTrustLevel, createdAt, updatedAt,
    milvusStatus:row.milvus_status as DocumentIndexStatus, elasticsearchStatus:row.elasticsearch_status as DocumentIndexStatus,
    enabled:row.enabled, lifecycle:row.lifecycle as 'active'|'deleting', headRevision:row.head_revision as string|null };
}
function integer(value: unknown): number {
  if (typeof value!=='string' || !/^(0|[1-9][0-9]{0,15})$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Catalog integer is invalid.');
  return Number(value);
}
function text(value:unknown, maximum:number):string {
  if (typeof value!=='string' || !value || value.length>maximum || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Catalog text is invalid.');
  return value;
}
function date(value:unknown):string {
  if (!(value instanceof Date) && (typeof value!=='string' || value.length>128)) throw new Error('Catalog timestamp is invalid.');
  const milliseconds=value instanceof Date?value.getTime():Date.parse(value as string);
  if (!Number.isFinite(milliseconds)) throw new Error('Catalog timestamp is invalid.');
  return new Date(milliseconds).toISOString();
}
function invalid():PublicationCatalogError { return new PublicationCatalogError('DOCUMENT_CATALOG_INVALID',400); }
