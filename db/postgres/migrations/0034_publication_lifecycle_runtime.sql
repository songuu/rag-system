-- Queue snapshots must be admitted against a document lifecycle revision. Old
-- snapshots are retained for reconciliation, never assumed safe to publish.
alter table public.publication_requests drop constraint publication_requests_state_check;
alter table public.publication_requests add constraint publication_requests_state_check check(state in ('queued','claimed','cancelled'));
alter table public.publication_requests add column cancellation_reason text;
create table public.publication_request_admissions (
  request_id uuid primary key references public.publication_requests(request_id),
  lifecycle_revision bigint not null check(lifecycle_revision>=0),
  kind text not null check(kind in ('normal','reenable')),
  knowledge_json jsonb not null check(jsonb_typeof(knowledge_json)='object' and octet_length(knowledge_json::text)<=131072),
  submitter_json jsonb not null check(jsonb_typeof(submitter_json)='object' and octet_length(submitter_json::text)<=8192),
  source_generation bigint,
  started_generation bigint,
  started_revision bigint,
  created_at timestamptz not null default clock_timestamp(),
  check((started_generation is null)=(started_revision is null)),
  check((kind='normal' and source_generation is null) or (kind='reenable' and source_generation>0))
);
revoke all on public.publication_request_admissions from public;
update public.publication_requests set state='cancelled',cancellation_reason='legacy-admission-unverified' where state in ('queued','claimed');

create table public.publication_reenable_requests (
  request_id uuid primary key references public.publication_requests(request_id),
  tenant_id text not null,corpus_id text not null,document_id text not null,
  expected_revision bigint not null check(expected_revision>0),
  accepted_revision bigint not null check(accepted_revision=expected_revision+1),
  actor_id text not null,
  trust_level text not null check(trust_level in ('trusted','reviewed','external','quarantined')),
  source_generation bigint not null check(source_generation>0),
  manifest_digest text not null check(manifest_digest ~ '^sha256:[a-f0-9]{64}$'),
  created_at timestamptz not null default clock_timestamp()
);
revoke all on public.publication_reenable_requests from public;
create trigger publication_reenable_request_immutable before update or delete on public.publication_reenable_requests
 for each row execute function public.rag_keep_publication_withdrawal_immutable();

-- Rename keeps old ACLs on the old OID. Revoke every non-owner EXECUTE grant
-- from private bases; deployment explicitly grants only the public entry points.
alter function public.rag_publication_control(text,text,text,text,jsonb) rename to rag_publication_control_before_lifecycle_epoch;
alter function public.rag_publish_document_generation(text,text,text,bigint,bigint,uuid,text,text) rename to rag_publish_document_generation_before_lifecycle_epoch;
alter function public.rag_enqueue_publication_request(uuid,text,text,text,text,bytea,bytea,jsonb) rename to rag_enqueue_publication_request_before_lifecycle_epoch;
alter function public.rag_request_publication_withdrawal(uuid,text,text,text,bigint,text,text,text[]) rename to rag_request_publication_withdrawal_before_runtime;
do $$declare proc record; grantee record; begin
 for proc in select p.oid,p.proowner,p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname in ('rag_publication_control_before_lifecycle_epoch','rag_publish_document_generation_before_lifecycle_epoch','rag_enqueue_publication_request_before_lifecycle_epoch','rag_request_publication_withdrawal_before_runtime') loop
  execute format('revoke all on function %s from public',proc.signature);
  for grantee in select distinct a.grantee,r.rolname from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a join pg_roles r on r.oid=a.grantee
    where p.oid=proc.oid and a.grantee<>proc.proowner loop
    execute format('revoke all on function %s from %I',proc.signature,grantee.rolname);
  end loop;
 end loop;
end $$;

create function public.rag_assert_publication_lifecycle_scope(p_tenant text,p_corpus text,p_document text,p_trust text[])
returns void language plpgsql immutable set search_path=pg_catalog as $$
begin
 if p_tenant is null or p_tenant !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' or p_corpus is null or p_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
  or p_document is null or length(p_document) not between 1 and 256 or p_document<>btrim(p_document) or p_document ~ '[[:cntrl:]]'
  or p_trust is null or cardinality(p_trust) not between 1 and 4 or array_ndims(p_trust)<>1 or array_position(p_trust,null) is not null
  or not p_trust <@ array['trusted','reviewed','external','quarantined']::text[] or cardinality(p_trust)<>(select count(distinct x) from unnest(p_trust)x) then
  raise exception 'invalid publication lifecycle scope' using errcode='22023'; end if;
end $$;
revoke all on function public.rag_assert_publication_lifecycle_scope(text,text,text,text[]) from public;

create function public.rag_assert_publication_submitter(p_submitter jsonb,p_tenant text,p_corpus text)
returns void language plpgsql set search_path=pg_catalog as $$
declare roles record; cred uuid;
begin
 if jsonb_typeof(p_submitter) is distinct from 'object' or coalesce(p_submitter->>'actorId','')='' or length(p_submitter->>'actorId')>256 or p_submitter->>'actorId'<>btrim(p_submitter->>'actorId') or p_submitter->>'actorId' ~ '[[:cntrl:]]'
  or coalesce(p_submitter->>'accessMode','') not in ('oidc','single-tenant-token','local-dev')
  or coalesce(p_submitter->>'role','') not in ('member','admin','owner') then raise exception 'publication submitter invalid' using errcode='22023'; end if;
 if p_submitter->>'accessMode'='oidc' then
  if coalesce(p_submitter->>'apiCredentialId','')<>'' then cred:=(p_submitter->>'apiCredentialId')::uuid; end if;
  select * into roles from public.rag_lock_ingestion_authorization(p_submitter->>'actorId',p_tenant,p_corpus,cred::text);
  if not found or coalesce(roles.workspace_role,'') not in ('member','admin','owner') or coalesce(roles.knowledge_role,'') not in ('member','admin','owner')
    or coalesce(roles.credential_role,'') not in ('member','admin','owner') then raise exception 'publication submitter no longer authorized' using errcode='42501'; end if;
 elsif coalesce(p_submitter->>'apiCredentialId','')<>'' then raise exception 'publication submitter credential invalid' using errcode='22023'; end if;
end $$;
revoke all on function public.rag_assert_publication_submitter(jsonb,text,text) from public;

create function public.rag_assert_publication_knowledge(p_knowledge jsonb,p_tenant text,p_corpus text)
returns void language plpgsql set search_path=pg_catalog as $$
declare current_revision bigint; current_digest text; current_config jsonb;
begin
 if jsonb_typeof(p_knowledge) is distinct from 'object' or p_knowledge #>> '{scope,tenantId}' is distinct from p_tenant
  or p_knowledge #>> '{scope,corpusId}' is distinct from p_corpus or coalesce(p_knowledge->>'configDigest','') !~ '^sha256:[a-f0-9]{64}$'
  or coalesce(p_knowledge->>'indexFingerprint','') !~ '^sha256:[a-f0-9]{64}$' or jsonb_typeof(p_knowledge->'config') is distinct from 'object'
  then raise exception 'publication configuration identity invalid' using errcode='22023'; end if;
 select h.active_revision,r.config_digest,r.config_json into current_revision,current_digest,current_config
  from public.knowledge_base_config_heads h left join public.knowledge_base_config_revisions r
   on (r.tenant_id,r.corpus_id,r.revision)=(h.tenant_id,h.corpus_id,h.active_revision)
  where h.tenant_id=p_tenant and h.corpus_id=p_corpus;
 if p_knowledge->>'source'='active' then
  if current_revision is null or current_revision::text is distinct from p_knowledge->>'revision'
   or current_digest is distinct from p_knowledge->>'configDigest' or current_config is distinct from p_knowledge->'config' then
    raise exception 'publication configuration changed' using errcode='P0001'; end if;
 elsif p_knowledge->>'source'='legacy' then
  if current_revision is not null or p_knowledge->>'revision' is not null then raise exception 'publication configuration changed' using errcode='P0001'; end if;
 else raise exception 'publication configuration identity invalid' using errcode='22023'; end if;
end $$;
revoke all on function public.rag_assert_publication_knowledge(jsonb,text,text) from public;

create function public.rag_publication_control(operation text,tenant text,corpus text,document text,arguments jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
 if operation='begin' and exists(select 1 from public.publication_requests q where q.operation_id::text=arguments->>'idempotencyKey') then
  raise exception 'queue publication requires lifecycle-bound begin' using errcode='P0001'; end if;
 return public.rag_publication_control_before_lifecycle_epoch(operation,tenant,corpus,document,arguments);
end $$;
revoke all on function public.rag_publication_control(text,text,text,text,jsonb) from public;
create function public.rag_publish_document_generation(p_tenant text,p_corpus text,p_document text,p_generation bigint,p_revision bigint,p_lease uuid,p_collection text,p_manifest text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select 1 from public.document_publication_attempts a join public.publication_requests q on q.operation_id::text=a.idempotency_key
  where (a.tenant_id,a.corpus_id,a.document_id,a.generation)=(p_tenant,p_corpus,p_document,p_generation)) then
  raise exception 'queue publication requires lifecycle-bound publish' using errcode='P0001'; end if;
 return public.rag_publish_document_generation_before_lifecycle_epoch(p_tenant,p_corpus,p_document,p_generation,p_revision,p_lease,p_collection,p_manifest);
end $$;
revoke all on function public.rag_publish_document_generation(text,text,text,bigint,bigint,uuid,text,text) from public;

create function public.rag_enqueue_publication_request(p_request uuid,p_tenant text,p_corpus text,p_document text,p_manifest text,p_source bytea,p_identity bytea,p_chunks jsonb)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare job public.ingestion_jobs%rowtype; h public.document_publication_heads%rowtype; submitter jsonb; oldq public.publication_requests%rowtype;
begin
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 select * into oldq from public.publication_requests where request_id=p_request;
 if found then
  if (oldq.tenant_id,oldq.corpus_id,oldq.document_id) is distinct from (p_tenant,p_corpus,p_document) then raise exception 'publication request unavailable' using errcode='P0002'; end if;
  if oldq.manifest_json is distinct from p_manifest or oldq.source_bytes is distinct from p_source or oldq.source_identity_bytes is distinct from p_identity or oldq.chunks_json is distinct from p_chunks then
   raise exception 'publication request conflict' using errcode='P0001'; end if;
  if not exists(select 1 from public.publication_request_admissions where request_id=p_request) then raise exception 'legacy admission unverified' using errcode='55000'; end if;
  return;
 end if;
 insert into public.document_publication_heads(tenant_id,corpus_id,document_id) values(p_tenant,p_corpus,p_document) on conflict do nothing;
 select * into h from public.document_publication_heads where (tenant_id,corpus_id,document_id)=(p_tenant,p_corpus,p_document) for update;
 if h.revoked then raise exception 'publication document is withdrawn' using errcode='P0001'; end if;
 select * into job from public.ingestion_jobs where id=p_request and (tenant_id,corpus_id,document_id)=(p_tenant,p_corpus,p_document) and status in ('running','prepared') for update;
 if not found then raise exception 'prepared publication submission identity unavailable' using errcode='55000'; end if;
 submitter:=jsonb_build_object('actorId',job.actor_id,'accessMode',job.access_mode,'role',job.submitted_role,'apiCredentialId',job.api_credential_id);
 perform public.rag_assert_publication_knowledge(job.knowledge_json,p_tenant,p_corpus);
 perform public.rag_assert_publication_submitter(submitter,p_tenant,p_corpus);
 perform public.rag_enqueue_publication_request_before_lifecycle_epoch(p_request,p_tenant,p_corpus,p_document,p_manifest,p_source,p_identity,p_chunks);
 insert into public.publication_request_admissions(request_id,lifecycle_revision,kind,knowledge_json,submitter_json)
  values(p_request,h.revision,'normal',job.knowledge_json,submitter);
end $$;
revoke all on function public.rag_enqueue_publication_request(uuid,text,text,text,text,bytea,bytea,jsonb) from public;

create function public.rag_request_publication_withdrawal(p_request uuid,p_tenant text,p_corpus text,p_document text,p_revision bigint,p_actor text,p_action text,p_trust text[])
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb; replay boolean;
begin
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 select exists(select 1 from public.document_publication_withdrawals where request_id=p_request) into replay;
 if not replay then
  if exists(select 1 from public.publication_requests q where q.request_id=p_request and (q.tenant_id,q.corpus_id,q.document_id) is distinct from (p_tenant,p_corpus,p_document)) then raise exception 'publication request unavailable' using errcode='P0002'; end if;
  if exists(select 1 from public.publication_requests where request_id=p_request) then raise exception 'publication request identity conflict' using errcode='P0001'; end if;
 end if;
 result:=public.rag_request_publication_withdrawal_before_runtime(p_request,p_tenant,p_corpus,p_document,p_revision,p_actor,p_action,p_trust);
 if replay then return result; end if;
 update public.publication_requests set state='cancelled',cancellation_reason='lifecycle-withdrawal' where (tenant_id,corpus_id,document_id)=(p_tenant,p_corpus,p_document) and state in ('queued','claimed');
 update public.ingestion_jobs set status='cancelled',lease_token=null,lease_expires_at=null,error_code=null,updated_at=clock_timestamp()
  where (tenant_id,corpus_id,document_id)=(p_tenant,p_corpus,p_document) and status in ('queued','running');
 return result;
end $$;
revoke all on function public.rag_request_publication_withdrawal(uuid,text,text,text,bigint,text,text,text[]) from public;

create function public.rag_reenable_receipt(p public.publication_reenable_requests)
returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('requestId',p.request_id::text,'tenantId',p.tenant_id,'corpusId',p.corpus_id,'documentId',p.document_id,'action','enable',
  'state','queued','expectedRevision',p.expected_revision::text,'acceptedRevision',p.accepted_revision::text,'sourceGeneration',p.source_generation::text,'manifestDigest',p.manifest_digest,'enabled',false)
$$;
revoke all on function public.rag_reenable_receipt(public.publication_reenable_requests) from public;

create function public.rag_read_publication_reenable_source(p_tenant text,p_corpus text,p_document text,p_revision bigint,p_trust text[])
returns table(source_generation text,content_version text,manifest_digest text,manifest_json text,source_bytes bytea,source_identity_bytes bytea,chunks_json jsonb)
language plpgsql security definer set search_path=pg_catalog as $$
declare h public.document_publication_heads%rowtype; d public.document_assets%rowtype; selected_generation bigint; trust text;
begin
 perform public.rag_assert_publication_lifecycle_scope(p_tenant,p_corpus,p_document,p_trust);
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 select * into h from public.document_publication_heads where (tenant_id,corpus_id,document_id)=(p_tenant,p_corpus,p_document) for update;
 if not found then raise exception 'publication document unavailable' using errcode='P0002'; end if;
 select * into d from public.document_assets where (tenant_id,corpus_id,external_document_id)=(p_tenant,p_corpus,p_document) for update;
 trust:=coalesce(nullif(d.metadata #>> '{document,trustLevel}',''),nullif(d.metadata #>> '{document,trust_level}',''),'external');
 if not found or not trust=any(p_trust) then raise exception 'publication document unavailable' using errcode='P0002'; end if;
 if h.revision is distinct from p_revision or not h.revoked or h.active_generation is not null or coalesce(d.metadata->>'lifecycle','active')<>'active'
   or d.metadata->>'retrieval_enabled' is distinct from 'false' or d.metadata->>'persistence_status' is distinct from 'ready'
   or exists(select 1 from public.document_publication_withdrawals w where (w.tenant_id,w.corpus_id,w.document_id)=(p_tenant,p_corpus,p_document) and w.action='delete') then
   raise exception 'publication document cannot be reenabled' using errcode='P0001'; end if;
 select a.generation into selected_generation from public.document_publication_attempts a join public.document_publication_assets s using(tenant_id,corpus_id,document_id,generation)
  join public.document_publication_receipts r using(tenant_id,corpus_id,document_id,generation)
  where (a.tenant_id,a.corpus_id,a.document_id)=(p_tenant,p_corpus,p_document) and a.status='published' and a.content_version=d.source_hash
   and s.content_version=a.content_version and s.manifest_digest=a.manifest_digest and r.asset_id=d.id
  order by a.generation desc limit 1;
 if selected_generation is null then raise exception 'retained publication preparation unavailable' using errcode='P0034'; end if;
 return query select s.generation::text,s.content_version,s.manifest_digest,s.manifest_json,s.source_bytes,s.source_identity_bytes,
   (select jsonb_agg(c.payload order by c.chunk_index) from public.document_publication_asset_chunks c where (c.tenant_id,c.corpus_id,c.document_id,c.generation)=(p_tenant,p_corpus,p_document,selected_generation))
  from public.document_publication_assets s where (s.tenant_id,s.corpus_id,s.document_id,s.generation)=(p_tenant,p_corpus,p_document,selected_generation);
end $$;
revoke all on function public.rag_read_publication_reenable_source(text,text,text,bigint,text[]) from public;

-- HTTP checks a bounded recipe proof. Raw originals and vectors stay inside
-- PostgreSQL and are copied to the queue only in the final atomic acceptance.
create function public.rag_read_publication_reenable_preparation(p_tenant text,p_corpus text,p_document text,p_revision bigint,p_trust text[])
returns table(source_generation text,content_version text,manifest_digest text,manifest_json text,preparation_identities jsonb)
language plpgsql security definer set search_path=pg_catalog as $$
declare src record; chunk record; root jsonb; identities jsonb:='[]'::jsonb; seen integer:=0; descriptor text; metadata text; identity jsonb;
begin
 select * into src from public.rag_read_publication_reenable_source(p_tenant,p_corpus,p_document,p_revision,p_trust);
 if not found then raise exception 'retained publication preparation unavailable' using errcode='P0034'; end if;
 root:=src.manifest_json::jsonb;
 if src.manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(src.manifest_json,'UTF8')),'hex')
  or jsonb_typeof(root->'chunks') is distinct from 'array' then raise exception 'retained publication manifest is damaged' using errcode='55000'; end if;
 for chunk in select c.chunk_index,c.payload from public.document_publication_asset_chunks c where (c.tenant_id,c.corpus_id,c.document_id,c.generation)=(p_tenant,p_corpus,p_document,src.source_generation::bigint) order by c.chunk_index loop
  descriptor:=chunk.payload->>'descriptorJson';metadata:=chunk.payload->>'metadataJson';
  if chunk.chunk_index<>seen or descriptor is null or metadata is null
   or (root->'chunks'->seen->>'chunkIndex')::integer is distinct from seen
   or root->'chunks'->seen->>'descriptorDigest' is distinct from 'sha256:'||encode(sha256(convert_to(descriptor,'UTF8')),'hex')
   or descriptor::jsonb->>'metadataDigest' is distinct from 'sha256:'||encode(sha256(convert_to(metadata,'UTF8')),'hex') then
   raise exception 'retained preparation metadata is damaged' using errcode='55000'; end if;
  identity:=metadata::jsonb->'knowledgeConfig';
  if identity is not null and identity<>'null'::jsonb then
   if jsonb_typeof(identity)<>'object' or octet_length(identity::text)>2048 then raise exception 'retained preparation identity unsupported' using errcode='P0034'; end if;
   if (select count(*) from jsonb_object_keys(identity))<>4 or not identity ?& array['source','revision','configDigest','indexFingerprint'] then raise exception 'retained preparation identity unsupported' using errcode='P0034'; end if;
  end if;
  identities:=identities||jsonb_build_array(identity);seen:=seen+1;
  if octet_length(identities::text)>262144 then raise exception 'retained preparation identity capacity exceeded' using errcode='P0034'; end if;
 end loop;
 if seen<1 or seen>1000 or seen<>jsonb_array_length(root->'chunks') then raise exception 'retained preparation metadata is incomplete' using errcode='55000'; end if;
 return query select src.source_generation,src.content_version,src.manifest_digest,src.manifest_json,identities;
end $$;
revoke all on function public.rag_read_publication_reenable_preparation(text,text,text,bigint,text[]) from public;

create function public.rag_request_publication_reenable(p_request uuid,p_tenant text,p_corpus text,p_document text,p_revision bigint,p_actor text,p_access_mode text,p_role text,p_credential uuid,p_source_generation bigint,p_manifest_digest text,p_knowledge jsonb,p_trust text[])
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare existing public.publication_reenable_requests%rowtype; src record; submitter jsonb; trust text;
begin
 perform public.rag_assert_publication_lifecycle_scope(p_tenant,p_corpus,p_document,p_trust);
 if p_request is null or p_tenant is null or p_corpus is null or p_document is null or p_revision is null or p_revision<1 or p_revision>=9223372036854775807
  or p_actor is null or btrim(p_actor)='' or length(p_actor)>256 or p_actor<>btrim(p_actor) or p_actor ~ '[[:cntrl:]]' or p_trust is null or cardinality(p_trust) not between 1 and 4
  or not p_trust <@ array['trusted','reviewed','external','quarantined']::text[] then raise exception 'invalid publication reenable request' using errcode='22023'; end if;
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 perform pg_advisory_xact_lock(hashtextextended('rag-publication-withdrawal:'||p_request::text,0));
 submitter:=jsonb_build_object('actorId',p_actor,'accessMode',p_access_mode,'role',p_role,'apiCredentialId',p_credential::text);
 perform public.rag_assert_publication_submitter(submitter,p_tenant,p_corpus);
 select * into existing from public.publication_reenable_requests where request_id=p_request;
 if found then
  if (existing.tenant_id,existing.corpus_id,existing.document_id) is distinct from (p_tenant,p_corpus,p_document) or not existing.trust_level=any(p_trust) then raise exception 'publication reenable unavailable' using errcode='P0002'; end if;
  if existing.expected_revision<>p_revision or existing.actor_id<>p_actor then raise exception 'publication reenable identity conflict' using errcode='P0001'; end if;
  return public.rag_reenable_receipt(existing);
 end if;
 if exists(select 1 from public.document_publication_withdrawals w where w.request_id=p_request and ((w.tenant_id,w.corpus_id,w.document_id) is distinct from (p_tenant,p_corpus,p_document) or not w.trust_level=any(p_trust))) then raise exception 'publication reenable unavailable' using errcode='P0002'; end if;
 if exists(select 1 from public.publication_requests q where q.request_id=p_request and (q.tenant_id,q.corpus_id,q.document_id) is distinct from (p_tenant,p_corpus,p_document)) then raise exception 'publication reenable unavailable' using errcode='P0002'; end if;
 if exists(select 1 from public.document_publication_withdrawals where request_id=p_request) or exists(select 1 from public.publication_requests where request_id=p_request) then raise exception 'publication reenable identity conflict' using errcode='P0001'; end if;
 -- A read-only replay probe has no source payload and cannot accept new work.
 if p_source_generation is null and p_manifest_digest is null and p_knowledge is null then return null; end if;
 select * into src from public.rag_read_publication_reenable_source(p_tenant,p_corpus,p_document,p_revision,p_trust);
 if not found or src.source_generation::bigint is distinct from p_source_generation or src.manifest_digest is distinct from p_manifest_digest then raise exception 'retained preparation changed' using errcode='P0001'; end if;
 perform public.rag_assert_publication_knowledge(p_knowledge,p_tenant,p_corpus);
 select coalesce(nullif(d.metadata #>> '{document,trustLevel}',''),nullif(d.metadata #>> '{document,trust_level}',''),'external') into trust from public.document_assets d where (d.tenant_id,d.corpus_id,d.external_document_id)=(p_tenant,p_corpus,p_document);
 update public.document_publication_heads set revision=revision+1,updated_at=clock_timestamp() where (tenant_id,corpus_id,document_id)=(p_tenant,p_corpus,p_document);
 perform public.rag_enqueue_publication_request_before_lifecycle_epoch(p_request,p_tenant,p_corpus,p_document,src.manifest_json,src.source_bytes,src.source_identity_bytes,src.chunks_json);
 insert into public.publication_request_admissions(request_id,lifecycle_revision,kind,knowledge_json,submitter_json,source_generation) values(p_request,p_revision+1,'reenable',p_knowledge,submitter,p_source_generation);
 insert into public.publication_reenable_requests(request_id,tenant_id,corpus_id,document_id,expected_revision,accepted_revision,actor_id,trust_level,source_generation,manifest_digest)
  values(p_request,p_tenant,p_corpus,p_document,p_revision,p_revision+1,p_actor,trust,p_source_generation,p_manifest_digest) returning * into existing;
 return public.rag_reenable_receipt(existing);
end $$;
revoke all on function public.rag_request_publication_reenable(uuid,text,text,text,bigint,text,text,text,uuid,bigint,text,jsonb,text[]) from public;

create function public.rag_read_publication_reenable_request(p_request uuid,p_tenant text,p_corpus text,p_document text,p_trust text[])
returns jsonb language plpgsql security definer stable set search_path=pg_catalog as $$
declare r public.publication_reenable_requests%rowtype; q public.publication_requests%rowtype; a public.publication_request_admissions%rowtype; active boolean; state text;
begin
 perform public.rag_assert_publication_lifecycle_scope(p_tenant,p_corpus,p_document,p_trust);
 if p_request is null then raise exception 'invalid reenable request identity' using errcode='22023'; end if;
 select * into r from public.publication_reenable_requests where request_id=p_request and (tenant_id,corpus_id,document_id)=(p_tenant,p_corpus,p_document) and trust_level=any(p_trust);
 if not found then return null; end if;
 select * into q from public.publication_requests where request_id=p_request; select * into a from public.publication_request_admissions where request_id=p_request;
 select exists(select 1 from public.document_publication_heads h join public.document_assets d on (d.tenant_id,d.corpus_id,d.external_document_id)=(h.tenant_id,h.corpus_id,h.document_id)
  where (h.tenant_id,h.corpus_id,h.document_id)=(p_tenant,p_corpus,p_document) and not h.revoked and h.active_generation=a.started_generation and d.metadata->>'retrieval_enabled' is distinct from 'false' and coalesce(d.metadata->>'lifecycle','active')='active') into active;
 state:=case when active then 'published' when q.state='cancelled' then 'cancelled' when q.state='queued' then 'queued'
  when exists(select 1 from public.document_publication_attempts x where (x.tenant_id,x.corpus_id,x.document_id,x.generation)=(p_tenant,p_corpus,p_document,a.started_generation) and x.status in ('failed','superseded','revoked')) then 'failed' else 'publishing' end;
 return public.rag_reenable_receipt(r)||jsonb_build_object('state',state,'currentlyEnabled',active);
end $$;
revoke all on function public.rag_read_publication_reenable_request(uuid,text,text,text,text[]) from public;

create function public.rag_read_publication_lifecycle_state(p_tenant text,p_corpus text,p_document text,p_trust text[])
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
 perform public.rag_assert_publication_lifecycle_scope(p_tenant,p_corpus,p_document,p_trust);
 select jsonb_build_object('assetId',d.id::text,'tenantId',h.tenant_id,'corpusId',h.corpus_id,'documentId',h.document_id,'headRevision',h.revision::text,'revoked',h.revoked,
  'enabled',not h.revoked and h.active_generation is not null and d.metadata->>'retrieval_enabled' is distinct from 'false' and coalesce(d.metadata->>'lifecycle','active')='active',
  'lifecycle',coalesce(d.metadata->>'lifecycle','active'),'reenableRequestId',r.request_id::text,'reenableState',case when r.request_id is null then null else public.rag_read_publication_reenable_request(r.request_id,p_tenant,p_corpus,p_document,p_trust)->>'state' end)
 into result from public.document_publication_heads h join public.document_assets d on (d.tenant_id,d.corpus_id,d.external_document_id)=(h.tenant_id,h.corpus_id,h.document_id)
 left join lateral (select x.request_id from public.publication_reenable_requests x where (x.tenant_id,x.corpus_id,x.document_id)=(h.tenant_id,h.corpus_id,h.document_id) order by x.created_at desc,x.request_id desc limit 1) r on true
 where (h.tenant_id,h.corpus_id,h.document_id)=(p_tenant,p_corpus,p_document) and coalesce(nullif(d.metadata #>> '{document,trustLevel}',''),nullif(d.metadata #>> '{document,trust_level}',''),'external')=any(p_trust)
;
 return result;
end $$;
revoke all on function public.rag_read_publication_lifecycle_state(text,text,text,text[]) from public;

-- A claim remains one-shot; cancellation never recycles an operation identity.
drop function public.rag_claim_publication_request(uuid);
create function public.rag_claim_publication_request(p_operation uuid)
returns table(request_id uuid,tenant_id text,corpus_id text,document_id text,manifest_json text,source_bytes bytea,source_identity_bytes bytea,chunks_json jsonb,admission_json jsonb)
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if p_operation is null then raise exception 'invalid operation identity' using errcode='22023'; end if;
 if exists(select 1 from public.publication_requests q where q.operation_id=p_operation) then raise exception 'operation already claimed; inspect outcome' using errcode='P0001'; end if;
 update public.publication_requests q set state='cancelled',cancellation_reason='lifecycle-admission-stale'
  where q.state='queued' and not exists(select 1 from public.publication_request_admissions a join public.document_publication_heads h on (h.tenant_id,h.corpus_id,h.document_id)=(q.tenant_id,q.corpus_id,q.document_id)
   where a.request_id=q.request_id and h.revision=a.lifecycle_revision and ((a.kind='normal' and not h.revoked) or (a.kind='reenable' and h.revoked)));
 return query with candidate as (select q.request_id from public.publication_requests q join public.publication_request_admissions a on a.request_id=q.request_id where q.state='queued' order by q.created_at,q.request_id for update of q skip locked limit 1),
 claimed as(update public.publication_requests q set state='claimed',claimed_at=clock_timestamp(),operation_id=p_operation from candidate c where q.request_id=c.request_id returning q.*)
 select q.request_id,q.tenant_id,q.corpus_id,q.document_id,q.manifest_json,q.source_bytes,q.source_identity_bytes,q.chunks_json,
  jsonb_build_object('kind',a.kind,'lifecycleRevision',a.lifecycle_revision::text,'knowledge',a.knowledge_json,'submitter',a.submitter_json,'sourceGeneration',a.source_generation::text)
 from claimed q join public.publication_request_admissions a on a.request_id=q.request_id;
end $$;
revoke all on function public.rag_claim_publication_request(uuid) from public;

create function public.rag_begin_publication_claim(p_operation uuid,p_collection text,p_providers text[])
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare q public.publication_requests%rowtype; a public.publication_request_admissions%rowtype; h public.document_publication_heads%rowtype; result jsonb; found_scope record;
begin
 select tenant_id,corpus_id into found_scope from public.publication_requests where operation_id=p_operation;
 if not found then raise exception 'publication claim unavailable' using errcode='P0001'; end if;
 perform public.rag_lock_knowledge_config(found_scope.tenant_id,found_scope.corpus_id,false);
 select * into q from public.publication_requests where operation_id=p_operation;
 select * into a from public.publication_request_admissions where request_id=q.request_id;
 if not found or q.state<>'claimed' then raise exception 'publication admission unavailable' using errcode='P0001'; end if;
 perform public.rag_assert_publication_knowledge(a.knowledge_json,q.tenant_id,q.corpus_id);
 perform public.rag_assert_publication_submitter(a.submitter_json,q.tenant_id,q.corpus_id);
 select * into h from public.document_publication_heads where (tenant_id,corpus_id,document_id)=(q.tenant_id,q.corpus_id,q.document_id) for update;
 if a.started_generation is not null then
  if h.generation<>a.started_generation or h.revision<>a.started_revision or h.revoked then raise exception 'publication claim already changed' using errcode='P0001'; end if;
 else
  if h.revision<>a.lifecycle_revision or (a.kind='normal' and h.revoked) or (a.kind='reenable' and not h.revoked) then raise exception 'publication lifecycle admission changed' using errcode='P0001'; end if;
  if a.kind='reenable' then
   if not exists(select 1 from public.document_assets d where (d.tenant_id,d.corpus_id,d.external_document_id)=(q.tenant_id,q.corpus_id,q.document_id) and d.metadata->>'retrieval_enabled'='false' and coalesce(d.metadata->>'lifecycle','active')='active') then raise exception 'reenable source no longer eligible' using errcode='P0001'; end if;
   update public.document_publication_heads set revoked=false where (tenant_id,corpus_id,document_id)=(q.tenant_id,q.corpus_id,q.document_id);
  end if;
 end if;
 result:=public.rag_publication_control_before_lifecycle_epoch('begin',q.tenant_id,q.corpus_id,q.document_id,jsonb_build_object('idempotencyKey',p_operation::text,'contentVersion',(q.manifest_json::jsonb)->>'contentVersion','manifestDigest','sha256:'||encode(sha256(convert_to(q.manifest_json,'UTF8')),'hex'),'physicalCollection',p_collection,'requiredProviders',to_jsonb(p_providers)));
 update public.publication_request_admissions set started_generation=(result->>'generation')::bigint,started_revision=(result->>'revision')::bigint where request_id=q.request_id;
 return result;
end $$;
revoke all on function public.rag_begin_publication_claim(uuid,text,text[]) from public;

create function public.rag_publish_publication_claim(p_operation uuid,p_generation bigint,p_revision bigint,p_lease uuid,p_collection text,p_manifest text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare q public.publication_requests%rowtype; a public.publication_request_admissions%rowtype; h public.document_publication_heads%rowtype; result jsonb; found_scope record;
begin
 select tenant_id,corpus_id into found_scope from public.publication_requests where operation_id=p_operation;
 if not found then raise exception 'publication claim unavailable' using errcode='P0001'; end if;
 perform public.rag_lock_knowledge_config(found_scope.tenant_id,found_scope.corpus_id,false);
 select * into q from public.publication_requests where operation_id=p_operation;
 select * into a from public.publication_request_admissions where request_id=q.request_id;
 if not found or q.state<>'claimed' or a.started_generation is distinct from p_generation or a.started_revision is distinct from p_revision then raise exception 'publication lifecycle admission changed' using errcode='P0001'; end if;
 perform public.rag_assert_publication_knowledge(a.knowledge_json,q.tenant_id,q.corpus_id);
 perform public.rag_assert_publication_submitter(a.submitter_json,q.tenant_id,q.corpus_id);
 select * into h from public.document_publication_heads where (tenant_id,corpus_id,document_id)=(q.tenant_id,q.corpus_id,q.document_id) for update;
 if h.revoked or h.generation<>p_generation then raise exception 'publication head changed' using errcode='P0001'; end if;
 if a.kind='reenable' then
  update public.document_assets set metadata=metadata||jsonb_build_object('retrieval_enabled',true),updated_at=clock_timestamp()
   where (tenant_id,corpus_id,external_document_id)=(q.tenant_id,q.corpus_id,q.document_id) and metadata->>'retrieval_enabled'='false' and coalesce(metadata->>'lifecycle','active')='active';
  if not found and h.active_generation is distinct from p_generation then raise exception 'reenable source no longer eligible' using errcode='P0001'; end if;
 end if;
 result:=public.rag_publish_document_generation_before_lifecycle_epoch(q.tenant_id,q.corpus_id,q.document_id,p_generation,p_revision,p_lease,p_collection,p_manifest);
 return result;
end $$;
revoke all on function public.rag_publish_publication_claim(uuid,bigint,bigint,uuid,text,text) from public;

-- Status polling must stay scoped as reenabling history grows across tenants.
create index publication_reenable_latest_document on public.publication_reenable_requests
 (tenant_id,corpus_id,document_id,created_at desc,request_id desc);
