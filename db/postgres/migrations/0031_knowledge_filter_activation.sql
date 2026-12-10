-- Retain immutable v1 fingerprints. Query-only filters can change without a
-- physical rebuild; the database still compares all actual index inputs.
create or replace function public.rag_guard_knowledge_config_head() returns trigger language plpgsql set search_path=pg_catalog as $$
declare old_config jsonb; new_config jsonb;
begin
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
      select config_json into old_config from public.knowledge_base_config_revisions
        where tenant_id=old.tenant_id and corpus_id=old.corpus_id and revision=old.active_revision;
      select config_json into new_config from public.knowledge_base_config_revisions
        where tenant_id=new.tenant_id and corpus_id=new.corpus_id and revision=new.active_revision;
      if old_config is null or new_config is null or
        jsonb_build_array(old_config->'ingestion',old_config->'embedding',(old_config->'metadata')-'filter',
          old_config#>'{retrieval,policy,lexicalProfile}') is distinct from
        jsonb_build_array(new_config->'ingestion',new_config->'embedding',(new_config->'metadata')-'filter',
          new_config#>'{retrieval,policy,lexicalProfile}') then
        raise exception 'knowledge configuration rebuild is required' using errcode='55000';
      end if;
    end if;
  end if;
  return new;
end $$;
revoke all on function public.rag_guard_knowledge_config_head() from public;
