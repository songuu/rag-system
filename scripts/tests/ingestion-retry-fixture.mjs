import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { startKnowledgeRolePostgres } from './knowledge-role-postgres.mjs';

const publicUrl = 'http://127.0.0.1:54321';
const boundary = '__ragIngestionRetryNative';
const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const sourceFiles = [
  'scripts/tests/ingestion-retry.integration.test.mjs', 'scripts/tests/ingestion-retry-fixture.mjs',
  'scripts/tests/knowledge-role-postgres.mjs', 'scripts/migrate-postgres.mjs',
  'src/app/api/documents/publications/route.ts', 'src/lib/documents/ingestion-retry.ts',
  'src/lib/documents/ingestion-retry-http.ts', 'src/lib/documents/postgres-ingestion-retry-store.ts',
  'src/lib/documents/ingestion-retry-eligibility.ts',
  'src/lib/documents/postgres-ingestion-job-store.ts', 'src/lib/documents/publication-reader-capability.ts',
];

function deny(code) { return Object.assign(new Error(code), { code }); }
const moduleUrl = relative => pathToFileURL(path.join(root, relative)).href;

export function validateIngestionRetryDrill(options, env = process.env) {
  if (options !== undefined || env.RAG_INGESTION_RETRY_ALLOW_LOCAL_DRILL !== '1') {
    throw deny('INGESTION_RETRY_NATIVE_OPT_IN_REQUIRED');
  }
  // This fixture has no connection options. Even an explicit drill DSN is an error,
  // rather than an instruction to connect to an existing database.
  if (env.RAG_INGESTION_RETRY_DATABASE_URL !== undefined || env.RAG_INGESTION_RETRY_DSN !== undefined) {
    throw deny('INGESTION_RETRY_NATIVE_DSN_FORBIDDEN');
  }
}

export async function sourceSnapshot() {
  return Object.fromEntries(await Promise.all(sourceFiles.map(async relative => [relative,
    createHash('sha256').update(await readFile(path.join(root, relative))).digest('hex')])));
}

export async function createIngestionRetryFixtureConfig(env){
  const {createLegacyKnowledgeConfig}=await import('../../src/lib/knowledge/legacy-config.ts');
  const configuration=createLegacyKnowledgeConfig(env);
  // These identities belong only to fixed local preparation; no model is served.
  configuration.ingestion.parserRevision='sha256:'+createHash('sha256').update('native-fixed-preparation-parser/v1').digest('hex');
  configuration.embedding={...configuration.embedding,model:'rag-publication-'+'a'.repeat(64),
    revision:'sha256:'+createHash('sha256').update('native-fixed-embedding/v1').digest('hex'),dimension:2};
  return configuration;
}

function installBoundaries(state) {
  const postgresUrl = moduleUrl('src/lib/postgres/client.ts');
  const knowledgeUrl = moduleUrl('src/lib/knowledge/config-resolver.ts');
  const knowledgeAccessUrl = moduleUrl('src/lib/security/knowledge-access.ts');
  globalThis[boundary] = state;
  const asModule = text => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(text) });
  return registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@/lib/postgres/client') return asModule(`
      export * from ${JSON.stringify(postgresUrl)};
      export function getPostgresClient(){return globalThis.${boundary}.client;}
    `);
    if (specifier === '@/lib/knowledge/config-resolver') return asModule(`
      export * from ${JSON.stringify(knowledgeUrl)};
      import {resolveKnowledgeConfig as actual} from ${JSON.stringify(knowledgeUrl)};
      export function resolveKnowledgeConfig(scope){const s=globalThis.${boundary};return actual(scope,{client:s.client,env:s.env});}
    `);
    // Only dependency construction is replaced. Session lookup, CSRF, principal,
    // current memberships, least-privileged role and capability checks stay real.
    if (/^\.\/auth-runtime(?:\.ts)?$/.test(specifier)
      && context.parentURL === moduleUrl('src/lib/security/request-context.ts')) return asModule(`
      import {resolvePrincipalKnowledgeContext} from ${JSON.stringify(knowledgeAccessUrl)};
      export function resolveOidcRagContext(request,options){const s=globalThis.${boundary};
        return resolvePrincipalKnowledgeContext(request,s.database.authStore,{...options,env:s.env,publicUrl:${JSON.stringify(publicUrl)}});}
    `);
    if (specifier === 'next/server') return next('next/server.js', context);
    if (specifier.startsWith('@/')) return next(moduleUrl('src/' + specifier.slice(2) + '.ts'), context);
    try { return next(specifier, context); }
    catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !specifier.endsWith('.ts')) {
        return next(specifier + '.ts', context);
      }
      throw error;
    }
  } });
}

/** No DSN or credential leaves the C2 owned-container fixture. No server is started. */
export async function startIngestionRetryDrill(options) {
  validateIngestionRetryDrill(options);
  assert.equal(path.resolve(process.cwd()), root, 'Run the drill from the repository root.');
  await mkdir(path.join(root, '.codex-tmp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.codex-tmp', 't10c2-browser-ingestion-retry-'));
  const env = Object.freeze({ NODE_ENV: 'test', RAG_ACCESS_MODE: 'oidc',
    RAG_DEFAULT_TENANT_ID: 't10c2-browser-tenant', RAG_DEFAULT_CORPUS_ID: 'corpus-a',
    RAG_UNIFIED_PUBLICATION_MODE: 'active', RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS: 'true',
    MODEL_PROVIDER: 'ollama', EMBEDDING_PROVIDER: 'ollama', OLLAMA_EMBEDDING_MODEL: 'nomic-embed-text',
  });
  const savedEnvironment = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  let database, hooks, closed = false, cleanup;
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => { networkCalls++; throw deny('INGESTION_RETRY_NATIVE_EXTERNAL_HTTP_FORBIDDEN'); };
  const close = async () => {
    if (closed) return cleanup;
    closed = true;
    try {
      cleanup = database ? await database.close() : undefined;
      if (database) {
        assert.equal(cleanup.cleanupConfirmed, true);
        assert.equal(cleanup.containerRemoved, true);
        assert.equal(cleanup.credentialFilesRemaining, 0);
        assert.equal(cleanup.applicationPoolClosed, true);
        assert.equal(cleanup.operatorPoolClosed, true);
      }
      return cleanup;
    } finally {
      hooks?.deregister();
      delete globalThis[boundary];
      globalThis.fetch = originalFetch;
      for (const [key, value] of savedEnvironment) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  };
  try {
    database = await startKnowledgeRolePostgres({ directory });
    const state = { database, env, client: database.appClient };
    hooks = installBoundaries(state);
    const [jobs, retries, knowledge, configs, assets, worker, sessions, requests, route] = await Promise.all([
      import('../../src/lib/documents/postgres-ingestion-job-store.ts'),
      import('../../src/lib/documents/postgres-ingestion-retry-store.ts'),
      import('../../src/lib/knowledge/config-resolver.ts'),
      import('../../src/lib/knowledge/postgres-config-store.ts'),
      import('../../src/lib/documents/publication-asset-store.ts'),
      import('../../src/lib/documents/ingestion-worker.ts'),
      import('../../src/lib/security/session.ts'),
      import('../../src/lib/documents/publication-request-queue.ts'),
      import('../../src/app/api/documents/publications/route.ts'),
    ]);
    const scope = { tenantId: database.scope.tenantId, corpusId: 'corpus-a' };
    const store = new jobs.PostgresIngestionJobStore(database.appClient);
    const retryStore = client => new retries.PostgresIngestionRetryStore(client ?? database.appClient, { env });
    const configStore = new configs.PostgresKnowledgeConfigStore(database.appClient);
    const resolveKnowledge = selected => knowledge.resolveKnowledgeConfig(selected, { client: database.appClient, env });
    for (const corpusId of database.scope.corpora) {
      const selected = { tenantId: scope.tenantId, corpusId };
      const configuration = await createIngestionRetryFixtureConfig(env);
      const saved = await configStore.saveDraft(selected, { expectedVersion: '0', config: configuration,
        actorId: database.accounts.alice.principalId, source: 'manual' });
      await configStore.activate(selected, { expectedVersion: saved.version, draftRevision: saved.draft.revision,
        actorId: database.accounts.alice.principalId });
    }
    const identity = (account = 'alice', extra = {}) => ({ ...scope, actorId: database.accounts[account].principalId,
      accessMode: 'oidc', role: database.accounts[account].role, ...extra });
    const headers = (account = 'alice', extra = {}) => {
      const cookie = database.cookieFor(account);
      const token = /(?:^|;\s*)rag-session=([^;]+)/.exec(cookie)?.[1];
      assert.ok(token, 'Owned session cookie is present.');
      return { cookie, origin: publicUrl, 'x-rag-csrf-token': sessions.deriveRagCsrfToken(decodeURIComponent(token)), ...extra };
    };
    const http = (method, pair, { account = 'alice', extraHeaders = {}, body = pair, query = '' } = {}) => {
      const suffix = method === 'GET'
        ? `&parentRequestId=${pair.parentRequestId}&retryRequestId=${pair.retryRequestId}` : '';
      return route[method](new Request(publicUrl + '/api/documents/publications?action=retry' + suffix + query, {
        method, headers: { ...headers(account), 'content-type': 'application/json', ...extraHeaders },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      }));
    };
    const httpEligibility=(parentRequestId,{account='alice',extraHeaders={},query=''}={})=>route.GET(new Request(
      publicUrl+'/api/documents/publications?action=retry-eligibility&parentRequestId='+encodeURIComponent(parentRequestId)+query,
      {headers:{...headers(account),...extraHeaders}}));
    const input = async (pair, extra = {}) => ({ ...identity(), ...pair, knowledge: await resolveKnowledge(scope), ...extra });
    const makeFailed = async ({ byteLength = 262145, submitter = identity(), requestId = randomUUID() } = {}) => {
      const accepted = await store.accept({ scope, requestId, filename: 'retry-source.txt', contentType: 'text/plain',
        knowledge: await resolveKnowledge(scope), actorId: submitter.actorId, accessMode: submitter.accessMode,
        role: submitter.role, ...(submitter.apiCredentialId ? { apiCredentialId: submitter.apiCredentialId } : {}),
        source: (async function* () { for (let offset = 0; offset < byteLength; offset += 262144) {
          yield Buffer.alloc(Math.min(262144, byteLength - offset), 97 + Math.floor(offset / 262144) % 26);
        } })() });
      assert.equal(accepted.job.state, 'queued');
      const claimed = await store.claim({ leaseSeconds: 60 });
      assert.equal(claimed?.job.requestId, requestId, 'No unrelated queued work is allowed in this owned fixture.');
      assert.equal(await store.retry(claimed.lease, { errorCode: 'FIXTURE_PREPARATION_FAILED', retryable: false, delaySeconds: 0 }), true);
      const failed = await store.get(scope, requestId);
      assert.equal(failed.state, 'failed');
      return failed;
    };
    const totals = async () => (await database.operatorClient.query(`select
      (select count(*)::int from public.ingestion_uploads) as uploads,
      (select count(*)::int from public.ingestion_upload_chunks) as chunks,
      (select count(*)::int from public.ingestion_jobs) as jobs,
      (select count(*)::int from public.ingestion_manual_retries) as links`)).rows[0];
    const original = async requestId => (await database.operatorClient.query(`select to_jsonb(j) as job,to_jsonb(u) as upload,
      (select jsonb_agg(jsonb_build_object('index',c.chunk_index,'digest',encode(sha256(c.data),'hex')) order by c.chunk_index)
        from public.ingestion_upload_chunks c where c.upload_id=j.upload_id) as chunks
      from public.ingestion_jobs j join public.ingestion_uploads u on u.upload_id=j.upload_id
      where j.tenant_id=$1 and j.corpus_id=$2 and j.request_id=$3::uuid`, [scope.tenantId, scope.corpusId, requestId])).rows[0];
    const assetFor = async (job, sourceBytes = Buffer.from('local fixed preparation')) => assets.preparePublicationAsset({
      ...scope, documentId: job.documentId, sourceBytes, sourceIdentityBytes: Buffer.from('local fixed preparation'),
      originalName: job.filename, contentType: job.contentType, sourceKind: 'txt',
      embedding: { ...job.knowledge.config.embedding },
      splitter: { name: 'recursive', revision: 'v1', chunkSize: 400, chunkOverlap: 40 },
      chunks: [{ chunkIndex: 0, content: 'local fixed preparation', trustLevel: 'external',
        metadata: { knowledgeConfig: knowledge.knowledgeConfigIdentity(job.knowledge) },
        embedding: Array.from({ length: job.knowledge.config.embedding.dimension }, () => 0.125) }],
    });
    const withTransport = async (client, work) => {
      const prior = state.client;
      state.client = client;
      try { return await work(); } finally { state.client = prior; }
    };
    return { database, directory, env, scope, store, retryStore, identity, input, http, httpEligibility, headers, makeFailed, withTransport,
      totals, original, resolveKnowledge, configStore, assetFor, runIngestionOnce: worker.runIngestionOnce,
      PublicationRequestQueue: requests.PublicationRequestQueue, PostgresIngestionRetryStore: retries.PostgresIngestionRetryStore,
      networkCalls: () => networkCalls, close, writeReport: report => writeFile(path.join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n') };
  } catch (error) {
    await close();
    throw error;
  }
}

/** A proxy changes transport outcomes, never the database or authorization result. */
export function transactionProxy(client, { before, after, committed } = {}) {
  return { query: client.query.bind(client), async withTransaction(operation, work) {
    const value = await client.withTransaction(operation, async tx => {
      if (before) await before(tx);
      const proxy = { async query(sql, values) {
        const result = await tx.query(sql, values);
        if (after) await after({ sql, values, result });
        return result;
      } };
      return work(proxy);
    });
    if (committed) await committed(value);
    return value;
  } };
}

export function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

export async function waitForDatabaseBlocker(client, blocker) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await client.query(`select exists(select 1 from pg_catalog.pg_stat_activity
      where datname=current_database() and $1::int=any(pg_catalog.pg_blocking_pids(pid))) as blocked`, [blocker]);
    if (result.rows[0].blocked) return;
    await pause(20);
  }
  throw deny('INGESTION_RETRY_NATIVE_EXPECTED_LOCK_NOT_OBSERVED');
}

export async function installConnectorBlocker(drill, parent, versioned) {
  const logical = 'connector:' + randomBytes(32).toString('hex');
  const binding = JSON.stringify({ schemaVersion: 'connector-document-binding/v1', scope: drill.scope,
    logicalDocumentId: logical, requestId: parent.requestId, documentId: parent.documentId });
  const digest = 'sha256:' + createHash('sha256').update(binding).digest('hex');
  const table = versioned ? 'connector_document_binding_versions' : 'connector_document_bindings';
  const columns = versioned ? ',revision' : '';
  const values = versioned ? ',1' : '';
  await drill.database.operatorClient.query(`insert into public.${table}
    (tenant_id,corpus_id,logical_document_id,request_id,binding_digest,binding_json${columns})
    values($1,$2,$3,$4::uuid,$5,$6${values})`, [drill.scope.tenantId, drill.scope.corpusId, logical, parent.requestId, digest, binding]);
}
