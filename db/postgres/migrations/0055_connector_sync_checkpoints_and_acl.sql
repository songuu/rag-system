-- Persistent inbound connector sync checkpoints and explicit fail-closed source ACL mapping bindings.
-- Provision least-privilege role grants separately; PUBLIC receives no privileges.

create table public.connector_source_acl_mappings (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  provider text not null check (provider in ('s3', 'webdav', 'confluence')),
  namespace_key text not null check (octet_length(namespace_key) between 1 and 512),
  mapping_revision bigint not null check (mapping_revision > 0),
  mapping_status text not null default 'unverified' check (mapping_status in ('unverified', 'verified', 'revoked')),
  allowed_role_map_json text not null check (octet_length(allowed_role_map_json) between 2 and 16384),
  mapping_digest text not null check (mapping_digest ~ '^sha256:[a-f0-9]{64}$'),
  verified_by_actor_id text,
  verified_at timestamptz,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id, corpus_id, provider, namespace_key),
  check (mapping_digest = 'sha256:' || encode(sha256(convert_to(allowed_role_map_json, 'UTF8')), 'hex')),
  check (jsonb_typeof(allowed_role_map_json::jsonb) = 'object'),
  check (
    (mapping_status = 'verified' and verified_by_actor_id is not null and octet_length(verified_by_actor_id) between 1 and 256 and verified_at is not null)
    or (mapping_status in ('unverified', 'revoked'))
  )
);

create table public.connector_sync_checkpoints (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  provider text not null check (provider in ('s3', 'webdav', 'confluence')),
  namespace_key text not null check (octet_length(namespace_key) between 1 and 512),
  checkpoint_revision bigint not null check (checkpoint_revision > 0),
  cursor_token text check (cursor_token is null or octet_length(cursor_token) between 1 and 2048),
  observation_digest text not null check (observation_digest ~ '^sha256:[a-f0-9]{64}$'),
  acl_mapping_revision bigint not null check (acl_mapping_revision > 0),
  acl_mapping_digest text not null check (acl_mapping_digest ~ '^sha256:[a-f0-9]{64}$'),
  last_request_id uuid not null,
  synced_document_count integer not null check (synced_document_count >= 0),
  no_longer_visible_count integer not null check (no_longer_visible_count >= 0),
  checkpoint_json text not null check (octet_length(checkpoint_json) between 2 and 16384),
  checkpoint_digest text not null check (checkpoint_digest ~ '^sha256:[a-f0-9]{64}$'),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id, corpus_id, provider, namespace_key),
  unique (tenant_id, corpus_id, provider, namespace_key, last_request_id),
  foreign key (tenant_id, corpus_id, provider, namespace_key)
    references public.connector_source_acl_mappings (tenant_id, corpus_id, provider, namespace_key)
    on delete restrict,
  check (checkpoint_digest = 'sha256:' || encode(sha256(convert_to(checkpoint_json, 'UTF8')), 'hex')),
  check (jsonb_typeof(checkpoint_json::jsonb) = 'object'),
  check ((checkpoint_json::jsonb->>'schemaVersion' = 'connector-sync-checkpoint/v1') is true),
  check ((checkpoint_json::jsonb->>'provider' = provider) is true),
  check ((checkpoint_json::jsonb->>'namespaceKey' = namespace_key) is true)
);

create table public.connector_sync_checkpoint_history (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  provider text not null check (provider in ('s3', 'webdav', 'confluence')),
  namespace_key text not null check (octet_length(namespace_key) between 1 and 512),
  checkpoint_revision bigint not null check (checkpoint_revision > 0),
  predecessor_revision bigint check (predecessor_revision is null or predecessor_revision = checkpoint_revision - 1),
  request_id uuid not null,
  observation_digest text not null check (observation_digest ~ '^sha256:[a-f0-9]{64}$'),
  acl_mapping_revision bigint not null check (acl_mapping_revision > 0),
  acl_mapping_digest text not null check (acl_mapping_digest ~ '^sha256:[a-f0-9]{64}$'),
  checkpoint_digest text not null check (checkpoint_digest ~ '^sha256:[a-f0-9]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id, corpus_id, provider, namespace_key, checkpoint_revision),
  unique (tenant_id, corpus_id, provider, namespace_key, request_id),
  foreign key (tenant_id, corpus_id, provider, namespace_key)
    references public.connector_sync_checkpoints (tenant_id, corpus_id, provider, namespace_key)
    on delete restrict,
  check ((checkpoint_revision = 1 and predecessor_revision is null) or (checkpoint_revision > 1 and predecessor_revision = checkpoint_revision - 1))
);

revoke all on public.connector_source_acl_mappings from public;
revoke all on public.connector_sync_checkpoints from public;
revoke all on public.connector_sync_checkpoint_history from public;
