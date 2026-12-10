import { NextRequest, NextResponse } from 'next/server';
import { getUnifiedPublicationWriteBlock } from '@/lib/security/unified-publication-write-guard';
import {
  DocumentCatalogUnavailableError,
  listDocumentCatalog,
  listDocumentCatalogPage,
  summarizeDocumentCatalog,
} from '@/lib/documents/document-catalog';
import { PublicationCatalogError, summarizePublicationCatalog } from '@/lib/documents/publication-catalog';
import { getElasticsearchRuntimeConfig } from '@/lib/elasticsearch/config';
import { redactErrorForLog } from '@/lib/security/error-redaction';
import {
  RagSecurityError,
  assertCapability,
  resolveRagSecurityContext,
} from '@/lib/security/request-context';
import { createRetrievalScope } from '@/lib/security/retrieval-scope';
import { DocumentLifecycleError, deleteManagedDocument, parseDocumentMutation, setManagedDocumentEnabled } from '@/lib/documents/document-lifecycle';
import { PostgresDocumentLifecycleStore } from '@/lib/documents/postgres-document-lifecycle-store';

export const runtime = 'nodejs';

const CATALOG_HEADERS = { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie, x-rag-workspace-id, x-rag-corpus-id' };

export async function GET(request: NextRequest) {
  const requestId = resolveRequestId(request);
  const response = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, { status, headers: CATALOG_HEADERS });
  try {
    const { searchParams } = new URL(request.url);
    const securityContext = await resolveRagSecurityContext(request, {
      capability: 'query',
      requestedCorpusId: searchParams.get('corpusId') || undefined,
      requestIdFactory: () => requestId,
    });
    // A cursor can resume an ordering position; it never supplies authority.
    const query = parseCatalogQuery(searchParams);
    if (query.includeInactive) assertCapability(securityContext, 'ingest');
    const scope = createRetrievalScope({
      tenantId: securityContext.tenantId,
      corpusId: securityContext.corpusId,
      enforceIsolation: true,
    });
    const mode = process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase();
    if (mode !== undefined && mode !== 'off') {
      if (mode !== 'active') throw new DocumentCatalogUnavailableError('Publication configuration is invalid.');
      const catalog = await listDocumentCatalogPage({ scope, pageSize: query.pageSize,
        ...(query.cursor ? { cursor: query.cursor } : {}), includeInactive: query.includeInactive, signal: request.signal });
      return response({ success: true, documents: catalog.documents,
        summary: summarizePublicationCatalog(catalog.documents, getElasticsearchRuntimeConfig().mode),
        page: catalog.page, summaryScope: 'page', requestId });
    }
    if (query.cursor !== undefined || searchParams.has('includeInactive') || query.pageSize !== 50) {
      throw new CatalogQueryError('DOCUMENT_CATALOG_PAGINATION_UNAVAILABLE', '当前目录模式不支持分页或停用文档查询。', 422);
    }
    const documents = await listDocumentCatalog({ scope, signal: request.signal });
    return response({ success: true, documents,
      summary: summarizeDocumentCatalog(documents, getElasticsearchRuntimeConfig().mode),
      page: null, summaryScope: 'catalog', requestId });
  } catch (error) {
    console.error(`[Documents API] requestId=${requestId}`, redactErrorForLog(error));
    if (error instanceof RagSecurityError) {
      return response({ success: false, ...error.toResponseBody() }, error.status);
    }
    if (error instanceof CatalogQueryError || error instanceof PublicationCatalogError || error instanceof DocumentCatalogUnavailableError) {
      return response({ success: false, error: { code: error.code, message: error.message }, requestId }, error.status);
    }
    return response({ success: false,
      error: { code: 'DOCUMENT_CATALOG_UNAVAILABLE', message: '无法读取文档目录，请稍后重试。' }, requestId }, 503);
  }
}

class CatalogQueryError extends Error {
  readonly code: string;
  readonly status: 400 | 422;
  constructor(code: string, message: string, status: 400 | 422) { super(message); this.name = 'CatalogQueryError'; this.code = code; this.status = status; }
}
function parseCatalogQuery(params: URLSearchParams): { pageSize: number; cursor?: string; includeInactive: boolean } {
  const allowed = new Set(['corpusId', 'pageSize', 'cursor', 'includeInactive']);
  for (const [name, value] of params) {
    if (!allowed.has(name) || params.getAll(name).length !== 1 || !value) throw invalidCatalogQuery();
  }
  const size = params.get('pageSize');
  if (size !== null && (!/^[1-9][0-9]{0,2}$/.test(size) || Number(size) > 200)) throw invalidCatalogQuery();
  const cursor = params.get('cursor');
  if (cursor !== null && (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor))) throw invalidCatalogQuery();
  const inactive = params.get('includeInactive');
  if (inactive !== null && inactive !== 'true' && inactive !== 'false') throw invalidCatalogQuery();
  return { pageSize: size === null ? 50 : Number(size), ...(cursor === null ? {} : { cursor }), includeInactive: inactive === 'true' };
}
function invalidCatalogQuery() { return new CatalogQueryError('INVALID_DOCUMENT_CATALOG_QUERY', '文档目录查询参数无效。', 400); }

export async function PATCH(request: NextRequest) { return mutateDocument(request, 'PATCH'); }
export async function DELETE(request: NextRequest) { return mutateDocument(request, 'DELETE'); }

async function mutateDocument(request: NextRequest, method: 'PATCH' | 'DELETE') {
  const requestId = resolveRequestId(request);
  try {
    const context = await resolveRagSecurityContext(request, {
      capability: method === 'DELETE' ? 'delete-document' : 'ingest',
      requestedCorpusId: new URL(request.url).searchParams.get('corpusId') || undefined,
      requestIdFactory: () => requestId,
    });
    const block = getUnifiedPublicationWriteBlock();
    if (block) return NextResponse.json({ success: false, error: { code: block.code, message: block.message }, requestId }, { status: block.status });
    let body: unknown;
    try { body = await request.json(); } catch {
      throw new DocumentLifecycleError('INVALID_DOCUMENT_MUTATION', '请求内容必须为 JSON。', 400);
    }
    const mutation = parseDocumentMutation(body, method);
    const scope = createRetrievalScope({ tenantId: context.tenantId, corpusId: context.corpusId, enforceIsolation: true });
    if (method === 'PATCH') {
      await setManagedDocumentEnabled({ id: mutation.id, scope, enabled: mutation.enabled! }, new PostgresDocumentLifecycleStore());
    } else {
      const { createDocumentDeletionPorts } = await import('@/lib/documents/document-lifecycle-runtime');
      await deleteManagedDocument({ id: mutation.id, scope }, createDocumentDeletionPorts());
    }
    return NextResponse.json({ success: true, id: mutation.id, ...(method === 'PATCH' ? { enabled: mutation.enabled } : {}), requestId });
  } catch (error) {
    console.error(`[Documents API] ${method} requestId=${requestId}`, redactErrorForLog(error));
    if (error instanceof RagSecurityError) {
      return NextResponse.json({ success: false, ...error.toResponseBody() }, { status: error.status });
    }
    if (error instanceof DocumentLifecycleError || error instanceof DocumentCatalogUnavailableError) {
      return NextResponse.json({ success: false, error: { code: error.code, message: error.message }, requestId }, { status: error.status });
    }
    return NextResponse.json({ success: false, error: { code: 'DOCUMENT_MUTATION_FAILED', message: '文档操作失败，请刷新状态后重试。' }, requestId }, { status: 500 });
  }
}

function resolveRequestId(request: NextRequest): string {
  const supplied = request.headers.get('x-request-id')?.trim();
  return supplied && supplied.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(supplied)
    ? supplied
    : crypto.randomUUID();
}
