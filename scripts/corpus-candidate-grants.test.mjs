import test from 'node:test';
import assert from 'node:assert/strict';
import * as migration from './migrate-postgres.mjs';

test('candidate provisioning is an explicit isolated five-port role',async()=>{
 assert.equal(typeof migration.grantCorpusCandidateReaderRole,'function');
 const calls=[];
 await migration.grantCorpusCandidateReaderRole({async query(sql,values){calls.push({sql,values});return{rows:sql.includes('as ready')?[{ready:true}]:[],rowCount:0};}},'candidate_private');
 const grants=calls.filter(c=>/^grant execute/i.test(c.sql));
 assert.equal(grants.length,5);
 assert.ok(grants.every(c=>/corpus_candidate/.test(c.sql)));
 assert.equal(calls.some(c=>/^grant.*(select|insert|update|delete|all privileges)/i.test(c.sql)),false);
 assert.equal(calls.at(-1).sql,'commit');
 assert.match(calls.find(c=>c.sql.includes('as ready')).sql,/corpus_candidate_reader_pins/);
});
test('candidate role rejects unsafe identifiers before SQL and rolls back failed admission',async()=>{
 assert.equal(typeof migration.grantCorpusCandidateReaderRole,'function');
 let touched=false;await assert.rejects(migration.grantCorpusCandidateReaderRole({async query(){touched=true;}},'bad;role'),/identifier/);assert.equal(touched,false);
 const calls=[];
 await assert.rejects(migration.grantCorpusCandidateReaderRole({async query(sql){calls.push(sql);return{rows:sql.includes('as ready')?[{ready:false}]:[],rowCount:0};}},'candidate_private'),/capability|isolated/);
 assert.equal(calls.at(-1),'rollback');
});
