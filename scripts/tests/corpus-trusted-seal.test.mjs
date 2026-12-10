import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('trusted corpus seals use independent coordinator authority and immutable bounded history',async()=>{
 const sql=await readFile(new URL('../../db/postgres/migrations/0042_corpus_trusted_seals.sql',import.meta.url),'utf8');
 for(const table of ['corpus_trusted_seal_attempts','corpus_provider_trusted_seals','corpus_trusted_seal_events'])assert.match(sql,new RegExp('create table public\\.'+table));
 assert.match(sql,/create function public\.rag_corpus_trusted_seal\(/);
 assert.match(sql,/create function public\.rag_read_corpus_trusted_seal\(/);
 assert.match(sql,/security definer set search_path=pg_catalog/);
 assert.match(sql,/unknown_recorded/);assert.match(sql,/between 1 and 128/);
 assert.match(sql,/rag_assert_corpus_build_current/);assert.match(sql,/lease_expires_at<=clock_timestamp\(\)/);
 assert.match(sql,/milvus-corpus-auth-fenced-strong\/v1/);assert.match(sql,/elasticsearch-corpus-auth-write-block-pit\/v1/);
 assert.doesNotMatch(sql,/update public\.corpus_provider_operations set sealed=true/i);
 assert.doesNotMatch(sql,/grant execute|grant .* to public/i);
});
