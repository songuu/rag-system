import {CORPUS_BUILD_PRIVATE_HELPERS} from './corpus-build-capability-sql.mjs';

export const CORPUS_TRUSTED_SEAL_FUNCTIONS=Object.freeze([
 'rag_corpus_trusted_seal(uuid,text,text,uuid,bigint,integer,uuid,text,jsonb)',
 'rag_read_corpus_trusted_seal(uuid,text,text,bigint,integer)',
]);
export const CORPUS_TRUSTED_SEAL_PRIVATE_HELPERS=Object.freeze([
 'rag_corpus_trusted_actor(uuid,text)',
 'rag_corpus_trusted_seal_receipt(public.corpus_trusted_seal_attempts)',
 'rag_corpus_trusted_provider_receipt(public.corpus_provider_trusted_seals)',
 'rag_assert_corpus_trusted_seal_owner(public.corpus_trusted_seal_attempts,uuid)',
 'rag_assert_corpus_trusted_seal_current(public.corpus_trusted_seal_attempts,uuid,boolean)',
 'rag_keep_corpus_trusted_seal_attempt()',
 'rag_keep_corpus_trusted_provider_seal()',
 'rag_keep_corpus_trusted_seal_event()',
]);
export const CORPUS_TRUSTED_SEAL_ALL_PRIVATE_HELPERS=Object.freeze([...new Set([...CORPUS_BUILD_PRIVATE_HELPERS,...CORPUS_TRUSTED_SEAL_PRIVATE_HELPERS])]);
/** A coordinator may assert external evidence, but cannot build, read raw data,
 * attest backends, publish roots or grant itself access to any underlying table. */
export const CORPUS_TRUSTED_SEAL_CAPABILITY_SQL=`
with selected as(select r.* from pg_catalog.pg_roles r where r.rolname=coalesce($1::text,current_user)),
required(signature) as(select unnest($2::text[])),private_helpers(signature) as(select unnest($3::text[]))
select exists(select 1 from selected r where
 r.rolcanlogin and not r.rolsuper and not r.rolbypassrls and not r.rolcreaterole and not r.rolcreatedb and not r.rolreplication
 and($1::text is not null or current_user=session_user)
 and not exists(select 1 from pg_catalog.pg_auth_members m where m.member=r.oid)
 and pg_catalog.has_schema_privilege(r.rolname,'public','USAGE')
 and not pg_catalog.has_schema_privilege(r.rolname,'public','CREATE')
 and pg_catalog.to_regclass('public.corpus_trusted_seal_attempts') is not null
 and pg_catalog.to_regclass('public.corpus_provider_trusted_seals') is not null
 and pg_catalog.to_regclass('public.corpus_trusted_seal_events') is not null
 and not exists(select 1 from required f left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(f.signature)
  where p.oid is null or pg_catalog.pg_has_role(r.rolname,p.proowner,'MEMBER') or not pg_catalog.has_function_privilege(r.rolname,p.oid,'EXECUTE'))
 and not exists(select 1 from private_helpers f left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(f.signature)
  where p.oid is null or pg_catalog.has_function_privilege(r.rolname,p.oid,'EXECUTE'))
 and not exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.prosecdef and p.prorettype<>'pg_catalog.trigger'::regtype
   and pg_catalog.has_function_privilege(r.rolname,p.oid,'EXECUTE')
   and not exists(select 1 from required f where pg_catalog.to_regprocedure(f.signature)=p.oid))
 and not exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relkind in('r','p','v','m','f') and(
   pg_catalog.pg_has_role(r.rolname,c.relowner,'MEMBER')
   or pg_catalog.has_table_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   or pg_catalog.has_any_column_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
 and not exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relkind='S' and pg_catalog.has_sequence_privilege(r.rolname,c.oid,'USAGE,SELECT,UPDATE'))
) as ready`;
