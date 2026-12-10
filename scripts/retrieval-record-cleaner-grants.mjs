import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const ROLE=/^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const COLUMNS='execution_id,correlation_request_id,entrypoint,actor_id,tenant_id,corpus_id,config_source,config_revision,config_digest,index_fingerprint,started_at,ended_at,elapsed_ms,terminal,code,result_count,embedding_executed,stage_names,stage_states,stage_elapsed_ms,stage_input_counts,stage_output_counts,eval_run_id,recorded_at,expires_at';
export const RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL=`
with selected as(select r.* from pg_catalog.pg_roles r where r.rolname=coalesce($1::text,current_user)),
target as(select pg_catalog.to_regclass('public.retrieval_records') as oid)
select exists(select 1 from selected r cross join target t where t.oid is not null
 and r.rolcanlogin and not r.rolsuper and not r.rolbypassrls and not r.rolcreaterole and not r.rolcreatedb and not r.rolreplication
 and ($1::text is not null or current_user=session_user)
 and not exists(select 1 from pg_catalog.pg_auth_members m where m.member=r.oid)
 and pg_catalog.has_schema_privilege(r.oid,'public','USAGE')
 and not exists(select 1 from pg_catalog.pg_namespace n where n.nspname !~ '^pg_' and n.nspname<>'information_schema'
   and pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE'))
 and pg_catalog.has_table_privilege(r.oid,t.oid,'DELETE')
 and not pg_catalog.has_table_privilege(r.oid,t.oid,'SELECT,INSERT,UPDATE,TRUNCATE,REFERENCES,TRIGGER')
 and not exists(select 1 from pg_catalog.pg_attribute a where a.attrelid=t.oid and a.attnum>0 and not a.attisdropped and (
   pg_catalog.has_column_privilege(r.oid,t.oid,a.attnum,'SELECT') is distinct from (a.attname in ('execution_id','expires_at'))
   or pg_catalog.has_column_privilege(r.oid,t.oid,a.attnum,'INSERT,UPDATE,REFERENCES')))
 and not exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
   where n.nspname !~ '^pg_' and n.nspname<>'information_schema' and c.oid<>t.oid and c.relkind in ('r','p','v','m','f') and (
    pg_catalog.pg_has_role(r.oid,c.relowner,'MEMBER')
    or pg_catalog.has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    or pg_catalog.has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
 and not exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
   where n.nspname !~ '^pg_' and n.nspname<>'information_schema' and c.relkind='S'
    and pg_catalog.has_sequence_privilege(r.oid,c.oid,'USAGE,SELECT,UPDATE'))
 and not exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
   where n.nspname !~ '^pg_' and n.nspname<>'information_schema' and p.prosecdef and p.prorettype<>'pg_catalog.trigger'::regtype
    and pg_catalog.has_function_privilege(r.oid,p.oid,'EXECUTE'))
) as ready`;

export async function grantRetrievalRecordCleanerRole(client,role){
  if(typeof role!=='string'||!ROLE.test(role))throw new Error('Cleaner role must be a valid PostgreSQL identifier.');
  const quoted='"'+role+'"';
  await client.query('begin');
  try{
    for(const sql of [
      `revoke all privileges on table public.retrieval_records from ${quoted}`,
      `revoke all privileges (${COLUMNS}) on table public.retrieval_records from ${quoted}`,
      `revoke create on schema public from ${quoted}`,
      `grant usage on schema public to ${quoted}`,
      `grant select (execution_id, expires_at) on table public.retrieval_records to ${quoted}`,
      `grant delete on table public.retrieval_records to ${quoted}`,
    ])await client.query(sql);
    const result=await client.query(RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL,[role]);
    if(result.rows?.length!==1||result.rows[0]?.ready!==true)throw new Error('Retrieval metadata cleaner capability is not isolated.');
    await client.query('commit');
  }catch{
    try{await client.query('rollback');}catch{}
    throw new Error('Retrieval metadata cleaner provisioning failed or is not isolated.');
  }
}

export async function main(args=process.argv.slice(2),env=process.env){
  let values;
  try{({values}=parseArgs({args,options:{role:{type:'string'},execute:{type:'boolean',default:false}}}));}
  catch{throw new Error('Invalid cleaner grant arguments.');}
  if(!ROLE.test(values.role??''))throw new Error('Cleaner role must be a valid PostgreSQL identifier.');
  if(!values.execute)return{preview:true,role:values.role,table:'public.retrieval_records',privileges:['SELECT(execution_id,expires_at)','DELETE']};
  const url=env.RAG_RETRIEVAL_RECORD_CLEANER_OPERATOR_DATABASE_URL?.trim();
  if(!url)throw new Error('Explicit RAG_RETRIEVAL_RECORD_CLEANER_OPERATOR_DATABASE_URL is required.');
  // pg parses URL SSL options after the explicit config and can weaken verify-full.
  const parsed=new URL(url);
  if([...parsed.searchParams.keys()].some(key=>/^ssl/i.test(key)))throw new Error('Connection-string SSL parameters are forbidden.');
  const {Client}=await import('pg');
  // Operator credentials are explicit; the application URL is never a fallback.
  const client=new Client({connectionString:url,connectionTimeoutMillis:3000,statement_timeout:5000,query_timeout:6000,
    application_name:'rag-retrieval-cleaner-grants',ssl:ssl(env)});
  client.on('error',()=>{});
  try{await client.connect();await grantRetrievalRecordCleanerRole(client,values.role);return{preview:false,role:values.role};}
  catch{throw new Error('Retrieval metadata cleaner provisioning failed.');}
  finally{await client.end().catch(()=>undefined);}
}
function ssl(env){const mode=(env.POSTGRES_SSL_MODE??'disable').trim();if(mode==='disable')return false;if(mode==='require')return{rejectUnauthorized:false};if(mode==='verify-full')return{rejectUnauthorized:true};throw new Error('Invalid PostgreSQL SSL mode.');}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().then(value=>console.log(JSON.stringify(value))).catch(()=>{console.error('Retrieval metadata cleaner provisioning failed.');process.exitCode=1;});
}
