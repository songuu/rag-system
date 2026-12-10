-- The generic ingestion identity trigger compares every non-mutable column;
-- this column is therefore immutable without changing historical trigger code.
alter table public.ingestion_jobs add column document_metadata jsonb not null default '{}'::jsonb;
alter table public.ingestion_jobs add constraint ingestion_document_metadata_bounded check (
  jsonb_typeof(document_metadata)='object' and octet_length(document_metadata::text)<=8192
);
