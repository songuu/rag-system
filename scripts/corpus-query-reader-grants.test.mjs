import test from 'node:test';
import assert from 'node:assert/strict';
import {grantCorpusQueryReaderRole} from './migrate-postgres.mjs';
test('query provisioning grants seven functions and no table or writer rights',async()=>{
 const calls=[];await grantCorpusQueryReaderRole({async query(sql,values){calls.push({sql,values});return {rows:sql.includes('as ready')?[{ready:true}]:[],rowCount:0};}},'query_private');
 const grants=calls.filter(c=>/^grant execute/i.test(c.sql));assert.equal(grants.length,7);assert.match(grants.at(-1).sql,/rag_read_corpus_query_resource_proofs/);
 assert.equal(calls.some(c=>/^grant.*(select|insert|update|delete|all privileges)/i.test(c.sql)),false);assert.equal(calls.at(-1).sql,'commit');
 let touched=false;await assert.rejects(grantCorpusQueryReaderRole({async query(){touched=true;}},'bad;role'));assert.equal(touched,false);
 const denied=[];await assert.rejects(grantCorpusQueryReaderRole({async query(sql){denied.push(sql);return {rows:sql.includes('as ready')?[{ready:false}]:[]};}},'query_private'));assert.equal(denied.at(-1),'rollback');
});
