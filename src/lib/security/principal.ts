import type { RagTenantRole } from './request-context';

export interface OidcIdentity {
  issuer: string;
  subject: string;
  displayName?: string;
}

export interface RagPrincipal extends OidcIdentity {
  id: string;
  disabled: boolean;
  systemAdministrator: boolean;
}

export interface RagKnowledgeAccess {
  tenantId: string;
  corpusId: string;
  workspaceRole: RagTenantRole;
  knowledgeRole: RagTenantRole;
}

export interface RagLoginTransaction {
  tokenHash: string;
  state: string;
  nonce: string;
  pkceVerifier: string;
  createdAt: string;
  expiresAt: string;
}

export interface RagAuthSession {
  tokenHash: string;
  principalId: string;
  createdAt: string;
  expiresAt: string;
}

export interface RagApiCredential {
  id: string;
  tokenHash: string;
  principalId: string;
  tenantId: string;
  corpusId: string;
  role: RagTenantRole;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export type RagApiCredentialMetadata = Omit<RagApiCredential, 'tokenHash'>;

/**
 * Authentication persistence is server-only. A verified OIDC identity creates
 * no membership; the operator grants workspace and corpus access separately.
 */
export interface RagAuthStore {
  createLoginTransaction(transaction: RagLoginTransaction): Promise<void>;
  consumeLoginTransaction(tokenHash: string, state: string, now: string): Promise<RagLoginTransaction | null>;
  upsertPrincipal(identity: OidcIdentity): Promise<RagPrincipal>;
  createSession(session: RagAuthSession): Promise<void>;
  findSession(tokenHash: string, now: string): Promise<{ principal: RagPrincipal; expiresAt: string } | null>;
  revokeSession(tokenHash: string, now: string): Promise<void>;
  createApiCredential(credential: RagApiCredential): Promise<void>;
  findApiCredential(tokenHash: string, now: string): Promise<{ principal: RagPrincipal; credential: RagApiCredentialMetadata } | null>;
  listApiCredentials(principalId: string): Promise<RagApiCredentialMetadata[]>;
  revokeApiCredential(id: string, principalId: string, now: string): Promise<boolean>;
  getKnowledgeAccess(principalId: string, tenantId: string, corpusId: string): Promise<RagKnowledgeAccess | null>;
  listKnowledgeAccess(principalId: string): Promise<RagKnowledgeAccess[]>;
}
