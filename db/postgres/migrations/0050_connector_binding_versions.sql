-- Keep 0049 receipts unchanged. These are intake versions, not publication heads.
create table public.connector_document_binding_versions (
  like public.connector_document_bindings including defaults including constraints,
  revision bigint not null check(revision > 0),
  predecessor_request_id uuid,
  predecessor_binding_digest text,
  predecessor_revision bigint generated always as (case when revision > 1 then revision - 1 end) stored,
  primary key(tenant_id,corpus_id,request_id),
  unique(tenant_id,corpus_id,logical_document_id,revision),
  unique(tenant_id,corpus_id,logical_document_id,request_id,binding_digest,revision),
  foreign key(tenant_id,corpus_id,request_id)
    references public.ingestion_jobs(tenant_id,corpus_id,request_id),
  foreign key(tenant_id,corpus_id,logical_document_id,predecessor_request_id,predecessor_binding_digest,predecessor_revision)
    references public.connector_document_binding_versions(tenant_id,corpus_id,logical_document_id,request_id,binding_digest,revision),
  check((revision=1 and predecessor_request_id is null and predecessor_binding_digest is null)
    or (revision>1 and predecessor_request_id is not null and predecessor_request_id<>request_id
      and predecessor_binding_digest is not null and predecessor_binding_digest ~ '^sha256:[a-f0-9]{64}$'))
);

create table public.connector_document_binding_heads (
  tenant_id text not null,
  corpus_id text not null,
  logical_document_id text not null,
  request_id uuid not null,
  binding_digest text not null,
  revision bigint not null,
  primary key(tenant_id,corpus_id,logical_document_id),
  foreign key(tenant_id,corpus_id,logical_document_id,request_id,binding_digest,revision)
    references public.connector_document_binding_versions(tenant_id,corpus_id,logical_document_id,request_id,binding_digest,revision)
);

insert into public.connector_document_binding_versions
  (tenant_id,corpus_id,logical_document_id,request_id,binding_digest,binding_json,created_at,revision)
select tenant_id,corpus_id,logical_document_id,request_id,binding_digest,binding_json,created_at,1
from public.connector_document_bindings;

insert into public.connector_document_binding_heads
  (tenant_id,corpus_id,logical_document_id,request_id,binding_digest,revision)
select tenant_id,corpus_id,logical_document_id,request_id,binding_digest,revision
from public.connector_document_binding_versions;

-- Provision SELECT/INSERT and narrowly scoped head UPDATE separately. No history
-- UPDATE/DELETE grants; retaining history also prevents deleting its upload job.
revoke all on public.connector_document_binding_versions from public;
revoke all on public.connector_document_binding_heads from public;
