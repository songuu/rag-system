import { NextRequest, NextResponse } from 'next/server';
import { getPostgresClient } from '@/lib/postgres/client';
import { PublicationRequestQueue } from '@/lib/documents/publication-request-queue';
import { assertIngestionRetryPostgresCapability, assertPublicationQueuePostgresCapability } from '@/lib/documents/publication-reader-capability';
import { canRagCapability, RagSecurityError, resolveRagSecurityContext } from '@/lib/security/request-context';
import { redactErrorForLog } from '@/lib/security/error-redaction';
import { readJsonObjectWithLimit, RequestValidationError } from '@/lib/security/request-validation';
import { receiveIngestionUpload } from '@/lib/documents/ingestion-upload';
import { PostgresIngestionJobStore } from '@/lib/documents/postgres-ingestion-job-store';
import { PostgresIngestionRetryStore } from '@/lib/documents/postgres-ingestion-retry-store';
import { acceptIngestionRetryRequest, readIngestionRetryRequest } from '@/lib/documents/ingestion-retry-http';
import { IngestionRetryError, ingestionRetryFailure } from '@/lib/documents/ingestion-retry';
import { parseIngestionRetryEligibilityQuery, parseIngestionRetryEligibility } from '@/lib/documents/ingestion-retry-eligibility';
import { IngestionError, INGESTION_MAX_SOURCE_BYTES, INGESTION_PREVIEW_MAX_BYTES } from '@/lib/documents/ingestion-job-store';
import { resolveKnowledgeConfig } from '@/lib/knowledge/config-resolver';
import { KnowledgeConfigError } from '@/lib/knowledge/config-store';

export const runtime = 'nodejs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Accepts a single immutable snapshot; acceptance never means publication. */
export async function POST(request: NextRequest) {
  const correlationId = crypto.randomUUID();
  try {
    const context = await resolveRagSecurityContext(request, { capability: 'ingest', requestIdFactory: () => correlationId });
    const actions = new URL(request.url).searchParams.getAll('action');
    if (actions.length > 1 || actions.length === 1 && !['cancel','retry'].includes(actions[0])) throw new IngestionError('INGESTION_INVALID');
    const cancelling = actions[0] === 'cancel';
    const retrying = actions[0] === 'retry';
    // Pausing intake must not remove a caller's ability to stop accepted work.
    if (!cancelling && (process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() !== 'active'
      || process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS !== 'true')) {
      return response({ success: false, error: { code: 'PUBLICATION_INGEST_UNAVAILABLE', message: '发布暂不可用。' } }, 503);
    }
    const client = getPostgresClient();
    if (!client) return response({ success: false, error: { code: 'PUBLICATION_INGEST_UNAVAILABLE', message: '发布暂不可用。' } }, 503);
    await assertPublicationQueuePostgresCapability(client);
    if (retrying) {
      await assertIngestionRetryPostgresCapability(client);
      const result=await acceptIngestionRetryRequest(request,context,{store:new PostgresIngestionRetryStore(client),
        resolveKnowledge:scope=>resolveKnowledgeConfig(scope,{client})});
      return response(result,202);
    }
    const store = new PostgresIngestionJobStore(client);
    if (cancelling) {
      const input = await readJsonObjectWithLimit(request, 1024);
      if (Object.keys(input).length !== 1 || typeof input.requestId !== 'string' || !UUID.test(input.requestId)) throw new IngestionError('INGESTION_INVALID');
      const job = await store.cancel({ tenantId: context.tenantId, corpusId: context.corpusId }, input.requestId.toLowerCase());
      if (!job) return response({ success: false, error: { code: 'INGESTION_NOT_FOUND', message: 'The requested resource is unavailable.' } }, 404);
      return response({ success: true, requestId: job.requestId, documentId: job.documentId, ingestionState: job.state }, 200);
    }
    const { job, replayed } = await receiveIngestionUpload(request, context, { store,
      resolveKnowledge: scope => resolveKnowledgeConfig(scope, { client }) });
    return response({ success: true, status: 'accepted', requestId: job.requestId,
      documentId: job.documentId, ingestionState: job.state, replayed }, 202);
  } catch (error) {
    if (error instanceof RagSecurityError) return response({ success: false, ...error.toResponseBody() }, error.status);
    if (error instanceof IngestionRetryError) return response(ingestionRetryFailure(error),error.status);
    if (error instanceof KnowledgeConfigError) return response({ success: false,
      error: { code: error.code, message: error.message } }, error.status);
    if (error instanceof IngestionError) return response({ success: false,
      ...(error.code === 'INGESTION_UNKNOWN' ? { status: 'unknown',
        ...(error.requestId && UUID.test(error.requestId) ? { requestId: error.requestId.toLowerCase(), documentId: `upload:${error.requestId.toLowerCase()}` } : {}) } : {}),
      error: { code: error.code, message: error.message } }, error.status);
    console.error(`[Publication enqueue] requestId=${correlationId}`, redactErrorForLog(error));
    if (error instanceof RequestValidationError) return response({ success: false,
      error: { code: error.code, message: '发布请求参数无效。' } }, error.status);
    if (error && typeof error === 'object' && 'status' in error && error.status === 400) return response({ success: false,
      error: { code: 'INVALID_PUBLICATION_REQUEST', message: '发布请求参数无效。' } }, 400);
    return response({ success: false, error: { code: 'PUBLICATION_INGEST_UNAVAILABLE', message: '发布暂不可用。' } }, 503);
  }
}

/** A control-plane snapshot; this endpoint does not attest backend seals. */
export async function GET(request: NextRequest) {
  const correlationId = crypto.randomUUID();
  try {
    const params = new URL(request.url).searchParams;
    const capabilitySnapshot=params.getAll('action').length===1&&params.get('action')==='capabilities';
    const context = await resolveRagSecurityContext(request, {
      capability: capabilitySnapshot?'query':'ingest', requestedCorpusId: params.get('corpusId') || undefined,
      requestIdFactory: () => correlationId,
    });
    if (capabilitySnapshot) {
      const unified = process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() === 'active';
      return response({ success: true, mode: unified ? 'unified' : 'legacy',
        acceptsUploads: canRagCapability(context,'ingest')&&(!unified || process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS === 'true'),
        maxFileBytes: INGESTION_MAX_SOURCE_BYTES, previewMaxBytes: INGESTION_PREVIEW_MAX_BYTES }, 200);
    }
    if (params.getAll('action').includes('retry-eligibility')) {
      const parentRequestId=parseIngestionRetryEligibilityQuery(params);
      const client=getPostgresClient();
      if(!client)return response({success:false,error:{code:'PUBLICATION_STATUS_UNAVAILABLE',message:'发布状态暂不可用。'}},503);
      await assertPublicationQueuePostgresCapability(client);
      await assertIngestionRetryPostgresCapability(client);
      const result=await new PostgresIngestionRetryStore(client).getEligibility({tenantId:context.tenantId,corpusId:context.corpusId,
        actorId:context.actorId,accessMode:context.accessMode,role:context.role,parentRequestId,
        ...(context.apiCredentialId?{apiCredentialId:context.apiCredentialId}:{})});
      return response(parseIngestionRetryEligibility(result,parentRequestId),200);
    }
    if (params.get('action')==='retry') {
      const client=getPostgresClient();
      if(!client)return response({success:false,error:{code:'PUBLICATION_STATUS_UNAVAILABLE',message:'发布状态暂不可用。'}},503);
      await assertPublicationQueuePostgresCapability(client);
      await assertIngestionRetryPostgresCapability(client);
      return response(await readIngestionRetryRequest(params,context,{store:new PostgresIngestionRetryStore(client)}),200);
    }
    const ids = params.getAll('requestId');
    const docs = params.getAll('documentId');
    if (ids.length !== 1 || docs.length !== 1
      || !UUID.test(ids[0])
      || !docs[0] || docs[0] !== docs[0].trim() || docs[0].length > 256 || /[\u0000-\u001f\u007f]/.test(docs[0])) {
      return response({ success: false, error: { code: 'INVALID_PUBLICATION_REQUEST', message: '发布请求参数无效。' } }, 400);
    }
    const client = getPostgresClient();
    if (!client) return response({ success: false, error: { code: 'PUBLICATION_STATUS_UNAVAILABLE', message: '发布状态暂不可用。' } }, 503);
    await assertPublicationQueuePostgresCapability(client);
    const scope = { tenantId: context.tenantId, corpusId: context.corpusId };
    const job = await new PostgresIngestionJobStore(client).get(scope, ids[0].toLowerCase());
    const externalRequestId = job?.requestId ?? ids[0];
    if (job) {
      const requestedDocument = docs[0].startsWith('upload:') && UUID.test(docs[0].slice(7))
        ? 'upload:' + docs[0].slice(7).toLowerCase() : docs[0];
      if (job.documentId !== requestedDocument) return response({ success: true, requestId: externalRequestId,
        status: { state: 'unknown', backendVerified: false } }, 200);
      if (job.state === 'queued' || job.state === 'running') return response({ success: true, requestId: externalRequestId,
        status: { ingestionState: job.state, queueState: 'queued', attemptState: job.state === 'running' ? 'staging' : 'queued',
          currentlyActive: false, backendVerified: false } }, 200);
      if (job.state === 'failed' || job.state === 'cancelled') return response({ success: true, requestId: externalRequestId,
        status: { ingestionState: job.state, attemptState: 'failed', currentlyActive: false, backendVerified: false,
          error: { code: job.errorCode ?? (job.state === 'cancelled' ? 'INGESTION_CANCELLED' : 'INGESTION_FAILED') } } }, 200);
    }
    const result = await new PublicationRequestQueue(client).result(job?.id ?? ids[0].toLowerCase(), {
      tenantId: context.tenantId, corpusId: context.corpusId, documentId: job?.documentId ?? docs[0],
    });
    // Absence can race an uncommitted enqueue, so it must not become a 404 or a failure.
    return response({ success: true, requestId: externalRequestId, status: result ? {
      ...(job ? { ingestionState: job.state } : {}),
      queueState: result.queueState, attemptState: result.attemptState,
      currentlyActive: result.currentlyActive, generation: result.generation,
      headRevision: result.headRevision, backendVerified: false,
    } : { state: 'unknown', backendVerified: false, ...(job ? { ingestionState: job.state } : {}) } }, 200);
  } catch (error) {
    console.error(`[Publication status] requestId=${correlationId}`, redactErrorForLog(error));
    if (error instanceof RagSecurityError) return response({ success: false, ...error.toResponseBody() }, error.status);
    if (error instanceof IngestionRetryError) return response(ingestionRetryFailure(error),error.status);
    if (error instanceof IngestionError || error instanceof KnowledgeConfigError) return response({ success: false,
      error: { code: error.code, message: error.message } }, error.status);
    return response({ success: false, error: { code: 'PUBLICATION_STATUS_UNAVAILABLE', message: '发布状态暂不可用。' } }, 503);
  }
}

function response(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}
