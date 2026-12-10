import { pathToFileURL } from 'node:url';

/** Unknown claim/handoff failures propagate; never hide them in an automatic restart loop. */
export async function watchIngestion(dependencies, signal) {
  while (!signal.aborted) {
    const result = await dependencies.run(signal);
    dependencies.report(result);
    if (!signal.aborted) await dependencies.wait(signal);
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.length > 1 || argv.length === 1 && !['--once', '--watch'].includes(argv[0])) throw new Error('Invalid ingestion worker arguments; use --once or --watch.');
  if (env.RAG_INGESTION_WORKER_ENABLED !== 'true' || env.RAG_UNIFIED_PUBLICATION_MODE !== 'active') throw new Error('Document ingestion worker is disabled.');
  if (!env.DATABASE_URL?.trim()) throw new Error('Document ingestion worker requires DATABASE_URL.');
  const [{ getPostgresClient, checkPostgresReadiness, closePostgresPool }, { getPostgresRuntimeConfig },
    { PostgresIngestionJobStore }, { runIngestionOnce }, { assertPublicationQueuePostgresCapability }] = await Promise.all([
    import('../src/lib/postgres/client.ts'), import('../src/lib/postgres/env.ts'),
    import('../src/lib/documents/postgres-ingestion-job-store.ts'), import('../src/lib/documents/ingestion-worker.ts'),
    import('../src/lib/documents/publication-reader-capability.ts'),
  ]);
  const config = getPostgresRuntimeConfig(env);
  const client = getPostgresClient(config);
  if (!client) throw new Error('Document ingestion persistence is unavailable.');
  const controller = new AbortController();
  const shutdown = () => controller.abort();
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  try {
    const readiness = await checkPostgresReadiness(config, client);
    if (!readiness.connected || !readiness.schemaReady) throw new Error('Document ingestion schema is unavailable.');
    await assertPublicationQueuePostgresCapability(client);
    const store = new PostgresIngestionJobStore(client);
    const run = signal => runIngestionOnce({ store, client, env }, { signal });
    const report = result => process.stdout.write(JSON.stringify({ state: result.state, requestId: result.requestId }) + '\n');
    if (argv[0] !== '--watch') report(await run(controller.signal));
    else await watchIngestion({ run, report, wait: signal => new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, 1000); signal.addEventListener('abort', done, { once: true });
      if (signal.aborted) done();
    }) }, controller.signal);
  } finally {
    process.removeListener('SIGINT', shutdown); process.removeListener('SIGTERM', shutdown);
    await closePostgresPool();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : 'INGESTION_WORKER_UNAVAILABLE';
    process.stderr.write(JSON.stringify({ error: code, requestId: error?.code === 'INGESTION_UNKNOWN' ? error.requestId : undefined }) + '\n');
    process.exitCode = 1;
  });
}
