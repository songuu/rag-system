import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('corpus provider dispatch migration separates immutable intent history from durable once-only commands',async()=>{
  const sql=await readFile(new URL('../../db/postgres/migrations/0041_corpus_provider_dispatch.sql',import.meta.url),'utf8');
  for(const table of ['corpus_provider_operations','corpus_provider_steps','corpus_provider_observations'])assert.match(sql,new RegExp('create table public\\.'+table));
  assert.match(sql,/rag_corpus_provider_dispatch\(/);assert.match(sql,/rag_read_corpus_provider_dispatch\(/);
  assert.match(sql,/pg_try_advisory_lock/);assert.match(sql,/backend_start/);
  assert.match(sql,/rag_assert_corpus_build_current/);assert.match(sql,/rag_assert_corpus_feed_headers/);
  assert.match(sql,/corpus-dispatch-source-batch\/v1/);assert.match(sql,/1048576/);
  assert.match(sql,/rag_publication_writer_fingerprint_before_corpus_dispatch/);
  assert.match(sql,/rag_insert_publication_resource_pin/);
  assert.doesNotMatch(sql,/update public\.corpus_shard_(attempts|intents)\b/i);
});
