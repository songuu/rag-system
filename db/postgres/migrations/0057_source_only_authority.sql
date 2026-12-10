-- G2 source-only persistence authority for progressive source retrieval (0057+).
-- Authority is deliberately split from connector receipts and retrieval records.
-- All tables revoke PUBLIC privileges; grant least-privilege access explicitly.

create table public.source_corpus_epochs (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  discovery_epoch bigint not null default 1 check (discovery_epoch > 0),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id, corpus_id)
);

create table public.source_catalog (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  source_id text not null check (source_id ~ '^src:[A-Za-z0-9._:-]{1,120}$'),
  authority_kind text not null check (authority_kind in ('published', 'source-only')),
  logical_name text not null check (octet_length(logical_name) between 1 and 512),
  content_type text not null check (octet_length(content_type) between 1 and 128),
  trust_level text not null check (trust_level in ('trusted', 'reviewed', 'external', 'quarantined')),
  lifecycle_state text not null check (lifecycle_state in ('registered', 'active', 'updating', 'unavailable', 'revoked', 'archived')),
  current_head_revision bigint not null check (current_head_revision > 0),
  valid_from timestamptz,
  valid_until timestamptz,
  deletion_policy text not null default 'retain-until-g3' check (deletion_policy in ('retain-until-g3', 'legal-hold')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id, corpus_id, source_id),
  check (valid_until is null or valid_from is null or valid_until >= valid_from)
);

create table public.source_versions (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  source_id text not null check (source_id ~ '^src:[A-Za-z0-9._:-]{1,120}$'),
  revision bigint not null check (revision > 0),
  version_id uuid not null unique,
  request_id uuid not null,
  raw_digest text not null check (raw_digest ~ '^sha256:[a-f0-9]{64}$'),
  byte_size bigint not null check (byte_size between 1 and 52428800),
  original_metadata_json jsonb not null default '{}'::jsonb check (jsonb_typeof(original_metadata_json) = 'object'),
  source_bytes bytea not null,
  publication_document_id text,
  publication_generation bigint check (publication_generation is null or publication_generation > 0),
  created_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id, corpus_id, source_id, revision),
  unique (tenant_id, corpus_id, source_id, request_id),
  foreign key (tenant_id, corpus_id, source_id)
    references public.source_catalog (tenant_id, corpus_id, source_id)
    on delete restrict,
  check (octet_length(source_bytes) = byte_size),
  check (raw_digest = 'sha256:' || encode(sha256(source_bytes), 'hex'))
);

create table public.source_parsed_artifacts (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  source_id text not null check (source_id ~ '^src:[A-Za-z0-9._:-]{1,120}$'),
  revision bigint not null check (revision > 0),
  parser_revision text not null check (octet_length(parser_revision) between 1 and 128),
  preprocessing_digest text not null check (preprocessing_digest ~ '^sha256:[a-f0-9]{64}$'),
  canonical_text_hash text not null check (canonical_text_hash ~ '^sha256:[a-f0-9]{64}$'),
  structure_metadata_json jsonb not null default '{}'::jsonb check (jsonb_typeof(structure_metadata_json) = 'object'),
  artifact_state text not null check (artifact_state in ('missing', 'building', 'ready', 'failed')),
  byte_size bigint not null default 0 check (byte_size >= 0),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id, corpus_id, source_id, revision, parser_revision, preprocessing_digest),
  foreign key (tenant_id, corpus_id, source_id, revision)
    references public.source_versions (tenant_id, corpus_id, source_id, revision)
    on delete restrict
);

create table public.source_change_events (
  event_id uuid primary key,
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  source_id text not null check (source_id ~ '^src:[A-Za-z0-9._:-]{1,120}$'),
  revision bigint not null check (revision > 0),
  discovery_epoch bigint not null check (discovery_epoch > 0),
  event_kind text not null check (event_kind in ('registered', 'replaced', 'revoked', 'reenabled', 'delete_requested', 'artifact_ready')),
  idempotency_key text not null check (octet_length(idempotency_key) between 1 and 256),
  processed_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  unique (tenant_id, corpus_id, idempotency_key)
);

create table public.source_route_dependencies (
  route_id uuid not null,
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  actor_id text not null check (octet_length(actor_id) between 1 and 256),
  source_id text not null check (source_id ~ '^src:[A-Za-z0-9._:-]{1,120}$'),
  source_revision bigint not null check (source_revision > 0),
  source_text_hash text not null check (source_text_hash ~ '^sha256:[a-f0-9]{64}$'),
  range_start integer not null check (range_start >= 0),
  range_end integer not null check (range_end > range_start),
  discovery_epoch bigint not null check (discovery_epoch > 0),
  expires_at timestamptz not null,
  byte_cap integer not null check (byte_cap between 1 and 1048576),
  token_cap integer not null check (token_cap between 1 and 32768),
  stale boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  primary key (route_id, source_id),
  foreign key (tenant_id, corpus_id, source_id)
    references public.source_catalog (tenant_id, corpus_id, source_id)
    on delete restrict
);

create table public.source_explorations (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  actor_id text not null check (octet_length(actor_id) between 1 and 256),
  conversation_id text not null check (octet_length(conversation_id) between 1 and 128),
  turn_revision bigint not null check (turn_revision > 0),
  discovery_epoch bigint not null check (discovery_epoch > 0),
  state_json text not null check (octet_length(state_json) between 2 and 16384),
  expires_at timestamptz not null,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id, corpus_id, actor_id, conversation_id),
  check (jsonb_typeof(state_json::jsonb) = 'object')
);

create table public.source_lifecycle_receipts (
  request_id uuid primary key,
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  source_id text not null check (source_id ~ '^src:[A-Za-z0-9._:-]{1,120}$'),
  action text not null check (action in ('register', 'replace', 'revoke', 'reenable', 'delete_intent')),
  expected_revision bigint not null check (expected_revision >= 0),
  resulting_revision bigint not null check (resulting_revision > 0),
  resulting_epoch bigint not null check (resulting_epoch > 0),
  actor_id text not null check (octet_length(actor_id) between 1 and 256),
  publication_withdrawal_request_id uuid,
  physical_deletion_authorized boolean not null default false check (physical_deletion_authorized = false),
  created_at timestamptz not null default clock_timestamp()
);

revoke all on public.source_corpus_epochs from public;
revoke all on public.source_catalog from public;
revoke all on public.source_versions from public;
revoke all on public.source_parsed_artifacts from public;
revoke all on public.source_change_events from public;
revoke all on public.source_route_dependencies from public;
revoke all on public.source_explorations from public;
revoke all on public.source_lifecycle_receipts from public;
