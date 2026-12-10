import assert from 'node:assert/strict';
import test from 'node:test';
import {grantRetrievalRecordCleanerRole,RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL,main} from './retrieval-record-cleaner-grants.mjs';
import {grantApplicationRole,grantDirectReadonlyRole} from './migrate-postgres.mjs';
test('metadata cleaner receives only id/expiry SELECT and metadata DELETE, never UPDATE',async()=>{const calls=[];await grantRetrievalRecordCleanerRole({async query(sql,values){calls.push({sql,values});return{rows:sql.includes('as ready')?[{ready:true}]:[],rowCount:0};}},'records_cleaner');const grants=calls.filter(c=>/^grant/i.test(c.sql)).map(c=>c.sql);assert.equal(grants.length,3);assert.ok(grants.some(s=>/grant select \(execution_id, expires_at\)/i.test(s)));assert.ok(grants.some(s=>/grant delete on table public\.retrieval_records/i.test(s)));assert.ok(grants.every(s=>!/^grant.*(update|truncate|all privileges)/i.test(s)));assert.equal(calls.at(-1).sql,'commit');assert.match(RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL,/has_column_privilege/);assert.match(RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL,/rolbypassrls/);assert.match(RETRIEVAL_RECORD_CLEANER_CAPABILITY_SQL,/pg_auth_members/);});
test('unsafe role or extra inherited/column privilege fails closed',async()=>{let touched=false;await assert.rejects(grantRetrievalRecordCleanerRole({async query(){touched=true;}},'bad;role'),/identifier/);assert.equal(touched,false);const calls=[];await assert.rejects(grantRetrievalRecordCleanerRole({async query(sql){calls.push(sql);return{rows:sql.includes('as ready')?[{ready:false}]:[],rowCount:0};}},'records_cleaner'),/isolated/);assert.equal(calls.at(-1),'rollback');});
test('grant CLI defaults to a concrete preview without database access',async()=>{const result=await main(['--role','records_cleaner'],{});assert.equal(result.preview,true);assert.equal(result.role,'records_cleaner');await assert.rejects(main(['--role','records_cleaner','--execute'],{}),/OPERATOR_DATABASE_URL/);await assert.rejects(main(['--role','records_cleaner','--extra'],{}),/arguments/);});
test('operator grant CLI refuses connection-string TLS overrides before creating a client',async()=>{
  for(const key of ['sslmode','ssl','sslcert','sslkey','sslrootcert'])await assert.rejects(main(['--role','records_cleaner','--execute'],{
    POSTGRES_SSL_MODE:'verify-full',RAG_RETRIEVAL_RECORD_CLEANER_OPERATOR_DATABASE_URL:'postgresql://fixture@unavailable.invalid/test?'+key+'=disable',
  }),/SSL parameters/);
});
test('application grants use explicit metadata columns and direct readers are revoked',async()=>{for(const [grant,app]of[[grantApplicationRole,true],[grantDirectReadonlyRole,false]]){const calls=[];await grant({async query(sql){calls.push(sql);return{rows:sql.includes('as ready')?[{ready:true}]:[],rowCount:0};}},app?'records_app':'records_reader');const metadataGrants=calls.filter(sql=>/^grant/i.test(sql)&&sql.includes('public.retrieval_records'));assert.equal(metadataGrants.length,app?3:0);assert.ok(calls.some(sql=>/^revoke all privileges \(execution_id/.test(sql)));assert.ok(metadataGrants.every(sql=>!/^grant (all|update|truncate)/i.test(sql)));assert.ok(!metadataGrants.some(sql=>/^grant insert.*recorded_at/i.test(sql)));}});

test('new eval run column is revoked from readers/cleaner and explicitly granted only to the application',async()=>{
 for(const [grant,role]of[[grantApplicationRole,'records_app'],[grantDirectReadonlyRole,'records_reader'],[grantRetrievalRecordCleanerRole,'records_cleaner']]){
  const calls=[];await grant({async query(sql){calls.push(sql);return{rows:sql.includes('as ready')?[{ready:true}]:[],rowCount:0};}},role);
  assert.ok(calls.some(sql=>/^revoke all privileges \(/.test(sql)&&sql.includes('eval_run_id')&&sql.includes('public.retrieval_records')));
  const grants=calls.filter(sql=>/^grant/.test(sql)&&sql.includes('public.retrieval_records')&&sql.includes('eval_run_id'));
  assert.equal(grants.length,role==='records_app'?2:0);
 }
});
