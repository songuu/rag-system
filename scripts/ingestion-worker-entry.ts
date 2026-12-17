import { main } from './ingestion-worker.mjs';

void main().catch((error: unknown) => {
  const err = error as { code?: unknown; requestId?: unknown } | null;
  const code =
    typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(err.code)
      ? err.code
      : 'INGESTION_WORKER_UNAVAILABLE';
  process.stderr.write(
    JSON.stringify({
      error: code,
      requestId: err?.code === 'INGESTION_UNKNOWN' ? err.requestId : undefined,
    }) + '\n'
  );
  process.exitCode = 1;
});
