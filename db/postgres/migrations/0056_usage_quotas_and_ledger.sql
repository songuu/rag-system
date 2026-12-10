-- T13 workspace usage quotas, cross-instance budget reservations, and immutable billing ledger.
-- Provision least-privilege grants explicitly; PUBLIC receives no privileges.

create table public.workspace_usage_quotas (
  tenant_id text primary key check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  query_rpm integer not null check (query_rpm between 1 and 1000000),
  query_tpm integer not null check (query_tpm between 1 and 100000000),
  max_concurrent_jobs integer not null check (max_concurrent_jobs between 1 and 10000),
  max_storage_bytes bigint not null check (max_storage_bytes between 1 and 1099511627776),
  monthly_cost_micro_usd bigint not null check (monthly_cost_micro_usd between 1 and 100000000000000),
  updated_at timestamptz not null default clock_timestamp()
);

create table public.workspace_budget_reservations (
  reservation_id uuid primary key,
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  actor_id text not null check (octet_length(actor_id) between 1 and 256),
  operation_kind text not null check (operation_kind in ('ask', 'embedding', 'rerank', 'ingestion', 'enrichment', 'graph', 'eval')),
  idempotency_key text not null check (octet_length(idempotency_key) between 1 and 256),
  instance_id text not null check (octet_length(instance_id) between 1 and 128),
  status text not null check (status in ('reserved', 'settled', 'cancelled', 'unknown', 'expired_still_running')),
  reserved_tokens bigint not null check (reserved_tokens >= 0),
  reserved_cost_micro_usd bigint not null check (reserved_cost_micro_usd >= 0),
  reserved_storage_bytes bigint not null default 0 check (reserved_storage_bytes >= 0),
  lease_expires_at timestamptz not null,
  compute_finished boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (tenant_id, idempotency_key),
  check ((status in ('settled', 'cancelled', 'unknown') and compute_finished = true) or status in ('reserved', 'expired_still_running'))
);

create index workspace_budget_reservations_active_idx
  on public.workspace_budget_reservations (tenant_id, created_at desc)
  where compute_finished = false;

create table public.workspace_usage_ledger (
  ledger_id uuid primary key,
  reservation_id uuid not null unique references public.workspace_budget_reservations (reservation_id) on delete restrict,
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check (corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  actor_id text not null check (octet_length(actor_id) between 1 and 256),
  operation_kind text not null check (operation_kind in ('ask', 'embedding', 'rerank', 'ingestion', 'enrichment', 'graph', 'eval')),
  measurement_kind text not null check (measurement_kind in ('measured', 'estimated', 'unknown')),
  outcome text not null check (outcome in ('completed', 'failed', 'cancelled', 'unknown')),
  input_tokens bigint check (input_tokens is null or input_tokens >= 0),
  output_tokens bigint check (output_tokens is null or output_tokens >= 0),
  storage_bytes_delta bigint not null default 0,
  actual_cost_micro_usd bigint check (actual_cost_micro_usd is null or actual_cost_micro_usd >= 0),
  estimated_cost_micro_usd bigint check (estimated_cost_micro_usd is null or estimated_cost_micro_usd >= 0),
  provider text check (provider is null or octet_length(provider) between 1 and 64),
  model text check (model is null or octet_length(model) between 1 and 128),
  settlement_digest text not null check (settlement_digest ~ '^sha256:[a-f0-9]{64}$'),
  recorded_at timestamptz not null default clock_timestamp(),
  check ((measurement_kind = 'unknown' and actual_cost_micro_usd is null) or measurement_kind in ('measured', 'estimated'))
);

create index workspace_usage_ledger_tenant_recorded_idx
  on public.workspace_usage_ledger (tenant_id, recorded_at desc);

revoke all on public.workspace_usage_quotas from public;
revoke all on public.workspace_budget_reservations from public;
revoke all on public.workspace_usage_ledger from public;
