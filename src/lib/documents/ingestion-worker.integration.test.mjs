import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
const {getPostgresClient,closePostgresPool}=await import('../postgres/client.ts');
const {getPostgresRuntimeConfig}=await import('../postgres/env.ts');
const {resolveKnowledgeConfig}=await import('../knowledge/config-resolver.ts');
const {PostgresIngestionJobStore}=await import('./postgres-ingestion-job-store.ts');
const {runIngestionOnce}=await import('./ingestion-worker.ts');
const {preparePublicationAsset}=await import('./publication-asset-store.ts');

function isolated(value){
  const u=new URL(value);
  assert.ok(['postgres:','postgresql:'].includes(u.protocol));
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(u.hostname));
  assert.ok(!u.search&&!u.hash);
  assert.match(u.pathname,/^\/rag_ingestion_test_[a-z0-9_]+$/);
  return u;
}
async function stopOwnedChild(record,budgetMs=3000){
  if(record.closed||!record.child.pid)return;
  record.child.kill('SIGKILL');
  let timer;
  try{
    await Promise.race([record.closedPromise,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('Owned worker cleanup did not finish within its budget.')),budgetMs);
    })]);
  }finally{if(timer)clearTimeout(timer);}
}
test('owned child cleanup is bounded when spawn or termination does not produce an exit',async()=>{
  await stopOwnedChild({closed:false,child:{pid:undefined,kill(){assert.fail('Unstarted child must not be killed.');}}});
  await stopOwnedChild({closed:true,child:{pid:1,kill(){assert.fail('Closed child must not be killed.');}}});
  let kills=0;
  await assert.rejects(stopOwnedChild({closed:false,child:{pid:1,kill(){kills++;return false;}},closedPromise:new Promise(()=>{})},5),/cleanup did not finish/);
  assert.equal(kills,1);
});
test('worker crash fixture refuses remote, ordinary and overridden databases',()=>{
  for(const value of ['postgresql://a:b@remote/rag_ingestion_test_a','postgresql://a:b@127.0.0.1/production','postgresql://a:b@127.0.0.1/rag_ingestion_test_a?host=remote'])assert.throws(()=>isolated(value));
});
const appUrl=process.env.RAG_INGESTION_WORKER_TEST_DATABASE_URL;
const ownerUrl=process.env.RAG_INGESTION_WORKER_OPERATOR_TEST_DATABASE_URL;
test('real process termination rolls back an upload and a new worker recovers the expired preparation lease',{
  timeout:30_000,skip:!(appUrl&&ownerUrl&&process.env.RAG_INGESTION_TEST_ALLOW_MUTATIONS==='1')&&'Requires explicit isolated ingestion worker application/operator URLs and mutation flag.',
},async t=>{
  const appTarget=isolated(appUrl),ownerTarget=isolated(ownerUrl);
  assert.equal(appTarget.host,ownerTarget.host);assert.equal(appTarget.pathname,ownerTarget.pathname);assert.notEqual(appTarget.username,ownerTarget.username);
  const suffix=randomUUID().replaceAll('-',''),scope={tenantId:'kill-tenant-'+suffix,corpusId:'kill-corpus-'+suffix};
  const principalId=randomUUID(),subject='kill-subject-'+suffix;
  const env={...process.env,DATABASE_URL:appUrl,PERSISTENCE_BACKEND:'postgres',RAG_ACCESS_MODE:'oidc',RAG_UNIFIED_PUBLICATION_MODE:'active',
    RAG_DEFAULT_TENANT_ID:scope.tenantId,RAG_DEFAULT_CORPUS_ID:scope.corpusId};
  const owner=new pg.Pool({connectionString:ownerUrl,ssl:false,max:2,statement_timeout:10_000});
  const client=getPostgresClient(getPostgresRuntimeConfig(env)),store=new PostgresIngestionJobStore(client);
  let verified=false;const children=[];
  t.after(async()=>{
    try{
      for(const record of children)await stopOwnedChild(record);
      if(verified){
        await owner.query('delete from public.publication_requests where tenant_id=$1 and corpus_id=$2',[scope.tenantId,scope.corpusId]);
        await owner.query('delete from public.tenants where id=$1',[scope.tenantId]);
        await owner.query('delete from public.rag_auth_principals where id=$1',[principalId]);
        const remaining=await owner.query(`select (select count(*) from public.ingestion_jobs where tenant_id=$1)
          +(select count(*) from public.ingestion_uploads where tenant_id=$1)+(select count(*) from public.rag_auth_principals where id=$2) as count`,[scope.tenantId,principalId]);
        assert.equal(Number(remaining.rows[0].count),0);
      }
    }finally{try{await closePostgresPool();}finally{await owner.end();}}
  });
  for(const connection of [owner,client])assert.equal((await connection.query('select current_database() as name')).rows[0].name,appTarget.pathname.slice(1));
  assert.equal(Number((await owner.query("select count(*) as count from public.ingestion_jobs where status in ('queued','running')")).rows[0].count),0,'The global claim queue must be exclusive to this fixture.');
  verified=true;
  await owner.query('insert into public.tenants(id,name) values($1,$1)',[scope.tenantId]);
  await owner.query(`insert into public.corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'user_upload')`,[scope.tenantId,scope.corpusId]);
  await owner.query('insert into public.rag_auth_principals(id,issuer,subject) values($1,$2,$3)',[principalId,'https://kill-fixture.invalid',subject]);
  await owner.query(`insert into public.rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'owner')`,[principalId,scope.tenantId]);
  await owner.query(`insert into public.rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')`,[principalId,scope.tenantId,scope.corpusId]);
  const knowledge=await resolveKnowledgeConfig(scope,{client,env});
  const submission={scope,actorId:principalId,accessMode:'oidc',role:'owner',filename:'a.txt',contentType:'text/plain',knowledge};
  const url=file=>pathToFileURL(path.resolve(file)).href;
  const imports=`const load=async url=>{const module=await import(url);return module.default??module;};
    const {getPostgresClient}=await load(${JSON.stringify(url('src/lib/postgres/client.ts'))});
    const {getPostgresRuntimeConfig}=await load(${JSON.stringify(url('src/lib/postgres/env.ts'))});
    const {PostgresIngestionJobStore}=await load(${JSON.stringify(url('src/lib/documents/postgres-ingestion-job-store.ts'))});
    const client=getPostgresClient(getPostgresRuntimeConfig(process.env));const store=new PostgresIngestionJobStore(client);`;
  async function terminateAt(program,marker){
    const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',imports+program],{env,stdio:['ignore','pipe','ignore'],windowsHide:true});
    const record={child,closed:false};
    record.closedPromise=new Promise(resolve=>child.once('close',()=>{record.closed=true;resolve();}));children.push(record);
    let timer;
    await new Promise((resolve,reject)=>{
      let output='';timer=setTimeout(()=>reject(new Error('Owned worker did not reach the expected crash boundary.')),12_000);
      child.stdout.on('data',chunk=>{output+=chunk.toString();if(output.includes(marker))resolve();});
      child.once('exit',()=>reject(new Error('Owned worker exited before its crash boundary.')));
      child.once('error',()=>reject(new Error('Owned worker could not start.')));
    }).finally(()=>clearTimeout(timer));
    await stopOwnedChild(record);assert.equal(record.closed,true);
  }
  const interruptedId=randomUUID();
  await terminateAt(`await store.accept({...${JSON.stringify(submission)},requestId:${JSON.stringify(interruptedId)},source:(async function*(){
    yield Buffer.alloc(262144,1);process.stdout.write('UPLOAD_BOUNDARY\\n');await new Promise(()=>{});
  })()});`,'UPLOAD_BOUNDARY');
  assert.equal(await store.get(scope,interruptedId),null);
  assert.equal(Number((await owner.query('select count(*) as count from public.ingestion_uploads where tenant_id=$1',[scope.tenantId])).rows[0].count),0);
  const requestId=randomUUID();
  const accepted=await store.accept({...submission,requestId,source:(async function*(){yield Buffer.from('abc');})()});
  await terminateAt(`const {runIngestionOnce}=await load(${JSON.stringify(url('src/lib/documents/ingestion-worker.ts'))});
    await runIngestionOnce({store,client,prepare:async()=>{process.stdout.write('PREPARE_BOUNDARY\\n');return new Promise(()=>{});}},
      {leaseSeconds:5,heartbeatIntervalMs:1000});`,'PREPARE_BOUNDARY');
  const interrupted=await store.get(scope,requestId);assert.equal(interrupted.state,'running');assert.equal(interrupted.attempts,1);
  const seconds=Number((await owner.query(`select greatest(0,extract(epoch from lease_expires_at-clock_timestamp())) as seconds
    from public.ingestion_jobs where id=$1`,[accepted.job.id])).rows[0].seconds);
  assert.ok(seconds<=6);await delay(Math.ceil(seconds*1000)+100);
  const result=await runIngestionOnce({store,client,env,prepare:async(job,bytes)=>{
    assert.equal(bytes.toString(),'abc');
    return preparePublicationAsset({...scope,documentId:job.documentId,sourceBytes:bytes,sourceIdentityBytes:bytes,
      originalName:'a.txt',contentType:'text/plain',sourceKind:'txt',embedding:{model:'fixture-model',revision:'fixture-revision',dimension:2,indexSchema:'milvus-publication/v1'},
      splitter:{name:'recursive-character',revision:'fixture/v1',chunkSize:500,chunkOverlap:50},
      chunks:[{chunkIndex:0,content:'abc',trustLevel:'external',startOffset:0,endOffset:3,embedding:[1,0]}]});
  }},{leaseSeconds:5,heartbeatIntervalMs:1000});
  assert.equal(result.state,'prepared');
  const recovered=await store.get(scope,requestId);assert.equal(recovered.attempts,2);assert.equal(recovered.state,'prepared');
  const queued=await owner.query('select count(*) as count from public.publication_requests where request_id=$1::uuid',[accepted.job.id]);
  assert.equal(Number(queued.rows[0].count),1);
});
