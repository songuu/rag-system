-- Canonical metadata is projected before provider recall. The older five-port
-- candidate reader remains unchanged; only a separate filtered-reader role may
-- receive this additional entry point.
create function public.rag_read_corpus_candidate_filter_documents(p_pin uuid,p_secret uuid,p_tenant text,p_corpus text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 pin public.corpus_candidate_reader_pins%rowtype;
 entry record;asset record;member jsonb;manifest jsonb;source jsonb;recipe jsonb;
 source_text text;source_created text;projection_digest text;receipt_frames text[];
 row_json jsonb;rows_array jsonb[]:='{}'::jsonb[];result jsonb;
 expected_count integer;seen integer:=0;manifest_size bigint;proof_bytes bigint:=0;wire_bytes bigint;
begin
 -- The existing current reader acquires configuration/ACL/head/source/resource
 -- locks in their established order and verifies the complete protected pin.
 perform public.rag_read_corpus_candidate_reader_pin(p_pin,p_secret,p_tenant,p_corpus,true);
 select * into pin from public.corpus_candidate_reader_pins where pin_id=p_pin and(tenant_id,corpus_id)=(p_tenant,p_corpus);
 if not found then raise exception 'corpus prefilter pin unavailable' using errcode='P0002';end if;
 expected_count:=(pin.view_json->>'allowedDocumentCount')::integer;
 if expected_count not between 0 and 1000 then raise exception 'corpus prefilter document capacity exceeded' using errcode='54000';end if;
 recipe:=(pin.view_json->>'recipeJson')::jsonb;
 receipt_frames:=array['corpus-candidate/filter-documents/v1',p_pin::text,pin.root_id::text,pin.head_revision::text,pin.visibility_epoch::text,pin.view_digest,expected_count::text];
 result:=jsonb_build_object('profile','corpus-candidate-filter-documents/v1','pinId',p_pin::text,'rootId',pin.root_id::text,
  'headRevision',pin.head_revision::text,'visibilityEpoch',pin.visibility_epoch::text,'viewDigest',pin.view_digest,
  'documentCount',expected_count,'documents','[]'::jsonb,'receiptDigest','sha256:'||repeat('0',64),'onlineActivationAllowed',false,'physicalDeletionAuthorized',false);
 wire_bytes:=octet_length(convert_to(result::text,'UTF8'));
 for entry in select document_id,member_json from public.corpus_publication_root_members
  where root_id=pin.root_id and not(pin.view_json->'tombstones' ? document_id) order by document_id collate "C" loop
  seen:=seen+1;
  if seen>expected_count or seen>1000 then raise exception 'corpus prefilter member count differs' using errcode='P0038';end if;
  member:=entry.member_json;
  -- Bound the immutable text before loading/parsing it. The complete prepared
  -- primary key prevents sibling-document or chunk scans.
  select octet_length(convert_to(manifest_json,'UTF8')) into manifest_size from public.document_publication_assets
   where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,entry.document_id,(member->>'documentGeneration')::bigint);
  if not found or manifest_size is null then raise exception 'corpus prefilter prepared manifest missing' using errcode='P0038';end if;
  proof_bytes:=proof_bytes+manifest_size;
  if manifest_size>4194304 or proof_bytes>67108864 then raise exception 'corpus prefilter manifest proof capacity exceeded' using errcode='54000';end if;
  select manifest_json,manifest_digest,created_at into asset from public.document_publication_assets
   where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,entry.document_id,(member->>'documentGeneration')::bigint);
  if not found or asset.manifest_digest is distinct from member->>'manifestDigest'
   or asset.manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(asset.manifest_json,'UTF8')),'hex') then
   raise exception 'corpus prefilter immutable manifest hash differs' using errcode='P0038';end if;
  manifest:=asset.manifest_json::jsonb;
  if manifest->>'profile' is distinct from 'rag-publication-asset/v1'
   or(manifest->>'tenantId',manifest->>'corpusId',manifest->>'documentId',manifest->>'contentVersion',manifest#>>'{source,identityDigest}')
    is distinct from(p_tenant,p_corpus,entry.document_id,member->>'contentVersion',member->>'contentVersion')
   or jsonb_typeof(manifest->'chunks') is distinct from 'array' or jsonb_array_length(manifest->'chunks')<>(member->>'chunkCount')::integer
   or regexp_replace(manifest#>>'{embedding,model}',':latest$','') is distinct from regexp_replace(recipe#>>'{embedding,model}',':latest$','')
   or(manifest#>>'{embedding,revision}',manifest#>>'{embedding,dimension}',manifest#>>'{embedding,indexSchema}')
    is distinct from(recipe#>>'{embedding,revision}','768',recipe#>>'{embedding,indexSchema}') then
   raise exception 'corpus prefilter prepared manifest binding differs' using errcode='P0038';end if;
  source:=jsonb_build_object('originalName',manifest#>'{source,originalName}','sourceKind',manifest#>'{source,sourceKind}',
   'documentMetadata',coalesce(manifest#>'{source,documentMetadata}','{}'::jsonb));
  if jsonb_typeof(source->'originalName') is distinct from 'string'
   or octet_length(convert_to(source->>'originalName','UTF8')) not between 1 and 512
   or jsonb_typeof(source->'sourceKind') is distinct from 'string'
   or octet_length(convert_to(source->>'sourceKind','UTF8')) not between 1 and 64
   or jsonb_typeof(source->'documentMetadata') is distinct from 'object'
   or octet_length(convert_to((source->'documentMetadata')::text,'UTF8'))>8192 then
   raise exception 'corpus prefilter source projection differs' using errcode='P0038';end if;
  source_text:=source::text;
  if octet_length(convert_to(source_text,'UTF8'))>16384 then raise exception 'corpus prefilter source capacity exceeded' using errcode='54000';end if;
  source_created:=to_char(asset.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
  projection_digest:=public.rag_corpus_build_hash(array['corpus-candidate/filter-document/v1',pin.view_digest,p_pin::text,
   entry.document_id,member->>'documentGeneration',member->>'shardId',member->>'contentVersion',member->>'manifestDigest',source_text,source_created]);
  row_json:=jsonb_build_object('documentId',entry.document_id,'documentGeneration',member->>'documentGeneration','shardId',(member->>'shardId')::integer,
   'contentVersion',member->>'contentVersion','manifestDigest',member->>'manifestDigest','sourceJson',source_text,'sourceCreatedAt',source_created,'projectionDigest',projection_digest);
  if octet_length(convert_to(row_json::text,'UTF8'))>32768 then raise exception 'corpus prefilter document projection capacity exceeded' using errcode='54000';end if;
  -- JSONB adds exactly comma-space between entries. Reject before appending;
  -- the fixed-size receipt placeholder has the same wire size as its digest.
  wire_bytes:=wire_bytes+octet_length(convert_to(row_json::text,'UTF8'))+case when seen>1 then 2 else 0 end;
  if wire_bytes>16777216 then raise exception 'corpus prefilter response capacity exceeded' using errcode='54000';end if;
  rows_array:=array_append(rows_array,row_json);receipt_frames:=receipt_frames||projection_digest;
 end loop;
 if seen<>expected_count then raise exception 'corpus prefilter complete member count differs' using errcode='P0038';end if;
 result:=jsonb_set(jsonb_set(result,'{documents}',to_jsonb(rows_array)),'{receiptDigest}',to_jsonb(public.rag_corpus_build_hash(receipt_frames)));
 if octet_length(convert_to(result::text,'UTF8'))>16777216 then raise exception 'corpus prefilter final response capacity exceeded' using errcode='54000';end if;
 if public.rag_assert_corpus_root_actor(pin.actor_json,p_tenant,p_corpus,false,array(select jsonb_array_elements_text(pin.trust_json))) is distinct from pin.acl_fingerprint then
  raise exception 'corpus prefilter current credential differs' using errcode='42501';end if;
 return result;
exception when invalid_text_representation or numeric_value_out_of_range then raise exception 'corpus prefilter canonical evidence encoding differs' using errcode='P0038';
end $$;
revoke all on function public.rag_read_corpus_candidate_filter_documents(uuid,uuid,text,text) from public;
