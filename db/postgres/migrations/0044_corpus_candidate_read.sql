-- Current tombstones and bounded canonical candidate projections remain private.
create table public.corpus_candidate_reader_pins (
 pin_id uuid primary key references public.publication_resource_pins(pin_id),secret_hash bytea not null check(octet_length(secret_hash)=32),
 tenant_id text not null,corpus_id text not null,root_id uuid not null references public.corpus_publication_roots(root_id),head_revision bigint not null,visibility_epoch bigint not null,
 actor_json jsonb not null,trust_json jsonb not null,acl_fingerprint text not null,view_json jsonb not null,view_digest text not null,resource_vector_digest text not null,
 check(octet_length(convert_to(view_json::text,'UTF8'))<=393216)
);
create index corpus_candidate_reader_pin_root on public.corpus_candidate_reader_pins(root_id);
revoke all on public.corpus_candidate_reader_pins from public;
create function public.rag_keep_corpus_candidate_reader_pin() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin raise exception 'corpus candidate reader identity is immutable' using errcode='P0001';end $$;
create trigger corpus_candidate_reader_pin_guard before update or delete on public.corpus_candidate_reader_pins for each row execute function public.rag_keep_corpus_candidate_reader_pin();
create function public.rag_corpus_candidate_reader_pin_receipt(p public.corpus_candidate_reader_pins) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare base public.publication_resource_pins%rowtype;ids uuid[];expected_count integer;
begin
 select * into base from public.publication_resource_pins where pin_id=p.pin_id;
 select array_agg((provider_row.value->>'resourceReferenceId')::uuid) into ids from jsonb_array_elements(p.view_json->'root'->'shards') shard_row
 cross join lateral jsonb_array_elements(shard_row.value->'providers') provider_row;
 expected_count:=cardinality(ids);
 if base.pin_id is null or(base.kind,base.tenant_id,base.corpus_id) is distinct from('reader'::text,p.tenant_id,p.corpus_id)
  or expected_count is null or expected_count not between 2 and 16 or expected_count<>(select count(distinct id) from unnest(ids) id)
  or base.resource_count<>expected_count or base.vector_digest is distinct from 'sha256:'||encode(sha256(convert_to(p.view_json::text,'UTF8')),'hex')
  or(p.root_id::text,p.head_revision::text,p.visibility_epoch::text,p.acl_fingerprint,p.view_digest,p.resource_vector_digest,p.actor_json,p.trust_json)
   is distinct from(p.view_json->'root'->>'rootId',p.view_json->>'headRevision',p.view_json->>'visibilityEpoch',p.view_json->>'aclFingerprint',p.view_json->>'viewDigest',p.view_json->'root'->>'resourceVectorDigest',p.view_json->'actor',p.view_json->'trust')
  or(select count(*) from public.publication_resource_pin_members where pin_id=p.pin_id)<>expected_count
  or exists(select 1 from public.publication_resource_pin_members where pin_id=p.pin_id and not(resource_id=any(ids))) then
  raise exception 'corpus shared pin restored registry vector is incomplete or different' using errcode='P0001';end if;
 return jsonb_build_object('profile','corpus-candidate-pin/v1','pinId',p.pin_id::text,'state',base.state,'rootId',p.root_id::text,'headRevision',p.head_revision::text,'visibilityEpoch',p.visibility_epoch::text,
  'viewDigest',p.view_digest,'resourceVectorDigest',p.resource_vector_digest,'resourceCount',base.resource_count,'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
end $$;

-- Recompute only persisted immutable snapshot evidence. No current chunks, source
-- bytes, lease or whole-corpus publication reader participates in this check.
create function public.rag_assert_corpus_candidate_snapshot(p_root uuid,p_tenant text,p_corpus text) returns void
language plpgsql set search_path=pg_catalog as $$
declare r public.corpus_publication_roots%rowtype;b public.corpus_build_requests%rowtype;plan public.corpus_shard_attempts%rowtype;o public.corpus_publication_operations%rowtype;
 entry record;member jsonb;shard record;provider record;journal public.corpus_provider_operations%rowtype;
 frames text[];shard_frames text[]:='{}';doc_counts integer[]:=array_fill(0,array[8]);chunk_counts integer[]:=array_fill(0,array[8]);
 nd integer:=0;nc integer:=0;id integer;n integer;src bigint:=0;meta bigint:=0;payload bigint:=0;manifest bigint:=0;md text;sf text;ld text;sd text;shards jsonb:='[]';
begin
 select * into r from public.corpus_publication_roots where(root_id,tenant_id,corpus_id)=(p_root,p_tenant,p_corpus);
 if not found then raise exception 'corpus candidate immutable root unavailable' using errcode='P0002';end if;
 select * into o from public.corpus_publication_operations where operation_id=r.operation_id;
 if not found or o.state<>'committed' or o.intent_digest is distinct from public.rag_corpus_root_intent_digest(o.operation_id) or o.committed_receipt is distinct from public.rag_corpus_root_operation_receipt(o) then raise exception 'corpus candidate committed operation evidence incomplete' using errcode='P0001';end if;
 select * into b from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,r.request_id);
 if not found or not b.members_sealed or b.embedding_json is distinct from b.knowledge_json#>'{config,embedding}'
  or(r.config_head_version,r.config_revision,r.config_digest,r.index_fingerprint,r.member_digest,r.source_fingerprint,r.layout_digest,r.snapshot_digest,r.document_count,r.chunk_count)
   is distinct from(b.config_head_version,b.config_revision,b.config_digest,b.index_fingerprint,b.member_digest,b.source_fingerprint,b.layout_digest,b.snapshot_digest,b.document_count,b.chunk_count)
  or(b.config_head_version::text,b.config_revision::text,b.config_digest,b.index_fingerprint)
   is distinct from(b.knowledge_json->>'headVersion',b.knowledge_json->>'revision',b.knowledge_json->>'configDigest',b.knowledge_json->>'indexFingerprint') then
  raise exception 'corpus candidate root and sealed build identity differ' using errcode='P0038';end if;
 if(select count(*) from public.corpus_build_members where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,b.request_id))<>b.document_count
  or(select count(*) from public.corpus_publication_root_members where root_id=p_root)<>b.document_count then raise exception 'corpus candidate persisted member set incomplete' using errcode='P0038';end if;
 frames:=array['corpus-build/members/v1',b.document_count::text];
 for entry in select document_id,member_json from public.corpus_publication_root_members where root_id=p_root order by document_id collate "C" loop
  member:=entry.member_json;
  if jsonb_typeof(member) is distinct from 'object' or member-'documentId'-'documentGeneration'-'headRevision'-'assetId'-'assetRevision'-'contentVersion'-'manifestDigest'-'canonicalMetadataDigest'-'chunkCount'-'shardId'-'sourceBytes'-'metadataBytes'-'preparedPayloadBytes'-'manifestBytes'<>'{}'::jsonb
   or not member ?& array['documentId','documentGeneration','headRevision','assetId','assetRevision','contentVersion','manifestDigest','canonicalMetadataDigest','chunkCount','shardId','sourceBytes','metadataBytes','preparedPayloadBytes','manifestBytes']
   or member->>'documentId' is distinct from entry.document_id or not exists(select 1 from public.corpus_build_members bm where(bm.tenant_id,bm.corpus_id,bm.request_id,bm.document_id)=(p_tenant,p_corpus,b.request_id,entry.document_id) and bm.member_json=member)
   or jsonb_typeof(member->'documentId') is distinct from 'string' or entry.document_id<>btrim(entry.document_id) or entry.document_id ~ '[[:cntrl:]]'
   or jsonb_typeof(member->'shardId') is distinct from 'number' or coalesce(member->>'shardId','') !~ '^[0-7]$'
   or jsonb_typeof(member->'chunkCount') is distinct from 'number' or coalesce(member->>'chunkCount','') !~ '^[1-9][0-9]{0,3}$' or(member->>'chunkCount')::integer>1000
   or coalesce(member->>'assetId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then raise exception 'corpus candidate persisted member shape differs' using errcode='P0038';end if;
  if octet_length(convert_to(entry.document_id,'UTF8')) not between 1 and 256 then raise exception 'corpus candidate document identity capacity exceeded' using errcode='54000';end if;
  foreach md in array array['documentGeneration','headRevision','assetRevision','sourceBytes','metadataBytes','preparedPayloadBytes','manifestBytes'] loop
   if jsonb_typeof(member->md) is distinct from 'string' or coalesce(member->>md,'') !~ '^[1-9][0-9]{0,18}$' or(member->>md)::numeric>9223372036854775807 then raise exception 'corpus candidate persisted decimal identity differs' using errcode='P0038';end if;
  end loop;
  foreach md in array array['contentVersion','manifestDigest','canonicalMetadataDigest'] loop
   if jsonb_typeof(member->md) is distinct from 'string' or coalesce(member->>md,'') !~ '^sha256:[0-9a-f]{64}$' then raise exception 'corpus candidate persisted member digest differs' using errcode='P0038';end if;
  end loop;
  id:=(member->>'shardId')::integer;
  if id<>public.rag_corpus_build_shard(entry.document_id) then raise exception 'corpus candidate persisted shard assignment differs' using errcode='P0038';end if;
  nd:=nd+1;nc:=nc+(member->>'chunkCount')::integer;doc_counts[id+1]:=doc_counts[id+1]+1;chunk_counts[id+1]:=chunk_counts[id+1]+(member->>'chunkCount')::integer;
  src:=src+(member->>'sourceBytes')::bigint;meta:=meta+(member->>'metadataBytes')::bigint;payload:=payload+(member->>'preparedPayloadBytes')::bigint;manifest:=manifest+(member->>'manifestBytes')::bigint;
  frames:=frames||array[member->>'documentId',member->>'documentGeneration',member->>'headRevision',member->>'assetId',member->>'assetRevision',member->>'contentVersion',member->>'manifestDigest',member->>'canonicalMetadataDigest',member->>'chunkCount',member->>'shardId',member->>'sourceBytes',member->>'metadataBytes',member->>'preparedPayloadBytes',member->>'manifestBytes'];
 end loop;
 md:=public.rag_corpus_build_hash(frames);
 for id in 0..7 loop
  shards:=shards||jsonb_build_array(jsonb_build_object('shardId',id,'documentCount',doc_counts[id+1],'chunkCount',chunk_counts[id+1]));shard_frames:=shard_frames||array[id::text,doc_counts[id+1]::text,chunk_counts[id+1]::text];
 end loop;
 sf:=public.rag_corpus_build_hash(array['corpus-build/source/v1',p_tenant,p_corpus,b.config_head_version::text,b.config_revision::text,b.config_digest,b.index_fingerprint,md]);
 ld:=public.rag_corpus_build_hash(array['corpus-build/layout/v1','sha256-docid/v1','8',b.embedding_json->>'provider',b.embedding_json->>'model',b.embedding_json->>'revision','768',b.embedding_json->>'indexSchema',b.index_fingerprint,md]||shard_frames);
 sd:=public.rag_corpus_build_hash(array['corpus-build/snapshot/v1',p_tenant,p_corpus,b.config_head_version::text,b.config_revision::text,b.config_digest,b.index_fingerprint,md,sf,ld,nd::text,nc::text,src::text,meta::text,payload::text,manifest::text]);
 if(md,sf,ld,sd,nd,nc,src,meta,payload,manifest,shards) is distinct from(b.member_digest,b.source_fingerprint,b.layout_digest,b.snapshot_digest,b.document_count,b.chunk_count,b.source_bytes,b.metadata_bytes,b.prepared_payload_bytes,b.manifest_bytes,b.shards_json) then
  raise exception 'corpus candidate persisted snapshot digest or byte/count evidence differs' using errcode='P0038';end if;
 select * into plan from public.corpus_shard_attempts where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,b.request_id,r.build_fence);
 if not found or not plan.plan_sealed or plan.plan_digest<>r.plan_digest or(plan.member_digest,plan.source_fingerprint,plan.layout_digest,plan.snapshot_digest,plan.document_count,plan.chunk_count)
  is distinct from(md,sf,ld,sd,nd,nc) or(select count(*) from public.corpus_shard_intents where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,b.request_id,r.build_fence))<>8 then
  raise exception 'corpus candidate persisted plan incomplete' using errcode='P0038';end if;
 n:=0;
 for shard in select * from public.corpus_shard_intents where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,b.request_id,r.build_fence) order by shard_id loop
  if shard.document_count<>doc_counts[shard.shard_id+1] or shard.chunk_count<>chunk_counts[shard.shard_id+1]
   or shard.input_digest is distinct from public.rag_corpus_shard_input_digest(b.request_id,p_tenant,p_corpus,shard.shard_id) then raise exception 'corpus candidate persisted shard input differs' using errcode='P0038';end if;
  if shard.chunk_count>0 then
   n:=n+1;if not exists(select 1 from public.corpus_publication_root_shards rs where rs.root_id=p_root and rs.shard_id=shard.shard_id and rs.input_digest=shard.input_digest and rs.row_count=shard.chunk_count) then raise exception 'corpus candidate persisted root shard differs' using errcode='P0038';end if;
  elsif exists(select 1 from public.corpus_publication_root_shards rs where rs.root_id=p_root and rs.shard_id=shard.shard_id) then raise exception 'corpus candidate empty shard has a root resource' using errcode='P0038';end if;
 end loop;
 if(select count(*) from public.corpus_publication_root_shards where root_id=p_root)<>n then raise exception 'corpus candidate root shard set incomplete' using errcode='P0038';end if;
 for provider in select seals.* from public.corpus_publication_root_shards rs join public.corpus_provider_trusted_seals seals on seals.seal_attempt_id=rs.seal_attempt_id where rs.root_id=p_root order by rs.shard_id,seals.provider loop
  select * into journal from public.corpus_provider_operations where operation_id=provider.operation_id;
  if not found or journal.last_sequence<1 or provider.event_count<1
   or(select count(*) from public.corpus_provider_steps s where s.operation_id=journal.operation_id)<>journal.last_sequence
   or(select min(s.sequence) from public.corpus_provider_steps s where s.operation_id=journal.operation_id)<>1
   or(select max(s.sequence) from public.corpus_provider_steps s where s.operation_id=journal.operation_id)<>journal.last_sequence
   or(select coalesce(sum(s.row_count),0) from public.corpus_provider_steps s where s.operation_id=journal.operation_id and s.kind='insert')<>journal.acknowledged_rows
   or(select count(*) from public.corpus_trusted_seal_events e where(e.seal_attempt_id,e.provider)=(provider.seal_attempt_id,provider.provider))<>provider.event_count
   or(select min(e.sequence) from public.corpus_trusted_seal_events e where(e.seal_attempt_id,e.provider)=(provider.seal_attempt_id,provider.provider))<>1
   or(select max(e.sequence) from public.corpus_trusted_seal_events e where(e.seal_attempt_id,e.provider)=(provider.seal_attempt_id,provider.provider))<>provider.event_count then
   raise exception 'corpus candidate persisted journal or acknowledged event history incomplete' using errcode='P0001';end if;
 end loop;
exception when invalid_text_representation or numeric_value_out_of_range then raise exception 'corpus candidate persisted snapshot encoding differs' using errcode='P0038';
end $$;
create function public.rag_corpus_candidate_view(p_tenant text,p_corpus text,p_actor jsonb,p_trust text[]) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare h public.corpus_publication_heads%rowtype;r public.corpus_publication_roots%rowtype;o public.corpus_publication_operations%rowtype;b public.corpus_build_requests%rowtype;
 entry record;member jsonb;head record;asset record;prepared record;attempt record;allowed boolean;acl text;trust text[];tombstones jsonb:='[]';recipe text;recipe_digest text;tombstone_digest text;frames text[];root jsonb;result jsonb;
begin
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);acl:=public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,false,p_trust);
 select array_agg(value order by ordinal) into trust from unnest(array['trusted','reviewed','external','quarantined']) with ordinality t(value,ordinal) where value=any(p_trust);
 select * into h from public.corpus_publication_heads where(tenant_id,corpus_id)=(p_tenant,p_corpus) for update;
 if not found or h.active_root_id is null then return null;end if;
 select * into r from public.corpus_publication_roots where root_id=h.active_root_id;
 if not found then raise exception 'corpus candidate current root missing' using errcode='P0001';end if;
 select * into o from public.corpus_publication_operations where operation_id=r.operation_id for share;
 perform 1 from public.corpus_trusted_seal_attempts a where a.seal_attempt_id in(select seal_attempt_id from public.corpus_publication_root_shards where root_id=r.root_id) order by a.seal_attempt_id for share;
 perform 1 from public.corpus_provider_trusted_seals s where s.seal_attempt_id in(select seal_attempt_id from public.corpus_publication_root_shards where root_id=r.root_id) order by s.seal_attempt_id,s.provider for share;
 perform 1 from public.corpus_provider_operations j where j.operation_id in(select(provider.value->>'operationId')::uuid from public.corpus_publication_root_shards s cross join lateral jsonb_array_elements(s.providers_json) provider where s.root_id=r.root_id) order by j.operation_id for share;
 select * into b from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,r.request_id) for share;
 perform public.rag_assert_corpus_candidate_snapshot(r.root_id,p_tenant,p_corpus);
 if public.rag_corpus_build_configuration(p_tenant,p_corpus) is distinct from b.knowledge_json then raise exception 'corpus candidate current configuration differs' using errcode='P0039';end if;
 for entry in select document_id,member_json from public.corpus_publication_root_members where root_id=r.root_id order by document_id collate "C" loop
  member:=entry.member_json;allowed:=true;
  select revision,active_generation,revoked into head from public.document_publication_heads where(tenant_id,corpus_id,document_id)=(p_tenant,p_corpus,entry.document_id) for share nowait;
  if not found or head.revoked or(head.active_generation::text,head.revision::text) is distinct from(member->>'documentGeneration',member->>'headRevision') then allowed:=false;end if;
  select id,source_hash,metadata,xmin::text asset_revision into asset from public.document_assets where(tenant_id,corpus_id,external_document_id)=(p_tenant,p_corpus,entry.document_id) for share nowait;
  if not found or(asset.id::text,asset.asset_revision,asset.source_hash) is distinct from(member->>'assetId',member->>'assetRevision',member->>'contentVersion')
   or asset.metadata->>'retrieval_enabled'='false' or coalesce(asset.metadata->>'lifecycle','active')<>'active' or not asset.metadata ? 'source_kind' or asset.metadata->>'persistence_status' is distinct from 'ready'
   or 'sha256:'||encode(sha256(convert_to(asset.metadata::text,'UTF8')),'hex') is distinct from member->>'canonicalMetadataDigest' then allowed:=false;end if;
  select content_version,manifest_digest into prepared from public.document_publication_assets where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,entry.document_id,(member->>'documentGeneration')::bigint) for share nowait;
  if not found or(prepared.content_version,prepared.manifest_digest) is distinct from(member->>'contentVersion',member->>'manifestDigest') then allowed:=false;end if;
  select status,content_version,manifest_digest into attempt from public.document_publication_attempts where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,entry.document_id,(member->>'documentGeneration')::bigint) for share nowait;
  if not found or attempt.status<>'published' or(attempt.content_version,attempt.manifest_digest) is distinct from(member->>'contentVersion',member->>'manifestDigest') then allowed:=false;end if;
  perform 1 from public.document_publication_receipts receipt where(receipt.tenant_id,receipt.corpus_id,receipt.document_id,receipt.generation,receipt.asset_id)=(p_tenant,p_corpus,entry.document_id,(member->>'documentGeneration')::bigint,(member->>'assetId')::uuid) and receipt.manifest_digest=member->>'manifestDigest' for share nowait;
  if not found then allowed:=false;end if;
  if not allowed then
   tombstones:=tombstones||jsonb_build_array(entry.document_id);
   if octet_length(convert_to(tombstones::text,'UTF8'))>262144 then raise exception 'corpus candidate tombstone capacity exceeded' using errcode='54000';end if;
  end if;
 end loop;
 perform public.rag_assert_corpus_root_resources(r.operation_id,true);
 if not exists(select 1 from public.publication_resource_roots registry where registry.id=r.root_id and registry.state='active') then raise exception 'corpus candidate current registry root is not active' using errcode='P0001';end if;
 recipe:=jsonb_build_object('embedding',b.embedding_json,'metadataFields',b.knowledge_json#>'{config,metadata,fields}','defaultFilter',b.knowledge_json#>'{config,metadata,filter}')::text;
 if octet_length(convert_to(recipe,'UTF8'))>49152 then raise exception 'corpus candidate recipe capacity exceeded' using errcode='54000';end if;
 recipe_digest:=public.rag_corpus_build_hash(array['corpus-candidate/recipe/v1',r.root_digest,recipe]);
 select array['corpus-candidate/tombstones/v1',p_tenant,p_corpus,r.root_id::text,jsonb_array_length(tombstones)::text]||coalesce(array_agg(value order by ordinal),'{}'::text[]) into frames from jsonb_array_elements_text(tombstones) with ordinality t(value,ordinal);
 tombstone_digest:=public.rag_corpus_build_hash(frames);
 frames:=array['corpus-candidate/view/v1',p_tenant,p_corpus,p_actor->>'actorId',p_actor->>'accessMode',p_actor->>'role',coalesce(p_actor->>'apiCredentialId','null'),cardinality(trust)::text]||trust||array[h.revision::text,h.visibility_epoch::text,acl,r.root_digest,r.resource_vector_digest,recipe_digest,tombstone_digest,(r.document_count-jsonb_array_length(tombstones))::text];
 root:=public.rag_corpus_root_operation_receipt(o)->'root';
 result:=jsonb_build_object('profile','corpus-candidate-view/v1','tenantId',p_tenant,'corpusId',p_corpus,'actor',p_actor,'trust',to_jsonb(trust),'headRevision',h.revision::text,'visibilityEpoch',h.visibility_epoch::text,'aclFingerprint',acl,'root',root,
 'recipeJson',recipe,'recipeDigest',recipe_digest,'tombstones',tombstones,'tombstoneDigest',tombstone_digest,'allowedDocumentCount',r.document_count-jsonb_array_length(tombstones),'viewDigest',public.rag_corpus_build_hash(frames),'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
 if octet_length(convert_to(result::text,'UTF8'))>393216 then raise exception 'corpus candidate view capacity exceeded' using errcode='54000';end if;
 if acl is distinct from public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,false,p_trust) then raise exception 'corpus candidate view credential expired' using errcode='42501';end if;
 return result;
end $$;
create function public.rag_read_corpus_candidate_view(p_tenant text,p_corpus text,p_actor jsonb,p_trust text[]) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin return public.rag_corpus_candidate_view(p_tenant,p_corpus,p_actor,p_trust);end $$;
create function public.rag_acquire_corpus_candidate_reader_pin(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_actor jsonb,p_trust text[],p_view jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare view jsonb;pin public.corpus_candidate_reader_pins%rowtype;ids uuid[];state text;
begin
 if p_pin is null or p_secret is null or jsonb_typeof(p_view) is distinct from 'object' or octet_length(convert_to(p_view::text,'UTF8'))>393216 then raise exception 'invalid corpus candidate pin input' using errcode='22023';end if;
 view:=public.rag_corpus_candidate_view(p_tenant,p_corpus,p_actor,p_trust);
 if view is null or view is distinct from p_view then raise exception 'corpus candidate pin requires exact current view' using errcode='P0001';end if;
 select array_agg((provider.value->>'resourceReferenceId')::uuid order by provider.value->>'provider',provider.value->>'backendId',provider.value->>'resourceId') into ids
 from jsonb_array_elements(view->'root'->'shards') shard cross join lateral jsonb_array_elements(shard.value->'providers') provider;
 if cardinality(ids) not between 2 and 16 or cardinality(ids)<>(select count(distinct x) from unnest(ids) x) then raise exception 'corpus candidate whole resource vector invalid' using errcode='P0001';end if;
 select * into pin from public.corpus_candidate_reader_pins where pin_id=p_pin;
 if found then
  if pin.secret_hash<>sha256(uuid_send(p_secret)) or(pin.tenant_id,pin.corpus_id,pin.actor_json,pin.view_json) is distinct from(p_tenant,p_corpus,p_actor,p_view) then raise exception 'corpus candidate pin replay differs' using errcode='P0001';end if;
  select p.state into state from public.publication_resource_pins p where p.pin_id=p_pin for update;
  if state<>'active' then raise exception 'corpus candidate pin cannot reopen' using errcode='P0001';end if;return public.rag_corpus_candidate_reader_pin_receipt(pin);
 end if;
 perform public.rag_insert_publication_resource_pin(p_pin,'reader',p_tenant,p_corpus,ids,p_view);
 insert into public.corpus_candidate_reader_pins(pin_id,secret_hash,tenant_id,corpus_id,root_id,head_revision,visibility_epoch,actor_json,trust_json,acl_fingerprint,view_json,view_digest,resource_vector_digest)
 values(p_pin,sha256(uuid_send(p_secret)),p_tenant,p_corpus,(view->'root'->>'rootId')::uuid,(view->>'headRevision')::bigint,(view->>'visibilityEpoch')::bigint,p_actor,view->'trust',view->>'aclFingerprint',view,view->>'viewDigest',view->'root'->>'resourceVectorDigest') returning * into pin;
 if view->>'aclFingerprint' is distinct from public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,false,p_trust) then raise exception 'corpus candidate pin credential expired' using errcode='42501';end if;
 return public.rag_corpus_candidate_reader_pin_receipt(pin);
end $$;
create function public.rag_read_corpus_candidate_reader_pin(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_current boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.corpus_candidate_reader_pins%rowtype;view jsonb;trust text[];state text;
begin
 if p_pin is null or p_secret is null or p_current is null then raise exception 'invalid corpus candidate pin read' using errcode='22023';end if;
 select * into pin from public.corpus_candidate_reader_pins where pin_id=p_pin and(tenant_id,corpus_id)=(p_tenant,p_corpus);
 if not found or pin.secret_hash<>sha256(uuid_send(p_secret)) then raise exception 'corpus candidate pin unavailable' using errcode='P0002';end if;
 if p_current then
  select array_agg(value order by ordinal) into trust from jsonb_array_elements_text(pin.trust_json) with ordinality t(value,ordinal);
  view:=public.rag_corpus_candidate_view(p_tenant,p_corpus,pin.actor_json,trust);
  if view is null or view is distinct from pin.view_json then raise exception 'corpus candidate pin no longer current' using errcode='P0001';end if;
  select p.state into state from public.publication_resource_pins p where p.pin_id=p_pin for update;
  if state<>'active' then raise exception 'corpus candidate pin is not active' using errcode='P0001';end if;
 end if;return public.rag_corpus_candidate_reader_pin_receipt(pin);
end $$;
create function public.rag_finish_corpus_candidate_reader_pin(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_settled boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.corpus_candidate_reader_pins%rowtype;
begin
 if p_pin is null or p_secret is null or p_settled is null then raise exception 'invalid corpus candidate pin finish' using errcode='22023';end if;
 select * into pin from public.corpus_candidate_reader_pins where pin_id=p_pin and(tenant_id,corpus_id)=(p_tenant,p_corpus);
 if not found or pin.secret_hash<>sha256(uuid_send(p_secret)) then raise exception 'corpus candidate pin unavailable' using errcode='P0002';end if;
 perform public.rag_corpus_candidate_reader_pin_receipt(pin);
 perform public.rag_finish_publication_resource_pin_before_corpus_root_guard(p_pin,'reader',p_tenant,p_corpus,p_settled);return public.rag_corpus_candidate_reader_pin_receipt(pin);
end $$;
-- Preserve the wrapper ACL/OID. Only the secret ports may settle managed pins.
create or replace function public.rag_finish_publication_resource_pin(p_pin uuid,p_kind text,p_tenant text,p_corpus text,p_settled boolean) returns jsonb
language plpgsql set search_path=pg_catalog as $$
begin
 if p_kind='reader' then perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);end if;
 if exists(select 1 from public.corpus_publication_reader_pins where pin_id=p_pin) or exists(select 1 from public.corpus_candidate_reader_pins where pin_id=p_pin) then raise exception 'managed corpus reader pin requires secret finish' using errcode='42501';end if;
 return public.rag_finish_publication_resource_pin_before_corpus_root_guard(p_pin,p_kind,p_tenant,p_corpus,p_settled);
end $$;
create function public.rag_read_corpus_candidate_chunks(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_candidates jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.corpus_candidate_reader_pins%rowtype;item jsonb;seen text[]:='{}';request_frames text[];projection_frames text[];receipt_frames text[];request_digest text;
 view jsonb;recipe jsonb;member jsonb;binding jsonb;proof_cache jsonb:='{}';proof jsonb;proof_bytes bigint:=0;sizes record;asset record;m record;e record;attempt record;es record;
 root jsonb;m_json jsonb;e_json jsonb;source jsonb;source_created text;c record;descriptor jsonb;metadata jsonb;vector bytea;descriptor_digest text;logical_id text;prepared_config jsonb;
 ordinal integer:=0;count_chunks integer;j integer;i integer;row_json jsonb;rows jsonb:='[]';result jsonb;member_text text;source_text text;payload_text text;projection_digest text;
begin
 -- Raw cardinality and uniqueness precede pin locks or any canonical payload read.
 if p_pin is null or p_secret is null or jsonb_typeof(p_candidates) is distinct from 'array' then raise exception 'invalid corpus candidate batch' using errcode='22023';end if;
 if jsonb_array_length(p_candidates) not between 1 and 64 or octet_length(convert_to(p_candidates::text,'UTF8'))>65536 then raise exception 'corpus candidate request capacity exceeded' using errcode='54000';end if;
 for item in select value from jsonb_array_elements(p_candidates) loop
  if jsonb_typeof(item) is distinct from 'object' or item-'provider'-'shardId'-'physicalGeneration'-'documentId'-'documentGeneration'-'chunkIndex'-'logicalChunkId'-'rowDigest'<>'{}'::jsonb
   or not item ?& array['provider','shardId','physicalGeneration','documentId','documentGeneration','chunkIndex','logicalChunkId','rowDigest']
   or jsonb_typeof(item->'provider') is distinct from 'string' or coalesce(item->>'provider','') not in('milvus','elasticsearch')
   or jsonb_typeof(item->'shardId') is distinct from 'number' or coalesce(item->>'shardId','') !~ '^[0-7]$'
   or jsonb_typeof(item->'physicalGeneration') is distinct from 'string' or coalesce(item->>'physicalGeneration','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   or jsonb_typeof(item->'documentId') is distinct from 'string' or octet_length(convert_to(item->>'documentId','UTF8')) not between 1 and 256 or item->>'documentId'<>btrim(item->>'documentId') or item->>'documentId' ~ '[[:cntrl:]]'
   or jsonb_typeof(item->'documentGeneration') is distinct from 'string' or coalesce(item->>'documentGeneration','') !~ '^[1-9][0-9]{0,15}$' or(item->>'documentGeneration')::numeric>9007199254740991
   or jsonb_typeof(item->'chunkIndex') is distinct from 'number' or coalesce(item->>'chunkIndex','') !~ '^(0|[1-9][0-9]{0,2})$'
   or jsonb_typeof(item->'logicalChunkId') is distinct from 'string' or coalesce(item->>'logicalChunkId','') !~ '^pub:[0-9a-f]{64}$'
   or jsonb_typeof(item->'rowDigest') is distinct from 'string' or coalesce(item->>'rowDigest','') !~ '^sha256:[0-9a-f]{64}$' then raise exception 'invalid closed corpus candidate identity' using errcode='22023';end if;
  if item->>'logicalChunkId'=any(seen) then raise exception 'duplicate corpus candidate logical identity' using errcode='22023';end if;seen:=array_append(seen,item->>'logicalChunkId');
 end loop;
 perform public.rag_read_corpus_candidate_reader_pin(p_pin,p_secret,p_tenant,p_corpus,true);
 select * into pin from public.corpus_candidate_reader_pins where pin_id=p_pin;
 view:=pin.view_json;recipe:=(view->>'recipeJson')::jsonb;
 request_frames:=array['corpus-candidate/request/v1',pin.view_digest,jsonb_array_length(p_candidates)::text];
 for item in select value from jsonb_array_elements(p_candidates) loop request_frames:=request_frames||array[item->>'provider',item->>'shardId',item->>'physicalGeneration',item->>'documentId',item->>'documentGeneration',item->>'chunkIndex',item->>'logicalChunkId',item->>'rowDigest'];end loop;
 request_digest:=public.rag_corpus_build_hash(request_frames);
 receipt_frames:=array['corpus-candidate/page/v1',p_pin::text,pin.root_id::text,pin.head_revision::text,pin.visibility_epoch::text,pin.view_digest,request_digest,jsonb_array_length(p_candidates)::text];
 for item in select value from jsonb_array_elements(p_candidates) loop
  if view->'tombstones' ? (item->>'documentId') then raise exception 'corpus candidate document is a current tombstone' using errcode='P0001';end if;
  select member_json into member from public.corpus_publication_root_members where(root_id,document_id)=(pin.root_id,item->>'documentId');
  if not found or(member->>'documentGeneration',member->>'shardId') is distinct from(item->>'documentGeneration',item->>'shardId') or(item->>'chunkIndex')::integer>=(member->>'chunkCount')::integer then raise exception 'corpus candidate is outside the immutable root member' using errcode='P0001';end if;
  select jsonb_build_object('physicalGeneration',physical_generation::text,'providers',providers_json) into binding from public.corpus_publication_root_shards where(root_id,shard_id)=(pin.root_id,(item->>'shardId')::integer);
  if not found or binding->>'physicalGeneration' is distinct from item->>'physicalGeneration' or not exists(select 1 from jsonb_array_elements(binding->'providers') provider where provider.value->>'provider'=item->>'provider') then raise exception 'corpus candidate physical shard binding differs' using errcode='P0001';end if;
  proof:=proof_cache->(item->>'documentId');
  if proof is null then
   -- Inspect lengths through complete document PKs before loading bounded proof.
   select octet_length(source_identity_bytes) identity_size,octet_length(convert_to(manifest_json,'UTF8')) manifest_size into sizes from public.document_publication_assets
    where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint);
   if not found or sizes.manifest_size>262144 then raise exception 'corpus candidate prepared manifest unavailable or oversized' using errcode='P0038';end if;
   proof_bytes:=proof_bytes+sizes.identity_size+sizes.manifest_size;
   select provider_manifest_json,provider_manifest_digest,manifest_digest,resource_name,resource_id,verification_profile into m from public.document_publication_provider_seals
    where(tenant_id,corpus_id,document_id,generation,provider)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint,'milvus');
   if not found then raise exception 'corpus candidate Milvus proof missing' using errcode='P0038';end if;
   select provider_manifest_json,provider_manifest_digest,manifest_digest,resource_name,resource_id,verification_profile into e from public.document_publication_provider_seals
    where(tenant_id,corpus_id,document_id,generation,provider)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint,'elasticsearch');
   if not found then raise exception 'corpus candidate Elasticsearch proof missing' using errcode='P0038';end if;
   proof_bytes:=proof_bytes+octet_length(convert_to(m.provider_manifest_json,'UTF8'))+octet_length(convert_to(e.provider_manifest_json,'UTF8'));
   if proof_bytes>16777216 or octet_length(convert_to(m.provider_manifest_json,'UTF8'))>4194304 or octet_length(convert_to(e.provider_manifest_json,'UTF8'))>4194304 then raise exception 'corpus candidate selected document proof capacity exceeded' using errcode='54000';end if;
   select manifest_json,manifest_digest,source_identity_bytes,created_at into asset from public.document_publication_assets where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint);
   if not found or asset.manifest_digest is distinct from member->>'manifestDigest' or asset.manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(asset.manifest_json,'UTF8')),'hex')
    or member->>'contentVersion' is distinct from 'sha256:'||encode(sha256(asset.source_identity_bytes),'hex') then raise exception 'corpus candidate immutable source identity differs' using errcode='P0038';end if;
   root:=asset.manifest_json::jsonb;count_chunks:=(member->>'chunkCount')::integer;
   if root->>'profile' is distinct from 'rag-publication-asset/v1' or(root->>'tenantId',root->>'corpusId',root->>'documentId',root->>'contentVersion',root#>>'{source,identityDigest}')
     is distinct from(p_tenant,p_corpus,member->>'documentId',member->>'contentVersion',member->>'contentVersion')
    or jsonb_typeof(root->'chunks') is distinct from 'array' or jsonb_array_length(root->'chunks')<>count_chunks
    or regexp_replace(root#>>'{embedding,model}',':latest$','') is distinct from regexp_replace(recipe#>>'{embedding,model}',':latest$','')
    or(root#>>'{embedding,revision}',root#>>'{embedding,dimension}',root#>>'{embedding,indexSchema}') is distinct from(recipe#>>'{embedding,revision}','768',recipe#>>'{embedding,indexSchema}')
    or(m.manifest_digest,e.manifest_digest) is distinct from(asset.manifest_digest,asset.manifest_digest)
    or m.provider_manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(m.provider_manifest_json,'UTF8')),'hex') or e.provider_manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(e.provider_manifest_json,'UTF8')),'hex')
    or(m.verification_profile,e.verification_profile) is distinct from('milvus-exclusive-strong-v1'::text,'elasticsearch-write-block-pit-v1'::text) then raise exception 'corpus candidate prepared/provider manifest identity differs' using errcode='P0038';end if;
   select status,physical_collection,content_version,manifest_digest into attempt from public.document_publication_attempts where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint);
   select state,index_name,index_uuid,content_version,manifest_digest,physical_collection into es from public.elasticsearch_publication_operations where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint);
   if not found or attempt.status is distinct from 'published' or m.resource_name is distinct from attempt.physical_collection or es.state<>'bound'
    or(es.index_name,es.index_uuid,es.content_version,es.manifest_digest,es.physical_collection) is distinct from(e.resource_name,e.resource_id,member->>'contentVersion',member->>'manifestDigest',attempt.physical_collection) then raise exception 'corpus candidate legacy provider index mapping differs' using errcode='P0038';end if;
   m_json:=m.provider_manifest_json::jsonb;e_json:=e.provider_manifest_json::jsonb;
   if jsonb_typeof(m_json) is distinct from 'array' or jsonb_typeof(e_json) is distinct from 'array' or jsonb_array_length(m_json)<>count_chunks or jsonb_array_length(e_json)<>count_chunks then raise exception 'corpus candidate provider manifest count differs' using errcode='P0038';end if;
   for i in 0..count_chunks-1 loop
    if root->'chunks'->i->>'chunkIndex' is distinct from i::text or(m_json->i->>'chunkIndex',e_json->i->>'chunkIndex') is distinct from(i::text,i::text)
     or coalesce(root->'chunks'->i->>'descriptorDigest','') !~ '^sha256:[0-9a-f]{64}$' or coalesce(m_json->i->>'chunkId','') !~ '^pub:[0-9a-f]{64}$'
     or e_json->i->>'chunkId' is distinct from m_json->i->>'chunkId' or(m_json->i->>'descriptorDigest',e_json->i->>'descriptorDigest') is distinct from(root->'chunks'->i->>'descriptorDigest',root->'chunks'->i->>'descriptorDigest') then raise exception 'corpus candidate legacy logical/descriptor mapping differs' using errcode='P0038';end if;
   end loop;
   source:=jsonb_build_object('originalName',root#>'{source,originalName}','sourceKind',root#>'{source,sourceKind}','documentMetadata',coalesce(root#>'{source,documentMetadata}','{}'::jsonb));
   if jsonb_typeof(source->'originalName') is distinct from 'string' or octet_length(convert_to(source->>'originalName','UTF8')) not between 1 and 512 or jsonb_typeof(source->'sourceKind') is distinct from 'string' or octet_length(convert_to(source->>'sourceKind','UTF8')) not between 1 and 64
    or jsonb_typeof(source->'documentMetadata') is distinct from 'object' or octet_length(convert_to((source->'documentMetadata')::text,'UTF8'))>8192 then raise exception 'corpus candidate source projection differs' using errcode='P0038';end if;
   source_created:=to_char(asset.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
   proof:=jsonb_build_object('manifest',root,'milvus',m_json,'elasticsearch',e_json,'source',source,'createdAt',source_created);proof_cache:=jsonb_set(proof_cache,array[item->>'documentId'],proof);
  end if;
  j:=(item->>'chunkIndex')::integer;root:=proof->'manifest';m_json:=proof->'milvus';e_json:=proof->'elasticsearch';source:=proof->'source';source_created:=proof->>'createdAt';
  -- This complete chunk PK reads exactly the requested immutable item. No sibling
  -- chunk scan, provider payload or old all-document reader is used.
  select chunk_index,payload into c from public.document_publication_asset_chunks where(tenant_id,corpus_id,document_id,generation,chunk_index)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint,j);
  if not found then raise exception 'corpus candidate canonical chunk missing' using errcode='P0038';end if;
  if octet_length(convert_to(c.payload::text,'UTF8'))>262144 then raise exception 'corpus candidate canonical payload capacity exceeded' using errcode='54000';end if;
  descriptor_digest:=root->'chunks'->j->>'descriptorDigest';logical_id:=m_json->j->>'chunkId';
  if c.payload-'chunkIndex'-'content'-'embeddingBase64'-'metadataJson'-'descriptorJson'<>'{}'::jsonb or not c.payload ?& array['chunkIndex','content','embeddingBase64','metadataJson','descriptorJson']
   or c.payload->'chunkIndex' is distinct from to_jsonb(j) or descriptor_digest is distinct from 'sha256:'||encode(sha256(convert_to(c.payload->>'descriptorJson','UTF8')),'hex')
   or logical_id is distinct from item->>'logicalChunkId' or e_json->j->>'chunkId' is distinct from logical_id then raise exception 'corpus candidate canonical logical chunk binding differs' using errcode='P0038';end if;
  descriptor:=(c.payload->>'descriptorJson')::jsonb;metadata:=(c.payload->>'metadataJson')::jsonb;
  if jsonb_typeof(c.payload->'embeddingBase64') is distinct from 'string' or octet_length(c.payload->>'embeddingBase64')<>4096 or coalesce(c.payload->>'embeddingBase64','') !~ '^[A-Za-z0-9+/]+$' then raise exception 'corpus candidate canonical embedding encoding differs' using errcode='P0038';end if;
  vector:=decode(c.payload->>'embeddingBase64','base64');
  if jsonb_typeof(descriptor) is distinct from 'object' or descriptor-'chunkIndex'-'trustLevel'-'source'-'page'-'contentDigest'-'embeddingDigest'-'metadataDigest'-'startOffset'-'endOffset'<>'{}'::jsonb
   or not descriptor ?& array['chunkIndex','trustLevel','source','page','contentDigest','embeddingDigest','metadataDigest'] or descriptor->'chunkIndex' is distinct from to_jsonb(j)
   or not(pin.trust_json ? (descriptor->>'trustLevel')) or coalesce(descriptor->>'trustLevel','') not in('trusted','reviewed','external','quarantined')
   or jsonb_typeof(c.payload->'content') is distinct from 'string' or octet_length(convert_to(c.payload->>'content','UTF8')) not between 1 and 65000 or btrim(c.payload->>'content')=''
   or jsonb_typeof(metadata) is distinct from 'object' or descriptor->>'contentDigest' is distinct from 'sha256:'||encode(sha256(convert_to(c.payload->>'content','UTF8')),'hex')
   or descriptor->>'metadataDigest' is distinct from 'sha256:'||encode(sha256(convert_to(c.payload->>'metadataJson','UTF8')),'hex') or descriptor->>'embeddingDigest' is distinct from 'sha256:'||encode(sha256(vector),'hex') or octet_length(vector)<>3072 then raise exception 'corpus candidate canonical payload/trust digest differs' using errcode='P0038';end if;
  if descriptor->'source'<>'null'::jsonb and(jsonb_typeof(descriptor->'source') is distinct from 'string' or octet_length(convert_to(descriptor->>'source','UTF8')) not between 1 and 8000 or descriptor->>'source'<>btrim(descriptor->>'source') or descriptor->>'source' ~ '[[:cntrl:]]') then raise exception 'corpus candidate canonical source field differs' using errcode='P0038';end if;
  if descriptor->'page'<>'null'::jsonb and(jsonb_typeof(descriptor->'page') is distinct from 'number' or coalesce(descriptor->>'page','') !~ '^(0|[1-9][0-9]{0,15})$' or(descriptor->>'page')::numeric>9007199254740991) then raise exception 'corpus candidate canonical page differs' using errcode='P0038';end if;
  if descriptor ? 'startOffset' or descriptor ? 'endOffset' then
   if not descriptor ?& array['startOffset','endOffset'] or jsonb_typeof(descriptor->'startOffset') is distinct from 'number' or jsonb_typeof(descriptor->'endOffset') is distinct from 'number'
    or coalesce(descriptor->>'startOffset','') !~ '^(0|[1-9][0-9]{0,15})$' or coalesce(descriptor->>'endOffset','') !~ '^(0|[1-9][0-9]{0,15})$'
    or(descriptor->>'endOffset')::numeric>9007199254740991 or(descriptor->>'startOffset')::numeric>(descriptor->>'endOffset')::numeric then raise exception 'corpus candidate canonical offsets differ' using errcode='P0038';end if;
  end if;
  prepared_config:=metadata->'knowledgeConfig';
  if jsonb_typeof(prepared_config) is distinct from 'object' or prepared_config->>'source' is distinct from 'active' or jsonb_typeof(prepared_config->'revision') is distinct from 'string'
   or coalesce(prepared_config->>'revision','') !~ '^[1-9][0-9]{0,18}$' or(prepared_config->>'revision')::numeric>9223372036854775807 or prepared_config->>'indexFingerprint' is distinct from view->'root'->>'indexFingerprint'
   or not exists(select 1 from public.knowledge_base_config_revisions revision where(revision.tenant_id,revision.corpus_id,revision.revision)=(p_tenant,p_corpus,(prepared_config->>'revision')::bigint) and revision.config_digest=prepared_config->>'configDigest' and revision.index_fingerprint=prepared_config->>'indexFingerprint') then raise exception 'corpus candidate canonical configuration provenance differs' using errcode='P0038';end if;
  for i in 0..767 loop if(get_byte(vector,i*4+3)&127)=127 and(get_byte(vector,i*4+2)&128)=128 then raise exception 'corpus candidate non-finite canonical embedding' using errcode='P0038';end if;end loop;
  member_text:=member::text;source_text:=source::text;payload_text:=c.payload::text;
  projection_frames:=array['corpus-candidate/projection/v1',pin.view_digest,p_pin::text,ordinal::text,item->>'provider',item->>'shardId',item->>'physicalGeneration',item->>'documentId',item->>'documentGeneration',item->>'chunkIndex',item->>'logicalChunkId',item->>'rowDigest',member_text,source_text,source_created,payload_text,descriptor_digest,logical_id];
  projection_digest:=public.rag_corpus_build_hash(projection_frames);receipt_frames:=receipt_frames||projection_digest;
  row_json:=jsonb_build_object('ordinal',ordinal,'candidate',item,'memberJson',member_text,'sourceJson',source_text,'sourceCreatedAt',source_created,'payloadJson',payload_text,'sourceDescriptorDigest',descriptor_digest,'logicalChunkId',logical_id,'projectionDigest',projection_digest);
  if octet_length(convert_to(row_json::text,'UTF8'))>786432 then raise exception 'corpus candidate projection capacity exceeded' using errcode='54000';end if;
  result:=jsonb_build_object('profile','corpus-candidate-page/v1','pinId',p_pin::text,'rootId',pin.root_id::text,'headRevision',pin.head_revision::text,'visibilityEpoch',pin.visibility_epoch::text,'viewDigest',pin.view_digest,'requestDigest',request_digest,'rows',rows||jsonb_build_array(row_json),'receiptDigest',public.rag_corpus_build_hash(receipt_frames),'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
  if octet_length(convert_to(result::text,'UTF8'))>1048576 then raise exception 'corpus candidate page capacity exceeded' using errcode='54000';end if;
  rows:=rows||jsonb_build_array(row_json);ordinal:=ordinal+1;
 end loop;
 result:=jsonb_build_object('profile','corpus-candidate-page/v1','pinId',p_pin::text,'rootId',pin.root_id::text,'headRevision',pin.head_revision::text,'visibilityEpoch',pin.visibility_epoch::text,'viewDigest',pin.view_digest,'requestDigest',request_digest,'rows',rows,'receiptDigest',public.rag_corpus_build_hash(receipt_frames),'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
 if octet_length(convert_to(result::text,'UTF8'))>1048576 then raise exception 'corpus candidate response capacity exceeded' using errcode='54000';end if;
 perform public.rag_assert_corpus_root_actor(pin.actor_json,p_tenant,p_corpus,false,array(select jsonb_array_elements_text(pin.trust_json)));return result;
exception when invalid_text_representation or numeric_value_out_of_range then raise exception 'corpus candidate canonical evidence encoding differs' using errcode='P0038';
end $$;
revoke all on function public.rag_assert_corpus_candidate_snapshot(uuid,text,text),public.rag_corpus_candidate_view(text,text,jsonb,text[]),public.rag_corpus_candidate_reader_pin_receipt(public.corpus_candidate_reader_pins),public.rag_keep_corpus_candidate_reader_pin(),
 public.rag_read_corpus_candidate_view(text,text,jsonb,text[]),public.rag_acquire_corpus_candidate_reader_pin(uuid,uuid,text,text,jsonb,text[],jsonb),public.rag_read_corpus_candidate_reader_pin(uuid,uuid,text,text,boolean),public.rag_finish_corpus_candidate_reader_pin(uuid,uuid,text,text,boolean),public.rag_read_corpus_candidate_chunks(uuid,uuid,text,text,jsonb) from public;


