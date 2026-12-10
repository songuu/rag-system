-- External acknowledgements are durable facts, never a shared seal or root grant.
create table public.corpus_provider_operations (
 operation_id uuid primary key,tenant_id text not null,corpus_id text not null,request_id uuid not null,
 build_fence bigint not null,shard_id integer not null check(shard_id between 0 and 7),
 provider text not null check(provider in('milvus','elasticsearch')),attempt_id uuid not null,physical_generation uuid not null,
 plan_digest text not null,snapshot_digest text not null,index_fingerprint text not null,reserved_name text not null,
 backend_id uuid not null,backend_identity text not null check(length(backend_identity) between 1 and 256),
 owner_id uuid not null default gen_random_uuid(),owner_token_hash bytea not null check(octet_length(owner_token_hash)=32),
 owner_pid integer not null,owner_backend_start timestamptz not null,owner_marker text not null,
 resource_id text,publisher_pin_id uuid not null default gen_random_uuid(),
 state text not null default 'open' check(state in('open','unknown','completed')),
 expected_row_count integer not null check(expected_row_count between 1 and 13500),
 acknowledged_rows integer not null default 0 check(acknowledged_rows>=0 and acknowledged_rows<=expected_row_count),
 last_sequence integer not null default 0 check(last_sequence between 0 and 13504),
 last_acknowledged_sequence integer not null default 0 check(last_acknowledged_sequence>=0 and last_acknowledged_sequence<=last_sequence),
 last_document_id text,last_chunk_index integer,
 observation_count integer not null default 0 check(observation_count between 0 and 128),latest_observation jsonb,
 event_revision bigint not null default 1 check(event_revision>0),
 sealed boolean not null default false check(not sealed),root_activation_allowed boolean not null default false check(not root_activation_allowed),
 physical_deletion_authorized boolean not null default false check(not physical_deletion_authorized),
 created_at timestamptz not null default clock_timestamp(),
 unique(tenant_id,corpus_id,request_id,build_fence,shard_id,provider),
 foreign key(tenant_id,corpus_id,request_id,build_fence,shard_id) references public.corpus_shard_intents(tenant_id,corpus_id,request_id,build_fence,shard_id),
 foreign key(provider,backend_id) references public.publication_resource_backends(provider,backend_id),
 check(plan_digest ~ '^sha256:[0-9a-f]{64}$' and snapshot_digest ~ '^sha256:[0-9a-f]{64}$'
  and index_fingerprint ~ '^sha256:[0-9a-f]{64}$' and owner_marker ~ '^sha256:[0-9a-f]{64}$'),
 check(reserved_name='rag_corpus_'||replace(physical_generation::text,'-','')),
 check((acknowledged_rows=0 and last_document_id is null and last_chunk_index is null)
  or(acknowledged_rows>0 and last_document_id is not null and last_chunk_index is not null and length(last_document_id) between 1 and 256 and last_chunk_index between 0 and 999)),
 check(state<>'completed' or(acknowledged_rows=expected_row_count and resource_id is not null and last_sequence>0 and last_sequence=last_acknowledged_sequence)),
 check((observation_count=0 and latest_observation is null) or(observation_count>0 and jsonb_typeof(latest_observation)='object')),
 check(resource_id is null or(provider='milvus' and resource_id ~ '^[1-9][0-9]{0,18}$')
  or(provider='elasticsearch' and resource_id ~ '^[A-Za-z0-9_-]{1,128}$'))
);
create table public.corpus_provider_steps (
 operation_id uuid not null references public.corpus_provider_operations(operation_id),sequence integer not null check(sequence between 1 and 13504),
 kind text not null check(kind in('create','index','insert','flush','load','refresh','write_block')),
 command_digest text not null check(command_digest ~ '^sha256:[0-9a-f]{64}$'),
 source_batch_digest text, row_count integer not null check(row_count between 0 and 64),
 encoded_bytes integer not null check(encoded_bytes between 1 and 1048576),first_position jsonb,last_position jsonb,
 state text not null default 'started' check(state in('started','acknowledged','unknown')),
 unknown_recorded boolean not null default false,
 resource_id text,acknowledgement_digest text check(acknowledgement_digest ~ '^sha256:[0-9a-f]{64}$'),
 started_at timestamptz not null default clock_timestamp(),acknowledged_at timestamptz,
 primary key(operation_id,sequence),
 check((kind='insert' and row_count>0 and source_batch_digest is not null and source_batch_digest ~ '^sha256:[0-9a-f]{64}$'
   and first_position is not null and last_position is not null and jsonb_typeof(first_position)='object' and jsonb_typeof(last_position)='object')
  or(kind<>'insert' and row_count=0 and source_batch_digest is null and first_position is null and last_position is null)),
 check((state='acknowledged' and resource_id is not null and acknowledgement_digest is not null and acknowledged_at is not null)
  or(state<>'acknowledged' and resource_id is null and acknowledgement_digest is null and acknowledged_at is null))
);
create table public.corpus_provider_observations (
 operation_id uuid not null references public.corpus_provider_operations(operation_id),observation_sequence integer not null check(observation_sequence between 1 and 128),
 sequence integer not null,command_digest text not null,resource_id text,
 observation text not null check(observation in('absent','matching','mismatch')),
 observation_digest text not null check(observation_digest ~ '^sha256:[0-9a-f]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 primary key(operation_id,observation_sequence),
 foreign key(operation_id,sequence) references public.corpus_provider_steps(operation_id,sequence),
 check((observation='absent' and resource_id is null) or(observation<>'absent' and resource_id is not null))
);
create index corpus_provider_operation_resource on public.corpus_provider_operations(provider,backend_id,reserved_name);
create unique index corpus_provider_operation_publisher_pin on public.corpus_provider_operations(publisher_pin_id);
create index publication_resource_backend_name_dispatch on public.publication_resources(provider,backend_id,resource_name);
create index corpus_build_member_document_requests on public.corpus_build_members(tenant_id,corpus_id,document_id,request_id);
create index publication_provider_seal_resource_documents on public.document_publication_provider_seals(provider,resource_name,resource_id,tenant_id,corpus_id,document_id);
revoke all on public.corpus_provider_operations,public.corpus_provider_steps,public.corpus_provider_observations from public;

create function public.rag_corpus_dispatch_owner_held(p_operation uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
 select exists(select 1 from pg_catalog.pg_locks l
  where l.locktype='advisory' and l.pid=pg_backend_pid() and l.granted and l.objsubid=1
  and l.classid=((hashtextextended('corpus-provider-owner/v1:'||p_operation::text,0)>>32)&4294967295)::oid
  and l.objid=(hashtextextended('corpus-provider-owner/v1:'||p_operation::text,0)&4294967295)::oid)
$$;
revoke all on function public.rag_corpus_dispatch_owner_held(uuid) from public;

create function public.rag_corpus_dispatch_operation_receipt(p public.corpus_provider_operations) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('profile','corpus-provider-operation/v1','requestId',p.request_id::text,'tenantId',p.tenant_id,'corpusId',p.corpus_id,
  'buildFence',p.build_fence::text,'attemptId',p.attempt_id::text,'shardId',p.shard_id,'provider',p.provider,'operationId',p.operation_id::text,
  'physicalGeneration',p.physical_generation::text,'planDigest',p.plan_digest,'snapshotDigest',p.snapshot_digest,'indexFingerprint',p.index_fingerprint,
  'reservedName',p.reserved_name,'backendId',p.backend_id::text,'backendIdentity',p.backend_identity,'ownerMarker',p.owner_marker,
  'resourceId',p.resource_id,'publisherPinId',case when p.resource_id is null then null else p.publisher_pin_id::text end,
  'state',p.state,'expectedRowCount',p.expected_row_count,'acknowledgedRows',p.acknowledged_rows,'lastSequence',p.last_sequence,
  'lastAcknowledgedSequence',p.last_acknowledged_sequence,
  'lastPosition',case when p.last_document_id is null then null else jsonb_build_object('documentId',p.last_document_id,'chunkIndex',p.last_chunk_index) end,
  'observationCount',p.observation_count,'latestObservation',p.latest_observation,
  'sealed',false,'rootActivationAllowed',false,'physicalDeletionAuthorized',false)
$$;
revoke all on function public.rag_corpus_dispatch_operation_receipt(public.corpus_provider_operations) from public;
create function public.rag_corpus_dispatch_step_receipt(p public.corpus_provider_steps) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('profile','corpus-provider-step/v1','operationId',p.operation_id::text,'sequence',p.sequence,'kind',p.kind,
  'commandDigest',p.command_digest,'state',p.state,'rowCount',p.row_count,'encodedBytes',p.encoded_bytes,'first',p.first_position,'last',p.last_position,
  'sourceBatchDigest',p.source_batch_digest,'resourceId',p.resource_id,'acknowledgementDigest',p.acknowledgement_digest)
$$;
revoke all on function public.rag_corpus_dispatch_step_receipt(public.corpus_provider_steps) from public;

create function public.rag_keep_corpus_provider_operation() returns trigger
language plpgsql set search_path=pg_catalog as $$
declare r public.publication_resources%rowtype;
begin
 -- Shared publisher pins remain until a later protocol proves seal/drainage.
 -- An old generic pin reconciliation endpoint cannot release them accidentally.
 if tg_table_name='publication_resource_pins' then
  -- Reader/backup pins are a hot query path and cannot belong to this ledger.
  if old.kind<>'publisher' then
   if tg_op='DELETE' then return old;end if;return new;
  end if;
  if exists(select 1 from public.corpus_provider_operations o where o.publisher_pin_id=old.pin_id)
   and(tg_op='DELETE' or new.state='released') then raise exception 'shared publisher pin requires a future trusted release protocol' using errcode='23514';end if;
  if tg_op='DELETE' then return old;end if;return new;
 end if;
 if tg_op='DELETE' then raise exception 'corpus provider operation history is immutable' using errcode='23514';end if;
 if tg_op='UPDATE' then
  if(new.operation_id,new.tenant_id,new.corpus_id,new.request_id,new.build_fence,new.shard_id,new.provider,new.attempt_id,new.physical_generation,
   new.plan_digest,new.snapshot_digest,new.index_fingerprint,new.reserved_name,new.backend_id,new.backend_identity,new.owner_id,new.owner_token_hash,
   new.owner_pid,new.owner_backend_start,new.owner_marker,new.publisher_pin_id,new.expected_row_count,new.created_at)
   is distinct from(old.operation_id,old.tenant_id,old.corpus_id,old.request_id,old.build_fence,old.shard_id,old.provider,old.attempt_id,old.physical_generation,
   old.plan_digest,old.snapshot_digest,old.index_fingerprint,old.reserved_name,old.backend_id,old.backend_identity,old.owner_id,old.owner_token_hash,
   old.owner_pid,old.owner_backend_start,old.owner_marker,old.publisher_pin_id,old.expected_row_count,old.created_at)
   or(old.resource_id is not null and new.resource_id is distinct from old.resource_id)
   or(old.state='unknown' and new.state<>'unknown') or(old.state='completed' and new.state='open')
   or new.event_revision<>old.event_revision+1 or new.last_sequence<old.last_sequence or new.last_acknowledged_sequence<old.last_acknowledged_sequence
   or new.acknowledged_rows<old.acknowledged_rows or new.observation_count<old.observation_count then
   raise exception 'corpus provider operation identity or uncertainty cannot change' using errcode='23514';end if;
 end if;
 -- Serialize every new writer event with an already registered target's GC fence.
 for r in select x.* from public.publication_resources x where x.provider=new.provider and x.backend_id=new.backend_id
  and(x.resource_name=new.reserved_name or x.physical_id=new.resource_id) order by x.provider,x.backend_id,x.physical_id for update loop
  if r.state<>'live' then raise exception 'corpus provider target is GC fenced' using errcode='P0001';end if;
 end loop;
 return new;
end $$;
revoke all on function public.rag_keep_corpus_provider_operation() from public;
create trigger corpus_provider_operation_history before insert or update or delete on public.corpus_provider_operations
 for each row execute function public.rag_keep_corpus_provider_operation();
create trigger corpus_provider_pin_protection before update or delete on public.publication_resource_pins
 for each row execute function public.rag_keep_corpus_provider_operation();

create function public.rag_keep_corpus_provider_step() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE' or(tg_op='UPDATE' and(
  (new.operation_id,new.sequence,new.kind,new.command_digest,new.source_batch_digest,new.row_count,new.encoded_bytes,new.first_position,new.last_position,new.started_at)
  is distinct from(old.operation_id,old.sequence,old.kind,old.command_digest,old.source_batch_digest,old.row_count,old.encoded_bytes,old.first_position,old.last_position,old.started_at)
  or(old.unknown_recorded and not new.unknown_recorded) or(old.state='acknowledged' and to_jsonb(new) is distinct from to_jsonb(old)))) then
  raise exception 'corpus provider command history is immutable' using errcode='23514';end if;return new;
end $$;
revoke all on function public.rag_keep_corpus_provider_step() from public;
create trigger corpus_provider_step_history before update or delete on public.corpus_provider_steps
 for each row execute function public.rag_keep_corpus_provider_step();
create function public.rag_keep_corpus_provider_observation() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin raise exception 'corpus provider observation history is immutable' using errcode='23514';end $$;
revoke all on function public.rag_keep_corpus_provider_observation() from public;
create trigger corpus_provider_observation_history before update or delete on public.corpus_provider_observations
 for each row execute function public.rag_keep_corpus_provider_observation();

create function public.rag_corpus_dispatch_source_batch(p_operation uuid,p_sequence integer,p_count integer,p_first jsonb,p_last jsonb) returns text
language plpgsql set search_path=pg_catalog as $$
declare o public.corpus_provider_operations%rowtype;m jsonb;a record;c record;manifest jsonb;frames text[];seen integer:=0;
 expected integer;descriptor_digest text;first_position jsonb;last_position jsonb;
begin
 select * into o from public.corpus_provider_operations where operation_id=p_operation;
 if not found or p_count not between 1 and 64 then raise exception 'invalid corpus batch source' using errcode='22023';end if;
 frames:=array['corpus-dispatch-source-batch/v1',p_operation::text,p_sequence::text,p_count::text];
 <<members>>
 for m in select member_json from public.corpus_build_members where(tenant_id,corpus_id,request_id)=(o.tenant_id,o.corpus_id,o.request_id)
  and(member_json->>'shardId')::integer=o.shard_id and(o.last_document_id is null or document_id collate "C">=o.last_document_id collate "C")
  order by document_id collate "C" loop
  expected:=case when m->>'documentId'=o.last_document_id then o.last_chunk_index+1 else 0 end;
  if expected=(m->>'chunkCount')::integer then continue;end if;
  select manifest_json,manifest_digest into a from public.document_publication_assets
   where(tenant_id,corpus_id,document_id,generation)=(o.tenant_id,o.corpus_id,m->>'documentId',(m->>'documentGeneration')::bigint) for share nowait;
  if not found or octet_length(convert_to(a.manifest_json,'UTF8'))>262144
   or a.manifest_digest is distinct from m->>'manifestDigest'
   or a.manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(a.manifest_json,'UTF8')),'hex') then
   raise exception 'corpus batch manifest changed' using errcode='P0038';end if;
  manifest:=a.manifest_json::jsonb;
  for c in select chunk_index,payload from public.document_publication_asset_chunks
   where(tenant_id,corpus_id,document_id,generation)=(o.tenant_id,o.corpus_id,m->>'documentId',(m->>'documentGeneration')::bigint)
    and chunk_index>=expected order by chunk_index limit p_count-seen for share nowait loop
   descriptor_digest:=manifest->'chunks'->c.chunk_index->>'descriptorDigest';
   if c.chunk_index<>expected or c.chunk_index>=(m->>'chunkCount')::integer
    or manifest->'chunks'->c.chunk_index->>'chunkIndex' is distinct from c.chunk_index::text
    or c.payload->>'chunkIndex' is distinct from c.chunk_index::text
    or descriptor_digest is null or descriptor_digest is distinct from 'sha256:'||encode(sha256(convert_to(c.payload->>'descriptorJson','UTF8')),'hex') then
    raise exception 'corpus batch descriptor changed or missing' using errcode='P0038';end if;
   last_position:=jsonb_build_object('documentId',m->>'documentId','chunkIndex',c.chunk_index);
   if seen=0 then first_position:=last_position;end if;
   frames:=frames||array[m->>'documentId',m->>'documentGeneration',c.chunk_index::text,descriptor_digest];
   seen:=seen+1;expected:=expected+1;if seen=p_count then exit members;end if;
  end loop;
  if expected<>(m->>'chunkCount')::integer then raise exception 'corpus batch chunk gap' using errcode='P0038';end if;
 end loop;
 if seen<>p_count or first_position is distinct from p_first or last_position is distinct from p_last then
  raise exception 'corpus batch range is not the next contiguous source' using errcode='P0038';end if;
 return public.rag_corpus_build_hash(frames);
end $$;
revoke all on function public.rag_corpus_dispatch_source_batch(uuid,integer,integer,jsonb,jsonb) from public;

create function public.rag_corpus_dispatch_pin(p public.corpus_provider_operations,p_resource text) returns uuid
language plpgsql set search_path=pg_catalog as $$
declare resource_uuid uuid;binding jsonb;existing public.publication_resource_pins%rowtype;
begin
 if not exists(select 1 from public.publication_resource_backends b where(b.provider,b.backend_id,b.backend_identity)=(p.provider,p.backend_id,p.backend_identity) and b.verified) then
  raise exception 'corpus backend attestation is unavailable' using errcode='42501';end if;
 resource_uuid:=public.rag_reference_resource(p.provider,p.reserved_name,p_resource);
 binding:=jsonb_build_object('profile','corpus-provider-pin/v1','operationId',p.operation_id::text,'provider',p.provider,
  'backendId',p.backend_id::text,'resourceName',p.reserved_name,'resourceId',p_resource,'planDigest',p.plan_digest);
 select * into existing from public.publication_resource_pins where pin_id=p.publisher_pin_id for update;
 if not found then
  perform public.rag_insert_publication_resource_pin(p.publisher_pin_id,'publisher',null,null,array[resource_uuid],binding);
 elsif existing.kind<>'publisher' or existing.state='released' or existing.resource_count<>1
  or existing.vector_digest is distinct from 'sha256:'||encode(sha256(convert_to(binding::text,'UTF8')),'hex')
  or not exists(select 1 from public.publication_resource_pin_members where pin_id=p.publisher_pin_id and resource_id=resource_uuid) then
  raise exception 'corpus publisher pin binding changed' using errcode='P0001';end if;
 if p.state='unknown' then update public.publication_resource_pins set state='unknown',finished_at=clock_timestamp() where pin_id=p.publisher_pin_id and state='active';end if;
 return resource_uuid;
end $$;
revoke all on function public.rag_corpus_dispatch_pin(public.corpus_provider_operations,text) from public;

-- Keep the previous hash for resources without any new writer association.
alter function public.rag_publication_writer_fingerprint(uuid) rename to rag_publication_writer_fingerprint_before_corpus_dispatch;
revoke all on function public.rag_publication_writer_fingerprint_before_corpus_dispatch(uuid) from public;
create function public.rag_publication_writer_fingerprint(p_resource uuid) returns text
language plpgsql set search_path=pg_catalog as $$
declare r public.publication_resources%rowtype;previous text;facts jsonb;entry record;document record;member record;
 operations uuid[]:='{}'::uuid[];documents integer:=0;scanned integer:=0;requests integer:=0;document_requests integer;
begin
 previous:=public.rag_publication_writer_fingerprint_before_corpus_dispatch(p_resource);
 select * into r from public.publication_resources where id=p_resource;
 -- GC is infrequent, but its provenance query must still have a finite budget.
 -- Stop with an explicit capacity error rather than silently omitting history.
 for entry in select operation_id from public.corpus_provider_operations
  where(provider,backend_id,reserved_name)=(r.provider,r.backend_id,r.resource_name) limit 1001 loop
  operations:=array_append(operations,entry.operation_id);
  if cardinality(operations)>1000 then raise exception 'corpus writer provenance capacity exceeded' using errcode='54000';end if;
 end loop;
 for document in select distinct tenant_id,corpus_id,document_id from public.document_publication_provider_seals
  where(provider,resource_name,resource_id)=(r.provider,r.resource_name,r.physical_id) limit 1001 loop
  documents:=documents+1;if documents>1000 then raise exception 'corpus writer source association capacity exceeded' using errcode='54000';end if;
  -- Bound negative lookups too: a long history of members without operations
  -- must not make an otherwise small provenance result scan without a limit.
  if not exists(select 1 from public.corpus_provider_operations o where(o.tenant_id,o.corpus_id)=(document.tenant_id,document.corpus_id)) then continue;end if;
  document_requests:=0;
  for member in select request_id,member_json->>'shardId' shard_id from public.corpus_build_members
   where(tenant_id,corpus_id,document_id)=(document.tenant_id,document.corpus_id,document.document_id) order by request_id limit 1001 loop
   document_requests:=document_requests+1;requests:=requests+1;
   if document_requests>1000 or requests>10000 then raise exception 'corpus writer request association capacity exceeded' using errcode='54000';end if;
   for entry in select o.operation_id from public.corpus_provider_operations o
    where(o.tenant_id,o.corpus_id,o.request_id,o.shard_id)=(document.tenant_id,document.corpus_id,member.request_id,member.shard_id::integer) limit 1001 loop
    scanned:=scanned+1;
    if scanned>10000 then raise exception 'corpus writer association scan capacity exceeded' using errcode='54000';end if;
    if not entry.operation_id=any(operations) then operations:=array_append(operations,entry.operation_id);end if;
    if cardinality(operations)>1000 then raise exception 'corpus writer provenance capacity exceeded' using errcode='54000';end if;
   end loop;
  end loop;
 end loop;
 if cardinality(operations)=0 then return previous;end if;
 select jsonb_agg(jsonb_build_array(o.operation_id,o.state,o.event_revision,o.last_sequence,o.last_acknowledged_sequence,o.resource_id,o.observation_count)
  order by o.operation_id) into facts from public.corpus_provider_operations o where o.operation_id=any(operations);
 return 'sha256:'||encode(sha256(convert_to(jsonb_build_array('corpus-provider-writers/v1',previous,facts)::text,'UTF8')),'hex');
end $$;
revoke all on function public.rag_publication_writer_fingerprint(uuid) from public;

create function public.rag_corpus_provider_dispatch(p_request uuid,p_tenant text,p_corpus text,p_token uuid,p_fence bigint,p_shard integer,
 p_provider text,p_owner uuid,p_action text,p_body jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare snapshot public.corpus_build_requests%rowtype;attempt public.corpus_shard_attempts%rowtype;intent public.corpus_shard_intents%rowtype;
 o public.corpus_provider_operations%rowtype;s public.corpus_provider_steps%rowtype;previous public.corpus_provider_steps%rowtype;
 backend public.publication_resource_backends%rowtype;session_start timestamptz;operation_uuid uuid;sequence_number integer;kind_value text;
 count_value integer;bytes_value integer;digest_value text;source_digest text;resource_value text;ack_digest text;result jsonb;
 issued boolean:=false;new_lock boolean:=false;is_fresh boolean;owner_hash bytea;position jsonb;obs text;observation_digest text;observation_body jsonb;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'corpus dispatch requires read committed' using errcode='55000';end if;
 if p_fence is null or p_fence<1 or p_shard is null or p_shard not between 0 and 7 or p_provider is null or p_provider not in('milvus','elasticsearch')
  or p_action is null or p_action not in('open','begin','check','ack','unknown','observe')
  or jsonb_typeof(p_body) is distinct from 'object' or octet_length(convert_to(p_body::text,'UTF8'))>8192 then
  raise exception 'invalid corpus dispatch action' using errcode='22023';end if;
 if p_action<>'observe' and(p_owner is null or p_owner::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') then raise exception 'invalid corpus dispatch owner' using errcode='22023';end if;
 owner_hash:=sha256(convert_to(p_owner::text,'UTF8'));is_fresh:=p_action in('open','begin','check');
 -- Historical facts share the same fence order but do not require a live lease.
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 if is_fresh then
  select * into snapshot from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) for update;
  if not found then raise exception 'corpus dispatch request unavailable' using errcode='P0002';end if;
  if not snapshot.members_sealed or snapshot.state<>'building' or snapshot.fence<>p_fence or snapshot.lease_token is distinct from p_token
   or snapshot.lease_expires_at<=clock_timestamp() then raise exception 'corpus dispatch lease changed' using errcode='P0001';end if;
  if p_action='open' then perform public.rag_assert_corpus_build_current(snapshot);else perform public.rag_assert_corpus_feed_headers(snapshot);end if;
 end if;
 select * into attempt from public.corpus_shard_attempts where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,p_request,p_fence) and plan_sealed;
 select * into intent from public.corpus_shard_intents where(tenant_id,corpus_id,request_id,build_fence,shard_id)=(p_tenant,p_corpus,p_request,p_fence,p_shard);
 if attempt.attempt_id is null or intent.physical_generation is null then raise exception 'nonempty sealed corpus intent unavailable' using errcode='P0002';end if;
 operation_uuid:=case when p_provider='milvus' then intent.milvus_operation_id else intent.elasticsearch_operation_id end;
 select * into o from public.corpus_provider_operations where operation_id=operation_uuid for update;
 if p_action='open' then
  if p_body-'backendId'-'backendIdentity'<>'{}'::jsonb or not p_body ?& array['backendId','backendIdentity']
   or jsonb_typeof(p_body->'backendId') is distinct from 'string' or coalesce(p_body->>'backendId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
   or jsonb_typeof(p_body->'backendIdentity') is distinct from 'string' or length(p_body->>'backendIdentity') not between 1 and 256
   or p_body->>'backendIdentity'<>btrim(p_body->>'backendIdentity') or p_body->>'backendIdentity' ~ '[[:cntrl:]]' then
   raise exception 'invalid corpus backend binding' using errcode='22023';end if;
  select * into backend from public.publication_resource_backends where provider=p_provider and backend_id=(p_body->>'backendId')::uuid
   and verified and backend_identity=p_body->>'backendIdentity';
  if not found then raise exception 'a separately attested corpus backend is required' using errcode='42501';end if;
  select backend_start into session_start from pg_catalog.pg_stat_activity where pid=pg_backend_pid();
  if o.operation_id is null then
   if not public.rag_corpus_dispatch_owner_held(operation_uuid) then
    if not pg_try_advisory_lock(hashtextextended('corpus-provider-owner/v1:'||operation_uuid::text,0)) then raise exception 'corpus operation owner is active' using errcode='P0001';end if;
    new_lock:=true;
   end if;
   insert into public.corpus_provider_operations(operation_id,tenant_id,corpus_id,request_id,build_fence,shard_id,provider,attempt_id,physical_generation,
    plan_digest,snapshot_digest,index_fingerprint,reserved_name,backend_id,backend_identity,owner_token_hash,owner_pid,owner_backend_start,owner_marker,expected_row_count)
   values(operation_uuid,p_tenant,p_corpus,p_request,p_fence,p_shard,p_provider,attempt.attempt_id,intent.physical_generation,
    attempt.plan_digest,attempt.snapshot_digest,attempt.index_fingerprint,case when p_provider='milvus' then intent.milvus_reserved_name else intent.elasticsearch_reserved_name end,
    backend.backend_id,backend.backend_identity,owner_hash,pg_backend_pid(),session_start,
    public.rag_corpus_build_hash(array['corpus-provider-owner/v1',p_tenant,p_corpus,p_request::text,p_fence::text,attempt.attempt_id::text,p_provider,
     operation_uuid::text,intent.physical_generation::text,attempt.plan_digest,backend.backend_id::text,backend.backend_identity]),intent.chunk_count) returning * into o;
  elsif o.owner_token_hash is distinct from owner_hash or o.owner_pid<>pg_backend_pid() or o.owner_backend_start is distinct from session_start
   or not public.rag_corpus_dispatch_owner_held(o.operation_id) or(o.backend_id,o.backend_identity) is distinct from(backend.backend_id,backend.backend_identity) then
   raise exception 'corpus operation cannot change its owner or backend' using errcode='P0001';
  end if;
 else
  if o.operation_id is null then raise exception 'corpus operation unavailable' using errcode='P0002';end if;
  if p_action<>'observe' and o.owner_token_hash is distinct from owner_hash then raise exception 'corpus operation owner differs' using errcode='P0001';end if;
  if is_fresh then
   select backend_start into session_start from pg_catalog.pg_stat_activity where pid=pg_backend_pid();
   if (p_action='check' and o.state<>'open') or o.owner_pid<>pg_backend_pid() or o.owner_backend_start is distinct from session_start or not public.rag_corpus_dispatch_owner_held(o.operation_id) then
    raise exception 'corpus operation is quarantined, completed or no longer owned' using errcode='P0001';end if;
   if o.resource_id is not null then perform public.rag_corpus_dispatch_pin(o,o.resource_id);end if;
  end if;
  if p_body->'sequence' is null or jsonb_typeof(p_body->'sequence') is distinct from 'number'
   or coalesce(p_body->>'sequence','') !~ '^[1-9][0-9]{0,4}$' or(p_body->>'sequence')::integer>13504
   or jsonb_typeof(p_body->'commandDigest') is distinct from 'string' or coalesce(p_body->>'commandDigest','') !~ '^sha256:[0-9a-f]{64}$' then
   raise exception 'invalid corpus command identity' using errcode='22023';end if;
  sequence_number:=(p_body->>'sequence')::integer;digest_value:=p_body->>'commandDigest';
  select * into s from public.corpus_provider_steps where(operation_id,sequence)=(operation_uuid,sequence_number) for update;
  if p_action='begin' then
   if p_body-'sequence'-'kind'-'commandDigest'-'rowCount'-'encodedBytes'-'first'-'last'-'sourceBatchDigest'<>'{}'::jsonb
    or not p_body ?& array['sequence','kind','commandDigest','rowCount','encodedBytes','first','last','sourceBatchDigest']
    or jsonb_typeof(p_body->'kind') is distinct from 'string' or coalesce(p_body->>'kind','') not in('create','index','insert','flush','load','refresh','write_block')
    or jsonb_typeof(p_body->'rowCount') is distinct from 'number' or coalesce(p_body->>'rowCount','') !~ '^(0|[1-9][0-9]?)$'
    or(p_body->>'rowCount')::integer>64 or jsonb_typeof(p_body->'encodedBytes') is distinct from 'number'
    or coalesce(p_body->>'encodedBytes','') !~ '^[1-9][0-9]{0,6}$' or(p_body->>'encodedBytes')::integer>1048576 then
    raise exception 'invalid bounded corpus command' using errcode='22023';end if;
   kind_value:=p_body->>'kind';count_value:=(p_body->>'rowCount')::integer;bytes_value:=(p_body->>'encodedBytes')::integer;
   source_digest:=p_body->>'sourceBatchDigest';
   if kind_value='insert' then
    if count_value<1 or jsonb_typeof(p_body->'sourceBatchDigest') is distinct from 'string' or coalesce(source_digest,'') !~ '^sha256:[0-9a-f]{64}$' then raise exception 'invalid corpus source batch' using errcode='22023';end if;
    foreach position in array array[p_body->'first',p_body->'last'] loop
     if jsonb_typeof(position) is distinct from 'object' or position-'documentId'-'chunkIndex'<>'{}'::jsonb or not position ?& array['documentId','chunkIndex']
      or jsonb_typeof(position->'documentId') is distinct from 'string' or length(position->>'documentId') not between 1 and 256
      or position->>'documentId'<>btrim(position->>'documentId') or position->>'documentId' ~ '[[:cntrl:]]'
      or jsonb_typeof(position->'chunkIndex') is distinct from 'number' or coalesce(position->>'chunkIndex','') !~ '^(0|[1-9][0-9]{0,2})$' then
      raise exception 'invalid corpus source position' using errcode='22023';end if;
    end loop;
   elsif count_value<>0 or p_body->'first'<>'null'::jsonb or p_body->'last'<>'null'::jsonb or p_body->'sourceBatchDigest'<>'null'::jsonb then
    raise exception 'control command cannot contain source rows' using errcode='22023';end if;
   if s.operation_id is not null then
    if(s.kind,s.command_digest,s.row_count,s.encoded_bytes,s.first_position,s.last_position,s.source_batch_digest)
     is distinct from(kind_value,digest_value,count_value,bytes_value,nullif(p_body->'first','null'::jsonb),nullif(p_body->'last','null'::jsonb),source_digest) then
     raise exception 'corpus command replay differs' using errcode='P0001';end if;
   else
    if o.state<>'open' or sequence_number<>o.last_sequence+1 or o.last_sequence<>o.last_acknowledged_sequence then raise exception 'corpus command has an unresolved predecessor or quarantine' using errcode='P0001';end if;
    select * into previous from public.corpus_provider_steps where(operation_id,sequence)=(operation_uuid,o.last_acknowledged_sequence);
    if o.last_sequence=0 then
     if kind_value<>'create' then raise exception 'corpus command must begin with create' using errcode='P0001';end if;
    elsif p_provider='milvus' then
     if(previous.kind='create' and kind_value<>'index') or(previous.kind in('index','insert') and kind_value not in('insert','flush'))
      or(previous.kind='flush' and kind_value<>'load') or previous.kind='load' then raise exception 'invalid Milvus command stage' using errcode='P0001';end if;
    elsif(previous.kind in('create','insert') and kind_value not in('insert','refresh')) or(previous.kind='refresh' and kind_value<>'write_block') or previous.kind='write_block' then
     raise exception 'invalid Elasticsearch command stage' using errcode='P0001';end if;
    if kind_value='insert' then
     if o.acknowledged_rows+count_value>o.expected_row_count then raise exception 'corpus command row capacity exceeded' using errcode='54000';end if;
     if public.rag_corpus_dispatch_source_batch(operation_uuid,sequence_number,count_value,p_body->'first',p_body->'last') is distinct from source_digest then
      raise exception 'corpus batch source digest differs' using errcode='P0038';end if;
    elsif kind_value in('flush','load','refresh','write_block') and o.acknowledged_rows<>o.expected_row_count then
     raise exception 'corpus command source is incomplete' using errcode='P0001';end if;
    insert into public.corpus_provider_steps(operation_id,sequence,kind,command_digest,source_batch_digest,row_count,encoded_bytes,first_position,last_position)
     values(operation_uuid,sequence_number,kind_value,digest_value,source_digest,count_value,bytes_value,nullif(p_body->'first','null'::jsonb),nullif(p_body->'last','null'::jsonb)) returning * into s;
    update public.corpus_provider_operations set last_sequence=sequence_number,event_revision=event_revision+1 where operation_id=operation_uuid returning * into o;issued:=true;
   end if;
  else
   if s.operation_id is null or s.command_digest is distinct from digest_value then raise exception 'corpus command is unavailable or differs' using errcode='P0001';end if;
   if p_action in('check','unknown') then
    if p_body-'sequence'-'commandDigest'<>'{}'::jsonb or not p_body ?& array['sequence','commandDigest'] then raise exception 'invalid corpus command action' using errcode='22023';end if;
    if p_action='check' and s.state<>'started' then raise exception 'corpus command permit is no longer pending' using errcode='P0001';end if;
    if p_action='unknown' then
     if s.state<>'acknowledged' then
      if s.state='started' then update public.corpus_provider_steps set state='unknown',unknown_recorded=true where(operation_id,sequence)=(operation_uuid,sequence_number) returning * into s;end if;
      if o.state<>'unknown' then update public.corpus_provider_operations set state='unknown',event_revision=event_revision+1 where operation_id=operation_uuid returning * into o;end if;
      if o.resource_id is not null then perform public.rag_corpus_dispatch_pin(o,o.resource_id);end if;
     end if;
    end if;
   elsif p_action='ack' then
    if p_body-'sequence'-'commandDigest'-'resourceId'-'acknowledgementDigest'<>'{}'::jsonb or not p_body ?& array['sequence','commandDigest','resourceId','acknowledgementDigest']
     or jsonb_typeof(p_body->'resourceId') is distinct from 'string' or jsonb_typeof(p_body->'acknowledgementDigest') is distinct from 'string'
     or coalesce(p_body->>'acknowledgementDigest','') !~ '^sha256:[0-9a-f]{64}$' then raise exception 'invalid corpus acknowledgement' using errcode='22023';end if;
    resource_value:=p_body->>'resourceId';ack_digest:=p_body->>'acknowledgementDigest';
    if(p_provider='milvus' and resource_value !~ '^[1-9][0-9]{0,18}$') or(p_provider='elasticsearch' and resource_value !~ '^[A-Za-z0-9_-]{1,128}$') then raise exception 'invalid actual corpus resource identity' using errcode='22023';end if;
    if o.resource_id is not null and o.resource_id<>resource_value then raise exception 'corpus actual resource changed' using errcode='P0001';end if;
    if s.state='acknowledged' then
     if(s.resource_id,s.acknowledgement_digest) is distinct from(resource_value,ack_digest) then raise exception 'corpus acknowledgement replay differs' using errcode='P0001';end if;
    else
     if s.kind<>'create' and o.resource_id is null then raise exception 'corpus actual resource has not been bound' using errcode='P0001';end if;
     perform public.rag_corpus_dispatch_pin(o,resource_value);
     update public.corpus_provider_steps set state='acknowledged',resource_id=resource_value,acknowledgement_digest=ack_digest,acknowledged_at=clock_timestamp()
      where(operation_id,sequence)=(operation_uuid,sequence_number) returning * into s;
     update public.corpus_provider_operations set resource_id=resource_value,last_acknowledged_sequence=sequence_number,
      acknowledged_rows=acknowledged_rows+s.row_count,
      last_document_id=case when s.kind='insert' then s.last_position->>'documentId' else last_document_id end,
      last_chunk_index=case when s.kind='insert' then(s.last_position->>'chunkIndex')::integer else last_chunk_index end,
      state=case when state='unknown' then 'unknown' when(p_provider='milvus' and s.kind='load')or(p_provider='elasticsearch' and s.kind='write_block') then 'completed' else state end,
      event_revision=event_revision+1 where operation_id=operation_uuid returning * into o;
    end if;
   elsif p_action='observe' then
    if p_body-'sequence'-'commandDigest'-'resourceId'-'observation'-'observationDigest'<>'{}'::jsonb
     or not p_body ?& array['sequence','commandDigest','resourceId','observation','observationDigest']
     or jsonb_typeof(p_body->'observation') is distinct from 'string' or coalesce(p_body->>'observation','') not in('absent','matching','mismatch')
     or jsonb_typeof(p_body->'observationDigest') is distinct from 'string' or coalesce(p_body->>'observationDigest','') !~ '^sha256:[0-9a-f]{64}$' then raise exception 'invalid corpus observation' using errcode='22023';end if;
    obs:=p_body->>'observation';resource_value:=p_body->>'resourceId';observation_digest:=p_body->>'observationDigest';
    if(obs='absent' and p_body->'resourceId'<>'null'::jsonb) or(obs<>'absent' and(jsonb_typeof(p_body->'resourceId') is distinct from 'string'
     or(p_provider='milvus' and resource_value !~ '^[1-9][0-9]{0,18}$') or(p_provider='elasticsearch' and resource_value !~ '^[A-Za-z0-9_-]{1,128}$'))) then
     raise exception 'invalid observed corpus resource identity' using errcode='22023';end if;
    if o.observation_count>=128 then raise exception 'corpus observation capacity exceeded' using errcode='54000';end if;
    if s.state='started' then
     update public.corpus_provider_steps set state='unknown',unknown_recorded=true where(operation_id,sequence)=(operation_uuid,sequence_number) returning * into s;
     if o.state<>'unknown' then update public.corpus_provider_operations set state='unknown',event_revision=event_revision+1 where operation_id=operation_uuid returning * into o;end if;
    end if;
    if obs='matching' then
     if(o.resource_id is null and s.kind<>'create')or(o.resource_id is not null and o.resource_id<>resource_value) then raise exception 'observed corpus resource differs' using errcode='P0001';end if;
     if o.resource_id is null or s.state<>'acknowledged' then
      update public.corpus_provider_operations set state='unknown',resource_id=coalesce(resource_id,resource_value),event_revision=event_revision+1 where operation_id=operation_uuid returning * into o;
     end if;
     perform public.rag_corpus_dispatch_pin(o,resource_value);
    end if;
    observation_body:=jsonb_build_object('sequence',sequence_number,'commandDigest',digest_value,'resourceId',resource_value,'observation',obs,'observationDigest',observation_digest);
    insert into public.corpus_provider_observations(operation_id,observation_sequence,sequence,command_digest,resource_id,observation,observation_digest)
     values(operation_uuid,o.observation_count+1,sequence_number,digest_value,resource_value,obs,observation_digest);
    update public.corpus_provider_operations set observation_count=observation_count+1,latest_observation=observation_body,event_revision=event_revision+1 where operation_id=operation_uuid returning * into o;
   end if;
  end if;
 end if;
 if is_fresh and snapshot.lease_expires_at<=clock_timestamp() then raise exception 'corpus dispatch lease expired during admission' using errcode='P0001';end if;
 result:=jsonb_build_object('profile','corpus-provider-dispatch/v1','operation',public.rag_corpus_dispatch_operation_receipt(o),
  'step',case when s.operation_id is null then null else public.rag_corpus_dispatch_step_receipt(s) end,'issued',issued);
 if octet_length(convert_to(result::text,'UTF8'))>32768 then raise exception 'corpus dispatch receipt capacity exceeded' using errcode='54000';end if;
 return result;
exception when others then
 if new_lock then perform pg_advisory_unlock(hashtextextended('corpus-provider-owner/v1:'||operation_uuid::text,0));end if;
 raise;
end $$;
revoke all on function public.rag_corpus_provider_dispatch(uuid,text,text,uuid,bigint,integer,text,uuid,text,jsonb) from public;

create function public.rag_read_corpus_provider_dispatch(p_request uuid,p_tenant text,p_corpus text,p_fence bigint,p_shard integer,p_provider text,p_after integer,p_limit integer) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare o public.corpus_provider_operations%rowtype;items jsonb;result jsonb;last_sequence integer;has_more boolean;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_fence is null or p_fence<1 or p_shard is null or p_shard not between 0 and 7 or p_provider is null or p_provider not in('milvus','elasticsearch')
  or p_after is null or p_after not between 0 and 13504 or p_limit is null or p_limit not between 1 and 100 then raise exception 'invalid corpus dispatch read' using errcode='22023';end if;
 select * into o from public.corpus_provider_operations where(tenant_id,corpus_id,request_id,build_fence,shard_id,provider)=(p_tenant,p_corpus,p_request,p_fence,p_shard,p_provider);
 if not found then return null;end if;
 select coalesce(jsonb_agg(public.rag_corpus_dispatch_step_receipt(x) order by x.sequence),'[]'::jsonb),max(x.sequence) into items,last_sequence
  from(select * from public.corpus_provider_steps where operation_id=o.operation_id and sequence>p_after order by sequence limit p_limit)x;
 has_more:=last_sequence is not null and last_sequence<o.last_sequence;
 result:=jsonb_build_object('profile','corpus-provider-dispatch-page/v1','operation',public.rag_corpus_dispatch_operation_receipt(o),'steps',items,'nextAfterSequence',case when has_more then last_sequence else null end);
 if octet_length(convert_to(result::text,'UTF8'))>1048576 then raise exception 'corpus dispatch read capacity exceeded' using errcode='54000';end if;
 return result;
end $$;
revoke all on function public.rag_read_corpus_provider_dispatch(uuid,text,text,bigint,integer,text,integer,integer) from public;
