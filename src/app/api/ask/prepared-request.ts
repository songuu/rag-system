import type { NextRequest } from 'next/server';
import { REQUEST_LIMITS, RequestValidationError, readJsonObjectWithLimit, validateAskInput } from '@/lib/security/request-validation';
import type { ValidatedAskInput } from '@/lib/security/request-validation';
import { resolveRagSecurityContext } from '@/lib/security/request-context';
import type { RagSecurityContext } from '@/lib/security/request-context';
import { throwIfRagRequestAborted } from '@/lib/rag/core/cancellation';
import { citationPartition } from '@/lib/rag/citations/locator-codec';

export interface PreparedAskRequest {
  requestId: string;
  body: Record<string, unknown>;
  input: ValidatedAskInput;
  securityContext: RagSecurityContext;
}

export function resolveAskRequestId(request: NextRequest): string {
  const supplied = request.headers.get('x-request-id')?.trim();
  return supplied && supplied.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(supplied)
    ? supplied : crypto.randomUUID();
}

export function assertLegacyDurableActorAccess(security: RagSecurityContext, status: 410 | 422 = 422): void {
  // Legacy checkpoint locators are corpus-scoped and cannot authorize the
  // owner of an explicitly supplied thread. Do not reopen them for OIDC users.
  if (security.accessMode === 'oidc') {
    throw new RequestValidationError('OIDC_DURABLE_UNSUPPORTED', 'Durable ask is unavailable for this authentication mode.', status);
  }
}

export async function prepareAskRequest(request: NextRequest, requestId: string): Promise<PreparedAskRequest> {
  throwIfRagRequestAborted(request.signal);
  const body = await readJsonObjectWithLimit(request, REQUEST_LIMITS.askJsonBytes);
  throwIfRagRequestAborted(request.signal);
  const input = validateAskInput(body);
  const securityContext = await resolveRagSecurityContext(request, {
    capability: input.executionMode === 'durable' ? 'manage-runtime' : 'query',
    requestedCorpusId: input.requestedCorpusId,
    requestIdFactory: () => requestId,
  });
  if (input.executionMode === 'durable') assertLegacyDurableActorAccess(securityContext);
  throwIfRagRequestAborted(request.signal);
  const suppliedPartition = request.headers.get('x-rag-conversation-partition');
  if (input.conversationHistory.length > 0 || suppliedPartition !== null) {
    if (!suppliedPartition || !/^[a-f0-9]{64}$/.test(suppliedPartition)
      || suppliedPartition !== citationPartition(securityContext)) {
      throw new RequestValidationError('CONVERSATION_PARTITION_MISMATCH', '会话身份已变化，请刷新后重试。', 409);
    }
  }
  return { requestId, body, input, securityContext };
}
