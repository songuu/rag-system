import { queryPostgres, type PostgresQueryClient } from '../postgres/client';
import { leastPrivilegedRole } from '../security/knowledge-access';
import { assertCapability, RagSecurityError, resolveRagSecurityContext, type RagTenantRole } from '../security/request-context';
import { IngestionError, type IngestionJob } from './ingestion-job-store';

interface AuthorizationRow { workspace_role: unknown; knowledge_role: unknown; credential_role: unknown }
const ROLES: readonly string[] = ['viewer', 'member', 'admin', 'owner'];
export type IngestionAuthorizationIdentity = Pick<IngestionJob, 'tenantId' | 'corpusId' | 'actorId' | 'accessMode' | 'role' | 'apiCredentialId' | 'requestId'>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Accepted work retains an identity, never a cached permission or session secret. */
export async function assertIngestionAuthorized(job: IngestionAuthorizationIdentity, client: PostgresQueryClient,
  options: { lock?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<RagTenantRole> {
  const env = options.env ?? process.env;
  const currentMode = (env.RAG_ACCESS_MODE || env.RAG_AUTH_MODE || 'local-dev').trim().toLowerCase();
  const submittedRole = role(job.role, job);
  if (currentMode !== job.accessMode) throw denied(job);
  if (job.accessMode !== 'oidc') {
    if (job.apiCredentialId !== undefined) throw denied(job);
    // Reuse the same fixed-scope and production-mode rules as an HTTP request.
    // A server token is only used in memory; it is not retained by a queued job.
    const context = await resolveRagSecurityContext({ headers: { get(name) {
      return name.toLowerCase() === 'authorization' && env.RAG_SINGLE_TENANT_TOKEN?.trim()
        ? `Bearer ${env.RAG_SINGLE_TENANT_TOKEN.trim()}` : null;
    } } }, { env, capability: 'ingest', requestIdFactory: () => job.requestId });
    if (context.actorId !== job.actorId || context.tenantId !== job.tenantId || context.corpusId !== job.corpusId) throw denied(job);
    const effectiveRole=leastPrivilegedRole(submittedRole, context.role);
    assertCapability({ ...context, role: effectiveRole }, 'ingest');
    return effectiveRole;
  }
  const hasCredential = job.apiCredentialId !== undefined;
  if (hasCredential && (typeof job.apiCredentialId !== 'string' || !UUID.test(job.apiCredentialId))) throw denied(job);
  const values: unknown[] = [job.actorId, job.tenantId, job.corpusId];
  let sql: string;
  if (options.lock === true) {
    // FOR SHARE needs UPDATE privileges on membership tables. This narrowly
    // scoped authority locks rows without granting the app membership writes.
    values.push(job.apiCredentialId ?? null);
    sql = 'select workspace_role,knowledge_role,credential_role from public.rag_lock_ingestion_authorization($1,$2,$3,$4)';
  } else {
    if (hasCredential) values.push(job.apiCredentialId);
    sql = `select w.role as workspace_role,k.role as knowledge_role,${hasCredential ? 'c.role' : "'owner'::text"} as credential_role
      from public.rag_auth_principals p
      join public.rag_workspace_members w on w.principal_id = p.id
      join public.rag_knowledge_members k on k.principal_id = p.id and k.tenant_id = w.tenant_id
      ${hasCredential ? `join public.rag_auth_api_credentials c on c.principal_id = p.id
        and c.tenant_id = k.tenant_id and c.corpus_id = k.corpus_id
        and c.id = $4 and c.revoked_at is null and c.expires_at > clock_timestamp()` : ''}
      where p.id = $1 and k.tenant_id = $2 and k.corpus_id = $3 and not p.disabled`;
  }
  let rows: AuthorizationRow[];
  try { rows = (await queryPostgres<AuthorizationRow>(client, sql, values, 'check current ingestion authorization')).rows; }
  catch (error) { throw new IngestionError('INGESTION_UNAVAILABLE', { cause: error }); }
  if (!Array.isArray(rows) || rows.length > 1) throw new IngestionError('INGESTION_UNAVAILABLE');
  if (rows.length === 0) throw denied(job);
  const current = rows[0];
  const effectiveRole = leastPrivilegedRole(submittedRole, role(current.workspace_role, job),
    role(current.knowledge_role, job), role(current.credential_role, job));
  assertCapability({ actorId: job.actorId, tenantId: job.tenantId, corpusId: job.corpusId,
    role: effectiveRole, accessMode: 'oidc', requestId: job.requestId, enforceIsolation: true }, 'ingest');
  return effectiveRole;
}

function role(value: unknown, job: IngestionAuthorizationIdentity): RagTenantRole {
  if (typeof value !== 'string' || !ROLES.includes(value)) throw denied(job);
  return value as RagTenantRole;
}
function denied(job: IngestionAuthorizationIdentity): RagSecurityError {
  return new RagSecurityError({ code: 'RAG_CAPABILITY_FORBIDDEN', status: 403,
    message: 'The submitting actor is no longer allowed to ingest into this knowledge base.', requestId: job.requestId });
}
