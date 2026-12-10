-- Management pagination must not materialize a corpus retrieval view or chunks.
-- UUID position is stable across metadata updates; each page is a live listing,
-- not a transactionally consistent export of an entire knowledge base.
create index document_assets_publication_catalog_keyset_idx
 on public.document_assets(tenant_id,corpus_id,id)
 where external_document_id is not null and metadata ? 'source_kind'
  and coalesce(metadata->>'lifecycle','active')<>'deleted';

create function public.rag_keep_publication_catalog_identity()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 if (new.id,new.tenant_id,new.corpus_id) is distinct from (old.id,old.tenant_id,old.corpus_id) then
  raise exception 'canonical document identity cannot change during live pagination' using errcode='23514';
 end if;
 return new;
end $$;
revoke all on function public.rag_keep_publication_catalog_identity() from public;
create trigger publication_catalog_identity_immutable before update of id,tenant_id,corpus_id on public.document_assets
 for each row execute function public.rag_keep_publication_catalog_identity();

create function public.rag_read_publication_catalog_page(
 p_tenant text,p_corpus text,p_trust text[],p_limit integer,p_after uuid,p_include_inactive boolean
) returns table(
 id text,document_id text,name text,content_type text,source_kind text,byte_size text,chunk_count text,
 document_version text,trust_level text,created_at timestamptz,updated_at timestamptz,
 milvus_status text,elasticsearch_status text,enabled boolean,lifecycle text,head_revision text
) language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 if p_tenant is null or p_tenant !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
  or p_corpus is null or p_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
  or p_trust is null or array_ndims(p_trust) is distinct from 1 or cardinality(p_trust) not between 1 and 4
  or array_position(p_trust,null) is not null or not p_trust <@ array['trusted','reviewed','external','quarantined']::text[]
  or cardinality(p_trust)<>(select count(distinct value) from unnest(p_trust) value)
  or p_limit is null or p_limit not between 1 and 200 or p_include_inactive is null then
  raise exception 'invalid publication catalog arguments' using errcode='22023';
 end if;
 return query
 select d.id::text,d.external_document_id,d.original_name,d.content_type,d.metadata->>'source_kind',d.byte_size::text,
  case when jsonb_typeof(d.metadata->'chunks')='number' and d.metadata->>'chunks' ~ '^(0|[1-9][0-9]{0,15})$'
   then case when (d.metadata->>'chunks')::numeric<=9007199254740991 then d.metadata->>'chunks' end else null end,
  coalesce(nullif(a.content_version,''),nullif(d.metadata#>>'{document,documentVersion}',''),nullif(d.metadata#>>'{document,document_version}',''),d.source_hash),
  coalesce(nullif(d.metadata#>>'{document,trustLevel}',''),nullif(d.metadata#>>'{document,trust_level}',''),'external'),
  d.created_at,d.updated_at,
  case when h.revoked or d.metadata->>'retrieval_enabled'='false' or coalesce(d.metadata->>'lifecycle','active')<>'active' then 'disabled'
   when pair.currently_published then 'ready' when a.status='failed' then 'failed' when h.document_id is not null then 'pending' else 'unknown' end,
  case when h.revoked or d.metadata->>'retrieval_enabled'='false' or coalesce(d.metadata->>'lifecycle','active')<>'active' then 'disabled'
   when pair.currently_published then 'ready' when a.status='failed' then 'failed' when h.document_id is not null then 'pending' else 'unknown' end,
  pair.currently_published,coalesce(d.metadata->>'lifecycle','active'),h.revision::text
 from public.document_assets d
 -- Each relation has a unique full identity. The per-relation LIMIT is a
 -- planning barrier: fresh corpus statistics must not lift document predicates
 -- into late join filters and form scope-wide nested-loop products.
 left join lateral(select x.document_id,x.active_generation,x.revoked,x.revision from public.document_publication_heads x
  where (x.tenant_id,x.corpus_id,x.document_id)=(d.tenant_id,d.corpus_id,d.external_document_id) limit 1) h on true
 left join lateral(select x.content_version,x.manifest_digest,x.physical_collection,x.status from public.document_publication_attempts x
  where (x.tenant_id,x.corpus_id,x.document_id,x.generation)=(d.tenant_id,d.corpus_id,d.external_document_id,h.active_generation) limit 1) a on true
 left join lateral(select x.manifest_digest,x.resource_name,x.resource_id from public.document_publication_provider_seals x
  where (x.tenant_id,x.corpus_id,x.document_id,x.generation,x.provider)=(d.tenant_id,d.corpus_id,d.external_document_id,h.active_generation,'milvus') limit 1) m on true
 left join lateral(select x.manifest_digest,x.resource_name,x.resource_id from public.document_publication_provider_seals x
  where (x.tenant_id,x.corpus_id,x.document_id,x.generation,x.provider)=(d.tenant_id,d.corpus_id,d.external_document_id,h.active_generation,'elasticsearch') limit 1) e on true
 left join lateral(select x.index_name,x.index_uuid,x.state from public.elasticsearch_publication_operations x
  where (x.tenant_id,x.corpus_id,x.document_id,x.generation)=(d.tenant_id,d.corpus_id,d.external_document_id,h.active_generation) limit 1) op on true
 cross join lateral(select coalesce(not h.revoked and h.active_generation is not null and a.status='published'
   and d.metadata->>'persistence_status'='ready' and d.metadata->>'retrieval_enabled' is distinct from 'false'
   and coalesce(d.metadata->>'lifecycle','active')='active' and d.source_hash=a.content_version
   and m.manifest_digest=a.manifest_digest and m.resource_name=a.physical_collection
   and e.manifest_digest=a.manifest_digest and e.resource_name=op.index_name and e.resource_id=op.index_uuid and op.state='bound',false) as currently_published) pair
 where d.tenant_id=p_tenant and d.corpus_id=p_corpus and d.external_document_id is not null and d.metadata ? 'source_kind'
  and coalesce(d.metadata->>'lifecycle','active')<>'deleted'
  and coalesce(nullif(d.metadata#>>'{document,trustLevel}',''),nullif(d.metadata#>>'{document,trust_level}',''),'external')=any(p_trust)
  and (d.tenant_id,d.corpus_id,d.id)>=(p_tenant,p_corpus,coalesce(p_after,'00000000-0000-0000-0000-000000000000'::uuid))
  and (p_after is null or d.id<>p_after)
  and (p_include_inactive or pair.currently_published)
 order by d.id limit p_limit+1;
end $$;
revoke all on function public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean) from public;
