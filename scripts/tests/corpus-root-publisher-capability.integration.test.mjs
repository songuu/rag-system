import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {registerHooks} from 'node:module';
import pg from 'pg';
import {withCorpusRootFixture} from './corpus-root-fixture.mjs';
import {CORPUS_CANDIDATE_READER_FUNCTIONS,CORPUS_CANDIDATE_PRIVATE_HELPERS} from '../../src/lib/documents/corpus-candidate-protocol-sql.mjs';

registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {assertPublisherPostgresCapability}=await import('../../src/lib/documents/publication-publisher-capability.ts');
const enabled=process.env.T08_CORPUS_ROOT_ALLOW_LOCAL_DRILL==='1';
// Keep the expected legacy protocol independent of the admission SQL under test.
const publisherFunctions=[
 'rag_begin_publication_claim(uuid,text,text[])',
 'rag_publish_publication_claim(uuid,bigint,bigint,uuid,text,text)',
 'rag_lock_knowledge_config(text,text,boolean)',
 'rag_lock_ingestion_authorization(text,text,text,text)',
 'rag_publication_control(text,text,text,text,jsonb)',
 'rag_stage_publication_asset(text,text,text,bigint,bigint,uuid,text,text,text,bytea,bytea,jsonb)',
 'rag_read_staged_publication_asset(text,text,text,bigint,bigint,uuid,text)',
 'rag_elasticsearch_publication_operation(text,text,text,text,jsonb)',
 'rag_record_publication_seal(text,text,text,bigint,bigint,uuid,text,text,text,text,text,text,text,text)',
 'rag_publish_document_generation(text,text,text,bigint,bigint,uuid,text,text)',
 'rag_prepare_publication_intent(uuid,text,text,text,text,text,text)',
 'rag_read_publication_intent(uuid,text,text,text)',
 'rag_read_publication_grant_identity(uuid)',
 'rag_record_publication_grant_event(uuid,text)',
 'rag_list_publication_intents(text,text,text,uuid,integer)',
 'rag_list_all_publication_intents(uuid,integer)',
 'rag_list_publication_grant_events(uuid,bigint,integer)',
 'rag_claim_publication_request(uuid)',
 'rag_inspect_publication_claim(uuid)',
 'rag_has_pending_publication()',
 'rag_list_publication_claims(uuid,integer)',
 'rag_reserve_document_graph(text,text,text,bigint,bigint,uuid,text,text,text)',
 'rag_record_document_graph_seal(text,text,text,bigint,bigint,uuid,text,text,text,text)',
 'rag_record_document_graph_seal(text,text,text,bigint,bigint,uuid,text,text,text,text,text)',
];
const rootTables=[
 'corpus_publication_heads','corpus_publication_operations','corpus_publication_roots',
 'corpus_publication_root_members','corpus_publication_root_shards','corpus_publication_reader_pins',
];

async function legacyPublisher(ctx){
 const role='root_legacy_publisher_'+randomBytes(6).toString('hex'),password=randomBytes(32).toString('hex'),quotedRole='"'+role+'"';
 await ctx.db.query(`create role ${quotedRole} login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);
 await ctx.db.query(`grant usage on schema public to ${quotedRole}`);
 for(const signature of publisherFunctions)await ctx.db.query(`grant execute on function public.${signature} to ${quotedRole}`);
 const publisher=new pg.Client({...ctx.options,user:role,password});ctx.addClient(publisher);await publisher.connect();
 return {publisher,quotedRole};
}

test('real legacy publisher admission rejects direct and PUBLIC raw corpus-root privileges',
 {skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
  const {db,report}=ctx,{publisher,quotedRole}=await legacyPublisher(ctx);
  await assertPublisherPostgresCapability(publisher);
  const published=await ctx.seedPublishedRoot(),view=await ctx.view();await ctx.acquire(view);
  for(const table of rootTables)await assert.rejects(publisher.query('select count(*) from public.'+table),error=>error.code==='42501');
  await assert.rejects(publisher.query('select rag_read_corpus_publication_head($1,$2,$3)',[ctx.scope.tenantId,ctx.scope.corpusId,ctx.actor]),error=>error.code==='42501');
  const probes=rootTables.map(table=>({
   label:'SELECT '+table,privilege:'select',table,
   async prove(){assert.ok(Number((await publisher.query('select count(*) n from public.'+table)).rows[0].n)>0);},
  }));
  probes.push({label:'SELECT(secret_hash)',privilege:'select(secret_hash)',table:'corpus_publication_reader_pins',async prove(){
   assert.equal((await publisher.query('select octet_length(secret_hash) n from public.corpus_publication_reader_pins')).rows[0].n,32);
   await assert.rejects(publisher.query('select actor_json from public.corpus_publication_reader_pins'),error=>error.code==='42501');
  }});
  probes.push({label:'UPDATE(visibility_epoch)',privilege:'update(visibility_epoch)',table:'corpus_publication_heads',async prove(){
   assert.ok((await publisher.query('update public.corpus_publication_heads set visibility_epoch=123456')).rowCount>0);
   const head=(await db.query('select visibility_epoch::text epoch from public.corpus_publication_heads where active_root_id=$1',[published.root.rootId])).rows[0];
   assert.equal(head.epoch,'123456');
  }});
  const missingDenials=[],checks=[];report.stage='legacy-publisher-raw-root-privileges';
  for(const [source,subject]of [['direct',quotedRole],['PUBLIC','public']])for(const probe of probes){
   await db.query(`grant ${probe.privilege} on public.${probe.table} to ${subject}`);
   try{
    await probe.prove();
    // Collect every failed denial so a red run proves the whole omitted inventory.
    try{await assert.rejects(assertPublisherPostgresCapability(publisher),/insufficiently isolated/);}
    catch(error){if(error.code!=='ERR_ASSERTION')throw error;missingDenials.push(source+' '+probe.label);}
   }finally{await db.query(`revoke ${probe.privilege} on public.${probe.table} from ${subject}`);}
   await assertPublisherPostgresCapability(publisher);checks.push(source+' '+probe.label);
  }
  assert.deepEqual(missingDenials,[],'legacy publisher admission accepted effective raw corpus-root privileges');
  report.verified={legacyPublisherBaseline:true,defaultRootTableAndEntryDenied:true,rawPrivilegeDenials:checks,revocationRestoresAdmission:true};
 },{chunks:1}));

test('real legacy publisher denies every candidate entry and invoker helper grant',
 {skip:!enabled,timeout:240000},async()=>withCorpusRootFixture(async ctx=>{
  const {db,report}=ctx,{publisher,quotedRole}=await legacyPublisher(ctx);
  report.profile='t08-candidate-legacy-role-pg/v1';
  await assertPublisherPostgresCapability(publisher);
  let checks=0;
  for(const subject of [quotedRole,'public'])for(const signature of [...CORPUS_CANDIDATE_READER_FUNCTIONS,...CORPUS_CANDIDATE_PRIVATE_HELPERS]){
   assert.equal((await publisher.query('select has_function_privilege(current_user,to_regprocedure($1),\'EXECUTE\') allowed',['public.'+signature])).rows[0].allowed,false);
   await db.query(`grant execute on function public.${signature} to ${subject}`);
   try{
    assert.equal((await publisher.query('select has_function_privilege(current_user,to_regprocedure($1),\'EXECUTE\') allowed',['public.'+signature])).rows[0].allowed,true);
    await assert.rejects(assertPublisherPostgresCapability(publisher),/insufficiently isolated/);
   }finally{await db.query(`revoke execute on function public.${signature} from ${subject}`);}
   await assertPublisherPostgresCapability(publisher);checks++;
  }
  report.verified.candidateFunctionsPrivate=true;report.verified.effectiveInvokerAndTriggerGrantsRejected=true;
  report.candidatePrivilegeChecks=checks;assert.equal(checks,18);
 },{chunks:1}));
