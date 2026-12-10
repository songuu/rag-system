-- Private build plans are neither corpus roots nor searchable publications.
create table public.corpus_build_requests (
 tenant_id text not null,corpus_id text not null,request_id uuid not null,
 knowledge_json jsonb not null,embedding_json jsonb not null,
 config_head_version bigint not null,config_revision bigint not null,
 config_digest text not null,index_fingerprint text not null,
 hash_profile text not null default 'sha256-docid/v1' check(hash_profile='sha256-docid/v1'),
 shard_count integer not null default 8 check(shard_count=8),shards_json jsonb not null,
 member_digest text not null,source_fingerprint text not null,layout_digest text not null,snapshot_digest text not null,
 document_count integer not null check(document_count between 1 and 1000),chunk_count integer not null check(chunk_count between 1 and 100000),
 source_bytes bigint not null check(source_bytes between 1 and 8589934592),
 metadata_bytes bigint not null check(metadata_bytes between 1 and 33554432),
 prepared_payload_bytes bigint not null check(prepared_payload_bytes between 1 and 2147483648),
 manifest_bytes bigint not null check(manifest_bytes between 1 and 67108864),
 state text not null default 'pending' check(state in('pending','building','abandoned')),
 layout_mode text not null default 'document' check(layout_mode='document'),
 active_root_id uuid check(active_root_id is null),
 provider_dispatch_allowed boolean not null default false check(not provider_dispatch_allowed),
 members_sealed boolean not null default false,
 fence bigint not null default 0 check(fence>=0),lease_token uuid,lease_expires_at timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 primary key(tenant_id,corpus_id,request_id),
 check(config_head_version>=config_revision and config_revision>0),
 check(config_digest ~ '^sha256:[0-9a-f]{64}$' and index_fingerprint ~ '^sha256:[0-9a-f]{64}$'
  and member_digest ~ '^sha256:[0-9a-f]{64}$' and source_fingerprint ~ '^sha256:[0-9a-f]{64}$'
  and layout_digest ~ '^sha256:[0-9a-f]{64}$' and snapshot_digest ~ '^sha256:[0-9a-f]{64}$'),
 check(coalesce(embedding_json->>'dimension'='768' and embedding_json->>'revision' ~ '^sha256:[0-9a-f]{64}$',false)),
 check((state='pending' and fence=0 and lease_token is null and lease_expires_at is null)
  or(state='building' and fence>0 and lease_token is not null and lease_expires_at is not null)
  or(state='abandoned' and fence>0 and lease_token is not null and lease_expires_at is null)),
 check(members_sealed or(state='pending' and fence=0))
);
create table public.corpus_build_members (
 tenant_id text not null,corpus_id text not null,request_id uuid not null,document_id text collate "C" not null,
 member_json jsonb not null,
 primary key(tenant_id,corpus_id,request_id,document_id),
 foreign key(tenant_id,corpus_id,request_id) references public.corpus_build_requests(tenant_id,corpus_id,request_id),
 check(length(document_id) between 1 and 256 and document_id=btrim(document_id) and document_id !~ '[[:cntrl:]]'),
 check(jsonb_typeof(member_json)='object' and member_json->>'documentId'=document_id)
);
revoke all on public.corpus_build_requests,public.corpus_build_members from public;

create function public.rag_corpus_build_frame(p_values text[]) returns bytea
language plpgsql immutable set search_path=pg_catalog as $$
declare value text;result bytea:=''::bytea;bytes bytea;
begin
 if p_values is null or array_ndims(p_values) is distinct from 1 or cardinality(p_values)>15000 or array_position(p_values,null) is not null then
  raise exception 'invalid corpus frame' using errcode='22023';end if;
 foreach value in array p_values loop
  bytes:=convert_to(value,'UTF8');result:=result||int4send(octet_length(bytes))||bytes;
  if octet_length(result)>1048576 then raise exception 'corpus frame capacity exceeded' using errcode='54000';end if;
 end loop;
 return result;
end $$;
revoke all on function public.rag_corpus_build_frame(text[]) from public;
create function public.rag_corpus_build_hash(p_values text[]) returns text
language sql immutable set search_path=pg_catalog as $$
 select 'sha256:'||encode(sha256(public.rag_corpus_build_frame(p_values)),'hex')
$$;
revoke all on function public.rag_corpus_build_hash(text[]) from public;
create function public.rag_corpus_build_shard(p_document text) returns integer
language plpgsql immutable strict set search_path=pg_catalog as $$
declare bytes bytea;
begin
 bytes:=sha256(convert_to('index-layout/shard/v1','UTF8')||decode('00','hex')||convert_to(p_document,'UTF8'));
 return ((get_byte(bytes,0)::bigint*16777216+get_byte(bytes,1)::bigint*65536+get_byte(bytes,2)::bigint*256+get_byte(bytes,3))%8)::integer;
end $$;
revoke all on function public.rag_corpus_build_shard(text) from public;
create function public.rag_assert_corpus_build_scope(p_request uuid,p_tenant text,p_corpus text) returns void
language plpgsql immutable set search_path=pg_catalog as $$
begin
 if p_request is null or p_tenant is null or p_tenant !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
  or p_corpus is null or p_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' then
  raise exception 'invalid corpus build scope' using errcode='22023';end if;
end $$;
revoke all on function public.rag_assert_corpus_build_scope(uuid,text,text) from public;

-- Revision rows are immutable T04 authority. Compare its complete JSON identity;
-- jsonb::text is intentionally not substituted for the Node canonical config digest.
create function public.rag_corpus_build_configuration(p_tenant text,p_corpus text) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare h public.knowledge_base_config_heads%rowtype;r public.knowledge_base_config_revisions%rowtype;e jsonb;
begin
 select * into h from public.knowledge_base_config_heads where tenant_id=p_tenant and corpus_id=p_corpus;
 if not found or h.active_revision is null then raise exception 'an active pinned configuration is required' using errcode='P0039';end if;
 select * into r from public.knowledge_base_config_revisions where (tenant_id,corpus_id,revision)=(p_tenant,p_corpus,h.active_revision);
 e:=r.config_json->'embedding';
 if not found or jsonb_typeof(e) is distinct from 'object' or coalesce(e->>'provider','') not in('ollama','openai','siliconflow','custom')
  or coalesce(e->>'model','')='' or coalesce(e->>'revision','') !~ '^sha256:[0-9a-f]{64}$'
  or e->>'dimension' is distinct from '768' or coalesce(e->>'indexSchema','')='' then
  raise exception 'active embedding configuration is unsupported' using errcode='P0039';end if;
 return jsonb_build_object('scope',jsonb_build_object('tenantId',p_tenant,'corpusId',p_corpus),'headVersion',h.version::text,
  'source','active','revision',r.revision::text,'configDigest',r.config_digest,'indexFingerprint',r.index_fingerprint,'config',r.config_json);
end $$;
revoke all on function public.rag_corpus_build_configuration(text,text) from public;

create function public.rag_corpus_build_snapshot(p_tenant text,p_corpus text,p_knowledge jsonb) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare
 h public.document_publication_heads%rowtype;d record;a public.document_publication_attempts%rowtype;
 s public.document_publication_assets%rowtype;m public.document_publication_provider_seals%rowtype;e public.document_publication_provider_seals%rowtype;
 op public.elasticsearch_publication_operations%rowtype;c record;root jsonb;descriptor jsonb;descriptor_text text;metadata_text text;vector bytea;
 members jsonb:='[]'::jsonb;member jsonb;shards jsonb:='[]'::jsonb;embed jsonb:=p_knowledge#>'{config,embedding}';
 frames text[]:=array['corpus-build/members/v1'];shard_frames text[]:='{}';doc_counts integer[]:=array_fill(0,array[8]);chunk_counts integer[]:=array_fill(0,array[8]);
 nd integer:=0;nc integer:=0;seen integer;shard integer;j integer;source_size bigint;metadata_size bigint;payload_size bigint;manifest_size bigint;
 all_source bigint:=0;all_metadata bigint:=0;all_payload bigint:=0;all_manifest bigint:=0;md text;sf text;ld text;sd text;result jsonb;
begin
 -- Caller holds the exclusive configuration fence before any document locks.
 for h in select x.* from public.document_publication_heads x where x.tenant_id=p_tenant and x.corpus_id=p_corpus
  order by x.document_id collate "C" for update loop
  if h.revoked or h.active_generation is null then continue;end if;
  select x.*,x.xmin::text as asset_revision into d from public.document_assets x where (x.tenant_id,x.corpus_id,x.external_document_id)=(p_tenant,p_corpus,h.document_id);
  if not found then raise exception 'published canonical source is unavailable' using errcode='P0038';end if;
  if d.metadata->>'retrieval_enabled'='false' or coalesce(d.metadata->>'lifecycle','active')<>'active' then continue;end if;
  if not d.metadata ? 'source_kind' or d.metadata->>'persistence_status' is distinct from 'ready' then raise exception 'published canonical source is unavailable' using errcode='P0038';end if;
  nd:=nd+1;if nd>1000 then raise exception 'corpus document capacity exceeded' using errcode='54000';end if;
  select * into a from public.document_publication_attempts where (tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,h.document_id,h.active_generation);
  if not found or a.status<>'published' or d.source_hash<>a.content_version then raise exception 'publication source identity changed' using errcode='P0038';end if;
  select * into s from public.document_publication_assets where (tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,h.document_id,h.active_generation);
  if not found or (s.content_version,s.manifest_digest) is distinct from(a.content_version,a.manifest_digest)
   or not exists(select 1 from public.document_publication_receipts x where (x.tenant_id,x.corpus_id,x.document_id,x.generation,x.asset_id)=(p_tenant,p_corpus,h.document_id,h.active_generation,d.id) and x.manifest_digest=a.manifest_digest) then
   raise exception 'immutable published preparation unavailable' using errcode='P0038';end if;
  source_size:=octet_length(s.source_bytes);manifest_size:=octet_length(convert_to(s.manifest_json,'UTF8'));metadata_size:=octet_length(convert_to(d.metadata::text,'UTF8'));
  if source_size>52428800 or octet_length(s.source_identity_bytes)>52428800 or manifest_size>262144 or metadata_size>65536 then
   raise exception 'document source admission capacity exceeded' using errcode='54000';end if;
  root:=s.manifest_json::jsonb;
  if s.manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(s.manifest_json,'UTF8')),'hex')
   or root->>'profile' is distinct from 'rag-publication-asset/v1' or(root->>'tenantId',root->>'corpusId',root->>'documentId') is distinct from(p_tenant,p_corpus,h.document_id)
   or root->>'contentVersion' is distinct from s.content_version or root#>>'{source,identityDigest}' is distinct from s.content_version
   or s.content_version is distinct from 'sha256:'||encode(sha256(s.source_identity_bytes),'hex')
   or root#>>'{source,rawDigest}' is distinct from 'sha256:'||encode(sha256(s.source_bytes),'hex')
   or jsonb_typeof(root->'chunks') is distinct from 'array' then raise exception 'published preparation digest changed' using errcode='P0038';end if;
  if regexp_replace(root#>>'{embedding,model}',':latest$','') is distinct from regexp_replace(embed->>'model',':latest$','')
   or(root#>>'{embedding,revision}',root#>>'{embedding,dimension}',root#>>'{embedding,indexSchema}') is distinct from(embed->>'revision','768',embed->>'indexSchema') then
   raise exception 'published embedding profile changed' using errcode='P0038';end if;
  select * into m from public.document_publication_provider_seals where (tenant_id,corpus_id,document_id,generation,provider)=(p_tenant,p_corpus,h.document_id,h.active_generation,'milvus');
  if not found or m.manifest_digest<>s.manifest_digest or m.resource_name<>a.physical_collection or m.verification_profile<>'milvus-exclusive-strong-v1' then raise exception 'published Milvus pair unavailable' using errcode='P0038';end if;
  select * into e from public.document_publication_provider_seals where (tenant_id,corpus_id,document_id,generation,provider)=(p_tenant,p_corpus,h.document_id,h.active_generation,'elasticsearch');
  if not found or e.manifest_digest<>s.manifest_digest or e.verification_profile<>'elasticsearch-write-block-pit-v1' then raise exception 'published Elasticsearch pair unavailable' using errcode='P0038';end if;
  select * into op from public.elasticsearch_publication_operations where (tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,h.document_id,h.active_generation);
  if not found or op.state<>'bound' or(op.index_name,op.index_uuid,op.content_version,op.manifest_digest,op.physical_collection) is distinct from(e.resource_name,e.resource_id,s.content_version,s.manifest_digest,a.physical_collection)
   or m.provider_manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(m.provider_manifest_json,'UTF8')),'hex')
   or e.provider_manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(e.provider_manifest_json,'UTF8')),'hex') then raise exception 'published index pair changed' using errcode='P0038';end if;
  if jsonb_array_length(root->'chunks') not between 1 and 1000
   or jsonb_typeof(m.provider_manifest_json::jsonb) is distinct from 'array' or jsonb_typeof(e.provider_manifest_json::jsonb) is distinct from 'array'
   or jsonb_array_length(m.provider_manifest_json::jsonb)<>jsonb_array_length(root->'chunks') or jsonb_array_length(e.provider_manifest_json::jsonb)<>jsonb_array_length(root->'chunks') then
   raise exception 'published chunk manifests are incomplete' using errcode='P0038';end if;
  seen:=0;payload_size:=0;
  for c in select x.chunk_index,x.payload from public.document_publication_asset_chunks x where(x.tenant_id,x.corpus_id,x.document_id,x.generation)=(p_tenant,p_corpus,h.document_id,h.active_generation) order by x.chunk_index loop
   descriptor_text:=c.payload->>'descriptorJson';metadata_text:=c.payload->>'metadataJson';
   if c.chunk_index<>seen or descriptor_text is null or metadata_text is null or c.payload->>'chunkIndex' is distinct from seen::text
    or root->'chunks'->seen->>'chunkIndex' is distinct from seen::text
    or root->'chunks'->seen->>'descriptorDigest' is distinct from 'sha256:'||encode(sha256(convert_to(descriptor_text,'UTF8')),'hex') then
    raise exception 'prepared chunk descriptor changed' using errcode='P0038';end if;
   descriptor:=descriptor_text::jsonb;vector:=decode(c.payload->>'embeddingBase64','base64');
   if jsonb_typeof(c.payload->'content') is distinct from 'string' or octet_length(convert_to(c.payload->>'content','UTF8')) not between 1 and 65000 or descriptor->>'chunkIndex' is distinct from seen::text or coalesce(descriptor->>'trustLevel','') not in('trusted','reviewed','external','quarantined')
    or jsonb_typeof(metadata_text::jsonb) is distinct from 'object' or descriptor->>'metadataDigest' is distinct from 'sha256:'||encode(sha256(convert_to(metadata_text,'UTF8')),'hex')
    or descriptor->>'contentDigest' is distinct from 'sha256:'||encode(sha256(convert_to(c.payload->>'content','UTF8')),'hex')
    or descriptor->>'embeddingDigest' is distinct from 'sha256:'||encode(sha256(vector),'hex') or octet_length(vector) is distinct from 3072
    or(m.provider_manifest_json::jsonb->seen->>'descriptorDigest',e.provider_manifest_json::jsonb->seen->>'descriptorDigest') is distinct from(root->'chunks'->seen->>'descriptorDigest',root->'chunks'->seen->>'descriptorDigest') then
    raise exception 'prepared chunk payload changed' using errcode='P0038';end if;
   for j in 0..767 loop if(get_byte(vector,j*4+3)&127)=127 and(get_byte(vector,j*4+2)&128)=128 then raise exception 'non-finite prepared vector' using errcode='P0038';end if;end loop;
   payload_size:=payload_size+octet_length(convert_to(c.payload::text,'UTF8'));seen:=seen+1;
  end loop;
  if seen<>jsonb_array_length(root->'chunks') then raise exception 'prepared chunk count changed' using errcode='P0038';end if;
  shard:=public.rag_corpus_build_shard(h.document_id);doc_counts[shard+1]:=doc_counts[shard+1]+1;chunk_counts[shard+1]:=chunk_counts[shard+1]+seen;
  nc:=nc+seen;all_source:=all_source+source_size;all_metadata:=all_metadata+metadata_size;all_payload:=all_payload+payload_size;all_manifest:=all_manifest+manifest_size;
  if nc>100000 or chunk_counts[shard+1]>13500 or all_source>8589934592 or all_metadata>33554432 or all_payload>2147483648 or all_manifest>67108864 then raise exception 'corpus build admission capacity exceeded' using errcode='54000';end if;
  member:=jsonb_build_object('documentId',h.document_id,'documentGeneration',h.active_generation::text,'headRevision',h.revision::text,
   'assetId',d.id::text,'assetRevision',d.asset_revision,'contentVersion',s.content_version,'manifestDigest',s.manifest_digest,
   'canonicalMetadataDigest','sha256:'||encode(sha256(convert_to(d.metadata::text,'UTF8')),'hex'),'chunkCount',seen,'shardId',shard,
   'sourceBytes',source_size::text,'metadataBytes',metadata_size::text,'preparedPayloadBytes',payload_size::text,'manifestBytes',manifest_size::text);
  members:=members||jsonb_build_array(member);
 end loop;
 if nd=0 then raise exception 'corpus has no admitted published sources' using errcode='54000';end if;
 frames:=frames||nd::text;
 for member in select value from jsonb_array_elements(members) loop
  frames:=frames||array[member->>'documentId',member->>'documentGeneration',member->>'headRevision',member->>'assetId',member->>'assetRevision',member->>'contentVersion',member->>'manifestDigest',member->>'canonicalMetadataDigest',member->>'chunkCount',member->>'shardId',member->>'sourceBytes',member->>'metadataBytes',member->>'preparedPayloadBytes',member->>'manifestBytes'];
 end loop;
 md:=public.rag_corpus_build_hash(frames);
 for shard in 0..7 loop shards:=shards||jsonb_build_array(jsonb_build_object('shardId',shard,'documentCount',doc_counts[shard+1],'chunkCount',chunk_counts[shard+1]));shard_frames:=shard_frames||array[shard::text,doc_counts[shard+1]::text,chunk_counts[shard+1]::text];end loop;
 sf:=public.rag_corpus_build_hash(array['corpus-build/source/v1',p_tenant,p_corpus,p_knowledge->>'headVersion',p_knowledge->>'revision',p_knowledge->>'configDigest',p_knowledge->>'indexFingerprint',md]);
 ld:=public.rag_corpus_build_hash(array['corpus-build/layout/v1','sha256-docid/v1','8',embed->>'provider',embed->>'model',embed->>'revision','768',embed->>'indexSchema',p_knowledge->>'indexFingerprint',md]||shard_frames);
 sd:=public.rag_corpus_build_hash(array['corpus-build/snapshot/v1',p_tenant,p_corpus,p_knowledge->>'headVersion',p_knowledge->>'revision',p_knowledge->>'configDigest',p_knowledge->>'indexFingerprint',md,sf,ld,nd::text,nc::text,all_source::text,all_metadata::text,all_payload::text,all_manifest::text]);
 result:=jsonb_build_object('members',members,'shards',shards,'memberDigest',md,'sourceFingerprint',sf,'layoutDigest',ld,'snapshotDigest',sd,'documentCount',nd,'chunkCount',nc,
  'sourceBytes',all_source::text,'metadataBytes',all_metadata::text,'preparedPayloadBytes',all_payload::text,'manifestBytes',all_manifest::text);
 if octet_length(convert_to(result::text,'UTF8'))>1048576 then raise exception 'corpus summary capacity exceeded' using errcode='54000';end if;
 return result;
exception when invalid_text_representation or invalid_parameter_value or character_not_in_repertoire or data_exception then
 raise exception 'published source encoding or shape changed' using errcode='P0038';
end $$;
revoke all on function public.rag_corpus_build_snapshot(text,text,jsonb) from public;

create function public.rag_corpus_build_receipt(p public.corpus_build_requests) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('profile','corpus-build-foundation/v1','requestId',p.request_id::text,'tenantId',p.tenant_id,'corpusId',p.corpus_id,
  'state',p.state,'layoutMode',p.layout_mode,'activeRootId',null,'providerDispatchAllowed',false,'physicalDeletionAuthorized',false,
  'configHeadVersion',p.config_head_version::text,'configRevision',p.config_revision::text,'configDigest',p.config_digest,'indexFingerprint',p.index_fingerprint,
  'embedding',p.embedding_json,'hashProfile',p.hash_profile,'shardCount',8,'memberDigest',p.member_digest,'sourceFingerprint',p.source_fingerprint,
  'layoutDigest',p.layout_digest,'snapshotDigest',p.snapshot_digest,'documentCount',p.document_count,'chunkCount',p.chunk_count,
  'sourceBytes',p.source_bytes::text,'metadataBytes',p.metadata_bytes::text,'preparedPayloadBytes',p.prepared_payload_bytes::text,'manifestBytes',p.manifest_bytes::text,
  'shards',p.shards_json,'fence',p.fence::text,'leaseExpiresAt',p.lease_expires_at)
$$;
revoke all on function public.rag_corpus_build_receipt(public.corpus_build_requests) from public;
create function public.rag_keep_corpus_build_header() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE' then raise exception 'corpus build snapshot cannot be deleted' using errcode='23514';end if;
 if (to_jsonb(new)-array['state','fence','lease_token','lease_expires_at','members_sealed']) is distinct from(to_jsonb(old)-array['state','fence','lease_token','lease_expires_at','members_sealed'])
  or(old.members_sealed and not new.members_sealed) or(old.state='abandoned' and to_jsonb(old) is distinct from to_jsonb(new)) then
  raise exception 'corpus build snapshot cannot be changed' using errcode='23514';end if;
 return new;
end $$;
revoke all on function public.rag_keep_corpus_build_header() from public;
create trigger corpus_build_header_immutable before update or delete on public.corpus_build_requests for each row execute function public.rag_keep_corpus_build_header();
create function public.rag_keep_corpus_build_member() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op<>'INSERT' or not exists(select 1 from public.corpus_build_requests h where(h.tenant_id,h.corpus_id,h.request_id)=(new.tenant_id,new.corpus_id,new.request_id) and not h.members_sealed and h.state='pending' and h.fence=0) then
  raise exception 'corpus build members are immutable' using errcode='23514';end if;
 return new;
end $$;
revoke all on function public.rag_keep_corpus_build_member() from public;
create trigger corpus_build_member_immutable before insert or update or delete on public.corpus_build_members for each row execute function public.rag_keep_corpus_build_member();

create function public.rag_request_corpus_build(p_request uuid,p_tenant text,p_corpus text,p_knowledge jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare h public.corpus_build_requests%rowtype;k jsonb;s jsonb;member jsonb;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 if p_knowledge is null or jsonb_typeof(p_knowledge)<>'object' or octet_length(p_knowledge::text)>131072 then raise exception 'invalid corpus configuration snapshot' using errcode='22023';end if;
 select * into h from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request);
 if found then if h.knowledge_json is distinct from p_knowledge then raise exception 'corpus request identity conflict' using errcode='P0001';end if;return public.rag_corpus_build_receipt(h);end if;
 k:=public.rag_corpus_build_configuration(p_tenant,p_corpus);if k is distinct from p_knowledge then raise exception 'corpus configuration changed' using errcode='P0039';end if;
 s:=public.rag_corpus_build_snapshot(p_tenant,p_corpus,k);
 insert into public.corpus_build_requests(tenant_id,corpus_id,request_id,knowledge_json,embedding_json,config_head_version,config_revision,config_digest,index_fingerprint,shards_json,member_digest,source_fingerprint,layout_digest,snapshot_digest,document_count,chunk_count,source_bytes,metadata_bytes,prepared_payload_bytes,manifest_bytes)
 values(p_tenant,p_corpus,p_request,k,k#>'{config,embedding}',(k->>'headVersion')::bigint,(k->>'revision')::bigint,k->>'configDigest',k->>'indexFingerprint',s->'shards',s->>'memberDigest',s->>'sourceFingerprint',s->>'layoutDigest',s->>'snapshotDigest',(s->>'documentCount')::integer,(s->>'chunkCount')::integer,(s->>'sourceBytes')::bigint,(s->>'metadataBytes')::bigint,(s->>'preparedPayloadBytes')::bigint,(s->>'manifestBytes')::bigint);
 for member in select value from jsonb_array_elements(s->'members') loop insert into public.corpus_build_members values(p_tenant,p_corpus,p_request,member->>'documentId',member);end loop;
 update public.corpus_build_requests set members_sealed=true where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) returning * into h;
 return public.rag_corpus_build_receipt(h);
end $$;
revoke all on function public.rag_request_corpus_build(uuid,text,text,jsonb) from public;
create function public.rag_read_corpus_build(p_request uuid,p_tenant text,p_corpus text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare h public.corpus_build_requests%rowtype;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 select * into h from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) and members_sealed;
 if not found then return null;end if;return public.rag_corpus_build_receipt(h);
end $$;
revoke all on function public.rag_read_corpus_build(uuid,text,text) from public;
create function public.rag_read_corpus_build_members(p_request uuid,p_tenant text,p_corpus text,p_after text,p_limit integer) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare items jsonb;next_id text;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_limit is null or p_limit not between 1 and 200 or(p_after is not null and(length(p_after) not between 1 and 256 or p_after<>btrim(p_after) or p_after ~ '[[:cntrl:]]')) then raise exception 'invalid corpus member page' using errcode='22023';end if;
 if not exists(select 1 from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) and members_sealed) then raise exception 'corpus build unavailable' using errcode='P0002';end if;
 select coalesce(jsonb_agg(x.member_json order by x.document_id collate "C"),'[]'::jsonb) into items from(select m.document_id,m.member_json from public.corpus_build_members m where(m.tenant_id,m.corpus_id,m.request_id)=(p_tenant,p_corpus,p_request)
  and m.document_id collate "C">coalesce(p_after,'') collate "C" order by m.document_id collate "C" limit p_limit+1) x;
 if jsonb_array_length(items)>p_limit then items:=items-(jsonb_array_length(items)-1);next_id:=items->(p_limit-1)->>'documentId';end if;
 return jsonb_build_object('items',items,'nextAfter',next_id);
end $$;
revoke all on function public.rag_read_corpus_build_members(uuid,text,text,text,integer) from public;

create function public.rag_assert_corpus_build_current(p public.corpus_build_requests) returns void
language plpgsql set search_path=pg_catalog as $$
declare k jsonb;s jsonb;
begin
 k:=public.rag_corpus_build_configuration(p.tenant_id,p.corpus_id);
 if k is distinct from p.knowledge_json then raise exception 'corpus build configuration changed' using errcode='P0039';end if;
 s:=public.rag_corpus_build_snapshot(p.tenant_id,p.corpus_id,k);
 if s->>'snapshotDigest' is distinct from p.snapshot_digest then raise exception 'corpus build sources changed' using errcode='P0038';end if;
end $$;
revoke all on function public.rag_assert_corpus_build_current(public.corpus_build_requests) from public;
create function public.rag_claim_corpus_build(p_request uuid,p_tenant text,p_corpus text,p_fence bigint,p_seconds integer) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare h public.corpus_build_requests%rowtype;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_fence is null or p_fence<0 or p_fence>=9223372036854775807 or p_seconds is null or p_seconds not between 1 and 300 then raise exception 'invalid corpus claim' using errcode='22023';end if;
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 select * into h from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) for update;
 if not found then raise exception 'corpus build unavailable' using errcode='P0002';end if;
 if not h.members_sealed or h.fence<>p_fence or h.state='abandoned' or(h.state='building' and h.lease_expires_at>clock_timestamp()) then raise exception 'corpus build claim conflict' using errcode='P0001';end if;
 perform public.rag_assert_corpus_build_current(h);
 update public.corpus_build_requests set state='building',fence=fence+1,lease_token=gen_random_uuid(),lease_expires_at=clock_timestamp()+make_interval(secs=>p_seconds)
  where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) returning * into h;
 return jsonb_build_object('receipt',public.rag_corpus_build_receipt(h),'lease',jsonb_build_object('token',h.lease_token::text,'fence',h.fence::text,'expiresAt',h.lease_expires_at));
end $$;
revoke all on function public.rag_claim_corpus_build(uuid,text,text,bigint,integer) from public;
create function public.rag_renew_corpus_build(p_request uuid,p_tenant text,p_corpus text,p_token uuid,p_fence bigint,p_seconds integer) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare h public.corpus_build_requests%rowtype;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_token is null or p_fence is null or p_fence<1 or p_seconds is null or p_seconds not between 1 and 300 then raise exception 'invalid corpus renewal' using errcode='22023';end if;
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 select * into h from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) for update;
 if not found then raise exception 'corpus build unavailable' using errcode='P0002';end if;
 if h.state<>'building' or h.fence<>p_fence or h.lease_token<>p_token or h.lease_expires_at<=clock_timestamp() then raise exception 'corpus lease changed' using errcode='P0001';end if;
 perform public.rag_assert_corpus_build_current(h);
 -- A full source verification can outlast the lease; the holder must still own it at commit.
 if h.lease_expires_at<=clock_timestamp() then raise exception 'corpus lease expired during source verification' using errcode='P0001';end if;
 update public.corpus_build_requests set lease_expires_at=clock_timestamp()+make_interval(secs=>p_seconds) where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) returning * into h;
 return jsonb_build_object('receipt',public.rag_corpus_build_receipt(h),'lease',jsonb_build_object('token',h.lease_token::text,'fence',h.fence::text,'expiresAt',h.lease_expires_at));
end $$;
revoke all on function public.rag_renew_corpus_build(uuid,text,text,uuid,bigint,integer) from public;
create function public.rag_abandon_corpus_build(p_request uuid,p_tenant text,p_corpus text,p_token uuid,p_fence bigint) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare h public.corpus_build_requests%rowtype;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_token is null or p_fence is null or p_fence<1 then raise exception 'invalid corpus abandonment' using errcode='22023';end if;
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 select * into h from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) for update;
 if not found then raise exception 'corpus build unavailable' using errcode='P0002';end if;
 if h.fence<>p_fence or h.lease_token is distinct from p_token or h.state='pending' then raise exception 'corpus lease changed' using errcode='P0001';end if;
 if h.state='abandoned' then return public.rag_corpus_build_receipt(h);end if;
 update public.corpus_build_requests set state='abandoned',lease_expires_at=null where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) returning * into h;
 return public.rag_corpus_build_receipt(h);
end $$;
revoke all on function public.rag_abandon_corpus_build(uuid,text,text,uuid,bigint) from public;
