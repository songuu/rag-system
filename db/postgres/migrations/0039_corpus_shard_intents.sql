-- Allocation is durable, but this protocol cannot dispatch or attest resources.
create table public.corpus_shard_attempts (
 tenant_id text not null,corpus_id text not null,request_id uuid not null,build_fence bigint not null check(build_fence>0),
 attempt_id uuid not null unique,
 config_head_version bigint not null,config_revision bigint not null,
 config_digest text not null,index_fingerprint text not null,
 member_digest text not null,source_fingerprint text not null,layout_digest text not null,snapshot_digest text not null,
 document_count integer not null check(document_count between 1 and 1000),
 chunk_count integer not null check(chunk_count between 1 and 100000),
 plan_digest text not null,
 state text not null default 'not_dispatched' check(state='not_dispatched'),
 layout_mode text not null default 'document' check(layout_mode='document'),
 active_root_id uuid check(active_root_id is null),
 provider_dispatch_allowed boolean not null default false check(not provider_dispatch_allowed),
 physical_deletion_authorized boolean not null default false check(not physical_deletion_authorized),
 hash_profile text not null default 'sha256-docid/v1' check(hash_profile='sha256-docid/v1'),
 shard_count integer not null default 8 check(shard_count=8),plan_sealed boolean not null default false,
 created_at timestamptz not null default clock_timestamp(),
 primary key(tenant_id,corpus_id,request_id,build_fence),
 -- A request's current fence changes during reclaim; history references its immutable identity.
 foreign key(tenant_id,corpus_id,request_id) references public.corpus_build_requests(tenant_id,corpus_id,request_id),
 check(config_head_version>=config_revision and config_revision>0 and chunk_count>=document_count),
 check(config_digest ~ '^sha256:[0-9a-f]{64}$' and index_fingerprint ~ '^sha256:[0-9a-f]{64}$'
  and member_digest ~ '^sha256:[0-9a-f]{64}$' and source_fingerprint ~ '^sha256:[0-9a-f]{64}$'
  and layout_digest ~ '^sha256:[0-9a-f]{64}$' and snapshot_digest ~ '^sha256:[0-9a-f]{64}$'
  and plan_digest ~ '^sha256:[0-9a-f]{64}$')
);
create table public.corpus_shard_intents (
 tenant_id text not null,corpus_id text not null,request_id uuid not null,build_fence bigint not null,
 shard_id integer not null check(shard_id between 0 and 7),
 document_count integer not null check(document_count between 0 and 1000),
 chunk_count integer not null check(chunk_count between 0 and 13500),
 input_digest text not null check(input_digest ~ '^sha256:[0-9a-f]{64}$'),
 physical_generation uuid unique,
 milvus_operation_id uuid unique,milvus_reserved_name text,
 elasticsearch_operation_id uuid unique,elasticsearch_reserved_name text,
 milvus_backend_id uuid check(milvus_backend_id is null),milvus_resource_id text check(milvus_resource_id is null),
 elasticsearch_backend_id uuid check(elasticsearch_backend_id is null),elasticsearch_resource_id text check(elasticsearch_resource_id is null),
 primary key(tenant_id,corpus_id,request_id,build_fence,shard_id),
 foreign key(tenant_id,corpus_id,request_id,build_fence) references public.corpus_shard_attempts(tenant_id,corpus_id,request_id,build_fence),
 check((document_count=0 and chunk_count=0 and physical_generation is null
   and milvus_operation_id is null and milvus_reserved_name is null and elasticsearch_operation_id is null and elasticsearch_reserved_name is null)
  or(document_count>0 and chunk_count>=document_count and physical_generation is not null
   and milvus_operation_id is not null and milvus_reserved_name is not null
   and elasticsearch_operation_id is not null and elasticsearch_reserved_name is not null
   and milvus_operation_id<>elasticsearch_operation_id
   and milvus_reserved_name='rag_corpus_'||replace(physical_generation::text,'-','')
   and elasticsearch_reserved_name='rag_corpus_'||replace(physical_generation::text,'-','')))
);
revoke all on public.corpus_shard_attempts,public.corpus_shard_intents from public;

create function public.rag_corpus_shard_input_digest(p_request uuid,p_tenant text,p_corpus text,p_shard integer) returns text
language plpgsql stable set search_path=pg_catalog as $$
declare fingerprint text;member jsonb;member_count integer;frames text[];
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_shard is null or p_shard not between 0 and 7 then raise exception 'invalid corpus shard' using errcode='22023';end if;
 select index_fingerprint into fingerprint from public.corpus_build_requests
  where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) and members_sealed;
 if not found then raise exception 'corpus snapshot unavailable' using errcode='P0002';end if;
 select count(*)::integer into member_count from public.corpus_build_members
  where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) and(member_json->>'shardId')::integer=p_shard;
 frames:=array['corpus-shard/source/v1',p_tenant,p_corpus,fingerprint,p_shard::text,member_count::text];
 for member in select member_json from public.corpus_build_members
  where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) and(member_json->>'shardId')::integer=p_shard
  order by document_id collate "C" loop
  -- Operational head/xmin revisions do not change the physical input identity.
  frames:=frames||array[member->>'documentId',member->>'documentGeneration',member->>'assetId',member->>'contentVersion',
   member->>'manifestDigest',member->>'canonicalMetadataDigest',member->>'chunkCount'];
 end loop;
 return public.rag_corpus_build_hash(frames);
end $$;
revoke all on function public.rag_corpus_shard_input_digest(uuid,text,text,integer) from public;

create function public.rag_corpus_shard_intent_receipt(p public.corpus_shard_attempts) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('profile','corpus-shard-intents/v1','requestId',p.request_id::text,
  'tenantId',p.tenant_id,'corpusId',p.corpus_id,'buildFence',p.build_fence::text,'attemptId',p.attempt_id::text,
  'state',p.state,'layoutMode',p.layout_mode,'activeRootId',p.active_root_id,
  'providerDispatchAllowed',p.provider_dispatch_allowed,'physicalDeletionAuthorized',p.physical_deletion_authorized,
  'configHeadVersion',p.config_head_version::text,'configRevision',p.config_revision::text,'configDigest',p.config_digest,
  'indexFingerprint',p.index_fingerprint,'memberDigest',p.member_digest,'sourceFingerprint',p.source_fingerprint,
  'layoutDigest',p.layout_digest,'snapshotDigest',p.snapshot_digest,'hashProfile',p.hash_profile,'shardCount',p.shard_count,
  'documentCount',p.document_count,'chunkCount',p.chunk_count,'planDigest',p.plan_digest,
  'shards',coalesce((select jsonb_agg(jsonb_build_object('shardId',s.shard_id,'documentCount',s.document_count,
   'chunkCount',s.chunk_count,'inputDigest',s.input_digest,'physicalGeneration',s.physical_generation::text,
   'milvus',case when s.physical_generation is null then null else jsonb_build_object('operationId',s.milvus_operation_id::text,
    'reservedName',s.milvus_reserved_name,'backendId',s.milvus_backend_id,'resourceId',s.milvus_resource_id) end,
   'elasticsearch',case when s.physical_generation is null then null else jsonb_build_object('operationId',s.elasticsearch_operation_id::text,
    'reservedName',s.elasticsearch_reserved_name,'backendId',s.elasticsearch_backend_id,'resourceId',s.elasticsearch_resource_id) end)
   order by s.shard_id) from public.corpus_shard_intents s
   where(s.tenant_id,s.corpus_id,s.request_id,s.build_fence)=(p.tenant_id,p.corpus_id,p.request_id,p.build_fence)),'[]'::jsonb))
$$;
revoke all on function public.rag_corpus_shard_intent_receipt(public.corpus_shard_attempts) from public;

create function public.rag_keep_corpus_shard_attempt() returns trigger
language plpgsql set search_path=pg_catalog as $$
declare snapshot public.corpus_build_requests%rowtype;shard record;total_documents integer;total_chunks integer;total_shards integer;frames text[];
begin
 if tg_op='DELETE' then raise exception 'corpus shard attempts cannot be deleted' using errcode='23514';end if;
 if old.plan_sealed or not new.plan_sealed or(to_jsonb(new)-'plan_sealed') is distinct from(to_jsonb(old)-'plan_sealed') then
  raise exception 'corpus shard attempt identity is immutable' using errcode='23514';end if;
 select * into snapshot from public.corpus_build_requests
  where(tenant_id,corpus_id,request_id)=(new.tenant_id,new.corpus_id,new.request_id) and members_sealed;
 if not found or(new.config_head_version,new.config_revision,new.config_digest,new.index_fingerprint,new.member_digest,
   new.source_fingerprint,new.layout_digest,new.snapshot_digest,new.document_count,new.chunk_count)
  is distinct from(snapshot.config_head_version,snapshot.config_revision,snapshot.config_digest,snapshot.index_fingerprint,snapshot.member_digest,
   snapshot.source_fingerprint,snapshot.layout_digest,snapshot.snapshot_digest,snapshot.document_count,snapshot.chunk_count) then
  raise exception 'corpus shard attempt snapshot differs' using errcode='23514';end if;
 select count(*)::integer,coalesce(sum(document_count),0)::integer,coalesce(sum(chunk_count),0)::integer
  into total_shards,total_documents,total_chunks from public.corpus_shard_intents
  where(tenant_id,corpus_id,request_id,build_fence)=(new.tenant_id,new.corpus_id,new.request_id,new.build_fence);
 if total_shards<>8 or(total_documents,total_chunks) is distinct from(new.document_count,new.chunk_count) then
  raise exception 'corpus shard plan is incomplete' using errcode='23514';end if;
 frames:=array['corpus-shard-intents/v1',new.request_id::text,new.tenant_id,new.corpus_id,new.build_fence::text,new.attempt_id::text,
  new.config_head_version::text,new.config_revision::text,new.config_digest,new.index_fingerprint,new.member_digest,new.source_fingerprint,
  new.layout_digest,new.snapshot_digest,'sha256-docid/v1','8',new.document_count::text,new.chunk_count::text];
 for shard in select * from public.corpus_shard_intents
  where(tenant_id,corpus_id,request_id,build_fence)=(new.tenant_id,new.corpus_id,new.request_id,new.build_fence) order by shard_id loop
  if(shard.document_count::text,shard.chunk_count::text) is distinct from
    (snapshot.shards_json->shard.shard_id->>'documentCount',snapshot.shards_json->shard.shard_id->>'chunkCount')
   or shard.input_digest is distinct from public.rag_corpus_shard_input_digest(new.request_id,new.tenant_id,new.corpus_id,shard.shard_id) then
   raise exception 'corpus shard input differs from snapshot' using errcode='23514';end if;
  frames:=frames||array[shard.shard_id::text,shard.document_count::text,shard.chunk_count::text,shard.input_digest,
   coalesce(shard.physical_generation::text,''),coalesce(shard.milvus_operation_id::text,''),coalesce(shard.milvus_reserved_name,''),
   coalesce(shard.elasticsearch_operation_id::text,''),coalesce(shard.elasticsearch_reserved_name,'')];
 end loop;
 -- Recompute from persistent rows, rather than trusting an unsigned header allocation.
 if new.plan_digest is distinct from public.rag_corpus_build_hash(frames) then
  raise exception 'corpus shard allocation digest differs' using errcode='23514';end if;
 return new;
end $$;
revoke all on function public.rag_keep_corpus_shard_attempt() from public;
create trigger corpus_shard_attempt_immutable before update or delete on public.corpus_shard_attempts
 for each row execute function public.rag_keep_corpus_shard_attempt();

create function public.rag_keep_corpus_shard_intent() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op<>'INSERT' or not exists(select 1 from public.corpus_shard_attempts a
  where(a.tenant_id,a.corpus_id,a.request_id,a.build_fence)=(new.tenant_id,new.corpus_id,new.request_id,new.build_fence) and not a.plan_sealed) then
  raise exception 'corpus shard intents are immutable' using errcode='23514';end if;
 return new;
end $$;
revoke all on function public.rag_keep_corpus_shard_intent() from public;
create trigger corpus_shard_intent_immutable before insert or update or delete on public.corpus_shard_intents
 for each row execute function public.rag_keep_corpus_shard_intent();

create function public.rag_prepare_corpus_shard_intents(p_request uuid,p_tenant text,p_corpus text,p_token uuid,p_fence bigint) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 snapshot public.corpus_build_requests%rowtype;attempt public.corpus_shard_attempts%rowtype;
 attempt_id uuid;physical_generation uuid;milvus_operation uuid;elasticsearch_operation uuid;reserved_name text;
 shard_id integer;documents integer;chunks integer;input_digest text;shards jsonb:='[]'::jsonb;shard jsonb;
 frames text[];plan_digest text;result jsonb;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_token is null or p_fence is null or p_fence<1 then raise exception 'invalid shard intent lease' using errcode='22023';end if;
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 select * into snapshot from public.corpus_build_requests
  where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) for update;
 if not found then raise exception 'corpus build unavailable' using errcode='P0002';end if;
 if not snapshot.members_sealed or snapshot.state<>'building' or snapshot.fence<>p_fence or snapshot.lease_token is distinct from p_token
  or snapshot.lease_expires_at<=clock_timestamp() then raise exception 'corpus shard lease changed' using errcode='P0001';end if;
 perform public.rag_assert_corpus_build_current(snapshot);
 if snapshot.lease_expires_at<=clock_timestamp() then raise exception 'corpus shard lease expired during verification' using errcode='P0001';end if;
 select * into attempt from public.corpus_shard_attempts
  where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,p_request,p_fence);
 if found then
  if not attempt.plan_sealed then raise exception 'corpus shard plan is incomplete' using errcode='P0001';end if;
 else
  attempt_id:=gen_random_uuid();
  frames:=array['corpus-shard-intents/v1',p_request::text,p_tenant,p_corpus,p_fence::text,attempt_id::text,
   snapshot.config_head_version::text,snapshot.config_revision::text,snapshot.config_digest,snapshot.index_fingerprint,
   snapshot.member_digest,snapshot.source_fingerprint,snapshot.layout_digest,snapshot.snapshot_digest,
   'sha256-docid/v1','8',snapshot.document_count::text,snapshot.chunk_count::text];
  for shard_id in 0..7 loop
   select count(*)::integer,coalesce(sum((member_json->>'chunkCount')::integer),0)::integer into documents,chunks
    from public.corpus_build_members where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request)
    and(member_json->>'shardId')::integer=shard_id;
   if documents>1000 or chunks>13500 then raise exception 'corpus shard capacity exceeded' using errcode='54000';end if;
   if(documents::text,chunks::text) is distinct from
    (snapshot.shards_json->shard_id->>'documentCount',snapshot.shards_json->shard_id->>'chunkCount') then
    raise exception 'corpus shard membership changed' using errcode='P0038';end if;
   input_digest:=public.rag_corpus_shard_input_digest(p_request,p_tenant,p_corpus,shard_id);
   physical_generation:=null;milvus_operation:=null;elasticsearch_operation:=null;reserved_name:=null;
   if documents>0 then
    physical_generation:=gen_random_uuid();milvus_operation:=gen_random_uuid();elasticsearch_operation:=gen_random_uuid();
    reserved_name:='rag_corpus_'||replace(physical_generation::text,'-','');
   end if;
   shard:=jsonb_build_object('shardId',shard_id,'documentCount',documents,'chunkCount',chunks,'inputDigest',input_digest,
    'physicalGeneration',physical_generation::text,'milvusOperationId',milvus_operation::text,
    'elasticsearchOperationId',elasticsearch_operation::text,'reservedName',reserved_name);
   shards:=shards||jsonb_build_array(shard);
   frames:=frames||array[shard_id::text,documents::text,chunks::text,input_digest,coalesce(physical_generation::text,''),
    coalesce(milvus_operation::text,''),coalesce(reserved_name,''),coalesce(elasticsearch_operation::text,''),coalesce(reserved_name,'')];
  end loop;
  -- The digest commits the complete allocation before any persistent row is inserted.
  plan_digest:=public.rag_corpus_build_hash(frames);
  insert into public.corpus_shard_attempts(tenant_id,corpus_id,request_id,build_fence,attempt_id,
   config_head_version,config_revision,config_digest,index_fingerprint,member_digest,source_fingerprint,layout_digest,snapshot_digest,
   document_count,chunk_count,plan_digest)
  values(p_tenant,p_corpus,p_request,p_fence,attempt_id,snapshot.config_head_version,snapshot.config_revision,snapshot.config_digest,
   snapshot.index_fingerprint,snapshot.member_digest,snapshot.source_fingerprint,snapshot.layout_digest,snapshot.snapshot_digest,
   snapshot.document_count,snapshot.chunk_count,plan_digest);
  for shard in select value from jsonb_array_elements(shards) loop
   insert into public.corpus_shard_intents(tenant_id,corpus_id,request_id,build_fence,shard_id,document_count,chunk_count,input_digest,
    physical_generation,milvus_operation_id,milvus_reserved_name,elasticsearch_operation_id,elasticsearch_reserved_name)
   values(p_tenant,p_corpus,p_request,p_fence,(shard->>'shardId')::integer,(shard->>'documentCount')::integer,(shard->>'chunkCount')::integer,
    shard->>'inputDigest',(shard->>'physicalGeneration')::uuid,(shard->>'milvusOperationId')::uuid,shard->>'reservedName',
    (shard->>'elasticsearchOperationId')::uuid,shard->>'reservedName');
  end loop;
  update public.corpus_shard_attempts set plan_sealed=true
   where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,p_request,p_fence) returning * into attempt;
 end if;
 result:=public.rag_corpus_shard_intent_receipt(attempt);
 if octet_length(convert_to(result::text,'UTF8'))>65536 then raise exception 'corpus shard receipt capacity exceeded' using errcode='54000';end if;
 -- A stalled allocation may cross expiry after the complete source scan succeeded.
 if snapshot.lease_expires_at<=clock_timestamp() then raise exception 'corpus shard lease expired during allocation' using errcode='P0001';end if;
 return result;
end $$;
revoke all on function public.rag_prepare_corpus_shard_intents(uuid,text,text,uuid,bigint) from public;

create function public.rag_read_corpus_shard_intents(p_request uuid,p_tenant text,p_corpus text,p_fence bigint) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare attempt public.corpus_shard_attempts%rowtype;result jsonb;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_fence is null or p_fence<1 then raise exception 'invalid corpus shard fence' using errcode='22023';end if;
 select * into attempt from public.corpus_shard_attempts
  where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,p_request,p_fence) and plan_sealed;
 if not found then return null;end if;
 result:=public.rag_corpus_shard_intent_receipt(attempt);
 if octet_length(convert_to(result::text,'UTF8'))>65536 then raise exception 'corpus shard receipt capacity exceeded' using errcode='54000';end if;
 return result;
end $$;
revoke all on function public.rag_read_corpus_shard_intents(uuid,text,text,bigint) from public;
