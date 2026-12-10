-- Withdrawal is independent of a physical collection/shard generation. These
-- immutable records survive source cleanup; no physical resource is owned or
-- authorized for deletion merely because a document has been withdrawn.
create table public.document_publication_withdrawals (
  request_id uuid primary key,
  tenant_id text not null,
  corpus_id text not null,
  document_id text not null,
  expected_revision bigint not null check (expected_revision > 0 and expected_revision < 9223372036854775807),
  withdrawal_revision bigint not null,
  actor_id text not null,
  action text not null check (action in ('revoke','delete')),
  trust_level text not null check (trust_level in ('trusted','reviewed','external','quarantined')),
  created_at timestamptz not null default clock_timestamp(),
  unique (tenant_id,corpus_id,document_id,withdrawal_revision),
  unique (request_id,action),
  check (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' and corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  check (length(document_id) between 1 and 256 and document_id=btrim(document_id) and document_id !~ '[[:cntrl:]]'),
  check (length(actor_id) between 1 and 256 and actor_id=btrim(actor_id) and actor_id !~ '[[:cntrl:]]'),
  check (withdrawal_revision=expected_revision+1)
);
revoke all on public.document_publication_withdrawals from public;

-- Reference proofs for retained roots, readers and backups are not available
-- yet. Persist the intent, but make accidental execution impossible in this
-- first slice rather than claiming a runnable cleanup queue.
create table public.publication_cleanup_requests (
  request_id uuid primary key,
  action text not null default 'delete' check (action='delete'),
  state text not null default 'pending_reference_proof' check (state='pending_reference_proof'),
  executable boolean not null default false check (not executable),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (request_id,action) references public.document_publication_withdrawals(request_id,action) on delete restrict
);
revoke all on public.publication_cleanup_requests from public;

create function public.rag_keep_publication_withdrawal_immutable()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
  raise exception 'publication withdrawal receipt cannot be modified' using errcode='23514';
end $$;
revoke all on function public.rag_keep_publication_withdrawal_immutable() from public;
create trigger document_publication_withdrawal_immutable before update or delete on public.document_publication_withdrawals
  for each row execute function public.rag_keep_publication_withdrawal_immutable();

-- This first slice has no consumer or state transition. Keep its blocked intent
-- as durable as the receipt; execution requires an explicit later migration.
create trigger publication_cleanup_request_immutable before update or delete on public.publication_cleanup_requests
  for each row execute function public.rag_keep_publication_withdrawal_immutable();

create function public.rag_publication_withdrawal_receipt(p public.document_publication_withdrawals)
returns jsonb language plpgsql stable set search_path=pg_catalog as $$
declare cleanup text;
begin
  if p.action='delete' then
    select q.state into cleanup from public.publication_cleanup_requests q where q.request_id=p.request_id and not q.executable;
    if not found or cleanup is distinct from 'pending_reference_proof' then
      raise exception 'publication cleanup intent is unavailable' using errcode='55000';
    end if;
  end if;
  return jsonb_build_object('requestId',p.request_id::text,'tenantId',p.tenant_id,'corpusId',p.corpus_id,'documentId',p.document_id,
    'expectedRevision',p.expected_revision::text,'withdrawalRevision',p.withdrawal_revision::text,'action',p.action,
    'cleanupState',cleanup,'executable',false);
end $$;
revoke all on function public.rag_publication_withdrawal_receipt(public.document_publication_withdrawals) from public;

-- End-user capability and actor identity come from the trusted server. This is
-- not granted to the application role until its HTTP authorization is wired.
create function public.rag_request_publication_withdrawal(
  p_request uuid,p_tenant text,p_corpus text,p_document text,p_revision bigint,p_actor text,p_action text,p_trust text[]
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  existing public.document_publication_withdrawals%rowtype;
  h public.document_publication_heads%rowtype;
  asset public.document_assets%rowtype;
  trust text;
begin
  if p_request is null or p_tenant is null or p_tenant !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    or p_corpus is null or p_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    or p_document is null or length(p_document) not between 1 and 256 or p_document<>btrim(p_document) or p_document ~ '[[:cntrl:]]'
    or p_revision is null or p_revision < 1 or p_revision >= 9223372036854775807
    or p_actor is null or length(p_actor) not between 1 and 256 or p_actor<>btrim(p_actor) or p_actor ~ '[[:cntrl:]]'
    or p_action is null or p_action not in ('revoke','delete')
    or p_trust is null or cardinality(p_trust) not between 1 and 4 or array_position(p_trust,null) is not null
    or not p_trust <@ array['trusted','reviewed','external','quarantined']::text[]
    or cardinality(p_trust) <> (select count(distinct v) from unnest(p_trust) v) then
    raise exception 'invalid publication withdrawal arguments' using errcode='22023';
  end if;
  -- Serialize UUID consumption across documents too; a conflicting request must
  -- not partially withdraw a second head while its uniqueness check is waiting.
  perform pg_advisory_xact_lock(hashtextextended('rag-publication-withdrawal:'||p_request::text,0));
  select * into existing from public.document_publication_withdrawals where request_id=p_request;
  if found then
    -- A consumed UUID outside the authorized document is indistinguishable
    -- from an unavailable document; only a visible same-document replay may
    -- report an intent conflict.
    if (existing.tenant_id,existing.corpus_id,existing.document_id)
      is distinct from (p_tenant,p_corpus,p_document) or not existing.trust_level=any(p_trust) then
      raise exception 'publication document unavailable' using errcode='P0002';
    end if;
    if (existing.expected_revision,existing.actor_id,existing.action)
      is distinct from (p_revision,p_actor,p_action) then
      raise exception 'publication withdrawal request identity conflict' using errcode='P0001';
    end if;
    return public.rag_publication_withdrawal_receipt(existing);
  end if;
  -- Match the publisher lock order. The old revoke helper otherwise inserts a
  -- phantom head for a nonexistent document, so validate existence beforehand.
  select * into h from public.document_publication_heads
    where tenant_id=p_tenant and corpus_id=p_corpus and document_id=p_document for update;
  if not found then raise exception 'publication document unavailable' using errcode='P0002'; end if;
  select * into asset from public.document_assets
    where tenant_id=p_tenant and corpus_id=p_corpus and external_document_id=p_document
      and metadata ? 'source_kind' and metadata->>'persistence_status'='ready'
      and coalesce(metadata->>'lifecycle','active') <> 'deleted' for update;
  if not found then raise exception 'publication document unavailable' using errcode='P0002'; end if;
  trust:=coalesce(nullif(asset.metadata #>> '{document,trustLevel}',''),nullif(asset.metadata #>> '{document,trust_level}',''),'external');
  if not trust=any(p_trust) then raise exception 'publication document unavailable' using errcode='P0002'; end if;
  if h.revision is distinct from p_revision or h.generation>=9223372036854775807 then
    raise exception 'publication withdrawal revision conflict' using errcode='P0001';
  end if;
  perform public.rag_publication_control('revoke',p_tenant,p_corpus,p_document,jsonb_build_object('revision',p_revision::text));
  update public.document_assets set metadata=metadata||jsonb_build_object('retrieval_enabled',false)
    ||case when p_action='delete' then jsonb_build_object('lifecycle','deleting') else '{}'::jsonb end,
    updated_at=clock_timestamp() where id=asset.id;
  insert into public.document_publication_withdrawals
    (request_id,tenant_id,corpus_id,document_id,expected_revision,withdrawal_revision,actor_id,action,trust_level)
    values (p_request,p_tenant,p_corpus,p_document,p_revision,p_revision+1,p_actor,p_action,trust) returning * into existing;
  if p_action='delete' then insert into public.publication_cleanup_requests(request_id) values(p_request); end if;
  return public.rag_publication_withdrawal_receipt(existing);
end $$;
revoke all on function public.rag_request_publication_withdrawal(uuid,text,text,text,bigint,text,text,text[]) from public;

create function public.rag_read_publication_withdrawal(
  p_request uuid,p_tenant text,p_corpus text,p_document text,p_trust text[]
) returns jsonb language plpgsql security definer stable set search_path=pg_catalog as $$
declare existing public.document_publication_withdrawals%rowtype;
begin
  if p_request is null or p_tenant is null or p_tenant !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    or p_corpus is null or p_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    or p_document is null or length(p_document) not between 1 and 256 or p_document<>btrim(p_document) or p_document ~ '[[:cntrl:]]'
    or p_trust is null or cardinality(p_trust) not between 1 and 4 or array_position(p_trust,null) is not null
    or not p_trust <@ array['trusted','reviewed','external','quarantined']::text[]
    or cardinality(p_trust) <> (select count(distinct v) from unnest(p_trust) v) then
    raise exception 'invalid publication withdrawal status arguments' using errcode='22023';
  end if;
  select * into existing from public.document_publication_withdrawals where request_id=p_request
    and tenant_id=p_tenant and corpus_id=p_corpus and document_id=p_document and trust_level=any(p_trust);
  if not found then return null; end if;
  return public.rag_publication_withdrawal_receipt(existing);
end $$;
revoke all on function public.rag_read_publication_withdrawal(uuid,text,text,text,text[]) from public;
