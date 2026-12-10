import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {readFile,lstat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {registerHooks} from 'node:module';
import pg from 'pg';
import {loadMigrations,runMigrationSession} from '../migrate-postgres.mjs';
import {withCorpusProviderDispatchFixture} from './corpus-provider-dispatch-fixture.mjs';
import {seedPreparedFeedFixture} from './corpus-prepared-feed-fixture.mjs';

registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
 if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;
}}});
const enabled=process.env.T08_CORPUS_SNAPSHOT_CACHE_ALLOW_LOCAL_DRILL==='1';
const entry='public.rag_corpus_build_snapshot(text,text,jsonb)',hash=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const migrationName='0048_corpus_snapshot_manifest_cache.sql';
const protectedTables=['document_publication_provider_seals','document_publication_asset_chunks','document_publication_assets',
 'document_publication_attempts','document_publication_receipts','elasticsearch_publication_operations'];
async function sourceHashes(migrations){
 const names=[path.relative(process.cwd(),fileURLToPath(import.meta.url)),
  'scripts/tests/corpus-provider-dispatch-fixture.mjs','scripts/tests/corpus-prepared-feed-fixture.mjs',
  'scripts/tests/corpus-prepared-feed-cleanup.mjs','src/lib/documents/test-fixtures/corpus-build-fixture.mjs','scripts/migrate-postgres.mjs',
  'db/postgres/bootstrap.sql',...migrations.map(item=>'db/postgres/migrations/'+item.filename)];
 const result={};
 for(const name of names.sort()){
  const filename=path.resolve(name);assert.equal((await lstat(filename)).isSymbolicLink(),false);
  result[name.replaceAll('\\','/')]=createHash('sha256').update(await readFile(filename)).digest('hex');
 }
 return result;
}
async function inspectFunction(client){
 const attributes=(await client.query(`select p.oid::text oid,p.proowner::text owner,p.prosecdef,p.provolatile,p.proisstrict,p.proparallel,p.proconfig,
  p.pronargs,p.proretset,p.prorettype::regtype::text return_type,l.lanname language
  from pg_proc p join pg_language l on l.oid=p.prolang where p.oid=to_regprocedure($1)`,[entry])).rows[0];
 assert.ok(attributes);
 const acl=(await client.query(`select a.grantor::text,a.grantee::text,a.privilege_type,a.is_grantable
  from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
  where p.oid=to_regprocedure($1) order by a.grantor,a.grantee,a.privilege_type,a.is_grantable`,[entry])).rows;
 return {attributes,acl};
}
async function setVector(client,scope,documentId,kind){
 const key=[scope.tenantId,scope.corpusId,documentId];
 const payload=(await client.query(`select payload from document_publication_asset_chunks
  where(tenant_id,corpus_id,document_id,chunk_index)=($1,$2,$3,0)`,key)).rows[0].payload;
 const bytes=Buffer.from(payload.embeddingBase64,'base64');
 bytes.writeUInt32LE({negativeZero:0x80000000,positiveInfinity:0x7f800000,negativeInfinity:0xff800000,nan:0x7fc00001}[kind],0);
 const descriptor=JSON.parse(payload.descriptorJson);descriptor.embeddingDigest=hash(bytes);
 payload.embeddingBase64=bytes.toString('base64');payload.descriptorJson=JSON.stringify(descriptor);
 const descriptorDigest=hash(payload.descriptorJson);
 await client.query(`update document_publication_asset_chunks set payload=$4::jsonb
  where(tenant_id,corpus_id,document_id,chunk_index)=($1,$2,$3,0)`,[...key,JSON.stringify(payload)]);
 const root=JSON.parse((await client.query(`select manifest_json from document_publication_assets
  where(tenant_id,corpus_id,document_id)=($1,$2,$3)`,key)).rows[0].manifest_json);
 root.chunks[0].descriptorDigest=descriptorDigest;const manifestJson=JSON.stringify(root),manifestDigest=hash(manifestJson);
 await client.query(`update document_publication_assets set manifest_json=$4,manifest_digest=$5
  where(tenant_id,corpus_id,document_id)=($1,$2,$3)`,[...key,manifestJson,manifestDigest]);
 for(const table of ['document_publication_attempts','document_publication_receipts','elasticsearch_publication_operations'])
  await client.query(`update public.${table} set manifest_digest=$4 where(tenant_id,corpus_id,document_id)=($1,$2,$3)`,[...key,manifestDigest]);
 const seals=(await client.query(`select provider,provider_manifest_json from document_publication_provider_seals
  where(tenant_id,corpus_id,document_id)=($1,$2,$3)`,key)).rows;
 for(const seal of seals){const provider=JSON.parse(seal.provider_manifest_json);provider[0].descriptorDigest=descriptorDigest;const json=JSON.stringify(provider);
  await client.query(`update document_publication_provider_seals set manifest_digest=$5,provider_manifest_json=$6,provider_manifest_digest=$7
   where(tenant_id,corpus_id,document_id,provider)=($1,$2,$3,$4)`,[...key,seal.provider,manifestDigest,json,hash(json)]);
 }
}
async function corruptionResults(client,scope,snapshot){
 const key=[scope.tenantId,scope.corpusId,'A-three-chunks'],badDigest='sha256:'+'f'.repeat(64);
 const mutations=[
  ['rawSha',async()=>client.query(`update document_publication_provider_seals set provider_manifest_json=provider_manifest_json||' '
   where(tenant_id,corpus_id,document_id,provider)=($1,$2,$3,'milvus')`,key)],
  ['nonArray',async()=>client.query(`update document_publication_provider_seals set provider_manifest_json='{}',
   provider_manifest_digest='sha256:'||encode(sha256(convert_to('{}','UTF8')),'hex')
   where(tenant_id,corpus_id,document_id,provider)=($1,$2,$3,'milvus')`,key)],
  ['wrongCount',async()=>{const seal=(await client.query(`select provider_manifest_json from document_publication_provider_seals
   where(tenant_id,corpus_id,document_id,provider)=($1,$2,$3,'elasticsearch')`,key)).rows[0];const rows=JSON.parse(seal.provider_manifest_json);rows.pop();const json=JSON.stringify(rows);
   await client.query(`update document_publication_provider_seals set provider_manifest_json=$4,provider_manifest_digest=$5
    where(tenant_id,corpus_id,document_id,provider)=($1,$2,$3,'elasticsearch')`,[...key,json,hash(json)]);}],
  ...[0,2].map(index=>['descriptor'+index,async()=>{const seal=(await client.query(`select provider_manifest_json from document_publication_provider_seals
   where(tenant_id,corpus_id,document_id,provider)=($1,$2,$3,'milvus')`,key)).rows[0];const rows=JSON.parse(seal.provider_manifest_json);rows[index].descriptorDigest=badDigest;const json=JSON.stringify(rows);
   await client.query(`update document_publication_provider_seals set provider_manifest_json=$4,provider_manifest_digest=$5
    where(tenant_id,corpus_id,document_id,provider)=($1,$2,$3,'milvus')`,[...key,json,hash(json)]);}]),
  ...['positiveInfinity','negativeInfinity','nan','negativeZero'].map(kind=>[kind,()=>setVector(client,scope,key[2],kind)]),
 ];
 const results={};
 for(const[name,mutate]of mutations){
  await client.query('begin');
  try{
   // Deliberately forge only this isolated transaction's immutable facts. The
   // production owner/trigger boundaries remain part of the outer PG matrix.
   for(const table of protectedTables)await client.query(`alter table public.${table} disable trigger user`);
   await mutate();
   if(name==='negativeZero'){results[name]=await snapshot();assert.equal(results[name].chunkCount,10);}
   else await assert.rejects(snapshot(),error=>{
    assert.equal(error.code,'P0038');if(['positiveInfinity','negativeInfinity','nan'].includes(name))assert.equal(error.message,'non-finite prepared vector');
    results[name]=error.code;return true;
   });
  }finally{await client.query('rollback');}
 }
 return results;
}

test('0048 snapshot manifest caching preserves47 output authority and rejection semantics',
 {skip:!enabled,timeout:240000},async()=>{
 const migrations=await loadMigrations(),upgrade=migrations.find(item=>item.filename===migrationName);
 assert.ok(upgrade,'0048 snapshot cache migration is required');
 const legacy=migrations.filter(item=>item.version<'0048'),through48=migrations.filter(item=>item.version<='0048');
 assert.equal(legacy.length,47);assert.equal(through48.length,48);
 await withCorpusProviderDispatchFixture(async ctx=>{
  const beforeSource=await sourceHashes(through48),suffix=randomBytes(6).toString('hex'),database='snapshot_upgrade_'+suffix;
  await ctx.db.query(`create database "${database}"`);const client=new pg.Client({...ctx.options,database});ctx.addClient(client);client.on('error',()=>{});await client.connect();
  const initial=await runMigrationSession(client,{migrations:legacy,appRole:ctx.appRole});assert.equal(initial.applied.length,47);
  const scope={tenantId:'snapshot-t-'+suffix,corpusId:'snapshot-c-'+suffix};
  for(const[documentId,chunks]of [['A-three-chunks',3],['Z-seven-chunks',7]])await seedPreparedFeedFixture(client,{scope,documentId,chunks,metadataFields:[],documentMetadata:{},contentFactory:index=>documentId+' chunk '+index+' 中文😀'});
  const knowledge=(await client.query('select rag_corpus_build_configuration($1,$2) result',[scope.tenantId,scope.corpusId])).rows[0].result;
  const snapshot=()=>client.query('select rag_corpus_build_snapshot($1,$2,$3::jsonb) result',[scope.tenantId,scope.corpusId,JSON.stringify(knowledge)]).then(result=>result.rows[0].result);
  const grantor='snapshot_grantor_'+suffix,leaf='snapshot_leaf_'+suffix;
  await client.query(`create role "${grantor}" nologin`);await client.query(`create role "${leaf}" nologin`);
  await client.query(`grant execute on function ${entry} to "${grantor}" with grant option`);await client.query(`set role "${grantor}"`);
  try{await client.query(`grant execute on function ${entry} to "${leaf}"`);}finally{await client.query('reset role');}
  const authorityBefore=await inspectFunction(client),snapshotBefore=await snapshot(),rejectedBefore=await corruptionResults(client,scope,snapshot);
  assert.equal(snapshotBefore.documentCount,2);assert.equal(snapshotBefore.chunkCount,10);assert.deepEqual(snapshotBefore.members.map(value=>value.chunkCount),[3,7]);
  assert.ok(authorityBefore.acl.some(value=>value.is_grantable));
  assert.ok(authorityBefore.acl.some(value=>value.grantor!==authorityBefore.attributes.owner));
  const applied=await runMigrationSession(client,{migrations:through48,appRole:ctx.appRole});assert.deepEqual(applied.applied,['0048']);
  assert.deepEqual(await inspectFunction(client),authorityBefore);
  const attributes=authorityBefore.attributes;assert.equal(attributes.prosecdef,false);assert.equal(attributes.provolatile,'v');assert.equal(attributes.proisstrict,false);assert.equal(attributes.proparallel,'u');
  assert.deepEqual(attributes.proconfig,['search_path=pg_catalog']);assert.equal(attributes.language,'plpgsql');assert.equal(attributes.return_type,'jsonb');assert.equal(attributes.pronargs,3);assert.equal(attributes.proretset,false);
  assert.deepEqual(await snapshot(),snapshotBefore);assert.deepEqual(await corruptionResults(client,scope,snapshot),rejectedBefore);
  for(const role of [ctx.appRole])assert.equal((await client.query('select has_function_privilege($1,to_regprocedure($2),\'EXECUTE\') allowed',[role,entry])).rows[0].allowed,false);
  assert.equal(authorityBefore.acl.some(value=>value.grantee==='0'&&value.privilege_type==='EXECUTE'),false);
  const afterSecondApply=await runMigrationSession(client,{migrations:through48});assert.deepEqual(afterSecondApply.applied,[]);
  assert.deepEqual(await inspectFunction(client),authorityBefore);assert.deepEqual(await snapshot(),snapshotBefore);
  const afterSource=await sourceHashes(through48);assert.deepEqual(afterSource,beforeSource);
  ctx.report.profile='t08-corpus-snapshot-cache-pg/v1';ctx.report.schemaVersion='0048';ctx.report.sourceFilesBefore=beforeSource;ctx.report.sourceFilesAfter=afterSource;ctx.report.sourceStable=true;
  ctx.report.snapshotDigest=hash(JSON.stringify(snapshotBefore));ctx.report.corruptionCodes=Object.fromEntries(Object.entries(rejectedBefore).filter(([name])=>name!=='negativeZero'));
  ctx.report.verified={upgradeAppliedOnce:true,completeSnapshotAndDigestsEqual:true,multiDocumentCachesRefreshed:true,functionOidOwnerAndAclPreserved:true,
   functionAttributesPreserved:true,legacyGrantorChainPreserved:true,publicAndApplicationHelperDenied:true,rawManifestShaDriftRejected:true,
   providerShapeAndCountsRejected:true,firstAndLastDescriptorDriftRejected:true,nonFiniteVectorsRejected:true,negativeZeroPreserved:true,
   repeatMigrationIdempotent:true,sourceStable:true,providerCallsZero:true};
 },{chunks:1,metadataFields:[]});
});
