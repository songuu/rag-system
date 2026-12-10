import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { PostgresIngestionJobStore, readIngestionJobRow } = await import('./postgres-ingestion-job-store.ts');
const { PostgresQueryError } = await import('../postgres/client.ts');
const { createLegacyKnowledgeConfig } = await import('../knowledge/legacy-config.ts');
const { knowledgeConfigDigest, knowledgeIndexFingerprint } = await import('../knowledge/config-schema.ts');
const scope = { tenantId: 'tenant-a', corpusId: 'corpus-a' };
const requestId = '11111111-1111-4111-8111-111111111111';
const config = createLegacyKnowledgeConfig({});
const knowledge = { scope, source: 'legacy', revision: null, headVersion: '0', config,
  configDigest: knowledgeConfigDigest(config), indexFingerprint: knowledgeIndexFingerprint(config) };
const input = () => ({ scope, requestId, filename: 'a.txt', contentType: 'text/plain', actorId: 'local-dev',
  accessMode: 'local-dev', role: 'owner', knowledge, source: (async function* () { yield Buffer.from('source'); })() });

const timestampRow = (createdAt, updatedAt) => ({
  tenant_id:scope.tenantId,corpus_id:scope.corpusId,id:requestId,request_id:requestId,
  document_id:'upload:'+requestId,filename:'a.txt',content_type:'text/plain',expected_chunk_hash:null,
  actor_id:'local-dev',access_mode:'local-dev',submitted_role:'owner',api_credential_id:null,
  knowledge_json:knowledge,document_metadata:{},source_sha256:'sha256:'+'a'.repeat(64),
  source_bytes:1,source_chunks:1,status:'queued',attempts:0,max_attempts:3,error_code:null,
  created_at:createdAt,updated_at:updatedAt,
});

test('job row timestamps preserve the native PG Date milliseconds and normalize string offsets', () => {
  const createdAt='2026-12-01T03:27:20.924Z',updatedAt='2026-12-01T03:28:21.375Z';
  for(const [created,updated] of [[new Date(createdAt),new Date(updatedAt)],
    ['2026-12-01T11:27:20.924+08:00','2026-12-01T11:28:21.375+08:00']]){
    const job=readIngestionJobRow(timestampRow(created,updated));
    assert.equal(job.createdAt,createdAt);assert.equal(job.updatedAt,updatedAt);
  }
});

test('invalid job row timestamps remain explicitly unavailable', () => {
  for(const invalid of [new Date(NaN),'not-a-timestamp']){
    for(const [created,updated] of [[invalid,new Date('2026-12-01T00:00:00.123Z')],
      [new Date('2026-12-01T00:00:00.123Z'),invalid]]){
      assert.throws(()=>readIngestionJobRow(timestampRow(created,updated)),{code:'INGESTION_UNAVAILABLE'});
    }
  }
});

test('invalid identities and metadata reject before database IO', async () => {
  const store = new PostgresIngestionJobStore({ query: async () => assert.fail('no IO') });
  for (const patch of [{ requestId: 'bad' }, { filename: '../a.txt' }, { contentType: '\r\nbad' },
    { actorId: '' }, { role: 'viewer' }, { scope: { ...scope, corpusId: '../bad' } }]) {
    await assert.rejects(store.accept({ ...input(), ...patch }), error => error.code === 'INGESTION_INVALID');
  }
});

test('writes require an atomic transaction and invalid lease parameters never query', async () => {
  const store = new PostgresIngestionJobStore({ query: async () => assert.fail('no IO') });
  await assert.rejects(store.accept(input()), { code: 'INGESTION_UNAVAILABLE' });
  await assert.rejects(store.claim({ leaseSeconds: 0 }), { code: 'INGESTION_INVALID' });
  await assert.rejects(store.heartbeat({ ...scope, jobId: requestId, token: 'bad', generation: '1' }, 60), { code: 'INGESTION_INVALID' });
});

test('actual transaction wrapper preserves source domain errors instead of reporting unknown acceptance', async () => {
  const client = { query: async () => ({ rows: [] }), async withTransaction(operation, work) {
    try { return await work(this); } catch (error) { throw new PostgresQueryError(operation, error); }
  } };
  const store = new PostgresIngestionJobStore(client);
  await assert.rejects(store.accept({ ...input(), source: (async function* () { yield new Uint8Array(50 * 1024 * 1024 + 1); })() }),
    { code: 'INGESTION_TOO_LARGE' });
});

test('stream failure rolls back without probing config or invoking providers', async () => {
  const calls = [];
  const client = { query: async sql => { calls.push(sql); return { rows: [] }; }, async withTransaction(_operation, work) {
    try { return await work(this); } catch (error) { calls.push('rollback'); throw error; }
  } };
  const store = new PostgresIngestionJobStore(client);
  await assert.rejects(store.accept({ ...input(), source: (async function* () { yield Buffer.from('a'); throw new Error('private stream'); })() }),
    error => error.code === 'INGESTION_UNAVAILABLE' && !error.message.includes('private stream'));
  assert.equal(calls.at(-1), 'rollback');
  assert.ok(calls.every(sql => !sql.includes('rag_lock_knowledge_config')));
});

test('source receipt covers the bounded slow upload while status and worker transactions retain short idle budgets', async () => {
  const settings = [];
  const client = { query: async (sql,values=[]) => {
    if(sql.includes('idle_in_transaction_session_timeout')) settings.push({sql,values});
    return {rows:[]};
  },async withTransaction(_operation,work){return work(this);} };
  const store = new PostgresIngestionJobStore(client);
  await assert.rejects(store.accept({...input(),source:(async function*(){yield Buffer.from('small fragment');throw new Error('end bounded fixture');})()}),
    {code:'INGESTION_UNAVAILABLE'});
  assert.equal(await store.get(scope,requestId),null);
  const lease={...scope,jobId:requestId,token:'22222222-2222-4222-8222-222222222222',generation:'1'};
  assert.equal(await store.heartbeat(lease,60),false);
  assert.equal(await store.retry(lease,{errorCode:'TRANSIENT_PROVIDER',retryable:true,delaySeconds:0}),false);
  const idle = setting => setting.values[0] ?? /idle_in_transaction_session_timeout','(\d+)'/.exec(setting.sql)?.[1];
  assert.deepEqual(settings.map(idle),['150000','20000','20000','20000']);
  for(const setting of settings){
    assert.match(setting.sql,/statement_timeout','15000'/);
    assert.match(setting.sql,/lock_timeout','5000'/);
  }
});
