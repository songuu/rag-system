import {queryPostgres, type PostgresQueryClient} from '../postgres/client';
import {leastPrivilegedRole} from '../security/knowledge-access';
import {assertCapability, RagSecurityError, type RagSecurityContext, type RagTenantRole} from '../security/request-context';
import {isRetrievalExecutionId, requireRetrievalRecordProfile, RetrievalRecordError} from './retrieval-record';

export type RetrievalRecordAuthorizationIdentity = Pick<RagSecurityContext,
  'actorId' | 'tenantId' | 'corpusId' | 'role' | 'accessMode' | 'requestId' | 'apiCredentialId'>;
interface AuthorizationRow { workspace_role: unknown; knowledge_role: unknown; credential_role: unknown }
const ROLES = ['viewer', 'member', 'admin', 'owner'] as const;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** The historical SQL name is role-neutral; query never grants ingestion. */
export async function assertRetrievalRecordAuthorized(identity: RetrievalRecordAuthorizationIdentity,
  client: PostgresQueryClient, options: {env?: NodeJS.ProcessEnv} = {}): Promise<RagTenantRole> {
  requireRetrievalRecordProfile(options.env ?? process.env);
  if (!identity || identity.accessMode !== 'oidc' || !isRetrievalExecutionId(identity.actorId)
    || !SCOPE.test(identity.tenantId) || !SCOPE.test(identity.corpusId) || !isRole(identity.role)
    || typeof identity.requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(identity.requestId)
    || identity.apiCredentialId !== undefined && !isRetrievalExecutionId(identity.apiCredentialId)) throw new RetrievalRecordError();
  let rows: AuthorizationRow[];
  try {
    rows = (await queryPostgres<AuthorizationRow>(client,
      'select workspace_role,knowledge_role,credential_role from public.rag_lock_ingestion_authorization($1,$2,$3,$4)',
      [identity.actorId, identity.tenantId, identity.corpusId, identity.apiCredentialId ?? null],
      'check current retrieval record query authorization')).rows;
  } catch { throw new RetrievalRecordError(); }
  if (!Array.isArray(rows) || rows.length > 1) throw new RetrievalRecordError();
  if (rows.length === 0) throw new RagSecurityError({code: 'RAG_CAPABILITY_FORBIDDEN', status: 403,
    message: 'The authenticated actor is no longer allowed to query this knowledge base.', requestId: identity.requestId});
  const current = rows[0];
  if (!isRole(current.workspace_role) || !isRole(current.knowledge_role) || !isRole(current.credential_role)) throw new RetrievalRecordError();
  const effective = leastPrivilegedRole(identity.role, current.workspace_role, current.knowledge_role, current.credential_role);
  assertCapability({...identity, role: effective, enforceIsolation: true}, 'query');
  return effective;
}

function isRole(value: unknown): value is RagTenantRole { return typeof value === 'string' && ROLES.includes(value as RagTenantRole); }
