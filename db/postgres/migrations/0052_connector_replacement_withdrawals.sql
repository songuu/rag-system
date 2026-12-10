-- Link intake history to immutable, scoped revoke evidence. Existing receipts
-- and public protocol contracts stay intact; no private table grants are added.
alter table public.document_publication_withdrawals
  add constraint connector_withdrawal_evidence_unique unique
    (request_id,tenant_id,corpus_id,document_id,expected_revision,withdrawal_revision,action,actor_id);

alter table public.connector_document_binding_versions
  add column withdrawal_request_id uuid,
  add column withdrawal_expected_revision bigint,
  add column withdrawal_revision bigint,
  add column withdrawal_document_id text generated always as ('upload:'||predecessor_request_id::text) stored,
  add column withdrawal_action text generated always as (case when withdrawal_request_id is not null then 'revoke'::text end) stored,
  add column withdrawal_actor_id text generated always as (case when withdrawal_request_id is not null then binding_json::jsonb->>'actorId' end) stored,
  add constraint connector_withdrawal_evidence_complete check (
    (withdrawal_request_id is null and withdrawal_expected_revision is null and withdrawal_revision is null)
    or (withdrawal_request_id is not null and withdrawal_expected_revision is not null and withdrawal_revision is not null
      and withdrawal_document_id is not null and withdrawal_actor_id is not null
      and revision>1 and withdrawal_request_id<>request_id and withdrawal_request_id<>predecessor_request_id
      and withdrawal_expected_revision>0 and withdrawal_expected_revision<9223372036854775807
      and withdrawal_revision=withdrawal_expected_revision+1)),
  add constraint connector_withdrawal_evidence_fk foreign key
    (withdrawal_request_id,tenant_id,corpus_id,withdrawal_document_id,withdrawal_expected_revision,withdrawal_revision,withdrawal_action,withdrawal_actor_id)
    references public.document_publication_withdrawals
    (request_id,tenant_id,corpus_id,document_id,expected_revision,withdrawal_revision,action,actor_id);
