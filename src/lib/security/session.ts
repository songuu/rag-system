import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { RagApiCredentialMetadata, RagAuthStore, RagPrincipal } from './principal';
import { RagSecurityError, type RagSecurityRequest } from './request-context';

type SecretPurpose = 'login' | 'session' | 'api';
const PREFIX: Record<SecretPurpose, string> = { login: 'rgl_', session: 'rgs_', api: 'rga_' };

export type AuthenticatedRagPrincipal =
  | { kind: 'session'; principal: RagPrincipal; sessionHash: string; csrfToken: string; expiresAt: string }
  | { kind: 'api'; principal: RagPrincipal; credential: RagApiCredentialMetadata };

export function createRagSecret(purpose: SecretPurpose): string {
  return PREFIX[purpose] + randomBytes(32).toString('base64url');
}

export function hashRagSecret(purpose: SecretPurpose, token: string): string {
  return createHash('sha256').update(`rag.auth.${purpose}.v1\0`).update(token).digest('hex');
}

export function deriveRagCsrfToken(sessionToken: string): string {
  return createHmac('sha256', sessionToken).update('rag.session.csrf.v1').digest('base64url');
}

export function ragSessionCookieName(secure: boolean): string {
  return (secure ? '__Host-' : '') + 'rag-session';
}

export function ragLoginCookieName(secure: boolean): string {
  return (secure ? '__Host-' : '') + 'rag-login';
}

export function readRagCookie(request: RagSecurityRequest, name: string): string | undefined {
  const header = request.headers.get('cookie');
  if (!header || header.length > 16_384) return undefined;
  const matches = header.split(';').map(value => value.trim()).filter(value => value.startsWith(name + '='));
  // Duplicate cookies can come from a less trusted path/domain. Never guess
  // which identity the browser meant to present.
  if (matches.length !== 1) return undefined;
  const token = matches[0].slice(name.length + 1);
  return /^(?:rgl|rgs)_[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
}

export function serializeRagCookie(name: string, value: string, options: { secure: boolean; maxAge: number }): string {
  if (
    !/^(?:__Host-)?rag-(?:session|login)$/.test(name)
    || (!/^(?:rgl|rgs)_[A-Za-z0-9_-]{43}$/.test(value) && !(value === '' && options.maxAge === 0))
    || !Number.isInteger(options.maxAge) || options.maxAge < 0 || options.maxAge > 86_400
    || (name.startsWith('__Host-') && !options.secure)
  ) throw new Error('Invalid authentication cookie configuration.');
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${options.maxAge}${options.secure ? '; Secure' : ''}`;
}

export async function authenticateRagPrincipal(
  request: RagSecurityRequest,
  store: Pick<RagAuthStore, 'findSession' | 'findApiCredential'>,
  options: { publicUrl: string; requestId: string; now?: Date }
): Promise<AuthenticatedRagPrincipal> {
  const now = options.now ?? new Date();
  const authorization = request.headers.get('authorization');
  if (authorization !== null && authorization !== undefined) {
    const match = /^Bearer\s+(rga_[A-Za-z0-9_-]{43})$/i.exec(authorization.trim());
    if (!match) throw authenticationError(options.requestId);
    const found = await store.findApiCredential(hashRagSecret('api', match[1]), now.toISOString());
    if (!found || found.principal.disabled || found.credential.revokedAt || !unexpired(found.credential.expiresAt, now)) {
      throw authenticationError(options.requestId);
    }
    assertExpectedPrincipal(request, found.principal.id, options.requestId);
    return { kind: 'api', ...found };
  }

  const token = readRagCookie(request, ragSessionCookieName(new URL(options.publicUrl).protocol === 'https:'));
  if (!token?.startsWith(PREFIX.session)) throw authenticationError(options.requestId);
  const sessionHash = hashRagSecret('session', token);
  const found = await store.findSession(sessionHash, now.toISOString());
  if (!found || found.principal.disabled || !unexpired(found.expiresAt, now)) throw authenticationError(options.requestId);
  assertExpectedPrincipal(request, found.principal.id, options.requestId);
  const csrfToken = deriveRagCsrfToken(token);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method?.toUpperCase() ?? '')) {
    const supplied = request.headers.get('x-rag-csrf-token');
    if (request.headers.get('origin') !== new URL(options.publicUrl).origin || !supplied || !sameSecret(supplied, csrfToken)) {
      throw new RagSecurityError({ code: 'RAG_CSRF_FORBIDDEN', status: 403, message: 'The browser request could not be verified.', requestId: options.requestId });
    }
  }
  return { kind: 'session', ...found, sessionHash, csrfToken };
}

function unexpired(expiresAt: string, now: Date): boolean {
  return Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) > now.getTime();
}

function sameSecret(left: string, right: string): boolean {
  return timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest());
}

function authenticationError(requestId: string): RagSecurityError {
  return new RagSecurityError({ code: 'RAG_AUTH_INVALID', status: 401, message: 'Authentication is required or has expired.', requestId });
}

function assertExpectedPrincipal(request: RagSecurityRequest, principalId: string, requestId: string): void {
  const expected = request.headers.get('x-rag-expected-principal-id');
  if (expected !== null && (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(expected) || expected !== principalId)) {
    // This is a changed operation context, not an expired Cookie. A 401 would
    // make the session endpoint clear a newly signed-in account's Cookie.
    throw new RagSecurityError({ code: 'RAG_PRINCIPAL_CHANGED', status: 409,
      message: 'The browser account changed. Reopen the knowledge workspace before continuing.', requestId });
  }
}
