import test from 'node:test';
import assert from 'node:assert/strict';
const {grantCorpusBuildOperatorRole}=await import('./migrate-postgres.mjs');
test('dedicated corpus operator gets eleven private protocols and read-only config without widening application grants',async()=>{
 const calls=[];const client={async query(sql,values){calls.push({sql,values});return{rows:sql.includes('as ready')?[{ready:true}]:[],rowCount:0};}};
 await grantCorpusBuildOperatorRole(client,'corpus_operator');
 const sql=calls.map(c=>c.sql).join('\n');assert.equal(calls.filter(c=>/^grant execute/i.test(c.sql)).length,11);
 assert.match(sql,/grant execute on function public\.rag_corpus_provider_dispatch\(uuid,text,text,uuid,bigint,integer,text,uuid,text,jsonb\)/);
 assert.match(sql,/grant execute on function public\.rag_read_corpus_prepared_feed\(uuid,text,text,uuid,bigint,integer,integer,jsonb\)/);
 assert.match(sql,/grant execute on function public\.rag_prepare_corpus_shard_intents\(uuid,text,text,uuid,bigint\)/);
 assert.match(sql,/grant execute on function public\.rag_read_corpus_shard_intents\(uuid,text,text,bigint\)/);
 assert.match(sql,/knowledge_base_config_heads/);assert.match(sql,/grant select on table/);
 assert.equal(calls.some(c=>/^grant.*(insert|update|delete|all privileges)/i.test(c.sql)),false);
 assert.equal(calls.some(c=>/^grant.*publication_(?:control|seal)/i.test(c.sql)),false);
 assert.equal(calls.at(-1).sql,'commit');
});
test('unsafe roles and overprivileged admission fail before committing grants',async()=>{
 let touched=false;await assert.rejects(grantCorpusBuildOperatorRole({async query(){touched=true;}},'bad;role'),/identifier/);assert.equal(touched,false);
 const calls=[];await assert.rejects(grantCorpusBuildOperatorRole({async query(sql){calls.push(sql);return{rows:sql.includes('as ready')?[{ready:false}]:[],rowCount:0};}},'corpus_operator'),/capability|isolated/);assert.equal(calls.at(-1),'rollback');
});
