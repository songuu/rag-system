import type { RagAuthOperation } from './auth-http';

export async function dispatchRagAuthRequest(operation: RagAuthOperation, request: Request, credentialId?: string): Promise<Response> {
  const mode = (process.env.RAG_ACCESS_MODE || process.env.RAG_AUTH_MODE || 'local-dev').trim().toLowerCase();
  if (mode !== 'oidc') {
    const body = operation === 'session' ? { enabled: false, authenticated: false } : { error: { code: 'AUTH_DISABLED', message: 'Browser authentication is not enabled.' } };
    return Response.json(body, { status: operation === 'session' ? 200 : 404, headers: { 'cache-control': 'private, no-store', vary: 'Cookie, Authorization' } });
  }
  const { handleOidcAuthRequest } = await import('./auth-runtime');
  return handleOidcAuthRequest(operation, request, credentialId);
}
