import { randomBytes, randomUUID } from 'node:crypto';
import type { RagApiCredentialMetadata, RagAuthStore } from './principal';
import { leastPrivilegedRole, resolvePrincipalKnowledgeContext } from './knowledge-access';
import { RagSecurityError, type RagTenantRole } from './request-context';
import {
  authenticateRagPrincipal, createRagSecret, hashRagSecret, ragLoginCookieName,
  ragSessionCookieName, readRagCookie, serializeRagCookie,
} from './session';
import type { OidcIdentity } from './principal';

export type RagAuthOperation = 'login' | 'callback' | 'session' | 'logout' | 'credentials' | 'credential';
export interface RagOidcProvider {
  begin(transaction: { state: string; nonce: string; pkceVerifier: string }): Promise<string>;
  complete(callbackUrl: string, transaction: { state: string; nonce: string; pkceVerifier: string }): Promise<OidcIdentity>;
}
export interface RagAuthHttpDependencies {
  store: RagAuthStore;
  provider: RagOidcProvider;
  publicUrl: string;
  callbackUrl: string;
  env: NodeJS.ProcessEnv;
  now?: () => Date;
}

const METHODS: Record<RagAuthOperation, string[]> = {
  login: ['GET'], callback: ['GET'], session: ['GET'], logout: ['POST'],
  credentials: ['GET', 'POST'], credential: ['DELETE'],
};
const AUTH_HEADERS = {
  'cache-control': 'private, no-store',
  vary: 'Cookie, Authorization, x-rag-workspace-id, x-rag-corpus-id',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

export function createRagAuthHandler(deps: RagAuthHttpDependencies) {
  const secure = new URL(deps.publicUrl).protocol === 'https:';
  const loginCookie = ragLoginCookieName(secure);
  const sessionCookie = ragSessionCookieName(secure);
  const clearCookie = (name: string) => serializeRagCookie(name, '', { secure, maxAge: 0 });
  return async (operation: RagAuthOperation, request: Request, credentialId?: string): Promise<Response> => {
    const requestId = randomUUID();
    const now = (deps.now ?? (() => new Date()))();
    const authOptions = { publicUrl: deps.publicUrl, requestId, now };
    const failure = (status: number, message: string) => new RagSecurityError({ code: 'RAG_AUTH_INVALID', status, message, requestId });
    if (!METHODS[operation].includes(request.method)) {
      return json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'This method is not supported.', requestId } }, 405, { allow: METHODS[operation].join(', ') });
    }
    try {
      if (operation === 'login') {
        const token = createRagSecret('login');
        const transaction = {
          tokenHash: hashRagSecret('login', token), state: randomBytes(32).toString('base64url'),
          nonce: randomBytes(32).toString('base64url'), pkceVerifier: randomBytes(32).toString('base64url'),
          createdAt: now.toISOString(), expiresAt: after(now, 300),
        };
        await deps.store.createLoginTransaction(transaction);
        const location = await deps.provider.begin(transaction);
        return new Response(null, { status: 302, headers: { ...AUTH_HEADERS, location, 'set-cookie': serializeRagCookie(loginCookie, token, { secure, maxAge: 300 }) } });
      }

      if (operation === 'callback') {
        const url = new URL(request.url);
        const expected = new URL(deps.callbackUrl);
        const token = readRagCookie(request, loginCookie);
        const state = url.searchParams.get('state');
        if (
          url.pathname !== expected.pathname || url.username || url.password || url.hash
          || !token?.startsWith('rgl_') || !state || !/^[A-Za-z0-9_-]{43}$/.test(state)
          || url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1
          || !url.searchParams.get('code') || url.searchParams.get('code')!.length > 4096 || url.searchParams.has('error')
        ) throw failure(401, 'The login response is invalid or has expired.');
        // Consumption precedes token IO: two callback requests cannot exchange
        // the same browser transaction or create two sessions.
        const transaction = await deps.store.consumeLoginTransaction(hashRagSecret('login', token), state, now.toISOString());
        if (!transaction) throw failure(401, 'The login response is invalid or has expired.');
        // Next reconstructs Request.url from its internal listener behind a proxy.
        // Only the configured public URI may become the OIDC redirect URI; neither
        // that internal origin nor Host/forwarded headers are an identity source.
        expected.search = url.search;
        const identity = await deps.provider.complete(expected.href, transaction);
        const principal = await deps.store.upsertPrincipal(identity);
        if (principal.disabled) throw failure(401, 'Authentication is unavailable for this account.');
        const sessionToken = createRagSecret('session');
        const ttl = sessionTtl(deps.env);
        await deps.store.createSession({ tokenHash: hashRagSecret('session', sessionToken), principalId: principal.id, createdAt: now.toISOString(), expiresAt: after(now, ttl) });
        const response = new Response(null, { status: 302, headers: { ...AUTH_HEADERS, location: deps.publicUrl } });
        response.headers.append('set-cookie', serializeRagCookie(sessionCookie, sessionToken, { secure, maxAge: ttl }));
        response.headers.append('set-cookie', clearCookie(loginCookie));
        return response;
      }

      let authenticated;
      try {
        authenticated = await authenticateRagPrincipal(request, deps.store, authOptions);
      } catch (error) {
        if (operation === 'session' && error instanceof RagSecurityError && error.status === 401 && !request.headers.has('authorization')) {
          return json({ enabled: true, authenticated: false, loginUrl: authPath(deps.publicUrl, 'login') }, 200, { 'set-cookie': clearCookie(sessionCookie) });
        }
        throw error;
      }

      if (operation === 'session') {
        let access = await deps.store.listKnowledgeAccess(authenticated.principal.id);
        if (authenticated.kind === 'api') {
          const credential = authenticated.credential;
          access = access.filter(item => item.tenantId === credential.tenantId && item.corpusId === credential.corpusId);
        }
        return json({
          enabled: true, authenticated: true,
          principal: { id: authenticated.principal.id, displayName: authenticated.principal.displayName },
          knowledgeBases: access.map(item => ({ tenantId: item.tenantId, corpusId: item.corpusId,
            role: leastPrivilegedRole(item.workspaceRole, item.knowledgeRole, authenticated.kind === 'api' ? authenticated.credential.role : 'owner') })),
          ...(authenticated.kind === 'session' ? { csrfToken: authenticated.csrfToken } : {}),
        });
      }
      // Interactive credentials cannot be minted recursively by an API key.
      if (authenticated.kind !== 'session') throw failure(403, 'A browser session is required for this operation.');
      if (operation === 'logout') {
        await deps.store.revokeSession(authenticated.sessionHash, now.toISOString());
        return json({ ok: true }, 200, { 'set-cookie': clearCookie(sessionCookie) });
      }
      if (operation === 'credential') {
        if (!credentialId || !/^[a-f0-9-]{36}$/i.test(credentialId)
          || !await deps.store.revokeApiCredential(credentialId, authenticated.principal.id, now.toISOString())) {
          throw failure(404, 'The requested resource is unavailable.');
        }
        return json({ ok: true });
      }
      if (request.method === 'GET') {
        return json({ credentials: (await deps.store.listApiCredentials(authenticated.principal.id)).map(credentialDto) });
      }

      const { readJsonObjectWithLimit } = await import('./request-validation');
      const body = await readJsonObjectWithLimit(request, 2048);
      if (Object.keys(body).some(key => !['tenantId', 'corpusId', 'role', 'expiresInSeconds'].includes(key))
        || typeof body.tenantId !== 'string' || typeof body.corpusId !== 'string') throw failure(400, 'The credential request is invalid.');
      const role = body.role ?? 'viewer';
      const ttl = body.expiresInSeconds ?? 7 * 86_400;
      if (typeof role !== 'string' || !['viewer', 'member', 'admin', 'owner'].includes(role)
        || typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < 300 || ttl > 90 * 86_400) {
        throw failure(400, 'The credential request is invalid.');
      }
      const selectedTenant = request.headers.get('x-rag-workspace-id');
      if (selectedTenant && selectedTenant.trim() !== body.tenantId.trim()) throw failure(400, 'Conflicting workspace selections.');
      const headers = new Headers(request.headers);
      headers.set('x-rag-workspace-id', body.tenantId);
      const context = await resolvePrincipalKnowledgeContext({ method: request.method, url: request.url, headers }, deps.store, {
        ...authOptions, env: deps.env, requestedCorpusId: body.corpusId,
      });
      const requestedRole = role as RagTenantRole;
      if (leastPrivilegedRole(context.role, requestedRole) !== requestedRole) throw failure(403, 'A credential cannot exceed your current access role.');
      const token = createRagSecret('api');
      const credential = {
        id: randomUUID(), tokenHash: hashRagSecret('api', token), principalId: authenticated.principal.id,
        tenantId: context.tenantId, corpusId: context.corpusId, role: requestedRole,
        createdAt: now.toISOString(), expiresAt: after(now, ttl), revokedAt: null,
      };
      await deps.store.createApiCredential(credential);
      return json({ credential: credentialDto(credential), token }, 201);
    } catch (error) {
      const response = publicAuthError(error, requestId);
      if (operation === 'callback') response.headers.append('set-cookie', clearCookie(loginCookie));
      return response;
    }
  };
}

export function authPath(publicUrl: string, operation: string): string {
  const base = new URL(publicUrl);
  return new URL(base.pathname.replace(/\/$/, '') + '/api/auth/' + operation, base.origin).href;
}

export function publicAuthError(error: unknown, requestId: string): Response {
  if (error instanceof RagSecurityError) return json(error.toResponseBody(), error.status);
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === 'RAG_AUTH_PRINCIPAL_INACTIVE') {
    return json({ error: { code: 'RAG_AUTH_INVALID', message: 'Authentication is required or has expired.', requestId } }, 401);
  }
  if (code === 'OIDC_FLOW_INVALID' || code === 'OIDC_AUTHENTICATION_FAILED') {
    return json({ error: { code: 'RAG_AUTH_INVALID', message: 'The login response could not be verified.', requestId } }, 401);
  }
  if (error instanceof Error && error.name === 'RequestValidationError') {
    const status = 'status' in error && error.status === 413 ? 413 : 400;
    return json({ error: { code: 'RAG_AUTH_REQUEST_INVALID', message: 'The credential request is invalid.', requestId } }, status);
  }
  return json({ error: { code: 'RAG_AUTH_UNAVAILABLE', message: 'Authentication is temporarily unavailable.', requestId } }, 503);
}

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { ...AUTH_HEADERS, ...headers } });
}

function credentialDto(value: RagApiCredentialMetadata) {
  return { id: value.id, tenantId: value.tenantId, corpusId: value.corpusId, role: value.role,
    createdAt: value.createdAt, expiresAt: value.expiresAt, revokedAt: value.revokedAt };
}

function after(now: Date, seconds: number): string { return new Date(now.getTime() + seconds * 1000).toISOString(); }
function sessionTtl(env: NodeJS.ProcessEnv): number {
  const raw = env.RAG_SESSION_TTL_SECONDS;
  if (raw === undefined) return 8 * 3600;
  if (!/^\d+$/.test(raw) || Number(raw) < 300 || Number(raw) > 86_400) throw new Error('RAG_SESSION_TTL_SECONDS must be between 300 and 86400.');
  return Number(raw);
}
