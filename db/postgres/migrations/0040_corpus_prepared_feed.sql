-- A private bounded source port. It allocates no resources and grants no dispatch authority.
-- Live heads are indexed separately so archived corpus history cannot make a page unbounded.
create index document_publication_heads_live_corpus_feed on public.document_publication_heads
 (tenant_id,corpus_id,document_id collate "C") where not revoked and active_generation is not null;

create function public.rag_assert_corpus_feed_headers(p public.corpus_build_requests) returns void
language plpgsql set search_path=pg_catalog as $$
declare h public.document_publication_heads%rowtype;d record;s record;a record;member jsonb;
 active_heads integer:=0;eligible integer:=0;k jsonb;
begin
 k:=public.rag_corpus_build_configuration(p.tenant_id,p.corpus_id);
 if k is distinct from p.knowledge_json then raise exception 'corpus feed configuration changed' using errcode='P0039';end if;
 -- The caller already holds the exclusive config fence and request lock. Some
 -- legacy canonical metadata writers lack that fence. NOWAIT row locks avoid
 -- reversing their arbitrary multi-document lock order while holding our fence.
 for h in select x.* from public.document_publication_heads x
  where(x.tenant_id,x.corpus_id)=(p.tenant_id,p.corpus_id) and not x.revoked and x.active_generation is not null
  order by x.document_id collate "C" limit 1001 for share nowait loop
  active_heads:=active_heads+1;
  if active_heads>1000 then raise exception 'corpus feed live header capacity exceeded' using errcode='54000';end if;
  select x.id,x.source_hash,x.xmin::text asset_revision,x.metadata->>'retrieval_enabled' retrieval_enabled,
   x.metadata->>'lifecycle' lifecycle,x.metadata ? 'source_kind' has_source_kind,x.metadata->>'persistence_status' persistence_status into d from public.document_assets x
   where(x.tenant_id,x.corpus_id,x.external_document_id)=(p.tenant_id,p.corpus_id,h.document_id) for share nowait;
  if not found then raise exception 'corpus feed canonical source unavailable' using errcode='P0038';end if;
  if d.retrieval_enabled='false' or coalesce(d.lifecycle,'active')<>'active' then continue;end if;
  if not d.has_source_kind or d.persistence_status is distinct from 'ready' then
   raise exception 'corpus feed canonical source unavailable' using errcode='P0038';end if;
  eligible:=eligible+1;
  select member_json into member from public.corpus_build_members
   where(tenant_id,corpus_id,request_id,document_id)=(p.tenant_id,p.corpus_id,p.request_id,h.document_id);
  if not found or(member->>'documentGeneration',member->>'headRevision',member->>'assetId',member->>'assetRevision',member->>'contentVersion')
   is distinct from(h.active_generation::text,h.revision::text,d.id::text,d.asset_revision,d.source_hash) then
   raise exception 'corpus feed membership or canonical revision changed' using errcode='P0038';end if;
  -- An unchanged xmin binds the exact metadata already hashed during admission.
  -- Read only immutable headers here: no source bytes or all-chunk rescans.
  select content_version,manifest_digest into s from public.document_publication_assets
   where(tenant_id,corpus_id,document_id,generation)=(p.tenant_id,p.corpus_id,h.document_id,h.active_generation) for share nowait;
  if not found or(s.content_version,s.manifest_digest) is distinct from(member->>'contentVersion',member->>'manifestDigest') then
   raise exception 'corpus feed prepared header changed' using errcode='P0038';end if;
  select status,content_version,manifest_digest into a from public.document_publication_attempts
   where(tenant_id,corpus_id,document_id,generation)=(p.tenant_id,p.corpus_id,h.document_id,h.active_generation);
  if not found or a.status<>'published' or(a.content_version,a.manifest_digest) is distinct from(s.content_version,s.manifest_digest)
   or not exists(select 1 from public.document_publication_receipts r
    where(r.tenant_id,r.corpus_id,r.document_id,r.generation,r.asset_id)=(p.tenant_id,p.corpus_id,h.document_id,h.active_generation,d.id)
    and r.manifest_digest=s.manifest_digest) then
   raise exception 'corpus feed publication header changed' using errcode='P0038';end if;
 end loop;
 if eligible<>p.document_count then raise exception 'corpus feed membership changed' using errcode='P0038';end if;
end $$;
revoke all on function public.rag_assert_corpus_feed_headers(public.corpus_build_requests) from public;

create function public.rag_read_corpus_prepared_feed(p_request uuid,p_tenant text,p_corpus text,p_token uuid,p_fence bigint,
 p_shard integer,p_limit integer,p_cursor jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare snapshot public.corpus_build_requests%rowtype;attempt public.corpus_shard_attempts%rowtype;
 member jsonb;asset record;c record;root jsonb;m record;e record;m_json jsonb;e_json jsonb;source jsonb;descriptor jsonb;vector bytea;
 after_document text:='';after_chunk integer:=-1;expected_chunk integer;count_chunks integer;j integer;descriptor_digest text;logical_id text;
 page_rows jsonb:='[]'::jsonb;row_json jsonb;result jsonb;candidate jsonb;next_cursor jsonb;candidate_cursor jsonb;
 last_document text;last_chunk integer;more boolean:=false;plan jsonb;cursor_member jsonb;
begin
 perform public.rag_assert_corpus_build_scope(p_request,p_tenant,p_corpus);
 if p_token is null or p_fence is null or p_fence<1 or p_shard is null or p_shard not between 0 and 7
  or p_limit is null or p_limit not between 1 and 64 then raise exception 'invalid corpus feed input' using errcode='22023';end if;
 perform public.rag_lock_knowledge_config(p_tenant,p_corpus,false);
 select * into snapshot from public.corpus_build_requests
  where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) for update;
 if not found then raise exception 'corpus feed request unavailable' using errcode='P0002';end if;
 if not snapshot.members_sealed or snapshot.state<>'building' or snapshot.fence<>p_fence or snapshot.lease_token is distinct from p_token
  or snapshot.lease_expires_at<=clock_timestamp() then raise exception 'corpus feed lease changed' using errcode='P0001';end if;
 select * into attempt from public.corpus_shard_attempts
  where(tenant_id,corpus_id,request_id,build_fence)=(p_tenant,p_corpus,p_request,p_fence) and plan_sealed;
 if not found then raise exception 'sealed corpus shard plan unavailable' using errcode='P0001';end if;
 plan:=public.rag_corpus_shard_intent_receipt(attempt);
 if octet_length(convert_to(plan::text,'UTF8'))>65536 then raise exception 'corpus feed plan capacity exceeded' using errcode='54000';end if;
 -- Cursor scope/attempt/limit is checked before any prepared payload is read.
 if p_cursor is not null then
  if jsonb_typeof(p_cursor) is distinct from 'object' or octet_length(convert_to(p_cursor::text,'UTF8'))>4096
   or p_cursor-'profile'-'requestId'-'tenantId'-'corpusId'-'buildFence'-'attemptId'-'planDigest'-'shardId'-'limit'-'afterDocumentId'-'afterChunkIndex'<>'{}'::jsonb
   or not p_cursor ?& array['profile','requestId','tenantId','corpusId','buildFence','attemptId','planDigest','shardId','limit','afterDocumentId','afterChunkIndex']
   or(p_cursor-'afterDocumentId'-'afterChunkIndex') is distinct from jsonb_build_object(
    'profile','corpus-prepared-feed-cursor/v1','requestId',p_request::text,'tenantId',p_tenant,'corpusId',p_corpus,
    'buildFence',p_fence::text,'attemptId',attempt.attempt_id::text,'planDigest',attempt.plan_digest,'shardId',p_shard,'limit',p_limit)
   or jsonb_typeof(p_cursor->'afterDocumentId') is distinct from 'string'
   or jsonb_typeof(p_cursor->'afterChunkIndex') is distinct from 'number'
   or coalesce(p_cursor->>'afterChunkIndex','') !~ '^(0|[1-9][0-9]{0,2})$'
   or length(p_cursor->>'afterDocumentId') not between 1 and 256 or p_cursor->>'afterDocumentId'<>btrim(p_cursor->>'afterDocumentId')
   or p_cursor->>'afterDocumentId' ~ '[[:cntrl:]]' then raise exception 'invalid corpus feed cursor binding' using errcode='22023';end if;
  after_document:=p_cursor->>'afterDocumentId';after_chunk:=(p_cursor->>'afterChunkIndex')::integer;
  select member_json into cursor_member from public.corpus_build_members
   where(tenant_id,corpus_id,request_id,document_id)=(p_tenant,p_corpus,p_request,after_document);
  if not found or(cursor_member->>'shardId')::integer<>p_shard or after_chunk>=(cursor_member->>'chunkCount')::integer then
   raise exception 'invalid corpus feed cursor position' using errcode='22023';end if;
 end if;
 perform public.rag_assert_corpus_feed_headers(snapshot);
 result:=jsonb_build_object('profile','corpus-prepared-feed/v1','plan',plan,'embedding',snapshot.embedding_json,
  'shardId',p_shard,'rows',page_rows,'nextCursor',null);
 -- Iterate the bounded frozen headers, then seek the prepared table's complete
 -- primary key. Never join/sort the entire corpus's content for a small page.
 <<members>>
 for member in select member_json from public.corpus_build_members
  where(tenant_id,corpus_id,request_id)=(p_tenant,p_corpus,p_request) and(member_json->>'shardId')::integer=p_shard
   and document_id collate "C">=after_document collate "C" order by document_id collate "C" loop
  count_chunks:=(member->>'chunkCount')::integer;
  expected_chunk:=case when member->>'documentId'=after_document then after_chunk+1 else 0 end;
  if expected_chunk=count_chunks then continue;end if;
  select manifest_json,manifest_digest,created_at into asset from public.document_publication_assets
   where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint);
  if not found or octet_length(convert_to(asset.manifest_json,'UTF8'))>262144 or asset.manifest_digest is distinct from member->>'manifestDigest'
   or asset.manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(asset.manifest_json,'UTF8')),'hex') then
   raise exception 'corpus feed manifest changed' using errcode='P0038';end if;
  root:=asset.manifest_json::jsonb;
  if root->>'profile' is distinct from 'rag-publication-asset/v1'
   or(root->>'tenantId',root->>'corpusId',root->>'documentId',root->>'contentVersion') is distinct from(p_tenant,p_corpus,member->>'documentId',member->>'contentVersion')
   or jsonb_typeof(root->'chunks') is distinct from 'array' or jsonb_array_length(root->'chunks')<>count_chunks then
   raise exception 'corpus feed manifest identity changed' using errcode='P0038';end if;
  source:=jsonb_build_object('originalName',root#>'{source,originalName}','sourceKind',root#>'{source,sourceKind}',
   'documentMetadata',coalesce(root#>'{source,documentMetadata}','{}'::jsonb));
  if jsonb_typeof(source->'originalName') is distinct from 'string' or octet_length(convert_to(source->>'originalName','UTF8')) not between 1 and 512
   or jsonb_typeof(source->'sourceKind') is distinct from 'string' or octet_length(convert_to(source->>'sourceKind','UTF8')) not between 1 and 64
   or jsonb_typeof(source->'documentMetadata') is distinct from 'object' or octet_length(convert_to((source->'documentMetadata')::text,'UTF8'))>8192 then
   raise exception 'corpus feed source projection changed' using errcode='P0038';end if;
  select provider_manifest_json,provider_manifest_digest,manifest_digest into m from public.document_publication_provider_seals
   where(tenant_id,corpus_id,document_id,generation,provider)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint,'milvus');
  if not found or m.manifest_digest<>asset.manifest_digest or octet_length(convert_to(m.provider_manifest_json,'UTF8'))>4194304
   or m.provider_manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(m.provider_manifest_json,'UTF8')),'hex') then
   raise exception 'corpus feed Milvus manifest changed' using errcode='P0038';end if;
  select provider_manifest_json,provider_manifest_digest,manifest_digest into e from public.document_publication_provider_seals
   where(tenant_id,corpus_id,document_id,generation,provider)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint,'elasticsearch');
  if not found or e.manifest_digest<>asset.manifest_digest or octet_length(convert_to(e.provider_manifest_json,'UTF8'))>4194304
   or e.provider_manifest_digest is distinct from 'sha256:'||encode(sha256(convert_to(e.provider_manifest_json,'UTF8')),'hex') then
   raise exception 'corpus feed Elasticsearch manifest changed' using errcode='P0038';end if;
  m_json:=m.provider_manifest_json::jsonb;e_json:=e.provider_manifest_json::jsonb;
  if jsonb_typeof(m_json) is distinct from 'array' or jsonb_typeof(e_json) is distinct from 'array'
   or jsonb_array_length(m_json)<>count_chunks or jsonb_array_length(e_json)<>count_chunks then
   raise exception 'corpus feed provider manifest count changed' using errcode='P0038';end if;
  for c in select chunk_index,payload from public.document_publication_asset_chunks
   where(tenant_id,corpus_id,document_id,generation)=(p_tenant,p_corpus,member->>'documentId',(member->>'documentGeneration')::bigint)
    and chunk_index>=expected_chunk
   order by chunk_index limit p_limit-jsonb_array_length(page_rows)+1 for share nowait loop
   if c.chunk_index<>expected_chunk or expected_chunk>=count_chunks then raise exception 'corpus feed prepared chunk gap' using errcode='P0038';end if;
   if jsonb_array_length(page_rows)=p_limit then more:=true;exit members;end if;
   if octet_length(convert_to(c.payload::text,'UTF8'))>262144 then raise exception 'corpus feed prepared item capacity exceeded' using errcode='54000';end if;
   descriptor_digest:=root->'chunks'->c.chunk_index->>'descriptorDigest';
   logical_id:=m_json->c.chunk_index->>'chunkId';
   if c.payload-'chunkIndex'-'content'-'embeddingBase64'-'metadataJson'-'descriptorJson'<>'{}'::jsonb
    or not c.payload ?& array['chunkIndex','content','embeddingBase64','metadataJson','descriptorJson']
    or c.payload->'chunkIndex' is distinct from to_jsonb(c.chunk_index)
    or root->'chunks'->c.chunk_index->>'chunkIndex' is distinct from c.chunk_index::text
    or descriptor_digest is distinct from 'sha256:'||encode(sha256(convert_to(c.payload->>'descriptorJson','UTF8')),'hex')
    or(m_json->c.chunk_index->>'descriptorDigest',e_json->c.chunk_index->>'descriptorDigest') is distinct from(descriptor_digest,descriptor_digest)
    or coalesce(logical_id,'') !~ '^pub:[0-9a-f]{64}$' or e_json->c.chunk_index->>'chunkId' is distinct from logical_id
    or m_json->c.chunk_index->>'chunkIndex' is distinct from c.chunk_index::text
    or e_json->c.chunk_index->>'chunkIndex' is distinct from c.chunk_index::text then
    raise exception 'corpus feed chunk identity changed' using errcode='P0038';end if;
   begin
    descriptor:=(c.payload->>'descriptorJson')::jsonb;vector:=decode(c.payload->>'embeddingBase64','base64');
   exception when invalid_text_representation or invalid_parameter_value then
    raise exception 'corpus feed prepared chunk encoding changed' using errcode='P0038';
   end;
   if descriptor->>'chunkIndex' is distinct from c.chunk_index::text or coalesce(descriptor->>'trustLevel','') not in('trusted','reviewed','external','quarantined')
    or jsonb_typeof(c.payload->'content') is distinct from 'string' or octet_length(convert_to(c.payload->>'content','UTF8')) not between 1 and 65000
    or jsonb_typeof((c.payload->>'metadataJson')::jsonb) is distinct from 'object'
    or descriptor->>'contentDigest' is distinct from 'sha256:'||encode(sha256(convert_to(c.payload->>'content','UTF8')),'hex')
    or descriptor->>'metadataDigest' is distinct from 'sha256:'||encode(sha256(convert_to(c.payload->>'metadataJson','UTF8')),'hex')
    or descriptor->>'embeddingDigest' is distinct from 'sha256:'||encode(sha256(vector),'hex') or octet_length(vector) is distinct from 3072 then
    raise exception 'corpus feed prepared payload changed' using errcode='P0038';end if;
   for j in 0..767 loop if(get_byte(vector,j*4+3)&127)=127 and(get_byte(vector,j*4+2)&128)=128 then raise exception 'non-finite corpus feed vector' using errcode='P0038';end if;end loop;
   row_json:=jsonb_build_object('member',member,'source',source,
    'sourceCreatedAt',to_char(asset.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'payload',c.payload,'sourceDescriptorDigest',descriptor_digest,'logicalChunkId',logical_id);
   candidate_cursor:=jsonb_build_object('profile','corpus-prepared-feed-cursor/v1','requestId',p_request::text,'tenantId',p_tenant,'corpusId',p_corpus,
    'buildFence',p_fence::text,'attemptId',attempt.attempt_id::text,'planDigest',attempt.plan_digest,'shardId',p_shard,'limit',p_limit,
    'afterDocumentId',member->>'documentId','afterChunkIndex',c.chunk_index);
   candidate:=jsonb_set(jsonb_set(result,'{rows}',page_rows||jsonb_build_array(row_json)),'{nextCursor}',candidate_cursor);
   if octet_length(convert_to(candidate::text,'UTF8'))>1048576 then
    if jsonb_array_length(page_rows)=0 then raise exception 'corpus feed row exceeds page capacity' using errcode='54000';end if;
    more:=true;exit members;
   end if;
   page_rows:=page_rows||jsonb_build_array(row_json);result:=candidate;
   last_document:=member->>'documentId';last_chunk:=c.chunk_index;expected_chunk:=expected_chunk+1;
  end loop;
  if expected_chunk<>count_chunks then raise exception 'corpus feed prepared chunk count changed' using errcode='P0038';end if;
 end loop;
 if more then
  next_cursor:=jsonb_build_object('profile','corpus-prepared-feed-cursor/v1','requestId',p_request::text,'tenantId',p_tenant,'corpusId',p_corpus,
   'buildFence',p_fence::text,'attemptId',attempt.attempt_id::text,'planDigest',attempt.plan_digest,'shardId',p_shard,'limit',p_limit,
   'afterDocumentId',last_document,'afterChunkIndex',last_chunk);
 else next_cursor:='null'::jsonb;end if;
 result:=jsonb_set(result,'{nextCursor}',next_cursor);
 if octet_length(convert_to(result::text,'UTF8'))>1048576 then raise exception 'corpus feed page capacity exceeded' using errcode='54000';end if;
 if snapshot.lease_expires_at<=clock_timestamp() then raise exception 'corpus feed lease expired during page verification' using errcode='P0001';end if;
 return result;
exception when invalid_text_representation then
 raise exception 'corpus feed prepared encoding changed' using errcode='P0038';
end $$;
revoke all on function public.rag_read_corpus_prepared_feed(uuid,text,text,uuid,bigint,integer,integer,jsonb) from public;
