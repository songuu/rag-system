import { NextResponse } from 'next/server';
import { RagSecurityError, resolveRagSecurityContext } from '@/lib/security/request-context';
import { PostgresRetrievalRecordStore } from '@/lib/documents/postgres-retrieval-record-store';
import { createRetrievalRecordTransactionRunner } from '@/lib/documents/retrieval-record-database';
import { decodeRetrievalRecordCursor, isRetrievalExecutionId, parseRetrievalRecordPage, requireRetrievalRecordProfile,
  retrievalRecordPageSize, RetrievalRecordError } from '@/lib/documents/retrieval-record';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: { params: Promise<{ corpusId: string }> }) {
  const supplied = request.headers.get('x-request-id')?.trim();
  const requestId = supplied && /^[A-Za-z0-9._:-]{1,128}$/.test(supplied) ? supplied : crypto.randomUUID();
  const headers = { 'Cache-Control': 'no-store' };
  try {
    const { corpusId } = await context.params;
    const security = await resolveRagSecurityContext(request, { capability: 'query', requestedCorpusId: corpusId, requestIdFactory: () => requestId });
    requireRetrievalRecordProfile(process.env);
    if (security.accessMode !== 'oidc' || !security.enforceIsolation || security.corpusId !== corpusId) throw new RetrievalRecordError();
    const authorization = { actorId: security.actorId, tenantId: security.tenantId, corpusId: security.corpusId,
      role: security.role, accessMode: security.accessMode, requestId: security.requestId,
      ...(security.apiCredentialId ? { apiCredentialId: security.apiCredentialId } : {}) };
    const query = new URL(request.url).searchParams;
    const allowed = ['pageSize', 'cursor', 'focusExecutionId'];
    for (const key of query.keys()) if (!allowed.includes(key) || query.getAll(key).length !== 1) throw invalid();
    const suppliedSize = query.get('pageSize');
    if (suppliedSize !== null && !/^[1-9][0-9]{0,2}$/.test(suppliedSize)) throw invalid();
    const pageSize = retrievalRecordPageSize(suppliedSize === null ? undefined : Number(suppliedSize));
    const cursor = query.get('cursor') ?? undefined, focusExecutionId = query.get('focusExecutionId') ?? undefined;
    if (focusExecutionId !== undefined && (cursor !== undefined || !isRetrievalExecutionId(focusExecutionId))) throw invalid();
    if (cursor !== undefined) decodeRetrievalRecordCursor(cursor, authorization, pageSize);
    const stored = await new PostgresRetrievalRecordStore(createRetrievalRecordTransactionRunner()).listOwn({ authorization, pageSize,
      ...(cursor !== undefined ? { cursor } : {}), ...(focusExecutionId !== undefined ? { focusExecutionId } : {}) });
    let page;
    try {
      page = parseRetrievalRecordPage(stored, authorization, pageSize);
      if (focusExecutionId === undefined ? page.focus !== null : page.focus?.executionId !== focusExecutionId) throw new RetrievalRecordError();
    } catch { throw new RetrievalRecordError(); }
    return NextResponse.json({ success: true, ...page }, { headers });
  } catch (error) {
    if (error instanceof RagSecurityError) return NextResponse.json({ success: false, ...error.toResponseBody() }, { status: error.status, headers });
    const safe = error instanceof RetrievalRecordError ? error : new RetrievalRecordError();
    return NextResponse.json({ success: false, error: { code: safe.code, message: safe.message }, requestId }, { status: safe.status, headers });
  }
}

function invalid() { return new RetrievalRecordError('INVALID_RETRIEVAL_RECORD_REQUEST'); }
