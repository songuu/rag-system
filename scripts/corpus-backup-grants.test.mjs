import test from 'node:test';
import assert from 'node:assert/strict';
import {grantCorpusBackupRole} from './migrate-postgres.mjs';
test('backup provisioning grants only three functions and rejects grant drift transactionally',async()=>{
 const calls=[];await grantCorpusBackupRole({async query(sql,values){calls.push({sql,values});return {rows:sql.includes('as ready')?[{ready:true}]:[]};}},'backup_private');
 assert.equal(calls.filter(c=>/^grant execute/i.test(c.sql)).length,3);
 assert.equal(calls.some(c=>/^grant.*(select|insert|update|delete|all privileges)/i.test(c.sql)),false);
 assert.equal(calls.at(-1).sql,'commit');
 let touched=false;await assert.rejects(grantCorpusBackupRole({async query(){touched=true;}},'bad;role'));assert.equal(touched,false);
 const denied=[];await assert.rejects(grantCorpusBackupRole({async query(sql){denied.push(sql);return {rows:sql.includes('as ready')?[{ready:false}]:[]};}},'backup_private'));assert.equal(denied.at(-1),'rollback');
});
