import test from 'node:test';
import assert from 'node:assert/strict';
import {grantCorpusRootPublisherRole,grantCorpusSharedReaderRole} from './migrate-postgres.mjs';

test('new root roles receive separate four-port grants and no table or legacy operator permissions',async()=>{
 for(const grant of [grantCorpusRootPublisherRole,grantCorpusSharedReaderRole]){
  const calls=[];
  await grant({async query(sql,values){calls.push({sql,values});return {rows:sql.includes('as ready')?[{ready:true}]:[],rowCount:0};}},'root_private');
  assert.equal(calls.filter(c=>/^grant execute/i.test(c.sql)).length,4);
  assert.equal(calls.some(c=>/^grant.*(select|insert|update|delete|all privileges)/i.test(c.sql)),false);
  assert.equal(calls.some(c=>/^grant execute.*(corpus_provider_dispatch|attest_publication|corpus_trusted_seal\()/i.test(c.sql)),false);
  assert.equal(calls.at(-1).sql,'commit');
 }
});
test('unsafe role identifiers or broad capabilities rollback root provisioning',async()=>{
 for(const grant of [grantCorpusRootPublisherRole,grantCorpusSharedReaderRole]){
  let touched=false;await assert.rejects(grant({async query(){touched=true;}},'bad;role'),/identifier/);assert.equal(touched,false);
  const calls=[];await assert.rejects(grant({async query(sql){calls.push(sql);return{rows:sql.includes('as ready')?[{ready:false}]:[],rowCount:0};}},'root_private'),/capability|isolated/);
  assert.equal(calls.at(-1),'rollback');
 }
});
