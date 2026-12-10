import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import vm from 'node:vm';

const source = readFileSync(new URL('./retrieval-record.ts', import.meta.url), 'utf8');
const exports = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  { exports, TextEncoder, TextDecoder, btoa, atob });
const { parseRetrievalRecord, parseRetrievalRecordPage, retrievalRecordsEnabled, encodeRetrievalRecordCursor, decodeRetrievalRecordCursor } = exports;
const id = '27d625ce-49a1-4d6e-8ce3-8a664d36f320';
const scope = { actorId: id, tenantId: 'tenant', corpusId: 'corpus' };
const record = () => ({ executionId: id, correlationRequestId: null, entrypoint: 'search', ...scope,
  configSource: null, configRevision: null, configDigest: null, indexFingerprint: null,
  startedAt: '2026-12-01T00:00:00.000Z', endedAt: '2026-12-01T00:00:00.001Z', elapsedMs: 0,
  terminal: 'failed', code: 'SEARCH_FAILED', resultCount: null, embeddingExecuted: false,
  stages: [{ name: 'dense', state: 'empty', elapsedMs: null, inputCount: 0, outputCount: 0 }] });

test('closed safe projection preserves explicit zero, null and false without accepting raw fields', () => {
  const parsed = parseRetrievalRecord(record());
  assert.equal(parsed.elapsedMs, 0); assert.equal(parsed.resultCount, null); assert.equal(parsed.embeddingExecuted, false);
  assert.equal(parsed.stages[0].inputCount, 0); assert.equal(parsed.stages[0].elapsedMs, null);
  assert.ok(Object.isFrozen(parsed)); assert.ok(Object.isFrozen(parsed.stages[0]));
  for (const key of ['query', 'question', 'queryHash', 'prompt', 'documentId', 'snippet', 'headers', 'trace', 'raw']) {
    assert.throws(() => parseRetrievalRecord({ ...record(), [key]: 'private' }));
  }
});
test('closed enums, config consistency, canonical time and six unique stages are enforced', () => {
  for (const patch of [{ code: 'database password' }, { terminal: 'succeeded' }, { resultCount: -1 }, { elapsedMs: NaN },
    { endedAt: '2026-11-30T00:00:00.000Z' }, { configSource: 'active' }, { startedAt: '2026-12-01' },
    { stages: Array.from({length: 7}, () => record().stages[0]) }, { stages: [record().stages[0], record().stages[0]] },
    { stages: [{ ...record().stages[0], candidates: ['secret'] }] }]) assert.throws(() => parseRetrievalRecord({...record(), ...patch}));
  const success = parseRetrievalRecord({...record(),terminal:'succeeded',code:'SEARCH_OK',resultCount:0});
  assert.equal(success.resultCount,0);
});
test('deployment profile fails closed outside explicit OIDC unified profile', () => {
  const env = { RAG_ACCESS_MODE: 'oidc', RAG_UNIFIED_PUBLICATION_MODE: 'active', RAG_RETRIEVAL_RECORDS_PROFILE: 'search-records/v1' };
  assert.equal(retrievalRecordsEnabled(env), true);
  for (const patch of [{RAG_ACCESS_MODE:'local-dev'},{RAG_UNIFIED_PUBLICATION_MODE:'off'},{RAG_RETRIEVAL_RECORDS_PROFILE:''}]) assert.equal(retrievalRecordsEnabled({...env,...patch}),false);
});
test('cursor is canonical and bound to current actor, scope and page size', () => {
  const cursor = encodeRetrievalRecordCursor(scope, 20, { endedAt: record().endedAt, executionId:id });
  assert.equal(decodeRetrievalRecordCursor(cursor,scope,20).executionId,id);
  for (const args of [[cursor,{...scope,actorId:'d4ad726b-2b9d-4a79-b5c9-6a33bbcc7298'},20],[cursor,scope,21],[cursor+'=',scope,20],['x'.repeat(1500),scope,20]]) {
    assert.throws(() => decodeRetrievalRecordCursor(...args));
  }
});
test('page validation rejects foreign rows, duplicates, inconsistent focus and unsorted pages', () => {
  const page = { records:[record()],nextCursor:null,hasMore:false,focus:null };
  assert.equal(parseRetrievalRecordPage(page,scope,20).records.length,1);
  assert.throws(()=>parseRetrievalRecordPage({...page,records:[{...record(),tenantId:'foreign'}]},scope,20));
  assert.throws(()=>parseRetrievalRecordPage({...page,records:[record(),record()]},scope,20));
  assert.throws(()=>parseRetrievalRecordPage({...page,hasMore:true},scope,20));
  assert.throws(()=>parseRetrievalRecordPage({...page,focus:{executionId:id,state:'not-observed'}},scope,20));
});

test('v2 explicitly enables three entrypoints while the original profile remains search-only', () => {
  const env = { RAG_ACCESS_MODE:'oidc', RAG_UNIFIED_PUBLICATION_MODE:'active', RAG_RETRIEVAL_RECORDS_PROFILE:'search-records/v1' };
  assert.equal(exports.retrievalRecordEntrypointEnabled(env, 'search'), true);
  for (const entrypoint of ['ask','eval']) assert.equal(exports.retrievalRecordEntrypointEnabled(env, entrypoint), false);
  const expanded = {...env,RAG_RETRIEVAL_RECORDS_PROFILE:'retrieval-records/v2'};
  assert.equal(retrievalRecordsEnabled(expanded), true);
  for (const entrypoint of ['search','ask','eval']) assert.equal(exports.retrievalRecordEntrypointEnabled(expanded, entrypoint), true);
  for (const patch of [{RAG_ACCESS_MODE:'local-dev'},{RAG_UNIFIED_PUBLICATION_MODE:'off'},{RAG_RETRIEVAL_RECORDS_PROFILE:'retrieval-records/v3'}]) {
    for (const entrypoint of ['search','ask','eval']) assert.equal(exports.retrievalRecordEntrypointEnabled({...expanded,...patch}, entrypoint), false);
  }
  assert.equal(exports.retrievalRecordEntrypointEnabled(expanded, 'raw-trace'), false);
});

test('Ask and eval use closed terminal codes, with a mandatory canonical eval run UUID only for eval', () => {
  const runId = '6e74f9a6-59e6-420d-bffc-56fbe6d4fe40';
  for (const entrypoint of ['ask','eval']) {
    const prefix = entrypoint.toUpperCase(), run = entrypoint === 'eval' ? {evalRunId:runId} : {};
    for (const [terminal,suffix] of [['succeeded','OK'],['failed','FAILED'],['timed-out','TIMEOUT'],['cancelled','CANCELLED']]) {
      const parsed = parseRetrievalRecord({...record(),...run,entrypoint,terminal,code:prefix+'_'+suffix,resultCount:terminal==='succeeded'?0:null});
      assert.equal(parsed.entrypoint,entrypoint);
      assert.equal(parsed.evalRunId,entrypoint==='eval'?runId:undefined);
      assert.ok(Object.isFrozen(parsed));
    }
    for (const patch of [{code:'SEARCH_FAILED'},{code:prefix+'_CONFIGURATION_UNAVAILABLE'},{terminal:'cancelled'},
      {evalRunId:'PRIVATE_RUN_LABEL'},{evalRunId:null},{evalRunId:runId.toUpperCase()}]) {
      if (entrypoint === 'ask' && patch.evalRunId === null) continue;
      assert.throws(()=>parseRetrievalRecord({...record(),...run,entrypoint,code:prefix+'_FAILED',...patch}));
    }
  }
  assert.throws(()=>parseRetrievalRecord({...record(),entrypoint:'eval',code:'EVAL_FAILED'}));
  assert.throws(()=>parseRetrievalRecord({...record(),evalRunId:runId}));
  assert.equal(JSON.stringify(parseRetrievalRecord({...record(),evalRunId:null})),JSON.stringify(parseRetrievalRecord(record())));
  assert.equal(Object.hasOwn(parseRetrievalRecord({...record(),entrypoint:'ask',code:'ASK_FAILED',evalRunId:null}),'evalRunId'),false);
  assert.equal(JSON.stringify(parseRetrievalRecord(record())),JSON.stringify(record()));
});

test('one own-scope page can contain original search, Ask and eval rows without retaining raw run metadata', () => {
  const records = [
    {...record(),executionId:'37d625ce-49a1-4d6e-8ce3-8a664d36f320',entrypoint:'eval',code:'EVAL_FAILED',evalRunId:id},
    {...record(),executionId:'17d625ce-49a1-4d6e-8ce3-8a664d36f320',entrypoint:'ask',code:'ASK_FAILED'},
    {...record(),endedAt:'2026-12-01T00:00:00.000Z'},
  ];
  const parsed = parseRetrievalRecordPage({records,nextCursor:null,hasMore:false,focus:null},scope,20);
  assert.equal(parsed.records.map(row=>row.entrypoint).join(','),'eval,ask,search');
  assert.throws(()=>parseRetrievalRecordPage({records:[{...records[0],evalCaseId:'PRIVATE_CASE'}],nextCursor:null,hasMore:false,focus:null},scope,20));
});
