-- IdP claims identify a principal; only an operator grants application access.
create table public.rag_auth_principals (
  id text primary key default gen_random_uuid()::text,
  issuer text not null,
  subject text not null,
  display_name text,
  disabled boolean not null default false,
  system_administrator boolean not null default false,
  created_at timestamptz not null default now(),
  constraint rag_auth_principals_id_check check (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  constraint rag_auth_principals_issuer_check check (length(issuer) between 1 and 2048),
  constraint rag_auth_principals_subject_check check (length(subject) between 1 and 255),
  constraint rag_auth_principals_display_name_check check (display_name is null or length(display_name) <= 256),
  constraint rag_auth_principals_identity_key unique (issuer, subject)
);

create table public.rag_workspace_members (
  principal_id text not null references public.rag_auth_principals(id) on delete cascade,
  tenant_id text not null references public.tenants(id) on delete cascade,
  role text not null,
  primary key (principal_id, tenant_id),
  constraint rag_workspace_members_role_check check (role in ('owner', 'admin', 'member', 'viewer'))
);
create index rag_workspace_members_tenant_idx on public.rag_workspace_members(tenant_id, principal_id);

create table public.rag_knowledge_members (
  principal_id text not null,
  tenant_id text not null,
  corpus_id text not null,
  role text not null,
  primary key (principal_id, tenant_id, corpus_id),
  constraint rag_knowledge_members_workspace_fk foreign key (principal_id, tenant_id)
    references public.rag_workspace_members(principal_id, tenant_id) on delete cascade,
  constraint rag_knowledge_members_corpus_fk foreign key (tenant_id, corpus_id)
    references public.corpora(tenant_id, id) on delete cascade,
  constraint rag_knowledge_members_role_check check (role in ('owner', 'admin', 'member', 'viewer'))
);
create index rag_knowledge_members_corpus_idx on public.rag_knowledge_members(tenant_id, corpus_id, principal_id);

create table public.rag_auth_login_transactions (
  token_hash text primary key,
  state text not null,
  nonce text not null,
  pkce_verifier text not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  constraint rag_auth_login_hash_check check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint rag_auth_login_state_check check (length(state) between 32 and 256 and state ~ '^[A-Za-z0-9_-]+$'),
  constraint rag_auth_login_nonce_check check (length(nonce) between 32 and 256 and nonce ~ '^[A-Za-z0-9_-]+$'),
  constraint rag_auth_login_pkce_check check (pkce_verifier ~ '^[A-Za-z0-9._~-]{43,128}$'),
  constraint rag_auth_login_lifetime_check check (isfinite(created_at) and isfinite(expires_at)
    and expires_at > created_at and expires_at <= created_at + interval '10 minutes')
);
create index rag_auth_login_expiry_idx on public.rag_auth_login_transactions(expires_at, token_hash);

create table public.rag_auth_sessions (
  token_hash text primary key,
  principal_id text not null references public.rag_auth_principals(id) on delete cascade,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  constraint rag_auth_session_hash_check check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint rag_auth_session_lifetime_check check (isfinite(created_at) and isfinite(expires_at)
    and expires_at > created_at and expires_at <= created_at + interval '24 hours'),
  constraint rag_auth_session_revoked_check check (revoked_at is null or isfinite(revoked_at))
);
create index rag_auth_sessions_principal_idx on public.rag_auth_sessions(principal_id);
create index rag_auth_sessions_expiry_idx on public.rag_auth_sessions(expires_at);

create table public.rag_auth_api_credentials (
  id text primary key default gen_random_uuid()::text,
  token_hash text not null unique,
  principal_id text not null,
  tenant_id text not null,
  corpus_id text not null,
  role text not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  constraint rag_auth_api_id_check check (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  constraint rag_auth_api_hash_check check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint rag_auth_api_role_check check (role in ('owner', 'admin', 'member', 'viewer')),
  constraint rag_auth_api_lifetime_check check (isfinite(created_at) and isfinite(expires_at)
    and expires_at > created_at and expires_at <= created_at + interval '90 days'),
  constraint rag_auth_api_revoked_check check (revoked_at is null or isfinite(revoked_at)),
  -- Removing an ACL also removes its credentials, so re-granting access cannot
  -- silently resurrect a credential minted before revocation.
  constraint rag_auth_api_membership_fk foreign key (principal_id, tenant_id, corpus_id)
    references public.rag_knowledge_members(principal_id, tenant_id, corpus_id) on delete cascade
);
create index rag_auth_api_principal_scope_idx on public.rag_auth_api_credentials(principal_id, tenant_id, corpus_id);
create index rag_auth_api_expiry_idx on public.rag_auth_api_credentials(expires_at);

-- Keep audit identifiers after operator deletion of a principal or corpus.
-- There are deliberately no cascading foreign keys on historical audit rows.
create table public.rag_auth_audit_events (
  id text primary key default gen_random_uuid()::text,
  action text not null,
  principal_id text,
  tenant_id text,
  corpus_id text,
  credential_id text,
  created_at timestamptz not null,
  actor_database_role text not null default session_user,
  details jsonb not null default '{}'::jsonb,
  constraint rag_auth_audit_action_check check (action ~ '^[a-z][a-z0-9-]{0,63}$'),
  constraint rag_auth_audit_date_check check (isfinite(created_at)),
  constraint rag_auth_audit_details_check check (jsonb_typeof(details) = 'object' and octet_length(details::text) <= 4096)
);
create index rag_auth_audit_principal_idx on public.rag_auth_audit_events(principal_id, created_at);

revoke all privileges on table public.rag_auth_principals, public.rag_workspace_members,
  public.rag_knowledge_members, public.rag_auth_login_transactions,
  public.rag_auth_sessions, public.rag_auth_api_credentials, public.rag_auth_audit_events from public;
