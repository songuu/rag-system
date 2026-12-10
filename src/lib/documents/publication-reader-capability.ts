import { queryPostgres, type PostgresQueryClient } from '../postgres/client';
import {CORPUS_ROOT_PUBLISHER_FUNCTIONS,CORPUS_SHARED_READER_FUNCTIONS,CORPUS_ROOT_PRIVATE_HELPERS,CORPUS_ROOT_PRIVATE_TABLES} from './corpus-root-protocol-sql.mjs';
import {CORPUS_CANDIDATE_READER_FUNCTIONS,CORPUS_CANDIDATE_PRIVATE_HELPERS,CORPUS_CANDIDATE_PRIVATE_TABLES} from './corpus-candidate-protocol-sql.mjs';
import {CORPUS_CANDIDATE_FILTER_FUNCTIONS} from './corpus-prefilter-protocol-sql.mjs';
import {CORPUS_QUERY_RESOURCE_FUNCTIONS} from './corpus-query-protocol-sql.mjs';
import {CORPUS_BACKUP_FUNCTIONS,CORPUS_BACKUP_PRIVATE_HELPERS,CORPUS_BACKUP_PRIVATE_TABLES} from './corpus-backup-protocol-sql.mjs';

/** Reader admission requires only the authoritative view/source functions.
 * Publishing and ingestion privileges are deliberately not reader prerequisites. */
export async function assertPublicationReaderPostgresCapability(client: PostgresQueryClient): Promise<void> {
  return assertApplicationProfile(client, ['public.rag_read_publication_view(text,text,text[])',
    'public.rag_read_publication_source(text,text,text,bigint,bigint,uuid,text,text[],text)',
    'public.rag_acquire_publication_reader_pin(uuid,text,text,jsonb,text[])',
    'public.rag_finish_publication_reader_pin(uuid,text,text,boolean)']);
}

/** Catalog reads are independent of full retrieval manifests and provider clients. */
export async function assertPublicationCatalogPostgresCapability(client: PostgresQueryClient): Promise<void> {
  return assertApplicationProfile(client,['public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean)']);
}

/** Queue submission never requires direct publication-control or sealing rights. */
export async function assertPublicationQueuePostgresCapability(client: PostgresQueryClient): Promise<void> {
  return assertApplicationProfile(client, ['public.rag_enqueue_publication_request(uuid,text,text,text,text,bytea,bytea,jsonb)',
    'public.rag_read_publication_request_state(uuid,text,text,text)', 'public.rag_read_publication_request_result(uuid,text,text,text)']);
}

export async function assertPublicationGraphPostgresCapability(client: PostgresQueryClient): Promise<void> {
  return assertApplicationProfile(client, ['public.rag_read_document_graph_view(text,text,text[])',
    'public.rag_read_document_graph_snapshot(text,text,text,text[])']);
}

export async function assertPublicationLifecyclePostgresCapability(client: PostgresQueryClient): Promise<void> {
  return assertApplicationProfile(client, ["public.rag_request_publication_withdrawal(uuid,text,text,text,bigint,text,text,text[])", "public.rag_read_publication_withdrawal(uuid,text,text,text,text[])", "public.rag_read_publication_lifecycle_state(text,text,text,text[])", "public.rag_read_publication_reenable_preparation(text,text,text,bigint,text[])", "public.rag_request_publication_reenable(uuid,text,text,text,bigint,text,text,text,uuid,bigint,text,jsonb,text[])", "public.rag_read_publication_reenable_request(uuid,text,text,text,text[])", "public.rag_acquire_publication_reader_pin(uuid,text,text,jsonb,text[])", "public.rag_finish_publication_reader_pin(uuid,text,text,boolean)", "public.rag_inspect_publication_cleanup_references(uuid,text,text,text,text[])", "public.rag_bind_publication_lifecycle_http_request(uuid,text,text,text,text[])", "public.rag_read_publication_lifecycle_http_request_id(text,text,text,uuid,text[])"]);
}

/** Retry admission may observe only a conservative boolean, never private publication rows. */
export async function assertIngestionRetryPostgresCapability(client:PostgresQueryClient):Promise<void>{
  await assertApplicationProfile(client,['public.rag_ingestion_retry_blocked(text,text,uuid)']);
  // Pin the narrow SECURITY DEFINER bodies as well as ACLs. A permissive
  // replacement must not make a retained failed source eligible for cloning.
  const result=await queryPostgres<{ready:boolean}>(client,`
    with helpers(signature,body_hash,application_execute,return_type) as (values
      ('public.rag_ingestion_retry_blocked(text,text,uuid)',$1::text,true,'boolean'::regtype),
      ('public.rag_guard_ingestion_manual_retry()',$2::text,false,'trigger'::regtype)
    ), connector_tables(name) as (values ('public.connector_document_bindings'),
      ('public.connector_document_binding_versions'),('public.connector_document_binding_heads'))
    select not exists(select 1 from helpers h left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(h.signature)
      where p.oid is null or not p.prosecdef or p.prorettype<>h.return_type or p.provolatile<>'v'
        or p.proconfig is distinct from array['search_path=pg_catalog']::text[]
        or pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex')<>h.body_hash
        or pg_catalog.pg_has_role(current_user,p.proowner,'MEMBER')
        or pg_catalog.has_function_privilege(current_user,p.oid,'EXECUTE')<>h.application_execute
        or exists(select 1 from pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) e
          where e.grantee=0 and e.privilege_type='EXECUTE'))
      and exists(select 1 from pg_catalog.pg_class c where c.oid=pg_catalog.to_regclass('public.ingestion_manual_retries')
        and not pg_catalog.pg_has_role(current_user,c.relowner,'MEMBER')
        and pg_catalog.has_table_privilege(current_user,c.oid,'SELECT')
        and pg_catalog.has_table_privilege(current_user,c.oid,'INSERT')
        and not pg_catalog.has_table_privilege(current_user,c.oid,'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        and not pg_catalog.has_any_column_privilege(current_user,c.oid,'UPDATE,REFERENCES'))
      and exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid=pg_catalog.to_regclass('public.ingestion_manual_retries')
        and t.tgname='ingestion_manual_retry_identity' and not t.tgisinternal and t.tgenabled='O' and t.tgtype=31
        and t.tgqual is null and t.tgnargs=0
        and t.tgfoid=pg_catalog.to_regprocedure('public.rag_guard_ingestion_manual_retry()'))
      and not exists(select 1 from connector_tables t left join pg_catalog.pg_class c on c.oid=pg_catalog.to_regclass(t.name)
        where c.oid is null or pg_catalog.pg_has_role(current_user,c.relowner,'MEMBER')
          or pg_catalog.has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          or pg_catalog.has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')) as ready`,
    ['d28a824d93126afb120bbf22959202566aca8b5464380c7676c5b6f312a79ed4',
      '4e10d200e447044b228e2870d960e96aef16a4619009aa673e504155525416c5'],'check ingestion retry capability');
  if(result.rows.length!==1||result.rows[0].ready!==true)throw new Error('Ingestion retry database capability is unavailable.');
}

async function assertApplicationProfile(client: PostgresQueryClient, required: string[]): Promise<void> {
  const result = await queryPostgres<{ ready: boolean }>(client, `
    with protected_tables(name) as (values
      ('public.document_publication_collection_reservations'), ('public.document_publication_heads'),
      ('public.document_publication_attempts'), ('public.document_publication_observations'),
      ('public.document_publication_assets'), ('public.document_publication_asset_chunks'),
      ('public.elasticsearch_publication_operations'), ('public.document_publication_provider_seals'),
      ('public.document_publication_prior_assets'), ('public.document_publication_receipts'),
      ('public.publication_requests'), ('public.publication_operation_intents'), ('public.publication_grant_events'),
      ('public.document_graph_dispatches'), ('public.document_graph_publication_seals'),
      ('public.corpus_build_requests'), ('public.corpus_build_members'),
      ('public.corpus_shard_attempts'), ('public.corpus_shard_intents'),
      ('public.corpus_provider_operations'), ('public.corpus_provider_steps'), ('public.corpus_provider_observations'),
      ('public.corpus_trusted_seal_attempts'), ('public.corpus_provider_trusted_seals'), ('public.corpus_trusted_seal_events'),
      ${CORPUS_ROOT_PRIVATE_TABLES.map(n=>"('public."+n+"')").join(',')},
      ${CORPUS_CANDIDATE_PRIVATE_TABLES.map(n=>"('public."+n+"')").join(',')},
      ${CORPUS_BACKUP_PRIVATE_TABLES.map(n=>"('public."+n+"')").join(',')},
      ('public.document_publication_withdrawals'), ('public.publication_cleanup_requests'), ('public.publication_request_admissions'), ('public.publication_reenable_requests'), ('public.publication_resource_backends'), ('public.publication_resources'), ('public.publication_resource_roots'), ('public.publication_resource_root_members'), ('public.publication_resource_pins'), ('public.publication_resource_pin_members'), ('public.publication_resource_gc_proofs'), ('public.publication_resource_pin_reconciliations'), ('public.publication_lifecycle_http_requests')
    ), required(signature) as (select unnest($1::text[])), forbidden(signature) as (values
      ('public.rag_record_publication_seal(text,text,text,bigint,bigint,uuid,text,text,text,text,text,text,text,text)'),
      ('public.rag_publish_document_generation(text,text,text,bigint,bigint,uuid,text,text)'),
      ('public.rag_record_document_graph_seal(text,text,text,bigint,bigint,uuid,text,text,text,text)'),
      ('public.rag_record_document_graph_seal(text,text,text,bigint,bigint,uuid,text,text,text,text,text)'),
      ('public.rag_claim_publication_request(uuid)'),
      ('public.rag_publication_control(text,text,text,text,jsonb)'),
      ('public.rag_stage_publication_asset(text,text,text,bigint,bigint,uuid,text,text,text,bytea,bytea,jsonb)'),
      ('public.rag_elasticsearch_publication_operation(text,text,text,text,jsonb)'),
      ('public.rag_keep_publication_catalog_identity()'),
      ('public.rag_corpus_build_frame(text[])'),
      ('public.rag_corpus_build_hash(text[])'),
      ('public.rag_corpus_build_shard(text)'),
      ('public.rag_assert_corpus_build_scope(uuid,text,text)'),
      ('public.rag_corpus_build_configuration(text,text)'),
      ('public.rag_corpus_build_snapshot(text,text,jsonb)'),
      ('public.rag_corpus_build_receipt(public.corpus_build_requests)'),
      ('public.rag_keep_corpus_build_header()'),
      ('public.rag_keep_corpus_build_member()'),
      ('public.rag_request_corpus_build(uuid,text,text,jsonb)'),
      ('public.rag_read_corpus_build(uuid,text,text)'),
      ('public.rag_read_corpus_build_members(uuid,text,text,text,integer)'),
      ('public.rag_assert_corpus_build_current(public.corpus_build_requests)'),
      ('public.rag_claim_corpus_build(uuid,text,text,bigint,integer)'),
      ('public.rag_renew_corpus_build(uuid,text,text,uuid,bigint,integer)'),
      ('public.rag_abandon_corpus_build(uuid,text,text,uuid,bigint)'),
      ('public.rag_prepare_corpus_shard_intents(uuid,text,text,uuid,bigint)'),
      ('public.rag_read_corpus_shard_intents(uuid,text,text,bigint)'),
      ('public.rag_corpus_shard_input_digest(uuid,text,text,integer)'),
      ('public.rag_corpus_shard_intent_receipt(public.corpus_shard_attempts)'),
      ('public.rag_keep_corpus_shard_attempt()'),
      ('public.rag_keep_corpus_shard_intent()'),
      ('public.rag_read_corpus_prepared_feed(uuid,text,text,uuid,bigint,integer,integer,jsonb)'),
      ('public.rag_assert_corpus_feed_headers(public.corpus_build_requests)'),
      ('public.rag_corpus_provider_dispatch(uuid,text,text,uuid,bigint,integer,text,uuid,text,jsonb)'),
      ('public.rag_read_corpus_provider_dispatch(uuid,text,text,bigint,integer,text,integer,integer)'),
      ('public.rag_corpus_dispatch_operation_receipt(public.corpus_provider_operations)'),
      ('public.rag_corpus_dispatch_step_receipt(public.corpus_provider_steps)'),
      ('public.rag_corpus_dispatch_source_batch(uuid,integer,integer,jsonb,jsonb)'),
      ('public.rag_corpus_dispatch_owner_held(uuid)'),
      ('public.rag_keep_corpus_provider_operation()'),
      ('public.rag_keep_corpus_provider_step()'),
      ('public.rag_keep_corpus_provider_observation()'),
      ('public.rag_corpus_dispatch_pin(public.corpus_provider_operations,text)'),
      ('public.rag_publication_writer_fingerprint_before_corpus_dispatch(uuid)'),
      ('public.rag_corpus_trusted_seal(uuid,text,text,uuid,bigint,integer,uuid,text,jsonb)'),
      ('public.rag_read_corpus_trusted_seal(uuid,text,text,bigint,integer)'),
      ('public.rag_corpus_trusted_actor(uuid,text)'),
      ('public.rag_corpus_trusted_seal_receipt(public.corpus_trusted_seal_attempts)'),
      ('public.rag_corpus_trusted_provider_receipt(public.corpus_provider_trusted_seals)'),
      ('public.rag_assert_corpus_trusted_seal_owner(public.corpus_trusted_seal_attempts,uuid)'),
      ('public.rag_assert_corpus_trusted_seal_current(public.corpus_trusted_seal_attempts,uuid,boolean)'),
      ('public.rag_keep_corpus_trusted_seal_attempt()'),
      ('public.rag_keep_corpus_trusted_provider_seal()'),
      ('public.rag_keep_corpus_trusted_seal_event()'),
      ${[...CORPUS_ROOT_PUBLISHER_FUNCTIONS,...CORPUS_SHARED_READER_FUNCTIONS,...CORPUS_ROOT_PRIVATE_HELPERS].map(s=>"('public."+s+"')").join(',')},
      ${[...CORPUS_CANDIDATE_READER_FUNCTIONS,...CORPUS_CANDIDATE_PRIVATE_HELPERS,...CORPUS_CANDIDATE_FILTER_FUNCTIONS,...CORPUS_QUERY_RESOURCE_FUNCTIONS].map(s=>"('public."+s+"')").join(',')},
      ${[...CORPUS_BACKUP_FUNCTIONS,...CORPUS_BACKUP_PRIVATE_HELPERS].map(s=>"('public."+s+"')").join(',')},
      ('public.rag_publication_control_before_lifecycle_epoch(text,text,text,text,jsonb)'),
      ('public.rag_publish_document_generation_before_lifecycle_epoch(text,text,text,bigint,bigint,uuid,text,text)'),
      ('public.rag_enqueue_publication_request_before_lifecycle_epoch(uuid,text,text,text,text,bytea,bytea,jsonb)'),
      ('public.rag_request_publication_withdrawal_before_runtime(uuid,text,text,text,bigint,text,text,text[])'),
      ('public.rag_keep_publication_withdrawal_immutable()'),
      ('public.rag_publication_withdrawal_receipt(public.document_publication_withdrawals)'),
      ('public.rag_assert_publication_lifecycle_scope(text,text,text,text[])'),
      ('public.rag_assert_publication_submitter(jsonb,text,text)'),
      ('public.rag_assert_publication_knowledge(jsonb,text,text)'),
      ('public.rag_publication_control(text,text,text,text,jsonb)'),
      ('public.rag_publish_document_generation(text,text,text,bigint,bigint,uuid,text,text)'),
      ('public.rag_reenable_receipt(public.publication_reenable_requests)'),
      ('public.rag_read_publication_reenable_source(text,text,text,bigint,text[])'),
      ('public.rag_claim_publication_request(uuid)'),
      ('public.rag_begin_publication_claim(uuid,text,text[])'),
      ('public.rag_publish_publication_claim(uuid,bigint,bigint,uuid,text,text)'),
      ('public.rag_guard_publication_backend_identity()'),
      ('public.rag_guard_publication_resource_identity()'),
      ('public.rag_keep_publication_reference_evidence()'),
      ('public.rag_guard_publication_root_identity()'),
      ('public.rag_guard_publication_root_member()'),
      ('public.rag_reference_resource(text,text,text)'),
      ('public.rag_register_publication_resource_root(uuid,text,text,text,text,bigint,text,jsonb,boolean)'),
      ('public.rag_track_publication_resource_root()'),
      ('public.rag_guard_publication_resource_pin()'),
      ('public.rag_guard_publication_pin_member()'),
      ('public.rag_publication_resource_pin_receipt(public.publication_resource_pins)'),
      ('public.rag_insert_publication_resource_pin(uuid,text,text,text,uuid[],jsonb)'),
      ('public.rag_acquire_publication_coordinator_pin(uuid,text,jsonb)'),
      ('public.rag_acquire_publication_backup_pin(uuid,jsonb)'),
      ('public.rag_finish_publication_resource_pin(uuid,text,text,text,boolean)'),
      ('public.rag_finish_publication_backup_pin(uuid,boolean)'),
      ('public.rag_publication_writer_fingerprint(uuid)'),
      ('public.rag_guard_publication_writer_fence()'),
      ('public.rag_attest_publication_reference_backend(text,uuid,text,text)'),
      ('public.rag_attest_publication_writer_drained(text,uuid,text,text)'),
      ('public.rag_retire_publication_resource_root(uuid,text)'),
      ('public.rag_set_publication_root_retention(uuid,timestamptz,text)'),
      ('public.rag_release_publication_resource_root(uuid,text)'),
      ('public.rag_reconcile_publication_resource_pin(uuid,text)'),
      ('public.rag_reserve_publication_resource_gc(uuid,text,text,text,text[],uuid)'),
      ('public.rag_publication_lifecycle_http_request_id(uuid,text,text,text)')
    )
    select current_user = session_user
      and exists (select 1 from pg_catalog.pg_roles r where r.rolname=current_user
        and not r.rolsuper and not r.rolbypassrls and not r.rolcreaterole and not r.rolcreatedb and not r.rolreplication)
      and not exists (select 1 from pg_catalog.pg_auth_members m join pg_catalog.pg_roles r on r.oid=m.member where r.rolname=current_user)
      and not pg_catalog.has_schema_privilege(current_user,'public','CREATE')
      and not exists (select 1 from protected_tables t left join pg_catalog.pg_class c on c.oid=pg_catalog.to_regclass(t.name)
        where c.oid is null or pg_catalog.pg_has_role(current_user,c.relowner,'MEMBER')
          or pg_catalog.has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          or pg_catalog.has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
      and not exists (select 1 from required t left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(t.signature)
        where p.oid is null or pg_catalog.pg_has_role(current_user,p.proowner,'MEMBER')
          or not pg_catalog.has_function_privilege(current_user,p.oid,'EXECUTE'))
      and not exists (select 1 from forbidden t left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(t.signature)
        where p.oid is null or pg_catalog.pg_has_role(current_user,p.proowner,'MEMBER')
          or pg_catalog.has_function_privilege(current_user,p.oid,'EXECUTE')) as ready`, [required], 'check publication application capability');
  if (result.rows.length !== 1 || result.rows[0]?.ready !== true) throw new Error('Publication reader database capability is unavailable.');
}
