import test from 'node:test';
import assert from 'node:assert/strict';
import {assertDocumentBackupInventory,assertDocumentBackupCoverage} from './rag-backup-coverage.mjs';

test('v1 rejects nonempty shared side effects, including pre-root writers without a resource ACK',()=>{
  for(const tableName of ['corpus_provider_operations','corpus_trusted_seal_attempts','corpus_provider_trusted_seals',
    'corpus_trusted_seal_events','corpus_publication_operations','corpus_publication_roots','corpus_backup_pins']){
    for(const name of [tableName,'public.'+tableName])assert.throws(()=>assertDocumentBackupInventory([{tableName:name,count:1}]),/shared.*v2/i);
  }
});

test('empty shared schema and preparation-only plans remain compatible with document v1',()=>{
  assert.doesNotThrow(()=>assertDocumentBackupInventory([{tableName:'corpus_publication_roots',count:0},
    {tableName:'corpus_build_requests',count:2},{tableName:'corpus_shard_intents',count:8},
    {tableName:'document_publication_heads',count:1},{tableName:'publication_resource_roots',count:1}]));
});

test('coverage database errors remain failures with their original diagnostic',async()=>{
  const error=Object.assign(new Error('coverage unavailable'),{code:'42501'});
  await assert.rejects(assertDocumentBackupCoverage({async query(){throw error;}}),e=>e===error);
});
