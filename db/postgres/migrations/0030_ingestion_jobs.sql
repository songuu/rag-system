-- Source receipt and job acceptance share one bounded transaction. A prepared
-- job is handed off to the existing publication queue, never published here.
create table public.ingestion_uploads (
  upload_id uuid primary key,
  tenant_id text not null,
  corpus_id text not null,
  byte_size bigint not null default 0 check (byte_size between 0 and 52428800),
  chunk_count integer not null default 0 check (chunk_count between 0 and 200),
  raw_sha256 text check (raw_sha256 ~ '^sha256:[a-f0-9]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  unique(upload_id,tenant_id,corpus_id),
  foreign key(tenant_id,corpus_id) references public.corpora(tenant_id,id) on delete cascade,
  check ((byte_size=0 and chunk_count=0 and raw_sha256 is null)
    or (byte_size>0 and chunk_count=(byte_size+262143)/262144 and raw_sha256 is not null))
);
create table public.ingestion_upload_chunks (
  upload_id uuid not null references public.ingestion_uploads(upload_id) on delete cascade,
  chunk_index integer not null check(chunk_index between 0 and 199),
  data bytea not null check(octet_length(data) between 1 and 262144),
  primary key(upload_id,chunk_index)
);
create index ingestion_uploads_scope_idx on public.ingestion_uploads(tenant_id,corpus_id);
create table public.ingestion_jobs (
  id uuid primary key,
  tenant_id text not null,
  corpus_id text not null,
  request_id uuid not null,
  document_id text not null check (document_id='upload:'||request_id::text),
  upload_id uuid not null unique,
  filename text not null check(length(filename) between 1 and 200 and filename=btrim(filename)),
  content_type text not null check(length(content_type) between 1 and 200 and content_type=btrim(content_type)),
  expected_chunk_hash text check(expected_chunk_hash ~ '^sha256:[a-f0-9]{64}$'),
  input_digest text not null check(input_digest ~ '^sha256:[a-f0-9]{64}$'),
  actor_id text not null check(length(actor_id) between 1 and 256 and actor_id=btrim(actor_id)),
  access_mode text not null check(access_mode in ('oidc','single-tenant-token','local-dev')),
  submitted_role text not null check(submitted_role in ('owner','admin','member')),
  api_credential_id text check(api_credential_id ~ '^[a-f0-9-]{36}$'),
  knowledge_json jsonb not null check(jsonb_typeof(knowledge_json)='object' and octet_length(knowledge_json::text)<=65536),
  status text not null default 'queued' check(status in ('queued','running','prepared','failed','cancelled')),
  attempts integer not null default 0 check(attempts between 0 and 3),
  max_attempts integer not null default 3 check(max_attempts=3),
  next_attempt_at timestamptz not null default clock_timestamp(),
  lease_token uuid,
  lease_generation bigint not null default 0 check(lease_generation>=0),
  lease_expires_at timestamptz,
  error_code text check(error_code ~ '^[A-Z][A-Z0-9_]{0,79}$'),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique(tenant_id,corpus_id,request_id),
  foreign key(tenant_id,corpus_id) references public.corpora(tenant_id,id) on delete cascade,
  foreign key(upload_id,tenant_id,corpus_id) references public.ingestion_uploads(upload_id,tenant_id,corpus_id)
    deferrable initially deferred,
  check ((status='running' and lease_token is not null and lease_expires_at is not null and lease_generation>0)
    or (status<>'running' and lease_token is null and lease_expires_at is null)),
  check (isfinite(created_at) and isfinite(updated_at) and isfinite(next_attempt_at)
    and (lease_expires_at is null or isfinite(lease_expires_at)))
);
create index ingestion_jobs_claim_idx on public.ingestion_jobs(next_attempt_at,created_at,id)
  where status in ('queued','running');
create index ingestion_jobs_scope_status_idx on public.ingestion_jobs(tenant_id,corpus_id,status);
create unique index ingestion_jobs_token_idx on public.ingestion_jobs(lease_token) where lease_token is not null;
revoke all on public.ingestion_uploads,public.ingestion_upload_chunks,public.ingestion_jobs from public;

create function public.rag_guard_ingestion_source() returns trigger language plpgsql set search_path=pg_catalog as $$
declare target uuid;
begin
  -- Owner-driven corpus cascade cleanup is separate from application mutation.
  if tg_op='DELETE' and pg_trigger_depth()>1 then return old; end if;
  if tg_table_name='ingestion_uploads' then
    target:=case when tg_op='DELETE' then old.upload_id else new.upload_id end;
  else
    target:=case when tg_op='DELETE' then old.upload_id else new.upload_id end;
    perform 1 from public.ingestion_uploads where upload_id=target for update;
  end if;
  if exists(select 1 from public.ingestion_jobs where upload_id=target) then
    raise exception 'accepted ingestion sources are immutable' using errcode='55000';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function public.rag_guard_ingestion_source() from public;
create trigger ingestion_uploads_immutable before update or delete on public.ingestion_uploads
  for each row execute function public.rag_guard_ingestion_source();
create trigger ingestion_chunks_immutable before insert or update or delete on public.ingestion_upload_chunks
  for each row execute function public.rag_guard_ingestion_source();

create function public.rag_guard_ingestion_job() returns trigger language plpgsql set search_path=pg_catalog as $$
declare mutable_columns text[]:=array['status','attempts','next_attempt_at','lease_token','lease_generation','lease_expires_at','error_code','updated_at'];
  uploaded public.ingestion_uploads%rowtype; chunks_count integer; chunks_bytes bigint;
begin
  if tg_op='INSERT' then
    select * into uploaded from public.ingestion_uploads where upload_id=new.upload_id for update;
    if not found or uploaded.tenant_id<>new.tenant_id or uploaded.corpus_id<>new.corpus_id
      or uploaded.byte_size<1 or uploaded.raw_sha256 is null or new.status<>'queued' or new.attempts<>0
      or new.lease_generation<>0 or new.lease_token is not null or new.lease_expires_at is not null then
      raise exception 'ingestion job requires a complete immutable source' using errcode='55000';
    end if;
    select count(*),coalesce(sum(octet_length(data)),0) into chunks_count,chunks_bytes
      from public.ingestion_upload_chunks where upload_id=new.upload_id;
    if chunks_count<>uploaded.chunk_count or chunks_bytes<>uploaded.byte_size then
      raise exception 'ingestion source chunks are incomplete' using errcode='55000';
    end if;
    return new;
  end if;
  if (to_jsonb(new)-mutable_columns) is distinct from (to_jsonb(old)-mutable_columns)
    or old.status in ('prepared','failed','cancelled') and new is distinct from old then
    raise exception 'ingestion identity or terminal state is immutable' using errcode='55000';
  end if;
  if new.attempts<old.attempts or new.lease_generation<old.lease_generation then
    raise exception 'ingestion fencing cannot move backwards' using errcode='55000';
  end if;
  if old.status='running' and new.status in ('queued','prepared','failed') and old.lease_expires_at<=clock_timestamp()
    and not (new.status='failed' and old.attempts>=old.max_attempts and new.error_code='INGESTION_ATTEMPTS_EXHAUSTED') then
    raise exception 'expired ingestion lease cannot complete or retry' using errcode='55000';
  end if;
  if new.status='running' then
    if old.status='running' and old.lease_expires_at>clock_timestamp() then
      if new.lease_token is distinct from old.lease_token or new.lease_generation<>old.lease_generation or new.attempts<>old.attempts then
        raise exception 'live ingestion lease cannot be replaced' using errcode='55000';
      end if;
    elsif new.lease_generation<>old.lease_generation+1 or new.attempts<>old.attempts+1 then
      raise exception 'new ingestion lease requires an advanced fence' using errcode='55000';
    end if;
  end if;
  return new;
end $$;
revoke all on function public.rag_guard_ingestion_job() from public;
create trigger ingestion_job_transition before insert or update on public.ingestion_jobs
  for each row execute function public.rag_guard_ingestion_job();

create or replace function public.rag_knowledge_config_has_publications(p_tenant text,p_corpus text)
returns boolean language sql volatile security definer set search_path=pg_catalog as $$
  select exists(select 1 from public.document_publication_heads where tenant_id=p_tenant and corpus_id=p_corpus)
    or exists(select 1 from public.publication_requests where tenant_id=p_tenant and corpus_id=p_corpus)
    or exists(select 1 from public.ingestion_jobs where tenant_id=p_tenant and corpus_id=p_corpus and status in ('queued','running'))
$$;
revoke all on function public.rag_knowledge_config_has_publications(text,text) from public;

-- Preserve the verified publication protocol while admitting a 50 MiB source.
alter table public.document_publication_assets
  drop constraint document_publication_assets_source_bytes_check,
  drop constraint document_publication_assets_source_identity_bytes_check,
  add constraint document_publication_assets_source_bytes_check check(octet_length(source_bytes) between 1 and 52428800),
  add constraint document_publication_assets_source_identity_bytes_check check(octet_length(source_identity_bytes) between 1 and 52428800);
alter table public.publication_requests
  drop constraint publication_requests_source_bytes_check,
  drop constraint publication_requests_source_identity_bytes_check,
  add constraint publication_requests_source_bytes_check check(octet_length(source_bytes) between 1 and 52428800),
  add constraint publication_requests_source_identity_bytes_check check(octet_length(source_identity_bytes) between 1 and 52428800);

create or replace function public.rag_stage_publication_asset(
  p_tenant text, p_corpus text, p_document text, p_generation bigint, p_revision bigint,
  p_lease uuid, p_collection text, p_content_version text, p_manifest text,
  p_source bytea, p_source_identity bytea, p_chunks jsonb
) returns boolean language plpgsql security definer set search_path = pg_catalog as $$
declare
  h public.document_publication_heads%rowtype;
  a public.document_publication_attempts%rowtype;
  payload jsonb;
  computed_manifest text;
  computed_content text;
  computed_raw text;
  expected_chunk jsonb;
  actual_chunk jsonb;
  descriptor jsonb;
  v_chunk_index integer;
  vector_bytes bytea;
  dimension integer;
begin
  if p_tenant is null or p_corpus is null or p_document is null or p_generation is null or p_generation < 1
    or p_revision is null or p_revision < 1 or p_lease is null or p_collection is null
    or p_content_version is null or p_content_version !~ '^sha256:[0-9a-f]{64}$'
    or p_manifest is null or octet_length(p_manifest) not between 1 and 262144
    or p_source is null or octet_length(p_source) not between 1 and 52428800
    or p_source_identity is null or octet_length(p_source_identity) not between 1 and 52428800
    or p_chunks is null or jsonb_typeof(p_chunks) <> 'array' or octet_length(p_chunks::text) > 12582912 then
    raise exception 'invalid publication asset' using errcode = '22023';
  end if;
  computed_manifest := 'sha256:' || encode(sha256(convert_to(p_manifest, 'UTF8')), 'hex');
  computed_content := 'sha256:' || encode(sha256(p_source_identity), 'hex');
  computed_raw := 'sha256:' || encode(sha256(p_source), 'hex');
  payload := p_manifest::jsonb;
  if jsonb_typeof(payload) <> 'object' or payload->>'profile' is distinct from 'rag-publication-asset/v1'
    or payload->>'tenantId' is distinct from p_tenant or payload->>'corpusId' is distinct from p_corpus
    or payload->>'documentId' is distinct from p_document or payload->>'contentVersion' is distinct from p_content_version
    or payload #>> '{source,identityDigest}' is distinct from computed_content
    or payload #>> '{source,rawDigest}' is distinct from computed_raw or computed_content <> p_content_version then
    raise exception 'publication asset digest mismatch' using errcode = '22023';
  end if;
  if jsonb_typeof(payload->'chunks') is distinct from 'array'
    or jsonb_array_length(payload->'chunks') not between 1 and 1000
    or jsonb_array_length(payload->'chunks') <> jsonb_array_length(p_chunks)
    or coalesce(payload #>> '{embedding,dimension}', '') !~ '^[1-9][0-9]{0,4}$' then
    raise exception 'invalid publication chunk manifest' using errcode = '22023';
  end if;
  dimension := (payload #>> '{embedding,dimension}')::integer;
  if dimension > 65536 or dimension::bigint * 4 * jsonb_array_length(p_chunks) > 8388608 then
    raise exception 'publication vector capacity exceeded' using errcode = '22023';
  end if;

  -- Match the lock order of rag_publication_control to serialize a staging
  -- write with revoke, superseding begin, and lease transitions.
  select * into h from public.document_publication_heads
    where tenant_id=p_tenant and corpus_id=p_corpus and document_id=p_document for update;
  -- A new generation may be staged after a revoke while visibility remains
  -- revoked. Its revision changes only on a future verified publication.
  if not found or h.generation <> p_generation or h.revision <> p_revision then
    raise exception 'publication asset head conflict' using errcode = 'P0001';
  end if;
  select * into a from public.document_publication_attempts
    where tenant_id=p_tenant and corpus_id=p_corpus and document_id=p_document and generation=p_generation for update;
  if not found or a.expected_revision <> p_revision or a.status <> 'staging'
    or a.lease_token is distinct from p_lease or a.lease_expires_at <= clock_timestamp()
    or a.physical_collection is distinct from p_collection or a.content_version is distinct from p_content_version
    or a.manifest_digest is distinct from computed_manifest then
    raise exception 'publication asset attempt conflict' using errcode = 'P0001';
  end if;

  insert into public.document_publication_assets (tenant_id, corpus_id, document_id, generation,
    content_version, manifest_digest, manifest_json, source_bytes, source_identity_bytes)
  values (p_tenant, p_corpus, p_document, p_generation, p_content_version, computed_manifest,
    p_manifest, p_source, p_source_identity)
  on conflict (tenant_id, corpus_id, document_id, generation) do nothing;
  if not exists (select 1 from public.document_publication_assets
    where tenant_id=p_tenant and corpus_id=p_corpus and document_id=p_document and generation=p_generation
      and content_version=p_content_version and manifest_digest=computed_manifest and manifest_json=p_manifest
      and source_bytes=p_source and source_identity_bytes=p_source_identity) then
    raise exception 'publication asset conflict' using errcode = 'P0001';
  end if;
  for v_chunk_index in 0..jsonb_array_length(p_chunks)-1 loop
    expected_chunk := payload->'chunks'->v_chunk_index;
    actual_chunk := p_chunks->v_chunk_index;
    if jsonb_typeof(expected_chunk) is distinct from 'object' or jsonb_typeof(actual_chunk) is distinct from 'object'
      or actual_chunk - array['chunkIndex','content','embeddingBase64','metadataJson','descriptorJson']::text[] <> '{}'::jsonb
      or expected_chunk->>'chunkIndex' is distinct from v_chunk_index::text
      or actual_chunk->>'chunkIndex' is distinct from v_chunk_index::text
      or jsonb_typeof(actual_chunk->'content') is distinct from 'string'
      or octet_length(actual_chunk->>'content') not between 1 and 65000
      or jsonb_typeof(actual_chunk->'embeddingBase64') is distinct from 'string'
      or jsonb_typeof(actual_chunk->'metadataJson') is distinct from 'string'
      or jsonb_typeof(actual_chunk->'descriptorJson') is distinct from 'string'
      or jsonb_typeof((actual_chunk->>'metadataJson')::jsonb) is distinct from 'object' then
      raise exception 'invalid publication chunk' using errcode = '22023';
    end if;
    descriptor := (actual_chunk->>'descriptorJson')::jsonb;
    vector_bytes := decode(actual_chunk->>'embeddingBase64', 'base64');
    if jsonb_typeof(descriptor) is distinct from 'object'
      or descriptor->>'chunkIndex' is distinct from v_chunk_index::text
      or expected_chunk->>'descriptorDigest' is distinct from 'sha256:' || encode(sha256(convert_to(actual_chunk->>'descriptorJson', 'UTF8')), 'hex')
      or octet_length(vector_bytes) <> dimension * 4
      or descriptor->>'contentDigest' is distinct from 'sha256:' || encode(sha256(convert_to(actual_chunk->>'content', 'UTF8')), 'hex')
      or descriptor->>'embeddingDigest' is distinct from 'sha256:' || encode(sha256(vector_bytes), 'hex')
      or descriptor->>'metadataDigest' is distinct from 'sha256:' || encode(sha256(convert_to(actual_chunk->>'metadataJson', 'UTF8')), 'hex') then
      raise exception 'publication chunk digest mismatch' using errcode = '22023';
    end if;
    insert into public.document_publication_asset_chunks (tenant_id, corpus_id, document_id, generation, chunk_index, payload)
      values (p_tenant, p_corpus, p_document, p_generation, v_chunk_index, actual_chunk)
      on conflict (tenant_id, corpus_id, document_id, generation, chunk_index) do nothing;
    if not exists (select 1 from public.document_publication_asset_chunks stored
      where stored.tenant_id=p_tenant and stored.corpus_id=p_corpus and stored.document_id=p_document
        and stored.generation=p_generation and stored.chunk_index=v_chunk_index and stored.payload=actual_chunk) then
      raise exception 'publication chunk conflict' using errcode = 'P0001';
    end if;
  end loop;
  if a.lease_expires_at <= clock_timestamp() then
    raise exception 'publication asset lease expired' using errcode = 'P0001';
  end if;
  return true;
end;
$$;
revoke all on function public.rag_stage_publication_asset(text,text,text,bigint,bigint,uuid,text,text,text,bytea,bytea,jsonb) from public;

-- The application may read memberships but must never receive their UPDATE
-- privilege merely to acquire shared locks during an ingestion handoff.
create function public.rag_lock_ingestion_authorization(
  p_actor text,p_tenant text,p_corpus text,p_credential text
) returns table(workspace_role text,knowledge_role text,credential_role text)
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare w_role text; k_role text; c_role text:='owner';
begin
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'ingestion authorization requires read committed isolation' using errcode='55000';
  end if;
  -- Keep this order consistent with credential issuance and operator revocation.
  perform 1 from public.rag_auth_principals p
    where p.id=p_actor and not p.disabled for share of p;
  if not found then return; end if;
  select w.role into w_role from public.rag_workspace_members w
    where w.principal_id=p_actor and w.tenant_id=p_tenant for share of w;
  if not found then return; end if;
  select k.role into k_role from public.rag_knowledge_members k
    where k.principal_id=p_actor and k.tenant_id=p_tenant and k.corpus_id=p_corpus for share of k;
  if not found then return; end if;
  if p_credential is not null then
    select c.role into c_role from public.rag_auth_api_credentials c
      where c.id=p_credential and c.principal_id=p_actor and c.tenant_id=p_tenant
        and c.corpus_id=p_corpus and c.revoked_at is null and c.expires_at>clock_timestamp()
      for share of c;
    if not found then return; end if;
  end if;
  return query select w_role,k_role,c_role;
end $$;
revoke all on function public.rag_lock_ingestion_authorization(text,text,text,text) from public;

