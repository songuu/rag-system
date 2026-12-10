import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFile, unlink, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { runMigrationSession } from '../../../../scripts/migrate-postgres.mjs';
import { createPrivateDirectory } from '../../../../scripts/lib/rag-backup-state.mjs';
registerHooks({resolve(specifier,context,next){
 if(specifier==='next/server')return next('next/server.js',context);
 if(specifier.startsWith('@/'))return next(pathToFileURL(path.resolve('src',specifier.slice(2)+'.ts')).href,context);
 if(specifier.startsWith('.')){const file=new URL(specifier,context.parentURL);if(!existsSync(file)&&existsSync(new URL(file.href+'.ts')))return next(file.href+'.ts',context);}
 return next(specifier,context);
}});
const enabled=process.env.T08_CATALOG_HTTP_ALLOW_LOCAL_DRILL==='1';
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',windowsHide:true,timeout:60000}).trim();
const publicUrl='https://t08-catalog.invalid';

// A new, self-owned PG authority verifies actual route/auth/runtime behavior.
// Fixture seals are synthetic SQL records: no physical backend is provisioned.
test('T08 actual paged catalog uses current OIDC/API authority without full views or provider reads',{skip:!enabled,timeout:180000},async()=>{
 const suffix=randomBytes(8).toString('hex'),containerName='rag-catalog-http-t08-'+suffix;
 const database='rag_catalog_http_test_'+suffix,ownerRole='rag_t08_http_owner',appRole='rag_t08_http_app_'+suffix;
 const ownerPassword=randomBytes(32).toString('hex'),appPassword=randomBytes(32).toString('hex');
 const root=path.resolve('.codex-tmp'),directory=path.join(root,'t08-catalog-http-'+suffix),envPath=path.join(directory,'postgres.env'),reportPath=path.join(root,'t08-catalog-http-drill-'+suffix+'.json');
 await mkdir(root,{recursive:true});await createPrivateDirectory(directory);
 await writeFile(envPath,`POSTGRES_USER=${ownerRole}\nPOSTGRES_PASSWORD=${ownerPassword}\nPOSTGRES_DB=${database}\n`,{flag:'wx',mode:0o600});
 const report={profile:'t08-catalog-http/v1',fixtureId:suffix,containerName,image:'postgres:17-bookworm',database,productionActivated:false,providerCalls:0};
 await writeFile(reportPath,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
 let owner,containerId,closePool,originalFetch,originalQuery,app,passed=false,stage='provisioning';const previousEnv=new Map();
 const installEnv=values=>{for(const [key,value]of Object.entries(values)){if(!previousEnv.has(key))previousEnv.set(key,process.env[key]);if(value===undefined)delete process.env[key];else process.env[key]=value;}};
 try{
  containerId=docker('run','--pull=never','--rm','-d','--name',containerName,'--env-file',envPath,'--publish','127.0.0.1:0:5432','--tmpfs','/var/lib/postgresql/data:rw,size=1g','postgres:17-bookworm');assert.match(containerId,/^[a-f0-9]{64}$/);report.containerId=containerId;
  await writeFile(reportPath,JSON.stringify(report,null,2),{mode:0o600});
  const ports=JSON.parse(docker('inspect',containerId,'--format','{{json .NetworkSettings.Ports}}'))['5432/tcp'];assert.equal(ports.length,1);assert.equal(ports[0].HostIp,'127.0.0.1');
  const ownerUrl=`postgresql://${ownerRole}:${ownerPassword}@127.0.0.1:${ports[0].HostPort}/${database}`,appUrl=`postgresql://${appRole}:${appPassword}@127.0.0.1:${ports[0].HostPort}/${database}`;
  for(let attempt=0;attempt<60;attempt++){const client=new pg.Client({connectionString:ownerUrl,connectionTimeoutMillis:500});try{await client.connect();owner=client;break;}catch{await client.end().catch(()=>{});await delay(200);}}
  assert.ok(owner);assert.equal((await owner.query('select current_database() as name')).rows[0].name,database);
  await owner.query(`create role "${appRole}" login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password ${pg.escapeLiteral(appPassword)}`);
  stage='migrations';report.migrations=(await runMigrationSession(owner,{appRole,seedScope:{tenantId:'t08-http-tenant',corpusId:'t08-http-corpus'}})).applied.length;assert.ok(report.migrations>=37);
  installEnv({NODE_ENV:'test',RAG_ACCESS_MODE:'oidc',RAG_PERSISTENCE_BACKEND:'postgres',DATABASE_URL:appUrl,POSTGRES_URL:undefined,POSTGRES_SSL_MODE:'disable',
   RAG_DEFAULT_TENANT_ID:'t08-http-tenant',RAG_DEFAULT_CORPUS_ID:'t08-http-corpus',RAG_AUTH_PUBLIC_URL:publicUrl,RAG_OIDC_ISSUER:'https://t08-idp.invalid',
   RAG_OIDC_CLIENT_ID:'fixture-client',RAG_OIDC_CLIENT_SECRET:randomBytes(24).toString('hex'),RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true',RAG_ELASTICSEARCH_MODE:'active'});
  originalFetch=globalThis.fetch;globalThis.fetch=async()=>{report.providerCalls++;throw new Error('Catalog pagination must not call providers.');};
  const [{GET},{getPostgresClient,closePostgresPool},{getPostgresRuntimeConfig},{PostgresRagAuthStore},{createRagSecret,hashRagSecret},{seedPublishedCatalogFixtures}]=await Promise.all([
   import('./route.ts'),import('../../../lib/postgres/client.ts'),import('../../../lib/postgres/env.ts'),import('../../../lib/security/postgres-auth-store.ts'),
   import('../../../lib/security/session.ts'),import('../../../lib/documents/test-fixtures/publication-catalog-fixture.mjs')]);
  closePool=closePostgresPool;app=getPostgresClient(getPostgresRuntimeConfig());assert.ok(app);
  const identity=(await app.query('select current_user as role,session_user as session_role,current_database() as database')).rows[0];assert.equal(identity.role,appRole);assert.equal(identity.session_role,appRole);assert.equal(identity.database,database);
  const observedSql=[];originalQuery=app.query;app.query=async function(sql,args){observedSql.push(sql);return originalQuery.call(this,sql,args);};
  const auth=new PostgresRagAuthStore(getPostgresRuntimeConfig(),app),scope={tenantId:'t08-http-tenant',corpusId:'t08-http-corpus'},foreign={tenantId:'t08-http-foreign',corpusId:'t08-http-foreign-corpus'};
  await owner.query('insert into public.tenants(id,name) values($1,$1)',[foreign.tenantId]);await owner.query("insert into public.corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'integration')",[foreign.tenantId,foreign.corpusId]);
  const now=new Date(),expires=new Date(now.getTime()+900000),principals=new Map();stage='identity fixtures';
  for(const [name,selectedScope,role]of [['viewer',scope,'viewer'],['member',scope,'member'],['revoked',scope,'member'],['foreign',foreign,'member']]){
   const principal=await auth.upsertPrincipal({issuer:'https://t08-idp.invalid',subject:name+'-'+suffix,displayName:'Catalog '+name});
   await owner.query('insert into public.rag_workspace_members(principal_id,tenant_id,role) values($1,$2,$3)',[principal.id,selectedScope.tenantId,role]);
   await owner.query('insert into public.rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,$4)',[principal.id,selectedScope.tenantId,selectedScope.corpusId,role]);
   const session=createRagSecret('session');await auth.createSession({tokenHash:hashRagSecret('session',session),principalId:principal.id,createdAt:now.toISOString(),expiresAt:expires.toISOString()});principals.set(name,{principal,session,scope:selectedScope});
  }
  const credential=createRagSecret('api'),credentialId=randomUUID();await auth.createApiCredential({id:credentialId,tokenHash:hashRagSecret('api',credential),principalId:principals.get('member').principal.id,
   tenantId:scope.tenantId,corpusId:scope.corpusId,role:'member',createdAt:now.toISOString(),expiresAt:expires.toISOString(),revokedAt:null});
  stage='catalog SQL fixtures';
  // This module inserts coherent synthetic summary/seal records, never real indexes.
  const fixtures=await seedPublishedCatalogFixtures(owner,{scope,count:132});
  const foreignFixtures=await seedPublishedCatalogFixtures(owner,{scope:foreign,count:2});
  const ids=fixtures.map(value=>value.id),disabled=fixtures[129],deleting=fixtures[130],quarantined=fixtures[131];
  await owner.query("update public.document_assets set metadata=jsonb_set(metadata,'{retrieval_enabled}','false'::jsonb) where id=$1",[disabled.id]);
  await owner.query("update public.document_assets set metadata=jsonb_set(metadata,'{lifecycle}','\"deleting\"'::jsonb) where id=$1",[deleting.id]);
  await owner.query("update public.document_assets set metadata=jsonb_set(metadata,'{document,trustLevel}','\"quarantined\"'::jsonb) where id=$1",[quarantined.id]);
  const browser=name=>{const actor=principals.get(name);return {cookie:'__Host-rag-session='+actor.session,'x-rag-workspace-id':actor.scope.tenantId,'x-rag-corpus-id':actor.scope.corpusId};};
  const request=(query={},headers=browser('viewer'))=>new Request(publicUrl+'/api/documents?'+new URLSearchParams(query),{headers});
  const read=async(query={},headers)=>GET(request(query,headers));
  const checked=async(response,status)=>{const body=await response.json();assert.equal(response.status,status,JSON.stringify(body));assert.match(response.headers.get('cache-control'),/no-store/);return body;};
  stage='authentication and role boundary';
  await checked(await read({pageSize:'201'},{}),401);
  await checked(await read({includeInactive:'true'}),403);
  for(const query of [{pageSize:'201'},{pageSize:'01'},{cursor:'bad/cursor'},{unknown:'1'}])await checked(await read(query),400);
  const noAuthQueries=observedSql.filter(sql=>sql.includes('rag_read_publication_catalog_page(')).length;assert.equal(noAuthQueries,0);
  stage='full keyset walk above retrieval limit';const visited=[],cursors=[];let cursor;
  do{const body=await checked(await read({pageSize:'50',...(cursor?{cursor}:{})}),200);assert.equal(body.summaryScope,'page');assert.equal(body.page.pageSize,50);
   assert.equal(body.summary.documentCount,body.documents.length);assert.ok(body.documents.length<=50);assert.equal(JSON.stringify(body).includes('private_fixture'),false);
   for(const document of body.documents){assert.equal(document.enabled,true);assert.equal(document.lifecycle,'active');assert.ok(!Object.hasOwn(document,'metadata'));assert.ok(!Object.hasOwn(document,'manifest'));visited.push(document.id);}
   assert.equal(body.page.hasMore,body.page.nextCursor!==null);if(body.page.nextCursor)cursors.push(body.page.nextCursor);cursor=body.page.nextCursor;
  }while(cursor);
  assert.equal(visited.length,129);assert.equal(new Set(visited).size,129);assert.deepEqual(visited,[...ids.slice(0,129)].sort());report.visibleDocuments=visited.length;report.pages=cursors.length+1;
  const firstCursor=cursors[0];assert.ok(firstCursor);
  stage='cursor context and management visibility';
  await checked(await read({pageSize:'51',cursor:firstCursor}),400);
  await checked(await read({pageSize:'50',cursor:firstCursor,includeInactive:'true'},browser('member')),400);
  await checked(await read({pageSize:'50',cursor:firstCursor},browser('foreign')),400);
  await checked(await read({pageSize:'50',corpusId:foreign.corpusId}),400);
  await checked(await read({}, {...browser('viewer'),'x-rag-workspace-id':foreign.tenantId,'x-rag-corpus-id':foreign.corpusId}),404);
  const all=await checked(await read({pageSize:'200',includeInactive:'true'},browser('member')),200);assert.equal(all.documents.length,131);assert.equal(all.summaryScope,'page');
  for(const target of [disabled,deleting]){const document=all.documents.find(value=>value.id===target.id);assert.ok(document);assert.equal(document.enabled,false);}
  assert.equal(all.documents.some(value=>value.id===quarantined.id),false);assert.equal(all.documents.some(value=>value.id===foreignFixtures[0].id),false);
  const ownForeign=await checked(await read({},browser('foreign')),200);assert.equal(ownForeign.documents.length,2);
  stage='unknown preparation summary';await owner.query("update public.document_assets set metadata=metadata-'chunks' where id=$1",[fixtures[0].id]);
  const unknown=await checked(await read({pageSize:'200'}),200);assert.equal(unknown.documents.find(value=>value.id===fixtures[0].id).chunkCount,null);assert.equal(unknown.summary.chunkCount,null);assert.equal(unknown.summary.searchableChunkCount,null);
  stage='permission changes between pages';const revokedStart=await checked(await read({},browser('revoked')),200);assert.ok(revokedStart.page.nextCursor);
  await owner.query('delete from public.rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3',[principals.get('revoked').principal.id,scope.tenantId,scope.corpusId]);
  await checked(await read({cursor:revokedStart.page.nextCursor},browser('revoked')),404);
  const apiHeaders={authorization:'Bearer '+credential};const apiPage=await checked(await read({},apiHeaders),200);assert.ok(apiPage.page.nextCursor);
  await checked(await read({corpusId:foreign.corpusId},apiHeaders),404);
  await owner.query('update public.rag_auth_api_credentials set revoked_at=clock_timestamp() where id=$1',[credentialId]);await checked(await read({cursor:apiPage.page.nextCursor},apiHeaders),401);
  stage='bounded read isolation';
  assert.equal(observedSql.some(sql=>/from\s+public\.document_publication_(asset_chunks|assets)\b/i.test(sql)),false);
  assert.equal(observedSql.some(sql=>/select[\s\S]*public\.rag_read_publication_view\(/i.test(sql)),false);
  const definition=(await owner.query("select pg_get_functiondef('public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean)'::regprocedure) as body")).rows[0].body;
  assert.equal(/document_publication_asset_chunks|provider_manifest_json|manifest_json|source_bytes|rag_read_publication_view/.test(definition),false);
  await assert.rejects(app.query('select * from public.document_publication_heads limit 1'),error=>error.code==='42501');
  assert.equal(report.providerCalls,0);report.catalogQueries=observedSql.filter(sql=>sql.includes('rag_read_publication_catalog_page(')).length;
  report.verified={actualRouteAndOidcStore:true,restrictedApplicationRole:true,authBeforeCatalog:true,viewerReadOnly:true,strictQuery:true,fullKeysetTraversal:true,
   currentPageSummary:true,scopeBoundCursor:true,managementVisibility:true,unknownChunkCounts:true,aclRevocationBetweenPages:true,apiScopeAndRevocation:true,
   noFullViewOrChunkReads:true,noProviderCalls:true,privateNoStore:true};report.status='passed';passed=true;
 }catch(error){report.status='failed';report.failedStage=stage;report.errorCode=typeof error?.code==='string'?error.code:error.name;
  await writeFile(path.join(directory,'failure.txt'),String(error?.stack??error),{flag:'wx',mode:0o600});
  if(error instanceof assert.AssertionError)throw error;throw new Error('Catalog HTTP drill failed during '+stage+' ('+report.errorCode+').');
 }finally{
  if(app&&originalQuery)app.query=originalQuery;if(originalFetch)globalThis.fetch=originalFetch;
  await Promise.allSettled([owner?.end(),closePool?.()]);for(const [key,value]of previousEnv){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  if(containerId){const record=JSON.parse(docker('inspect',containerId))[0];assert.equal(record.Id,containerId);assert.equal(record.Name,'/'+containerName);assert.equal(record.Config.Image,'postgres:17-bookworm');
   assert.deepEqual(record.HostConfig.Tmpfs,{'/var/lib/postgresql/data':'rw,size=1g'});assert.equal(record.Mounts.filter(value=>['bind','volume'].includes(value.Type)).length,0);docker('stop',containerId);await unlink(envPath);report.containerRemoved=true;report.credentialsDestroyed=true;}
  await writeFile(reportPath,JSON.stringify(report,null,2),{mode:0o600});process.stdout.write(JSON.stringify({t08CatalogHttpDrill:passed?'passed':'failed',reportPath})+'\n');
 }
});
