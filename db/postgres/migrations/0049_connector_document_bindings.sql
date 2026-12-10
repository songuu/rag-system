-- Association receipts only: no publication pointer or source ACL authority.
-- Provision SELECT/INSERT separately to the trusted binding service role.
create table public.connector_document_bindings (
  tenant_id text not null,
  corpus_id text not null,
  logical_document_id text not null check(logical_document_id ~ '^connector:[a-f0-9]{64}$'),
  request_id uuid not null,
  binding_digest text not null check(binding_digest ~ '^sha256:[a-f0-9]{64}$'),
  binding_json text not null check(octet_length(binding_json) between 1 and 16384),
  created_at timestamptz not null default clock_timestamp(),
  primary key(tenant_id,corpus_id,logical_document_id),
  unique(tenant_id,corpus_id,request_id),
  foreign key(tenant_id,corpus_id,request_id)
    references public.ingestion_jobs(tenant_id,corpus_id,request_id) on delete cascade,
  check(binding_digest='sha256:'||encode(sha256(convert_to(binding_json,'UTF8')),'hex')),
  check(jsonb_typeof(binding_json::jsonb)='object'),
  check((jsonb_typeof(binding_json::jsonb->'scope')='object') is true),
  check((binding_json::jsonb->>'schemaVersion'='connector-document-binding/v1') is true),
  check((binding_json::jsonb->>'logicalDocumentId'=logical_document_id) is true),
  check((binding_json::jsonb->>'requestId'=request_id::text) is true),
  check((binding_json::jsonb->>'documentId'='upload:'||request_id::text) is true),
  check((binding_json::jsonb->'scope'->>'tenantId'=tenant_id) is true),
  check((binding_json::jsonb->'scope'->>'corpusId'=corpus_id) is true)
);
revoke all on public.connector_document_bindings from public;
