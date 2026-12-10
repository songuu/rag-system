import type { RagAuthStore } from './principal';
import { createRetrievalScope } from './retrieval-scope';
import { RagSecurityError, type RagSecurityContext, type RagSecurityRequest, type RagTenantRole } from './request-context';
import { authenticateRagPrincipal } from './session';

export async function resolvePrincipalKnowledgeContext(
  request: RagSecurityRequest,
  store: RagAuthStore,
  options: { env: NodeJS.ProcessEnv; requestId: string; publicUrl: string; requestedCorpusId?: string; now?: Date }
): Promise<RagSecurityContext> {
  const authenticated = await authenticateRagPrincipal(request, store, options);
  const credential = authenticated.kind === 'api' ? authenticated.credential : undefined;
  const headerCorpus = request.headers.get('x-rag-corpus-id')?.trim();
  if (headerCorpus && options.requestedCorpusId && headerCorpus !== options.requestedCorpusId.trim()) {
    throw new RagSecurityError({ code: 'RAG_CORPUS_INVALID', status: 400, message: 'Conflicting knowledge base selections.', requestId: options.requestId });
  }
  const tenantId = request.headers.get('x-rag-workspace-id')?.trim() || credential?.tenantId || options.env.RAG_DEFAULT_TENANT_ID?.trim();
  const corpusId = headerCorpus || options.requestedCorpusId?.trim() || credential?.corpusId || options.env.RAG_DEFAULT_CORPUS_ID?.trim();
  if (!tenantId || !corpusId) {
    throw new RagSecurityError({ code: 'RAG_SCOPE_CONFIG_MISSING', status: 503, message: 'A workspace and knowledge base must be selected.', requestId: options.requestId });
  }
  try {
    createRetrievalScope({ tenantId, corpusId, enforceIsolation: true });
  } catch {
    throw new RagSecurityError({ code: 'RAG_CORPUS_INVALID', status: 400, message: 'The selected access scope is invalid.', requestId: options.requestId });
  }
  const unavailable = () => new RagSecurityError({ code: 'RAG_CORPUS_FORBIDDEN', status: 404, message: 'The requested resource is unavailable.', requestId: options.requestId });
  if (credential && (credential.tenantId !== tenantId || credential.corpusId !== corpusId)) throw unavailable();
  // This lookup must stay ahead of caches, locators and providers. Neither a
  // live session nor an old API key is a cached grant of knowledge access.
  const access = await store.getKnowledgeAccess(authenticated.principal.id, tenantId, corpusId);
  if (!access || access.tenantId !== tenantId || access.corpusId !== corpusId) throw unavailable();
  const role = leastPrivilegedRole(access.workspaceRole, access.knowledgeRole, credential?.role ?? 'owner');
  return {
    actorId: authenticated.principal.id, tenantId, corpusId, role,
    accessMode: 'oidc', requestId: options.requestId, enforceIsolation: true,
    runtimeAdministrator: authenticated.principal.systemAdministrator === true,
    ...(credential ? { apiCredentialId: credential.id } : {}),
  };
}

export function leastPrivilegedRole(...roles: RagTenantRole[]): RagTenantRole {
  const order: RagTenantRole[] = ['viewer', 'member', 'admin', 'owner'];
  const ranks = roles.map(role => order.indexOf(role));
  if (!roles.length || ranks.some(rank => rank < 0)) throw new Error('Invalid persisted access role.');
  return order[Math.min(...ranks)];
}
