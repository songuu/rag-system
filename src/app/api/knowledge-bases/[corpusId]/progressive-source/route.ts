import { NextResponse, type NextRequest } from 'next/server';
import { getPostgresClient } from '@/lib/postgres/client';
import { assertPublicationViewCurrent, readPublicationView } from '@/lib/documents/publication-view';
import { createRetrievalScope } from '@/lib/security/retrieval-scope';
import { RagSecurityError, resolveRagSecurityContext } from '@/lib/security/request-context';
import { REQUEST_LIMITS, RequestValidationError, readJsonObjectWithLimit } from '@/lib/security/request-validation';
import { ProgressiveSourceError, SOURCE_RETRIEVAL_PROFILE, validateRequest, type ProgressiveSourceRequest } from '@/lib/source-retrieval/contracts';
import { runProgressiveSourceRetrieval } from '@/lib/source-retrieval/progressive-runtime';
import { resolveKnowledgeConfig } from '@/lib/knowledge/config-resolver';
import { composeEvidenceContextV2 } from '@/lib/rag/core/context-composer';
import { createMilvusAnswerMessages } from '@/lib/rag/retrieval/ask-route-contract';
import { assertGroundedAnswerPresentation } from '@/lib/rag/retrieval/answer-presentation';
import { createLLM } from '@/lib/model-config';
import { assertCompleteAnswer } from '@/lib/models/answer-output';
import type { RagEvidence } from '@/lib/rag/core/types';
import type { RagTrustLevel } from '@/lib/security/retrieval-scope';
import { RAG_SYNC_REQUEST_BUDGET_MS } from '@/lib/rag/core/request-budgets';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 390;

function canaryEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.RAG_ACCESS_MODE === 'oidc'
    && env.RAG_UNIFIED_PUBLICATION_MODE === 'active'
    && env.RAG_PROGRESSIVE_SOURCE_PROFILE === SOURCE_RETRIEVAL_PROFILE;
}

function answerText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || !('content' in value)) return '';
  const content = value.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(item => item && typeof item === 'object' && typeof item.text === 'string' ? item.text : '').join('');
}

function toRagEvidence(result: Awaited<ReturnType<typeof runProgressiveSourceRetrieval>>): RagEvidence[] {
  return result.evidence.map((item, index) => ({
    id: item.id, tenantId: item.tenantId, corpusId: item.corpusId, documentId: item.documentId,
    documentVersion: item.documentVersion, content: item.content, source: item.source,
    startOffset: item.startOffset, endOffset: item.endOffset, trustLevel: item.trustLevel as RagTrustLevel,
    laneId: item.laneId, retrievalScore: 1 / (index + 1), metadata: { ...item.metadata,
      sourceTextHash: item.sourceTextHash, parserRevision: item.parserRevision },
  }));
}

export async function POST(request: NextRequest, context: { params: Promise<{ corpusId: string }> }) {
  const requestId = crypto.randomUUID();
  try {
    if (!canaryEnabled(process.env)) throw new ProgressiveSourceError('SOURCE_PROFILE_UNAVAILABLE', 'Progressive source retrieval is not enabled.', 503);
    const { corpusId } = await context.params;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(corpusId)) throw new ProgressiveSourceError('SOURCE_REQUEST_INVALID', 'The knowledge base is invalid.', 400);
    const security = await resolveRagSecurityContext(request, { capability: 'query', requestedCorpusId: corpusId, requestIdFactory: () => requestId });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(RAG_SYNC_REQUEST_BUDGET_MS)]);
    const body = await readJsonObjectWithLimit(request, Math.min(REQUEST_LIMITS.askJsonBytes, 64 * 1024));
    const allowedKeys = new Set(['question', 'history', 'documentIds', 'expectedDiscoveryEpoch', 'budget']);
    if (Object.keys(body).some(key => !allowedKeys.has(key))) throw new ProgressiveSourceError('SOURCE_REQUEST_INVALID', 'The source request contains unsupported fields.', 400);
    const input = validateRequest(body as unknown as ProgressiveSourceRequest);
    const db = getPostgresClient();
    if (!db) throw new ProgressiveSourceError('SOURCE_SCOPE_UNAVAILABLE', 'The publication authority is unavailable.', 503);
    const scope = createRetrievalScope({ tenantId: security.tenantId, corpusId: security.corpusId, enforceIsolation: true });
    const view = await readPublicationView(scope, db);
    const result = await runProgressiveSourceRetrieval({ view, scope, client: db, request: input, signal });
    const knowledgeConfig = await resolveKnowledgeConfig(scope, { client: db });
    const active = knowledgeConfig.source === 'active' ? knowledgeConfig.config : null;
    if (!active) throw new ProgressiveSourceError('SOURCE_SCOPE_UNAVAILABLE', 'Progressive source retrieval requires an active knowledge configuration.', 503);
    const model = active.answer.model;
    const maxTokens = active.answer.contextTokenBudget;
    const sourceEvidence = toRagEvidence(result);
    let included = sourceEvidence;
    let pack = composeEvidenceContextV2(included, { maxTokens, scope, order: 'retrieval', includeStructure: true });
    while (pack.truncated && included.length > 0) {
      included = included.slice(0, -1);
      pack = composeEvidenceContextV2(included, { maxTokens, scope, order: 'retrieval', includeStructure: true });
    }
    let answer = '';
    if (included.length > 0 && pack.context.trim()) {
      const llm = createLLM(model, { requestTimeoutMs: RAG_SYNC_REQUEST_BUDGET_MS, requestSignal: signal,
        maxTokens: active?.answer.maxOutputTokens ?? 1024 });
      const generated = await llm.invoke(createMilvusAnswerMessages({ question: input.question, context: pack.context, evidence: included }), { signal });
      assertCompleteAnswer(generated);
      answer = answerText(generated);
      assertGroundedAnswerPresentation(answer, included.length);
    } else {
      answer = '根据当前已发布源文件无法回答该问题。';
    }
    try {
      await assertPublicationViewCurrent(view, scope, db);
    } catch {
      throw new ProgressiveSourceError('SOURCE_EPOCH_CHANGED', 'The published source set changed. Retry discovery.', 409);
    }
    const sourceReferences = included.map((item, index) => ({ number: index + 1, source: item.source, documentId: item.documentId,
      documentVersion: item.documentVersion, startOffset: item.startOffset, endOffset: item.endOffset,
      sourceTextHash: item.metadata?.sourceTextHash ?? null }));
    return NextResponse.json({ success: true, requestId, ...result, answer, evidence: included, sourceReferences,
      contextPacking: { version: pack.version, includedEvidenceIds: pack.includedEvidenceIds, excludedEvidenceIds: pack.excludedEvidenceIds,
        tokenEstimate: pack.tokenEstimate, truncated: pack.truncated }, models: { llm: model, embedding: null },
      modelUsage: { llm: included.length > 0, embedding: false } }, { headers: {
      'cache-control': 'no-store', 'x-rag-route': 'progressive-source', 'x-request-id': requestId,
    } });
  } catch (error) {
    const noStoreHeaders = { 'cache-control': 'no-store' };
    if (error instanceof ProgressiveSourceError) return NextResponse.json({ success: false, requestId, code: error.code, error: error.message }, { status: error.status, headers: noStoreHeaders });
    if (error instanceof RagSecurityError) return NextResponse.json({ success: false, requestId, code: error.code, error: error.message }, { status: error.status, headers: noStoreHeaders });
    if (error instanceof RequestValidationError) return NextResponse.json({ success: false, requestId, code: error.code, error: error.message }, { status: error.status, headers: noStoreHeaders });
    return NextResponse.json({ success: false, requestId, code: 'SOURCE_READ_UNAVAILABLE', error: 'Progressive source retrieval is unavailable.' }, { status: 503, headers: noStoreHeaders });
  }
}
