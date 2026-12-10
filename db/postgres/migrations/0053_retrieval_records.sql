-- Retrieval history is deliberately a closed metadata row, never a trace or a
-- request/response archive. User ownership is enforced by the authenticated app.
create table public.retrieval_records (
  execution_id uuid primary key,
  correlation_request_id uuid,
  entrypoint text not null check(entrypoint='search'),
  actor_id text not null check(actor_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  tenant_id text not null check(tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_id text not null check(corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  config_source text check(config_source in ('active','legacy')),
  config_revision bigint check(config_revision>0),
  config_digest text check(config_digest ~ '^sha256:[0-9a-f]{64}$'),
  index_fingerprint text check(index_fingerprint ~ '^sha256:[0-9a-f]{64}$'),
  started_at timestamptz not null,
  ended_at timestamptz not null,
  elapsed_ms integer not null check(elapsed_ms>=0),
  terminal text not null check(terminal in ('succeeded','failed','timed-out','cancelled')),
  code text not null check(code in ('SEARCH_OK','SEARCH_FAILED','SEARCH_TIMEOUT','SEARCH_CANCELLED','SEARCH_CONFIGURATION_UNAVAILABLE','SEARCH_REJECTED')),
  result_count integer check(result_count>=0),
  embedding_executed boolean,
  stage_names text[] not null,
  stage_states text[] not null,
  stage_elapsed_ms integer[] not null,
  stage_input_counts integer[] not null,
  stage_output_counts integer[] not null,
  recorded_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  check(execution_id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  check(correlation_request_id is null or correlation_request_id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  constraint retrieval_records_configuration check(
    (config_source is null and config_revision is null and config_digest is null and index_fingerprint is null)
    or (config_source is not null and config_source='active' and config_revision is not null and config_digest is not null and index_fingerprint is not null)
    or (config_source is not null and config_source='legacy' and config_revision is null and config_digest is not null and index_fingerprint is not null)),
  constraint retrieval_records_terminal check(
    (terminal='succeeded' and code='SEARCH_OK' and result_count is not null)
    or (terminal='failed' and code in ('SEARCH_FAILED','SEARCH_CONFIGURATION_UNAVAILABLE','SEARCH_REJECTED') and result_count is null)
    or (terminal='timed-out' and code='SEARCH_TIMEOUT' and result_count is null)
    or (terminal='cancelled' and code='SEARCH_CANCELLED' and result_count is null)),
  constraint retrieval_records_time check(isfinite(started_at) and isfinite(ended_at) and ended_at>=started_at
    and started_at=date_trunc('milliseconds',started_at) and ended_at=date_trunc('milliseconds',ended_at)
    and isfinite(recorded_at) and isfinite(expires_at) and expires_at=recorded_at+interval '168 hours')
);
create index retrieval_records_owner_page on public.retrieval_records(actor_id,tenant_id,corpus_id,ended_at desc,execution_id desc);
create index retrieval_records_expiry on public.retrieval_records(expires_at,execution_id);
revoke all on public.retrieval_records from public;

create function public.rag_keep_retrieval_record() returns trigger
language plpgsql set search_path=pg_catalog as $$
declare count_stages integer; i integer;
begin
  if tg_op<>'INSERT' then
    raise exception 'retrieval record terminal rows are immutable' using errcode='55000';
  end if;
  new.expires_at:=new.recorded_at+interval '168 hours';
  count_stages:=cardinality(new.stage_names);
  if count_stages>6
    or cardinality(new.stage_states)<>count_stages or cardinality(new.stage_elapsed_ms)<>count_stages
    or cardinality(new.stage_input_counts)<>count_stages or cardinality(new.stage_output_counts)<>count_stages
    or coalesce(array_ndims(new.stage_names),1)<>1 or coalesce(array_lower(new.stage_names,1),1)<>1
    or coalesce(array_ndims(new.stage_states),1)<>1 or coalesce(array_lower(new.stage_states,1),1)<>1
    or coalesce(array_ndims(new.stage_elapsed_ms),1)<>1 or coalesce(array_lower(new.stage_elapsed_ms,1),1)<>1
    or coalesce(array_ndims(new.stage_input_counts),1)<>1 or coalesce(array_lower(new.stage_input_counts,1),1)<>1
    or coalesce(array_ndims(new.stage_output_counts),1)<>1 or coalesce(array_lower(new.stage_output_counts,1),1)<>1 then
    raise exception 'invalid retrieval record stage shape' using errcode='22023';
  end if;
  for i in 1..count_stages loop
    if new.stage_names[i] is null or new.stage_names[i] not in ('dense','lexical','fusion','parent-dedup','rerank','context')
      or new.stage_states[i] is null or new.stage_states[i] not in ('completed','disabled','empty')
      or new.stage_elapsed_ms[i]<0 or new.stage_input_counts[i]<0 or new.stage_output_counts[i]<0
      or new.stage_names[i]=any(new.stage_names[1:i-1]) then
      raise exception 'invalid retrieval record stage value' using errcode='22023';
    end if;
  end loop;
  if pg_column_size(new)>16384 then
    raise exception 'retrieval record metadata budget exceeded' using errcode='54000';
  end if;
  return new;
end $$;
revoke all on function public.rag_keep_retrieval_record() from public;
create trigger retrieval_records_terminal_identity before insert or update on public.retrieval_records
for each row execute function public.rag_keep_retrieval_record();
