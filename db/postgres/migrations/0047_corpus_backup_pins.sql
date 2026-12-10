-- Managed whole-root backup admission. No archive or physical deletion is issued.
create table public.corpus_backup_pins (
 pin_id uuid primary key references public.publication_resource_pins(pin_id),
 secret_hash bytea not null check(octet_length(secret_hash)=32),tenant_id text not null,corpus_id text not null,
 actor_json jsonb not null,inventory_json jsonb not null,created_at timestamptz not null default clock_timestamp(),
 foreign key(tenant_id,corpus_id) references public.corpora(tenant_id,id),
 check(jsonb_typeof(actor_json)='object' and octet_length(actor_json::text)<=4096),
 check(jsonb_typeof(inventory_json)='object' and octet_length(convert_to(inventory_json::text,'UTF8'))<=2097152)
);
revoke all on public.corpus_backup_pins from public;
-- Retained sessions outlive a single run; scope FK checks must not scan history.
create index corpus_backup_pin_scope on public.corpus_backup_pins(tenant_id,corpus_id);

create function public.rag_keep_corpus_backup_pin() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin raise exception 'corpus backup identity is immutable' using errcode='23514';end $$;
create trigger corpus_backup_pin_identity before update or delete on public.corpus_backup_pins
 for each row execute function public.rag_keep_corpus_backup_pin();

create function public.rag_corpus_backup_inventory_digest(p_pin uuid,p_tenant text,p_corpus text,p_roots jsonb,p_resources jsonb) returns text
language plpgsql immutable set search_path=pg_catalog as $$
declare root jsonb;resource jsonb;frames text[];projection text[];item jsonb;
begin
 if jsonb_typeof(p_roots) is distinct from 'array' or jsonb_typeof(p_resources) is distinct from 'array' then raise exception 'invalid corpus backup inventory' using errcode='22023';end if;
 if jsonb_array_length(p_roots) not between 1 and 32 or jsonb_array_length(p_resources) not between 2 and 512
  or octet_length(convert_to(jsonb_build_array(p_roots,p_resources)::text,'UTF8'))>2095104 then raise exception 'corpus backup inventory capacity exceeded' using errcode='54000';end if;
 frames:=array['corpus-backup/inventory/v1',p_pin::text,p_tenant,p_corpus,jsonb_array_length(p_roots)::text,jsonb_array_length(p_resources)::text];
 for root in select value from jsonb_array_elements(p_roots) loop
  projection:=array['corpus-backup/root/v1',root->>'rootId',root->>'generation',root->>'state',root->>'rootDigest',root->>'resourceVectorDigest',jsonb_array_length(root->'resourceReferenceIds')::text];
  for item in select value from jsonb_array_elements(root->'resourceReferenceIds') loop projection:=array_append(projection,item#>>'{}');end loop;
  frames:=array_append(frames,public.rag_corpus_build_hash(projection));
 end loop;
 for resource in select value from jsonb_array_elements(p_resources) loop
  frames:=array_append(frames,public.rag_corpus_build_hash(array['corpus-backup/resource/v1',resource->>'provider',resource->>'shardId',resource->>'physicalGeneration',resource->>'resourceReferenceId',resource->>'resourceEpoch',resource->>'sealAttemptId',resource->>'operationId',resource->>'backendId',resource->>'backendIdentity',resource->>'resourceId',resource->>'resourceName',resource->>'rowCount',resource->>'manifestDigest',resource->>'sealDigest',resource->>'schemaDigest',resource->>'bindingJson']));
 end loop;
 return public.rag_corpus_build_hash(frames);
end $$;

-- A selector is private and used only to revalidate a session's frozen roots.
-- A new public acquisition always passes NULL and inventories the whole scope.
create function public.rag_corpus_backup_inventory(p_pin uuid,p_tenant text,p_corpus text,p_roots uuid[]) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare selected uuid[];root_row record;resource_row record;v_roots jsonb:='[]';v_resources jsonb;refs jsonb;result jsonb;digest text;n integer;
begin
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'corpus backup admission requires read committed' using errcode='55000';end if;
 if p_roots is not null and(cardinality(p_roots) not between 1 and 32 or array_position(p_roots,null) is not null or cardinality(p_roots)<>(select count(distinct id) from unnest(p_roots) id)) then raise exception 'corpus backup root selector capacity invalid' using errcode='54000';end if;
 select array_agg(x.id order by x.generation,x.id),count(*) into selected,n from public.publication_resource_roots x
  where(x.tenant_id,x.corpus_id,x.root_kind)=(p_tenant,p_corpus,'corpus') and x.state in('active','retained') and(p_roots is null or x.id=any(p_roots));
 if n>32 then raise exception 'corpus backup root capacity exceeded' using errcode='54000';end if;
 if n=0 then raise exception 'corpus backup committed roots unavailable' using errcode='P0002';end if;
 if p_roots is not null and n<>cardinality(p_roots) then raise exception 'corpus backup frozen root unavailable' using errcode='P0001';end if;
 if exists(select 1 from public.publication_resource_roots x where x.id=any(selected) and(not x.sealed or x.root_key<>'corpus-candidate/v1' or not exists(select 1 from public.corpus_publication_roots r where r.root_id=x.id and(r.tenant_id,r.corpus_id)=(p_tenant,p_corpus))))
  or exists(select 1 from public.corpus_publication_roots r join public.publication_resource_roots x on x.id=r.root_id where(r.tenant_id,r.corpus_id)=(p_tenant,p_corpus) and x.state in('active','retained') and(x.tenant_id,x.corpus_id,x.root_kind,x.root_key) is distinct from(p_tenant,p_corpus,'corpus'::text,'corpus-candidate/v1'::text)) then
  raise exception 'corpus backup unmanaged or incomplete root registry' using errcode='P0001';end if;
 if p_roots is null and not exists(select 1 from public.corpus_publication_heads h join public.publication_resource_roots x on x.id=h.active_root_id where(h.tenant_id,h.corpus_id)=(p_tenant,p_corpus) and x.id=any(selected) and x.state='active') then raise exception 'corpus backup active head is not protected' using errcode='P0001';end if;
 -- Root and journal authority for every root precedes any physical-resource lock.
 for root_row in select * from public.corpus_publication_roots where root_id=any(selected) order by generation,root_id for share loop
  perform public.rag_assert_corpus_backup_root(root_row.root_id);
 end loop;
 select count(distinct m.resource_id) into n from public.publication_resource_root_members m where m.root_id=any(selected);
 if n not between 2 and 512 then raise exception 'corpus backup resource capacity exceeded' using errcode='54000';end if;
 for resource_row in select r.* from public.publication_resources r where r.id in(select m.resource_id from public.publication_resource_root_members m where m.root_id=any(selected))
  -- Lock in the same database order as existing reader/finish/GC protocols.
  -- Receipt order below is independently fixed to C for portable digests.
  order by r.provider,r.backend_id,r.physical_id for update loop null;end loop;
 for root_row in select r.*,x.state registry_state from public.corpus_publication_roots r join public.publication_resource_roots x on x.id=r.root_id where r.root_id=any(selected) order by r.generation,r.root_id loop
  -- Repeat after taking the complete vector lock, without taking a new journal lock.
  perform public.rag_assert_corpus_backup_root(root_row.root_id);
  select jsonb_agg(p.value->>'resourceReferenceId' order by s.shard_id,case when p.value->>'provider'='milvus' then 0 else 1 end) into refs
   from public.corpus_publication_root_shards s cross join lateral jsonb_array_elements(s.providers_json) p where s.root_id=root_row.root_id;
  v_roots:=v_roots||jsonb_build_array(jsonb_build_object('rootId',root_row.root_id::text,'generation',root_row.generation::text,'state',root_row.registry_state,'rootDigest',root_row.root_digest,'resourceVectorDigest',root_row.resource_vector_digest,'resourceReferenceIds',refs));
 end loop;
 with projected as(
  select distinct r.provider,r.backend_id,r.physical_id,
   jsonb_build_object('provider',r.provider,'shardId',s.shard_id,'physicalGeneration',s.physical_generation::text,'resourceReferenceId',r.id::text,'resourceEpoch',r.epoch::text,
    'sealAttemptId',s.seal_attempt_id::text,'operationId',j.operation_id::text,'backendId',r.backend_id::text,'backendIdentity',j.backend_identity,'resourceId',r.physical_id,'resourceName',r.resource_name,
    'rowCount',s.row_count,'manifestDigest',s.manifest_digest,'sealDigest',seal.seal_digest,'schemaDigest',seal.schema_digest,
    'bindingJson',jsonb_build_object('requestId',j.request_id::text,'tenantId',j.tenant_id,'corpusId',j.corpus_id,'buildFence',j.build_fence::text,'attemptId',j.attempt_id::text,'shardId',j.shard_id,'provider',j.provider,
     'operationId',j.operation_id::text,'physicalGeneration',j.physical_generation::text,'planDigest',j.plan_digest,'snapshotDigest',j.snapshot_digest,'indexFingerprint',j.index_fingerprint,'reservedName',j.reserved_name,
     'backendId',j.backend_id::text,'backendIdentity',j.backend_identity,'ownerMarker',j.owner_marker,'resourceId',j.resource_id)::text) proof
  from public.corpus_publication_root_shards s cross join lateral jsonb_array_elements(s.providers_json) p
  join public.publication_resources r on r.id=(p.value->>'resourceReferenceId')::uuid
  join public.corpus_provider_trusted_seals seal on seal.seal_attempt_id=s.seal_attempt_id and seal.provider=r.provider
  join public.corpus_provider_operations j on j.operation_id=seal.operation_id
  where s.root_id=any(selected)
 ) select jsonb_agg(proof order by provider collate "C",backend_id,physical_id collate "C") into v_resources from projected;
 if v_resources is null or jsonb_array_length(v_resources)<>n then raise exception 'corpus backup resource proof incomplete' using errcode='P0001';end if;
 if exists(select 1 from jsonb_array_elements(v_resources) value where octet_length(convert_to(value->>'bindingJson','UTF8'))>8192) then raise exception 'corpus backup resource binding oversized' using errcode='54000';end if;
 digest:=public.rag_corpus_backup_inventory_digest(p_pin,p_tenant,p_corpus,v_roots,v_resources);
 result:=jsonb_build_object('roots',v_roots,'resources',v_resources,'inventoryDigest',digest);
 if octet_length(convert_to(result::text,'UTF8'))>2095104 then raise exception 'corpus backup inventory page oversized' using errcode='54000';end if;
 return result;
end $$;

create function public.rag_corpus_backup_pin_receipt(p public.corpus_backup_pins) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare base public.publication_resource_pins%rowtype;ids uuid[];binding jsonb;result jsonb;expected integer;
begin
 select * into base from public.publication_resource_pins where pin_id=p.pin_id;
 select array_agg((value->>'resourceReferenceId')::uuid) into ids from jsonb_array_elements(p.inventory_json->'resources');expected:=cardinality(ids);
 binding:=jsonb_build_object('profile','corpus-backup-binding/v1','pinId',p.pin_id::text,'tenantId',p.tenant_id,'corpusId',p.corpus_id,'secretHash',encode(p.secret_hash,'hex'),'actor',p.actor_json,'inventoryDigest',p.inventory_json->>'inventoryDigest');
 if base.pin_id is null or(base.kind,base.tenant_id,base.corpus_id) is distinct from('backup'::text,null::text,null::text)
  or expected is null or expected not between 2 and 512 or expected<>(select count(distinct id) from unnest(ids) id) or base.resource_count<>expected
  or base.vector_digest is distinct from('sha256:'||encode(sha256(convert_to(binding::text,'UTF8')),'hex'))
  or p.inventory_json->>'inventoryDigest' is distinct from public.rag_corpus_backup_inventory_digest(p.pin_id,p.tenant_id,p.corpus_id,p.inventory_json->'roots',p.inventory_json->'resources')
  or(select count(*) from public.publication_resource_pin_members where pin_id=p.pin_id)<>expected
  or exists(select 1 from unnest(ids) id where not exists(select 1 from public.publication_resource_pin_members m where m.pin_id=p.pin_id and m.resource_id=id))
  or exists(select 1 from jsonb_array_elements(p.inventory_json->'roots') root cross join lateral jsonb_array_elements_text(root->'resourceReferenceIds') ref where not(ref.value::uuid=any(ids)))
  or expected<>(select count(distinct ref.value) from jsonb_array_elements(p.inventory_json->'roots') root cross join lateral jsonb_array_elements_text(root->'resourceReferenceIds') ref) then
  raise exception 'corpus backup pin immutable vector incomplete' using errcode='P0001';end if;
 result:=jsonb_build_object('profile','corpus-backup-pin/v1','pinId',p.pin_id::text,'tenantId',p.tenant_id,'corpusId',p.corpus_id,'state',base.state,'inventoryDigest',p.inventory_json->>'inventoryDigest',
  'roots',p.inventory_json->'roots','resources',p.inventory_json->'resources','archiveComplete',false,'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
 if octet_length(convert_to(result::text,'UTF8'))>2097152 then raise exception 'corpus backup pin receipt oversized' using errcode='54000';end if;
 return result;
end $$;

create function public.rag_acquire_corpus_backup_pin(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_actor jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.corpus_backup_pins%rowtype;inventory jsonb;ids uuid[];binding jsonb;
begin
 if p_pin is null or p_secret is null then raise exception 'invalid corpus backup pin identity' using errcode='22023';end if;
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 perform public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,true,'{}'::text[]);
 if p_actor->>'role'<>'owner' then raise exception 'corpus backup requires current owner' using errcode='42501';end if;
 perform 1 from public.corpus_publication_heads where(tenant_id,corpus_id)=(p_tenant,p_corpus) for update;
 select * into pin from public.corpus_backup_pins where pin_id=p_pin;
 if found then
  if pin.secret_hash<>sha256(uuid_send(p_secret)) or(pin.tenant_id,pin.corpus_id,pin.actor_json) is distinct from(p_tenant,p_corpus,p_actor) then raise exception 'corpus backup pin identity differs' using errcode='P0002';end if;
  return public.rag_corpus_backup_pin_receipt(pin);
 end if;
 if exists(select 1 from public.publication_resource_pins where pin_id=p_pin) then raise exception 'corpus backup pin identity reserved' using errcode='P0001';end if;
 inventory:=public.rag_corpus_backup_inventory(p_pin,p_tenant,p_corpus,null);
 select array_agg((value->>'resourceReferenceId')::uuid) into ids from jsonb_array_elements(inventory->'resources');
 binding:=jsonb_build_object('profile','corpus-backup-binding/v1','pinId',p_pin::text,'tenantId',p_tenant,'corpusId',p_corpus,'secretHash',encode(sha256(uuid_send(p_secret)),'hex'),'actor',p_actor,'inventoryDigest',inventory->>'inventoryDigest');
 perform public.rag_insert_publication_resource_pin(p_pin,'backup',null,null,ids,binding);
 insert into public.corpus_backup_pins(pin_id,secret_hash,tenant_id,corpus_id,actor_json,inventory_json) values(p_pin,sha256(uuid_send(p_secret)),p_tenant,p_corpus,p_actor,inventory) returning * into pin;
 perform public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,true,'{}'::text[]);
 return public.rag_corpus_backup_pin_receipt(pin);
end $$;

create function public.rag_read_corpus_backup_pin(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_current boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.corpus_backup_pins%rowtype;ids uuid[];fresh jsonb;root jsonb;resource jsonb;original jsonb;normalized_roots jsonb:='[]';normalized_resources jsonb:='[]';state text;
begin
 if p_pin is null or p_secret is null or p_current is null then raise exception 'invalid corpus backup pin read' using errcode='22023';end if;
 select * into pin from public.corpus_backup_pins where pin_id=p_pin and(tenant_id,corpus_id)=(p_tenant,p_corpus);
 if not found or pin.secret_hash<>sha256(uuid_send(p_secret)) then raise exception 'corpus backup pin unavailable' using errcode='P0002';end if;
 perform public.rag_corpus_backup_pin_receipt(pin);
 if p_current then
  perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
  perform public.rag_assert_corpus_root_actor(pin.actor_json,p_tenant,p_corpus,true,'{}'::text[]);
  if pin.actor_json->>'role'<>'owner' then raise exception 'corpus backup requires current owner' using errcode='42501';end if;
  perform 1 from public.corpus_publication_heads where(tenant_id,corpus_id)=(p_tenant,p_corpus) for update;
  select array_agg((value->>'rootId')::uuid) into ids from jsonb_array_elements(pin.inventory_json->'roots');
  fresh:=public.rag_corpus_backup_inventory(p_pin,p_tenant,p_corpus,ids);
  for root in select value from jsonb_array_elements(fresh->'roots') loop
   select value into original from jsonb_array_elements(pin.inventory_json->'roots') where value->>'rootId'=root->>'rootId';
   normalized_roots:=normalized_roots||jsonb_build_array(jsonb_set(root,'{state}',original->'state'));
  end loop;
  for resource in select value from jsonb_array_elements(fresh->'resources') loop
   select value into original from jsonb_array_elements(pin.inventory_json->'resources') where value->>'resourceReferenceId'=resource->>'resourceReferenceId';
   if original is null or(resource->>'resourceEpoch')::bigint<(original->>'resourceEpoch')::bigint then raise exception 'corpus backup live epoch regressed' using errcode='P0001';end if;
   normalized_resources:=normalized_resources||jsonb_build_array(jsonb_set(resource,'{resourceEpoch}',original->'resourceEpoch'));
  end loop;
  if normalized_roots is distinct from pin.inventory_json->'roots' or normalized_resources is distinct from pin.inventory_json->'resources' then raise exception 'corpus backup immutable proof changed' using errcode='P0001';end if;
  select p.state into state from public.publication_resource_pins p where pin_id=p_pin for update;
  if state<>'active' then raise exception 'corpus backup pin is not active' using errcode='P0001';end if;
 end if;
 return public.rag_corpus_backup_pin_receipt(pin);
end $$;

create function public.rag_finish_corpus_backup_pin(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_settled boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.corpus_backup_pins%rowtype;
begin
 if p_pin is null or p_secret is null or p_settled is null then raise exception 'invalid corpus backup pin finish' using errcode='22023';end if;
 select * into pin from public.corpus_backup_pins where pin_id=p_pin and(tenant_id,corpus_id)=(p_tenant,p_corpus);
 if not found or pin.secret_hash<>sha256(uuid_send(p_secret)) then raise exception 'corpus backup pin unavailable' using errcode='P0002';end if;
 perform public.rag_corpus_backup_pin_receipt(pin);
 perform public.rag_finish_publication_resource_pin_before_corpus_backup_guard(p_pin,'backup',null,null,p_settled);
 return public.rag_corpus_backup_pin_receipt(pin);
end $$;

-- Historical roots retain their recorded epochs after later roots reuse resources.
-- Preserve the full committed 0043 chain; only permit monotone live epochs here.
create function public.rag_assert_corpus_backup_root(p_root uuid) returns void
language plpgsql set search_path=pg_catalog as $$
declare o public.corpus_publication_operations%rowtype;r public.corpus_publication_roots%rowtype;s jsonb;p jsonb;a public.corpus_trusted_seal_attempts%rowtype;
 seal public.corpus_provider_trusted_seals%rowtype;j public.corpus_provider_operations%rowtype;resource public.publication_resources%rowtype;v jsonb;frames text[];digest text;rr public.publication_resource_roots%rowtype;predicted jsonb:='[]';provider_vector jsonb;
begin
 select * into o from public.corpus_publication_operations where root_id=p_root;
 if not found or o.state<>'committed' or o.intent_digest is distinct from public.rag_corpus_root_intent_digest(o.operation_id) then raise exception 'corpus backup root operation unavailable' using errcode='P0002';end if;
  select * into r from public.corpus_publication_roots where root_id=o.root_id;
  if not found then raise exception 'corpus root binding unavailable' using errcode='P0002';end if;
  v:=public.rag_corpus_root_resource_vector(r.root_id);
  for s in select value from jsonb_array_elements(o.captured_shards_json) loop
   provider_vector:='[]';for p in select value from jsonb_array_elements(s->'providers') loop provider_vector:=provider_vector||jsonb_build_array(jsonb_set(p,'{resourceEpoch}',to_jsonb(((p->>'resourceEpoch')::bigint+1)::text)));end loop;
   predicted:=predicted||jsonb_build_array(jsonb_set(s,'{providers}',provider_vector));
  end loop;
  if v is distinct from predicted or r.generation<>o.expected_head_revision+1 or r.published_visibility_epoch<>o.expected_visibility_epoch
   or(r.tenant_id,r.corpus_id,r.request_id,r.build_fence,r.config_head_version::text,r.config_revision::text,r.config_digest,r.index_fingerprint,r.layout_digest,r.member_digest,r.source_fingerprint,r.snapshot_digest,r.plan_digest,r.document_count::text,r.chunk_count::text)
   is distinct from(o.tenant_id,o.corpus_id,o.request_id,o.build_fence,o.identity_json->>'configHeadVersion',o.identity_json->>'configRevision',o.identity_json->>'configDigest',o.identity_json->>'indexFingerprint',o.identity_json->>'layoutDigest',o.identity_json->>'memberDigest',o.identity_json->>'sourceFingerprint',o.identity_json->>'snapshotDigest',o.identity_json->>'planDigest',o.identity_json->>'documentCount',o.identity_json->>'chunkCount')
   or(select count(*) from public.corpus_build_members m where(m.tenant_id,m.corpus_id,m.request_id)=(o.tenant_id,o.corpus_id,o.request_id))<>r.document_count
   or(select count(*) from public.corpus_publication_root_members m where m.root_id=r.root_id)<>r.document_count
   or exists(select 1 from public.corpus_build_members m where(m.tenant_id,m.corpus_id,m.request_id)=(o.tenant_id,o.corpus_id,o.request_id) and not exists(select 1 from public.corpus_publication_root_members rm where rm.root_id=r.root_id and rm.document_id=m.document_id and rm.member_json=m.member_json))
   or(select coalesce(sum((value->>'rowCount')::integer),0) from jsonb_array_elements(v))<>r.chunk_count then
   raise exception 'corpus root restored members, shards or immutable operation binding incomplete' using errcode='P0001';end if;
 if jsonb_array_length(v) not between 1 and 8 then raise exception 'corpus root resource capacity invalid' using errcode='P0001';end if;
 -- All journal authority precedes resource locks, matching dispatch and seal admission.
 for s in select value from jsonb_array_elements(v) order by(value->>'shardId')::integer loop
  select * into a from public.corpus_trusted_seal_attempts where seal_attempt_id=(s->>'sealAttemptId')::uuid for share;
  if not found or a.state<>'sealed' or(a.tenant_id,a.corpus_id,a.shard_id,a.physical_generation::text,a.manifest_digest,a.row_count)
   is distinct from(o.tenant_id,o.corpus_id,(s->>'shardId')::integer,s->>'physicalGeneration',s->>'manifestDigest',(s->>'rowCount')::integer) then
   raise exception 'corpus root trusted seal binding differs' using errcode='P0001';end if;
  if a.index_fingerprint is distinct from o.identity_json->>'indexFingerprint' or jsonb_array_length(s->'providers')<>2 then raise exception 'corpus root seal profile incompatible' using errcode='P0001';end if;
  for p in select value from jsonb_array_elements(s->'providers') loop
   select * into seal from public.corpus_provider_trusted_seals where(seal_attempt_id,provider)=(a.seal_attempt_id,p->>'provider') for share;
   if not found or seal.state<>'sealed' or seal.event_count<>seal.last_acknowledged_sequence
    or(seal.operation_id::text,seal.operation_event_revision::text,seal.backend_id::text,seal.backend_identity,seal.resource_reference_id::text,seal.resource_id,seal.reserved_name,seal.seal_digest,seal.resource_epoch::text)
    is distinct from(p->>'operationId',p->>'operationEventRevision',p->>'backendId',p->>'backendIdentity',p->>'resourceReferenceId',p->>'resourceId',p->>'resourceName',p->>'sealDigest',p->>'sealResourceEpoch')
    or seal.verification_profile is distinct from (case when seal.provider='milvus' then 'milvus-corpus-auth-fenced-strong/v1' else 'elasticsearch-corpus-auth-write-block-pit/v1' end)
    or exists(select 1 from public.corpus_trusted_seal_events e where(e.seal_attempt_id,e.provider)=(a.seal_attempt_id,seal.provider) and(e.state<>'acknowledged' or e.unknown_recorded)) then
    raise exception 'corpus root provider seal or events changed' using errcode='P0001';end if;
   select * into j from public.corpus_provider_operations where operation_id=seal.operation_id for share;
   if not found or j.state<>'completed' or j.last_sequence<>j.last_acknowledged_sequence or j.acknowledged_rows<>a.row_count or j.event_revision<>seal.operation_event_revision
    or(j.backend_id,j.backend_identity,j.resource_id,j.reserved_name,j.physical_generation,j.plan_digest,j.snapshot_digest,j.index_fingerprint)
    is distinct from(seal.backend_id,seal.backend_identity,seal.resource_id,seal.reserved_name,a.physical_generation,a.plan_digest,a.snapshot_digest,a.index_fingerprint)
    or exists(select 1 from public.corpus_provider_steps x where operation_id=j.operation_id and(state<>'acknowledged' or unknown_recorded)) then
    raise exception 'corpus root journal is incomplete or unknown' using errcode='P0001';end if;
   digest:=public.rag_corpus_build_hash(array['corpus-trusted-provider-seal/v1',a.seal_attempt_id::text,seal.provider,seal.operation_id::text,a.request_id::text,a.tenant_id,a.corpus_id,a.build_fence::text,
    a.shard_id::text,a.attempt_id::text,a.plan_digest,a.snapshot_digest,a.index_fingerprint,a.physical_generation::text,a.configuration_digest,seal.backend_id::text,seal.backend_identity,seal.reserved_name,seal.resource_id,
    seal.writer_username,seal.writer_role,seal.observer_username,seal.observer_role,seal.admin_username,seal.writer_settlement_digest,seal.writer_fence_digest,seal.isolation_digest,seal.schema_digest,seal.readback_digest,a.manifest_digest,a.row_count::text,
    seal.verification_profile,j.event_revision::text,seal.event_count::text,seal.resource_reference_id::text,seal.resource_epoch::text]);
   if seal.seal_digest is distinct from digest then raise exception 'corpus root seal digest invalid' using errcode='P0001';end if;
  end loop;
 end loop;
 frames:=array['corpus-root/resources/v1',o.tenant_id,o.corpus_id,jsonb_array_length(v)::text];
 for s in select value from jsonb_array_elements(v) loop
  frames:=frames||array[s->>'shardId',s->>'inputDigest',s->>'physicalGeneration',s->>'manifestDigest',s->>'rowCount',s->>'sealAttemptId',coalesce(s->>'reusedFromRootId','null')];
  for p in select value from jsonb_array_elements(s->'providers') loop
   select * into resource from public.publication_resources where id=(p->>'resourceReferenceId')::uuid;
   if not found or resource.state<>'live' or resource.epoch<(p->>'resourceEpoch')::bigint
    or(resource.provider,resource.backend_id::text,resource.physical_id,resource.resource_name) is distinct from(p->>'provider',p->>'backendId',p->>'resourceId',p->>'resourceName')
    or not exists(select 1 from public.publication_resource_backends b where(b.provider,b.backend_id::text,b.backend_identity,b.verified)=(p->>'provider',p->>'backendId',p->>'backendIdentity',true)) then
    raise exception 'corpus root resource identity, epoch or GC fence changed' using errcode='P0001';end if;
   frames:=frames||array[p->>'provider',p->>'operationId',p->>'operationEventRevision',p->>'backendId',p->>'backendIdentity',p->>'resourceReferenceId',p->>'resourceId',p->>'resourceName',p->>'sealDigest',p->>'sealResourceEpoch',p->>'resourceEpoch'];
  end loop;
 end loop;
  select * into rr from public.publication_resource_roots where id=r.root_id for share;
  if not found or not rr.sealed or rr.state not in('active','retained') or(rr.tenant_id,rr.corpus_id,rr.root_kind,rr.root_key,rr.generation,rr.binding_digest)
   is distinct from(r.tenant_id,r.corpus_id,'corpus'::text,'corpus-candidate/v1'::text,r.generation,r.root_digest)
   or rr.vector_digest is distinct from(select 'sha256:'||encode(sha256(convert_to(coalesce(jsonb_agg(m.resource_id order by m.resource_id)::text,'[]'),'UTF8')),'hex') from public.publication_resource_root_members m where m.root_id=r.root_id)
   or r.resource_vector_digest is distinct from public.rag_corpus_build_hash(frames) or r.root_digest is distinct from public.rag_corpus_root_binding_digest(r.root_id)
   or (select count(*) from public.publication_resource_root_members where root_id=r.root_id)<>(select count(*) from jsonb_array_elements(v) x cross join lateral jsonb_array_elements(x->'providers') provider_row)
   or exists(select 1 from jsonb_array_elements(v) x cross join lateral jsonb_array_elements(x->'providers') provider_row where not exists
    (select 1 from public.publication_resource_root_members where root_id=r.root_id and resource_id=(provider_row.value->>'resourceReferenceId')::uuid)) then
   raise exception 'corpus root registry or digest binding changed' using errcode='P0001';end if;
end $$;

-- Copy the previous implementation privately instead of renaming its OID.
-- Existing cached callers must continue to reach the public guarded OID.
create function public.rag_finish_publication_resource_pin_before_corpus_backup_guard(p_pin uuid,p_kind text,p_tenant text,p_corpus text,p_settled boolean) returns jsonb
language plpgsql set search_path=pg_catalog as $$
begin
 if p_kind='reader' then perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);end if;
 if exists(select 1 from public.corpus_publication_reader_pins where pin_id=p_pin) or exists(select 1 from public.corpus_candidate_reader_pins where pin_id=p_pin) then raise exception 'managed corpus reader pin requires secret finish' using errcode='42501';end if;
 return public.rag_finish_publication_resource_pin_before_corpus_root_guard(p_pin,p_kind,p_tenant,p_corpus,p_settled);
end $$;
create function public.rag_reconcile_publication_resource_pin_before_corpus_backup_guard(p_pin uuid,p_evidence text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.publication_resource_pins%rowtype;resource_row public.publication_resources%rowtype;
begin
 if p_evidence is null or p_evidence !~ '^sha256:[a-f0-9]{64}$' then raise exception 'invalid pin drainage evidence' using errcode='22023';end if;
 select * into pin from public.publication_resource_pins where pin_id=p_pin;
 if not found then raise exception 'publication pin unavailable' using errcode='P0002';end if;
 for resource_row in select r.* from public.publication_resources r join public.publication_resource_pin_members m on m.resource_id=r.id where m.pin_id=p_pin order by r.provider,r.backend_id,r.physical_id for update of r loop null;end loop;
 select * into pin from public.publication_resource_pins where pin_id=p_pin for update;
 if pin.state='released' and exists(select 1 from public.publication_resource_pin_reconciliations e where e.pin_id=p_pin and e.evidence_digest=p_evidence) then return public.rag_publication_resource_pin_receipt(pin);end if;
 if pin.state<>'unknown' then raise exception 'only unknown pins accept drainage reconciliation' using errcode='P0001';end if;
 insert into public.publication_resource_pin_reconciliations(pin_id,evidence_digest) values(p_pin,p_evidence);
 update public.publication_resource_pins set state='released',finished_at=clock_timestamp() where pin_id=p_pin returning * into pin;
 return public.rag_publication_resource_pin_receipt(pin);
end $$;

create or replace function public.rag_finish_publication_resource_pin(p_pin uuid,p_kind text,p_tenant text,p_corpus text,p_settled boolean) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare resource_row record;pin public.publication_resource_pins%rowtype;
begin
 if p_pin is null or p_settled is null then raise exception 'invalid resource pin outcome' using errcode='22023';end if;
 if p_kind='reader' then perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);end if;
 select * into pin from public.publication_resource_pins where pin_id=p_pin;
 if not found or(pin.kind,pin.tenant_id,pin.corpus_id) is distinct from(p_kind,p_tenant,p_corpus) then raise exception 'publication resource pin unavailable' using errcode='P0002';end if;
 -- A pending acquire may commit after the first lookup. Check the managed
 -- identity after canonical resource locks so its atomic session is visible.
 for resource_row in select r.* from public.publication_resources r join public.publication_resource_pin_members m on m.resource_id=r.id where m.pin_id=p_pin
  order by r.provider,r.backend_id,r.physical_id for update of r loop null;end loop;
 if exists(select 1 from public.corpus_backup_pins where pin_id=p_pin)
  or(pin.kind='backup' and exists(select 1 from public.publication_resource_pin_members m join public.corpus_provider_trusted_seals s on s.resource_reference_id=m.resource_id where m.pin_id=p_pin)) then
  raise exception 'managed corpus backup pin requires secret finish' using errcode='42501';end if;
 return public.rag_finish_publication_resource_pin_before_corpus_backup_guard(p_pin,p_kind,p_tenant,p_corpus,p_settled);
end $$;
create or replace function public.rag_reconcile_publication_resource_pin(p_pin uuid,p_evidence text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare resource_row record;pin public.publication_resource_pins%rowtype;
begin
 if p_evidence is null or p_evidence !~ '^sha256:[a-f0-9]{64}$' then raise exception 'invalid pin drainage evidence' using errcode='22023';end if;
 select * into pin from public.publication_resource_pins where pin_id=p_pin;
 if not found then raise exception 'publication pin unavailable' using errcode='P0002';end if;
 for resource_row in select r.* from public.publication_resources r join public.publication_resource_pin_members m on m.resource_id=r.id where m.pin_id=p_pin
  order by r.provider,r.backend_id,r.physical_id for update of r loop null;end loop;
 if exists(select 1 from public.corpus_backup_pins where pin_id=p_pin)
  or(pin.kind='backup' and exists(select 1 from public.publication_resource_pin_members m join public.corpus_provider_trusted_seals s on s.resource_reference_id=m.resource_id where m.pin_id=p_pin)) then
  raise exception 'managed corpus backup pin requires dedicated drainage authority' using errcode='42501';end if;
 return public.rag_reconcile_publication_resource_pin_before_corpus_backup_guard(p_pin,p_evidence);
end $$;

do $$
declare f record;a record;
begin
 for f in select p.oid,p.proname,p.proowner,pg_get_function_identity_arguments(p.oid) args from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname in('rag_keep_corpus_backup_pin','rag_assert_corpus_backup_root','rag_corpus_backup_inventory_digest','rag_corpus_backup_inventory','rag_corpus_backup_pin_receipt',
  'rag_acquire_corpus_backup_pin','rag_read_corpus_backup_pin','rag_finish_corpus_backup_pin','rag_finish_publication_resource_pin_before_corpus_backup_guard','rag_reconcile_publication_resource_pin_before_corpus_backup_guard') loop
  execute format('revoke all on function public.%I(%s) from public',f.proname,f.args);
  for a in select distinct r.rolname from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x join pg_roles r on r.oid=x.grantee where p.oid=f.oid and x.grantee<>p.proowner loop
   execute format('revoke all on function public.%I(%s) from %I',f.proname,f.args,a.rolname);
  end loop;
 end loop;
 -- CREATE OR REPLACE keeps both old public ACLs, including original grantors
 -- and delegated grant-option chains. Revoke/replay would break those chains.
 for a in select distinct r.rolname from pg_class c cross join lateral aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) x join pg_roles r on r.oid=x.grantee where c.oid='public.corpus_backup_pins'::regclass and x.grantee<>c.relowner loop
  execute format('revoke all on table public.corpus_backup_pins from %I',a.rolname);
 end loop;
end $$;
