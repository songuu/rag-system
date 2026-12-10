-- Only the independent trusted coordinator may certify a native service lineage.
-- The database records that authority's evidence; hashes are not remote RPC barriers.
create table public.corpus_trusted_seal_attempts (
 seal_attempt_id uuid primary key default gen_random_uuid(),tenant_id text not null,corpus_id text not null,request_id uuid not null,
 build_fence bigint not null check(build_fence>0),shard_id integer not null check(shard_id between 0 and 7),
 attempt_id uuid not null,plan_digest text not null,snapshot_digest text not null,index_fingerprint text not null,physical_generation uuid not null,
 configuration_digest text not null,service_token_hash bytea not null check(octet_length(service_token_hash)=32),
 service_pid integer not null,service_backend_start timestamptz not null,
 state text not null default 'open' check(state in('open','unknown','sealed')),
 expected_row_count integer not null check(expected_row_count between 1 and 13500),manifest_digest text,row_count integer,
 seal_body_digest text,event_revision bigint not null default 1 check(event_revision>0),
 root_activation_allowed boolean not null default false check(not root_activation_allowed),
 physical_deletion_authorized boolean not null default false check(not physical_deletion_authorized),
 created_at timestamptz not null default clock_timestamp(),
 unique(tenant_id,corpus_id,request_id,build_fence,shard_id),
 foreign key(tenant_id,corpus_id,request_id,build_fence,shard_id) references public.corpus_shard_intents(tenant_id,corpus_id,request_id,build_fence,shard_id),
 check(plan_digest ~ '^sha256:[0-9a-f]{64}$' and snapshot_digest ~ '^sha256:[0-9a-f]{64}$'
  and index_fingerprint ~ '^sha256:[0-9a-f]{64}$' and configuration_digest ~ '^sha256:[0-9a-f]{64}$'),
 check((state='sealed' and manifest_digest is not null and row_count is not null and seal_body_digest is not null
  and manifest_digest ~ '^sha256:[0-9a-f]{64}$' and row_count=expected_row_count and seal_body_digest ~ '^sha256:[0-9a-f]{64}$')
  or(state<>'sealed' and manifest_digest is null and row_count is null and seal_body_digest is null))
);
create table public.corpus_provider_trusted_seals (
 seal_attempt_id uuid not null references public.corpus_trusted_seal_attempts(seal_attempt_id),
 provider text not null check(provider in('milvus','elasticsearch')),operation_id uuid not null unique,
 backend_id uuid not null,backend_identity text not null,reserved_name text not null,
 writer_username text not null,writer_role text not null,observer_username text not null,observer_role text not null,admin_username text not null,
 state text not null default 'registered' check(state in('registered','written','drained','sealed','unknown')),resource_id text,
 event_count integer not null default 0 check(event_count between 0 and 128),
 last_acknowledged_sequence integer not null default 0 check(last_acknowledged_sequence>=0 and last_acknowledged_sequence<=event_count),
 writer_settlement_digest text,writer_fence_digest text,isolation_digest text,schema_digest text,readback_digest text,
 verification_profile text,seal_digest text,operation_event_revision bigint,
 resource_reference_id uuid references public.publication_resources(id),resource_epoch bigint,
 primary key(seal_attempt_id,provider),foreign key(provider,backend_id) references public.publication_resource_backends(provider,backend_id),
 unique(provider,writer_username),unique(provider,writer_role),unique(provider,observer_username),unique(provider,observer_role),
 check(length(writer_username) between 1 and 32 and length(writer_role) between 1 and 32 and length(observer_username) between 1 and 32 and length(observer_role) between 1 and 32),
 check(admin_username not in(writer_username,writer_role,observer_username,observer_role)),
 check(resource_id is null or(provider='milvus' and resource_id ~ '^[1-9][0-9]{0,18}$')or(provider='elasticsearch' and resource_id ~ '^[A-Za-z0-9_-]{1,128}$')),
 check(writer_settlement_digest is null or writer_settlement_digest ~ '^sha256:[0-9a-f]{64}$'),
 check(writer_fence_digest is null or writer_fence_digest ~ '^sha256:[0-9a-f]{64}$'),
 check(isolation_digest is null or isolation_digest ~ '^sha256:[0-9a-f]{64}$'),
 check(schema_digest is null or schema_digest ~ '^sha256:[0-9a-f]{64}$'),
 check(readback_digest is null or readback_digest ~ '^sha256:[0-9a-f]{64}$'),
 check(seal_digest is null or seal_digest ~ '^sha256:[0-9a-f]{64}$'),
 check(state not in('written','drained','sealed') or resource_id is not null),
 check(state not in('drained','sealed') or(writer_settlement_digest is not null and writer_fence_digest is not null and isolation_digest is not null)),
 check(state<>'sealed' or(schema_digest is not null and readback_digest is not null and seal_digest is not null and operation_event_revision is not null and operation_event_revision>0
  and resource_reference_id is not null and resource_epoch is not null and resource_epoch>0 and verification_profile is not null
  and verification_profile=case when provider='milvus' then 'milvus-corpus-auth-fenced-strong/v1' else 'elasticsearch-corpus-auth-write-block-pit/v1' end))
);
create unique index corpus_trusted_seal_actual_resource on public.corpus_provider_trusted_seals(provider,backend_id,resource_id) where resource_id is not null;
create table public.corpus_trusted_seal_events (
 seal_attempt_id uuid not null,provider text not null,sequence integer not null check(sequence between 1 and 128),
 kind text not null check(kind in('create_writer_role','create_writer_user','assign_writer_role','grant_writer','create_observer_role','create_observer_user',
  'assign_observer_role','grant_observer','revoke_writer','remove_writer_role','delete_writer_user','drop_writer_role','disable_writer',
  'revoke_observer','remove_observer_role','retire_observer_user','retire_observer_role')),
 event_digest text not null check(event_digest ~ '^sha256:[0-9a-f]{64}$'),state text not null default 'started' check(state in('started','acknowledged','unknown')),
 unknown_recorded boolean not null default false,acknowledgement_digest text check(acknowledgement_digest ~ '^sha256:[0-9a-f]{64}$'),
 started_at timestamptz not null default clock_timestamp(),acknowledged_at timestamptz,
 primary key(seal_attempt_id,provider,sequence),foreign key(seal_attempt_id,provider) references public.corpus_provider_trusted_seals(seal_attempt_id,provider),
 check((state='acknowledged' and acknowledgement_digest is not null and acknowledged_at is not null)
  or(state<>'acknowledged' and acknowledgement_digest is null and acknowledged_at is null))
);
revoke all on public.corpus_trusted_seal_attempts,public.corpus_provider_trusted_seals,public.corpus_trusted_seal_events from public;

-- Base32 keeps the full UUID (no truncation) within Milvus' actor length budget.
create function public.rag_corpus_trusted_actor(p_operation uuid,p_kind text) returns text
language plpgsql immutable strict set search_path=pg_catalog as $$
declare bytes bytea:=uuid_send(p_operation);alphabet text:='abcdefghijklmnopqrstuvwxyz234567';encoded text:='';prefix text;value integer;bit integer;j integer;
begin
 prefix:=case p_kind when 'writer_user' then 'csw_' when 'writer_role' then 'cswr_' when 'observer_user' then 'cso_' when 'observer_role' then 'csor_' end;
 if prefix is null then raise exception 'invalid trusted corpus actor kind' using errcode='22023';end if;
 for i in 0..25 loop
  value:=0;
  for j in 0..4 loop
   bit:=i*5+j;value:=value*2;
   if bit<128 then value:=value+((get_byte(bytes,bit/8)>>(7-bit%8))&1);end if;
  end loop;
  encoded:=encoded||substr(alphabet,value+1,1);
 end loop;
 return prefix||encoded;
end $$;
revoke all on function public.rag_corpus_trusted_actor(uuid,text) from public;

create function public.rag_corpus_trusted_provider_receipt(p public.corpus_provider_trusted_seals) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('provider',p.provider,'operationId',p.operation_id::text,'backendId',p.backend_id::text,'backendIdentity',p.backend_identity,'reservedName',p.reserved_name,
  'writerUsername',p.writer_username,'writerRole',p.writer_role,'observerUsername',p.observer_username,'observerRole',p.observer_role,'adminUsername',p.admin_username,
  'state',p.state,'resourceId',p.resource_id,'eventCount',p.event_count,'lastAcknowledgedSequence',p.last_acknowledged_sequence,
  'writerSettlementDigest',p.writer_settlement_digest,'writerFenceDigest',p.writer_fence_digest,'isolationDigest',p.isolation_digest,
  'schemaDigest',p.schema_digest,'readbackDigest',p.readback_digest,'verificationProfile',p.verification_profile,'sealDigest',p.seal_digest)
$$;
revoke all on function public.rag_corpus_trusted_provider_receipt(public.corpus_provider_trusted_seals) from public;
create function public.rag_corpus_trusted_seal_receipt(p public.corpus_trusted_seal_attempts) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('profile','corpus-trusted-seal-attempt/v1','sealAttemptId',p.seal_attempt_id::text,'requestId',p.request_id::text,
  'tenantId',p.tenant_id,'corpusId',p.corpus_id,'buildFence',p.build_fence::text,'shardId',p.shard_id,'attemptId',p.attempt_id::text,
  'planDigest',p.plan_digest,'snapshotDigest',p.snapshot_digest,'indexFingerprint',p.index_fingerprint,'physicalGeneration',p.physical_generation::text,
  'configurationDigest',p.configuration_digest,'state',p.state,'expectedRowCount',p.expected_row_count,'manifestDigest',p.manifest_digest,'rowCount',p.row_count,
  'providers',(select jsonb_agg(public.rag_corpus_trusted_provider_receipt(s) order by case when s.provider='milvus' then 0 else 1 end)
   from public.corpus_provider_trusted_seals s where s.seal_attempt_id=p.seal_attempt_id),
  'rootActivationAllowed',false,'physicalDeletionAuthorized',false)
$$;
revoke all on function public.rag_corpus_trusted_seal_receipt(public.corpus_trusted_seal_attempts) from public;

create function public.rag_assert_corpus_trusted_seal_owner(p public.corpus_trusted_seal_attempts,p_secret uuid) returns void
language plpgsql set search_path=pg_catalog as $$
declare started timestamptz;
begin
 select backend_start into started from pg_catalog.pg_stat_activity where pid=pg_backend_pid();
 if p.service_token_hash is distinct from sha256(convert_to(p_secret::text,'UTF8')) or p.service_pid<>pg_backend_pid() or p.service_backend_start is distinct from started then
  raise exception 'trusted corpus service cannot change session or authority' using errcode='P0001';end if;
end $$;
revoke all on function public.rag_assert_corpus_trusted_seal_owner(public.corpus_trusted_seal_attempts,uuid) from public;
create function public.rag_assert_corpus_trusted_seal_current(p public.corpus_trusted_seal_attempts,p_token uuid,p_full boolean) returns void
language plpgsql set search_path=pg_catalog as $$
declare r public.corpus_build_requests%rowtype;
begin
 select * into r from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p.tenant_id,p.corpus_id,p.request_id) for update;
 if not found or not r.members_sealed or r.state<>'building' or r.fence<>p.build_fence or r.lease_token is distinct from p_token or r.lease_expires_at<=clock_timestamp() then
  raise exception 'trusted corpus source lease changed' using errcode='P0001';end if;
 if p_full then perform public.rag_assert_corpus_build_current(r);else perform public.rag_assert_corpus_feed_headers(r);end if;
 if r.lease_expires_at<=clock_timestamp() then raise exception 'trusted corpus lease expired during verification' using errcode='P0001';end if;
end $$;
revoke all on function public.rag_assert_corpus_trusted_seal_current(public.corpus_trusted_seal_attempts,uuid,boolean) from public;

create function public.rag_keep_corpus_trusted_seal_attempt() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE' or(tg_op='UPDATE' and(
  (new.seal_attempt_id,new.tenant_id,new.corpus_id,new.request_id,new.build_fence,new.shard_id,new.attempt_id,new.plan_digest,new.snapshot_digest,new.index_fingerprint,
   new.physical_generation,new.configuration_digest,new.service_token_hash,new.service_pid,new.service_backend_start,new.expected_row_count,new.created_at)
  is distinct from(old.seal_attempt_id,old.tenant_id,old.corpus_id,old.request_id,old.build_fence,old.shard_id,old.attempt_id,old.plan_digest,old.snapshot_digest,old.index_fingerprint,
   old.physical_generation,old.configuration_digest,old.service_token_hash,old.service_pid,old.service_backend_start,old.expected_row_count,old.created_at)
  or(old.state='unknown' and new.state<>'unknown') or(old.state='sealed') or new.event_revision<>old.event_revision+1)) then
  raise exception 'trusted corpus attempt identity or sealed history is immutable' using errcode='23514';end if;return new;
end $$;
revoke all on function public.rag_keep_corpus_trusted_seal_attempt() from public;
create trigger corpus_trusted_seal_attempt_history before update or delete on public.corpus_trusted_seal_attempts for each row execute function public.rag_keep_corpus_trusted_seal_attempt();
create function public.rag_keep_corpus_trusted_provider_seal() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE' or(tg_op='UPDATE' and(
  (new.seal_attempt_id,new.provider,new.operation_id,new.backend_id,new.backend_identity,new.reserved_name,new.writer_username,new.writer_role,new.observer_username,new.observer_role,new.admin_username)
  is distinct from(old.seal_attempt_id,old.provider,old.operation_id,old.backend_id,old.backend_identity,old.reserved_name,old.writer_username,old.writer_role,old.observer_username,old.observer_role,old.admin_username)
  or(old.state='unknown' and new.state<>'unknown') or old.state='sealed' or(old.resource_id is not null and new.resource_id is distinct from old.resource_id)
  or new.event_count<old.event_count or new.last_acknowledged_sequence<old.last_acknowledged_sequence
  or(old.writer_settlement_digest is not null and new.writer_settlement_digest is distinct from old.writer_settlement_digest)
  or(old.writer_fence_digest is not null and new.writer_fence_digest is distinct from old.writer_fence_digest)
  or(old.isolation_digest is not null and new.isolation_digest is distinct from old.isolation_digest))) then
  raise exception 'trusted corpus provider lineage is immutable' using errcode='23514';end if;return new;
end $$;
revoke all on function public.rag_keep_corpus_trusted_provider_seal() from public;
create trigger corpus_provider_trusted_seal_history before update or delete on public.corpus_provider_trusted_seals for each row execute function public.rag_keep_corpus_trusted_provider_seal();
create function public.rag_keep_corpus_trusted_seal_event() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE' or(tg_op='UPDATE' and(
  (new.seal_attempt_id,new.provider,new.sequence,new.kind,new.event_digest,new.started_at) is distinct from(old.seal_attempt_id,old.provider,old.sequence,old.kind,old.event_digest,old.started_at)
  or(old.unknown_recorded and not new.unknown_recorded)
  or(old.state='acknowledged' and(to_jsonb(new)-'unknown_recorded') is distinct from(to_jsonb(old)-'unknown_recorded')))) then
  raise exception 'trusted corpus event history is immutable' using errcode='23514';end if;return new;
end $$;
revoke all on function public.rag_keep_corpus_trusted_seal_event() from public;
create trigger corpus_trusted_seal_event_history before update or delete on public.corpus_trusted_seal_events for each row execute function public.rag_keep_corpus_trusted_seal_event();

create function public.rag_corpus_trusted_seal(p_request uuid,p_tenant text,p_corpus text,p_token uuid,p_fence bigint,p_shard integer,p_service uuid,p_action text,p_body jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare a public.corpus_trusted_seal_attempts%rowtype;p public.corpus_provider_trusted_seals%rowtype;e public.corpus_trusted_seal_events%rowtype;
 r public.corpus_build_requests%rowtype;c public.corpus_shard_attempts%rowtype;i public.corpus_shard_intents%rowtype;o public.corpus_provider_operations%rowtype;
 b public.publication_resource_backends%rowtype;resource public.publication_resources%rowtype;item jsonb;provider_name text;seq integer;kind_value text;event_hash text;
 session_start timestamptz;is_fresh boolean;issued boolean:=false;result jsonb;op uuid;digest_value text;body_hash text;manifest text;count_value integer;
 required text[];missing boolean;profile_value text;seal_value text;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'trusted corpus seal requires read committed' using errcode='55000';end if;
 if p_fence is null or p_fence<1 or p_shard is null or p_shard not between 0 and 7 or p_service is null
  or p_service::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  or p_action is null or p_action not in('open','begin_event','ack_event','unknown','written','drained','seal')
  or jsonb_typeof(p_body) is distinct from 'object' or octet_length(convert_to(p_body::text,'UTF8'))>65536 then
  raise exception 'invalid trusted corpus seal input' using errcode='22023';end if;
 is_fresh:=p_action not in('ack_event','unknown');
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 select * into r from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) for update;
 if not found then raise exception 'trusted corpus request unavailable' using errcode='P0002';end if;
 if is_fresh and(not r.members_sealed or r.state<>'building' or r.fence<>p_fence or r.lease_token is distinct from p_token or r.lease_expires_at<=clock_timestamp()) then
  raise exception 'trusted corpus seal lease changed' using errcode='P0001';end if;
 select * into a from public.corpus_trusted_seal_attempts where(tenant_id,corpus_id,request_id,build_fence,shard_id)=(p_tenant,p_corpus,p_request,p_fence,p_shard) for update;
 if p_action='open' then
  if p_body-'configurationDigest'-'providers'<>'{}'::jsonb or not p_body ?& array['configurationDigest','providers']
   or jsonb_typeof(p_body->'configurationDigest') is distinct from 'string' or coalesce(p_body->>'configurationDigest','') !~ '^sha256:[0-9a-f]{64}$'
   or jsonb_typeof(p_body->'providers') is distinct from 'array' or jsonb_array_length(p_body->'providers')<>2 then raise exception 'invalid trusted corpus configuration' using errcode='22023';end if;
  if a.seal_attempt_id is null then
   perform public.rag_assert_corpus_build_current(r);
   select * into c from public.corpus_shard_attempts where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,p_request,p_fence) and plan_sealed;
   select * into i from public.corpus_shard_intents where(tenant_id,corpus_id,request_id,build_fence,shard_id)=(p_tenant,p_corpus,p_request,p_fence,p_shard);
   if c.attempt_id is null or i.physical_generation is null then raise exception 'nonempty corpus shard unavailable' using errcode='P0002';end if;
   if exists(select 1 from public.corpus_provider_operations where operation_id in(i.milvus_operation_id,i.elasticsearch_operation_id)) then
    raise exception 'existing corpus writer cannot be upgraded into a trusted lineage' using errcode='P0001';end if;
   select backend_start into session_start from pg_catalog.pg_stat_activity where pid=pg_backend_pid();
   insert into public.corpus_trusted_seal_attempts(tenant_id,corpus_id,request_id,build_fence,shard_id,attempt_id,plan_digest,snapshot_digest,index_fingerprint,physical_generation,
    configuration_digest,service_token_hash,service_pid,service_backend_start,expected_row_count)
   values(p_tenant,p_corpus,p_request,p_fence,p_shard,c.attempt_id,c.plan_digest,c.snapshot_digest,c.index_fingerprint,i.physical_generation,
    p_body->>'configurationDigest',sha256(convert_to(p_service::text,'UTF8')),pg_backend_pid(),session_start,i.chunk_count) returning * into a;
   for n in 0..1 loop
    item:=p_body->'providers'->n;provider_name:=case when n=0 then 'milvus' else 'elasticsearch' end;
    if jsonb_typeof(item) is distinct from 'object' or item-'provider'-'backendId'-'backendIdentity'-'adminUsername'<>'{}'::jsonb
     or not item ?& array['provider','backendId','backendIdentity','adminUsername'] or item->>'provider' is distinct from provider_name
     or jsonb_typeof(item->'backendId') is distinct from 'string' or coalesce(item->>'backendId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     or jsonb_typeof(item->'backendIdentity') is distinct from 'string' or length(item->>'backendIdentity') not between 1 and 256
     or item->>'backendIdentity'<>btrim(item->>'backendIdentity') or item->>'backendIdentity' ~ '[[:cntrl:]]'
     or jsonb_typeof(item->'adminUsername') is distinct from 'string' or length(item->>'adminUsername') not between 1 and 128
     or item->>'adminUsername'<>btrim(item->>'adminUsername') or item->>'adminUsername' ~ '[[:cntrl:]]' then raise exception 'invalid trusted corpus backend identity' using errcode='22023';end if;
    select * into b from public.publication_resource_backends where(provider,backend_id,backend_identity)=(provider_name,(item->>'backendId')::uuid,item->>'backendIdentity') and verified;
    if not found then raise exception 'independent backend attestation required' using errcode='42501';end if;
    op:=case when n=0 then i.milvus_operation_id else i.elasticsearch_operation_id end;
    insert into public.corpus_provider_trusted_seals(seal_attempt_id,provider,operation_id,backend_id,backend_identity,reserved_name,writer_username,writer_role,observer_username,observer_role,admin_username)
    values(a.seal_attempt_id,provider_name,op,b.backend_id,b.backend_identity,case when n=0 then i.milvus_reserved_name else i.elasticsearch_reserved_name end,
     public.rag_corpus_trusted_actor(op,'writer_user'),public.rag_corpus_trusted_actor(op,'writer_role'),public.rag_corpus_trusted_actor(op,'observer_user'),public.rag_corpus_trusted_actor(op,'observer_role'),item->>'adminUsername');
   end loop;
  else
   perform public.rag_assert_corpus_trusted_seal_owner(a,p_service);
   if a.configuration_digest is distinct from p_body->>'configurationDigest' or p_body->'providers' is distinct from(
    select jsonb_agg(jsonb_build_object('provider',x.provider,'backendId',x.backend_id::text,'backendIdentity',x.backend_identity,'adminUsername',x.admin_username)
     order by case when x.provider='milvus' then 0 else 1 end) from public.corpus_provider_trusted_seals x where x.seal_attempt_id=a.seal_attempt_id) then
    raise exception 'trusted corpus configuration replay differs' using errcode='P0001';end if;
   perform public.rag_assert_corpus_trusted_seal_current(a,p_token,true);
  end if;
 else
  if a.seal_attempt_id is null then raise exception 'trusted corpus seal attempt unavailable' using errcode='P0002';end if;
  if is_fresh then
   perform public.rag_assert_corpus_trusted_seal_owner(a,p_service);
   perform public.rag_assert_corpus_trusted_seal_current(a,p_token,p_action='seal');
  elsif a.service_token_hash is distinct from sha256(convert_to(p_service::text,'UTF8')) then raise exception 'trusted corpus service token differs' using errcode='P0001';end if;
  if a.state='unknown' and is_fresh then raise exception 'trusted corpus seal is quarantined' using errcode='P0001';end if;
  if p_action='seal' then
   if p_body-'manifestDigest'-'rowCount'-'providers'<>'{}'::jsonb or not p_body ?& array['manifestDigest','rowCount','providers']
    or jsonb_typeof(p_body->'manifestDigest') is distinct from 'string' or coalesce(p_body->>'manifestDigest','') !~ '^sha256:[0-9a-f]{64}$'
    or jsonb_typeof(p_body->'rowCount') is distinct from 'number' or coalesce(p_body->>'rowCount','') !~ '^[1-9][0-9]{0,4}$'
    or jsonb_typeof(p_body->'providers') is distinct from 'array' or jsonb_array_length(p_body->'providers')<>2 then raise exception 'invalid trusted corpus pair seal' using errcode='22023';end if;
   manifest:=p_body->>'manifestDigest';count_value:=(p_body->>'rowCount')::integer;body_hash:='sha256:'||encode(sha256(convert_to(p_body::text,'UTF8')),'hex');
   if count_value<>a.expected_row_count then raise exception 'trusted corpus seal row count differs' using errcode='P0001';end if;
   if a.state='sealed' then
    if a.seal_body_digest is distinct from body_hash then raise exception 'trusted corpus sealed replay differs' using errcode='P0001';end if;
   else
    for n in 0..1 loop
     provider_name:=case when n=0 then 'milvus' else 'elasticsearch' end;item:=p_body->'providers'->n;
     if jsonb_typeof(item) is distinct from 'object' or item-'provider'-'resourceId'-'schemaDigest'-'readbackDigest'-'isolationDigest'<>'{}'::jsonb
      or not item ?& array['provider','resourceId','schemaDigest','readbackDigest','isolationDigest'] or item->>'provider' is distinct from provider_name
      or jsonb_typeof(item->'resourceId') is distinct from 'string' then raise exception 'invalid trusted corpus provider seal' using errcode='22023';end if;
     foreach digest_value in array array[item->>'schemaDigest',item->>'readbackDigest',item->>'isolationDigest'] loop
      if digest_value is null or digest_value !~ '^sha256:[0-9a-f]{64}$' then raise exception 'invalid trusted corpus seal digest' using errcode='22023';end if;
     end loop;
     select * into p from public.corpus_provider_trusted_seals where(seal_attempt_id,provider)=(a.seal_attempt_id,provider_name) for update;
     if p.state<>'drained' or p.resource_id is distinct from item->>'resourceId' or p.isolation_digest is distinct from item->>'isolationDigest'
      or p.event_count<>p.last_acknowledged_sequence then raise exception 'trusted corpus provider is not drained' using errcode='P0001';end if;
     foreach kind_value in array array['retire_observer_user','retire_observer_role'] loop
      if not exists(select 1 from public.corpus_trusted_seal_events where(seal_attempt_id,provider,kind,state)=(a.seal_attempt_id,provider_name,kind_value,'acknowledged') and not unknown_recorded) then
       raise exception 'trusted corpus observer retirement incomplete' using errcode='P0001';end if;
     end loop;
     select * into o from public.corpus_provider_operations where operation_id=p.operation_id for update;
     if not found or o.state<>'completed' or o.last_sequence<>o.last_acknowledged_sequence or o.acknowledged_rows<>a.expected_row_count
      or(o.backend_id,o.backend_identity,o.reserved_name,o.resource_id) is distinct from(p.backend_id,p.backend_identity,p.reserved_name,p.resource_id)
      or exists(select 1 from public.corpus_provider_steps where operation_id=p.operation_id and(state<>'acknowledged' or unknown_recorded)) then
      raise exception 'trusted corpus writer lineage changed' using errcode='P0001';end if;
     select x.* into resource from public.publication_resources x join public.publication_resource_pin_members m on m.resource_id=x.id
      where m.pin_id=o.publisher_pin_id and x.provider=p.provider and x.backend_id=p.backend_id and x.physical_id=p.resource_id for update of x;
     if not found or resource.state<>'live' then raise exception 'trusted corpus actual resource is unavailable or GC fenced' using errcode='P0001';end if;
     if not exists(select 1 from public.publication_resource_backends where(provider,backend_id,backend_identity,verified)=(p.provider,p.backend_id,p.backend_identity,true)) then
      raise exception 'trusted corpus backend attestation changed' using errcode='P0001';end if;
     profile_value:=case when n=0 then 'milvus-corpus-auth-fenced-strong/v1' else 'elasticsearch-corpus-auth-write-block-pit/v1' end;
     seal_value:=public.rag_corpus_build_hash(array['corpus-trusted-provider-seal/v1',a.seal_attempt_id::text,p.provider,p.operation_id::text,a.request_id::text,a.tenant_id,a.corpus_id,a.build_fence::text,
      a.shard_id::text,a.attempt_id::text,a.plan_digest,a.snapshot_digest,a.index_fingerprint,a.physical_generation::text,a.configuration_digest,p.backend_id::text,p.backend_identity,p.reserved_name,p.resource_id,
      p.writer_username,p.writer_role,p.observer_username,p.observer_role,p.admin_username,p.writer_settlement_digest,p.writer_fence_digest,p.isolation_digest,
      item->>'schemaDigest',item->>'readbackDigest',manifest,count_value::text,profile_value,o.event_revision::text,p.event_count::text,resource.id::text,resource.epoch::text]);
     update public.corpus_provider_trusted_seals set state='sealed',schema_digest=item->>'schemaDigest',readback_digest=item->>'readbackDigest',verification_profile=profile_value,
      seal_digest=seal_value,operation_event_revision=o.event_revision,resource_reference_id=resource.id,resource_epoch=resource.epoch where(seal_attempt_id,provider)=(a.seal_attempt_id,provider_name);
    end loop;
    update public.corpus_trusted_seal_attempts set state='sealed',manifest_digest=manifest,row_count=count_value,seal_body_digest=body_hash,event_revision=event_revision+1
     where seal_attempt_id=a.seal_attempt_id returning * into a;
   end if;
  else
   provider_name:=p_body->>'provider';
   if jsonb_typeof(p_body->'provider') is distinct from 'string' or provider_name not in('milvus','elasticsearch') then raise exception 'invalid trusted corpus provider' using errcode='22023';end if;
   select * into p from public.corpus_provider_trusted_seals where(seal_attempt_id,provider)=(a.seal_attempt_id,provider_name) for update;
   if a.state='sealed' and p_action not in('ack_event','unknown') then raise exception 'trusted corpus seal is immutable' using errcode='P0001';end if;
   if p_action in('begin_event','ack_event','unknown') then
    if jsonb_typeof(p_body->'sequence') is distinct from 'number' or coalesce(p_body->>'sequence','') !~ '^[1-9][0-9]{0,2}$'
     or(p_body->>'sequence')::integer>128 or jsonb_typeof(p_body->'eventDigest') is distinct from 'string' or coalesce(p_body->>'eventDigest','') !~ '^sha256:[0-9a-f]{64}$' then
     raise exception 'invalid trusted corpus event identity' using errcode='22023';end if;
    seq:=(p_body->>'sequence')::integer;event_hash:=p_body->>'eventDigest';
    select * into e from public.corpus_trusted_seal_events where(seal_attempt_id,provider,sequence)=(a.seal_attempt_id,provider_name,seq) for update;
    if p_action='begin_event' then
     if p_body-'provider'-'sequence'-'kind'-'eventDigest'<>'{}'::jsonb or not p_body ?& array['provider','sequence','kind','eventDigest']
      or jsonb_typeof(p_body->'kind') is distinct from 'string' then raise exception 'invalid trusted corpus event' using errcode='22023';end if;
     kind_value:=p_body->>'kind';
     if kind_value not in('create_writer_role','create_writer_user','assign_writer_role','grant_writer','create_observer_role','create_observer_user',
      'assign_observer_role','grant_observer','revoke_writer','remove_writer_role','delete_writer_user','drop_writer_role','disable_writer','revoke_observer','remove_observer_role','retire_observer_user','retire_observer_role') then
      raise exception 'unknown trusted corpus event kind' using errcode='22023';end if;
     if e.sequence is not null then
      if(e.kind,e.event_digest) is distinct from(kind_value,event_hash) then raise exception 'trusted corpus event replay differs' using errcode='P0001';end if;
     else
      if a.state<>'open' or p.state='unknown' or p.event_count<>p.last_acknowledged_sequence or seq<>p.event_count+1 then raise exception 'trusted corpus event predecessor unresolved' using errcode='P0001';end if;
      if(p.state='registered' and kind_value not in('create_writer_role','create_writer_user','assign_writer_role','grant_writer','create_observer_role','create_observer_user','assign_observer_role','grant_observer'))
       or(p.state='written' and kind_value not in('revoke_writer','remove_writer_role','delete_writer_user','drop_writer_role','disable_writer'))
       or(p.state='drained' and kind_value not in('revoke_observer','remove_observer_role','retire_observer_user','retire_observer_role')) then raise exception 'trusted corpus event stage differs' using errcode='P0001';end if;
      insert into public.corpus_trusted_seal_events(seal_attempt_id,provider,sequence,kind,event_digest) values(a.seal_attempt_id,provider_name,seq,kind_value,event_hash);
      update public.corpus_provider_trusted_seals set event_count=seq where(seal_attempt_id,provider)=(a.seal_attempt_id,provider_name) returning * into p;issued:=true;
      update public.corpus_trusted_seal_attempts set event_revision=event_revision+1 where seal_attempt_id=a.seal_attempt_id returning * into a;
     end if;
    elsif p_action='ack_event' then
     if p_body-'provider'-'sequence'-'eventDigest'-'acknowledgementDigest'<>'{}'::jsonb or not p_body ?& array['provider','sequence','eventDigest','acknowledgementDigest']
      or jsonb_typeof(p_body->'acknowledgementDigest') is distinct from 'string' or coalesce(p_body->>'acknowledgementDigest','') !~ '^sha256:[0-9a-f]{64}$' then raise exception 'invalid trusted corpus event acknowledgement' using errcode='22023';end if;
     if e.sequence is null or e.event_digest is distinct from event_hash then raise exception 'trusted corpus event unavailable' using errcode='P0001';end if;
     if e.state='acknowledged' then
      if e.acknowledgement_digest is distinct from p_body->>'acknowledgementDigest' then raise exception 'trusted corpus event acknowledgement replay differs' using errcode='P0001';end if;
     else
      update public.corpus_trusted_seal_events set state='acknowledged',acknowledgement_digest=p_body->>'acknowledgementDigest',acknowledged_at=clock_timestamp()
       where(seal_attempt_id,provider,sequence)=(a.seal_attempt_id,provider_name,seq);
      update public.corpus_provider_trusted_seals set last_acknowledged_sequence=seq where(seal_attempt_id,provider)=(a.seal_attempt_id,provider_name) returning * into p;
      update public.corpus_trusted_seal_attempts set event_revision=event_revision+1 where seal_attempt_id=a.seal_attempt_id returning * into a;
     end if;
    else
     if p_body-'provider'-'sequence'-'eventDigest'<>'{}'::jsonb or not p_body ?& array['provider','sequence','eventDigest'] then raise exception 'invalid trusted corpus unknown fact' using errcode='22023';end if;
     if e.sequence is null or e.event_digest is distinct from event_hash then raise exception 'trusted corpus event unavailable' using errcode='P0001';end if;
     if not e.unknown_recorded then
      if a.state='sealed' then raise exception 'trusted corpus sealed uncertainty cannot alter history' using errcode='P0001';end if;
      update public.corpus_trusted_seal_events set state=case when state='acknowledged' then state else 'unknown' end,unknown_recorded=true
       where(seal_attempt_id,provider,sequence)=(a.seal_attempt_id,provider_name,seq);
      update public.corpus_provider_trusted_seals set state='unknown' where seal_attempt_id=a.seal_attempt_id and state<>'unknown';
      if a.state<>'unknown' then update public.corpus_trusted_seal_attempts set state='unknown',event_revision=event_revision+1 where seal_attempt_id=a.seal_attempt_id returning * into a;end if;
      select * into p from public.corpus_provider_trusted_seals where(seal_attempt_id,provider)=(a.seal_attempt_id,provider_name);
     end if;
    end if;
   elsif p_action='written' then
    if p_body-'provider'-'resourceId'<>'{}'::jsonb or not p_body ?& array['provider','resourceId'] or jsonb_typeof(p_body->'resourceId') is distinct from 'string' then raise exception 'invalid trusted corpus written fact' using errcode='22023';end if;
    if p.state not in('registered','written') or p.event_count<>p.last_acknowledged_sequence then raise exception 'trusted corpus provisioning incomplete' using errcode='P0001';end if;
    required:=case when provider_name='milvus' then array['create_writer_role','create_writer_user','assign_writer_role','grant_writer','create_observer_role','create_observer_user','assign_observer_role','grant_observer']
     else array['create_writer_role','create_writer_user','create_observer_role','create_observer_user'] end;
    foreach kind_value in array required loop
     if not exists(select 1 from public.corpus_trusted_seal_events where(seal_attempt_id,provider,kind,state)=(a.seal_attempt_id,provider_name,kind_value,'acknowledged') and not unknown_recorded) then raise exception 'trusted corpus principal provisioning incomplete' using errcode='P0001';end if;
    end loop;
    select * into o from public.corpus_provider_operations where operation_id=p.operation_id for update;
    if not found or o.state<>'completed' or o.acknowledged_rows<>a.expected_row_count or o.last_sequence<>o.last_acknowledged_sequence
     or(o.tenant_id,o.corpus_id,o.request_id,o.build_fence,o.shard_id,o.attempt_id,o.plan_digest,o.snapshot_digest,o.index_fingerprint,o.physical_generation,o.backend_id,o.backend_identity,o.reserved_name,o.resource_id)
     is distinct from(a.tenant_id,a.corpus_id,a.request_id,a.build_fence,a.shard_id,a.attempt_id,a.plan_digest,a.snapshot_digest,a.index_fingerprint,a.physical_generation,p.backend_id,p.backend_identity,p.reserved_name,p_body->>'resourceId')
     or exists(select 1 from public.corpus_provider_steps where operation_id=p.operation_id and(state<>'acknowledged' or unknown_recorded)) then raise exception 'trusted corpus native writer lineage incomplete' using errcode='P0001';end if;
    if p.resource_id is not null and p.resource_id<>o.resource_id then raise exception 'trusted corpus actual resource changed' using errcode='P0001';end if;
    if p.state='registered' then
     update public.corpus_provider_trusted_seals set state='written',resource_id=o.resource_id where(seal_attempt_id,provider)=(a.seal_attempt_id,provider_name) returning * into p;
     update public.corpus_trusted_seal_attempts set event_revision=event_revision+1 where seal_attempt_id=a.seal_attempt_id returning * into a;
    end if;
   elsif p_action='drained' then
    if p_body-'provider'-'resourceId'-'writerSettlementDigest'-'writerFenceDigest'-'isolationDigest'<>'{}'::jsonb
     or not p_body ?& array['provider','resourceId','writerSettlementDigest','writerFenceDigest','isolationDigest'] or jsonb_typeof(p_body->'resourceId') is distinct from 'string' then raise exception 'invalid trusted corpus drainage evidence' using errcode='22023';end if;
    foreach digest_value in array array[p_body->>'writerSettlementDigest',p_body->>'writerFenceDigest',p_body->>'isolationDigest'] loop
     if digest_value is null or digest_value !~ '^sha256:[0-9a-f]{64}$' then raise exception 'invalid trusted corpus drainage digest' using errcode='22023';end if;
    end loop;
    if p.state not in('written','drained') or p.resource_id is distinct from p_body->>'resourceId' or p.event_count<>p.last_acknowledged_sequence
     or exists(select 1 from public.corpus_trusted_seal_events where seal_attempt_id=a.seal_attempt_id and(state<>'acknowledged' or unknown_recorded)) then raise exception 'trusted corpus writer is not safely settled' using errcode='P0001';end if;
    -- A later builder journal fact must invalidate drainage, even after written.
    select * into o from public.corpus_provider_operations where operation_id=p.operation_id for update;
    if not found or o.state<>'completed' or o.acknowledged_rows<>a.expected_row_count or o.last_sequence<>o.last_acknowledged_sequence
     or(o.tenant_id,o.corpus_id,o.request_id,o.build_fence,o.shard_id,o.attempt_id,o.plan_digest,o.snapshot_digest,o.index_fingerprint,o.physical_generation,o.backend_id,o.backend_identity,o.reserved_name,o.resource_id)
     is distinct from(a.tenant_id,a.corpus_id,a.request_id,a.build_fence,a.shard_id,a.attempt_id,a.plan_digest,a.snapshot_digest,a.index_fingerprint,a.physical_generation,p.backend_id,p.backend_identity,p.reserved_name,p.resource_id)
     or exists(select 1 from public.corpus_provider_steps where operation_id=p.operation_id and(state<>'acknowledged' or unknown_recorded)) then
     raise exception 'trusted corpus native writer changed before drainage' using errcode='P0001';end if;
    required:=case when provider_name='milvus' then array['revoke_writer','remove_writer_role','delete_writer_user','drop_writer_role'] else array['disable_writer','delete_writer_user','drop_writer_role'] end;
    foreach kind_value in array required loop
     if not exists(select 1 from public.corpus_trusted_seal_events where(seal_attempt_id,provider,kind,state)=(a.seal_attempt_id,provider_name,kind_value,'acknowledged') and not unknown_recorded) then raise exception 'trusted corpus writer fence incomplete' using errcode='P0001';end if;
    end loop;
    if p.state='drained' then
     if(p.writer_settlement_digest,p.writer_fence_digest,p.isolation_digest) is distinct from(p_body->>'writerSettlementDigest',p_body->>'writerFenceDigest',p_body->>'isolationDigest') then raise exception 'trusted corpus drainage replay differs' using errcode='P0001';end if;
    else
     update public.corpus_provider_trusted_seals set state='drained',writer_settlement_digest=p_body->>'writerSettlementDigest',writer_fence_digest=p_body->>'writerFenceDigest',isolation_digest=p_body->>'isolationDigest'
      where(seal_attempt_id,provider)=(a.seal_attempt_id,provider_name) returning * into p;
     update public.corpus_trusted_seal_attempts set event_revision=event_revision+1 where seal_attempt_id=a.seal_attempt_id returning * into a;
    end if;
   end if;
  end if;
 end if;
 if is_fresh and r.lease_expires_at<=clock_timestamp() then raise exception 'trusted corpus lease expired during action' using errcode='P0001';end if;
 result:=jsonb_build_object('profile','corpus-trusted-seal-action/v1','attempt',public.rag_corpus_trusted_seal_receipt(a),
  'provider',case when p_action in('open','seal') then null else public.rag_corpus_trusted_provider_receipt(p) end,'issued',issued);
 if octet_length(convert_to(result::text,'UTF8'))>65536 then raise exception 'trusted corpus seal receipt capacity exceeded' using errcode='54000';end if;
 return result;
end $$;
revoke all on function public.rag_corpus_trusted_seal(uuid,text,text,uuid,bigint,integer,uuid,text,jsonb) from public;

create function public.rag_read_corpus_trusted_seal(p_request uuid,p_tenant text,p_corpus text,p_fence bigint,p_shard integer) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a public.corpus_trusted_seal_attempts%rowtype;result jsonb;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_fence is null or p_fence<1 or p_shard is null or p_shard not between 0 and 7 then raise exception 'invalid trusted corpus history scope' using errcode='22023';end if;
 select * into a from public.corpus_trusted_seal_attempts where(tenant_id,corpus_id,request_id,build_fence,shard_id)=(p_tenant,p_corpus,p_request,p_fence,p_shard);
 if not found then return null;end if;
 result:=public.rag_corpus_trusted_seal_receipt(a);
 if octet_length(convert_to(result::text,'UTF8'))>65536 then raise exception 'trusted corpus seal history capacity exceeded' using errcode='54000';end if;
 return result;
end $$;
revoke all on function public.rag_read_corpus_trusted_seal(uuid,text,text,bigint,integer) from public;
