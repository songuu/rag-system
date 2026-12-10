-- Managed index references are persistent and shared across document roots.
-- This protocol never grants a physical deletion permit. Backend attestation
-- and writer drainage are separate trusted-coordinator evidence, not TTLs.
create table public.publication_resource_backends (
  provider text primary key check(provider in ('milvus','elasticsearch')),
  backend_id uuid not null default gen_random_uuid() unique,
  verified boolean not null default false,
  backend_identity text,
  evidence_digest text,
  created_at timestamptz not null default clock_timestamp(),
  unique(provider,backend_id),
  check(not verified or (length(backend_identity) between 1 and 256 and evidence_digest ~ '^sha256:[a-f0-9]{64}$'))
);
insert into public.publication_resource_backends(provider) values('milvus'),('elasticsearch');
create table public.publication_resources (
  id uuid primary key default gen_random_uuid(), provider text not null, backend_id uuid not null,
  physical_id text not null check(length(physical_id) between 1 and 128 and physical_id !~ '[[:cntrl:][:space:]]'),
  resource_name text not null check(length(resource_name) between 1 and 255),
  state text not null default 'live' check(state in ('live','gc_fenced')),
  epoch bigint not null default 1 check(epoch>0),
  writer_drain_evidence text check(writer_drain_evidence ~ '^sha256:[a-f0-9]{64}$'),
  writer_drain_event bigint,
  writer_drain_fingerprint text check(writer_drain_fingerprint ~ '^sha256:[a-f0-9]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  foreign key(provider,backend_id) references public.publication_resource_backends(provider,backend_id),
  unique(provider,backend_id,physical_id)
);
create table public.publication_resource_roots (
  id uuid primary key, tenant_id text not null, corpus_id text not null,
  root_kind text not null check(root_kind in ('document','corpus')),
  root_key text not null check(length(root_key) between 1 and 256),
  generation bigint not null check(generation>0), binding_digest text not null check(binding_digest ~ '^sha256:[a-f0-9]{64}$'),
  vector_digest text not null check(vector_digest ~ '^sha256:[a-f0-9]{64}$'),
  sealed boolean not null default false,
  state text not null default 'retained' check(state in ('active','retained','released')),
  retain_until timestamptz,
  retention_evidence text check(retention_evidence ~ '^sha256:[a-f0-9]{64}$'),
  retirement_evidence text check(retirement_evidence ~ '^sha256:[a-f0-9]{64}$'),
  release_evidence text check(release_evidence ~ '^sha256:[a-f0-9]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  unique(tenant_id,corpus_id,root_kind,root_key,generation)
);
create table public.publication_resource_root_members (
  root_id uuid not null references public.publication_resource_roots(id),
  resource_id uuid not null references public.publication_resources(id),
  primary key(root_id,resource_id)
);
create index publication_resource_root_member_resource on public.publication_resource_root_members(resource_id);
-- Only these two operational tables may be excluded from the backup SHARE
-- lock set. The exported MVCC snapshot still includes their consistent data.
create table public.publication_resource_pins (
  pin_id uuid primary key, kind text not null check(kind in ('reader','backup','publisher')),
  tenant_id text,corpus_id text,
  state text not null default 'active' check(state in ('active','released','unknown')),
  vector_digest text not null check(vector_digest ~ '^sha256:[a-f0-9]{64}$'),
  resource_count integer not null check(resource_count between 0 and 4096),
  created_at timestamptz not null default clock_timestamp(), finished_at timestamptz,
  check((kind='reader' and tenant_id is not null and corpus_id is not null) or (kind<>'reader' and tenant_id is null and corpus_id is null))
);
create table public.publication_resource_pin_members (
  pin_id uuid not null references public.publication_resource_pins(pin_id),
  resource_id uuid not null references public.publication_resources(id),
  primary key(pin_id,resource_id)
);
create index publication_resource_pin_member_resource on public.publication_resource_pin_members(resource_id);
create table public.publication_resource_gc_proofs (
  proof_id uuid primary key,request_id uuid not null unique references public.publication_cleanup_requests(request_id),
  withdrawal_revision bigint not null, body jsonb not null,
  physical_deletion_authorized boolean not null default false check(not physical_deletion_authorized),
  created_at timestamptz not null default clock_timestamp()
);
create table public.publication_resource_pin_reconciliations (
  pin_id uuid primary key references public.publication_resource_pins(pin_id),
  evidence_digest text not null check(evidence_digest ~ '^sha256:[a-f0-9]{64}$'),
  created_at timestamptz not null default clock_timestamp()
);
revoke all on public.publication_resource_backends,public.publication_resources,public.publication_resource_roots,
  public.publication_resource_root_members,public.publication_resource_pins,public.publication_resource_pin_members,
  public.publication_resource_gc_proofs,public.publication_resource_pin_reconciliations from public;

create function public.rag_guard_publication_backend_identity() returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE' or (new.provider,new.backend_id,new.created_at) is distinct from (old.provider,old.backend_id,old.created_at)
  or (old.verified and (new.verified,new.backend_identity,new.evidence_digest) is distinct from (old.verified,old.backend_identity,old.evidence_digest)) then
  raise exception 'publication backend identity is immutable' using errcode='23514';end if;return new;
end $$;
revoke all on function public.rag_guard_publication_backend_identity() from public;
create trigger publication_resource_backend_identity before update or delete on public.publication_resource_backends
 for each row execute function public.rag_guard_publication_backend_identity();

create function public.rag_guard_publication_resource_identity() returns trigger language plpgsql set search_path=pg_catalog as $$
begin
  if tg_op='DELETE' or (new.id,new.provider,new.backend_id,new.physical_id,new.resource_name,new.created_at)
    is distinct from (old.id,old.provider,old.backend_id,old.physical_id,old.resource_name,old.created_at)
    or new.epoch<old.epoch or (old.state='gc_fenced' and new.state<>'gc_fenced') then
    raise exception 'publication resource identity or fence is immutable' using errcode='23514';
  end if; return new;
end $$;
revoke all on function public.rag_guard_publication_resource_identity() from public;
create trigger publication_resource_identity before update or delete on public.publication_resources
  for each row execute function public.rag_guard_publication_resource_identity();
create function public.rag_keep_publication_reference_evidence() returns trigger language plpgsql set search_path=pg_catalog as $$
begin raise exception 'publication reference evidence is immutable' using errcode='23514'; end $$;
revoke all on function public.rag_keep_publication_reference_evidence() from public;
create trigger publication_resource_proof_immutable before update or delete on public.publication_resource_gc_proofs
  for each row execute function public.rag_keep_publication_reference_evidence();
create trigger publication_resource_pin_reconciliation_immutable before update or delete on public.publication_resource_pin_reconciliations
  for each row execute function public.rag_keep_publication_reference_evidence();
create function public.rag_guard_publication_root_identity() returns trigger language plpgsql set search_path=pg_catalog as $$
declare v_resource public.publication_resources%rowtype;
begin
  if tg_op='DELETE' or (new.id,new.tenant_id,new.corpus_id,new.root_kind,new.root_key,new.generation,new.binding_digest,new.vector_digest,new.created_at)
    is distinct from (old.id,old.tenant_id,old.corpus_id,old.root_kind,old.root_key,old.generation,old.binding_digest,old.vector_digest,old.created_at)
    or (old.sealed and not new.sealed) then raise exception 'publication root identity is immutable' using errcode='23514'; end if;
  if (new.state='active' and old.state<>'active') or (new.state='retained' and old.state='released') then
    if not new.sealed then raise exception 'publication root is unsealed' using errcode='23514'; end if;
    for v_resource in select r.* from public.publication_resources r join public.publication_resource_root_members m on m.resource_id=r.id
      where m.root_id=new.id order by r.provider,r.backend_id,r.physical_id for update of r loop
      if v_resource.state<>'live' then raise exception 'publication resource has a GC fence' using errcode='P0001'; end if;
    end loop;
  end if; return new;
end $$;
revoke all on function public.rag_guard_publication_root_identity() from public;
create trigger publication_resource_root_identity before update or delete on public.publication_resource_roots
  for each row execute function public.rag_guard_publication_root_identity();
create function public.rag_guard_publication_root_member() returns trigger language plpgsql set search_path=pg_catalog as $$
declare v_sealed boolean;v_state text;
begin
  if tg_op<>'INSERT' then raise exception 'publication root vector is immutable' using errcode='23514'; end if;
  select r.sealed into v_sealed from public.publication_resource_roots r where r.id=new.root_id;
  if v_sealed is distinct from false then raise exception 'publication root vector is sealed' using errcode='23514'; end if;
  select r.state into v_state from public.publication_resources r where r.id=new.resource_id for update;
  if v_state is distinct from 'live' then raise exception 'publication resource has a GC fence' using errcode='P0001'; end if;return new;
end $$;
revoke all on function public.rag_guard_publication_root_member() from public;
create trigger publication_resource_root_vector before insert or update or delete on public.publication_resource_root_members
  for each row execute function public.rag_guard_publication_root_member();

create function public.rag_reference_resource(p_provider text,p_name text,p_physical text) returns uuid
language plpgsql set search_path=pg_catalog as $$
declare v_backend uuid;v_resource public.publication_resources%rowtype;
begin
  if p_provider not in ('milvus','elasticsearch') or p_provider is null or p_name is null or p_physical is null
    or length(p_physical) not between 1 and 128 or p_physical ~ '[[:cntrl:][:space:]]'
    or (p_provider='milvus' and (p_name !~ '^[A-Za-z_][A-Za-z0-9_]{0,254}$' or p_physical !~ '^[1-9][0-9]{0,18}$'))
    or (p_provider='elasticsearch' and (p_name !~ '^[a-z][a-z0-9_-]{0,254}$' or p_physical !~ '^[A-Za-z0-9_-]{1,128}$')) then
    raise exception 'invalid publication physical identity' using errcode='22023';end if;
  select b.backend_id into v_backend from public.publication_resource_backends b where b.provider=p_provider;
  if not found then raise exception 'publication backend identity unavailable' using errcode='55000';end if;
  insert into public.publication_resources(provider,backend_id,physical_id,resource_name) values(p_provider,v_backend,p_physical,p_name)
    on conflict(provider,backend_id,physical_id) do nothing;
  select * into v_resource from public.publication_resources r where r.provider=p_provider and r.backend_id=v_backend and r.physical_id=p_physical for update;
  if v_resource.resource_name is distinct from p_name or v_resource.state<>'live' then
    raise exception 'publication physical identity conflict or GC fence' using errcode='P0001';end if;return v_resource.id;
end $$;
revoke all on function public.rag_reference_resource(text,text,text) from public;

-- Private coordinator API; the vector may be shared by many document/corpus roots.
create function public.rag_register_publication_resource_root(p_root uuid,p_tenant text,p_corpus text,p_kind text,p_key text,
  p_generation bigint,p_binding text,p_resources jsonb,p_active boolean) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare v_entry jsonb;v_ids uuid[]:='{}';v_id uuid;v_digest text;v_existing public.publication_resource_roots%rowtype;v_new boolean;
begin
  if p_root is null or p_tenant is null or p_tenant !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    or p_corpus is null or p_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' or p_kind not in ('document','corpus') or p_kind is null
    or p_key is null or length(p_key) not between 1 and 256 or p_key<>btrim(p_key) or p_key ~ '[[:cntrl:]]' or p_generation is null or p_generation<1
    or p_binding is null or p_binding !~ '^sha256:[a-f0-9]{64}$' or p_active is null
    or jsonb_typeof(p_resources) is distinct from 'array' or jsonb_array_length(p_resources) not between 1 and 16 then
    raise exception 'invalid publication root vector' using errcode='22023';end if;
  perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
  for v_entry in select value from jsonb_array_elements(p_resources) order by value->>'provider',value->>'resourceId' loop
    v_id:=public.rag_reference_resource(v_entry->>'provider',v_entry->>'resourceName',v_entry->>'resourceId');
    if v_id=any(v_ids) then raise exception 'duplicate publication root resource' using errcode='22023';end if;
    v_ids:=array_append(v_ids,v_id);
  end loop;
  select 'sha256:'||encode(sha256(convert_to(coalesce(jsonb_agg(x order by x)::text,'[]'),'UTF8')),'hex') into v_digest from unnest(v_ids) x;
  select * into v_existing from public.publication_resource_roots r where r.id=p_root for update;v_new:=not found;
  if v_new then
    insert into public.publication_resource_roots(id,tenant_id,corpus_id,root_kind,root_key,generation,binding_digest,vector_digest)
      values(p_root,p_tenant,p_corpus,p_kind,p_key,p_generation,p_binding,v_digest);
    insert into public.publication_resource_root_members(root_id,resource_id) select p_root,x from unnest(v_ids) x;
    update public.publication_resource_roots set sealed=true where id=p_root;
  elsif (v_existing.tenant_id,v_existing.corpus_id,v_existing.root_kind,v_existing.root_key,v_existing.generation,v_existing.binding_digest,v_existing.vector_digest,v_existing.sealed)
    is distinct from (p_tenant,p_corpus,p_kind,p_key,p_generation,p_binding,v_digest,true) then
    raise exception 'publication root identity conflict' using errcode='P0001';end if;
  if v_new or (p_active and v_existing.state is distinct from 'active') then
    update public.publication_resources set epoch=epoch+1 where id=any(v_ids);
  end if;
  if p_active and (v_new or v_existing.state is distinct from 'active') then
    -- A new activation starts a new retention interval; an old expired policy
    -- must not make a later withdrawal immediately collectable.
    update public.publication_resource_roots set state='active',retain_until=null,retention_evidence=null,retirement_evidence=null,release_evidence=null where id=p_root;
  end if;return p_root;
end $$;
revoke all on function public.rag_register_publication_resource_root(uuid,text,text,text,text,bigint,text,jsonb,boolean) from public;

create function public.rag_track_publication_resource_root() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare v_root uuid;v_binding text;v_resources jsonb;
begin
  -- Avoid a head->configuration blocking inversion for ad-hoc privileged DML.
  if not public.rag_lock_knowledge_config(new.tenant_id,new.corpus_id,true) then
    raise exception 'publication reference scope is busy' using errcode='P0001';end if;
  if tg_op='UPDATE' and old.active_generation is not null and old.active_generation is distinct from new.active_generation then
    v_root:=md5(jsonb_build_array('document-resource-root/v1',old.tenant_id,old.corpus_id,old.document_id,old.active_generation)::text)::uuid;
    update public.publication_resource_roots set state='retained' where id=v_root and state='active';
  end if;
  if new.active_generation is null or new.revoked then return new;end if;
  select a.manifest_digest into v_binding from public.document_publication_attempts a where
    (a.tenant_id,a.corpus_id,a.document_id,a.generation)=(new.tenant_id,new.corpus_id,new.document_id,new.active_generation);
  select jsonb_agg(jsonb_build_object('provider',s.provider,'resourceName',s.resource_name,'resourceId',s.resource_id) order by s.provider)
    into v_resources from public.document_publication_provider_seals s where
    (s.tenant_id,s.corpus_id,s.document_id,s.generation)=(new.tenant_id,new.corpus_id,new.document_id,new.active_generation);
  if jsonb_array_length(v_resources) is distinct from 2 then raise exception 'publication index pair unavailable for resource root' using errcode='55000';end if;
  v_root:=md5(jsonb_build_array('document-resource-root/v1',new.tenant_id,new.corpus_id,new.document_id,new.active_generation)::text)::uuid;
  perform public.rag_register_publication_resource_root(v_root,new.tenant_id,new.corpus_id,'document',new.document_id,new.active_generation,v_binding,v_resources,true);
  return new;
end $$;
revoke all on function public.rag_track_publication_resource_root() from public;
create trigger publication_resource_head_root after insert or update of active_generation,revoked on public.document_publication_heads
  for each row execute function public.rag_track_publication_resource_root();

-- Adopt all retained sealed generations, not only current active pointers.
-- Missing provider pairs remain fail-closed in inspection/pin admission.
do $$
declare v record;v_id uuid;
begin
  for v in select a.tenant_id,a.corpus_id,a.document_id,a.generation,a.manifest_digest,
    coalesce(bool_or(h.active_generation=a.generation and not h.revoked),false) as active,
    jsonb_agg(jsonb_build_object('provider',s.provider,'resourceName',s.resource_name,'resourceId',s.resource_id) order by s.provider) as resources
    from public.document_publication_attempts a join public.document_publication_heads h using(tenant_id,corpus_id,document_id)
    join public.document_publication_provider_seals s on (s.tenant_id,s.corpus_id,s.document_id,s.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation)
    group by a.tenant_id,a.corpus_id,a.document_id,a.generation,a.manifest_digest having count(*)=2 loop
    v_id:=md5(jsonb_build_array('document-resource-root/v1',v.tenant_id,v.corpus_id,v.document_id,v.generation)::text)::uuid;
    perform public.rag_register_publication_resource_root(v_id,v.tenant_id,v.corpus_id,'document',v.document_id,v.generation,v.manifest_digest,v.resources,v.active);
  end loop;
end $$;

create function public.rag_guard_publication_resource_pin() returns trigger language plpgsql set search_path=pg_catalog as $$
begin
  if tg_op='DELETE' or (new.pin_id,new.kind,new.tenant_id,new.corpus_id,new.vector_digest,new.resource_count,new.created_at)
    is distinct from (old.pin_id,old.kind,old.tenant_id,old.corpus_id,old.vector_digest,old.resource_count,old.created_at)
    or (old.state='released' and new.state<>'released')
    or (old.state='unknown' and new.state<>'unknown' and not (new.state='released' and exists(
      select 1 from public.publication_resource_pin_reconciliations e where e.pin_id=old.pin_id))) then
    raise exception 'publication resource pin identity or uncertainty cannot be discarded' using errcode='23514';end if;return new;
end $$;
revoke all on function public.rag_guard_publication_resource_pin() from public;
create trigger publication_resource_pin_identity before update or delete on public.publication_resource_pins
  for each row execute function public.rag_guard_publication_resource_pin();
create function public.rag_guard_publication_pin_member() returns trigger language plpgsql set search_path=pg_catalog as $$
declare v public.publication_resource_pins%rowtype;v_state text;
begin
  if tg_op<>'INSERT' then raise exception 'publication pin vector is immutable' using errcode='23514';end if;
  select * into v from public.publication_resource_pins p where p.pin_id=new.pin_id;
  if v.state is distinct from 'active' then raise exception 'publication pin vector is not active' using errcode='23514';end if;
  if not exists(select 1 from public.publication_resource_pin_members m where m.pin_id=new.pin_id and m.resource_id=new.resource_id)
    and (select count(*) from public.publication_resource_pin_members m where m.pin_id=new.pin_id)>=v.resource_count then
    raise exception 'publication pin vector count differs' using errcode='23514';end if;
  select r.state into v_state from public.publication_resources r where r.id=new.resource_id for update;
  if v_state is distinct from 'live' then raise exception 'publication resource has a GC fence' using errcode='P0001';end if;return new;
end $$;
revoke all on function public.rag_guard_publication_pin_member() from public;
create trigger publication_resource_pin_vector before insert or update or delete on public.publication_resource_pin_members
  for each row execute function public.rag_guard_publication_pin_member();

create function public.rag_publication_resource_pin_receipt(p public.publication_resource_pins) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('pinId',p.pin_id::text,'kind',p.kind,'state',p.state,'resourceCount',p.resource_count,'physicalDeletionAuthorized',false)
$$;
revoke all on function public.rag_publication_resource_pin_receipt(public.publication_resource_pins) from public;
-- The caller must already have locked every referenced resource in canonical order.
create function public.rag_insert_publication_resource_pin(p_pin uuid,p_kind text,p_tenant text,p_corpus text,p_ids uuid[],p_binding jsonb) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare v_digest text;v_existing public.publication_resource_pins%rowtype;
begin
  v_digest:='sha256:'||encode(sha256(convert_to(p_binding::text,'UTF8')),'hex');
  insert into public.publication_resource_pins(pin_id,kind,tenant_id,corpus_id,vector_digest,resource_count)
    values(p_pin,p_kind,p_tenant,p_corpus,v_digest,cardinality(p_ids)) on conflict(pin_id) do nothing;
  select * into v_existing from public.publication_resource_pins p where p.pin_id=p_pin for update;
  if (v_existing.kind,v_existing.tenant_id,v_existing.corpus_id) is distinct from (p_kind,p_tenant,p_corpus) then
    raise exception 'publication resource pin unavailable' using errcode='P0002';end if;
  if v_existing.vector_digest is distinct from v_digest or v_existing.state<>'active' then
    raise exception 'publication resource pin identity conflict' using errcode='P0001';end if;
  insert into public.publication_resource_pin_members(pin_id,resource_id) select p_pin,x from unnest(p_ids) x on conflict do nothing;
  return public.rag_publication_resource_pin_receipt(v_existing);
end $$;
revoke all on function public.rag_insert_publication_resource_pin(uuid,text,text,text,uuid[],jsonb) from public;

create function public.rag_acquire_publication_reader_pin(p_pin uuid,p_tenant text,p_corpus text,p_documents jsonb,p_trust text[]) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_doc jsonb;v_entry jsonb;v_ids uuid[]:='{}';v_resource public.publication_resources%rowtype;v_doc_count integer;
begin
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'reader reference admission requires read committed' using errcode='55000';end if;
  if p_pin is null or p_tenant is null or p_tenant !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    or p_corpus is null or p_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    or p_trust is null or cardinality(p_trust) not between 1 and 4 or array_position(p_trust,null) is not null
    or not p_trust <@ array['trusted','reviewed','external','quarantined']::text[] or cardinality(p_trust)<>(select count(distinct x) from unnest(p_trust) x)
    or jsonb_typeof(p_documents) is distinct from 'array' or jsonb_array_length(p_documents)>128 then
    raise exception 'invalid publication reader pin' using errcode='22023';end if;
  v_doc_count:=jsonb_array_length(p_documents);
  if (select count(distinct x->>'documentId') from jsonb_array_elements(p_documents) x)<>v_doc_count then
    raise exception 'duplicate publication reader binding' using errcode='22023';end if;
  for v_doc in select value from jsonb_array_elements(p_documents) loop
    if jsonb_typeof(v_doc->'resources') is distinct from 'array' or jsonb_array_length(v_doc->'resources')<>2
      or coalesce(v_doc->>'generation','') !~ '^[1-9][0-9]{0,18}$' or coalesce(v_doc->>'revision','') !~ '^[1-9][0-9]{0,18}$'
      or coalesce(v_doc->>'manifestDigest','') !~ '^sha256:[a-f0-9]{64}$' then raise exception 'invalid reader binding' using errcode='22023';end if;
    if not exists(select 1 from public.document_publication_heads h join public.document_publication_attempts a
      on (a.tenant_id,a.corpus_id,a.document_id,a.generation)=(h.tenant_id,h.corpus_id,h.document_id,h.active_generation)
      join public.document_assets d on (d.tenant_id,d.corpus_id,d.external_document_id)=(h.tenant_id,h.corpus_id,h.document_id)
      where (h.tenant_id,h.corpus_id,h.document_id)=(p_tenant,p_corpus,v_doc->>'documentId') and not h.revoked
      and h.active_generation::text=v_doc->>'generation' and h.revision::text=v_doc->>'revision'
      and a.manifest_digest=v_doc->>'manifestDigest' and a.status='published'
      and d.metadata->>'retrieval_enabled' is distinct from 'false' and coalesce(d.metadata->>'lifecycle','active')='active'
      and coalesce(nullif(d.metadata #>> '{document,trustLevel}',''),nullif(d.metadata #>> '{document,trust_level}',''),'external')=any(p_trust)) then
      raise exception 'publication reader binding is no longer current' using errcode='P0001';end if;
    for v_entry in select value from jsonb_array_elements(v_doc->'resources') loop
      select r.* into v_resource from public.publication_resources r join public.publication_resource_backends b
        on (b.provider,b.backend_id)=(r.provider,r.backend_id)
        join public.document_publication_provider_seals s on s.provider=r.provider and s.resource_name=r.resource_name and s.resource_id=r.physical_id
        join public.publication_resource_root_members m on m.resource_id=r.id
        join public.publication_resource_roots root on root.id=m.root_id
        where (s.tenant_id,s.corpus_id,s.document_id,s.generation::text,s.manifest_digest)=(p_tenant,p_corpus,v_doc->>'documentId',v_doc->>'generation',v_doc->>'manifestDigest')
        and r.provider=v_entry->>'provider' and r.resource_name=v_entry->>'resourceName' and r.physical_id=v_entry->>'resourceId'
        and (root.tenant_id,root.corpus_id,root.root_kind,root.root_key,root.generation::text)=(p_tenant,p_corpus,'document',v_doc->>'documentId',v_doc->>'generation')
        and root.state='active' and root.sealed;
      if not found then raise exception 'publication reader resource registry is incomplete' using errcode='55000';end if;
      if not v_resource.id=any(v_ids) then v_ids:=array_append(v_ids,v_resource.id);end if;
    end loop;
    if (select count(distinct x->>'provider') from jsonb_array_elements(v_doc->'resources') x)<>2 then raise exception 'publication reader provider pair is incomplete' using errcode='22023';end if;
  end loop;
  for v_resource in select r.* from public.publication_resources r where r.id=any(v_ids) order by r.provider,r.backend_id,r.physical_id for update loop
    if v_resource.state<>'live' then raise exception 'publication reader resource is GC fenced' using errcode='P0001';end if;
  end loop;
  -- Revalidate heads after any resource-lock wait; an old view must not acquire
  -- a fresh pin merely because it was current before a concurrent withdrawal.
  for v_doc in select value from jsonb_array_elements(p_documents) loop
    if not exists(select 1 from public.document_publication_heads h join public.document_assets d
      on (d.tenant_id,d.corpus_id,d.external_document_id)=(h.tenant_id,h.corpus_id,h.document_id)
      where (h.tenant_id,h.corpus_id,h.document_id)=(p_tenant,p_corpus,v_doc->>'documentId')
      and not h.revoked and h.active_generation::text=v_doc->>'generation' and h.revision::text=v_doc->>'revision'
      and d.metadata->>'retrieval_enabled' is distinct from 'false' and coalesce(d.metadata->>'lifecycle','active')='active'
      and coalesce(nullif(d.metadata #>> '{document,trustLevel}',''),nullif(d.metadata #>> '{document,trust_level}',''),'external')=any(p_trust)) then
      raise exception 'publication reader binding changed during admission' using errcode='P0001';end if;
  end loop;
  return public.rag_insert_publication_resource_pin(p_pin,'reader',p_tenant,p_corpus,v_ids,p_documents);
end $$;
revoke all on function public.rag_acquire_publication_reader_pin(uuid,text,text,jsonb,text[]) from public;

create function public.rag_acquire_publication_coordinator_pin(p_pin uuid,p_kind text,p_resources jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_entry jsonb;v_ids uuid[]:='{}';v_resource public.publication_resources%rowtype;
begin
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'backup reference admission requires read committed' using errcode='55000';end if;
  if p_pin is null or p_kind not in ('backup','publisher') or p_kind is null or jsonb_typeof(p_resources) is distinct from 'array'
    or jsonb_array_length(p_resources)>4096 then raise exception 'invalid coordinator resource vector' using errcode='22023';end if;
  for v_entry in select value from jsonb_array_elements(p_resources) loop
    select r.* into v_resource from public.publication_resources r join public.publication_resource_backends b on (b.provider,b.backend_id)=(r.provider,r.backend_id)
      where r.provider=v_entry->>'provider' and r.resource_name=v_entry->>'resourceName' and r.physical_id=v_entry->>'resourceId'
      and exists(select 1 from public.document_publication_provider_seals s where s.provider=r.provider and s.resource_name=r.resource_name and s.resource_id=r.physical_id);
    if not found then raise exception 'coordinator resource registry is incomplete' using errcode='55000';end if;
    if not v_resource.id=any(v_ids) then v_ids:=array_append(v_ids,v_resource.id);end if;
  end loop;
  for v_resource in select r.* from public.publication_resources r where r.id=any(v_ids) order by r.provider,r.backend_id,r.physical_id for update loop
    if v_resource.state<>'live' then raise exception 'coordinator resource has a GC fence' using errcode='P0001';end if;
  end loop;
  return public.rag_insert_publication_resource_pin(p_pin,p_kind,null,null,v_ids,p_resources);
end $$;
revoke all on function public.rag_acquire_publication_coordinator_pin(uuid,text,jsonb) from public;
create function public.rag_acquire_publication_backup_pin(p_pin uuid,p_resources jsonb) returns jsonb
language sql security definer set search_path=pg_catalog as $$select public.rag_acquire_publication_coordinator_pin(p_pin,'backup',p_resources)$$;
revoke all on function public.rag_acquire_publication_backup_pin(uuid,jsonb) from public;

create function public.rag_finish_publication_resource_pin(p_pin uuid,p_kind text,p_tenant text,p_corpus text,p_settled boolean) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare v_pin public.publication_resource_pins%rowtype;v_resource public.publication_resources%rowtype;
begin
  if p_pin is null or p_settled is null then raise exception 'invalid resource pin outcome' using errcode='22023';end if;
  select * into v_pin from public.publication_resource_pins p where p.pin_id=p_pin;
  if not found or (v_pin.kind,v_pin.tenant_id,v_pin.corpus_id) is distinct from (p_kind,p_tenant,p_corpus) then
    raise exception 'publication resource pin unavailable' using errcode='P0002';end if;
  for v_resource in select r.* from public.publication_resources r join public.publication_resource_pin_members m on m.resource_id=r.id
    where m.pin_id=p_pin order by r.provider,r.backend_id,r.physical_id for update of r loop null;end loop;
  select * into v_pin from public.publication_resource_pins p where p.pin_id=p_pin for update;
  if v_pin.state='unknown' and p_settled then raise exception 'unknown resource pin requires coordinator drainage evidence' using errcode='P0001';end if;
  if v_pin.state='released' and not p_settled then raise exception 'resource pin outcome conflicts' using errcode='P0001';end if;
  update public.publication_resource_pins set state=case when p_settled then 'released' else 'unknown' end,finished_at=clock_timestamp() where pin_id=p_pin returning * into v_pin;
  return public.rag_publication_resource_pin_receipt(v_pin);
end $$;
revoke all on function public.rag_finish_publication_resource_pin(uuid,text,text,text,boolean) from public;
create function public.rag_finish_publication_reader_pin(p_pin uuid,p_tenant text,p_corpus text,p_settled boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin return public.rag_finish_publication_resource_pin(p_pin,'reader',p_tenant,p_corpus,p_settled);end $$;
revoke all on function public.rag_finish_publication_reader_pin(uuid,text,text,boolean) from public;
create function public.rag_finish_publication_backup_pin(p_pin uuid,p_settled boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin return public.rag_finish_publication_resource_pin(p_pin,'backup',null,null,p_settled);end $$;
revoke all on function public.rag_finish_publication_backup_pin(uuid,boolean) from public;

-- The state of cancelled claims is part of writer provenance, not proof that
-- remote work drained. New journal/claim mutations serialize with GC fences.
create function public.rag_publication_writer_fingerprint(p_resource uuid) returns text
language plpgsql set search_path=pg_catalog set timezone='UTC' as $$
declare v public.publication_resources%rowtype;v_collections text[];v_intents jsonb;v_queue jsonb;v_es jsonb;
begin
 select * into v from public.publication_resources r where r.id=p_resource;
 if not found then raise exception 'publication writer resource unavailable' using errcode='P0002';end if;
 if v.provider='milvus' then v_collections:=array[v.resource_name];else
   select coalesce(array_agg(distinct o.physical_collection),'{}'::text[]) into v_collections from public.elasticsearch_publication_operations o
     where o.index_name=v.resource_name and o.index_uuid=v.physical_id;end if;
 select coalesce(jsonb_agg(to_jsonb(i) order by i.operation_id),'[]'::jsonb) into v_intents
   from public.publication_operation_intents i where i.physical_collection=any(v_collections);
 select coalesce(jsonb_agg(jsonb_build_object('requestId',q.request_id,'operationId',q.operation_id,'state',q.state,
   'claimedAt',q.claimed_at,'cancellationReason',q.cancellation_reason,'lifecycleRevision',a.lifecycle_revision,
   'startedGeneration',a.started_generation,'startedRevision',a.started_revision) order by q.request_id),'[]'::jsonb) into v_queue
   from public.publication_requests q left join public.publication_request_admissions a on a.request_id=q.request_id
   where q.operation_id is not null and exists(select 1 from public.publication_operation_intents i
     where i.operation_id=q.operation_id and i.physical_collection=any(v_collections));
 select coalesce(jsonb_agg(to_jsonb(o) order by o.operation_id),'[]'::jsonb) into v_es
   from public.elasticsearch_publication_operations o where o.physical_collection=any(v_collections);
 return 'sha256:'||encode(sha256(convert_to(jsonb_build_object('intents',v_intents,'claimsIncludingCancelled',v_queue,'elasticsearchOperations',v_es)::text,'UTF8')),'hex');
end $$;
revoke all on function public.rag_publication_writer_fingerprint(uuid) from public;
create function public.rag_guard_publication_writer_fence() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare v_operations uuid[];v_resource public.publication_resources%rowtype;v_old_name text;v_old_physical text;v_new_name text;v_new_physical text;
begin
 if tg_table_name='publication_grant_events' then v_operations:=array[new.operation_id];
 elsif tg_table_name='publication_requests' then v_operations:=array[old.operation_id,new.operation_id];
 else v_operations:='{}'::uuid[];v_old_name:=old.index_name;v_old_physical:=old.index_uuid;v_new_name:=new.index_name;v_new_physical:=new.index_uuid;end if;
 for v_resource in select r.* from public.publication_resources r where exists(
   select 1 from public.publication_operation_intents i where i.operation_id=any(v_operations) and
    ((r.provider='milvus' and r.resource_name=i.physical_collection) or
     (r.provider='elasticsearch' and exists(select 1 from public.elasticsearch_publication_operations o
       where o.physical_collection=i.physical_collection and (o.index_name,o.index_uuid)=(r.resource_name,r.physical_id)))))
   or (tg_table_name='elasticsearch_publication_operations' and r.provider='elasticsearch'
     and ((r.resource_name,r.physical_id)=(v_old_name,v_old_physical) or (r.resource_name,r.physical_id)=(v_new_name,v_new_physical)))
   order by r.provider,r.backend_id,r.physical_id for update loop
   if v_resource.state<>'live' then raise exception 'publication writer resource is GC fenced' using errcode='P0001';end if;
 end loop;return new;
end $$;
revoke all on function public.rag_guard_publication_writer_fence() from public;
create trigger publication_resource_grant_fence before insert on public.publication_grant_events
 for each row execute function public.rag_guard_publication_writer_fence();
create trigger publication_resource_claim_fence before update of state,operation_id,cancellation_reason on public.publication_requests
 for each row execute function public.rag_guard_publication_writer_fence();
create trigger publication_resource_es_operation_fence before update on public.elasticsearch_publication_operations
 for each row execute function public.rag_guard_publication_writer_fence();

-- Only trusted coordinators may assert stable backend identity or RPC drainage.
-- Evidence hashes identify separately retained verifier/operator records.
create function public.rag_attest_publication_reference_backend(p_provider text,p_backend uuid,p_identity text,p_evidence text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare v public.publication_resource_backends%rowtype;
begin
  if p_backend is null or p_identity is null or length(p_identity) not between 1 and 256 or p_identity ~ '[[:cntrl:]]'
    or p_evidence is null or p_evidence !~ '^sha256:[a-f0-9]{64}$' then raise exception 'invalid backend identity evidence' using errcode='22023';end if;
  select * into v from public.publication_resource_backends b where b.provider=p_provider and b.backend_id=p_backend for update;
  if not found then raise exception 'publication backend unavailable' using errcode='P0002';end if;
  if v.verified and (v.backend_identity,v.evidence_digest) is distinct from (p_identity,p_evidence) then
    raise exception 'publication backend identity cannot be rotated in place' using errcode='P0001';end if;
  update public.publication_resource_backends set verified=true,backend_identity=p_identity,evidence_digest=p_evidence where provider=p_provider;
end $$;
revoke all on function public.rag_attest_publication_reference_backend(text,uuid,text,text) from public;
create function public.rag_attest_publication_writer_drained(p_provider text,p_backend uuid,p_physical text,p_evidence text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare v public.publication_resources%rowtype;v_event bigint;
begin
  if p_evidence is null or p_evidence !~ '^sha256:[a-f0-9]{64}$' then raise exception 'invalid writer drainage evidence' using errcode='22023';end if;
  select * into v from public.publication_resources r where (r.provider,r.backend_id,r.physical_id)=(p_provider,p_backend,p_physical) for update;
  if not found then raise exception 'publication resource unavailable' using errcode='P0002';end if;
  if v.state<>'live' then raise exception 'publication resource has a GC fence' using errcode='P0001';end if;
  select coalesce(max(g.id),0) into v_event from public.publication_grant_events g join public.publication_operation_intents i on i.operation_id=g.operation_id
    where v.provider='milvus' and i.physical_collection=v.resource_name;
  update public.publication_resources set writer_drain_evidence=p_evidence,writer_drain_event=v_event,writer_drain_fingerprint=public.rag_publication_writer_fingerprint(v.id) where id=v.id;
end $$;
revoke all on function public.rag_attest_publication_writer_drained(text,uuid,text,text) from public;
create function public.rag_retire_publication_resource_root(p_root uuid,p_evidence text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare v public.publication_resource_roots%rowtype;
begin
 select * into v from public.publication_resource_roots r where r.id=p_root;
 if not found then raise exception 'publication root unavailable' using errcode='P0002';end if;
 perform public.rag_lock_knowledge_config(v.tenant_id,v.corpus_id,false);
 select * into v from public.publication_resource_roots r where r.id=p_root for update;
 if p_evidence is null or p_evidence !~ '^sha256:[a-f0-9]{64}$' then raise exception 'invalid root retirement evidence' using errcode='22023';end if;
 if v.state='released' or (v.root_kind='document' and exists(select 1 from public.document_publication_heads h
  where (h.tenant_id,h.corpus_id,h.document_id,h.active_generation)=(v.tenant_id,v.corpus_id,v.root_key,v.generation) and not h.revoked)) then
  raise exception 'current publication root cannot be retired' using errcode='P0001';end if;
 if v.retirement_evidence is not null and v.retirement_evidence<>p_evidence then raise exception 'root retirement identity differs' using errcode='P0001';end if;
 update public.publication_resource_roots set state='retained',retirement_evidence=p_evidence where id=p_root;
end $$;
revoke all on function public.rag_retire_publication_resource_root(uuid,text) from public;

create function public.rag_set_publication_root_retention(p_root uuid,p_until timestamptz,p_evidence text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare v public.publication_resource_roots%rowtype;
begin
  select * into v from public.publication_resource_roots r where r.id=p_root;
  if not found then raise exception 'publication root unavailable' using errcode='P0002';end if;
  perform public.rag_lock_knowledge_config(v.tenant_id,v.corpus_id,false);
  select * into v from public.publication_resource_roots r where r.id=p_root for update;
  if p_until is null or not isfinite(p_until) or p_until<v.created_at or p_evidence is null or p_evidence !~ '^sha256:[a-f0-9]{64}$' then
    raise exception 'invalid explicit root retention policy' using errcode='22023';end if;
  if v.state<>'retained' then raise exception 'only retained roots accept a retention policy' using errcode='P0001';end if;
  update public.publication_resource_roots set retain_until=p_until,retention_evidence=p_evidence where id=p_root;
end $$;
revoke all on function public.rag_set_publication_root_retention(uuid,timestamptz,text) from public;
create function public.rag_release_publication_resource_root(p_root uuid,p_evidence text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare v public.publication_resource_roots%rowtype;v_resource public.publication_resources%rowtype;
begin
  select * into v from public.publication_resource_roots r where r.id=p_root;
  if not found then raise exception 'publication root unavailable' using errcode='P0002';end if;
  perform public.rag_lock_knowledge_config(v.tenant_id,v.corpus_id,false);
  select * into v from public.publication_resource_roots r where r.id=p_root for update;
  if p_evidence is null or p_evidence !~ '^sha256:[a-f0-9]{64}$' then raise exception 'invalid root release evidence' using errcode='22023';end if;
  if v.state='released' and v.release_evidence=p_evidence then return;end if;
  if v.state<>'retained' or v.retain_until is null or v.retain_until>clock_timestamp() or v.retention_evidence is null
    or (v.root_kind='document' and exists(select 1 from public.document_publication_heads h where
      (h.tenant_id,h.corpus_id,h.document_id,h.active_generation)=(v.tenant_id,v.corpus_id,v.root_key,v.generation) and not h.revoked)) then
    raise exception 'publication root is active or retained by policy' using errcode='P0001';end if;
  for v_resource in select r.* from public.publication_resources r join public.publication_resource_root_members m on m.resource_id=r.id
    where m.root_id=p_root order by r.provider,r.backend_id,r.physical_id for update of r loop null;end loop;
  update public.publication_resource_roots set state='released',release_evidence=p_evidence where id=p_root;
  update public.publication_resources set epoch=epoch+1 where id in(select m.resource_id from public.publication_resource_root_members m where m.root_id=p_root);
end $$;
revoke all on function public.rag_release_publication_resource_root(uuid,text) from public;
create function public.rag_reconcile_publication_resource_pin(p_pin uuid,p_evidence text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v public.publication_resource_pins%rowtype;v_resource public.publication_resources%rowtype;
begin
  if p_evidence is null or p_evidence !~ '^sha256:[a-f0-9]{64}$' then raise exception 'invalid pin drainage evidence' using errcode='22023';end if;
  select * into v from public.publication_resource_pins p where p.pin_id=p_pin;
  if not found then raise exception 'publication pin unavailable' using errcode='P0002';end if;
  for v_resource in select r.* from public.publication_resources r join public.publication_resource_pin_members m on m.resource_id=r.id
    where m.pin_id=p_pin order by r.provider,r.backend_id,r.physical_id for update of r loop null;end loop;
  select * into v from public.publication_resource_pins p where p.pin_id=p_pin for update;
  if v.state='released' and exists(select 1 from public.publication_resource_pin_reconciliations e where e.pin_id=p_pin and e.evidence_digest=p_evidence) then
    return public.rag_publication_resource_pin_receipt(v);end if;
  if v.state<>'unknown' then raise exception 'only unknown pins accept drainage reconciliation' using errcode='P0001';end if;
  insert into public.publication_resource_pin_reconciliations(pin_id,evidence_digest) values(p_pin,p_evidence);
  update public.publication_resource_pins set state='released',finished_at=clock_timestamp() where pin_id=p_pin returning * into v;
  return public.rag_publication_resource_pin_receipt(v);
end $$;
revoke all on function public.rag_reconcile_publication_resource_pin(uuid,text) from public;

-- Deliberately VOLATILE: after a GC lock wait every query must see references
-- committed before the lock was acquired, rather than an outer stale snapshot.
create function public.rag_inspect_publication_cleanup_references(p_request uuid,p_tenant text,p_corpus text,p_document text,p_trust text[]) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_request public.document_publication_withdrawals%rowtype;v_head public.document_publication_heads%rowtype;
  v_resource record;v_candidates jsonb:='[]'::jsonb;v_global text[]:='{}';v_block text[];v_ids uuid[]:='{}';v_expected integer;
  v_active integer;v_retained integer;v_pins integer;v_unknown integer;v_reader integer;v_backup integer;v_publisher integer;
  v_event bigint;v_unknown_writers integer:=0;v_all_active integer;v_all_retained integer;v_all_pins integer;v_existing_proof uuid;
begin
  if p_request is null or p_tenant is null or p_tenant !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    or p_corpus is null or p_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    or p_document is null or length(p_document) not between 1 and 256 or p_document ~ '[[:cntrl:]]'
    or p_trust is null or cardinality(p_trust) not between 1 and 4 or array_position(p_trust,null) is not null
    or not p_trust <@ array['trusted','reviewed','external','quarantined']::text[] or cardinality(p_trust)<>(select count(distinct x) from unnest(p_trust) x) then
    raise exception 'invalid cleanup reference scope' using errcode='22023';end if;
  select d.* into v_request from public.document_publication_withdrawals d join public.publication_cleanup_requests q on q.request_id=d.request_id
    where d.request_id=p_request and (d.tenant_id,d.corpus_id,d.document_id)=(p_tenant,p_corpus,p_document)
    and d.trust_level=any(p_trust) and d.action='delete' and not q.executable and q.state='pending_reference_proof';
  if not found then raise exception 'publication cleanup intent unavailable' using errcode='P0002';end if;
  select * into v_head from public.document_publication_heads h where (h.tenant_id,h.corpus_id,h.document_id)=(p_tenant,p_corpus,p_document);
  if not found or not v_head.revoked or v_head.active_generation is not null or v_head.revision<>v_request.withdrawal_revision then
    v_global:=array_append(v_global,'withdrawal_revision_changed');end if;
  if exists(select 1 from public.document_publication_attempts a where (a.tenant_id,a.corpus_id,a.document_id)=(p_tenant,p_corpus,p_document)
    and (a.status='published' or exists(select 1 from public.document_publication_provider_seals s where
      (s.tenant_id,s.corpus_id,s.document_id,s.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation)))
    and (select count(*) from public.document_publication_provider_seals s where
      (s.tenant_id,s.corpus_id,s.document_id,s.generation)=(a.tenant_id,a.corpus_id,a.document_id,a.generation))<>2) then
    v_global:=array_append(v_global,'publication_pair_incomplete');end if;
  select count(*)::integer into v_expected from (select distinct s.provider,s.resource_name,s.resource_id from public.document_publication_provider_seals s
    where (s.tenant_id,s.corpus_id,s.document_id)=(p_tenant,p_corpus,p_document)) identities;
  if v_expected>4096 then raise exception 'cleanup reference capacity exceeded' using errcode='54000';end if;
  if v_expected=0 then v_global:=array_append(v_global,'resource_set_empty');end if;
  for v_resource in select distinct r.*,b.verified from public.publication_resources r join public.publication_resource_backends b
    on (b.provider,b.backend_id)=(r.provider,r.backend_id)
    join public.document_publication_provider_seals s on (s.provider,s.resource_name,s.resource_id)=(r.provider,r.resource_name,r.physical_id)
    where (s.tenant_id,s.corpus_id,s.document_id)=(p_tenant,p_corpus,p_document) order by r.provider,r.backend_id,r.physical_id loop
    v_ids:=array_append(v_ids,v_resource.id);v_block:='{}';
    if not v_resource.verified then v_block:=array_append(v_block,'backend_identity_unverified');end if;
    select coalesce(max(g.id),0) into v_event from public.publication_grant_events g join public.publication_operation_intents i on i.operation_id=g.operation_id
      where v_resource.provider='milvus' and i.physical_collection=v_resource.resource_name;
    if v_resource.writer_drain_evidence is null or v_resource.writer_drain_event is null or v_resource.writer_drain_fingerprint is null then
      v_block:=array_append(v_block,'writer_drain_unproven');v_unknown_writers:=v_unknown_writers+1;
    elsif v_event>v_resource.writer_drain_event then
      v_block:=array_append(v_block,'writer_events_after_drain');v_unknown_writers:=v_unknown_writers+1;
    elsif v_resource.writer_drain_fingerprint is distinct from public.rag_publication_writer_fingerprint(v_resource.id) then
      v_block:=array_append(v_block,'writer_provenance_changed');v_unknown_writers:=v_unknown_writers+1;end if;
    select count(*) filter(where root.state='active')::integer,count(*) filter(where root.state='retained')::integer
      into v_active,v_retained from public.publication_resource_roots root join public.publication_resource_root_members m on m.root_id=root.id where m.resource_id=v_resource.id;
    if v_active>0 then v_block:=array_append(v_block,'active_root_reference');end if;
    if v_retained>0 then v_block:=array_append(v_block,'retained_root_reference');end if;
    select count(*)::integer,count(*) filter(where pin.state='unknown')::integer,
      count(*) filter(where pin.kind='reader')::integer,count(*) filter(where pin.kind='backup')::integer,count(*) filter(where pin.kind='publisher')::integer
      into v_pins,v_unknown,v_reader,v_backup,v_publisher from public.publication_resource_pins pin
      join public.publication_resource_pin_members m on m.pin_id=pin.pin_id where m.resource_id=v_resource.id and pin.state<>'released';
    if v_reader>0 then v_block:=array_append(v_block,'reader_pin');end if;
    if v_backup>0 then v_block:=array_append(v_block,'backup_pin');end if;
    if v_publisher>0 then v_block:=array_append(v_block,'publisher_pin');end if;
    if v_unknown>0 then v_block:=array_append(v_block,'unknown_pin');end if;
    if v_resource.state='gc_fenced' then v_block:=array_append(v_block,'gc_fenced');end if;
    v_candidates:=v_candidates||jsonb_build_array(jsonb_build_object('provider',v_resource.provider,'backendId',v_resource.backend_id::text,
      'resourceName',v_resource.resource_name,'resourceId',v_resource.physical_id,'state',v_resource.state,'epoch',v_resource.epoch::text,
      'rootCount',v_active+v_retained,'activeRootCount',v_active,'retainedRootCount',v_retained,'pinCount',v_pins,
      'unknownWriterCount',case when v_resource.writer_drain_evidence is null or v_resource.writer_drain_event is null or v_resource.writer_drain_fingerprint is null or v_event>v_resource.writer_drain_event or v_resource.writer_drain_fingerprint is distinct from public.rag_publication_writer_fingerprint(v_resource.id) then 1 else 0 end,'blockers',to_jsonb(v_block)));
  end loop;
  if cardinality(v_ids)<>v_expected then v_global:=array_append(v_global,'resource_registry_incomplete');end if;
  select count(distinct root.id) filter(where root.state='active')::integer,count(distinct root.id) filter(where root.state='retained')::integer
    into v_all_active,v_all_retained from public.publication_resource_roots root join public.publication_resource_root_members m on m.root_id=root.id where m.resource_id=any(v_ids);
  select count(distinct pin.pin_id)::integer into v_all_pins from public.publication_resource_pins pin join public.publication_resource_pin_members m on m.pin_id=pin.pin_id
    where m.resource_id=any(v_ids) and pin.state<>'released';
  select proof_id into v_existing_proof from public.publication_resource_gc_proofs where request_id=p_request;
  return jsonb_build_object('requestId',p_request::text,'tenantId',p_tenant,'corpusId',p_corpus,'documentId',p_document,
    'withdrawalRevision',v_request.withdrawal_revision::text,'coverage','milvus-elasticsearch-only','expectedResourceCount',v_expected,
    'candidates',v_candidates,'blockers',to_jsonb(v_global),'activeRoots',v_all_active,'retainedRoots',v_all_retained,'pins',v_all_pins,'unknownWriters',v_unknown_writers,
    'eligible',cardinality(v_global)=0 and not exists(select 1 from jsonb_array_elements(v_candidates) x where jsonb_array_length(x->'blockers')>0),
    'originalsRetained',true,'physicalDeletionAuthorized',false)
    ||case when v_existing_proof is not null then jsonb_build_object('proofId',v_existing_proof::text,'fenced',true) else '{}'::jsonb end;
end $$;
revoke all on function public.rag_inspect_publication_cleanup_references(uuid,text,text,text,text[]) from public;

create function public.rag_reserve_publication_resource_gc(p_request uuid,p_tenant text,p_corpus text,p_document text,p_trust text[],p_proof uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_body jsonb;v_resource public.publication_resources%rowtype;v_head public.document_publication_heads%rowtype;v_existing public.publication_resource_gc_proofs%rowtype;v_candidates jsonb;
begin
  if p_proof is null then raise exception 'GC proof identity required' using errcode='22023';end if;
  -- Match publication lifecycle lock order, then serialize resource graph edits.
  perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
  select * into v_head from public.document_publication_heads h where (h.tenant_id,h.corpus_id,h.document_id)=(p_tenant,p_corpus,p_document) for update;
  v_body:=public.rag_inspect_publication_cleanup_references(p_request,p_tenant,p_corpus,p_document,p_trust);
  select * into v_existing from public.publication_resource_gc_proofs p where p.request_id=p_request;
  if found then
    if v_head.revoked and v_head.active_generation is null and v_head.revision=v_existing.withdrawal_revision then return v_existing.body;end if;
    raise exception 'GC proof lifecycle revision is stale' using errcode='P0001';end if;
  for v_resource in select r.* from public.publication_resources r where exists(select 1 from public.document_publication_provider_seals s
    where (s.provider,s.resource_name,s.resource_id)=(r.provider,r.resource_name,r.physical_id)
    and (s.tenant_id,s.corpus_id,s.document_id)=(p_tenant,p_corpus,p_document))
    order by r.provider,r.backend_id,r.physical_id for update of r loop null;end loop;
  v_body:=public.rag_inspect_publication_cleanup_references(p_request,p_tenant,p_corpus,p_document,p_trust);
  if (v_body->>'eligible')::boolean is distinct from true then raise exception 'managed index references still block GC reservation' using errcode='P0001';end if;
  update public.publication_resources r set state='gc_fenced',epoch=epoch+1 where exists(select 1 from jsonb_array_elements(v_body->'candidates') x
    where (x->>'provider',x->>'backendId',x->>'resourceId')=(r.provider,r.backend_id::text,r.physical_id));
  select jsonb_agg(x||jsonb_build_object('state','gc_fenced','epoch',r.epoch::text) order by r.provider,r.backend_id,r.physical_id) into v_candidates
    from jsonb_array_elements(v_body->'candidates') x join public.publication_resources r
    on (x->>'provider',x->>'backendId',x->>'resourceId')=(r.provider,r.backend_id::text,r.physical_id);
  v_body:=v_body||jsonb_build_object('proofId',p_proof::text,'fenced',true,'candidates',v_candidates);
  insert into public.publication_resource_gc_proofs(proof_id,request_id,withdrawal_revision,body) values(p_proof,p_request,v_head.revision,v_body);
  return v_body;
end $$;
revoke all on function public.rag_reserve_publication_resource_gc(uuid,text,text,text,text[],uuid) from public;
