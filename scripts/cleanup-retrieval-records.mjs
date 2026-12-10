import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL} from './retrieval-record-cleaner-grants.mjs';

function batch(value=100){if(typeof value!=='number'||!Number.isInteger(value)||value<1||value>1000)throw new Error('Cleanup batch must be an integer from 1 to 1000.');return value;}
export async function cleanupRetrievalRecords(client,options={}){
  const batchSize=batch(options.batchSize),execute=options.execute??false;
  if(typeof execute!=='boolean')throw new Error('Cleanup execution must be an explicit boolean.');
  await client.query('begin');
  try{
    await client.query("select set_config('statement_timeout','500',true),set_config('lock_timeout','50',true),set_config('idle_in_transaction_session_timeout','1000',true)");
    const capability=await client.query(RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL,[null]);
    if(capability.rows?.length!==1||capability.rows[0]?.ready!==true)throw new Error('Retrieval metadata cleaner capability is not isolated.');
    let result;
    if(execute){
      // SELECT on these two columns plus table DELETE is sufficient. FOR UPDATE
      // would unnecessarily require UPDATE privilege on immutable metadata.
      const deleted=await client.query(`delete from public.retrieval_records where execution_id in
        (select execution_id from public.retrieval_records where expires_at<=clock_timestamp()
        order by expires_at,execution_id limit $1) returning execution_id`,[batchSize]);
      const deletedCount=deleted.rowCount;
      if(!Number.isInteger(deletedCount)||deletedCount<0||deletedCount>batchSize)throw new Error('Invalid bounded cleanup receipt.');
      result={preview:false,batchSize,deletedCount};
    }else{
      const candidates=await client.query(`select execution_id from public.retrieval_records where expires_at<=clock_timestamp()
        order by expires_at,execution_id limit $1`,[batchSize+1]);
      if(!Array.isArray(candidates.rows)||candidates.rows.length>batchSize+1)throw new Error('Invalid bounded cleanup preview.');
      result={preview:true,batchSize,candidateCount:Math.min(batchSize,candidates.rows.length),hasMore:candidates.rows.length>batchSize};
    }
    await client.query('commit');return result;
  }catch{
    try{await client.query('rollback');}catch{}
    throw new Error('Retrieval metadata cleanup failed or cleaner capability is not isolated.');
  }
}

export async function main(args=process.argv.slice(2),env=process.env){
  let values;
  try{({values}=parseArgs({args,options:{execute:{type:'boolean',default:false},'batch-size':{type:'string'}}}));}
  catch{throw new Error('Invalid cleanup arguments.');}
  const raw=values['batch-size'];
  if(raw!==undefined&&!/^[1-9][0-9]*$/.test(raw))throw new Error('Invalid cleanup batch size.');
  const batchSize=batch(raw===undefined?100:Number(raw));
  if(!['search-records/v1','retrieval-records/v2'].includes(env.RAG_RETRIEVAL_RECORDS_PROFILE))throw new Error('Explicit retrieval records profile is required.');
  const url=env.RAG_RETRIEVAL_RECORD_CLEANER_DATABASE_URL?.trim();
  if(!url)throw new Error('Explicit RAG_RETRIEVAL_RECORD_CLEANER_DATABASE_URL is required; application credentials are not used.');
  const mode=(env.POSTGRES_SSL_MODE??'disable').trim();
  if(!['disable','require','verify-full'].includes(mode))throw new Error('Invalid PostgreSQL SSL mode.');
  // SSL query parameters must not override the explicit deployment policy.
  let parsed;try{parsed=new URL(url);}catch{throw new Error('Invalid cleaner database configuration.');}
  if(!['postgres:','postgresql:'].includes(parsed.protocol)||[...parsed.searchParams.keys()].some(key=>/^ssl/i.test(key)))throw new Error('Invalid cleaner database configuration.');
  const {Client}=await import('pg');
  const client=new Client({connectionString:url,connectionTimeoutMillis:100,statement_timeout:500,query_timeout:1000,
    application_name:'rag-retrieval-record-cleaner',ssl:mode==='disable'?false:{rejectUnauthorized:mode==='verify-full'}});
  client.on('error',()=>{});
  let active=true,timer;
  const expire=new Promise((_,reject)=>{timer=setTimeout(()=>{active=false;client.connection.stream.destroy();reject(new Error('Retrieval metadata cleanup exceeded its total budget.'));},1000);});
  const guarded={async query(sql,parameters){if(!active)throw new Error('Cleanup connection is closed.');return client.query(sql,parameters);}};
  const work=async()=>{await client.connect();if(!active)throw new Error('Cleanup connection is closed.');const result=await cleanupRetrievalRecords(guarded,{execute:values.execute,batchSize});await client.end();active=false;return result;};
  try{return await Promise.race([work(),expire]);}
  catch{throw new Error('Retrieval metadata cleanup is unavailable.');}
  finally{clearTimeout(timer);active=false;client.connection.stream.destroy();void client.end().catch(()=>undefined);}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().then(value=>console.log(JSON.stringify(value))).catch(()=>{console.error('Retrieval metadata cleanup is unavailable.');process.exitCode=1;});
}
