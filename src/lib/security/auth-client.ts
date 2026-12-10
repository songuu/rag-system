/** Browser transport only: this module imports no server auth or crypto code. */
export function createRagAuthFetch(options: { origin: string; fetch: typeof globalThis.fetch }): typeof globalThis.fetch {
  let legacyMode = false;
  return async (input, init) => {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input), options.origin);
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    const apiIndex = url.pathname.indexOf('/api/');
    const prefix = url.pathname.startsWith('/rag-api/') ? '/rag-api' : apiIndex >= 0 ? url.pathname.slice(0, apiIndex) + '/api' : undefined;
    if (legacyMode || !prefix || url.origin !== options.origin || ['GET', 'HEAD', 'OPTIONS'].includes(method) || headers.has('authorization')) {
      return options.fetch(input, init);
    }
    const signal = init?.signal ?? request?.signal;
    signal?.throwIfAborted();
    const response = await options.fetch(new URL(prefix + '/auth/session', options.origin), {
      credentials: init?.credentials ?? request?.credentials ?? 'same-origin', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      legacyMode = true;
      return options.fetch(input, init);
    }
    if (!response.ok) throw new Error('无法验证登录状态，请稍后重试。');
    const status = await response.json() as { enabled?: boolean; authenticated?: boolean; csrfToken?: string };
    if (status.enabled === false) {
      legacyMode = true;
      return options.fetch(input, init);
    }
    if (status.enabled !== true || status.authenticated !== true || typeof status.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(status.csrfToken)) {
      throw new Error('请先登录后再操作。');
    }
    signal?.throwIfAborted();
    // Read a fresh token for each write; account changes in another tab must
    // not leave this transport holding the previous account's session data.
    headers.set('x-rag-csrf-token', status.csrfToken);
    return options.fetch(input, { ...init, headers });
  };
}

let browserFetch: ReturnType<typeof createRagAuthFetch> | undefined;
export const ragAuthFetch: typeof globalThis.fetch = (input, init) => {
  if (typeof window === 'undefined') return globalThis.fetch(input, init);
  browserFetch ??= createRagAuthFetch({ origin: window.location.origin, fetch: (target, options) => globalThis.fetch(target, options) });
  return browserFetch(input, init);
};
