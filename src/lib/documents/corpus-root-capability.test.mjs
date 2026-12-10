import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {assertCorpusRootPublisherPostgresCapability,assertCorpusSharedReaderPostgresCapability}=await import('./corpus-root-capability.ts');

test('root publisher and shared reader each require their own four isolated ports',async()=>{
 const selected=[];
 for(const admit of [assertCorpusRootPublisherPostgresCapability,assertCorpusSharedReaderPostgresCapability]){
  await admit({async query(sql,values){selected.push({sql,values});return {rows:[{ready:true}]};}});
 }
 assert.equal(selected.length,2);
 for(const {sql,values} of selected){
  assert.equal(values[0],null);assert.equal(values[1].length,4);assert.ok(values[2].length>=52);
  assert.match(sql,/current_user\s*=\s*session_user/);assert.match(sql,/has_any_column_privilege/);
  assert.match(sql,/corpus_publication_reader_pins/);assert.match(sql,/corpus_publication_operations/);
  assert.match(sql,/rolbypassrls/);assert.match(sql,/has_sequence_privilege/);
 }
 assert.equal(selected[0].values[1].some(s=>s.includes('acquire_corpus_reader_pin')),false);
 assert.equal(selected[1].values[1].some(s=>s.includes('commit_corpus_publication')),false);
 for(const admit of [assertCorpusRootPublisherPostgresCapability,assertCorpusSharedReaderPostgresCapability]){
  for(const rows of [[],[{ready:false}],[{ready:'true'}],[{ready:true},{ready:true}]])await assert.rejects(admit({async query(){return {rows};}}),/capability/);
 }
});
