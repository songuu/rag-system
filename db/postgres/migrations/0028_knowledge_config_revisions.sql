-- Knowledge configuration is immutable history with scoped CAS head pointers.
create table public.knowledge_base_config_heads (
  tenant_id text not null,
  corpus_id text not null,
  version bigint not null default 0 check (version >= 0),
  draft_revision bigint,
  active_revision bigint,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id,corpus_id),
  foreign key (tenant_id,corpus_id) references public.corpora(tenant_id,id) on delete cascade,
  check (draft_revision is null or (draft_revision > 0 and draft_revision <= version)),
  check (active_revision is null or (active_revision > 0 and active_revision <= version))
);
create table public.knowledge_base_config_revisions (
  tenant_id text not null,
  corpus_id text not null,
  revision bigint not null check (revision > 0),
  config_json jsonb not null check (jsonb_typeof(config_json)='object' and octet_length(config_json::text)<=65536),
  config_digest text not null check (config_digest ~ '^sha256:[a-f0-9]{64}$'),
  index_fingerprint text not null check (index_fingerprint ~ '^sha256:[a-f0-9]{64}$'),
  actor_id text not null check (length(actor_id) between 1 and 256 and actor_id=btrim(actor_id)),
  source text not null check (source in ('manual','legacy-import')),
  created_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id,corpus_id,revision),
  foreign key (tenant_id,corpus_id) references public.knowledge_base_config_heads(tenant_id,corpus_id) on delete cascade
);
alter table public.knowledge_base_config_heads
  add constraint knowledge_config_draft_fk foreign key (tenant_id,corpus_id,draft_revision)
    references public.knowledge_base_config_revisions(tenant_id,corpus_id,revision) deferrable initially immediate,
  add constraint knowledge_config_active_fk foreign key (tenant_id,corpus_id,active_revision)
    references public.knowledge_base_config_revisions(tenant_id,corpus_id,revision) deferrable initially immediate;

create table public.knowledge_base_config_audit_events (
  id uuid primary key,
  tenant_id text not null,
  corpus_id text not null,
  action text not null check (action in ('draft-saved','activated')),
  actor_id text not null check (length(actor_id) between 1 and 256 and actor_id=btrim(actor_id)),
  revision bigint not null,
  created_at timestamptz not null default clock_timestamp(),
  actor_database_role text not null default session_user,
  foreign key (tenant_id,corpus_id,revision) references public.knowledge_base_config_revisions(tenant_id,corpus_id,revision) on delete cascade
);
create index knowledge_config_audit_scope_idx on public.knowledge_base_config_audit_events(tenant_id,corpus_id,created_at,id);
create index knowledge_config_audit_revision_idx on public.knowledge_base_config_audit_events(tenant_id,corpus_id,revision);
create index publication_requests_config_scope_idx on public.publication_requests(tenant_id,corpus_id);
revoke all on public.knowledge_base_config_heads, public.knowledge_base_config_revisions, public.knowledge_base_config_audit_events from public;

create function public.rag_knowledge_config_has_publications(p_tenant text,p_corpus text)
-- A direct UPDATE may wait for a fenced enqueue's head lock. VOLATILE observes
-- that enqueue's commit rather than the UPDATE's older statement snapshot.
returns boolean language sql volatile security definer set search_path=pg_catalog as $$
  select exists(select 1 from public.document_publication_heads where tenant_id=p_tenant and corpus_id=p_corpus)
    or exists(select 1 from public.publication_requests where tenant_id=p_tenant and corpus_id=p_corpus)
$$;
revoke all on function public.rag_knowledge_config_has_publications(text,text) from public;

-- One database definition prevents JS/SQL JSON whitespace from creating two
-- different advisory keys. A stale repeatable-read snapshot cannot guard enqueue.
create function public.rag_lock_knowledge_config(p_tenant text,p_corpus text,p_try boolean)
returns boolean language plpgsql set search_path=pg_catalog as $$
declare lock_key bigint;
begin
  if p_tenant is null or p_corpus is null or p_try is null then
    raise exception 'invalid knowledge configuration scope' using errcode='22023';
  end if;
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'knowledge configuration requires read committed isolation' using errcode='55000';
  end if;
  lock_key:=hashtextextended(jsonb_build_array('knowledge-config/v1',p_tenant,p_corpus)::text,0);
  if p_try then return pg_try_advisory_xact_lock(lock_key); end if;
  perform pg_advisory_xact_lock(lock_key);
  return true;
end $$;
revoke all on function public.rag_lock_knowledge_config(text,text,boolean) from public;

create function public.rag_guard_knowledge_config_revision() returns trigger language plpgsql set search_path=pg_catalog as $$
begin
  raise exception 'knowledge configuration revisions are immutable' using errcode='55000';
end $$;
revoke all on function public.rag_guard_knowledge_config_revision() from public;
create trigger knowledge_config_revision_immutable before update on public.knowledge_base_config_revisions
  for each row execute function public.rag_guard_knowledge_config_revision();

create function public.rag_guard_knowledge_config_head() returns trigger language plpgsql set search_path=pg_catalog as $$
declare old_fingerprint text; new_fingerprint text;
begin
  -- UPDATE already may hold a row lock. Never block on the opposite lock
  -- order of the application fence (advisory, then row): reject and retry.
  if not public.rag_lock_knowledge_config(new.tenant_id,new.corpus_id,true) then
    raise exception 'knowledge configuration scope is busy' using errcode='P0001';
  end if;
  if tg_op='INSERT' then
    if new.version<>0 or new.draft_revision is not null or new.active_revision is not null then
      raise exception 'knowledge configuration heads must start empty' using errcode='55000';
    end if;
    return new;
  end if;
  if new.tenant_id<>old.tenant_id or new.corpus_id<>old.corpus_id or new.version<>old.version+1 then
    raise exception 'invalid knowledge configuration head transition' using errcode='55000';
  end if;
  if new.draft_revision is distinct from old.draft_revision and new.draft_revision is distinct from new.version then
    raise exception 'invalid knowledge configuration draft revision' using errcode='55000';
  end if;
  if old.active_revision is not null and new.active_revision is null then
    raise exception 'active knowledge configuration cannot be cleared' using errcode='55000';
  end if;
  if new.active_revision is distinct from old.active_revision then
    if new.active_revision is distinct from new.draft_revision then
      raise exception 'only the current draft may be activated' using errcode='55000';
    end if;
    if old.active_revision is null then
      if public.rag_knowledge_config_has_publications(new.tenant_id,new.corpus_id) then
        raise exception 'legacy knowledge preparation identity is unverified' using errcode='55000';
      end if;
    else
      select index_fingerprint into old_fingerprint from public.knowledge_base_config_revisions
        where tenant_id=old.tenant_id and corpus_id=old.corpus_id and revision=old.active_revision;
      select index_fingerprint into new_fingerprint from public.knowledge_base_config_revisions
        where tenant_id=new.tenant_id and corpus_id=new.corpus_id and revision=new.active_revision;
      if old_fingerprint is distinct from new_fingerprint then
        raise exception 'knowledge configuration rebuild is required' using errcode='55000';
      end if;
    end if;
  end if;
  return new;
end $$;
revoke all on function public.rag_guard_knowledge_config_head() from public;
create trigger knowledge_config_head_transition before insert or update on public.knowledge_base_config_heads
  for each row execute function public.rag_guard_knowledge_config_head();
