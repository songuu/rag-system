import {CORPUS_BUILD_PRIVATE_HELPERS} from './corpus-build-capability-sql.mjs';
import {CORPUS_ROOT_PRIVATE_HELPERS,CORPUS_ROOT_PRIVATE_TABLES} from './corpus-root-protocol-sql.mjs';
export {CORPUS_ROOT_PUBLISHER_FUNCTIONS,CORPUS_SHARED_READER_FUNCTIONS,CORPUS_ROOT_PRIVATE_HELPERS} from './corpus-root-protocol-sql.mjs';
export const CORPUS_ROOT_ALL_PRIVATE_HELPERS=Object.freeze([...new Set([...CORPUS_BUILD_PRIVATE_HELPERS,...CORPUS_ROOT_PRIVATE_HELPERS])]);
/** Publisher and reader share isolation rules, but each has a disjoint four-port
 * allowlist. A passing role cannot read tables or assume another protocol role. */
export const CORPUS_ROOT_CAPABILITY_SQL=`
with selected as(select r.* from pg_catalog.pg_roles r where r.rolname=coalesce($1::text,current_user)),
required(signature) as(select unnest($2::text[])),private_helpers(signature) as(select unnest($3::text[])),
private_tables(name) as(values ${CORPUS_ROOT_PRIVATE_TABLES.map(n=>"('public."+n+"')").join(',')})
select exists(select 1 from selected r where
 r.rolcanlogin and not r.rolsuper and not r.rolbypassrls and not r.rolcreaterole and not r.rolcreatedb and not r.rolreplication
 and($1::text is not null or current_user=session_user)
 and not exists(select 1 from pg_catalog.pg_auth_members m where m.member=r.oid)
 and pg_catalog.has_schema_privilege(r.rolname,'public','USAGE')
 and not pg_catalog.has_schema_privilege(r.rolname,'public','CREATE')
 and not exists(select 1 from private_tables t where pg_catalog.to_regclass(t.name) is null)
 and not exists(select 1 from required f left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(f.signature)
  where p.oid is null or not p.prosecdef or not coalesce(p.proconfig @> array['search_path=pg_catalog'],false)
   or pg_catalog.pg_has_role(r.rolname,p.proowner,'MEMBER') or not pg_catalog.has_function_privilege(r.rolname,p.oid,'EXECUTE'))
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
