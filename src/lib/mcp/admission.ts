/** Per-process abuse protection. A shared gateway quota remains necessary for
 * deployments with multiple instances; this map must never grow unbounded. */
export function createMcpAdmission(options: {
  now?: () => number; requestsPerMinute?: number; concurrentPerCredential?: number;
  concurrentTotal?: number; maxCredentials?: number;
} = {}) {
  const now = options.now ?? Date.now;
  const entries = new Map<string, { expiresAt: number; requests: number; active: number }>();
  let total = 0;
  return function admit(credentialId: string): (() => void) | null {
    const time = now();
    for (const [key, entry] of entries) if (entry.expiresAt <= time && entry.active === 0) entries.delete(key);
    let entry = entries.get(credentialId);
    if (!entry) {
      if (entries.size >= (options.maxCredentials ?? 1024)) return null;
      entry = { expiresAt: time + 60_000, requests: 0, active: 0 };
      entries.set(credentialId, entry);
    }
    if (entry.expiresAt <= time) { entry.expiresAt = time + 60_000; entry.requests = 0; }
    if (entry.requests >= (options.requestsPerMinute ?? 60)
      || entry.active >= (options.concurrentPerCredential ?? 2) || total >= (options.concurrentTotal ?? 16)) return null;
    entry.requests++; entry.active++; total++;
    let released = false;
    return () => { if (!released) { released = true; entry.active--; total--; } };
  };
}
