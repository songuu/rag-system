import { getElasticsearchRuntimeConfig, type ElasticsearchRolloutMode } from '../elasticsearch/config';
import { getPostgresClient, queryPostgres, type PostgresQueryClient } from '../postgres/client';
import {
  assertPostgresPersistenceConfigured,
  getPostgresRuntimeConfig,
  shouldUsePostgresPersistence,
} from '../postgres/env';
import type { RagRetrievalScope, RagTrustLevel } from '../security/retrieval-scope';
import type { PublishedDocumentView } from './publication-view';
import { publicationReadWithin } from './publication-read-deadline';
import type { PublicationCatalogPage } from './publication-catalog-contract';

export type DocumentIndexStatus = 'ready' | 'pending' | 'failed' | 'disabled' | 'unknown' | 'stale';

export interface DocumentCatalogItem {
  id: string;
  documentId: string;
  name: string;
  contentType: string;
  sourceKind: string;
  byteSize: number;
  chunkCount: number;
  documentVersion: string;
  trustLevel: RagTrustLevel;
  createdAt: string;
  updatedAt: string;
  milvusStatus: DocumentIndexStatus;
  elasticsearchStatus: DocumentIndexStatus;
  enabled: boolean;
  lifecycle: 'active' | 'deleting';
}

export interface DocumentCatalogRow {
  id: string;
  external_document_id: string | null;
  original_name: string;
  content_type: string;
  byte_size: string | number;
  metadata: unknown;
  created_at: string | Date;
  updated_at: string | Date;
  lexical_chunk_count: string | number;
  lexical_event_status: 'published' | 'pending' | 'failed' | null;
  lexical_event_version: string | null;
  lexical_event_type: 'upsert' | 'delete' | null;
}

export interface DocumentCatalogSummary {
  documentCount: number;
  enabledDocumentCount: number;
  disabledDocumentCount: number;
  /** Stored chunks are retained when retrieval is disabled. */
  chunkCount: number;
  searchableChunkCount: number;
  disabledChunkCount: number;
  byteSize: number;
  /** Unknown until both backends have been independently read back. */
  syncedCount: number | null;
  /** Acknowledged current-version ES projection; this is not a live index readback. */
  lexicalProjectedCount: number;
  elasticsearchMode: ElasticsearchRolloutMode;
}

export function summarizeDocumentCatalog(
  documents: readonly DocumentCatalogItem[],
  elasticsearchMode: ElasticsearchRolloutMode
): DocumentCatalogSummary {
  const summary: DocumentCatalogSummary = {
    documentCount: documents.length, enabledDocumentCount: 0, disabledDocumentCount: 0,
    chunkCount: 0, searchableChunkCount: 0, disabledChunkCount: 0,
    byteSize: 0, syncedCount: null, lexicalProjectedCount: 0, elasticsearchMode,
  };
  for (const document of documents) {
    summary.chunkCount += document.chunkCount;
    summary.byteSize += document.byteSize;
    if (document.enabled && document.lifecycle === 'active') {
      summary.enabledDocumentCount++;
      summary.searchableChunkCount += document.chunkCount;
    } else {
      summary.disabledDocumentCount++;
      summary.disabledChunkCount += document.chunkCount;
    }
    // An acknowledged ES projection is not a live readback from both indexes.
    if (document.elasticsearchStatus === 'ready') summary.lexicalProjectedCount++;
  }
  return summary;
}

export class DocumentCatalogUnavailableError extends Error {
  readonly code = 'DOCUMENT_CATALOG_REQUIRES_POSTGRES';
  readonly status = 503;

  constructor(message = 'Document catalog requires PostgreSQL persistence.') {
    super(message);
    this.name = 'DocumentCatalogUnavailableError';
  }
}

export interface DocumentCatalogPageInput {
  scope:RagRetrievalScope;
  pageSize?:number;
  cursor?:string;
  includeInactive?:boolean;
  signal?:AbortSignal;
}

/** Management pages use canonical summaries, never the retrieval view/chunk whitelist. */
export async function listDocumentCatalogPage(input:DocumentCatalogPageInput):Promise<PublicationCatalogPage> {
  if(process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase()!=='active')
    throw new DocumentCatalogUnavailableError('Paged publication catalog requires active unified publication.');
  const config=getPostgresRuntimeConfig();
  if(!shouldUsePostgresPersistence(config))throw new DocumentCatalogUnavailableError();
  assertPostgresPersistenceConfigured(config);
  const client=getPostgresClient(config);
  if(!client)throw new DocumentCatalogUnavailableError('PostgreSQL document catalog is not configured.');
  const signal=AbortSignal.any([AbortSignal.timeout(30_000),...(input.signal?[input.signal]:[])]);
  const read=await publicationCatalogReader(client,signal);
  return read({...input,pageSize:input.pageSize??50,includeInactive:input.includeInactive??false,signal});
}

async function publicationCatalogReader(client:PostgresQueryClient,signal:AbortSignal) {
  const [{readPublicationCatalogPage},{assertPublicationCatalogPostgresCapability}]=await Promise.all([
    import('./publication-catalog'),import('./publication-reader-capability')]);
  await publicationReadWithin(()=>assertPublicationCatalogPostgresCapability(client),signal);
  return (input:DocumentCatalogPageInput)=>publicationReadWithin(()=>readPublicationCatalogPage(client,{
    ...input,scope:{...input.scope,enforceIsolation:true},pageSize:input.pageSize??50,includeInactive:input.includeInactive??false,
  }),signal);
}

export async function listDocumentCatalog(input: {
  scope: RagRetrievalScope;
  limit?: number;
  signal?: AbortSignal;
}): Promise<DocumentCatalogItem[]> {
  const limit = input.limit ?? 500;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
    throw new Error('Document catalog limit must be between 1 and 1000.');
  }
  const config = getPostgresRuntimeConfig();
  if (!shouldUsePostgresPersistence(config)) throw new DocumentCatalogUnavailableError();
  assertPostgresPersistenceConfigured(config);
  const client = getPostgresClient(config);
  if (!client) throw new DocumentCatalogUnavailableError('PostgreSQL document catalog is not configured.');

  const publicationMode=process.env.RAG_UNIFIED_PUBLICATION_MODE;
  if(publicationMode!==undefined&&publicationMode.trim().toLowerCase()!=='off') {
    if(publicationMode.trim().toLowerCase()!=='active')throw new DocumentCatalogUnavailableError('Publication configuration is invalid.');
    const signal=AbortSignal.any([AbortSignal.timeout(30_000),...(input.signal?[input.signal]:[])]);
    const read=await publicationCatalogReader(client,signal);
    const pageSize=Math.min(limit,200), documents:DocumentCatalogItem[]=[], seen=new Set<string>();
    let cursor:string|undefined;
    do {
      const page=await read({scope:input.scope,pageSize,cursor,includeInactive:false,signal});
      for(const document of page.documents){
        if(document.chunkCount===null)throw new DocumentCatalogUnavailableError('Published catalog chunk summaries are unavailable.');
        documents.push({...document,chunkCount:document.chunkCount});
        if(documents.length===limit)break;
      }
      if(documents.length===limit||!page.page.hasMore)break;
      if(!page.documents.length||!page.page.nextCursor||seen.has(page.page.nextCursor))
        throw new DocumentCatalogUnavailableError('Publication catalog pagination did not advance.');
      cursor=page.page.nextCursor;seen.add(cursor);
    }while(documents.length<limit);
    return documents;
  }

  const result = await queryPostgres<DocumentCatalogRow>(
    client,
    `select asset.id::text, asset.external_document_id, asset.original_name,
            asset.content_type, asset.byte_size, asset.metadata,
            asset.created_at, asset.updated_at,
            coalesce(lexical.chunk_count, 0)::bigint as lexical_chunk_count,
            case
              when latest_event.dead_lettered_at is not null then 'failed'
              when latest_event.published_at is not null then 'published'
              when latest_event.id is not null then 'pending'
              else null
            end as lexical_event_status,
            latest_event.document_version as lexical_event_version,
            latest_event.event_type as lexical_event_type
     from public.document_assets asset
     left join lateral (
       select count(*)::bigint as chunk_count
       from public.elasticsearch_lexical_chunks chunk
       where chunk.tenant_id = asset.tenant_id
         and chunk.corpus_id = asset.corpus_id
         and chunk.document_id = asset.external_document_id
         and chunk.document_version = coalesce(
           nullif(btrim(asset.metadata #>> '{document,documentVersion}'), ''),
           nullif(btrim(asset.metadata #>> '{document,document_version}'), ''),
           nullif(btrim(asset.metadata #>> '{document,sourceHash}'), ''),
           nullif(btrim(asset.metadata #>> '{document,source_hash}'), '')
         )
     ) lexical on true
     left join lateral (
       select event.id, event.published_at, event.dead_lettered_at, event.document_version, event.event_type
       from public.elasticsearch_lexical_outbox event
       where event.tenant_id = asset.tenant_id
         and event.corpus_id = asset.corpus_id
         and event.document_id = asset.external_document_id
       order by event.sequence desc
       limit 1
     ) latest_event on true
     where asset.tenant_id = $1 and asset.corpus_id = $2
       and asset.external_document_id is not null
       and asset.metadata ? 'source_kind'
       and coalesce(asset.metadata->>'lifecycle', 'active') <> 'deleted'
       and coalesce(
         nullif(asset.metadata #>> '{document,trustLevel}', ''),
         nullif(asset.metadata #>> '{document,trust_level}', ''),
         'external'
       ) = any($3::text[])
     order by asset.updated_at desc
     limit $4`,
    [
      input.scope.tenantId,
      input.scope.corpusId,
      [...input.scope.allowedTrustLevels],
      limit,
    ],
    'list canonical document catalog'
  );
  const elasticsearchMode = getElasticsearchRuntimeConfig().mode;
  return result.rows.map(row => toDocumentCatalogItem(row, elasticsearchMode));
}

export function toDocumentCatalogItem(
  row: DocumentCatalogRow,
  elasticsearchMode: ElasticsearchRolloutMode
): DocumentCatalogItem {
  const metadata = record(row.metadata);
  const document = record(metadata.document);
  const documentId = safeString(row.external_document_id) || row.id;
  const sourceKind = safeString(metadata.source_kind) || contentTypeKind(row.content_type);
  const documentVersion = firstString(
    document.documentVersion,
    document.document_version,
    document.sourceHash,
    document.source_hash
  ) || 'unknown';
  const trustLevel = normalizeTrustLevel(
    firstString(document.trustLevel, document.trust_level) || 'external'
  );
  // Asset metadata describes the past write, not a live Milvus readback.
  const milvusStatus = 'unknown';
  const lexicalChunkCount = safeNonNegativeInteger(row.lexical_chunk_count);

  return {
    id: row.id,
    documentId,
    name: row.original_name,
    contentType: row.content_type,
    sourceKind,
    byteSize: safeNonNegativeInteger(row.byte_size),
    chunkCount: safeNonNegativeInteger(metadata.chunks),
    documentVersion,
    trustLevel,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    milvusStatus,
    elasticsearchStatus: elasticsearchStatus(
      elasticsearchMode,
      row,
      documentVersion,
      lexicalChunkCount,
      safeNonNegativeInteger(metadata.chunks)
    ),
    enabled: metadata.retrieval_enabled !== false && !['deleting', 'deleted'].includes(String(metadata.lifecycle)),
    lifecycle: metadata.lifecycle === 'deleting' ? 'deleting' : 'active',
  };
}

/** A published head attests the publisher's readback, not a fresh backend audit. */
export function toPublishedDocumentCatalogItem(document:PublishedDocumentView):DocumentCatalogItem {
  if(!Number.isSafeInteger(document.byteSize)||document.byteSize===null||document.byteSize<1||!document.createdAt)
    throw new DocumentCatalogUnavailableError('Published catalog metadata is unavailable.');
  return {id:document.assetId,documentId:document.documentId,name:document.originalName,contentType:document.contentType,
    sourceKind:document.sourceKind,byteSize:document.byteSize,chunkCount:document.milvus.chunks.length,
    documentVersion:document.contentVersion,trustLevel:document.milvus.chunks[0].trustLevel,createdAt:toIso(document.createdAt),
    updatedAt:toIso(new Date(Math.max(Date.parse(document.milvusVerifiedAt),Date.parse(document.elasticsearchVerifiedAt)))),
    milvusStatus:'ready',elasticsearchStatus:'ready',enabled:true,lifecycle:'active'};
}

function elasticsearchStatus(
  mode: ElasticsearchRolloutMode,
  row: DocumentCatalogRow,
  documentVersion: string,
  lexicalChunkCount: number,
  expectedChunkCount: number
): DocumentIndexStatus {
  if (mode === 'off') return 'disabled';
  if (documentVersion === 'unknown') return 'unknown';
  if (row.lexical_event_status === null) return 'pending';
  if (row.lexical_event_type !== 'upsert' || row.lexical_event_version !== documentVersion) return 'stale';
  if (row.lexical_event_status === 'failed') return 'failed';
  if (row.lexical_event_status === 'pending') return 'pending';
  if (expectedChunkCount === 0) return 'unknown';
  return lexicalChunkCount === expectedChunkCount ? 'ready' : 'stale';
}

function contentTypeKind(contentType: string): string {
  const value = contentType.toLowerCase();
  if (value.includes('pdf')) return 'pdf';
  if (value.includes('word')) return 'docx';
  if (value.includes('sheet') || value.includes('excel')) return 'xlsx';
  if (value.includes('json')) return 'json';
  if (value.includes('markdown')) return 'markdown';
  if (value.includes('uri')) return 'url';
  return 'text';
}

function normalizeTrustLevel(value: string): RagTrustLevel {
  return value === 'trusted' || value === 'reviewed' || value === 'quarantined'
    ? value
    : 'external';
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function firstString(...values: unknown[]): string | undefined {
  return values.map(safeString).find(Boolean);
}

function safeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function safeNonNegativeInteger(value: unknown): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function toIso(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}
