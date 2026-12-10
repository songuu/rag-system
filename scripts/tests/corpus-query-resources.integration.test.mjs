import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import pg from 'pg';
import {grantCorpusQueryReaderRole} from '../migrate-postgres.mjs';
import {CORPUS_BACKUP_FUNCTIONS} from '../../src/lib/documents/corpus-backup-protocol-sql.mjs';
import {withCorpusPrefilterFixture} from './corpus-prefilter-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const enabled=process.env.T08_CORPUS_QUERY_ALLOW_LOCAL_DRILL==='1';
test('query seventh entry binds original trusted resource identity and excludes all older roles',{skip:!enabled,timeout:240000},async()=>withCorpusPrefilterFixture(async ctx=>{
 const suffix=randomBytes(6).toString('hex'),role='query_reader_'+suffix,password=randomBytes(32).toString('hex');
 await ctx.db.query(`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);await grantCorpusQueryReaderRole(ctx.db,role);
 const reader=new pg.Client({...ctx.options,user:role,password});ctx.addClient(reader);await reader.connect();
 const {assertCorpusQueryReaderPostgresCapability}=await import('../../src/lib/documents/corpus-query-reader-capability.ts');await assertCorpusQueryReaderPostgresCapability(reader);
 const application=await import('../../src/lib/documents/publication-reader-capability.ts');
 const appPassword=randomBytes(32).toString('hex');await ctx.db.query(`alter role "${ctx.appRole}" login password '${appPassword}'`);
 const appReader=new pg.Client({...ctx.options,user:ctx.appRole,password:appPassword});ctx.addClient(appReader);await appReader.connect();
 const appProfiles=[application.assertPublicationReaderPostgresCapability,application.assertPublicationCatalogPostgresCapability,application.assertPublicationQueuePostgresCapability,application.assertPublicationGraphPostgresCapability,application.assertPublicationLifecyclePostgresCapability];
 for(const capability of appProfiles)await capability(appReader);
 for(const signature of CORPUS_BACKUP_FUNCTIONS){
  await ctx.db.query(`grant execute on function public.${signature} to "${ctx.appRole}"`);
  try{for(const capability of appProfiles)await assert.rejects(capability(appReader),/capability/);}
  finally{await ctx.db.query(`revoke execute on function public.${signature} from "${ctx.appRole}"`);}
 }
 for(const capability of appProfiles)await capability(appReader);
 await ctx.db.query(`grant execute on function public.rag_read_corpus_query_resource_proofs(uuid,uuid,text,text) to "${ctx.appRole}"`);
 try{for(const capability of appProfiles)await assert.rejects(capability(appReader),/capability/);}
 finally{await ctx.db.query(`revoke execute on function public.rag_read_corpus_query_resource_proofs(uuid,uuid,text,text) from "${ctx.appRole}"`);}
 for(const capability of appProfiles)await capability(appReader);
 await ctx.seedPublishedRoot();
 const {PostgresCorpusCandidateReaderStore,withCorpusCandidateReaderPin}=await import('../../src/lib/documents/corpus-candidate-read.ts');
 const {parseCorpusQueryResourceBinding}=await import('../../src/lib/documents/corpus-query-resources.ts');
 const store=new PostgresCorpusCandidateReaderStore(reader),view=await store.readView({scope:ctx.scope,actor:ctx.actor,trust:['external']});assert.ok(view);
 await withCorpusCandidateReaderPin({store,scope:ctx.scope,view},async work=>{
  const proof=await work.readResourceProofs();assert.equal(proof.resources.length,view.root.shards.length*2);
  for(const item of proof.resources){const binding=parseCorpusQueryResourceBinding(item);assert.equal(binding.tenantId,ctx.scope.tenantId);assert.equal(binding.indexFingerprint,view.root.indexFingerprint);assert.ok(binding.resourceId);}
  const mask=await work.readFilterMask({metadataFilter:[]});assert.equal(mask.documentIds.length,view.allowedDocumentCount);
  const name='rag_read_corpus_query_resource_proofs(uuid,uuid,text,text)';
  for(const other of [ctx.appRole,ctx.operatorRole,ctx.coordinatorRole,ctx.publisherRole,ctx.sharedReaderRole,ctx.candidateRole,ctx.filteredRole])assert.equal((await ctx.db.query("select has_function_privilege($1,to_regprocedure('public.'||$2),'execute') allowed",[other,name])).rows[0].allowed,false);
  await assert.rejects(reader.query('select * from corpus_provider_operations'),e=>e.code==='42501');
  await assert.rejects(reader.query('select rag_read_corpus_query_resource_proofs($1,$2,$3,$4)',[proof.pinId,randomUUID(),ctx.scope.tenantId,ctx.scope.corpusId]),e=>e.code==='P0002');
  const definition=(await ctx.db.query("select pg_get_functiondef(to_regprocedure('public.'||$1)) sql",[name])).rows[0].sql;
  assert.doesNotMatch(definition,/owner_token|service_token|password|rag_read_publication_view|source_identity_bytes/);
  const rights=(await ctx.db.query("select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prorettype<>'trigger'::regtype and has_function_privilege($1,p.oid,'execute') order by proname",[role])).rows;
  assert.equal(rights.length,7);
 });
 ctx.report.profile='t08-corpus-query-resources-pg/v1';ctx.report.verified={sevenEntryReader:true,originalTrustedBinding:true,secretPin:true,allOlderRolesUnchanged:true,applicationProfilesRejectQueryGrantDrift:true,applicationProfilesRejectBackupGrantDrift:true};
}));
