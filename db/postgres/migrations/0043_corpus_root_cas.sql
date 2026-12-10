-- Private candidate roots. Document publication remains the online authority.
-- JSONB has already normalized object keys: duplicate source-text keys are not observable here.
create table public.corpus_publication_heads (
 tenant_id text not null,corpus_id text not null,revision bigint not null default 0 check(revision>=0),
 visibility_epoch bigint not null default 0 check(visibility_epoch>=0),active_root_id uuid,
 online_layout_mode text not null default 'document' check(online_layout_mode='document'),
 online_activation_allowed boolean not null default false check(not online_activation_allowed),
 primary key(tenant_id,corpus_id),foreign key(tenant_id,corpus_id) references public.corpora(tenant_id,id)
);
create table public.corpus_publication_operations (
 operation_id uuid primary key,tenant_id text not null,corpus_id text not null,request_id uuid not null,build_fence bigint not null check(build_fence>0),
 root_id uuid not null unique check(root_id=operation_id),state text not null default 'prepared' check(state in('prepared','committed')),
 expected_head_revision bigint not null check(expected_head_revision>=0),expected_visibility_epoch bigint not null check(expected_visibility_epoch>=0),expected_root_id uuid,
 actor_json jsonb not null,acl_fingerprint text not null,identity_json jsonb not null,selections_json jsonb not null,captured_shards_json jsonb not null,
 lease_token_hash bytea not null check(octet_length(lease_token_hash)=32),intent_digest text not null,
 committed_receipt jsonb,created_at timestamptz not null default clock_timestamp(),committed_at timestamptz,
 foreign key(tenant_id,corpus_id,request_id) references public.corpus_build_requests(tenant_id,corpus_id,request_id),
 check(acl_fingerprint ~ '^sha256:[0-9a-f]{64}$' and intent_digest ~ '^sha256:[0-9a-f]{64}$'),
 check((state='prepared' and committed_receipt is null and committed_at is null)or(state='committed' and committed_receipt is not null and committed_at is not null)),
 check(octet_length(captured_shards_json::text)<=65536)
);
create unique index corpus_publication_committed_request on public.corpus_publication_operations(tenant_id,corpus_id,request_id,build_fence) where state='committed';
create index corpus_publication_operation_scope on public.corpus_publication_operations(tenant_id,corpus_id,operation_id);
create index corpus_publication_operation_request on public.corpus_publication_operations(tenant_id,corpus_id,request_id);
create index corpus_publication_operation_expected_root on public.corpus_publication_operations(expected_root_id);
create table public.corpus_publication_roots (
 root_id uuid primary key references public.publication_resource_roots(id),operation_id uuid not null unique references public.corpus_publication_operations(operation_id),
 tenant_id text not null,corpus_id text not null,request_id uuid not null,build_fence bigint not null check(build_fence>0),generation bigint not null check(generation>0),
 published_visibility_epoch bigint not null check(published_visibility_epoch>=0),config_head_version bigint not null,config_revision bigint not null,
 config_digest text not null,index_fingerprint text not null,layout_digest text not null,member_digest text not null,source_fingerprint text not null,snapshot_digest text not null,plan_digest text not null,
 document_count integer not null check(document_count between 1 and 1000),chunk_count integer not null check(chunk_count between 1 and 100000),resource_vector_digest text not null,root_digest text not null,
 online_layout_mode text not null default 'document' check(online_layout_mode='document'),online_activation_allowed boolean not null default false check(not online_activation_allowed),
 physical_deletion_authorized boolean not null default false check(not physical_deletion_authorized),
 foreign key(tenant_id,corpus_id,request_id) references public.corpus_build_requests(tenant_id,corpus_id,request_id),
 check(root_id=operation_id),check(config_head_version>=config_revision and config_revision>0)
);
alter table public.corpus_publication_heads add foreign key(active_root_id) references public.corpus_publication_roots(root_id);
alter table public.corpus_publication_operations add foreign key(expected_root_id) references public.corpus_publication_roots(root_id);
create index corpus_publication_root_scope on public.corpus_publication_roots(tenant_id,corpus_id,generation);
create index corpus_publication_root_request on public.corpus_publication_roots(tenant_id,corpus_id,request_id);
create index corpus_publication_head_root on public.corpus_publication_heads(active_root_id);
create table public.corpus_publication_root_members (
 root_id uuid not null references public.corpus_publication_roots(root_id),document_id text collate "C" not null,member_json jsonb not null,
 primary key(root_id,document_id),check(member_json->>'documentId'=document_id)
);
create table public.corpus_publication_root_shards (
 root_id uuid not null references public.corpus_publication_roots(root_id),shard_id integer not null check(shard_id between 0 and 7),input_digest text not null,
 physical_generation uuid not null,manifest_digest text not null,row_count integer not null check(row_count between 1 and 13500),
 seal_attempt_id uuid not null references public.corpus_trusted_seal_attempts(seal_attempt_id),reused_from_root_id uuid references public.corpus_publication_roots(root_id),providers_json jsonb not null,
 primary key(root_id,shard_id),check(jsonb_typeof(providers_json)='array' and jsonb_array_length(providers_json)=2)
);
create index corpus_publication_root_shard_seal on public.corpus_publication_root_shards(seal_attempt_id);
create index corpus_publication_root_shard_reused on public.corpus_publication_root_shards(reused_from_root_id);
create table public.corpus_publication_reader_pins (
 pin_id uuid primary key references public.publication_resource_pins(pin_id),secret_hash bytea not null check(octet_length(secret_hash)=32),
 tenant_id text not null,corpus_id text not null,root_id uuid not null references public.corpus_publication_roots(root_id),head_revision bigint not null,visibility_epoch bigint not null,
 actor_json jsonb not null,trust_json jsonb not null,acl_fingerprint text not null,view_json jsonb not null,view_digest text not null,resource_vector_digest text not null,
 check(octet_length(view_json::text)<=65536)
);
create index corpus_publication_reader_pin_root on public.corpus_publication_reader_pins(root_id);
revoke all on public.corpus_publication_heads,public.corpus_publication_operations,public.corpus_publication_roots,public.corpus_publication_root_members,public.corpus_publication_root_shards,public.corpus_publication_reader_pins from public;

create function public.rag_assert_corpus_root_actor(p_actor jsonb,p_tenant text,p_corpus text,p_publisher boolean,p_trust text[]) returns text
language plpgsql set search_path=pg_catalog as $$
declare a record;principal record;workspace record;knowledge record;credential record;effective text;frames text[];normalized text[];
begin
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'corpus root admission requires read committed' using errcode='55000';end if;
 if p_tenant is null or p_tenant !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' or p_corpus is null or p_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
  or p_publisher is null or jsonb_typeof(p_actor) is distinct from 'object' or p_actor-'actorId'-'accessMode'-'role'-'apiCredentialId'<>'{}'::jsonb
  or not p_actor ?& array['actorId','accessMode','role','apiCredentialId'] or jsonb_typeof(p_actor->'actorId') is distinct from 'string'
  or coalesce(p_actor->>'actorId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  or p_actor->>'accessMode' is distinct from 'oidc' or coalesce(p_actor->>'role','') not in('viewer','member','admin','owner')
  or (p_actor->'apiCredentialId'<>'null'::jsonb and(jsonb_typeof(p_actor->'apiCredentialId') is distinct from 'string' or coalesce(p_actor->>'apiCredentialId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')) then
  raise exception 'invalid corpus root OIDC actor or scope' using errcode='22023';end if;
 if p_trust is null or array_position(p_trust,null) is not null or cardinality(p_trust)>4 then raise exception 'invalid corpus root trust' using errcode='22023';end if;
 select coalesce(array_agg(x order by n),'{}'::text[]) into normalized from unnest(array['trusted','reviewed','external','quarantined']) with ordinality t(x,n) where x=any(p_trust);
 if cardinality(normalized)<>cardinality(p_trust) or (p_publisher and cardinality(p_trust)<>0)or(not p_publisher and cardinality(p_trust)=0) then raise exception 'invalid corpus root trust' using errcode='22023';end if;
 select * into a from public.rag_lock_ingestion_authorization(p_actor->>'actorId',p_tenant,p_corpus,p_actor->>'apiCredentialId');
 if not found then raise exception 'corpus root actor authorization unavailable' using errcode='42501';end if;
 select x into effective from unnest(array['viewer','member','admin','owner']) with ordinality t(x,n)
 where x in(a.workspace_role,a.knowledge_role,a.credential_role) order by n limit 1;
 if effective is distinct from p_actor->>'role' or(p_publisher and effective='viewer')or('quarantined'=any(p_trust) and effective not in('admin','owner')) then
  raise exception 'corpus root effective role differs or insufficient' using errcode='42501';end if;
 select id,issuer,subject,disabled,xmin::text version into principal from public.rag_auth_principals where id=p_actor->>'actorId';
 select principal_id,tenant_id,role,xmin::text version into workspace from public.rag_workspace_members where(principal_id,tenant_id)=(principal.id,p_tenant);
 select principal_id,tenant_id,corpus_id,role,xmin::text version into knowledge from public.rag_knowledge_members where(principal_id,tenant_id,corpus_id)=(principal.id,p_tenant,p_corpus);
 frames:=array['corpus-root/acl/v1',p_actor->>'actorId',p_actor->>'accessMode',p_actor->>'role',coalesce(p_actor->>'apiCredentialId','null'),p_tenant,p_corpus,
 principal.id,principal.issuer,principal.subject,principal.version,principal.disabled::text,workspace.principal_id,workspace.tenant_id,workspace.version,workspace.role,
 knowledge.principal_id,knowledge.tenant_id,knowledge.corpus_id,knowledge.version,knowledge.role];
 if p_actor->>'apiCredentialId' is null then frames:=frames||array['no-credential'];else
  select id,principal_id,tenant_id,corpus_id,role,revoked_at,expires_at,xmin::text version into credential from public.rag_auth_api_credentials where id=p_actor->>'apiCredentialId';
  if credential.id is null or credential.revoked_at is not null or credential.expires_at<=clock_timestamp() then raise exception 'corpus root credential expired or revoked' using errcode='42501';end if;
  frames:=frames||array[credential.id,credential.principal_id,credential.tenant_id,credential.corpus_id,credential.version,credential.role,coalesce(credential.revoked_at::text,'null'),credential.expires_at::text];
 end if;
 return public.rag_corpus_build_hash(frames);
end $$;
create function public.rag_corpus_root_head_receipt(p public.corpus_publication_heads,p_acl text) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('profile','corpus-publication-head/v1','tenantId',p.tenant_id,'corpusId',p.corpus_id,'headRevision',p.revision::text,'visibilityEpoch',p.visibility_epoch::text,
 'rootId',p.active_root_id::text,'aclFingerprint',p_acl,'onlineLayoutMode','document','onlineActivationAllowed',false,'physicalDeletionAuthorized',false)
$$;
create function public.rag_corpus_root_resource_vector(p_root uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(jsonb_build_object('shardId',s.shard_id,'inputDigest',s.input_digest,'physicalGeneration',s.physical_generation::text,'manifestDigest',s.manifest_digest,'rowCount',s.row_count,
 'sealAttemptId',s.seal_attempt_id::text,'reusedFromRootId',s.reused_from_root_id::text,'providers',s.providers_json) order by s.shard_id),'[]'::jsonb)
 from public.corpus_publication_root_shards s where root_id=p_root
$$;
create function public.rag_corpus_root_binding_digest(p_root uuid) returns text
language sql stable set search_path=pg_catalog as $$
 select public.rag_corpus_build_hash(array['corpus-root/binding/v1',r.root_id::text,r.operation_id::text,r.tenant_id,r.corpus_id,r.request_id::text,r.build_fence::text,r.generation::text,r.published_visibility_epoch::text,
 r.config_head_version::text,r.config_revision::text,r.config_digest,r.index_fingerprint,r.layout_digest,r.member_digest,r.source_fingerprint,r.snapshot_digest,r.plan_digest,r.document_count::text,r.chunk_count::text,r.resource_vector_digest])
 from public.corpus_publication_roots r where r.root_id=p_root
$$;
create function public.rag_corpus_root_intent_digest(p_operation uuid) returns text
language plpgsql stable set search_path=pg_catalog as $$
declare o public.corpus_publication_operations%rowtype;s jsonb;p jsonb;frames text[];vector text;
begin
 select * into o from public.corpus_publication_operations where operation_id=p_operation;
 if not found then return null;end if;
 frames:=array['corpus-root/resources/v1',o.tenant_id,o.corpus_id,jsonb_array_length(o.captured_shards_json)::text];
 for s in select value from jsonb_array_elements(o.captured_shards_json) loop
  frames:=frames||array[s->>'shardId',s->>'inputDigest',s->>'physicalGeneration',s->>'manifestDigest',s->>'rowCount',s->>'sealAttemptId',coalesce(s->>'reusedFromRootId','null')];
  for p in select value from jsonb_array_elements(s->'providers') loop frames:=frames||array[p->>'provider',p->>'operationId',p->>'operationEventRevision',p->>'backendId',p->>'backendIdentity',p->>'resourceReferenceId',p->>'resourceId',p->>'resourceName',p->>'sealDigest',p->>'sealResourceEpoch',p->>'resourceEpoch'];end loop;
 end loop;vector:=public.rag_corpus_build_hash(frames);
 return public.rag_corpus_build_hash(array['corpus-root/intent/v1',o.operation_id::text,o.tenant_id,o.corpus_id,o.request_id::text,o.build_fence::text,o.expected_head_revision::text,o.expected_visibility_epoch::text,coalesce(o.expected_root_id::text,'null'),
 o.actor_json->>'actorId',o.actor_json->>'accessMode',o.actor_json->>'role',coalesce(o.actor_json->>'apiCredentialId','null'),o.acl_fingerprint,
 o.identity_json->>'configHeadVersion',o.identity_json->>'configRevision',o.identity_json->>'configDigest',o.identity_json->>'indexFingerprint',o.identity_json->>'layoutDigest',o.identity_json->>'memberDigest',o.identity_json->>'sourceFingerprint',o.identity_json->>'snapshotDigest',o.identity_json->>'planDigest',o.identity_json->>'documentCount',o.identity_json->>'chunkCount',vector]);
end $$;
create function public.rag_corpus_root_operation_receipt(p public.corpus_publication_operations) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare r public.corpus_publication_roots%rowtype;root jsonb;result jsonb;
begin
 select * into r from public.corpus_publication_roots where root_id=p.root_id;
 if found then root:=jsonb_build_object('profile','corpus-publication-root/v1','rootId',r.root_id::text,'operationId',r.operation_id::text,'tenantId',r.tenant_id,'corpusId',r.corpus_id,'requestId',r.request_id::text,'buildFence',r.build_fence::text,
 'generation',r.generation::text,'publishedVisibilityEpoch',r.published_visibility_epoch::text,'configHeadVersion',r.config_head_version::text,'configRevision',r.config_revision::text,'configDigest',r.config_digest,'indexFingerprint',r.index_fingerprint,
 'layoutDigest',r.layout_digest,'memberDigest',r.member_digest,'sourceFingerprint',r.source_fingerprint,'snapshotDigest',r.snapshot_digest,'planDigest',r.plan_digest,'documentCount',r.document_count,'chunkCount',r.chunk_count,
 'shards',public.rag_corpus_root_resource_vector(r.root_id),'resourceVectorDigest',r.resource_vector_digest,'rootDigest',r.root_digest,'onlineLayoutMode','document','onlineActivationAllowed',false,'physicalDeletionAuthorized',false);end if;
 result:=jsonb_build_object('profile','corpus-publication-operation/v1','operationId',p.operation_id::text,'tenantId',p.tenant_id,'corpusId',p.corpus_id,'requestId',p.request_id::text,'buildFence',p.build_fence::text,'state',p.state,
 'expected',jsonb_build_object('headRevision',p.expected_head_revision::text,'visibilityEpoch',p.expected_visibility_epoch::text,'rootId',p.expected_root_id::text),'actor',p.actor_json,'identity',p.identity_json,'aclFingerprint',p.acl_fingerprint,'intentDigest',p.intent_digest,'capturedShards',p.captured_shards_json,'root',root,
 'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
 if octet_length(result::text)>65536 then raise exception 'corpus root operation exceeds DTO capacity' using errcode='54000';end if;return result;
end $$;
create function public.rag_corpus_root_view_receipt(p public.corpus_publication_roots,h public.corpus_publication_heads,p_actor jsonb,p_trust text[],p_acl text) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare frames text[];result jsonb;root jsonb;t text[];
begin
 select array_agg(x order by n) into t from unnest(array['trusted','reviewed','external','quarantined']) with ordinality v(x,n) where x=any(p_trust);
 frames:=array['corpus-root/view/v1',p.tenant_id,p.corpus_id,p_actor->>'actorId',p_actor->>'accessMode',p_actor->>'role',coalesce(p_actor->>'apiCredentialId','null'),cardinality(t)::text]||t||array[h.revision::text,h.visibility_epoch::text,p_acl,p.root_digest,p.resource_vector_digest];
 select public.rag_corpus_root_operation_receipt(o)->'root' into root from public.corpus_publication_operations o where operation_id=p.operation_id;
 result:=jsonb_build_object('profile','corpus-root-view/v1','tenantId',p.tenant_id,'corpusId',p.corpus_id,'actor',p_actor,'trust',to_jsonb(t),'headRevision',h.revision::text,'visibilityEpoch',h.visibility_epoch::text,
 'aclFingerprint',p_acl,'root',root,'viewDigest',public.rag_corpus_build_hash(frames),'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
 if octet_length(result::text)>65536 then raise exception 'corpus root view exceeds DTO capacity' using errcode='54000';end if;return result;
end $$;
create function public.rag_assert_corpus_root_sources(p_request uuid,p_tenant text,p_corpus text,p_full boolean) returns void
language plpgsql set search_path=pg_catalog as $$
declare r public.corpus_build_requests%rowtype;
begin
 select * into r from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) for share;
 if not found or not r.members_sealed then raise exception 'corpus root snapshot unavailable' using errcode='P0038';end if;
 if p_full then perform public.rag_assert_corpus_build_current(r);else perform public.rag_assert_corpus_feed_headers(r);end if;
end $$;
-- Validate the immutable seal chain again; a root never launders late unknown evidence.
create function public.rag_assert_corpus_root_resources(p_operation uuid,p_committed boolean) returns void
language plpgsql set search_path=pg_catalog as $$
declare o public.corpus_publication_operations%rowtype;r public.corpus_publication_roots%rowtype;s jsonb;p jsonb;a public.corpus_trusted_seal_attempts%rowtype;
 seal public.corpus_provider_trusted_seals%rowtype;j public.corpus_provider_operations%rowtype;resource public.publication_resources%rowtype;v jsonb;frames text[];digest text;expected_epoch bigint;rr public.publication_resource_roots%rowtype;predicted jsonb:='[]';provider_vector jsonb;
begin
 select * into o from public.corpus_publication_operations where operation_id=p_operation;
 if not found then raise exception 'corpus root operation unavailable' using errcode='P0002';end if;
 if p_committed then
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
   or(select count(*) from public.corpus_publication_root_members m where m.root_id=r.root_id)<>r.document_count
   or exists(select 1 from public.corpus_build_members m where(m.tenant_id,m.corpus_id,m.request_id)=(o.tenant_id,o.corpus_id,o.request_id) and not exists(select 1 from public.corpus_publication_root_members rm where rm.root_id=r.root_id and rm.document_id=m.document_id and rm.member_json=m.member_json))
   or(select coalesce(sum((value->>'rowCount')::integer),0) from jsonb_array_elements(v))<>r.chunk_count then
   raise exception 'corpus root restored members, shards or immutable operation binding incomplete' using errcode='P0001';end if;
 else v:=o.captured_shards_json;end if;
 if jsonb_array_length(v) not between 1 and 8 then raise exception 'corpus root resource capacity invalid' using errcode='P0001';end if;
 -- All journal authority precedes resource locks, matching dispatch and seal admission.
 for s in select value from jsonb_array_elements(v) order by(value->>'shardId')::integer loop
  select * into a from public.corpus_trusted_seal_attempts where seal_attempt_id=(s->>'sealAttemptId')::uuid for share;
  if not found or a.state<>'sealed' or(a.tenant_id,a.corpus_id,a.shard_id,a.physical_generation::text,a.manifest_digest,a.row_count)
   is distinct from(o.tenant_id,o.corpus_id,(s->>'shardId')::integer,s->>'physicalGeneration',s->>'manifestDigest',(s->>'rowCount')::integer) then
   raise exception 'corpus root trusted seal binding differs' using errcode='P0001';end if;
  if not p_committed and s->>'reusedFromRootId' is null and(a.request_id,a.build_fence,a.plan_digest,a.snapshot_digest,a.index_fingerprint)
   is distinct from(o.request_id,o.build_fence,o.identity_json->>'planDigest',o.identity_json->>'snapshotDigest',o.identity_json->>'indexFingerprint') then
   raise exception 'corpus root new seal provenance differs' using errcode='P0001';end if;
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
 for resource in select x.* from public.publication_resources x where x.id in
  (select(pv->>'resourceReferenceId')::uuid from jsonb_array_elements(v) sv cross join lateral jsonb_array_elements(sv->'providers') pv)
  order by x.provider,x.backend_id,x.physical_id for update loop null;end loop;
 frames:=array['corpus-root/resources/v1',o.tenant_id,o.corpus_id,jsonb_array_length(v)::text];
 for s in select value from jsonb_array_elements(v) loop
  frames:=frames||array[s->>'shardId',s->>'inputDigest',s->>'physicalGeneration',s->>'manifestDigest',s->>'rowCount',s->>'sealAttemptId',coalesce(s->>'reusedFromRootId','null')];
  for p in select value from jsonb_array_elements(s->'providers') loop
   select * into resource from public.publication_resources where id=(p->>'resourceReferenceId')::uuid;
   if not found or resource.state<>'live' or resource.epoch::text is distinct from p->>'resourceEpoch'
    or(resource.provider,resource.backend_id::text,resource.physical_id,resource.resource_name) is distinct from(p->>'provider',p->>'backendId',p->>'resourceId',p->>'resourceName')
    or not exists(select 1 from public.publication_resource_backends b where(b.provider,b.backend_id::text,b.backend_identity,b.verified)=(p->>'provider',p->>'backendId',p->>'backendIdentity',true)) then
    raise exception 'corpus root resource identity, epoch or GC fence changed' using errcode='P0001';end if;
   if not p_committed then
    if s->>'reusedFromRootId' is null then
     if p->>'sealResourceEpoch' is distinct from p->>'resourceEpoch' or not exists(select 1 from public.corpus_provider_operations x
       join public.publication_resource_pins pn on pn.pin_id=x.publisher_pin_id join public.publication_resource_pin_members pm on pm.pin_id=pn.pin_id
       where x.operation_id=(p->>'operationId')::uuid and pn.state='active' and pm.resource_id=resource.id) then
      raise exception 'corpus root new seal no longer protected at seal epoch' using errcode='P0001';end if;
    else
     if not exists(select 1 from public.corpus_publication_roots parent join public.publication_resource_roots registry on registry.id=parent.root_id
       join public.publication_resource_root_members protection on protection.root_id=parent.root_id and protection.resource_id=resource.id
       where parent.root_id=o.expected_root_id and(parent.tenant_id,parent.corpus_id)=(o.tenant_id,o.corpus_id)
       and registry.sealed and registry.state='active' and(registry.tenant_id,registry.corpus_id,registry.root_kind,registry.root_key,registry.generation,registry.binding_digest)
        =(parent.tenant_id,parent.corpus_id,'corpus'::text,'corpus-candidate/v1'::text,parent.generation,parent.root_digest)
       and parent.root_digest=public.rag_corpus_root_binding_digest(parent.root_id)) then
      raise exception 'corpus root reused resource lacks the expected active parent registry protection' using errcode='P0001';end if;
     if s->>'reusedFromRootId' is distinct from o.expected_root_id::text or not exists(select 1 from public.corpus_publication_root_shards old
       where old.root_id=o.expected_root_id and old.shard_id=(s->>'shardId')::integer and old.input_digest=s->>'inputDigest'
       and old.physical_generation::text=s->>'physicalGeneration' and old.manifest_digest=s->>'manifestDigest' and old.row_count=(s->>'rowCount')::integer
       and old.seal_attempt_id::text=s->>'sealAttemptId' and old.providers_json=s->'providers') then
      raise exception 'corpus root reuse is not the expected current parent binding' using errcode='P0001';end if;
    end if;
   end if;
   frames:=frames||array[p->>'provider',p->>'operationId',p->>'operationEventRevision',p->>'backendId',p->>'backendIdentity',p->>'resourceReferenceId',p->>'resourceId',p->>'resourceName',p->>'sealDigest',p->>'sealResourceEpoch',p->>'resourceEpoch'];
  end loop;
 end loop;
 if p_committed then
  select * into rr from public.publication_resource_roots where id=r.root_id for share;
  if not found or not rr.sealed or rr.state not in('active','retained') or(rr.tenant_id,rr.corpus_id,rr.root_kind,rr.root_key,rr.generation,rr.binding_digest)
   is distinct from(r.tenant_id,r.corpus_id,'corpus'::text,'corpus-candidate/v1'::text,r.generation,r.root_digest)
   or rr.vector_digest is distinct from(select 'sha256:'||encode(sha256(convert_to(coalesce(jsonb_agg(m.resource_id order by m.resource_id)::text,'[]'),'UTF8')),'hex') from public.publication_resource_root_members m where m.root_id=r.root_id)
   or r.resource_vector_digest is distinct from public.rag_corpus_build_hash(frames) or r.root_digest is distinct from public.rag_corpus_root_binding_digest(r.root_id)
   or (select count(*) from public.publication_resource_root_members where root_id=r.root_id)<>(select count(*) from jsonb_array_elements(v) x cross join lateral jsonb_array_elements(x->'providers') provider_row)
   or exists(select 1 from jsonb_array_elements(v) x cross join lateral jsonb_array_elements(x->'providers') provider_row where not exists
    (select 1 from public.publication_resource_root_members where root_id=r.root_id and resource_id=(provider_row.value->>'resourceReferenceId')::uuid)) then
   raise exception 'corpus root registry or digest binding changed' using errcode='P0001';end if;
 end if;
end $$;
create function public.rag_corpus_reader_pin_receipt(p public.corpus_publication_reader_pins) returns jsonb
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
 return jsonb_build_object('profile','corpus-reader-pin/v1','pinId',p.pin_id::text,'state',base.state,'rootId',p.root_id::text,'headRevision',p.head_revision::text,'visibilityEpoch',p.visibility_epoch::text,
  'viewDigest',p.view_digest,'resourceVectorDigest',p.resource_vector_digest,'resourceCount',base.resource_count,'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
end $$;
create function public.rag_keep_corpus_root_head() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE' then raise exception 'corpus root head cannot be deleted' using errcode='P0001';end if;
 if tg_op='UPDATE' and((new.tenant_id,new.corpus_id) is distinct from(old.tenant_id,old.corpus_id) or new.revision<old.revision or new.revision>old.revision+1 or new.visibility_epoch<old.visibility_epoch
  or(new.active_root_id is distinct from old.active_root_id and new.revision<>old.revision+1)or(new.revision=old.revision+1 and new.active_root_id is not distinct from old.active_root_id)) then
  raise exception 'corpus root head monotonic identity invalid' using errcode='P0001';end if;return new;
end $$;
create function public.rag_keep_corpus_root_operation() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE' then raise exception 'corpus root operation is immutable' using errcode='P0001';end if;
 if tg_op='UPDATE' and(old.state<>'prepared' or new.state<>'committed' or(to_jsonb(new)-'state'-'committed_receipt'-'committed_at') is distinct from(to_jsonb(old)-'state'-'committed_receipt'-'committed_at')) then
  raise exception 'corpus root prepared identity or receipt is immutable' using errcode='P0001';end if;return new;
end $$;
create function public.rag_keep_corpus_root_identity() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin raise exception 'corpus root evidence is immutable' using errcode='P0001';end $$;
create function public.rag_keep_corpus_root_reader_pin() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin raise exception 'corpus shared reader identity is immutable' using errcode='P0001';end $$;
create function public.rag_bump_corpus_root_visibility() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare tenant text;corpus text;h public.corpus_publication_heads%rowtype;
begin
 if tg_op='UPDATE' then
  if tg_table_name='document_publication_heads' and to_jsonb(new)=to_jsonb(old) then return new;end if;
  if tg_table_name='knowledge_base_config_heads' and(to_jsonb(new)->'version',to_jsonb(new)->'active_revision') is not distinct from(to_jsonb(old)->'version',to_jsonb(old)->'active_revision') then return new;end if;
  if tg_table_name='document_assets' and(to_jsonb(new)->'source_hash',to_jsonb(new)->'metadata',to_jsonb(new)->'external_document_id') is not distinct from(to_jsonb(old)->'source_hash',to_jsonb(old)->'metadata',to_jsonb(old)->'external_document_id') then return new;end if;
 end if;
 tenant:=case when tg_op='DELETE' then old.tenant_id else new.tenant_id end;corpus:=case when tg_op='DELETE' then old.corpus_id else new.corpus_id end;
 -- Legacy writers already own a source row. Never wait in the reverse order.
 if not public.rag_lock_knowledge_config(tenant,corpus,true) then raise exception 'corpus root visibility config fence busy' using errcode='55P03';end if;
 select * into h from public.corpus_publication_heads where(tenant_id,corpus_id)=(tenant,corpus) for update nowait;
 if found then update public.corpus_publication_heads set visibility_epoch=visibility_epoch+1 where(tenant_id,corpus_id)=(tenant,corpus);
 else insert into public.corpus_publication_heads(tenant_id,corpus_id,visibility_epoch) values(tenant,corpus,1);end if;
 if tg_op='DELETE' then return old;end if;return new;
end $$;
create trigger corpus_publication_head_guard before update or delete on public.corpus_publication_heads for each row execute function public.rag_keep_corpus_root_head();
create trigger corpus_publication_operation_guard before update or delete on public.corpus_publication_operations for each row execute function public.rag_keep_corpus_root_operation();
create trigger corpus_publication_root_guard before update or delete on public.corpus_publication_roots for each row execute function public.rag_keep_corpus_root_identity();
create trigger corpus_publication_root_member_guard before update or delete on public.corpus_publication_root_members for each row execute function public.rag_keep_corpus_root_identity();
create trigger corpus_publication_root_shard_guard before update or delete on public.corpus_publication_root_shards for each row execute function public.rag_keep_corpus_root_identity();
create trigger corpus_publication_reader_pin_guard before update or delete on public.corpus_publication_reader_pins for each row execute function public.rag_keep_corpus_root_reader_pin();
create trigger corpus_root_document_visibility after insert or update or delete on public.document_publication_heads for each row execute function public.rag_bump_corpus_root_visibility();
create trigger corpus_root_config_visibility after insert or update or delete on public.knowledge_base_config_heads for each row execute function public.rag_bump_corpus_root_visibility();
create trigger corpus_root_asset_visibility after insert or update or delete on public.document_assets for each row execute function public.rag_bump_corpus_root_visibility();
create function public.rag_read_corpus_publication_head(p_tenant text,p_corpus text,p_actor jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare h public.corpus_publication_heads%rowtype;acl text;
begin
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);acl:=public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,true,'{}');
 insert into public.corpus_publication_heads(tenant_id,corpus_id) values(p_tenant,p_corpus) on conflict do nothing;
 select * into h from public.corpus_publication_heads where(tenant_id,corpus_id)=(p_tenant,p_corpus) for update;
 perform public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,true,'{}');return public.rag_corpus_root_head_receipt(h,acl);
end $$;
create function public.rag_prepare_corpus_publication(p_operation uuid,p_request uuid,p_tenant text,p_corpus text,p_token uuid,p_fence bigint,p_body jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare h public.corpus_publication_heads%rowtype;o public.corpus_publication_operations%rowtype;b public.corpus_build_requests%rowtype;plan public.corpus_shard_attempts%rowtype;
 shard public.corpus_shard_intents%rowtype;a public.corpus_trusted_seal_attempts%rowtype;old public.corpus_publication_root_shards%rowtype;seal public.corpus_provider_trusted_seals%rowtype;
 item jsonb;captured jsonb:='[]';providers jsonb;s jsonb;p jsonb;identity jsonb;acl text;frames text[];vector text;intent text;seen integer[]:='{}';expected jsonb;token_hash bytea;
begin
 if p_operation is null or p_request is null or p_token is null or p_fence is null or p_fence<1 or jsonb_typeof(p_body) is distinct from 'object' or octet_length(p_body::text)>16384
  or p_body-'actor'-'expected'-'planDigest'-'shards'<>'{}'::jsonb or not p_body ?& array['actor','expected','planDigest','shards']
  or jsonb_typeof(p_body->'planDigest') is distinct from 'string' or coalesce(p_body->>'planDigest','') !~ '^sha256:[0-9a-f]{64}$'
  or jsonb_typeof(p_body->'shards') is distinct from 'array' or jsonb_array_length(p_body->'shards') not between 1 and 8 then raise exception 'invalid corpus root prepare body' using errcode='22023';end if;
 expected:=p_body->'expected';
 if jsonb_typeof(expected) is distinct from 'object' or expected-'headRevision'-'visibilityEpoch'-'rootId'<>'{}'::jsonb or not expected ?& array['headRevision','visibilityEpoch','rootId']
  or jsonb_typeof(expected->'headRevision') is distinct from 'string' or coalesce(expected->>'headRevision','') !~ '^(0|[1-9][0-9]{0,18})$'
  or jsonb_typeof(expected->'visibilityEpoch') is distinct from 'string' or coalesce(expected->>'visibilityEpoch','') !~ '^(0|[1-9][0-9]{0,18})$'
  or(expected->>'headRevision')::numeric>9223372036854775807 or(expected->>'visibilityEpoch')::numeric>9223372036854775807
  or(expected->'rootId'<>'null'::jsonb and(jsonb_typeof(expected->'rootId') is distinct from 'string' or coalesce(expected->>'rootId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')) then raise exception 'invalid corpus root expected head' using errcode='22023';end if;
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);acl:=public.rag_assert_corpus_root_actor(p_body->'actor',p_tenant,p_corpus,true,'{}');
 select * into h from public.corpus_publication_heads where(tenant_id,corpus_id)=(p_tenant,p_corpus) for update;
 if not found then raise exception 'corpus root head must be read before prepare' using errcode='P0001';end if;
 -- Registry UUIDs are global while config fences are scoped. Serialize the
 -- reservation with legacy registration even when callers choose another scope.
 perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array('corpus-root/identity-lock/v1',p_operation::text)::text,0));
 token_hash:=sha256(uuid_send(p_token));select * into o from public.corpus_publication_operations where operation_id=p_operation for update;
 if found then
  if(o.tenant_id,o.corpus_id,o.request_id,o.build_fence,o.actor_json,o.selections_json,o.expected_head_revision::text,o.expected_visibility_epoch::text,o.expected_root_id::text,o.lease_token_hash,o.identity_json->>'planDigest')
   is distinct from(p_tenant,p_corpus,p_request,p_fence,p_body->'actor',p_body->'shards',expected->>'headRevision',expected->>'visibilityEpoch',expected->>'rootId',token_hash,p_body->>'planDigest') then
   raise exception 'corpus root operation replay differs' using errcode='P0001';end if;
  return public.rag_corpus_root_operation_receipt(o);
 end if;
 if exists(select 1 from public.publication_resource_roots where id=p_operation) then raise exception 'corpus root operation UUID already belongs to a registry root' using errcode='P0001';end if;
 if(h.revision::text,h.visibility_epoch::text,h.active_root_id::text) is distinct from(expected->>'headRevision',expected->>'visibilityEpoch',expected->>'rootId') then raise exception 'corpus root expected head conflict' using errcode='P0001';end if;
 select * into b from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) for update;
 if not found or not b.members_sealed or b.state<>'building' or b.fence<>p_fence or b.lease_token is distinct from p_token or b.lease_expires_at<=clock_timestamp() then raise exception 'corpus root build lease changed' using errcode='P0001';end if;
 select * into plan from public.corpus_shard_attempts where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,p_request,p_fence) for share;
 if not found or not plan.plan_sealed or plan.plan_digest is distinct from p_body->>'planDigest' or plan.snapshot_digest<>b.snapshot_digest then raise exception 'corpus root sealed plan differs' using errcode='P0001';end if;
 if jsonb_array_length(p_body->'shards')<>(select count(*) from public.corpus_shard_intents where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,p_request,p_fence) and chunk_count>0) then raise exception 'corpus root selections do not cover nonempty plan' using errcode='22023';end if;
 for item in select value from jsonb_array_elements(p_body->'shards') order by(value->>'shardId') collate "C" loop
  if jsonb_typeof(item) is distinct from 'object' or jsonb_typeof(item->'shardId') is distinct from 'number' or coalesce(item->>'shardId','') !~ '^[0-7]$' or coalesce(item->>'kind','') not in('seal','reuse') then raise exception 'invalid corpus root shard selection' using errcode='22023';end if;
  if(item->>'shardId')::integer=any(seen) then raise exception 'duplicate corpus root shard selection' using errcode='22023';end if;seen:=array_append(seen,(item->>'shardId')::integer);
  select * into shard from public.corpus_shard_intents where(tenant_id,corpus_id,request_id,build_fence,shard_id)=(p_tenant,p_corpus,p_request,p_fence,(item->>'shardId')::integer) for share;
  if not found or shard.chunk_count=0 then raise exception 'corpus root selection names an empty shard' using errcode='22023';end if;
  if shard.input_digest is distinct from public.rag_corpus_shard_input_digest(p_request,p_tenant,p_corpus,shard.shard_id) then raise exception 'corpus root shard input differs' using errcode='P0001';end if;
  if item->>'kind'='reuse' then
   if item-'shardId'-'kind'-'fromRootId'<>'{}'::jsonb or not item ? 'fromRootId' or jsonb_typeof(item->'fromRootId') is distinct from 'string' or item->>'fromRootId' is distinct from h.active_root_id::text then raise exception 'corpus root reuse must bind current expected parent' using errcode='22023';end if;
   select * into old from public.corpus_publication_root_shards where(root_id,shard_id)=(h.active_root_id,shard.shard_id);
   if not found or old.input_digest<>shard.input_digest or old.row_count<>shard.chunk_count or not exists(select 1 from public.corpus_publication_roots r where r.root_id=h.active_root_id and r.index_fingerprint=b.index_fingerprint) then raise exception 'corpus root reuse input incompatible' using errcode='P0001';end if;
   captured:=captured||jsonb_build_array(jsonb_build_object('shardId',old.shard_id,'inputDigest',old.input_digest,'physicalGeneration',old.physical_generation::text,'manifestDigest',old.manifest_digest,'rowCount',old.row_count,'sealAttemptId',old.seal_attempt_id::text,'reusedFromRootId',h.active_root_id::text,'providers',old.providers_json));
  else
   if item-'shardId'-'kind'-'sealAttemptId'<>'{}'::jsonb or not item ? 'sealAttemptId' or jsonb_typeof(item->'sealAttemptId') is distinct from 'string' or coalesce(item->>'sealAttemptId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then raise exception 'invalid corpus root seal selection' using errcode='22023';end if;
   select * into a from public.corpus_trusted_seal_attempts where seal_attempt_id=(item->>'sealAttemptId')::uuid for share;
   if not found or a.state<>'sealed' or(a.tenant_id,a.corpus_id,a.request_id,a.build_fence,a.shard_id,a.physical_generation,a.plan_digest,a.snapshot_digest,a.index_fingerprint,a.row_count)
    is distinct from(p_tenant,p_corpus,p_request,p_fence,shard.shard_id,shard.physical_generation,plan.plan_digest,b.snapshot_digest,b.index_fingerprint,shard.chunk_count) then raise exception 'corpus root seal selection incompatible' using errcode='P0001';end if;
   select jsonb_agg(jsonb_build_object('provider',x.provider,'operationId',x.operation_id::text,'operationEventRevision',x.operation_event_revision::text,'backendId',x.backend_id::text,'backendIdentity',x.backend_identity,
    'resourceReferenceId',x.resource_reference_id::text,'resourceId',x.resource_id,'resourceName',x.reserved_name,'sealDigest',x.seal_digest,'sealResourceEpoch',x.resource_epoch::text,'resourceEpoch',r.epoch::text) order by case when x.provider='milvus' then 0 else 1 end)
    into providers from public.corpus_provider_trusted_seals x join public.publication_resources r on r.id=x.resource_reference_id where x.seal_attempt_id=a.seal_attempt_id;
   if providers is null or jsonb_array_length(providers)<>2 then raise exception 'corpus root requires atomic provider pair' using errcode='P0001';end if;
   captured:=captured||jsonb_build_array(jsonb_build_object('shardId',shard.shard_id,'inputDigest',shard.input_digest,'physicalGeneration',a.physical_generation::text,'manifestDigest',a.manifest_digest,'rowCount',a.row_count,'sealAttemptId',a.seal_attempt_id::text,'reusedFromRootId',null,'providers',providers));
  end if;
 end loop;
 -- Freeze journal authority before bounded document/header validation.
 perform 1 from public.corpus_trusted_seal_attempts x where x.seal_attempt_id in(select(value->>'sealAttemptId')::uuid from jsonb_array_elements(captured)) order by x.seal_attempt_id for share;
 perform 1 from public.corpus_provider_trusted_seals x where x.seal_attempt_id in(select(value->>'sealAttemptId')::uuid from jsonb_array_elements(captured)) order by x.seal_attempt_id,x.provider for share;
 perform 1 from public.corpus_provider_operations x where x.operation_id in(select(provider_row.value->>'operationId')::uuid from jsonb_array_elements(captured) shard_row cross join lateral jsonb_array_elements(shard_row.value->'providers') provider_row) order by x.operation_id for share;
 perform public.rag_assert_corpus_root_sources(p_request,p_tenant,p_corpus,true);
 identity:=jsonb_build_object('configHeadVersion',b.config_head_version::text,'configRevision',b.config_revision::text,'configDigest',b.config_digest,'indexFingerprint',b.index_fingerprint,'layoutDigest',b.layout_digest,'memberDigest',b.member_digest,'sourceFingerprint',b.source_fingerprint,'snapshotDigest',b.snapshot_digest,'planDigest',plan.plan_digest,'documentCount',b.document_count,'chunkCount',b.chunk_count);
 frames:=array['corpus-root/resources/v1',p_tenant,p_corpus,jsonb_array_length(captured)::text];
 for s in select value from jsonb_array_elements(captured) loop
  frames:=frames||array[s->>'shardId',s->>'inputDigest',s->>'physicalGeneration',s->>'manifestDigest',s->>'rowCount',s->>'sealAttemptId',coalesce(s->>'reusedFromRootId','null')];
  for p in select value from jsonb_array_elements(s->'providers') loop frames:=frames||array[p->>'provider',p->>'operationId',p->>'operationEventRevision',p->>'backendId',p->>'backendIdentity',p->>'resourceReferenceId',p->>'resourceId',p->>'resourceName',p->>'sealDigest',p->>'sealResourceEpoch',p->>'resourceEpoch'];end loop;
 end loop;vector:=public.rag_corpus_build_hash(frames);
 intent:=public.rag_corpus_build_hash(array['corpus-root/intent/v1',p_operation::text,p_tenant,p_corpus,p_request::text,p_fence::text,h.revision::text,h.visibility_epoch::text,coalesce(h.active_root_id::text,'null'),p_body->'actor'->>'actorId',p_body->'actor'->>'accessMode',p_body->'actor'->>'role',coalesce(p_body->'actor'->>'apiCredentialId','null'),acl,
 b.config_head_version::text,b.config_revision::text,b.config_digest,b.index_fingerprint,b.layout_digest,b.member_digest,b.source_fingerprint,b.snapshot_digest,plan.plan_digest,b.document_count::text,b.chunk_count::text,vector]);
 insert into public.corpus_publication_operations(operation_id,tenant_id,corpus_id,request_id,build_fence,root_id,expected_head_revision,expected_visibility_epoch,expected_root_id,actor_json,acl_fingerprint,identity_json,selections_json,captured_shards_json,lease_token_hash,intent_digest)
 values(p_operation,p_tenant,p_corpus,p_request,p_fence,p_operation,h.revision,h.visibility_epoch,h.active_root_id,p_body->'actor',acl,identity,p_body->'shards',captured,token_hash,intent) returning * into o;
 perform public.rag_assert_corpus_root_resources(p_operation,false);
 if o.intent_digest is distinct from public.rag_corpus_root_intent_digest(p_operation) or acl is distinct from public.rag_assert_corpus_root_actor(o.actor_json,p_tenant,p_corpus,true,'{}') or b.lease_expires_at<=clock_timestamp() then raise exception 'corpus root admission expired or changed' using errcode='P0001';end if;
 return public.rag_corpus_root_operation_receipt(o);
end $$;
create function public.rag_commit_corpus_publication(p_operation uuid,p_tenant text,p_corpus text,p_token uuid,p_fence bigint,p_intent text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare o public.corpus_publication_operations%rowtype;b public.corpus_build_requests%rowtype;h public.corpus_publication_heads%rowtype;r public.corpus_publication_roots%rowtype;plan public.corpus_shard_attempts%rowtype;
 acl text;s jsonb;p jsonb;post jsonb:='[]';providers jsonb;resources jsonb:='[]';frames text[];vector text;binding text;result jsonb;
begin
 if p_operation is null or p_token is null or p_fence is null or p_fence<1 or p_intent is null or p_intent !~ '^sha256:[0-9a-f]{64}$' then raise exception 'invalid corpus root commit identity' using errcode='22023';end if;
 select * into o from public.corpus_publication_operations where operation_id=p_operation and(tenant_id,corpus_id)=(p_tenant,p_corpus);
 if not found then raise exception 'corpus root operation unavailable' using errcode='P0002';end if;
 if o.build_fence<>p_fence or o.intent_digest<>p_intent or o.lease_token_hash<>sha256(uuid_send(p_token)) then raise exception 'corpus root commit identity differs' using errcode='P0001';end if;
 if o.state='committed' then return o.committed_receipt;end if;
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);acl:=public.rag_assert_corpus_root_actor(o.actor_json,p_tenant,p_corpus,true,'{}');
 select * into h from public.corpus_publication_heads where(tenant_id,corpus_id)=(p_tenant,p_corpus) for update;
 select * into o from public.corpus_publication_operations where operation_id=p_operation for update;
 if o.state='committed' then return o.committed_receipt;end if;
 if(h.revision,h.visibility_epoch,h.active_root_id) is distinct from(o.expected_head_revision,o.expected_visibility_epoch,o.expected_root_id) or acl<>o.acl_fingerprint or o.intent_digest is distinct from public.rag_corpus_root_intent_digest(p_operation) then raise exception 'corpus root CAS or authorization changed' using errcode='P0001';end if;
 select * into b from public.corpus_build_requests where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,o.request_id) for update;
 if not found or b.state<>'building' or b.fence<>p_fence or b.lease_token is distinct from p_token or b.lease_expires_at<=clock_timestamp() then raise exception 'corpus root build lease changed' using errcode='P0001';end if;
 select * into plan from public.corpus_shard_attempts where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,o.request_id,p_fence) for share;
 if not found or not plan.plan_sealed or plan.plan_digest is distinct from o.identity_json->>'planDigest' or plan.snapshot_digest<>b.snapshot_digest then raise exception 'corpus root plan changed' using errcode='P0001';end if;
 perform 1 from public.corpus_trusted_seal_attempts x where x.seal_attempt_id in(select(value->>'sealAttemptId')::uuid from jsonb_array_elements(o.captured_shards_json)) order by x.seal_attempt_id for share;
 perform 1 from public.corpus_provider_trusted_seals x where x.seal_attempt_id in(select(value->>'sealAttemptId')::uuid from jsonb_array_elements(o.captured_shards_json)) order by x.seal_attempt_id,x.provider for share;
 perform 1 from public.corpus_provider_operations x where x.operation_id in(select(provider_row.value->>'operationId')::uuid from jsonb_array_elements(o.captured_shards_json) shard_row cross join lateral jsonb_array_elements(shard_row.value->'providers') provider_row) order by x.operation_id for share;
 perform public.rag_assert_corpus_root_sources(o.request_id,p_tenant,p_corpus,true);perform public.rag_assert_corpus_root_resources(p_operation,false);
 -- Registration increments every unique resource once. Predict that locked vector,
 -- bind it before registration, then prove the actual post-registration values.
 frames:=array['corpus-root/resources/v1',p_tenant,p_corpus,jsonb_array_length(o.captured_shards_json)::text];
 for s in select value from jsonb_array_elements(o.captured_shards_json) loop
  providers:='[]';frames:=frames||array[s->>'shardId',s->>'inputDigest',s->>'physicalGeneration',s->>'manifestDigest',s->>'rowCount',s->>'sealAttemptId',coalesce(s->>'reusedFromRootId','null')];
  for p in select value from jsonb_array_elements(s->'providers') loop
   p:=jsonb_set(p,'{resourceEpoch}',to_jsonb(((p->>'resourceEpoch')::bigint+1)::text));providers:=providers||jsonb_build_array(p);
   frames:=frames||array[p->>'provider',p->>'operationId',p->>'operationEventRevision',p->>'backendId',p->>'backendIdentity',p->>'resourceReferenceId',p->>'resourceId',p->>'resourceName',p->>'sealDigest',p->>'sealResourceEpoch',p->>'resourceEpoch'];
   resources:=resources||jsonb_build_array(jsonb_build_object('provider',p->>'provider','resourceName',p->>'resourceName','resourceId',p->>'resourceId'));
  end loop;post:=post||jsonb_build_array(jsonb_set(s,'{providers}',providers));
 end loop;vector:=public.rag_corpus_build_hash(frames);
 binding:=public.rag_corpus_build_hash(array['corpus-root/binding/v1',p_operation::text,p_operation::text,p_tenant,p_corpus,o.request_id::text,p_fence::text,(h.revision+1)::text,h.visibility_epoch::text,
 b.config_head_version::text,b.config_revision::text,b.config_digest,b.index_fingerprint,b.layout_digest,b.member_digest,b.source_fingerprint,b.snapshot_digest,plan.plan_digest,b.document_count::text,b.chunk_count::text,vector]);
 perform public.rag_register_publication_resource_root_before_corpus_root_guard(p_operation,p_tenant,p_corpus,'corpus','corpus-candidate/v1',h.revision+1,binding,resources,true);
 for s in select value from jsonb_array_elements(post) loop for p in select value from jsonb_array_elements(s->'providers') loop
  if not exists(select 1 from public.publication_resources x where x.id=(p->>'resourceReferenceId')::uuid and x.epoch::text=p->>'resourceEpoch' and x.state='live') then raise exception 'corpus root post-registration epoch differs' using errcode='P0001';end if;
 end loop;end loop;
 insert into public.corpus_publication_roots(root_id,operation_id,tenant_id,corpus_id,request_id,build_fence,generation,published_visibility_epoch,config_head_version,config_revision,config_digest,index_fingerprint,layout_digest,member_digest,source_fingerprint,snapshot_digest,plan_digest,document_count,chunk_count,resource_vector_digest,root_digest)
 values(p_operation,p_operation,p_tenant,p_corpus,o.request_id,p_fence,h.revision+1,h.visibility_epoch,b.config_head_version,b.config_revision,b.config_digest,b.index_fingerprint,b.layout_digest,b.member_digest,b.source_fingerprint,b.snapshot_digest,plan.plan_digest,b.document_count,b.chunk_count,vector,binding) returning * into r;
 insert into public.corpus_publication_root_members(root_id,document_id,member_json) select p_operation,document_id,member_json from public.corpus_build_members where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,o.request_id);
 insert into public.corpus_publication_root_shards(root_id,shard_id,input_digest,physical_generation,manifest_digest,row_count,seal_attempt_id,reused_from_root_id,providers_json)
 select p_operation,(x->>'shardId')::integer,x->>'inputDigest',(x->>'physicalGeneration')::uuid,x->>'manifestDigest',(x->>'rowCount')::integer,(x->>'sealAttemptId')::uuid,(x->>'reusedFromRootId')::uuid,x->'providers' from jsonb_array_elements(post) x;
 perform public.rag_assert_corpus_root_resources(p_operation,true);
 if h.active_root_id is not null then update public.publication_resource_roots set state='retained' where id=h.active_root_id and state='active';end if;
 update public.corpus_publication_heads set revision=revision+1,active_root_id=p_operation where(tenant_id,corpus_id)=(p_tenant,p_corpus);
 if acl is distinct from public.rag_assert_corpus_root_actor(o.actor_json,p_tenant,p_corpus,true,'{}') or b.lease_expires_at<=clock_timestamp() then raise exception 'corpus root commit credential or lease expired' using errcode='P0001';end if;
 o.state:='committed';result:=public.rag_corpus_root_operation_receipt(o);
 update public.corpus_publication_operations set state='committed',committed_receipt=result,committed_at=clock_timestamp() where operation_id=p_operation;return result;
end $$;
create function public.rag_read_corpus_publication(p_operation uuid,p_tenant text,p_corpus text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select case when o.state='committed' then o.committed_receipt else public.rag_corpus_root_operation_receipt(o) end
 from public.corpus_publication_operations o where(o.operation_id,o.tenant_id,o.corpus_id)=(p_operation,p_tenant,p_corpus)
$$;
create function public.rag_read_corpus_root_view(p_tenant text,p_corpus text,p_actor jsonb,p_trust text[]) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare h public.corpus_publication_heads%rowtype;r public.corpus_publication_roots%rowtype;acl text;
begin
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);acl:=public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,false,p_trust);
 select * into h from public.corpus_publication_heads where(tenant_id,corpus_id)=(p_tenant,p_corpus) for update;
 if not found or h.active_root_id is null then return null;end if;
 select * into r from public.corpus_publication_roots where root_id=h.active_root_id;
 if not found then raise exception 'corpus root head binding unavailable' using errcode='P0001';end if;
 perform 1 from public.corpus_publication_operations where operation_id=r.operation_id for share;
 perform 1 from public.corpus_trusted_seal_attempts x where x.seal_attempt_id in(select seal_attempt_id from public.corpus_publication_root_shards where root_id=r.root_id) order by x.seal_attempt_id for share;
 perform 1 from public.corpus_provider_trusted_seals x where x.seal_attempt_id in(select seal_attempt_id from public.corpus_publication_root_shards where root_id=r.root_id) order by x.seal_attempt_id,x.provider for share;
 perform 1 from public.corpus_provider_operations x where x.operation_id in(select(p->>'operationId')::uuid from public.corpus_publication_root_shards s cross join lateral jsonb_array_elements(s.providers_json) p where s.root_id=r.root_id) order by x.operation_id for share;
 perform public.rag_assert_corpus_root_sources(r.request_id,p_tenant,p_corpus,false);perform public.rag_assert_corpus_root_resources(r.operation_id,true);
 if acl is distinct from public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,false,p_trust) then raise exception 'corpus root view ACL changed' using errcode='P0001';end if;
 return public.rag_corpus_root_view_receipt(r,h,p_actor,p_trust,acl);
end $$;
create function public.rag_acquire_corpus_reader_pin(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_actor jsonb,p_trust text[],p_view jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare view jsonb;pin public.corpus_publication_reader_pins%rowtype;ids uuid[];resource public.publication_resources%rowtype;state text;
begin
 if p_pin is null or p_secret is null or jsonb_typeof(p_view) is distinct from 'object' or octet_length(p_view::text)>65536 then raise exception 'invalid corpus shared pin input' using errcode='22023';end if;
 view:=public.rag_read_corpus_root_view(p_tenant,p_corpus,p_actor,p_trust);
 if view is null or view is distinct from p_view then raise exception 'corpus shared pin view is not exact current authority' using errcode='P0001';end if;
 select array_agg((p->>'resourceReferenceId')::uuid order by p->>'provider',p->>'backendId',p->>'resourceId') into ids
 from jsonb_array_elements(view->'root'->'shards') s cross join lateral jsonb_array_elements(s->'providers') p;
 if cardinality(ids) not between 2 and 16 or cardinality(ids)<>(select count(distinct x) from unnest(ids) x) then raise exception 'corpus shared pin resource vector invalid' using errcode='P0001';end if;
 -- read_view already locked every resource; pin identity is deliberately last.
 select * into pin from public.corpus_publication_reader_pins where pin_id=p_pin;
 if found then
  if pin.secret_hash<>sha256(uuid_send(p_secret)) or(pin.tenant_id,pin.corpus_id,pin.actor_json,pin.view_json) is distinct from(p_tenant,p_corpus,p_actor,p_view) then raise exception 'corpus shared pin identity differs' using errcode='P0001';end if;
  select x.state into state from public.publication_resource_pins x where pin_id=p_pin for update;
  if state<>'active' then raise exception 'corpus shared pin cannot reopen' using errcode='P0001';end if;return public.rag_corpus_reader_pin_receipt(pin);
 end if;
 perform public.rag_insert_publication_resource_pin(p_pin,'reader',p_tenant,p_corpus,ids,p_view);
 insert into public.corpus_publication_reader_pins(pin_id,secret_hash,tenant_id,corpus_id,root_id,head_revision,visibility_epoch,actor_json,trust_json,acl_fingerprint,view_json,view_digest,resource_vector_digest)
 values(p_pin,sha256(uuid_send(p_secret)),p_tenant,p_corpus,(view->'root'->>'rootId')::uuid,(view->>'headRevision')::bigint,(view->>'visibilityEpoch')::bigint,p_actor,view->'trust',view->>'aclFingerprint',view,view->>'viewDigest',view->'root'->>'resourceVectorDigest') returning * into pin;
 perform public.rag_assert_corpus_root_sources((view->'root'->>'requestId')::uuid,p_tenant,p_corpus,false);
 if view->>'aclFingerprint' is distinct from public.rag_assert_corpus_root_actor(p_actor,p_tenant,p_corpus,false,p_trust) then raise exception 'corpus shared pin ACL expired' using errcode='P0001';end if;
 return public.rag_corpus_reader_pin_receipt(pin);
end $$;
create function public.rag_read_corpus_reader_pin(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_current boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.corpus_publication_reader_pins%rowtype;view jsonb;trust text[];state text;
begin
 if p_pin is null or p_secret is null or p_current is null then raise exception 'invalid corpus shared pin read' using errcode='22023';end if;
 select * into pin from public.corpus_publication_reader_pins where pin_id=p_pin and(tenant_id,corpus_id)=(p_tenant,p_corpus);
 if not found or pin.secret_hash<>sha256(uuid_send(p_secret)) then raise exception 'corpus shared pin unavailable' using errcode='P0002';end if;
 if p_current then
  select array_agg(value) into trust from jsonb_array_elements_text(pin.trust_json);
  view:=public.rag_read_corpus_root_view(p_tenant,p_corpus,pin.actor_json,trust);
  if view is null or view is distinct from pin.view_json then raise exception 'corpus shared pin no longer current' using errcode='P0001';end if;
  select x.state into state from public.publication_resource_pins x where pin_id=p_pin for update;
  if state<>'active' then raise exception 'corpus shared pin is not active' using errcode='P0001';end if;
 end if;return public.rag_corpus_reader_pin_receipt(pin);
end $$;
create function public.rag_finish_corpus_reader_pin(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text,p_settled boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.corpus_publication_reader_pins%rowtype;
begin
 if p_pin is null or p_secret is null or p_settled is null then raise exception 'invalid corpus shared pin finish' using errcode='22023';end if;
 select * into pin from public.corpus_publication_reader_pins where pin_id=p_pin and(tenant_id,corpus_id)=(p_tenant,p_corpus);
 if not found or pin.secret_hash<>sha256(uuid_send(p_secret)) then raise exception 'corpus shared pin unavailable' using errcode='P0002';end if;
 perform public.rag_finish_publication_resource_pin_before_corpus_root_guard(p_pin,'reader',p_tenant,p_corpus,p_settled);
 return public.rag_corpus_reader_pin_receipt(pin);
end $$;

-- Preserve old signatures and their exact grants while closing managed identities.
create temporary table corpus_root_old_function_acl(function_name text,arguments text,role_name text,grantable boolean) on commit drop;
insert into corpus_root_old_function_acl
 select p.proname,pg_get_function_identity_arguments(p.oid),r.rolname,a.is_grantable from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a join pg_roles r on r.oid=a.grantee
 where n.nspname='public' and p.proname in('rag_register_publication_resource_root','rag_retire_publication_resource_root','rag_set_publication_root_retention','rag_release_publication_resource_root','rag_finish_publication_resource_pin')
 and a.privilege_type='EXECUTE' and a.grantee<>p.proowner;
alter function public.rag_register_publication_resource_root(uuid,text,text,text,text,bigint,text,jsonb,boolean) rename to rag_register_publication_resource_root_before_corpus_root_guard;
alter function public.rag_retire_publication_resource_root(uuid,text) rename to rag_retire_publication_resource_root_before_corpus_root_guard;
alter function public.rag_set_publication_root_retention(uuid,timestamptz,text) rename to rag_set_publication_root_retention_before_corpus_root_guard;
alter function public.rag_release_publication_resource_root(uuid,text) rename to rag_release_publication_resource_root_before_corpus_root_guard;
alter function public.rag_finish_publication_resource_pin(uuid,text,text,text,boolean) rename to rag_finish_publication_resource_pin_before_corpus_root_guard;
create function public.rag_register_publication_resource_root(p_root uuid,p_tenant text,p_corpus text,p_kind text,p_key text,p_generation bigint,p_binding text,p_resources jsonb,p_active boolean) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
begin
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array('corpus-root/identity-lock/v1',p_root::text)::text,0));
 if p_kind='corpus' and p_key='corpus-candidate/v1' or exists(select 1 from public.corpus_publication_operations where root_id=p_root) or exists(select 1 from public.corpus_publication_roots where root_id=p_root) then raise exception 'managed corpus root requires corpus CAS' using errcode='42501';end if;
 return public.rag_register_publication_resource_root_before_corpus_root_guard(p_root,p_tenant,p_corpus,p_kind,p_key,p_generation,p_binding,p_resources,p_active);
end $$;
create function public.rag_retire_publication_resource_root(p_root uuid,p_evidence text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select 1 from public.corpus_publication_operations where root_id=p_root) or exists(select 1 from public.corpus_publication_roots where root_id=p_root) then raise exception 'managed corpus root retirement forbidden' using errcode='42501';end if;
 perform public.rag_retire_publication_resource_root_before_corpus_root_guard(p_root,p_evidence);
end $$;
create function public.rag_set_publication_root_retention(p_root uuid,p_until timestamptz,p_evidence text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select 1 from public.corpus_publication_operations where root_id=p_root) or exists(select 1 from public.corpus_publication_roots where root_id=p_root) then raise exception 'managed corpus root retention forbidden' using errcode='42501';end if;
 perform public.rag_set_publication_root_retention_before_corpus_root_guard(p_root,p_until,p_evidence);
end $$;
create function public.rag_release_publication_resource_root(p_root uuid,p_evidence text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select 1 from public.corpus_publication_operations where root_id=p_root) or exists(select 1 from public.corpus_publication_roots where root_id=p_root) then raise exception 'managed corpus root release forbidden' using errcode='42501';end if;
 perform public.rag_release_publication_resource_root_before_corpus_root_guard(p_root,p_evidence);
end $$;
create function public.rag_finish_publication_resource_pin(p_pin uuid,p_kind text,p_tenant text,p_corpus text,p_settled boolean) returns jsonb
language plpgsql set search_path=pg_catalog as $$
begin
 if p_kind='reader' then perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);end if;
 if exists(select 1 from public.corpus_publication_reader_pins where pin_id=p_pin) then raise exception 'managed corpus shared pin requires secret finish' using errcode='42501';end if;
 return public.rag_finish_publication_resource_pin_before_corpus_root_guard(p_pin,p_kind,p_tenant,p_corpus,p_settled);
end $$;
do $$
declare f record;a record;name text;
begin
 for f in select p.oid,p.proname,p.proowner,pg_get_function_identity_arguments(p.oid) args from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname='public' and(p.proname like '%_before_corpus_root_guard' or p.proname in(
 'rag_assert_corpus_root_actor','rag_corpus_root_head_receipt','rag_corpus_root_operation_receipt','rag_corpus_root_resource_vector','rag_corpus_root_binding_digest','rag_corpus_root_intent_digest','rag_corpus_root_view_receipt','rag_assert_corpus_root_sources','rag_assert_corpus_root_resources','rag_corpus_reader_pin_receipt','rag_keep_corpus_root_head','rag_keep_corpus_root_operation','rag_keep_corpus_root_identity','rag_keep_corpus_root_reader_pin','rag_bump_corpus_root_visibility',
 'rag_read_corpus_publication_head','rag_prepare_corpus_publication','rag_commit_corpus_publication','rag_read_corpus_publication','rag_read_corpus_root_view','rag_acquire_corpus_reader_pin','rag_read_corpus_reader_pin','rag_finish_corpus_reader_pin',
 'rag_register_publication_resource_root','rag_retire_publication_resource_root','rag_set_publication_root_retention','rag_release_publication_resource_root','rag_finish_publication_resource_pin')) loop
  execute format('revoke all on function public.%I(%s) from public',f.proname,f.args);
  for a in select distinct r.rolname from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x join pg_roles r on r.oid=x.grantee where p.oid=f.oid and x.grantee<>p.proowner loop
   execute format('revoke all on function public.%I(%s) from %I',f.proname,f.args,a.rolname);
  end loop;
 end loop;
 for a in select * from corpus_root_old_function_acl loop
  execute format('grant execute on function public.%I(%s) to %I%s',a.function_name,a.arguments,a.role_name,case when a.grantable then ' with grant option' else '' end);
 end loop;
end $$;









