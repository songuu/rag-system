-- Public idempotency identifiers are scoped to the authorized logical document.
-- A global UUID uniqueness failure must not become a cross-tenant existence oracle.
create table public.publication_lifecycle_http_requests (
 tenant_id text not null, corpus_id text not null, document_id text not null,
 public_request_id uuid not null, internal_request_id uuid not null unique,
 created_at timestamptz not null default clock_timestamp(),
 primary key(tenant_id,corpus_id,document_id,public_request_id)
);
revoke all on public.publication_lifecycle_http_requests from public;
create trigger publication_lifecycle_http_request_immutable before update or delete on public.publication_lifecycle_http_requests
 for each row execute function public.rag_keep_publication_withdrawal_immutable();

create function public.rag_publication_lifecycle_http_request_id(p_public uuid,p_tenant text,p_corpus text,p_document text)
returns uuid language plpgsql immutable strict set search_path=pg_catalog as $$
declare bytes bytea; hex text;
begin
 bytes:=substring(sha256(convert_to(concat_ws(chr(31),'rag-lifecycle-http/v1',p_tenant,p_corpus,p_document,p_public::text),'UTF8')) from 1 for 16);
 bytes:=set_byte(set_byte(bytes,6,(get_byte(bytes,6)&15)|128),8,(get_byte(bytes,8)&63)|128);
 hex:=encode(bytes,'hex');
 return (substr(hex,1,8)||'-'||substr(hex,9,4)||'-'||substr(hex,13,4)||'-'||substr(hex,17,4)||'-'||substr(hex,21,12))::uuid;
end $$;
revoke all on function public.rag_publication_lifecycle_http_request_id(uuid,text,text,text) from public;

create function public.rag_bind_publication_lifecycle_http_request(p_public uuid,p_tenant text,p_corpus text,p_document text,p_trust text[])
returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare internal uuid;
begin
 if p_public is null then raise exception 'invalid lifecycle request identity' using errcode='22023'; end if;
 perform public.rag_assert_publication_lifecycle_scope(p_tenant,p_corpus,p_document,p_trust);
 if public.rag_read_publication_lifecycle_state(p_tenant,p_corpus,p_document,p_trust) is null then
  raise exception 'publication document unavailable' using errcode='P0002';
 end if;
 internal:=public.rag_publication_lifecycle_http_request_id(p_public,p_tenant,p_corpus,p_document);
 insert into public.publication_lifecycle_http_requests(tenant_id,corpus_id,document_id,public_request_id,internal_request_id)
 values(p_tenant,p_corpus,p_document,p_public,internal) on conflict(tenant_id,corpus_id,document_id,public_request_id) do nothing;
 return internal;
end $$;
revoke all on function public.rag_bind_publication_lifecycle_http_request(uuid,text,text,text,text[]) from public;

create function public.rag_read_publication_lifecycle_http_request_id(p_tenant text,p_corpus text,p_document text,p_internal uuid,p_trust text[])
returns uuid language plpgsql stable security definer set search_path=pg_catalog as $$
declare result uuid;
begin
 perform public.rag_assert_publication_lifecycle_scope(p_tenant,p_corpus,p_document,p_trust);
 if public.rag_read_publication_lifecycle_state(p_tenant,p_corpus,p_document,p_trust) is null then return null; end if;
 select r.public_request_id into result from public.publication_lifecycle_http_requests r
 where (r.tenant_id,r.corpus_id,r.document_id,r.internal_request_id)=(p_tenant,p_corpus,p_document,p_internal);
 return result;
end $$;
revoke all on function public.rag_read_publication_lifecycle_http_request_id(text,text,text,uuid,text[]) from public;
