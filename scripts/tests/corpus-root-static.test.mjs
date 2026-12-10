import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
test('0043 declares private closed corpus root CAS and shared pin authority',async()=>{
 const sql=await readFile(new URL('../../db/postgres/migrations/0043_corpus_root_cas.sql',import.meta.url),'utf8');
 for(const name of ['corpus_publication_heads','corpus_publication_operations','corpus_publication_roots','corpus_publication_root_members','corpus_publication_root_shards','corpus_publication_reader_pins'])assert.match(sql,new RegExp('create table public\\.'+name+' \\('));
 for(const name of ['rag_read_corpus_publication_head','rag_prepare_corpus_publication','rag_commit_corpus_publication','rag_read_corpus_publication','rag_read_corpus_root_view','rag_acquire_corpus_reader_pin','rag_read_corpus_reader_pin','rag_finish_corpus_reader_pin'])assert.match(sql,new RegExp('create function public\\.'+name+'\\('));
 assert.match(sql,/sealResourceEpoch/);assert.match(sql,/resourceEpoch/);assert.match(sql,/corpus-root\/resources\/v1/);assert.match(sql,/for update nowait/i);
});
