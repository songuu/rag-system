-- Query readers receive original sealed identities, never a mutable writer lease.
create function public.rag_read_corpus_query_resource_proofs(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare pin public.corpus_candidate_reader_pins%rowtype;r record;binding jsonb;binding_text text;projection text;frames text[];items jsonb:='[]';result jsonb;n integer:=0;
begin
 -- This establishes the existing head/build/seal/resource lock order and verifies
 -- the entire pinned vector before any provider identity is projected.
 perform public.rag_read_corpus_candidate_reader_pin(p_pin,p_secret,p_tenant,p_corpus,true);
 select * into strict pin from public.corpus_candidate_reader_pins where pin_id=p_pin;
 frames:=array['corpus-query/resources/v1',p_pin::text,pin.root_id::text,pin.view_digest,pin.resource_vector_digest,
  (select(count(*)*2)::text from public.corpus_publication_root_shards where root_id=pin.root_id)];
 for r in
  select rs.shard_id as root_shard_id,rs.physical_generation as root_physical_generation,provider.value as resource,s.schema_digest,j.*
  from public.corpus_publication_root_shards rs
  cross join lateral jsonb_array_elements(rs.providers_json) provider
  join public.corpus_provider_trusted_seals s on s.seal_attempt_id=rs.seal_attempt_id and s.provider=provider.value->>'provider'
  join public.corpus_provider_operations j on j.operation_id=s.operation_id
  where rs.root_id=pin.root_id and s.state='sealed' and j.state='completed'
   and s.operation_id=(provider.value->>'operationId')::uuid and s.seal_digest=provider.value->>'sealDigest'
   and (j.tenant_id,j.corpus_id)=(p_tenant,p_corpus)
  order by rs.shard_id,case when s.provider='milvus' then 0 else 1 end
 loop
  n:=n+1;if n>16 then raise exception 'corpus query resource proof capacity exceeded' using errcode='54000';end if;
  binding:=jsonb_build_object('requestId',r.request_id::text,'tenantId',r.tenant_id,'corpusId',r.corpus_id,'buildFence',r.build_fence::text,
   'attemptId',r.attempt_id::text,'shardId',r.shard_id,'provider',r.provider,'operationId',r.operation_id::text,'physicalGeneration',r.physical_generation::text,
   'planDigest',r.plan_digest,'snapshotDigest',r.snapshot_digest,'indexFingerprint',r.index_fingerprint,'reservedName',r.reserved_name,
   'backendId',r.backend_id::text,'backendIdentity',r.backend_identity,'ownerMarker',r.owner_marker,'resourceId',r.resource_id);
  binding_text:=binding::text;
  if octet_length(convert_to(binding_text,'UTF8'))>8192 then raise exception 'corpus query resource binding oversized' using errcode='54000';end if;
  if (binding->>'physicalGeneration',binding->>'provider',binding->>'backendId',binding->>'backendIdentity',binding->>'resourceId',binding->>'reservedName')
   is distinct from(r.root_physical_generation::text,r.resource->>'provider',r.resource->>'backendId',r.resource->>'backendIdentity',r.resource->>'resourceId',r.resource->>'resourceName')
   then raise exception 'corpus query sealed resource identity differs' using errcode='P0038';end if;
  projection:=public.rag_corpus_build_hash(array['corpus-query/resource/v1',pin.view_digest,p_pin::text,r.shard_id::text,r.provider,r.physical_generation::text,
   r.resource->>'resourceReferenceId',r.resource->>'resourceEpoch',r.resource->>'sealDigest',r.schema_digest,binding_text]);
  items:=items||jsonb_build_array(jsonb_build_object('provider',r.provider,'shardId',r.shard_id,'physicalGeneration',r.physical_generation::text,
   'resourceReferenceId',r.resource->>'resourceReferenceId','resourceEpoch',r.resource->>'resourceEpoch','sealDigest',r.resource->>'sealDigest',
   'schemaDigest',r.schema_digest,'bindingJson',binding_text,'projectionDigest',projection));
  frames:=array_append(frames,projection);
 end loop;
 if n<2 or n<>(select count(*)*2 from public.corpus_publication_root_shards where root_id=pin.root_id) then raise exception 'corpus query sealed resource set incomplete' using errcode='P0038';end if;
 result:=jsonb_build_object('profile','corpus-query-resources/v1','pinId',p_pin::text,'rootId',pin.root_id::text,'viewDigest',pin.view_digest,
  'resourceVectorDigest',pin.resource_vector_digest,'resources',items,'receiptDigest',public.rag_corpus_build_hash(frames),
  'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
 if octet_length(convert_to(result::text,'UTF8'))>196608 then raise exception 'corpus query resource proof page oversized' using errcode='54000';end if;
 return result;
end $$;
revoke all on function public.rag_read_corpus_query_resource_proofs(uuid,uuid,text,text) from public;
