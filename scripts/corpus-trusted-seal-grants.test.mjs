import test from 'node:test';
import assert from 'node:assert/strict';
const {grantCorpusTrustedSealCoordinatorRole}=await import('./migrate-postgres.mjs');
test('seal coordinator receives only two explicit EXEC grants without table or builder rights',async()=>{
 const calls=[];await grantCorpusTrustedSealCoordinatorRole({async query(sql,values){calls.push({sql,values});return{rows:sql.includes('as ready')?[{ready:true}]:[],rowCount:0};}},'seal_coordinator');
 assert.equal(calls.filter(c=>/^grant execute/i.test(c.sql)).length,2);
 assert.equal(calls.some(c=>/^grant.*(select|insert|update|delete|all privileges)/i.test(c.sql)),false);
 assert.equal(calls.some(c=>/^grant execute.*(corpus_provider_dispatch|corpus_build|attest_publication)/i.test(c.sql)),false);
 assert.equal(calls.at(-1).sql,'commit');
});
test('malformed or overprivileged coordinator cannot commit provisioning',async()=>{
 let touched=false;await assert.rejects(grantCorpusTrustedSealCoordinatorRole({async query(){touched=true;}},'bad;role'),/identifier/);assert.equal(touched,false);
 const calls=[];await assert.rejects(grantCorpusTrustedSealCoordinatorRole({async query(sql){calls.push(sql);return{rows:sql.includes('as ready')?[{ready:false}]:[],rowCount:0};}},'seal_coordinator'),/capability|isolated/);assert.equal(calls.at(-1),'rollback');
});
