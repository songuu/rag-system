/** One allowlist shared by operator provisioning and connected-role admission. */
import {CORPUS_ROOT_PRIVATE_HELPERS,CORPUS_ROOT_PRIVATE_TABLES} from './corpus-root-protocol-sql.mjs';
import {CORPUS_CANDIDATE_PRIVATE_HELPERS,CORPUS_CANDIDATE_PRIVATE_TABLES} from './corpus-candidate-protocol-sql.mjs';
export const CORPUS_BUILD_FUNCTIONS=Object.freeze([
 'rag_request_corpus_build(uuid,text,text,jsonb)',
 'rag_read_corpus_build(uuid,text,text)',
 'rag_read_corpus_build_members(uuid,text,text,text,integer)',
 'rag_claim_corpus_build(uuid,text,text,bigint,integer)',
 'rag_renew_corpus_build(uuid,text,text,uuid,bigint,integer)',
 'rag_abandon_corpus_build(uuid,text,text,uuid,bigint)',
 'rag_prepare_corpus_shard_intents(uuid,text,text,uuid,bigint)',
 'rag_read_corpus_shard_intents(uuid,text,text,bigint)',
 'rag_read_corpus_prepared_feed(uuid,text,text,uuid,bigint,integer,integer,jsonb)',
 'rag_corpus_provider_dispatch(uuid,text,text,uuid,bigint,integer,text,uuid,text,jsonb)',
 'rag_read_corpus_provider_dispatch(uuid,text,text,bigint,integer,text,integer,integer)',
]);
// Invoker helpers still form a private protocol surface even without table grants.
export const CORPUS_BUILD_PRIVATE_HELPERS=Object.freeze([
 'rag_corpus_build_frame(text[])',
 'rag_corpus_build_hash(text[])',
 'rag_corpus_build_shard(text)',
 'rag_assert_corpus_build_scope(uuid,text,text)',
 'rag_corpus_build_configuration(text,text)',
 'rag_corpus_build_snapshot(text,text,jsonb)',
 'rag_corpus_build_receipt(public.corpus_build_requests)',
 'rag_keep_corpus_build_header()',
 'rag_keep_corpus_build_member()',
 'rag_assert_corpus_build_current(public.corpus_build_requests)',
 'rag_corpus_shard_input_digest(uuid,text,text,integer)',
 'rag_corpus_shard_intent_receipt(public.corpus_shard_attempts)',
 'rag_keep_corpus_shard_attempt()',
 'rag_keep_corpus_shard_intent()',
 'rag_assert_corpus_feed_headers(public.corpus_build_requests)',
 'rag_corpus_dispatch_operation_receipt(public.corpus_provider_operations)',
 'rag_corpus_dispatch_step_receipt(public.corpus_provider_steps)',
 'rag_corpus_dispatch_source_batch(uuid,integer,integer,jsonb,jsonb)',
 'rag_corpus_dispatch_owner_held(uuid)',
 'rag_keep_corpus_provider_operation()',
 'rag_keep_corpus_provider_step()',
 'rag_keep_corpus_provider_observation()',
 'rag_corpus_dispatch_pin(public.corpus_provider_operations,text)',
 'rag_publication_writer_fingerprint_before_corpus_dispatch(uuid)',
 'rag_corpus_trusted_actor(uuid,text)',
 'rag_corpus_trusted_seal_receipt(public.corpus_trusted_seal_attempts)',
 'rag_corpus_trusted_provider_receipt(public.corpus_provider_trusted_seals)',
 'rag_assert_corpus_trusted_seal_owner(public.corpus_trusted_seal_attempts,uuid)',
 'rag_assert_corpus_trusted_seal_current(public.corpus_trusted_seal_attempts,uuid,boolean)',
 'rag_keep_corpus_trusted_seal_attempt()',
 'rag_keep_corpus_trusted_provider_seal()',
 'rag_keep_corpus_trusted_seal_event()',
 ...CORPUS_ROOT_PRIVATE_HELPERS,
 ...CORPUS_CANDIDATE_PRIVATE_HELPERS,
]);
export const CORPUS_BUILD_OPERATOR_CAPABILITY_SQL=`
with selected as(select r.* from pg_catalog.pg_roles r where r.rolname=coalesce($1::text,current_user)),
required(signature) as(select unnest($2::text[])),
private_helpers(signature) as(select unnest($3::text[])),
config_tables(name) as(values('public.knowledge_base_config_heads'),('public.knowledge_base_config_revisions'))
select exists(select 1 from selected r
 where r.rolcanlogin and not r.rolsuper and not r.rolbypassrls and not r.rolcreaterole and not r.rolcreatedb and not r.rolreplication
 and ($1::text is not null or current_user = session_user)
 and not exists(select 1 from pg_catalog.pg_auth_members m where m.member=r.oid)
 and pg_catalog.has_schema_privilege(r.rolname,'public','USAGE')
 and not pg_catalog.has_schema_privilege(r.rolname,'public','CREATE')
 and pg_catalog.to_regclass('public.corpus_build_requests') is not null
 and pg_catalog.to_regclass('public.corpus_build_members') is not null
 and pg_catalog.to_regclass('public.corpus_shard_attempts') is not null
 and pg_catalog.to_regclass('public.corpus_shard_intents') is not null
 and pg_catalog.to_regclass('public.corpus_provider_operations') is not null
 and pg_catalog.to_regclass('public.corpus_provider_steps') is not null
 and pg_catalog.to_regclass('public.corpus_provider_observations') is not null
 and pg_catalog.to_regclass('public.corpus_trusted_seal_attempts') is not null
 and pg_catalog.to_regclass('public.corpus_provider_trusted_seals') is not null
 and pg_catalog.to_regclass('public.corpus_trusted_seal_events') is not null
 ${CORPUS_ROOT_PRIVATE_TABLES.map(n=>"and pg_catalog.to_regclass('public."+n+"') is not null").join('\n ')}
 ${CORPUS_CANDIDATE_PRIVATE_TABLES.map(n=>"and pg_catalog.to_regclass('public."+n+"') is not null").join('\n ')}
 and not exists(select 1 from required f left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(f.signature)
   where p.oid is null or pg_catalog.pg_has_role(r.rolname,p.proowner,'MEMBER') or not pg_catalog.has_function_privilege(r.rolname,p.oid,'EXECUTE'))
 and not exists(select 1 from private_helpers f left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(f.signature)
   where p.oid is null or pg_catalog.has_function_privilege(r.rolname,p.oid,'EXECUTE'))
 and not exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
   where n.nspname='public' and p.prosecdef and p.prorettype<>'pg_catalog.trigger'::regtype
   and pg_catalog.has_function_privilege(r.rolname,p.oid,'EXECUTE')
   and not exists(select 1 from required f where pg_catalog.to_regprocedure(f.signature)=p.oid))
 and not exists(select 1 from config_tables t left join pg_catalog.pg_class c on c.oid=pg_catalog.to_regclass(t.name)
   where c.oid is null or not pg_catalog.has_table_privilege(r.rolname,c.oid,'SELECT'))
 and not exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and c.relkind in('r','p','v','m','f') and (
    pg_catalog.pg_has_role(r.rolname,c.relowner,'MEMBER')
    or pg_catalog.has_table_privilege(r.rolname,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    or pg_catalog.has_any_column_privilege(r.rolname,c.oid,'INSERT,UPDATE,REFERENCES')
    or (not exists(select 1 from config_tables t where pg_catalog.to_regclass(t.name)=c.oid)
      and (pg_catalog.has_table_privilege(r.rolname,c.oid,'SELECT') or pg_catalog.has_any_column_privilege(r.rolname,c.oid,'SELECT')))))
 and not exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and c.relkind='S' and pg_catalog.has_sequence_privilege(r.rolname,c.oid,'USAGE,SELECT,UPDATE'))
) as ready`;
