const DEFAULT_HYDRATION_ATTEMPTS = 3;
const DEFAULT_HYDRATION_DELAY_MS = 500;

type ErrorLike = { code?: unknown; message?: unknown; cause?: unknown };

function asRecord(value: unknown): ErrorLike {
  return typeof value === 'object' && value !== null ? value as ErrorLike : {};
}

export function isTransientPostgresStartupError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const record = asRecord(current);
    if (record.code === '57P03') return true;
    if (typeof record.message === 'string' && /database system is starting up/i.test(record.message)) return true;
    current = record.cause;
  }
  return false;
}

export async function hydrateEmbeddingIndexAtStartup(
  hydrate: () => Promise<unknown>,
  options: { attempts?: number; delayMs?: number; sleep?: (delayMs: number) => Promise<void> } = {}
): Promise<'hydrated' | 'deferred'> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? DEFAULT_HYDRATION_ATTEMPTS));
  const delayMs = Math.max(0, Math.floor(options.delayMs ?? DEFAULT_HYDRATION_DELAY_MS));
  const sleep = options.sleep ?? ((delay: number) => new Promise<void>(resolve => setTimeout(resolve, delay)));

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await hydrate();
      return 'hydrated';
    } catch (error) {
      if (!isTransientPostgresStartupError(error)) throw error;
      if (attempt < attempts) {
        await sleep(delayMs);
        continue;
      }
      console.warn('[instrumentation] deferred embedding hydration while PostgreSQL is starting', { attempts });
      return 'deferred';
    }
  }
  return 'deferred';
}

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const [{ registerOpenTelemetry }, { hydrateEmbeddingIndex }] = await Promise.all([
      import('./lib/telemetry/otel-node'),
      import('./lib/embedding-index-persistence'),
    ]);
    await registerOpenTelemetry();
    await hydrateEmbeddingIndexAtStartup(hydrateEmbeddingIndex);
  }
}
