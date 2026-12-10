import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {assertCorpusBackupPostgresCapability}=await import('./corpus-backup-capability.ts');
test('backup role admits exactly three isolated entries and requires its managed table',async()=>{
 let call;await assertCorpusBackupPostgresCapability({async query(sql,values){call={sql,values};return {rows:[{ready:true}]};}});
 assert.deepEqual(call.values[1],[
  'public.rag_acquire_corpus_backup_pin(uuid,uuid,text,text,jsonb)',
  'public.rag_read_corpus_backup_pin(uuid,uuid,text,text,boolean)',
  'public.rag_finish_corpus_backup_pin(uuid,uuid,text,text,boolean)',
 ]);
 for(const rule of [/current_user\s*=\s*session_user/,/has_any_column_privilege/,/has_sequence_privilege/,/corpus_backup_pins/])assert.match(call.sql,rule);
 assert.ok(call.values[2].includes('public.rag_reconcile_publication_resource_pin_before_corpus_backup_guard(uuid,text)'));
 for(const rows of [[],[{ready:false}],[{ready:'true'}],[{ready:true},{ready:true}]])await assert.rejects(assertCorpusBackupPostgresCapability({async query(){return {rows};}}));
});
