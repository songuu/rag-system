import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error?.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(`${specifier}.ts`,context);
  throw error;
}}});
const {assertPublicationReaderPostgresCapability,assertPublicationQueuePostgresCapability,assertPublicationGraphPostgresCapability,assertPublicationCatalogPostgresCapability}=await import('./publication-reader-capability.ts');

test('reader and queue profiles require only their exact fixed function sets',async()=>{
  const calls=[];const client={async query(sql,args){calls.push({sql,args});return {rows:[{ready:true}]};}};
  await assertPublicationReaderPostgresCapability(client);await assertPublicationQueuePostgresCapability(client);
  await assertPublicationGraphPostgresCapability(client);
  assert.deepEqual(calls[0].args[0],['public.rag_read_publication_view(text,text,text[])','public.rag_read_publication_source(text,text,text,bigint,bigint,uuid,text,text[],text)','public.rag_acquire_publication_reader_pin(uuid,text,text,jsonb,text[])','public.rag_finish_publication_reader_pin(uuid,text,text,boolean)']);
  assert.deepEqual(calls[1].args[0],['public.rag_enqueue_publication_request(uuid,text,text,text,text,bytea,bytea,jsonb)','public.rag_read_publication_request_state(uuid,text,text,text)','public.rag_read_publication_request_result(uuid,text,text,text)']);
  assert.deepEqual(calls[2].args[0],['public.rag_read_document_graph_view(text,text,text[])','public.rag_read_document_graph_snapshot(text,text,text,text[])']);
  assert.equal(calls.every(call=>call.sql.includes('has_any_column_privilege')&&call.sql.includes('pg_auth_members')&&call.sql.includes('rag_publish_document_generation')),true);
  for(const name of ['corpus_publication_heads','corpus_publication_reader_pins','rag_commit_corpus_publication','rag_acquire_corpus_reader_pin','rag_finish_publication_resource_pin_before_corpus_root_guard','rag_read_corpus_query_resource_proofs'])assert.ok(calls[0].sql.includes(name),name+' must remain forbidden');
});

test('missing capability or malformed verification fails closed',async()=>{
  for(const rows of [[],[{ready:false}],[{ready:true},{ready:true}],[{ready:'true'}]]){
    const client={async query(){return {rows};}};
    await assert.rejects(assertPublicationReaderPostgresCapability(client),/capability/);
    await assert.rejects(assertPublicationQueuePostgresCapability(client),/capability/);
    await assert.rejects(assertPublicationGraphPostgresCapability(client),/capability/);
  }
});

test('catalog authority requires the bounded summary reader, with no source/view privilege prerequisite',async()=>{
 let received;const client={async query(sql,args){received={sql,args};return{rows:[{ready:true}]};}};
 await assertPublicationCatalogPostgresCapability(client);
 assert.deepEqual(received.args[0],['public.rag_read_publication_catalog_page(text,text,text[],integer,uuid,boolean)']);
 await assert.rejects(assertPublicationCatalogPostgresCapability({async query(){return{rows:[{ready:false}]};}}),/capability/);
});

test('retry capability attests its narrow blocker and immutable receipt grants without publication or connector reads',async()=>{
 const {assertIngestionRetryPostgresCapability}=await import('./publication-reader-capability.ts');
 const calls=[];const client={async query(sql,args){calls.push({sql,args});return {rows:[{ready:true}]};}};
 await assertIngestionRetryPostgresCapability(client);
 assert.deepEqual(calls[0].args[0],['public.rag_ingestion_retry_blocked(text,text,uuid)']);
 const proof=calls[1];assert.match(proof.sql,/ingestion_manual_retries/);assert.match(proof.sql,/prosecdef/);
 assert.match(proof.sql,/prosrc/);assert.match(proof.sql,/proconfig/);assert.match(proof.sql,/aclexplode/);
 assert.match(proof.sql,/connector_document_binding_versions/);assert.match(proof.sql,/connector_document_binding_heads/);
 assert.match(proof.sql,/has_any_column_privilege/);assert.match(proof.sql,/pg_trigger/);
 assert.match(proof.sql,/t\.tgqual is null and t\.tgnargs=0/);
 assert.equal(proof.args.filter(value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)).length,2);
 for(const rows of [[],[{ready:false}],[{ready:'true'}],[{ready:true},{ready:true}]]){
  let call=0;await assert.rejects(assertIngestionRetryPostgresCapability({async query(){return{rows:++call===1?[{ready:true}]:rows};}}),/capability/);
 }
});

test('0051 binds scoped immutable lineage and both deployed helper bodies to the capability proof',async()=>{
 const {readFile}=await import('node:fs/promises');const {createHash}=await import('node:crypto');
 const sql=await readFile(new URL('../../../db/postgres/migrations/0051_ingestion_manual_retries.sql',import.meta.url),'utf8');
 const capability=await readFile(new URL('./publication-reader-capability.ts',import.meta.url),'utf8');
 assert.match(sql,/primary key\(tenant_id,corpus_id,retry_request_id\)/);
 assert.match(sql,/unique\(tenant_id,corpus_id,parent_request_id\)/);
 assert.match(sql,/create index publication_requests_ingestion_retry_document_idx\s+on public\.publication_requests using btree\s*\(tenant_id,corpus_id,document_id\)/);
 for(const name of ['parent_request_id','retry_request_id','root_request_id'])assert.ok(sql.includes(`foreign key(tenant_id,corpus_id,${name})`));
 assert.match(sql,/depth between 1 and 3/);assert.match(sql,/before insert or update or delete/);
 assert.match(sql,/q\.request_id=j\.id/);assert.match(sql,/b\.request_id=j\.request_id/);assert.match(sql,/v\.request_id=j\.request_id/);
 assert.match(sql,/child\.upload_id=parent\.upload_id/);assert.match(sql,/child\.knowledge_json is distinct from parent\.knowledge_json/);
 assert.match(sql,/predecessor\.depth\+1/);
 const functions=[...sql.matchAll(/create function public\.(\w+)[\s\S]*? as \$\$([\s\S]*?)\$\$;/g)];
 assert.equal(functions.length,2);
 for(const [,name,body] of functions){
  assert.ok(capability.includes(createHash('sha256').update(body).digest('hex')),name+' definition must be attested');
  assert.ok(sql.includes(`revoke all on function public.${name}(`));
 }
});
