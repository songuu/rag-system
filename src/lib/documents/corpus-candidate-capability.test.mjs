import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {assertCorpusCandidateReaderPostgresCapability}=await import('./corpus-candidate-capability.ts');
test('candidate reader checks its connected identity and only the five candidate ports',async()=>{
 let request;
 await assertCorpusCandidateReaderPostgresCapability({async query(sql,values){request={sql,values};return{rows:[{ready:true}]};}});
 assert.equal(request.values[0],null);assert.equal(request.values[1].length,5);
 assert.ok(request.values[1].every(s=>s.includes('corpus_candidate')));
 assert.ok(request.values[2].includes('public.rag_assert_corpus_candidate_snapshot(uuid,text,text)'));
 for(const rule of [/current_user\s*=\s*session_user/,/has_any_column_privilege/,/has_sequence_privilege/,/corpus_candidate_reader_pins/,/rolbypassrls/])assert.match(request.sql,rule);
});
test('candidate reader fails closed on malformed or broad profile responses',async()=>{
 for(const rows of [[],[{ready:false}],[{ready:'true'}],[{ready:true},{ready:true}]])await assert.rejects(assertCorpusCandidateReaderPostgresCapability({async query(){return{rows};}}),/capability/);
});
