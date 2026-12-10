import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir,readFile,writeFile,unlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {registerHooks} from 'node:module';
import path from 'node:path';
import pg from 'pg';
import {runMigrationSession} from '../../../scripts/migrate-postgres.mjs';
import {createPrivateDirectory} from '../../../scripts/lib/rag-backup-state.mjs';
import {seedPublishedCatalogFixtures} from './test-fixtures/publication-catalog-fixture.mjs';
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;}}});
const enabled=process.env.T08_CATALOG_ALLOW_LOCAL_DRILL==='1';
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',windowsHide:true,timeout:60000}).trim();

test('bounded publication catalog paginates 1000 documents without content reads and uses a deep UUID index bound',{skip:!enabled,timeout:180000},async()=>{
 const suffix=randomBytes(8).toString('hex'),containerName='rag-catalog-t08-'+suffix,database='rag_catalog_test_'+suffix,owner='rag_catalog_owner';
 const ownerPassword=randomBytes(32).toString('hex'),appRole='catalog_app_'+suffix,appPassword=randomBytes(32).toString('hex');
 const directory=path.resolve('.codex-tmp/t08-catalog-'+suffix),envPath=path.join(directory,'postgres.env'),reportPath=path.resolve('.codex-tmp/t08-catalog-drill-'+suffix+'.json');
 await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
 await writeFile(envPath,`POSTGRES_USER=${owner}\nPOSTGRES_PASSWORD=${ownerPassword}\nPOSTGRES_DB=${database}\n`,{flag:'wx',mode:0o600});
 const report={profile:'t08-publication-catalog-pg/v1',fixtureId:suffix,containerName,database,syntheticSqlSeals:true,providerCalls:0,modelCalls:0,productionActivated:false};
 await writeFile(reportPath,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});let containerId,db,app,passed=false;
 try{
  containerId=docker('run','--pull=never','--rm','-d','--name',containerName,'--env-file',envPath,'--publish','127.0.0.1:0:5432','--tmpfs','/var/lib/postgresql/data:rw,size=512m','postgres:17-bookworm');assert.match(containerId,/^[a-f0-9]{64}$/);report.containerId=containerId;
  const binding=JSON.parse(docker('inspect',containerId,'--format','{{json .NetworkSettings.Ports}}'))['5432/tcp'];assert.equal(binding.length,1);assert.equal(binding[0].HostIp,'127.0.0.1');
  const connection=(user,password)=>({host:'127.0.0.1',port:Number(binding[0].HostPort),database,user,password,connectionTimeoutMillis:1000,statement_timeout:15000});
  for(let attempt=0;attempt<60;attempt++){const c=new pg.Client(connection(owner,ownerPassword));try{await c.connect();db=c;break;}catch{await c.end().catch(()=>{});await delay(200);}}assert.ok(db);
  await db.query(`create role "${appRole}" login password '${appPassword}' nosuperuser nocreatedb nocreaterole noinherit`);
  report.stage='migrations';report.migrations=(await runMigrationSession(db,{appRole})).applied.length;assert.ok(report.migrations>=37);
  app=new pg.Client(connection(appRole,appPassword));await app.connect();
  const [{readPublicationCatalogPage,summarizePublicationCatalog},{assertPublicationCatalogPostgresCapability}]=await Promise.all([import('./publication-catalog.ts'),import('./publication-reader-capability.ts')]);
  await assertPublicationCatalogPostgresCapability(app);
  const scope={tenantId:'catalog-t-'+suffix,corpusId:'catalog-c-'+suffix,enforceIsolation:true,allowedTrustLevels:['external']},foreign={...scope,corpusId:'catalog-other-'+suffix};
  report.stage='synthetic-fixtures';for(const table of ['document_assets','document_publication_heads','document_publication_attempts','document_publication_provider_seals','elasticsearch_publication_operations']){await db.query('alter table public.'+table+' set(autovacuum_enabled=false)');await db.query('analyze public.'+table);}
  const fixtures=await seedPublishedCatalogFixtures(db,{scope,count:1000});const foreignDocs=await seedPublishedCatalogFixtures(db,{scope:foreign,count:1});
  await seedPublishedCatalogFixtures(db,{scope,count:1,start:2001,trustLevel:'trusted'});
  const walk=async(options={})=>{const documents=[];let cursor;let pages=0;do{report.paginationPagesCompleted=pages;const value=await readPublicationCatalogPage(app,{scope,pageSize:200,cursor,...options});documents.push(...value.documents);cursor=value.page.nextCursor??undefined;pages++;if(pages>30)throw new Error('Catalog pagination failed to advance');}while(cursor);return{documents,pages};};
  report.stage='1000-document-pagination';const listed=await walk();assert.equal(listed.pages,5);assert.equal(listed.documents.length,1000);assert.equal(new Set(listed.documents.map(d=>d.id)).size,1000);assert.deepEqual(listed.documents.map(d=>d.id),fixtures.map(d=>d.id));assert.ok(listed.documents.every(d=>d.chunkCount===3&&d.enabled&&d.headRevision==='2'));
  const raw=await app.query('select * from public.rag_read_publication_catalog_page($1,$2,$3,200,null,false)',[scope.tenantId,scope.corpusId,scope.allowedTrustLevels]);assert.equal(raw.rows.length,201);
  const first=await readPublicationCatalogPage(app,{scope,pageSize:50});for(const change of [{scope:foreign},{scope:{...scope,allowedTrustLevels:['trusted']}},{includeInactive:true},{pageSize:51}])await assert.rejects(readPublicationCatalogPage(app,{scope,pageSize:50,cursor:first.page.nextCursor,...change}),error=>error.status===400);
  assert.deepEqual((await readPublicationCatalogPage(app,{scope:foreign})).documents.map(d=>d.id),foreignDocs.map(d=>d.id));
  const trusted=await readPublicationCatalogPage(app,{scope:{...scope,allowedTrustLevels:['trusted']}});assert.equal(trusted.documents.length,1);assert.equal(trusted.documents[0].trustLevel,'trusted');
  assert.equal((await readPublicationCatalogPage(app,{scope:{...scope,corpusId:'not-present'}})).documents.length,0);
  report.stage='live-cursor-semantics';await db.query('update public.document_assets set original_name=$2,updated_at=clock_timestamp() where id=$1',[fixtures[24].id,'Updated catalog name.txt']);
  await db.query("update public.document_assets set metadata=jsonb_set(metadata,'{lifecycle}','\"deleted\"'),updated_at=clock_timestamp() where id=$1",[fixtures[699].id]);
  const inserted=await seedPublishedCatalogFixtures(db,{scope,count:1,start:1500});const live=[...first.documents];let cursor=first.page.nextCursor;
  while(cursor){const page=await readPublicationCatalogPage(app,{scope,pageSize:50,cursor});live.push(...page.documents);cursor=page.page.nextCursor;}
  const expected=fixtures.filter(d=>d.id!==fixtures[699].id).concat(inserted).map(d=>d.id);assert.deepEqual(live.map(d=>d.id),expected);assert.equal(new Set(live.map(d=>d.id)).size,live.length);
  report.stage='summary-and-inactive';await db.query("update public.document_assets set metadata=metadata-'chunks',updated_at=clock_timestamp() where id=$1",[fixtures[0].id]);
  await db.query("update public.document_assets set metadata=jsonb_set(metadata,'{retrieval_enabled}','false'),updated_at=clock_timestamp() where id=$1",[fixtures[1].id]);
  await db.query("update public.document_assets set metadata=jsonb_set(metadata,'{lifecycle}','\"deleting\"'),updated_at=clock_timestamp() where id=$1",[fixtures[2].id]);
  const visible=await readPublicationCatalogPage(app,{scope,pageSize:10});assert.equal(visible.documents[0].chunkCount,null);assert.ok(!visible.documents.some(d=>[fixtures[1].id,fixtures[2].id].includes(d.id)));assert.equal(summarizePublicationCatalog(visible.documents,'active').chunkCount,null);
  const inactive=await readPublicationCatalogPage(app,{scope,pageSize:10,includeInactive:true});assert.equal(inactive.documents.find(d=>d.id===fixtures[1].id).enabled,false);assert.equal(inactive.documents.find(d=>d.id===fixtures[2].id).lifecycle,'deleting');
  for(const value of [null,'not-known','3.5',-1,9007199254740992]){await db.query("update public.document_assets set metadata=jsonb_set(metadata,'{chunks}',$2::jsonb) where id=$1",[fixtures[0].id,JSON.stringify(value)]);assert.equal((await readPublicationCatalogPage(app,{scope,pageSize:1})).documents[0].chunkCount,null);}
  await db.query("update public.document_assets set metadata=jsonb_set(metadata,'{chunks}','3') where id=$1",[fixtures[0].id]);
  report.stage='identity-and-role-privileges';for(const sql of ['update public.document_assets set id=gen_random_uuid() where id=$1',"update public.document_assets set tenant_id=tenant_id||'_other' where id=$1"])await assert.rejects(db.query(sql,[fixtures[0].id]),error=>error.code==='23514');
  const privileges=(await db.query(`select has_function_privilege($1,'public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean)','EXECUTE') as app_read,
   has_function_privilege($1,'public.rag_keep_publication_catalog_identity()','EXECUTE') as app_trigger,
   has_function_privilege('public','public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean)','EXECUTE') as public_read`,[appRole])).rows[0];assert.deepEqual(privileges,{app_read:true,app_trigger:false,public_read:false});
  await assert.rejects(app.query('select source_bytes from public.document_publication_assets limit 1'),error=>error.code==='42501');
  await assert.rejects(app.query('select payload from public.document_publication_asset_chunks limit 1'),error=>error.code==='42501');
  for(const args of [[scope.tenantId,scope.corpusId,['external'],201,null,false],[scope.tenantId,scope.corpusId,['external','external'],1,null,false],[scope.tenantId,scope.corpusId,[['external']],1,null,false]])await assert.rejects(app.query('select * from public.rag_read_publication_catalog_page($1,$2,$3,$4,$5,$6)',args),error=>error.code==='22023');
  report.stage='no-content-table-access';await app.query('set statement_timeout=3000');await db.query('begin');
  try{await db.query('alter table public.document_publication_asset_chunks rename to catalog_forbidden_asset_chunks');await db.query('alter table public.document_publication_assets rename to catalog_forbidden_source_assets');await db.query('alter table public.elasticsearch_lexical_chunks rename to catalog_forbidden_lexical_chunks');const page=await readPublicationCatalogPage(app,{scope,pageSize:200});assert.equal(page.documents.length,200);}finally{await db.query('rollback');await app.query('set statement_timeout=15000');}
  report.stage='generic-plan-deep-index';await db.query('analyze public.document_assets');await db.query('analyze public.document_publication_heads');await db.query('analyze public.document_publication_attempts');await db.query('analyze public.document_publication_provider_seals');await db.query('analyze public.elasticsearch_publication_operations');
  const sql=await readFile('db/postgres/migrations/0037_publication_catalog.sql','utf8');let inner=sql.replaceAll('\r\n','\n').match(/return query\n([\s\S]*?)\nend \$\$;/)[1];for(const [key,value]of Object.entries({p_tenant:'$1',p_corpus:'$2',p_trust:'$3::text[]',p_limit:'$4::integer',p_after:'$5::uuid',p_include_inactive:'$6::boolean'}))inner=inner.replaceAll(new RegExp('\\b'+key+'\\b','g'),value);
  await db.query('set plan_cache_mode=force_generic_plan');await db.query('prepare catalog_deep_page(text,text,text[],integer,uuid,boolean) as '+inner);
  const literal=value=>"'"+value.replaceAll("'","''")+"'";
  const plan=(await db.query(`explain(analyze,buffers,timing false,format json) execute catalog_deep_page(${literal(scope.tenantId)},${literal(scope.corpusId)},array['external'],50,${literal(fixtures[899].id)}::uuid,false)`)).rows[0]['QUERY PLAN'];
  const indexes=[];function nodes(node){if(!node||typeof node!=='object')return;if(node['Relation Name']==='document_assets'&&node['Index Cond'])indexes.push({name:node['Index Name'],condition:node['Index Cond'],rows:node['Actual Rows'],filtered:node['Rows Removed by Filter']??0});for(const child of node.Plans??[])nodes(child);}nodes(plan[0].Plan);
  assert.ok(indexes.some(index=>/ROW\(tenant_id, corpus_id, id\) >= ROW\(\$1, \$2, COALESCE\(\$5/.test(index.condition)&&index.condition.includes('tenant_id = $1')&&index.condition.includes('corpus_id = $2')));report.genericPlanIndexes=indexes;
  await db.query('deallocate catalog_deep_page');await db.query('reset plan_cache_mode');
  report.stage='revoked-function-execution';await db.query(`revoke execute on function public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean) from "${appRole}"`);await assert.rejects(readPublicationCatalogPage(app,{scope}),error=>error.status===503&&error.cause?.code==='42501');
  report.verified={documents1000:true,freshCorpusEmptyStatisticsSafe:true,uuidKeysetNoDuplicates:true,rawSentinel201:true,cursorContextBound:true,trustAndScopeIsolation:true,liveConcurrentInsertDelete:true,nullableSummaries:true,identityImmutable:true,leastPrivilege:true,contentTablesInaccessible:true,noContentTableReadUnderExclusiveLocks:true,deepGenericIndexBound:true,revokedExecutionFailsClosed:true};report.documentCount=listed.documents.length;report.pages=listed.pages;report.status='passed';passed=true;
 }catch(error){report.status='failed';report.error={name:error.name,message:error.message,code:error.code,cause:error.cause?{name:error.cause.name,message:error.cause.message,code:error.cause.code}:null};throw error;}
 finally{
  await Promise.allSettled([app?.end(),db?.end()]);
  if(passed){const inspect=JSON.parse(docker('inspect',containerId))[0];assert.equal(inspect.Id,containerId);assert.equal(inspect.Name,'/'+containerName);assert.equal(inspect.Config.Image,'postgres:17-bookworm');assert.deepEqual(inspect.HostConfig.Tmpfs,{'/var/lib/postgresql/data':'rw,size=512m'});assert.equal(inspect.Mounts.filter(m=>m.Type==='volume'||m.Type==='bind').length,0);docker('stop',containerId);await unlink(envPath);report.containerRemoved=true;report.testCredentialsDestroyed=true;}
  await writeFile(reportPath,JSON.stringify(report,null,2),{mode:0o600});process.stdout.write(JSON.stringify({catalogDrill:report.status,reportPath})+'\n');
 }
});
