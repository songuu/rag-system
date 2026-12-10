import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import pg from 'pg';

registerHooks({resolve(specifier,context,next){
  if(specifier==='next/server')return next('next/server.js',context);
  if(specifier.startsWith('@/'))return next(pathToFileURL(path.resolve('src',specifier.slice(2)+'.ts')).href,context);
  try{return next(specifier,context);}catch(error){
    if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);
    throw error;
  }
}});
const {POST,GET}=await import('../../app/api/documents/publications/route.ts');
const {PostgresIngestionJobStore}=await import('./postgres-ingestion-job-store.ts');
const {PublicationRequestQueue}=await import('./publication-request-queue.ts');
const {preparePublicationAsset}=await import('./publication-asset-store.ts');
const {PostgresRagAuthStore}=await import('../security/postgres-auth-store.ts');
const {getPostgresRuntimeConfig}=await import('../postgres/env.ts');
const {getPostgresClient,closePostgresPool}=await import('../postgres/client.ts');
const {createRagSecret,hashRagSecret,deriveRagCsrfToken}=await import('../security/session.ts');
const {loadMigrations}=await import('../../../scripts/migrate-postgres.mjs');
const MAX_BYTES=50*1024*1024;

function target(value){
  const url=new URL(value);
  assert.ok(['postgres:','postgresql:'].includes(url.protocol));
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname));
  assert.ok(!url.search&&!url.hash);assert.match(url.pathname,/^\/rag_ingestion_test_[a-z0-9_]+$/);
  return url;
}
test('ingestion HTTP integration rejects remote, ordinary and overridden targets before connection',()=>{
  for(const value of ['postgresql://a:b@remote/rag_ingestion_test_x','postgresql://a:b@localhost/business',
    'postgresql://a:b@localhost/rag_ingestion_test_x?host=remote','postgresql://a:b@localhost/rag_ingestion_test_x#override'])assert.throws(()=>target(value));
});
const appUrl=process.env.RAG_INGESTION_HTTP_TEST_DATABASE_URL,ownerUrl=process.env.RAG_INGESTION_HTTP_OPERATOR_TEST_DATABASE_URL;
test('real HTTP raw upload, durable idempotency, current ACL and preparation handoff use PostgreSQL',{
  skip:!(appUrl&&ownerUrl&&process.env.RAG_INGESTION_TEST_ALLOW_MUTATIONS==='1')&&'Requires explicit isolated ingestion HTTP application/operator URLs and mutation flag.',
  timeout:90_000,
},async t=>{
  const appTarget=target(appUrl),ownerTarget=target(ownerUrl);assert.equal(appTarget.host,ownerTarget.host);assert.equal(appTarget.pathname,ownerTarget.pathname);
  const database=ownerTarget.pathname.slice(1),suffix=randomUUID().replaceAll('-','');
  const tenantId='ingestion-http-t-'+suffix,corpusId='ingestion-http-c-'+suffix,principals=[randomUUID(),randomUUID()];
  const tokens=[createRagSecret('session'),createRagSecret('session')];
  const owner=new pg.Client({connectionString:ownerUrl,ssl:false,connectionTimeoutMillis:3000,statement_timeout:15_000});
  const environment={NODE_ENV:'test',POSTGRES_URL:appUrl,POSTGRES_SSL_MODE:'disable',RAG_PERSISTENCE_BACKEND:'postgres',RAG_ACCESS_MODE:'oidc',
    RAG_DEFAULT_TENANT_ID:tenantId,RAG_DEFAULT_CORPUS_ID:corpusId,RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true',
    RAG_OIDC_ISSUER:'http://127.0.0.1:1/unused-identity',RAG_OIDC_CLIENT_ID:'isolated-ingestion',RAG_OIDC_CLIENT_SECRET:'synthetic-local-secret',RAG_OIDC_ALLOW_HTTP_LOOPBACK:'true',
    MODEL_PROVIDER:'ollama',OLLAMA_LLM_MODEL:'llama3.1',EMBEDDING_PROVIDER:'ollama',OLLAMA_EMBEDDING_MODEL:'nomic-embed-text',
    RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_RETRIEVAL_POLICY:undefined,RAG_AUTH_PUBLIC_URL:undefined};
  const previous=Object.fromEntries(Object.keys(environment).map(key=>[key,process.env[key]]));
  const applyEnvironment=values=>{for(const [key,value] of Object.entries(values)){if(value===undefined)delete process.env[key];else process.env[key]=value;}};
  applyEnvironment(environment);
  const config=getPostgresRuntimeConfig(process.env),app=getPostgresClient(config);assert.ok(app);
  const store=new PostgresIngestionJobStore(app),auth=new PostgresRagAuthStore(config);
  const nativeFetch=globalThis.fetch,inflight=new Set();let publicUrl,server,verified=false,providerCalls=0,stage='verify target';
  const requestCount=async()=>Number((await owner.query('select count(*) as n from public.ingestion_jobs where tenant_id=$1',[tenantId])).rows[0].n);
  t.after(async()=>{
    if(server?.listening){const closed=once(server,'close');server.close();server.closeAllConnections();await closed;}
    await Promise.allSettled([...inflight]);globalThis.fetch=nativeFetch;
    try{if(verified){
      assert.equal((await owner.query('select current_database() as name')).rows[0].name,database);
      await owner.query('delete from public.publication_requests where tenant_id=$1',[tenantId]);
      await owner.query('delete from public.tenants where id=$1',[tenantId]);
      await owner.query('delete from public.rag_auth_audit_events where principal_id=any($1::text[])',[principals]);
      await owner.query('delete from public.rag_auth_principals where id=any($1::text[])',[principals]);
      const remaining=await owner.query(`select (select count(*) from public.ingestion_jobs where tenant_id=$1)
        +(select count(*) from public.ingestion_uploads where tenant_id=$1)
        +(select count(*) from public.rag_auth_principals where id=any($2::text[])) as n`,[tenantId,principals]);
      assert.equal(Number(remaining.rows[0].n),0);
    }}finally{applyEnvironment(previous);await closePostgresPool();await owner.end();}
  });
  try{
    await owner.connect();for(const client of [owner,app])assert.equal((await client.query('select current_database() as name')).rows[0].name,database);
    assert.notEqual((await owner.query('select current_user as name')).rows[0].name,(await app.query('select current_user as name')).rows[0].name);
    const expected=(await loadMigrations()).find(migration=>migration.version==='0030');
    assert.equal((await owner.query("select checksum from public.rag_schema_migrations where version='0030'")).rows[0]?.checksum,expected.checksum);
    verified=true;
    stage='seed authorized scope';
    await owner.query('insert into public.tenants(id,name) values($1,$1)',[tenantId]);
    await owner.query("insert into public.corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'test')",[tenantId,corpusId]);
    for(const [index,principal] of principals.entries()){
      const role=index===0?'member':'viewer';
      await owner.query('insert into public.rag_auth_principals(id,issuer,subject) values($1,$2,$1)',[principal,'http://127.0.0.1/ingestion-fixture']);
      await owner.query('insert into public.rag_workspace_members(principal_id,tenant_id,role) values($1,$2,$3)',[principal,tenantId,role]);
      await owner.query('insert into public.rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,$4)',[principal,tenantId,corpusId,role]);
      await auth.createSession({tokenHash:hashRagSecret('session',tokens[index]),principalId:principal,createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+3_600_000).toISOString()});
    }
    server=createServer((incoming,outgoing)=>{
      const controller=new AbortController();incoming.once('aborted',()=>controller.abort());
      const work=(async()=>{
        try{
          // Preserve the streaming body all the way into the real Next handler.
          const request=new Request(publicUrl+incoming.url,{method:incoming.method,headers:incoming.headers,signal:controller.signal,
            ...(['GET','HEAD'].includes(incoming.method)?{}:{body:Readable.toWeb(incoming),duplex:'half'})});
          const result=await(incoming.method==='GET'?GET(request):POST(request));
          if(!outgoing.destroyed){outgoing.writeHead(result.status,Object.fromEntries(result.headers));outgoing.end(Buffer.from(await result.arrayBuffer()));}
        }catch{if(!outgoing.destroyed){outgoing.writeHead(500);outgoing.end('Isolated ingestion HTTP harness failed.');}}
      })();inflight.add(work);void work.finally(()=>inflight.delete(work));
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));publicUrl='http://127.0.0.1:'+server.address().port;process.env.RAG_AUTH_PUBLIC_URL=publicUrl;
    globalThis.fetch=(input,options)=>{
      const url=new URL(typeof input==='string'?input:input.url??input.toString());
      if(url.origin!==publicUrl){providerCalls++;throw new Error('External provider IO is forbidden in ingestion receipt tests.');}
      return nativeFetch(input,options);
    };
    const headers=(index,extra={})=>({...index===null?{}:{cookie:'rag-session='+tokens[index],'x-rag-csrf-token':deriveRagCsrfToken(tokens[index])},origin:publicUrl,...extra});
    const upload=(requestId,body='HTTP source',extra={},index=0)=>fetch(publicUrl+'/api/documents/publications',{method:'POST',headers:headers(index,{
      'x-rag-request-id':requestId,'x-rag-filename':encodeURIComponent('采购流程.txt'),'content-type':'text/plain',...extra}),body,
      ...(body instanceof ReadableStream?{duplex:'half'}:{})});
    const status=(requestId,index=0,extra={})=>fetch(publicUrl+`/api/documents/publications?requestId=${requestId}&documentId=upload:${requestId}`,{headers:headers(index,extra)});
    const cancel=(requestId,extra={})=>fetch(publicUrl+'/api/documents/publications?action=cancel',{method:'POST',headers:headers(0,{'content-type':'application/json',...extra}),body:JSON.stringify({requestId})});
    stage='authenticate HTTP receipt';
    assert.equal((await upload(randomUUID(),'source',{},null)).status,401);
    assert.equal((await upload(randomUUID(),'source',{},1)).status,403);
    assert.equal((await upload(randomUUID(),'source',{'x-rag-csrf-token':''})).status,403);assert.equal(await requestCount(),0);
    stage='durable receipt and idempotency';
    const requestId=randomUUID();const accepted=await upload(requestId.toUpperCase());assert.equal(accepted.status,202);
    assert.equal(accepted.headers.get('cache-control'),'no-store');const receipt=await accepted.json();assert.equal(receipt.requestId,requestId);assert.equal(receipt.ingestionState,'queued');
    const original=await store.get({tenantId,corpusId},requestId);assert.equal(original.sourceSha256,'sha256:'+createHash('sha256').update('HTTP source').digest('hex'));
    assert.equal((await(await status(requestId)).json()).status.currentlyActive,false);
    const replays=await Promise.all([upload(requestId),upload(requestId)]);for(const replay of replays){assert.equal(replay.status,202);assert.equal((await replay.json()).replayed,true);}
    assert.equal(await requestCount(),1);assert.equal((await upload(requestId,'different')).status,409);
    const jsonId=randomUUID();assert.equal((await upload(jsonId,'{"source":true}',{'content-type':'application/json','x-rag-filename':'a.json'})).status,202);assert.equal((await cancel(jsonId)).status,200);
    const legacyId=randomUUID();const legacy=await fetch(publicUrl+'/api/documents/publications',{method:'POST',headers:headers(0,{'content-type':'application/json'}),
      body:JSON.stringify({requestId:legacyId,filename:'legacy.txt',contentType:'text/plain',contentBase64:Buffer.from('legacy source').toString('base64')})});
    assert.equal(legacy.status,202);assert.equal((await cancel(legacyId)).status,200);
    const invalidPdfId=randomUUID();assert.equal((await upload(invalidPdfId,'not a parsed PDF',{'x-rag-filename':'unparsed.pdf','content-type':'application/pdf'})).status,202);assert.equal((await cancel(invalidPdfId)).status,200);
    stage='streaming source boundary';
    const block=Buffer.alloc(256*1024,0x64),hash=createHash('sha256');for(let index=0;index<200;index++)hash.update(block);
    const stream=bytes=>{let sent=0;return new ReadableStream({pull(controller){if(sent===bytes){controller.close();return;}const count=Math.min(block.byteLength,bytes-sent);controller.enqueue(block.subarray(0,count));sent+=count;}});};
    const bigId=randomUUID();assert.equal((await upload(bigId,stream(MAX_BYTES),{'content-length':String(MAX_BYTES),'x-rag-filename':'large.pdf','content-type':'application/pdf'})).status,202);
    const big=await store.get({tenantId,corpusId},bigId);assert.equal(big.sourceBytes,MAX_BYTES);assert.equal(big.sourceChunks,200);assert.equal(big.sourceSha256,'sha256:'+hash.digest('hex'));
    const chunkBound=await owner.query(`select max(octet_length(c.data)) as size,count(*) as n from public.ingestion_upload_chunks c
      join public.ingestion_jobs j on j.upload_id=c.upload_id where j.id=$1::uuid`,[big.id]);assert.equal(Number(chunkBound.rows[0].size),256*1024);assert.equal(Number(chunkBound.rows[0].n),200);
    assert.equal((await cancel(bigId)).status,200);
    const excessId=randomUUID();assert.equal((await upload(excessId,stream(MAX_BYTES+1),{'x-rag-filename':'excess.pdf','content-type':'application/pdf'})).status,413);
    assert.equal(await store.get({tenantId,corpusId},excessId),null);
    const abortedId=randomUUID();
    await new Promise(resolve=>{
      const outgoing=httpRequest(publicUrl+'/api/documents/publications',{method:'POST',headers:headers(0,{'x-rag-request-id':abortedId,'x-rag-filename':'aborted.pdf','content-type':'application/pdf','content-length':String(1024*1024)})});
      outgoing.on('error',()=>resolve());outgoing.write(Buffer.alloc(100));outgoing.destroy();
    });
    for(let attempt=0;inflight.size&&attempt<100;attempt++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(await store.get({tenantId,corpusId},abortedId),null);
    stage='prepared publication handoff';
    const claimed=await store.claim({leaseSeconds:60});assert.equal(claimed.job.id,original.id);
    const bytes=Buffer.from('HTTP source');const asset=preparePublicationAsset({tenantId,corpusId,documentId:original.documentId,sourceBytes:bytes,sourceIdentityBytes:bytes,
      originalName:original.filename,contentType:original.contentType,sourceKind:'text',embedding:{model:'fixture-model',revision:'fixture-v1',dimension:2,indexSchema:'milvus-publication/v1'},
      splitter:{name:'fixture',revision:'fixture-v1',chunkSize:500,chunkOverlap:50},chunks:[{chunkIndex:0,content:'HTTP source',source:original.filename,trustLevel:'external',startOffset:0,endOffset:11,metadata:{},embedding:[1,0]}]});
    await store.handoff(claimed.lease,tx=>new PublicationRequestQueue(tx).enqueue(original.id,asset));
    const prepared=await(await status(requestId)).json();assert.equal(prepared.requestId,requestId);assert.equal(prepared.status.ingestionState,'prepared');assert.equal(prepared.status.queueState,'queued');assert.equal(prepared.status.currentlyActive,false);
    const rejected=await cancel(requestId);assert.equal(rejected.status,409);assert.equal((await rejected.json()).error.code,'INGESTION_NOT_CANCELLABLE');
    stage='cancel and revoke access';
    const stopId=randomUUID();assert.equal((await upload(stopId)).status,202);const stopped=await store.claim({leaseSeconds:60});assert.equal(stopped.job.requestId,stopId);
    process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='false';process.env.RAG_UNIFIED_PUBLICATION_MODE='off';assert.equal((await cancel(stopId)).status,200);
    await assert.rejects(store.handoff(stopped.lease,async()=>assert.fail('Cancelled work must not reach the publication queue')),{code:'INGESTION_LEASE_LOST'});
    assert.equal(await new PublicationRequestQueue(app).state(stopped.job.id,{tenantId,corpusId,documentId:stopped.job.documentId}),'not_observed');
    assert.equal((await status(requestId,0,{'x-rag-workspace-id':'unknown-workspace'})).status,404);
    await owner.query('delete from public.rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3',[principals[0],tenantId,corpusId]);
    assert.equal((await status(requestId)).status,404);assert.equal(providerCalls,0);
  }catch(error){
    if(error instanceof assert.AssertionError)throw error;
    const code=typeof error?.code==='string'&&/^[A-Z0-9_]{1,80}$/.test(error.code)?error.code:'UNAVAILABLE';
    throw new Error('Isolated ingestion HTTP integration failed during '+stage+' ('+code+').');
  }
});
