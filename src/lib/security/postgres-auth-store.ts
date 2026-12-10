import { randomUUID } from 'node:crypto';
import { getPostgresClient, queryPostgres, type PostgresQueryClient } from '../postgres/client';
import { assertPostgresPersistenceConfigured, getPostgresRuntimeConfig, type PostgresRuntimeConfig } from '../postgres/env';
import type { RagTenantRole } from './request-context';
import type {
  OidcIdentity, RagApiCredential, RagApiCredentialMetadata, RagAuthSession,
  RagAuthStore, RagKnowledgeAccess, RagLoginTransaction, RagPrincipal,
} from './principal';

interface PrincipalRow {
  id: string; issuer: string; subject: string; display_name: string | null;
  disabled: boolean; system_administrator: boolean;
}
interface CredentialRow {
  credential_id: string; principal_id: string; tenant_id: string; corpus_id: string;
  role: RagTenantRole; created_at: string | Date; expires_at: string | Date; revoked_at: string | Date | null;
}
interface LoginRow {
  token_hash: string; state: string; nonce: string; pkce_verifier: string;
  created_at: string | Date; expires_at: string | Date;
}
interface AccessRow {
  tenant_id: string; corpus_id: string; workspace_role: RagTenantRole; knowledge_role: RagTenantRole;
}
const PRINCIPAL_COLUMNS = 'p.id, p.issuer, p.subject, p.display_name, p.disabled, p.system_administrator';
const CREDENTIAL_COLUMNS = 'c.id as credential_id, c.principal_id, c.tenant_id, c.corpus_id, c.role, c.created_at, c.expires_at, c.revoked_at';
const ACCESS_SELECT = `select k.tenant_id, k.corpus_id, w.role as workspace_role, k.role as knowledge_role
  from public.rag_knowledge_members k
  join public.rag_workspace_members w on w.principal_id = k.principal_id and w.tenant_id = k.tenant_id
  join public.rag_auth_principals p on p.id = k.principal_id
  join public.corpora c on c.tenant_id = k.tenant_id and c.id = k.corpus_id
  where k.principal_id = $1 and not p.disabled`;

export class RagAuthPrincipalInactiveError extends Error {
  readonly code = 'RAG_AUTH_PRINCIPAL_INACTIVE' as const;

  constructor() {
    super('Authentication credentials cannot be issued for an inactive principal.');
    this.name = 'RagAuthPrincipalInactiveError';
  }
}

export class PostgresRagAuthStore implements RagAuthStore {
  private readonly client: PostgresQueryClient;

  constructor(
    config: PostgresRuntimeConfig = getPostgresRuntimeConfig(),
    client: PostgresQueryClient | null = getPostgresClient(config)
  ) {
    assertPostgresPersistenceConfigured(config);
    if (!client) throw new Error('PostgreSQL authentication persistence requires DATABASE_URL.');
    this.client = client;
  }

  async createLoginTransaction(transaction: RagLoginTransaction): Promise<void> {
    assertHash(transaction.tokenHash);
    assertOpaque(transaction.state, 'state');
    assertOpaque(transaction.nonce, 'nonce');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(transaction.pkceVerifier)) throw new Error('Invalid PKCE verifier.');
    assertLifetime(transaction.createdAt, transaction.expiresAt, 10 * 60_000);
    await this.transaction('create auth login transaction', async client => {
      // Expiry cleanup is indexed and capped; login traffic must not trigger
      // unbounded maintenance before it can publish its own transaction.
      await queryPostgres(client, `delete from public.rag_auth_login_transactions
        where token_hash in (select token_hash from public.rag_auth_login_transactions
          where expires_at <= $1::timestamptz order by expires_at, token_hash limit 128)`,
      [transaction.createdAt], 'prune expired auth login transactions');
      await queryPostgres(client, `insert into public.rag_auth_login_transactions
        (token_hash, state, nonce, pkce_verifier, created_at, expires_at) values ($1,$2,$3,$4,$5,$6)`,
      [transaction.tokenHash, transaction.state, transaction.nonce, transaction.pkceVerifier, transaction.createdAt, transaction.expiresAt],
      'create auth login transaction');
    });
  }

  async consumeLoginTransaction(tokenHash: string, state: string, now: string): Promise<RagLoginTransaction | null> {
    assertHash(tokenHash); assertOpaque(state, 'state'); assertDate(now);
    const result = await queryPostgres<LoginRow>(this.client, `delete from public.rag_auth_login_transactions
      where token_hash = $1 and state = $2 and expires_at > $3::timestamptz
      returning token_hash, state, nonce, pkce_verifier, created_at, expires_at`,
    [tokenHash, state, now], 'consume auth login transaction');
    const row = result.rows[0];
    return row ? { tokenHash: row.token_hash, state: row.state, nonce: row.nonce, pkceVerifier: row.pkce_verifier,
      createdAt: iso(row.created_at), expiresAt: iso(row.expires_at) } : null;
  }

  async upsertPrincipal(identity: OidcIdentity): Promise<RagPrincipal> {
    assertText(identity.issuer, 'issuer', 2048);
    assertText(identity.subject, 'subject', 255);
    if (identity.displayName !== undefined && (typeof identity.displayName !== 'string' || identity.displayName.length > 256 || identity.displayName.includes('\0'))) {
      throw new Error('Invalid display name.');
    }
    const result = await queryPostgres<PrincipalRow>(this.client, `insert into public.rag_auth_principals
      (id, issuer, subject, display_name) values ($1,$2,$3,$4)
      on conflict (issuer, subject) do update set display_name = excluded.display_name
      returning id, issuer, subject, display_name, disabled, system_administrator`,
    [randomUUID(), identity.issuer, identity.subject, identity.displayName ?? null], 'upsert OIDC principal profile');
    if (!result.rows[0]) throw new Error('PostgreSQL did not return the OIDC principal profile.');
    return principal(result.rows[0]);
  }

  async createSession(session: RagAuthSession): Promise<void> {
    assertHash(session.tokenHash); assertUuid(session.principalId, 'principal');
    assertLifetime(session.createdAt, session.expiresAt, 24 * 60 * 60_000);
    await this.transaction('create auth session', async client => {
      await this.lockActivePrincipal(client, session.principalId);
      await queryPostgres(client, `insert into public.rag_auth_sessions
        (token_hash, principal_id, created_at, expires_at) values ($1,$2,$3,$4)`,
      [session.tokenHash, session.principalId, session.createdAt, session.expiresAt], 'create auth session');
      await this.audit(client, 'session-created', session.principalId, session.createdAt);
    });
  }

  async findSession(tokenHash: string, now: string): Promise<{ principal: RagPrincipal; expiresAt: string } | null> {
    assertHash(tokenHash); assertDate(now);
    const result = await queryPostgres<PrincipalRow & { expires_at: string | Date }>(this.client,
      `select ${PRINCIPAL_COLUMNS}, s.expires_at from public.rag_auth_sessions s
       join public.rag_auth_principals p on p.id = s.principal_id
       where s.token_hash = $1 and s.revoked_at is null and s.expires_at > $2::timestamptz and not p.disabled`,
      [tokenHash, now], 'find active auth session');
    const row = result.rows[0];
    return row ? { principal: principal(row), expiresAt: iso(row.expires_at) } : null;
  }

  async revokeSession(tokenHash: string, now: string): Promise<void> {
    assertHash(tokenHash); assertDate(now);
    await this.transaction('revoke auth session', async client => {
      const result = await queryPostgres<{ principal_id: string }>(client, `update public.rag_auth_sessions
        set revoked_at = $2::timestamptz where token_hash = $1 and revoked_at is null returning principal_id`,
      [tokenHash, now], 'revoke auth session');
      if (result.rows[0]) await this.audit(client, 'session-revoked', result.rows[0].principal_id, now);
    });
  }

  async createApiCredential(credential: RagApiCredential): Promise<void> {
    assertUuid(credential.id, 'credential'); assertUuid(credential.principalId, 'principal'); assertHash(credential.tokenHash);
    assertScope(credential.tenantId, 'tenant'); assertScope(credential.corpusId, 'corpus'); assertRole(credential.role);
    assertLifetime(credential.createdAt, credential.expiresAt, 90 * 24 * 60 * 60_000);
    if (credential.revokedAt !== null) throw new Error('A new API credential cannot already be revoked.');
    await this.transaction('create auth API credential', async client => {
      await this.lockActivePrincipal(client, credential.principalId);
      await queryPostgres(client, `insert into public.rag_auth_api_credentials
        (id, token_hash, principal_id, tenant_id, corpus_id, role, created_at, expires_at)
        values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [credential.id, credential.tokenHash, credential.principalId, credential.tenantId, credential.corpusId,
        credential.role, credential.createdAt, credential.expiresAt], 'create auth API credential');
      await this.audit(client, 'api-credential-created', credential.principalId, credential.createdAt, credential);
    });
  }

  async findApiCredential(tokenHash: string, now: string): Promise<{ principal: RagPrincipal; credential: RagApiCredentialMetadata } | null> {
    assertHash(tokenHash); assertDate(now);
    const result = await queryPostgres<PrincipalRow & CredentialRow>(this.client,
      `select ${PRINCIPAL_COLUMNS}, ${CREDENTIAL_COLUMNS} from public.rag_auth_api_credentials c
       join public.rag_auth_principals p on p.id = c.principal_id
       where c.token_hash = $1 and c.revoked_at is null and c.expires_at > $2::timestamptz and not p.disabled`,
      [tokenHash, now], 'find active auth API credential');
    const row = result.rows[0];
    return row ? { principal: principal(row), credential: credentialMetadata(row) } : null;
  }

  async listApiCredentials(principalId: string): Promise<RagApiCredentialMetadata[]> {
    assertUuid(principalId, 'principal');
    const result = await queryPostgres<CredentialRow>(this.client,
      `select ${CREDENTIAL_COLUMNS} from public.rag_auth_api_credentials c
       join public.rag_auth_principals p on p.id = c.principal_id
       where c.principal_id = $1 and not p.disabled order by c.created_at desc, c.id`,
      [principalId], 'list auth API credential metadata');
    return result.rows.map(credentialMetadata);
  }

  async revokeApiCredential(id: string, principalId: string, now: string): Promise<boolean> {
    assertUuid(id, 'credential'); assertUuid(principalId, 'principal'); assertDate(now);
    return this.transaction('revoke auth API credential', async client => {
      const result = await queryPostgres<{ id: string; principal_id: string; tenant_id: string; corpus_id: string }>(client,
        `update public.rag_auth_api_credentials set revoked_at = $3::timestamptz
         where id = $1 and principal_id = $2 and revoked_at is null returning id, principal_id, tenant_id, corpus_id`,
        [id, principalId, now], 'revoke auth API credential');
      const row = result.rows[0];
      if (!row) return false;
      await this.audit(client, 'api-credential-revoked', principalId, now, { id, tenantId: row.tenant_id, corpusId: row.corpus_id });
      return true;
    });
  }

  async getKnowledgeAccess(principalId: string, tenantId: string, corpusId: string): Promise<RagKnowledgeAccess | null> {
    assertUuid(principalId, 'principal'); assertScope(tenantId, 'tenant'); assertScope(corpusId, 'corpus');
    const result = await queryPostgres<AccessRow>(this.client, `${ACCESS_SELECT} and k.tenant_id = $2 and k.corpus_id = $3`,
      [principalId, tenantId, corpusId], 'find current knowledge access');
    return result.rows[0] ? access(result.rows[0]) : null;
  }

  async listKnowledgeAccess(principalId: string): Promise<RagKnowledgeAccess[]> {
    assertUuid(principalId, 'principal');
    const result = await queryPostgres<AccessRow>(this.client, `${ACCESS_SELECT} order by k.tenant_id, k.corpus_id`,
      [principalId], 'list current knowledge access');
    return result.rows.map(access);
  }

  private transaction<T>(operation: string, work: (client: PostgresQueryClient) => Promise<T>): Promise<T> {
    if (!this.client.withTransaction) throw new Error('PostgreSQL authentication writes require transaction support.');
    return this.client.withTransaction(operation, work);
  }

  private async lockActivePrincipal(client: PostgresQueryClient, principalId: string): Promise<void> {
    // Operator disable takes FOR UPDATE before revoking credentials. Holding
    // this shared lock through issuance makes either ordering complete safely.
    const result = await queryPostgres<{ id: string }>(client,
      `select id from public.rag_auth_principals where id = $1 and not disabled for share`,
      [principalId], 'lock active principal for credential issuance');
    if (!result.rows[0]) throw new RagAuthPrincipalInactiveError();
  }

  private async audit(client: PostgresQueryClient, action: string, principalId: string, createdAt: string,
    credential?: { id: string; tenantId: string; corpusId: string }): Promise<void> {
    await queryPostgres(client, `insert into public.rag_auth_audit_events
      (id, action, principal_id, tenant_id, corpus_id, credential_id, created_at) values ($1,$2,$3,$4,$5,$6,$7)`,
    [randomUUID(), action, principalId, credential?.tenantId ?? null, credential?.corpusId ?? null, credential?.id ?? null, createdAt],
    'append authentication audit event');
  }
}

function principal(row: PrincipalRow): RagPrincipal {
  return { id: row.id, issuer: row.issuer, subject: row.subject, ...(row.display_name !== null ? { displayName: row.display_name } : {}),
    disabled: row.disabled, systemAdministrator: row.system_administrator };
}
function credentialMetadata(row: CredentialRow): RagApiCredentialMetadata {
  return { id: row.credential_id, principalId: row.principal_id, tenantId: row.tenant_id, corpusId: row.corpus_id,
    role: row.role, createdAt: iso(row.created_at), expiresAt: iso(row.expires_at), revokedAt: row.revoked_at === null ? null : iso(row.revoked_at) };
}
function access(row: AccessRow): RagKnowledgeAccess {
  return { tenantId: row.tenant_id, corpusId: row.corpus_id, workspaceRole: row.workspace_role, knowledgeRole: row.knowledge_role };
}
function iso(value: string | Date): string { return new Date(value).toISOString(); }
function assertHash(value: string): void { if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid authentication token hash.'); }
function assertUuid(value: string, field: string): void {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)) throw new Error(`Invalid ${field} identifier.`);
}
function assertScope(value: string, field: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new Error(`Invalid ${field} identifier.`);
}
function assertOpaque(value: string, field: string): void {
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(value)) throw new Error(`Invalid authentication ${field}.`);
}
function assertText(value: string, field: string, maximum: number): void {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum || value.includes('\0')) throw new Error(`Invalid ${field}.`);
}
function assertRole(role: string): void {
  if (!['owner', 'admin', 'member', 'viewer'].includes(role)) throw new Error('Invalid credential role.');
}
function assertDate(value: string): void { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error('Invalid authentication timestamp.'); }
function assertLifetime(createdAt: string, expiresAt: string, maximum: number): void {
  assertDate(createdAt); assertDate(expiresAt);
  const lifetime = Date.parse(expiresAt) - Date.parse(createdAt);
  if (lifetime <= 0 || lifetime > maximum) throw new Error('Invalid authentication lifetime.');
}
