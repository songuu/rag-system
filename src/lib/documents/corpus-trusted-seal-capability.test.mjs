import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {assertCorpusTrustedSealCoordinatorPostgresCapability}=await import('./corpus-trusted-seal-capability.ts');

test('seal coordinator admits only its two protocols and rejects broad or malformed role profiles',async()=>{
 let captured;
 await assertCorpusTrustedSealCoordinatorPostgresCapability({async query(sql,values){captured={sql,values};return{rows:[{ready:true}]};}});
 assert.equal(captured.values[0],null);assert.equal(captured.values[1].length,2);
 assert.ok(captured.values[1].includes('public.rag_corpus_trusted_seal(uuid,text,text,uuid,bigint,integer,uuid,text,jsonb)'));
 assert.ok(captured.values[1].includes('public.rag_read_corpus_trusted_seal(uuid,text,text,bigint,integer)'));
 assert.match(captured.sql,/current_user\s*=\s*session_user/);assert.match(captured.sql,/has_any_column_privilege/);
 assert.match(captured.sql,/corpus_trusted_seal_attempts/);assert.match(captured.sql,/corpus_provider_trusted_seals/);assert.match(captured.sql,/corpus_trusted_seal_events/);
 for(const rows of [[],[{ready:false}],[{ready:true},{ready:true}],[{ready:'true'}]])await assert.rejects(assertCorpusTrustedSealCoordinatorPostgresCapability({async query(){return{rows};}}),/capability/);
});
