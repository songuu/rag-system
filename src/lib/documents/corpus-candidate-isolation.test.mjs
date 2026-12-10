import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {assertCorpusBuildOperatorPostgresCapability}=await import('./corpus-build-capability.ts');
const {assertCorpusSharedReaderPostgresCapability}=await import('./corpus-root-capability.ts');
const {assertPublicationReaderPostgresCapability}=await import('./publication-reader-capability.ts');
const {PUBLISHER_CAPABILITY_SQL}=await import('./publication-publisher-capability.ts');

test('old operator and reader roles deny the candidate protocol without expanding their ports',async()=>{
 const calls=[];const client={async query(sql,values){calls.push({sql,values});return{rows:[{ready:true}]};}};
 await assertCorpusBuildOperatorPostgresCapability(client);await assertCorpusSharedReaderPostgresCapability(client);await assertPublicationReaderPostgresCapability(client);
 assert.equal(calls[0].values[1].length,11);assert.equal(calls[1].values[1].length,4);assert.equal(calls[2].values[0].length,4);
 assert.ok(calls[0].values[2].includes('public.rag_assert_corpus_candidate_snapshot(uuid,text,text)'));
 assert.ok(calls[1].values[2].includes('public.rag_corpus_candidate_view(text,text,jsonb,text[])'));
 assert.match(calls[0].sql,/corpus_candidate_reader_pins/);
 for(const name of ['corpus_candidate_reader_pins','rag_read_corpus_candidate_chunks','rag_corpus_candidate_reader_pin_receipt'])assert.ok(calls[2].sql.includes(name),name);
 assert.match(PUBLISHER_CAPABILITY_SQL,/public\.corpus_candidate_reader_pins/);
 const forbidden=PUBLISHER_CAPABILITY_SQL.slice(PUBLISHER_CAPABILITY_SQL.indexOf('forbidden(signature)'));
 for(const name of ['rag_assert_corpus_candidate_snapshot','rag_corpus_candidate_view','rag_corpus_candidate_reader_pin_receipt','rag_keep_corpus_candidate_reader_pin'])assert.ok(forbidden.includes(name),name+' must be explicitly forbidden even as an invoker/trigger helper');
});
