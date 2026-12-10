-- A manual recovery is a new source/job, never a transition out of failed.
create table public.ingestion_manual_retries (
  tenant_id text not null,
  corpus_id text not null,
  parent_request_id uuid not null,
  retry_request_id uuid not null,
  root_request_id uuid not null,
  depth integer not null check(depth between 1 and 3),
  intent_digest text not null check(intent_digest ~ '^sha256:[a-f0-9]{64}$'),
  created_at timestamptz not null default clock_timestamp() check(isfinite(created_at)),
  primary key(tenant_id,corpus_id,retry_request_id),
  unique(tenant_id,corpus_id,parent_request_id),
  foreign key(tenant_id,corpus_id,parent_request_id)
    references public.ingestion_jobs(tenant_id,corpus_id,request_id),
  foreign key(tenant_id,corpus_id,retry_request_id)
    references public.ingestion_jobs(tenant_id,corpus_id,request_id),
  foreign key(tenant_id,corpus_id,root_request_id)
    references public.ingestion_jobs(tenant_id,corpus_id,request_id),
  check(parent_request_id<>retry_request_id and root_request_id<>retry_request_id)
);
revoke all on public.ingestion_manual_retries from public;

-- Recovery holds the configuration lock while checking all document history.
-- Bound that lookup to this document rather than scanning a corpus queue.
create index publication_requests_ingestion_retry_document_idx
  on public.publication_requests using btree(tenant_id,corpus_id,document_id);

-- Private publication and connector state is exposed only as a conservative
-- boolean. The external request UUID must not be confused with queue job.id.
create function public.rag_ingestion_retry_blocked(p_tenant text,p_corpus text,p_job uuid)
returns boolean language plpgsql volatile security definer set search_path=pg_catalog as $$
declare j public.ingestion_jobs%rowtype;
begin
  if p_tenant is null or p_corpus is null or p_job is null then return true; end if;
  select * into j from public.ingestion_jobs
    where id=p_job and tenant_id=p_tenant and corpus_id=p_corpus;
  if not found then return true; end if;
  return exists(select 1 from public.publication_requests q where q.request_id=j.id)
    or exists(select 1 from public.publication_requests q
      where q.tenant_id=p_tenant and q.corpus_id=p_corpus and q.document_id=j.document_id)
    or exists(select 1 from public.document_publication_heads h
      where h.tenant_id=p_tenant and h.corpus_id=p_corpus and h.document_id=j.document_id)
    or exists(select 1 from public.document_publication_attempts a
      where a.tenant_id=p_tenant and a.corpus_id=p_corpus and a.document_id=j.document_id)
    or exists(select 1 from public.publication_operation_intents i
      where i.tenant_id=p_tenant and i.corpus_id=p_corpus and i.document_id=j.document_id)
    or exists(select 1 from public.connector_document_bindings b
      where b.tenant_id=p_tenant and b.corpus_id=p_corpus and b.request_id=j.request_id)
    or exists(select 1 from public.connector_document_binding_versions v
      where v.tenant_id=p_tenant and v.corpus_id=p_corpus and v.request_id=j.request_id);
end $$;
revoke all on function public.rag_ingestion_retry_blocked(text,text,uuid) from public;

create function public.rag_guard_ingestion_manual_retry() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare parent public.ingestion_jobs%rowtype; child public.ingestion_jobs%rowtype;
  predecessor public.ingestion_manual_retries%rowtype;
  parent_source public.ingestion_uploads%rowtype; child_source public.ingestion_uploads%rowtype;
begin
  if tg_op<>'INSERT' then
    raise exception 'ingestion manual retry receipts are immutable' using errcode='55000';
  end if;
  perform public.rag_lock_knowledge_config(new.tenant_id,new.corpus_id,false);
  select * into parent from public.ingestion_jobs
    where tenant_id=new.tenant_id and corpus_id=new.corpus_id and request_id=new.parent_request_id for update;
  if not found or parent.status<>'failed' or parent.lease_token is not null or parent.lease_expires_at is not null
    or public.rag_ingestion_retry_blocked(new.tenant_id,new.corpus_id,parent.id) then
    raise exception 'ingestion parent is not eligible for recovery' using errcode='55000';
  end if;
  select * into child from public.ingestion_jobs
    where tenant_id=new.tenant_id and corpus_id=new.corpus_id and request_id=new.retry_request_id;
  if not found or child.status<>'queued' or child.attempts<>0 or child.lease_generation<>0
    or child.lease_token is not null or child.lease_expires_at is not null or child.upload_id=parent.upload_id
    or child.actor_id<>parent.actor_id or child.access_mode<>parent.access_mode
    or child.filename<>parent.filename or child.content_type<>parent.content_type
    or child.expected_chunk_hash is distinct from parent.expected_chunk_hash
    or child.knowledge_json is distinct from parent.knowledge_json
    or child.document_metadata is distinct from parent.document_metadata then
    raise exception 'ingestion recovery identity mismatch' using errcode='55000';
  end if;
  select * into predecessor from public.ingestion_manual_retries
    where tenant_id=new.tenant_id and corpus_id=new.corpus_id and retry_request_id=new.parent_request_id;
  if found then
    if new.root_request_id<>predecessor.root_request_id or new.depth<>predecessor.depth+1 then
      raise exception 'ingestion recovery lineage mismatch' using errcode='55000';
    end if;
  elsif new.root_request_id<>new.parent_request_id or new.depth<>1 then
    raise exception 'ingestion recovery root mismatch' using errcode='55000';
  end if;
  select * into parent_source from public.ingestion_uploads where upload_id=parent.upload_id;
  select * into child_source from public.ingestion_uploads where upload_id=child.upload_id;
  if parent_source.raw_sha256 is null or parent_source.raw_sha256 is distinct from child_source.raw_sha256
    or parent_source.byte_size is distinct from child_source.byte_size
    or parent_source.chunk_count is distinct from child_source.chunk_count then
    raise exception 'ingestion recovery source mismatch' using errcode='55000';
  end if;
  return new;
end $$;
revoke all on function public.rag_guard_ingestion_manual_retry() from public;
create trigger ingestion_manual_retry_identity before insert or update or delete on public.ingestion_manual_retries
  for each row execute function public.rag_guard_ingestion_manual_retry();
