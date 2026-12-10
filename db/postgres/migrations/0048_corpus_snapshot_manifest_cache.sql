-- Preserve snapshot authority and output while avoiding repeated JSON parsing
-- for each chunk of the same sealed document. Old migration bytes stay fixed.
-- CREATE OR REPLACE retains this private function identity and existing ACL.
create or replace function public.rag_corpus_build_snapshot(p_tenant text,p_corpus text,p_knowledge jsonb) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare
 h public.document_publication_heads%rowtype;d record;a public.document_publication_attempts%rowtype;
 s public.document_publication_assets%rowtype;m public.document_publication_provider_seals%rowtype;e public.document_publication_provider_seals%rowtype;
 op public.elasticsearch_publication_operations%rowtype;c record;root jsonb;descriptor jsonb;descriptor_text text;metadata_text text;prepared_config jsonb;vector bytea;m_json jsonb;e_json jsonb;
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
  if jsonb_array_length(root->'chunks') not between 1 and 1000 then
   raise exception 'published chunk manifests are incomplete' using errcode='P0038';end if;
  -- Parse each sealed document manifest once; per-chunk casts grow quadratically.
  m_json:=m.provider_manifest_json::jsonb;e_json:=e.provider_manifest_json::jsonb;
  if jsonb_typeof(m_json) is distinct from 'array' or jsonb_typeof(e_json) is distinct from 'array'
   or jsonb_array_length(m_json)<>jsonb_array_length(root->'chunks') or jsonb_array_length(e_json)<>jsonb_array_length(root->'chunks') then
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
    or(m_json->seen->>'descriptorDigest',e_json->seen->>'descriptorDigest') is distinct from(root->'chunks'->seen->>'descriptorDigest',root->'chunks'->seen->>'descriptorDigest') then
    raise exception 'prepared chunk payload changed' using errcode='P0038';end if;
   -- The sealed recipe must exist in this corpus's immutable revision history.
   -- Answer/retrieval-only revisions may reuse a source, but index recipes cannot.
   prepared_config:=metadata_text::jsonb->'knowledgeConfig';
   if jsonb_typeof(prepared_config) is distinct from 'object' or prepared_config->>'source' is distinct from 'active'
    or jsonb_typeof(prepared_config->'revision') is distinct from 'string'
    or coalesce(prepared_config->>'revision','') !~ '^[1-9][0-9]{0,18}$'
    or prepared_config->>'indexFingerprint' is distinct from p_knowledge->>'indexFingerprint' then
    raise exception 'prepared source configuration binding unavailable' using errcode='P0038';end if;
   if (prepared_config->>'revision')::numeric>9223372036854775807 then
    raise exception 'prepared source configuration revision unavailable' using errcode='P0038';end if;
   if not exists(select 1 from public.knowledge_base_config_revisions r where
    (r.tenant_id,r.corpus_id,r.revision)=(p_tenant,p_corpus,(prepared_config->>'revision')::bigint)
    and r.config_digest=prepared_config->>'configDigest' and r.index_fingerprint=prepared_config->>'indexFingerprint') then
    raise exception 'prepared source configuration history changed' using errcode='P0038';end if;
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
