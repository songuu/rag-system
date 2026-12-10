import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {
  deferred, installConnectorBlocker, sourceSnapshot, startIngestionRetryDrill,
  transactionProxy, validateIngestionRetryDrill, waitForDatabaseBlocker,createIngestionRetryFixtureConfig,
} from './ingestion-retry-fixture.mjs';

const enabled = process.env.RAG_INGESTION_RETRY_ALLOW_LOCAL_DRILL === '1';
const pairFor = parent => ({ parentRequestId: parent.requestId, retryRequestId: randomUUID() });
const copyInsert = sql => /insert\s+into\s+public\.ingestion_upload_chunks\b/i.test(sql);
const failCode = code => error => error?.code === code;

test('manual-retry native drill requires opt-in and never accepts a DSN or external fixture options', () => {
  assert.throws(() => validateIngestionRetryDrill(undefined, {}), { code: 'INGESTION_RETRY_NATIVE_OPT_IN_REQUIRED' });
  const env = { RAG_INGESTION_RETRY_ALLOW_LOCAL_DRILL: '1' };
  assert.doesNotThrow(() => validateIngestionRetryDrill(undefined, env));
  for (const options of [null, {}, { databaseUrl: 'postgresql://unavailable.invalid/example' }]) {
    assert.throws(() => validateIngestionRetryDrill(options, env), { code: 'INGESTION_RETRY_NATIVE_OPT_IN_REQUIRED' });
  }
  for (const key of ['RAG_INGESTION_RETRY_DATABASE_URL', 'RAG_INGESTION_RETRY_DSN']) {
    assert.throws(() => validateIngestionRetryDrill(undefined, { ...env, [key]: 'postgresql://unavailable.invalid/example' }),
      { code: 'INGESTION_RETRY_NATIVE_DSN_FORBIDDEN' });
  }
});

test('fixed local preparation configuration satisfies the real schema and executable identity contract before starting PG',async()=>{
  const hooks=registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
  try{
    const {parseKnowledgeBaseConfig,assertExecutableKnowledgeConfig}=await import('../../src/lib/knowledge/config-schema.ts');
    const config=await createIngestionRetryFixtureConfig({MODEL_PROVIDER:'ollama',EMBEDDING_PROVIDER:'ollama',OLLAMA_EMBEDDING_MODEL:'nomic-embed-text'});
    const parsed=parseKnowledgeBaseConfig(config);
    assert.doesNotThrow(()=>assertExecutableKnowledgeConfig(parsed));
    assert.match(parsed.ingestion.parserRevision,/^sha256:[0-9a-f]{64}$/);
    assert.match(parsed.embedding.revision,/^sha256:[0-9a-f]{64}$/);
  }finally{hooks.deregister();}
});

test('manual retry: real restricted LOGIN PostgreSQL, HTTP authorization, copy, worker and reconciliation', {
  skip: !enabled && 'Set RAG_INGESTION_RETRY_ALLOW_LOCAL_DRILL=1 to create one owned local tmpfs PostgreSQL fixture.',
  timeout: 10 * 60_000,
}, async t => {
  const report = { profile: 't10d1b-ingestion-retry-native/v1', status: 'running', checks: [],
    externalModelCalled: false, httpTransport: 'in-process real Request/Response route', productionDatabaseUsed: false };
  let drill, failures = 0, primaryFailure;
  const check = async (name, work) => t.test(name, async () => {
    try { await work(); report.checks.push(name); }
    catch (error) { failures++; throw error; }
  });
  try {
    const before = await sourceSnapshot();
    drill = await startIngestionRetryDrill();
    report.sourceSha256 = before;
    const { database, scope, store } = drill;

    await check('all53 raw migration files and ledger rows, native PostgreSQL17, distinct restricted application LOGIN', async () => {
      const facts = await database.facts();
      assert.equal(facts.nativeDatabase, true);
      assert.equal(facts.productionDatabaseUsed, false);
      assert.equal(facts.migrationCount, 53);
      assert.equal(Object.keys(facts.migrationSha256).length, 53);
      assert.equal(facts.ledger.length, 53);
      assert.equal(facts.ledger.at(-1).version, '0053');
      assert.equal(facts.credentialFilesRemaining, 0);
      assert.notEqual(facts.identities.application.role, facts.identities.operator.role);
      const role = (await database.appClient.query(`select rolcanlogin,rolsuper,rolcreatedb,rolcreaterole
        from pg_catalog.pg_roles where rolname=current_user`)).rows[0];
      assert.deepEqual(role, { rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false });
      report.initialDatabase = facts;
    });

    await check('real capability rejects a same-name same-function receipt trigger with WHEN(false) and recovers after exact restoration', async () => {
      const { assertIngestionRetryPostgresCapability } = await import('../../src/lib/documents/publication-reader-capability.ts');
      const triggerName = 'ingestion_manual_retry_identity';
      const readTrigger = async () => {
        const result = await database.operatorClient.query(`select pg_catalog.pg_get_triggerdef(t.oid,false) as definition,
          t.tgtype as type,t.tgenabled as enabled,t.tgfoid::text as function_oid,
          t.tgqual is null as unconditional,t.tgnargs as arguments
          from pg_catalog.pg_trigger t where t.tgrelid='public.ingestion_manual_retries'::regclass
          and t.tgname=$1 and not t.tgisinternal`, [triggerName]);
        assert.equal(result.rows.length, 1);
        return result.rows[0];
      };
      await assertIngestionRetryPostgresCapability(database.appClient);
      const original = await readTrigger();
      assert.equal(original.type, 31);
      assert.equal(original.enabled, 'O');
      assert.equal(original.unconditional, true);
      assert.equal(original.arguments, 0);
      try {
        // This owner-only change deliberately preserves the metadata that used
        // to pass the guard. No receipt or application authorization is changed.
        await database.operatorClient.withTransaction('native trigger predicate tamper fixture', async tx => {
          await tx.query('drop trigger ingestion_manual_retry_identity on public.ingestion_manual_retries');
          await tx.query(`create trigger ingestion_manual_retry_identity before insert or update or delete
            on public.ingestion_manual_retries for each row when(false)
            execute function public.rag_guard_ingestion_manual_retry()`);
        });
        const altered = await readTrigger();
        assert.equal(altered.type, original.type);
        assert.equal(altered.enabled, original.enabled);
        assert.equal(altered.function_oid, original.function_oid);
        assert.equal(altered.arguments, original.arguments);
        assert.equal(altered.unconditional, false);
        await assert.rejects(assertIngestionRetryPostgresCapability(database.appClient),
          { message: 'Ingestion retry database capability is unavailable.' });
      } finally {
        // Restore the verified fixture's own deparsed definition, including its
        // original event set and function, even if the rejection assertion fails.
        await database.operatorClient.withTransaction('restore native receipt trigger definition', async tx => {
          await tx.query('drop trigger ingestion_manual_retry_identity on public.ingestion_manual_retries');
          await tx.query(original.definition);
        });
        assert.deepEqual(await readTrigger(), original);
        await assertIngestionRetryPostgresCapability(database.appClient);
      }
    });

    await check('read-only HTTP eligibility binds current subject, exact query, canonical child and metadata-only admission',async()=>{
      const parent=await drill.makeFailed(),pair=pairFor(parent),before=await drill.totals(),original=await drill.original(parent.requestId);
      let rawReads=0;
      const proxy=transactionProxy(database.appClient,{after:async({sql})=>{
        if(/select\s+c\.chunk_index,c\.data/i.test(sql))rawReads++;
        assert.equal(/^\s*(insert|update|delete)\b/i.test(sql),false,'Eligibility must not create or mutate application rows.');
      }});
      const response=await drill.withTransport(proxy,()=>drill.httpEligibility(parent.requestId));
      assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
      assert.deepEqual(await response.json(),{success:true,parentRequestId:parent.requestId,backendVerified:false,eligibility:{allowed:true,reason:'AVAILABLE'}});
      assert.equal(rawReads,0);assert.deepEqual(await drill.totals(),before);assert.deepEqual(await drill.original(parent.requestId),original);
      for(const [options,status]of [[{account:'bob'},404],[{account:'viewer'},403],[{extraHeaders:{cookie:''}},401],
        [{extraHeaders:{'x-rag-corpus-id':'corpus-b'}},404],[{query:'&parentRequestId='+parent.requestId},400],
        [{query:'&action=retry-eligibility'},400],[{query:'&retryRequestId='+pair.retryRequestId},400]]){
        const invalid=await drill.httpEligibility(parent.requestId,options);assert.equal(invalid.status,status);
        assert.doesNotMatch(await invalid.text(),/source_sha256|knowledge_json|actor_id|postgresql:\/\/|FIXTURE_PREPARATION_FAILED/);
      }
      assert.equal((await drill.httpEligibility(randomUUID())).status,404);assert.deepEqual(await drill.totals(),before);
      const accepted=await drill.http('POST',pair);assert.equal(accepted.status,202);
      const child=await store.get(scope,pair.retryRequestId);
      const rawChild=(await database.operatorClient.query('select created_at,updated_at from public.ingestion_jobs where id=$1::uuid',[child.id])).rows[0];
      assert.equal(child.createdAt,rawChild.created_at.toISOString());assert.equal(child.updatedAt,rawChild.updated_at.toISOString());
      await store.cancel(scope,child.requestId);
      const fresh=await drill.makeFailed(),savedAllowed=process.env.RAG_ALLOWED_LLM_MODELS;
      try{
        process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='false';
        const historical=await drill.httpEligibility(parent.requestId);assert.equal(historical.status,200);
        assert.deepEqual(await historical.json(),{success:true,parentRequestId:parent.requestId,backendVerified:false,
          eligibility:{allowed:false,reason:'ALREADY_RETRIED'},child:{retryRequestId:child.requestId,rootRequestId:parent.requestId,
            depth:1,ingestionState:'cancelled',createdAt:child.createdAt}});
        assert.equal((await(await drill.httpEligibility(fresh.requestId)).json()).eligibility.reason,'INTAKE_PAUSED');
        process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='true';process.env.RAG_ALLOWED_LLM_MODELS='native-approved-other';
        const policy=await drill.httpEligibility(fresh.requestId);assert.equal(policy.status,200);assert.equal((await policy.json()).eligibility.reason,'MODEL_NOT_ALLOWED');
      }finally{
        process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS='true';
        if(savedAllowed===undefined)delete process.env.RAG_ALLOWED_LLM_MODELS;else process.env.RAG_ALLOWED_LLM_MODELS=savedAllowed;
      }
    });

    await check('HTTP success copies a new source/job/link, preserves original failure and isolates old cancellation; real worker enqueues child once', async () => {
      const parent = await drill.makeFailed(), pair = pairFor(parent), original = await drill.original(parent.requestId);
      const absent = await drill.http('GET', pair);
      assert.equal(absent.status, 200);
      assert.equal((await absent.json()).status, 'not_observed');
      const before = await drill.totals();
      const response = await drill.http('POST', pair);
      assert.equal(response.status, 202);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const accepted = await response.json();
      assert.deepEqual(accepted, { success: true, status: 'accepted', ...pair, rootRequestId: parent.requestId,
        depth: 1, requestId: pair.retryRequestId, documentId: 'upload:' + pair.retryRequestId,
        ingestionState: 'queued', replayed: false, backendVerified: false });
      const after = await drill.totals();
      assert.deepEqual(after, { uploads: before.uploads + 1, chunks: before.chunks + parent.sourceChunks,
        jobs: before.jobs + 1, links: before.links + 1 });
      const child = await store.get(scope, pair.retryRequestId);
      assert.notEqual(child.id, parent.id);
      const childSource = await drill.original(pair.retryRequestId);
      assert.notEqual(childSource.upload.upload_id, original.upload.upload_id);
      assert.equal(child.sourceSha256, parent.sourceSha256);
      assert.equal(child.sourceBytes, parent.sourceBytes);
      assert.deepEqual(childSource.chunks, original.chunks);
      assert.equal((await store.cancel(scope, parent.requestId)).state, 'failed');
      assert.equal((await store.get(scope, pair.retryRequestId)).state, 'queued');
      assert.deepEqual(await drill.original(parent.requestId), original);
      let preparations = 0;
      const dependencies = { store, client: database.appClient, env: drill.env,
        prepare: async (job, bytes, signal, authorize) => {
          preparations++;
          signal.throwIfAborted();
          await authorize();
          assert.equal(job.requestId, pair.retryRequestId);
          assert.equal(bytes.byteLength, child.sourceBytes);
          return drill.assetFor(job, bytes);
        } };
      const worked = await drill.runIngestionOnce(dependencies);
      assert.equal(worked.state, 'prepared');
      assert.equal(worked.requestId, pair.retryRequestId);
      assert.equal((await drill.runIngestionOnce(dependencies)).state, 'idle');
      assert.equal(preparations, 1);
      const queue = new drill.PublicationRequestQueue(database.appClient);
      assert.equal(await queue.state(child.id, { ...scope, documentId: child.documentId }), 'queued');
      assert.equal(await queue.state(pair.retryRequestId, { ...scope, documentId: child.documentId }), 'not_observed');
      assert.equal((await database.operatorClient.query('select count(*)::int as count from public.publication_requests where request_id=$1::uuid', [child.id])).rows[0].count, 1);
      assert.deepEqual(await drill.original(parent.requestId), original);
      const read = await drill.http('GET', pair);
      assert.equal(read.status, 200);
      const body = await read.json();
      assert.equal(body.ingestionState, 'prepared');
      assert.equal(body.backendVerified, false);
      assert.equal(Object.hasOwn(body, 'currentlyActive'), false);
    });

    await check('same UUID replays one immutable child; different child or occupied UUID conflicts without writes', async () => {
      const parent = await drill.makeFailed(), pair = pairFor(parent), input = await drill.input(pair);
      const first = await drill.retryStore().acceptRetry(input), before = await drill.totals();
      const replay = await drill.retryStore().acceptRetry({ ...input, role: 'member' });
      assert.equal(first.replayed, false);
      assert.equal(replay.replayed, true);
      assert.equal(replay.job.id, first.job.id);
      assert.equal(replay.job.role, 'admin');
      assert.deepEqual(await drill.totals(), before);
      await assert.rejects(drill.retryStore().acceptRetry({ ...input, retryRequestId: randomUUID() }), failCode('INGESTION_RETRY_CONFLICT'));
      await store.cancel(scope, pair.retryRequestId);
      const other = await drill.makeFailed();
      await assert.rejects(drill.retryStore().acceptRetry(await drill.input({ parentRequestId: other.requestId, retryRequestId: pair.retryRequestId })), failCode('INGESTION_RETRY_CONFLICT'));
      assert.equal((await drill.retryStore().getRetry({ ...drill.identity(), parentRequestId: other.requestId, retryRequestId: pair.retryRequestId })), null);
    });

    await check('two independent application connections serialize same-pair replay and different-child conflicts', async () => {
      for (const samePair of [true, false]) {
        const parent = await drill.makeFailed(), pair = pairFor(parent), gate = deferred(), pids = new Set();
        let arrivals = 0;
        const connection = () => transactionProxy(database.appClient, { before: async tx => {
          pids.add((await tx.query('select pg_backend_pid() as pid')).rows[0].pid);
          if (++arrivals === 2) gate.resolve();
          let timer;
          try {
            await Promise.race([gate.promise, new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('The second independent transaction did not reach its checkpoint.')), 5000);
            })]);
          } finally { clearTimeout(timer); }
        } });
        const inputs = [await drill.input(pair), await drill.input({ ...pair, retryRequestId: samePair ? pair.retryRequestId : randomUUID() })];
        const outcomes = await Promise.allSettled(inputs.map(input => drill.retryStore(connection()).acceptRetry(input)));
        assert.equal(pids.size, 2);
        const accepted = outcomes.filter(value => value.status === 'fulfilled').map(value => value.value);
        assert.equal(accepted.length, samePair ? 2 : 1);
        if (samePair) {
          assert.equal(new Set(accepted.map(value => value.job.id)).size, 1);
          assert.deepEqual(accepted.map(value => value.replayed).sort(), [false, true]);
        } else assert.equal(outcomes.find(value => value.status === 'rejected').reason.code, 'INGESTION_RETRY_CONFLICT');
        assert.equal((await database.operatorClient.query(`select count(*)::int as count from public.ingestion_manual_retries
          where tenant_id=$1 and corpus_id=$2 and parent_request_id=$3::uuid`, [scope.tenantId, scope.corpusId, parent.requestId])).rows[0].count, 1);
        await store.cancel(scope, accepted[0].job.requestId);
      }
    });

    await check('actual HTTP session authentication, principal/corpus/mode boundaries, CSRF and strict DTO reject without writes', async () => {
      const parent = await drill.makeFailed(), pair = pairFor(parent), before = await drill.totals();
      const cases = [
        { account: 'bob', status: 404 }, { account: 'viewer', status: 403 },
        { extraHeaders: { cookie: '' }, status: 401 },
        { extraHeaders: { 'x-rag-csrf-token': '' }, status: 403 },
        { extraHeaders: { origin: 'https://unavailable.invalid' }, status: 403 },
        { extraHeaders: { 'x-rag-corpus-id': 'corpus-b' }, status: 404 },
        { extraHeaders: { 'x-rag-expected-principal-id': database.accounts.bob.principalId }, status: 409 },
        { body: { ...pair, actorId: database.accounts.bob.principalId }, status: 400 },
        { body: { ...pair, source: 'forged' }, status: 400 },
        { query: '&action=retry', status: 400 },
        { body: { ...pair, padding: 'x'.repeat(1024) }, status: 413 },
      ];
      for (const { status, ...options } of cases) {
        const response = await drill.http('POST', pair, options);
        assert.equal(response.status, status);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.doesNotMatch(await response.text(), /FIXTURE_PREPARATION_FAILED|source_sha256|knowledge_json|postgresql:\/\//);
      }
      const mode = { ...(await drill.input(pair)), accessMode: 'single-tenant-token' };
      await assert.rejects(drill.retryStore().acceptRetry(mode), failCode('INGESTION_RETRY_NOT_FOUND'));
      const missing = { parentRequestId: randomUUID(), retryRequestId: randomUUID() };
      assert.equal((await drill.http('GET', missing)).status, 404);
      assert.equal((await drill.http('GET', pair, { account: 'bob' })).status, 404);
      assert.equal((await drill.http('GET', pair, { query: '&parentRequestId=' + parent.requestId })).status, 400);
      assert.deepEqual(await drill.totals(), before);
    });

    await check('current membership revoke/downgrade and disabled principal reject HTTP and direct forged role', async () => {
      const downgradedParent = await drill.makeFailed(), downgradedPair = pairFor(downgradedParent);
      const staleContext = await drill.input(downgradedPair);
      try {
        await database.changeAccess({ account: 'alice', action: 'grant', corpusId: scope.corpusId, role: 'member' });
        const receipt = await drill.retryStore().acceptRetry(staleContext);
        assert.equal(receipt.job.role, 'member', 'Current locked membership overrides a stale admin request context.');
      } finally {
        await store.cancel(scope, downgradedPair.retryRequestId);
        await database.changeAccess({ account: 'alice', action: 'grant', corpusId: scope.corpusId, role: 'admin' });
      }
      const parent = await drill.makeFailed(), pair = pairFor(parent);
      const bobParent = await drill.makeFailed({ submitter: drill.identity('bob') }), bobPair = pairFor(bobParent);
      const before = await drill.totals();
      try {
        await database.changeAccess({ account: 'alice', action: 'grant', corpusId: scope.corpusId, role: 'viewer' });
        assert.equal((await drill.http('POST', pair)).status, 403);
        await assert.rejects(drill.retryStore().acceptRetry(await drill.input(pair)), error => error.status === 403);
        await database.changeAccess({ account: 'alice', action: 'revoke', corpusId: scope.corpusId });
        assert.equal((await drill.http('POST', pair)).status, 404);
        await database.changeAccess({ account: 'bob', action: 'disable' });
        assert.equal((await drill.http('POST', bobPair, { account: 'bob' })).status, 401);
      } finally {
        // Re-enable must not revive Bob's old session. Alice's session stays live
        // for the independent acceptance groups that follow.
        await database.changeAccess({ account: 'bob', action: 'enable' });
        await database.changeAccess({ account: 'alice', action: 'grant', corpusId: scope.corpusId, role: 'admin' });
      }
      assert.equal((await drill.http('POST', bobPair, { account: 'bob' })).status, 401);
      assert.deepEqual(await drill.totals(), before);
    });

    await check('real API credential role, replacement replay and revocation retain immutable child submitter', async () => {
      const { createRagSecret, hashRagSecret } = await import('../../src/lib/security/session.ts');
      const issue = async role => {
        const token = createRagSecret('api'), now = new Date();
        const credential = { id: randomUUID(), tokenHash: hashRagSecret('api', token), principalId: database.accounts.alice.principalId,
          ...scope, role, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 1800_000).toISOString(), revokedAt: null };
        await database.authStore.createApiCredential(credential);
        return { token, credential };
      };
      const parent = await drill.makeFailed(), pair = pairFor(parent), viewer = await issue('viewer');
      assert.equal((await drill.http('POST', pair, { extraHeaders: { authorization: 'Bearer ' + viewer.token } })).status, 403);
      const first = await issue('admin');
      const accepted = await drill.http('POST', pair, { extraHeaders: { authorization: 'Bearer ' + first.token } });
      assert.equal(accepted.status, 202);
      const child = await store.get(scope, pair.retryRequestId);
      assert.equal(child.apiCredentialId, first.credential.id);
      const replacement = await issue('member');
      const replay = await drill.http('POST', pair, { extraHeaders: { authorization: 'Bearer ' + replacement.token } });
      assert.equal(replay.status, 202);
      assert.equal((await replay.json()).replayed, true);
      assert.equal((await store.get(scope, pair.retryRequestId)).apiCredentialId, first.credential.id);
      assert.equal(await database.authStore.revokeApiCredential(first.credential.id, first.credential.principalId, new Date().toISOString()), true);
      assert.equal((await drill.http('GET', pair, { extraHeaders: { authorization: 'Bearer ' + first.token } })).status, 401);
      assert.equal((await drill.http('POST', pair, { extraHeaders: { authorization: 'Bearer ' + first.token } })).status, 401);
      await store.cancel(scope, pair.retryRequestId);
    });

    await check('queued/running/cancelled/prepared eligibility and both connector receipt generations reject', async () => {
      for (const state of ['queued', 'running', 'cancelled', 'prepared']) {
        const parent = await drill.makeFailed();
        // Deliberate operator-only malformed history is contained in this fresh
        // tmpfs database. Production application code never resets a terminal row.
        await database.operatorClient.withTransaction('native invalid-state fixture', async tx => {
          await tx.query("set local session_replication_role='replica'");
          await tx.query(`update public.ingestion_jobs set status=$2,
            lease_token=case when $2='running' then $3::uuid else null end,
            lease_expires_at=case when $2='running' then clock_timestamp()+interval '60 seconds' else null end,
            lease_generation=case when $2='running' then 2 else lease_generation end where id=$1::uuid`, [parent.id, state, randomUUID()]);
        });
        await assert.rejects(drill.retryStore().acceptRetry(await drill.input(pairFor(parent))), failCode('INGESTION_RETRY_NOT_ELIGIBLE'));
        assert.equal((await(await drill.httpEligibility(parent.requestId)).json()).eligibility.reason,'NOT_FAILED');
        if (state === 'queued' || state === 'running') await store.cancel(scope, parent.requestId);
      }
      for (const versioned of [false, true]) {
        const parent = await drill.makeFailed();
        await installConnectorBlocker(drill, parent, versioned);
        const before = await drill.totals();
        await assert.rejects(drill.retryStore().acceptRetry(await drill.input(pairFor(parent))), failCode('INGESTION_RETRY_NOT_ELIGIBLE'));
        assert.equal((await(await drill.httpEligibility(parent.requestId)).json()).eligibility.reason,'NOT_ELIGIBLE');
        assert.deepEqual(await drill.totals(), before);
      }
    });

    await check('internal queue identity, document queue identity, head, attempt and operation intent all block acceptance', async () => {
      for (const kind of ['internal-queue', 'document-queue', 'head', 'attempt', 'intent']) {
        const parent = await drill.makeFailed();
        const collection = 'rag_publication_' + randomUUID().replaceAll('-', '');
        if (kind.endsWith('queue')) {
          const asset = await drill.assetFor(parent);
          await database.operatorClient.withTransaction('native publication queue blocker fixture', async tx => {
            await tx.query("set local session_replication_role='replica'");
            await tx.query(`insert into public.publication_requests(request_id,tenant_id,corpus_id,document_id,manifest_json,source_bytes,source_identity_bytes,chunks_json)
              values($1::uuid,$2,$3,$4,$5,$6::bytea,$7::bytea,$8::jsonb)`,
            [kind === 'internal-queue' ? parent.id : randomUUID(), scope.tenantId, scope.corpusId, parent.documentId,
              asset.manifestJson, asset.sourceBytes, asset.sourceIdentityBytes, asset.chunksJson]);
          });
        } else if (kind === 'intent') {
          await database.operatorClient.query(`insert into public.publication_operation_intents
            (operation_id,tenant_id,corpus_id,document_id,content_version,manifest_digest,physical_collection)
            values($1::uuid,$2,$3,$4,$5,$5,$6)`, [randomUUID(), scope.tenantId, scope.corpusId, parent.documentId, 'sha256:' + 'a'.repeat(64), collection]);
        } else {
          await database.operatorClient.query('insert into public.document_publication_heads(tenant_id,corpus_id,document_id) values($1,$2,$3)', [scope.tenantId, scope.corpusId, parent.documentId]);
          if (kind === 'attempt') {
            await database.operatorClient.query('insert into public.document_publication_collection_reservations(physical_collection) values($1)', [collection]);
            await database.operatorClient.query(`insert into public.document_publication_attempts
              (tenant_id,corpus_id,document_id,generation,idempotency_key,content_version,manifest_digest,physical_collection,required_providers,status,expected_revision)
              values($1,$2,$3,1,$4,$5,$5,$6,array['milvus'],'failed',1)`,
            [scope.tenantId, scope.corpusId, parent.documentId, randomUUID(), 'sha256:' + 'a'.repeat(64), collection]);
          }
        }
        const before = await drill.totals();
        assert.equal((await(await drill.httpEligibility(parent.requestId)).json()).eligibility.reason,'NOT_ELIGIBLE');
        await assert.rejects(drill.retryStore().acceptRetry(await drill.input(pairFor(parent))), failCode('INGESTION_RETRY_NOT_ELIGIBLE'));
        assert.deepEqual(await drill.totals(), before);
      }
    });

    await check('missing upload/chunk, non-contiguous indices, changed bytes and wrong retained SHA reject with complete rollback', async () => {
      for (const corruption of ['missing-upload', 'missing-chunk', 'wrong-index', 'changed-bytes', 'wrong-sha']) {
        const parent = await drill.makeFailed(), source = await drill.original(parent.requestId);
        await database.operatorClient.withTransaction('native isolated source corruption fixture', async tx => {
          await tx.query("set local session_replication_role='replica'");
          if (corruption === 'missing-upload') await tx.query('delete from public.ingestion_uploads where upload_id=$1::uuid', [source.upload.upload_id]);
          if (corruption === 'missing-chunk') await tx.query('delete from public.ingestion_upload_chunks where upload_id=$1::uuid and chunk_index=1', [source.upload.upload_id]);
          if (corruption === 'wrong-index') await tx.query('update public.ingestion_upload_chunks set chunk_index=2 where upload_id=$1::uuid and chunk_index=1', [source.upload.upload_id]);
          if (corruption === 'changed-bytes') await tx.query("update public.ingestion_upload_chunks set data=set_byte(data,0,99) where upload_id=$1::uuid and chunk_index=0", [source.upload.upload_id]);
          if (corruption === 'wrong-sha') await tx.query('update public.ingestion_uploads set raw_sha256=$2 where upload_id=$1::uuid', [source.upload.upload_id, 'sha256:' + 'f'.repeat(64)]);
        });
        const before = await drill.totals();
        const observed=await drill.httpEligibility(parent.requestId);assert.equal(observed.status,200);
        assert.equal((await observed.json()).eligibility.reason,['changed-bytes','wrong-sha'].includes(corruption)?'AVAILABLE':'SOURCE_UNAVAILABLE');
        await assert.rejects(drill.retryStore().acceptRetry(await drill.input(pairFor(parent))), failCode('INGESTION_RETRY_SOURCE_UNAVAILABLE'));
        assert.deepEqual(await drill.totals(), before);
      }
    });

    await check('copy cancellation and 120-second total deadline roll back actual inserted chunks, source/job/link and preserve parent', async () => {
      for (const deadline of [false, true]) {
        const parent = await drill.makeFailed(), pair = pairFor(parent), original = await drill.original(parent.requestId);
        const before = await drill.totals(), controller = new AbortController();
        let copies = 0, expired = false;
        const proxy = transactionProxy(database.appClient, { after: async ({ sql }) => {
          if (copyInsert(sql) && ++copies === 1) {
            if (deadline) expired = true; else controller.abort();
          }
        } });
        const retry = new drill.PostgresIngestionRetryStore(proxy, { env: drill.env, now: () => expired ? 120_001 : 0 });
        await assert.rejects(retry.acceptRetry(await drill.input(pair, { signal: controller.signal })),
          failCode(deadline ? 'INGESTION_RETRY_UNAVAILABLE' : 'INGESTION_RETRY_CANCELLED'));
        assert.equal(copies, 1);
        assert.deepEqual(await drill.totals(), before);
        assert.deepEqual(await drill.original(parent.requestId), original);
        assert.equal(await drill.retryStore().getRetry({ ...drill.identity(), ...pair }), null);
      }
    });

    await check('lost COMMIT acknowledgement remains unknown and original pair GET reconciles exactly one committed child', async () => {
      const parent = await drill.makeFailed(), pair = pairFor(parent), before = await drill.totals();
      let commits = 0;
      const proxy = transactionProxy(database.appClient, { committed: async () => {
        commits++;
        throw Object.assign(new Error('Local fixture dropped the successful COMMIT acknowledgement.'), { code: 'LOCAL_ACK_DROPPED' });
      } });
      const unknown = await drill.withTransport(proxy, () => drill.http('POST', pair));
      assert.equal(unknown.status, 503);
      const unknownBody = await unknown.json();
      assert.equal(unknownBody.status, 'unknown');
      assert.equal(unknownBody.error.code, 'INGESTION_RETRY_UNKNOWN');
      assert.equal(unknownBody.parentRequestId, pair.parentRequestId);
      assert.equal(unknownBody.retryRequestId, pair.retryRequestId);
      assert.equal(commits, 1);
      const response = await drill.http('GET', pair);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.status, 'accepted');
      assert.equal(body.requestId, pair.retryRequestId);
      assert.equal(body.replayed, true);
      const after = await drill.totals();
      assert.equal(after.jobs, before.jobs + 1);
      assert.equal(after.uploads, before.uploads + 1);
      assert.equal(after.links, before.links + 1);
      await store.cancel(scope, pair.retryRequestId);
    });

    await check('permission revocation waits for the real in-flight authorization locks and denies subsequent replay', async () => {
      const parent = await drill.makeFailed(), pair = pairFor(parent), copied = deferred(), release = deferred();
      let pid, copies = 0, pendingRetry, pendingRevoke;
      const proxy = transactionProxy(database.appClient, { before: async tx => { pid = (await tx.query('select pg_backend_pid() as pid')).rows[0].pid; },
        after: async ({ sql }) => { if (copyInsert(sql) && ++copies === 1) { copied.resolve(); await release.promise; } } });
      try {
        pendingRetry = drill.retryStore(proxy).acceptRetry(await drill.input(pair));
        await Promise.race([copied.promise, pendingRetry.then(() => { throw new Error('Copy did not reach the lock checkpoint.'); })]);
        pendingRevoke = database.changeAccess({ account: 'alice', action: 'grant', corpusId: scope.corpusId, role: 'viewer' });
        // Observe early failures while waiting for the lock; the original await below still asserts the outcome.
        void pendingRevoke.catch(() => {});
        await waitForDatabaseBlocker(database.operatorClient, pid);
        release.resolve();
        assert.equal((await pendingRetry).job.state, 'queued');
        await pendingRevoke;
        assert.equal((await drill.http('POST', pair)).status, 403);
        await assert.rejects(drill.retryStore().getRetry({ ...drill.identity(), ...pair }), error => error.status === 403);
      } finally {
        release.resolve();
        await Promise.allSettled([pendingRetry, pendingRevoke]);
        await database.changeAccess({ account: 'alice', action: 'grant', corpusId: scope.corpusId, role: 'admin' });
        await store.cancel(scope, pair.retryRequestId);
      }
    });

    await check('three-child manual chain limit leaves worker max_attempts=3 and rejects the fourth child atomically', async () => {
      const root = await drill.makeFailed();
      let parent = root;
      for (let depth = 1; depth <= 3; depth++) {
        const pair = pairFor(parent), receipt = await drill.retryStore().acceptRetry(await drill.input(pair));
        assert.equal(receipt.depth, depth);
        assert.equal(receipt.rootRequestId, root.requestId);
        assert.equal(receipt.job.maxAttempts, 3);
        const claimed = await store.claim({ leaseSeconds: 60 });
        assert.equal(claimed.job.requestId, pair.retryRequestId);
        assert.equal(await store.retry(claimed.lease, { errorCode: 'FIXTURE_PREPARATION_FAILED', retryable: false, delaySeconds: 0 }), true);
        parent = await store.get(scope, pair.retryRequestId);
      }
      const before = await drill.totals();
      assert.equal((await(await drill.httpEligibility(parent.requestId)).json()).eligibility.reason,'LIMIT_REACHED');
      await assert.rejects(drill.retryStore().acceptRetry(await drill.input(pairFor(parent))), failCode('INGESTION_RETRY_LIMIT'));
      assert.deepEqual(await drill.totals(), before);
      assert.equal((await store.get(scope, root.requestId)).attempts, 1);
    });

    await check('application role cannot rewrite or delete receipt, retained source or failed terminal state, or inspect private publication tables', async () => {
      const parent = await drill.makeFailed(), pair = pairFor(parent);
      await drill.retryStore().acceptRetry(await drill.input(pair));
      await store.cancel(scope, pair.retryRequestId);
      const original = await drill.original(parent.requestId);
      const denied = [
        ['update public.ingestion_manual_retries set intent_digest=$2 where retry_request_id=$1::uuid', [pair.retryRequestId, 'sha256:' + 'b'.repeat(64)]],
        ['delete from public.ingestion_manual_retries where retry_request_id=$1::uuid', [pair.retryRequestId]],
        ['update public.ingestion_upload_chunks set data=$2::bytea where upload_id=$1::uuid and chunk_index=0', [original.upload.upload_id, Buffer.from('forged')]],
        ["update public.ingestion_jobs set status='queued' where id=$1::uuid", [parent.id]],
        ['select * from public.document_publication_heads limit 1', []],
        ["set session_replication_role='replica'", []],
      ];
      for (const [sql, values] of denied) await assert.rejects(database.appClient.query(sql, values), error => ['42501', '55000'].includes(error.code));
      assert.deepEqual(await drill.original(parent.requestId), original);
      assert.equal((await drill.retryStore().getRetry({ ...drill.identity(), ...pair })).job.state, 'cancelled');
    });

    await check('maximum50MiB source copies exactly200 bounded physical rows with observable memory/time and no full-source SQL row', async () => {
      const parent = await drill.makeFailed({ byteLength: 50 * 1024 * 1024 }), pair = pairFor(parent);
      let rowReads = 0, peakRowBytes = 0;
      const initialMemory = process.memoryUsage(), started = performance.now();
      let peakArrayBuffers = initialMemory.arrayBuffers, peakRss = initialMemory.rss;
      const proxy = transactionProxy(database.appClient, { after: async ({ sql, result }) => {
        const memory = process.memoryUsage();
        peakArrayBuffers = Math.max(peakArrayBuffers, memory.arrayBuffers);
        peakRss = Math.max(peakRss, memory.rss);
        if (/select\s+c\.chunk_index,c\.data\s+from\s+public\.ingestion_upload_chunks/i.test(sql)) {
          rowReads++;
          assert.equal(result.rows.length, 1);
          peakRowBytes = Math.max(peakRowBytes, result.rows[0].data.byteLength);
          assert.ok(result.rows[0].data.byteLength <= 262144);
        }
      } });
      const receipt = await drill.retryStore(proxy).acceptRetry(await drill.input(pair));
      assert.equal(receipt.job.sourceBytes, 50 * 1024 * 1024);
      assert.equal(receipt.job.sourceChunks, 200);
      assert.equal(rowReads, 200);
      assert.equal(peakRowBytes, 262144);
      report.boundedCopyObservation = { sourceBytes: receipt.job.sourceBytes, rowReads, peakRowBytes,
        elapsedMs: Math.ceil(performance.now() - started), arrayBuffersDeltaBytes: peakArrayBuffers - initialMemory.arrayBuffers,
        rssDeltaBytes: peakRss - initialMemory.rss, payload: 'compressible deterministic text, generated one physical chunk at a time',
        formalCapacitySlo: false };
      await store.cancel(scope, pair.retryRequestId);
    });

    await check('configuration save waits for the acceptance fence; changed active revision blocks fresh child while original receipt remains readable', async () => {
      const parent = await drill.makeFailed(), pair = pairFor(parent), copied = deferred(), release = deferred();
      let pid, copies = 0, retry, saving;
      const current = await drill.configStore.getState(scope), changed = structuredClone(current.active.config);
      changed.answer.contextTokenBudget = changed.answer.contextTokenBudget === 4000 ? 3900 : 4000;
      const proxy = transactionProxy(database.appClient, { before: async tx => { pid = (await tx.query('select pg_backend_pid() as pid')).rows[0].pid; },
        after: async ({ sql }) => { if (copyInsert(sql) && ++copies === 1) { copied.resolve(); await release.promise; } } });
      try {
        retry = drill.retryStore(proxy).acceptRetry(await drill.input(pair));
        await Promise.race([copied.promise, retry.then(() => { throw new Error('Copy did not reach configuration checkpoint.'); })]);
        saving = drill.configStore.saveDraft(scope, { expectedVersion: current.version, config: changed,
          actorId: database.accounts.alice.principalId, source: 'manual' });
        // Keep an early failure handled until the lock probe finishes, without changing the awaited promise.
        void saving.catch(() => {});
        await waitForDatabaseBlocker(database.operatorClient, pid);
        release.resolve();
        const receipt = await retry, draft = await saving;
        const claimed = await store.claim({ leaseSeconds: 60 });
        assert.equal(claimed.job.requestId, receipt.job.requestId);
        await store.retry(claimed.lease, { errorCode: 'FIXTURE_PREPARATION_FAILED', retryable: false, delaySeconds: 0 });
        await drill.configStore.activate(scope, { expectedVersion: draft.version, draftRevision: draft.draft.revision,
          actorId: database.accounts.alice.principalId });
        const before = await drill.totals();
        await assert.rejects(drill.retryStore().acceptRetry(await drill.input(pairFor(receipt.job))), failCode('KNOWLEDGE_CONFIG_CHANGED'));
        assert.equal((await(await drill.httpEligibility(receipt.job.requestId)).json()).eligibility.reason,'CONFIGURATION_CHANGED');
        assert.deepEqual(await drill.totals(), before);
        const read = await drill.http('GET', pair);
        assert.equal(read.status, 200);
        assert.equal((await read.json()).ingestionState, 'failed');
      } finally {
        release.resolve();
        await Promise.allSettled([retry, saving]);
        await store.cancel(scope, pair.retryRequestId);
      }
    });

    await check('intake pause closes HTTP writes, original-pair GET stays read-only and every source/ledger hash is unchanged', async () => {
      const parent = await drill.makeFailed(), pair = pairFor(parent), beforeTotals = await drill.totals();
      process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS = 'false';
      try {
        assert.equal((await drill.http('POST', pair)).status, 503);
        const response = await drill.http('GET', pair);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).status, 'not_observed');
      } finally { process.env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS = 'true'; }
      assert.deepEqual(await drill.totals(), beforeTotals);
      assert.equal(drill.networkCalls(), 0);
      assert.deepEqual(await sourceSnapshot(), before);
      const facts = await database.facts();
      assert.equal(facts.migrationCount, 53);
      report.finalDatabase = facts;
    });
    assert.equal(failures, 0, 'Every native acceptance group must pass.');
    report.status = 'passed';
  } catch (error) {
    primaryFailure = error;
    report.status = 'failed';
    report.failureCode = typeof error?.code === 'string' ? error.code : 'NATIVE_ACCEPTANCE_FAILED';
    throw error;
  } finally {
    if (drill) {
      try { report.cleanup = await drill.close(); }
      catch (error) {
        report.status = 'failed';
        report.cleanup = { cleanupConfirmed: false };
        if (!primaryFailure) throw error;
      } finally {
        await drill.writeReport(report);
        t.diagnostic('Owned native retry report: ' + drill.directory + '\\result.json');
      }
    }
  }
});
