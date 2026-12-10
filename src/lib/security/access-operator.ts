import { randomUUID } from 'node:crypto';
import { queryPostgres, type PostgresQueryClient } from '../postgres/client';
import { createRetrievalScope } from './retrieval-scope';
import type { RagTenantRole } from './request-context';
import { leastPrivilegedRole } from './knowledge-access';

export interface RagAccessChange {
  action: 'grant' | 'revoke' | 'disable' | 'enable';
  issuer: string;
  subject: string;
  reason: string;
  tenantId?: string;
  corpusId?: string;
  workspaceRole?: RagTenantRole;
  knowledgeRole?: RagTenantRole;
  systemAdministrator?: boolean;
}

export function validateRagAccessChange(input: RagAccessChange): RagAccessChange {
  if (!['grant', 'revoke', 'disable', 'enable'].includes(input.action)) throw new Error('Unsupported access operation.');
  const issuer = typeof input.issuer === 'string' ? input.issuer.trim() : '';
  let url: URL;
  try { url = new URL(issuer); } catch { throw new Error('A valid issuer is required.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new Error('Issuer must use HTTPS or an exact local loopback HTTP address.');
  }
  if (typeof input.subject !== 'string' || !input.subject || input.subject.length > 255 || /[\u0000-\u001f\u007f]/.test(input.subject)) {
    throw new Error('A valid case-sensitive OIDC subject is required.');
  }
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 512) throw new Error('An audit reason of 1 to 512 characters is required.');
  if (input.systemAdministrator !== undefined && typeof input.systemAdministrator !== 'boolean') throw new Error('System administrator selection must be explicit boolean.');
  const normalized = { ...input, issuer, reason: input.reason.trim() };
  if (input.action === 'grant' || input.action === 'revoke') {
    const scope = createRetrievalScope({ tenantId: input.tenantId ?? '', corpusId: input.corpusId ?? '', enforceIsolation: true });
    normalized.tenantId = scope.tenantId;
    normalized.corpusId = scope.corpusId;
  }
  if (input.action === 'grant') {
    normalized.workspaceRole = input.workspaceRole ?? 'viewer';
    normalized.knowledgeRole = input.knowledgeRole ?? 'viewer';
    const effective = leastPrivilegedRole(normalized.workspaceRole, normalized.knowledgeRole);
    if (effective !== normalized.knowledgeRole) throw new Error('Knowledge role cannot exceed the workspace role.');
    if (input.systemAdministrator && !['admin', 'owner'].includes(effective)) throw new Error('System administration requires an administrative access role.');
  } else if (input.systemAdministrator !== undefined) {
    throw new Error('Administrator changes must be part of an explicit grant.');
  }
  return normalized;
}

/** Operator-only: the application's database role has no ACL/privilege DML. */
export async function applyRagAccessChange(client: PostgresQueryClient, input: RagAccessChange) {
  const change = validateRagAccessChange(input);
  if (!client.withTransaction) throw new Error('Access changes require a dedicated transaction.');
  return client.withTransaction('apply operator knowledge access change', async transaction => {
    const now = new Date().toISOString();
    let principalId: string | undefined;
    let changed = true;
    if (change.action === 'grant') {
      await queryPostgres(transaction, 'insert into public.tenants (id,name) values ($1,$1) on conflict (id) do nothing', [change.tenantId], 'ensure operator workspace');
      await queryPostgres(transaction, `insert into public.corpora (id,tenant_id,name,source_kind)
        values ($1,$2,$1,'rag-knowledge-base') on conflict (id) do nothing`, [change.corpusId, change.tenantId], 'ensure operator knowledge base');
      const corpus = await queryPostgres<{ tenant_id: string }>(transaction, 'select tenant_id from public.corpora where id=$1 for update', [change.corpusId], 'verify operator corpus ownership');
      if (corpus.rows[0]?.tenant_id !== change.tenantId) throw new Error('This corpus identifier belongs to a different workspace.');
      const principal = await queryPostgres<{ id: string }>(transaction, `insert into public.rag_auth_principals (issuer,subject,system_administrator)
        values ($1,$2,coalesce($3::boolean,false)) on conflict (issuer,subject) do update
        set system_administrator=coalesce($3::boolean,rag_auth_principals.system_administrator) returning id`,
      [change.issuer, change.subject, change.systemAdministrator ?? null], 'ensure operator principal');
      principalId = principal.rows[0]?.id;
      if (!principalId) throw new Error('Operator principal could not be created.');
      await queryPostgres(transaction, `insert into public.rag_workspace_members (principal_id,tenant_id,role) values ($1,$2,$3)
        on conflict (principal_id,tenant_id) do update set role=excluded.role`, [principalId, change.tenantId, change.workspaceRole], 'grant operator workspace membership');
      await queryPostgres(transaction, `insert into public.rag_knowledge_members (principal_id,tenant_id,corpus_id,role) values ($1,$2,$3,$4)
        on conflict (principal_id,tenant_id,corpus_id) do update set role=excluded.role`, [principalId, change.tenantId, change.corpusId, change.knowledgeRole], 'grant operator knowledge membership');
    } else {
      const principal = await queryPostgres<{ id: string }>(transaction, 'select id from public.rag_auth_principals where issuer=$1 and subject=$2 for update', [change.issuer, change.subject], 'find operator principal');
      principalId = principal.rows[0]?.id;
      if (!principalId) return { changed: false, principalId: null };
      if (change.action === 'revoke') {
        const removed = await queryPostgres(transaction, 'delete from public.rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3', [principalId, change.tenantId, change.corpusId], 'revoke operator knowledge membership');
        changed = (removed.rowCount ?? 0) > 0;
      } else {
        await queryPostgres(transaction, 'update public.rag_auth_principals set disabled=$2 where id=$1', [principalId, change.action === 'disable'], 'set operator principal state');
        if (change.action === 'disable') {
          // Re-enabling an account must not revive sessions or keys that may
          // have been copied before the suspension.
          await queryPostgres(transaction, 'update public.rag_auth_sessions set revoked_at=$2 where principal_id=$1 and revoked_at is null', [principalId, now], 'revoke disabled principal sessions');
          await queryPostgres(transaction, 'update public.rag_auth_api_credentials set revoked_at=$2 where principal_id=$1 and revoked_at is null', [principalId, now], 'revoke disabled principal credentials');
        }
      }
    }
    const details = {
      reason: change.reason, changed,
      ...(change.action === 'grant' ? { workspaceRole: change.workspaceRole, knowledgeRole: change.knowledgeRole, systemAdministrator: change.systemAdministrator } : {}),
      ...(['enable', 'disable'].includes(change.action) ? { scope: 'principal-global' } : {}),
    };
    await queryPostgres(transaction, `insert into public.rag_auth_audit_events
      (id,action,principal_id,tenant_id,corpus_id,created_at,details) values ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [randomUUID(), `operator-${change.action}`, principalId, ['grant', 'revoke'].includes(change.action) ? change.tenantId : null,
      ['grant', 'revoke'].includes(change.action) ? change.corpusId : null, now, JSON.stringify(details)], 'audit operator access change');
    return { changed, principalId };
  });
}
