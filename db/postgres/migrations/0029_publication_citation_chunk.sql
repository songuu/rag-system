-- Read one immutable chunk without exposing vectors, the full corpus, or
-- assuming that a PDF's binary identity bytes are its parsed text.
create function public.rag_read_publication_chunk(
  p_tenant text, p_corpus text, p_document text, p_generation bigint, p_revision bigint,
  p_asset uuid, p_asset_revision text, p_trust text[], p_manifest_digest text, p_chunk_index integer
) returns table (content text, metadata_json text, descriptor_json text)
language plpgsql stable security definer set search_path=pg_catalog as $$
declare
  view_doc jsonb;
  chunk_payload jsonb;
begin
  if p_chunk_index is null or p_chunk_index not between 0 and 4095 then
    raise exception 'invalid publication chunk request' using errcode='22023';
  end if;
  -- Reuse the complete seal/lifecycle/trust authority, including quarantine
  -- checks. An arbitrary table row or historical generation is insufficient.
  select d into view_doc from jsonb_array_elements(
    public.rag_read_publication_view(p_tenant,p_corpus,p_trust)->'documents') d
  where d->>'documentId'=p_document and d->>'generation'=p_generation::text
    and d->>'revision'=p_revision::text and d->>'assetId'=p_asset::text
    and d->>'assetRevision'=p_asset_revision and d->>'manifestDigest'=p_manifest_digest;
  if not found then raise exception 'publication chunk unavailable or changed' using errcode='P0001'; end if;
  select c.payload into chunk_payload from public.document_publication_asset_chunks c
  where c.tenant_id=p_tenant and c.corpus_id=p_corpus and c.document_id=p_document
    and c.generation=p_generation and c.chunk_index=p_chunk_index;
  if not found or octet_length(chunk_payload->>'content') not between 1 and 65000
    or octet_length(chunk_payload->>'metadataJson') > 262144
    or chunk_payload->>'descriptorJson' is distinct from view_doc->'descriptors'->>p_chunk_index then
    raise exception 'publication chunk payload unavailable' using errcode='P0001';
  end if;
  return query select chunk_payload->>'content',chunk_payload->>'metadataJson',chunk_payload->>'descriptorJson';
end;
$$;
revoke all on function public.rag_read_publication_chunk(text,text,text,bigint,bigint,uuid,text,text[],text,integer) from public;
