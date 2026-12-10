import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {assertCorpusQueryReaderPostgresCapability}=await import('./corpus-query-reader-capability.ts');
const {CORPUS_FILTERED_READER_FUNCTIONS}=await import('./corpus-prefilter-protocol-sql.mjs');
test('query reader has seven closed entries while filtered reader keeps six',async()=>{
 let call;await assertCorpusQueryReaderPostgresCapability({async query(sql,values){call={sql,values};return {rows:[{ready:true}]};}});
 assert.equal(CORPUS_FILTERED_READER_FUNCTIONS.length,6);assert.equal(call.values[1].length,7);
 assert.ok(call.values[1].includes('public.rag_read_corpus_query_resource_proofs(uuid,uuid,text,text)'));
 for(const rule of [/current_user\s*=\s*session_user/,/has_any_column_privilege/,/has_sequence_privilege/,/corpus_candidate_reader_pins/])assert.match(call.sql,rule);
 for(const rows of [[],[{ready:false}],[{ready:'true'}],[{ready:true},{ready:true}]])await assert.rejects(assertCorpusQueryReaderPostgresCapability({async query(){return {rows};}}));
});
