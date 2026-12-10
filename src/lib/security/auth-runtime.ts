import { createHash, randomUUID } from 'node:crypto';
import { getPostgresRuntimeConfig } from '../postgres/env';
import { PostgresRagAuthStore } from './postgres-auth-store';
import { createOidcProvider, readOidcSettings } from './oidc-client';
import { createRagAuthHandler, publicAuthError, type RagAuthOperation } from './auth-http';
import { resolvePrincipalKnowledgeContext } from './knowledge-access';
import { RagSecurityError, type RagSecurityRequest } from './request-context';

let providerCache: { fingerprint: string; provider: ReturnType<typeof createOidcProvider> } | undefined;

function dependencies(env: NodeJS.ProcessEnv) {
  const settings = readOidcSettings(env);
  const store = new PostgresRagAuthStore(getPostgresRuntimeConfig(env));
  const fingerprint = createHash('sha256').update(JSON.stringify(settings)).digest('hex');
  if (!providerCache || providerCache.fingerprint !== fingerprint) providerCache = { fingerprint, provider: createOidcProvider(settings) };
  return { store, provider: providerCache.provider, publicUrl: settings.publicUrl, callbackUrl: settings.callbackUrl, env };
}

export async function resolveOidcRagContext(request: RagSecurityRequest, options: {
  env: NodeJS.ProcessEnv; requestId: string; requestedCorpusId?: string;
}) {
  try {
    const deps = dependencies(options.env);
    return await resolvePrincipalKnowledgeContext(request, deps.store, { ...options, publicUrl: deps.publicUrl });
  } catch (error) {
    if (error instanceof RagSecurityError) throw error;
    throw new RagSecurityError({ code: 'RAG_AUTH_UNAVAILABLE', status: 503, message: 'Authentication is temporarily unavailable.', requestId: options.requestId, cause: error });
  }
}

export async function handleOidcAuthRequest(operation: RagAuthOperation, request: Request, credentialId?: string): Promise<Response> {
  try {
    return await createRagAuthHandler(dependencies(process.env))(operation, request, credentialId);
  } catch (error) {
    return publicAuthError(error, randomUUID());
  }
}
