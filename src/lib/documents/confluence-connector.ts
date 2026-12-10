import { createHash } from 'node:crypto';
import { canonicalJson } from '../rag/eval/canonical-json';
export { parseObservation as captureConfluenceObservation };

export const CONFLUENCE_LIMITS = Object.freeze({ pageSize: 20, maxItems: 200, maxBatches: 20,
  responseBytes: 4 * 1024 * 1024, totalBytes: 16 * 1024 * 1024, bodyBytes: 256 * 1024,
  requestTimeoutMs: 8000, totalTimeoutMs: 30000 });
type ErrorCode = 'CONFLUENCE_INVALID_CONFIG' | 'CONFLUENCE_INVALID_RESPONSE' | 'CONFLUENCE_INVALID_SNAPSHOT'
  | 'CONFLUENCE_UNAVAILABLE' | 'CONFLUENCE_UNAUTHORIZED' | 'CONFLUENCE_FORBIDDEN' | 'CONFLUENCE_RATE_LIMITED'
  | 'CONFLUENCE_LIMIT' | 'CONFLUENCE_TIMEOUT' | 'CONFLUENCE_CANCELLED' | 'CONFLUENCE_OBSERVATION_CHANGED';
export class ConfluenceConnectorError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) { super('Confluence observation failed: ' + code); this.name = 'ConfluenceConnectorError'; this.code = code; }
}
interface ConfluenceSource {
  connectorId: string; origin: string; spaceId: string; readerId: string; principalDigest: string;
  scope: { tenantId: string; corpusId: string };
}
export interface ConfluenceConnectorConfig { source: ConfluenceSource; email: string; apiToken: string }
export interface ConfluenceObservedPage { pageId: string; title: string; version: number; bodyDigest: string; bodyBytes: number }
export interface ConfluenceObservation {
  schemaVersion: 'confluence-observation/v1'; source: ConfluenceSource; pages: ConfluenceObservedPage[];
  consistency: 'two-equal-observations'; permissionMapping: 'unverified'; queueDispatched: false; productionCapable: false; digest: string;
}
function fail(code: ErrorCode): never { throw new ConfluenceConnectorError(code); }
const hash = (value: unknown) => 'sha256:' + createHash('sha256').update(canonicalJson(value)).digest('hex');
function object(value: unknown, code: ErrorCode): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code);
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number, code: ErrorCode): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max || /[\u0000-\u001f\u007f]/.test(value)) fail(code);
  return value;
}
function id(value: unknown, code: ErrorCode): string {
  const result = text(value, 19, code);
  if (!/^[1-9][0-9]{0,18}$/.test(result)) fail(code);
  return result;
}
function origin(value: unknown): string {
  const invalid = 'CONFLUENCE_INVALID_CONFIG';
  let url: URL;
  try { url = new URL(text(value, 200, invalid)); } catch { return fail(invalid); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/'
    || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/.test(url.hostname)) fail(invalid);
  return url.origin;
}
function parseSource(value: unknown): ConfluenceSource {
  const code = 'CONFLUENCE_INVALID_CONFIG', raw = object(value, code), scope = object(raw.scope, code);
  const result = { connectorId: text(raw.connectorId, 128, code), origin: origin(raw.origin), spaceId: id(raw.spaceId, code),
    readerId: text(raw.readerId, 128, code), principalDigest: text(raw.principalDigest, 71, code),
    scope: { tenantId: text(scope.tenantId, 128, code), corpusId: text(scope.corpusId, 128, code) } };
  if (!/^sha256:[a-f0-9]{64}$/.test(result.principalDigest)) fail(code);
  return result;
}
export function resolveConfluenceConnector(env: Record<string, string | undefined>): ConfluenceConnectorConfig {
  const { email, apiToken } = credentials(env.CONFLUENCE_EMAIL, env.CONFLUENCE_API_TOKEN);
  return { email, apiToken, source: parseSource({ connectorId: env.RAG_CONFLUENCE_CONNECTOR_ID, origin: env.RAG_CONFLUENCE_ORIGIN,
    spaceId: env.RAG_CONFLUENCE_SPACE_ID, readerId: env.RAG_CONFLUENCE_READER_ID, principalDigest: hash(['confluence-principal/v1', email.toLowerCase()]),
    scope: { tenantId: env.RAG_TENANT_ID, corpusId: env.RAG_CORPUS_ID } }) };
}
function credentials(emailInput: unknown, tokenInput: unknown): { email: string; apiToken: string } {
  const code = 'CONFLUENCE_INVALID_CONFIG', email = text(emailInput, 320, code), apiToken = text(tokenInput, 4096, code);
  if (!/^[^\s:@]+@[^\s:@]+\.[^\s:@]+$/.test(email) || /\s/.test(apiToken)) fail(code);
  return { email, apiToken };
}
function pageOrder(a: ConfluenceObservedPage, b: ConfluenceObservedPage): number {
  return a.pageId.length - b.pageId.length || (a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : 0);
}
function parsePageResponse(value: unknown, source: ConfluenceSource) {
  const code = 'CONFLUENCE_INVALID_RESPONSE', raw = object(value, code), version = object(raw.version, code);
  if (raw.status !== 'current' || raw.spaceId !== source.spaceId || !Number.isSafeInteger(version.number) || Number(version.number) < 1) fail(code);
  const body = object(object(raw.body, code).atlas_doc_format, code);
  const bodyValue = body.value;
  if (body.representation !== 'atlas_doc_format' || typeof bodyValue !== 'string' || Buffer.byteLength(bodyValue) > CONFLUENCE_LIMITS.bodyBytes) fail(code);
  const adf = object(JSON.parse(bodyValue), code);
  if (adf.type !== 'doc' || adf.version !== 1 || !Array.isArray(adf.content)) fail(code);
  // Preserve all ADF nodes in the hash. This slice never executes macros or fetches linked media.
  const encoded = canonicalJson(adf);
  return { adf, page: { pageId: id(raw.id, code), title: text(raw.title, 512, code), version: version.number as number,
    bodyDigest: hash(adf), bodyBytes: Buffer.byteLength(encoded) } };
}
function observation(source: ConfluenceSource, pages: ConfluenceObservedPage[]): ConfluenceObservation {
  const base = { schemaVersion: 'confluence-observation/v1' as const, source, pages: [...pages].sort(pageOrder),
    consistency: 'two-equal-observations' as const, permissionMapping: 'unverified' as const, queueDispatched: false as const, productionCapable: false as const };
  return { ...base, digest: hash(base) };
}
function cursorFromUrl(value: unknown, source: ConfluenceSource): string {
  const code = 'CONFLUENCE_INVALID_RESPONSE';
  let url: URL;
  try { url = new URL(text(value, 4096, code), source.origin); } catch { return fail(code); }
  if (url.origin !== source.origin || url.username || url.password || url.hash
    || url.pathname !== `/wiki/api/v2/spaces/${source.spaceId}/pages`) fail(code);
  const fixed: Record<string, string> = { depth: 'all', status: 'current', 'body-format': 'atlas_doc_format', limit: String(CONFLUENCE_LIMITS.pageSize) };
  for (const key of url.searchParams.keys()) {
    if (url.searchParams.getAll(key).length !== 1 || key !== 'cursor' && (!Object.hasOwn(fixed, key) || url.searchParams.get(key) !== fixed[key])) fail(code);
  }
  return text(url.searchParams.get('cursor'), 2048, code);
}
function nextCursor(payload: Record<string, unknown>, headers: Headers, source: ConfluenceSource): string | undefined {
  const code = 'CONFLUENCE_INVALID_RESPONSE';
  const links = payload._links === undefined ? undefined : object(payload._links, code);
  const bodyCursor = links && Object.hasOwn(links, 'next') ? cursorFromUrl(links.next, source) : undefined;
  const header = headers.get('link');
  let headerCursor: string | undefined;
  if (header !== null) {
    if (header.length > 8192) fail(code);
    const pattern = /\s*<([^<>]+)>\s*;\s*rel="([a-z -]+)"\s*(?:,|$)/gy;
    let position = 0, count = 0;
    while (position < header.length) {
      pattern.lastIndex = position;
      const match = pattern.exec(header);
      if (!match || ++count > 8) fail(code);
      position = pattern.lastIndex;
      if (match[2].split(' ').includes('next')) {
        if (headerCursor !== undefined) fail(code);
        headerCursor = cursorFromUrl(match[1], source);
      }
    }
  }
  if (bodyCursor !== undefined && headerCursor !== undefined && bodyCursor !== headerCursor) fail(code);
  return bodyCursor ?? headerCursor;
}
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      onAbort = () => reject(new ConfluenceConnectorError('CONFLUENCE_TIMEOUT'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]);
  } finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
}

/** Read-only two-pass observation. Equal observations are not a remote transaction or an ACL grant. */
export async function observeConfluenceSpace(input: ConfluenceConnectorConfig,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<ConfluenceObservation> {
  const source = parseSource(input.source), { email, apiToken: token } = credentials(input.email, input.apiToken);
  if (source.principalDigest !== hash(['confluence-principal/v1', email.toLowerCase()])) fail('CONFLUENCE_INVALID_CONFIG');
  const providerFetch = options.fetch ?? fetch, authorization = 'Basic ' + Buffer.from(email + ':' + token).toString('base64');
  const total = new AbortController(), timer = setTimeout(() => total.abort(), CONFLUENCE_LIMITS.totalTimeoutMs);
  const callerSignal = options.signal;
  const signal = AbortSignal.any([total.signal, ...(callerSignal ? [callerSignal] : [])]);
  const expiresAt = performance.now() + CONFLUENCE_LIMITS.totalTimeoutMs;
  let consumedBytes = 0;
  const check = () => { if (callerSignal?.aborted) fail('CONFLUENCE_CANCELLED'); if (signal.aborted || performance.now() >= expiresAt) fail('CONFLUENCE_TIMEOUT'); };
  async function request(cursor?: string): Promise<{ payload: Record<string, unknown>; headers: Headers }> {
    check();
    const url = new URL(`/wiki/api/v2/spaces/${source.spaceId}/pages`, source.origin);
    for (const [key, value] of Object.entries({ depth: 'all', status: 'current', 'body-format': 'atlas_doc_format', limit: String(CONFLUENCE_LIMITS.pageSize) })) url.searchParams.set(key, value);
    if (cursor !== undefined) url.searchParams.set('cursor', cursor);
    const timeout = new AbortController(), requestTimer = setTimeout(() => timeout.abort(), CONFLUENCE_LIMITS.requestTimeoutMs);
    const requestSignal = AbortSignal.any([signal, timeout.signal]), deadline = performance.now() + CONFLUENCE_LIMITS.requestTimeoutMs;
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancelReader = () => {
      try {
        if (reader && response?.body?.locked) void reader.cancel().catch(() => {});
        else void response?.body?.cancel().catch(() => {});
      } catch { /* Never persist transport-owned errors or await noncooperative cancellation. */ }
    };
    const checkRequest = () => { check(); if (requestSignal.aborted || performance.now() >= deadline) fail('CONFLUENCE_TIMEOUT'); };
    requestSignal.addEventListener('abort', cancelReader, { once: true });
    async function performRequest() {
      try {
        try { response = await providerFetch(url, { method: 'GET', headers: { Accept: 'application/json', Authorization: authorization }, redirect: 'error', cache: 'no-store', signal: requestSignal }); }
        catch { checkRequest(); return fail('CONFLUENCE_UNAVAILABLE'); }
        checkRequest();
        if (!response.ok) {
          try { void response.body?.cancel().catch(() => {}); } catch { /* Preserve only the safe status code. */ }
          fail(response.status === 401 ? 'CONFLUENCE_UNAUTHORIZED' : response.status === 403 ? 'CONFLUENCE_FORBIDDEN'
            : response.status === 429 ? 'CONFLUENCE_RATE_LIMITED' : 'CONFLUENCE_UNAVAILABLE');
        }
        if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !response.body) fail('CONFLUENCE_INVALID_RESPONSE');
        const length = response.headers.get('content-length');
        if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > CONFLUENCE_LIMITS.responseBytes)) fail('CONFLUENCE_LIMIT');
        reader = response.body.getReader();
        let size = 0, drained = false; const chunks: Uint8Array[] = [];
        try {
          for (;;) {
            const part = await reader.read(); checkRequest();
            if (part.done) { drained = true; break; }
            size += part.value.byteLength; consumedBytes += part.value.byteLength;
            if (size > CONFLUENCE_LIMITS.responseBytes || consumedBytes > CONFLUENCE_LIMITS.totalBytes) fail('CONFLUENCE_LIMIT');
            chunks.push(part.value);
          }
        } finally {
          if (!drained) cancelReader();
          try { reader.releaseLock(); } catch { /* Abort may leave a noncooperative read pending. */ }
        }
        const payload = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))), 'CONFLUENCE_INVALID_RESPONSE');
        checkRequest(); return { payload, headers: response.headers };
      } catch (error) { cancelReader(); throw error; }
    }
    try { return await abortable(performRequest(), requestSignal); }
    catch (error) { timeout.abort(); cancelReader(); if (callerSignal?.aborted) fail('CONFLUENCE_CANCELLED'); throw error; }
    finally { clearTimeout(requestTimer); requestSignal.removeEventListener('abort', cancelReader); }
  }
  async function scan(): Promise<ConfluenceObservation> {
    const pages = new Map<string, ConfluenceObservedPage>(), cursors = new Set<string>();
    let cursor: string | undefined;
    for (let batch = 0; batch < CONFLUENCE_LIMITS.maxBatches; batch++) {
      const { payload, headers } = await request(cursor);
      if (!Array.isArray(payload.results) || payload.results.length > CONFLUENCE_LIMITS.pageSize) fail('CONFLUENCE_INVALID_RESPONSE');
      for (const raw of payload.results) {
        const { page } = parsePageResponse(raw, source);
        if (pages.has(page.pageId)) fail('CONFLUENCE_INVALID_RESPONSE');
        pages.set(page.pageId, page);
        if (pages.size > CONFLUENCE_LIMITS.maxItems) fail('CONFLUENCE_LIMIT');
      }
      cursor = nextCursor(payload, headers, source);
      if (cursor === undefined) { check(); return observation(source, [...pages.values()]); }
      if (cursors.has(cursor)) fail('CONFLUENCE_INVALID_RESPONSE');
      cursors.add(cursor);
    }
    return fail('CONFLUENCE_LIMIT');
  }
  try {
    check(); const first = await scan(), second = await scan(); check();
    if (first.digest !== second.digest) fail('CONFLUENCE_OBSERVATION_CHANGED');
    return first;
  } catch (error) { if (callerSignal?.aborted) fail('CONFLUENCE_CANCELLED'); if (error instanceof ConfluenceConnectorError) throw error; return fail('CONFLUENCE_INVALID_RESPONSE'); }
  finally { clearTimeout(timer); }
}

function parseObservation(value: unknown): ConfluenceObservation {
  try {
    const code = 'CONFLUENCE_INVALID_SNAPSHOT', raw = object(value, code);
    if (raw.schemaVersion !== 'confluence-observation/v1' || raw.consistency !== 'two-equal-observations' || raw.permissionMapping !== 'unverified'
      || raw.queueDispatched !== false || raw.productionCapable !== false || !Array.isArray(raw.pages) || raw.pages.length > CONFLUENCE_LIMITS.maxItems) fail(code);
    const source = parseSource(raw.source), seen = new Set<string>();
    const pages = raw.pages.map(value => {
      const item = object(value, code), pageId = id(item.pageId, code);
      if (seen.has(pageId) || !Number.isSafeInteger(item.version) || Number(item.version) < 1 || !Number.isSafeInteger(item.bodyBytes)
        || Number(item.bodyBytes) < 1 || Number(item.bodyBytes) > CONFLUENCE_LIMITS.bodyBytes
        || typeof item.bodyDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(item.bodyDigest)) fail(code);
      seen.add(pageId);
      return { pageId, title: text(item.title, 512, code), version: item.version as number, bodyDigest: item.bodyDigest, bodyBytes: item.bodyBytes as number };
    });
    const result = observation(source, pages);
    if (result.digest !== raw.digest || canonicalJson(result) !== canonicalJson(raw)) fail(code);
    return result;
  } catch { return fail('CONFLUENCE_INVALID_SNAPSHOT'); }
}
/** Integrity binding only, never an ACL or queue admission grant. Returned JSON is owned by this call. */
export function verifyConfluencePagePayload(observationInput: unknown, payload: unknown) {
  try {
    const observed = parseObservation(observationInput), { page, adf } = parsePageResponse(payload, observed.source);
    const expected = observed.pages.find(item => item.pageId === page.pageId);
    if (!expected || canonicalJson(expected) !== canonicalJson(page)) fail('CONFLUENCE_OBSERVATION_CHANGED');
    return { source: observed.source, observationDigest: observed.digest, page, adf };
  } catch (error) { if (error instanceof ConfluenceConnectorError) throw error; return fail('CONFLUENCE_INVALID_RESPONSE'); }
}
/** Own the selected page and credentials before any authorization/network await. */
export function captureConfluencePageSelection(configInput: ConfluenceConnectorConfig, observationInput: unknown, pageIdInput: unknown) {
  try {
    const config = JSON.parse(canonicalJson(configInput)) as ConfluenceConnectorConfig;
    const source = parseSource(config.source), credential = credentials(config.email, config.apiToken);
    if (source.principalDigest !== hash(['confluence-principal/v1', credential.email.toLowerCase()])) fail('CONFLUENCE_INVALID_CONFIG');
    const observed = parseObservation(JSON.parse(canonicalJson(observationInput))), pageId = id(pageIdInput, 'CONFLUENCE_INVALID_SNAPSHOT');
    const page = observed.pages.find(item => item.pageId === pageId);
    if (!page || canonicalJson(source) !== canonicalJson(observed.source)) return fail('CONFLUENCE_INVALID_SNAPSHOT');
    return { config: { source, ...credential }, observation: observed, page };
  } catch (error) { if (error instanceof ConfluenceConnectorError) throw error; return fail('CONFLUENCE_INVALID_CONFIG'); }
}

/** Fetch current ADF, then compare the entire observed page. A historical version
 * query could hide intervening edits, so it must never be used as a fallback. */
export async function readConfluenceObservedPage(config: ConfluenceConnectorConfig, observationInput: unknown, pageId: unknown,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {}) {
  const selected = captureConfluencePageSelection(config, observationInput, pageId);
  const providerFetch = options.fetch ?? fetch, caller = options.signal, timeout = new AbortController();
  const signal = AbortSignal.any([timeout.signal, ...(caller ? [caller] : [])]);
  const deadline = performance.now() + CONFLUENCE_LIMITS.requestTimeoutMs;
  const timer = setTimeout(() => timeout.abort(), CONFLUENCE_LIMITS.requestTimeoutMs);
  let response: Response | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => { try { if (reader) void reader.cancel().catch(() => {}); else void response?.body?.cancel().catch(() => {}); } catch { /* Transport errors must not expose credentials. */ } };
  const check = () => { if (caller?.aborted) fail('CONFLUENCE_CANCELLED'); if (signal.aborted || performance.now() >= deadline) fail('CONFLUENCE_TIMEOUT'); };
  signal.addEventListener('abort', cancel, { once: true });
  async function request() {
    try {
    check();
    const url = new URL(`/wiki/api/v2/pages/${selected.page.pageId}`, selected.config.source.origin);
    url.searchParams.set('body-format', 'atlas_doc_format'); url.searchParams.set('status', 'current');
    const authorization = 'Basic ' + Buffer.from(selected.config.email + ':' + selected.config.apiToken).toString('base64');
    try { response = await providerFetch(url, { method: 'GET', headers: { Accept: 'application/json', Authorization: authorization }, redirect: 'error', cache: 'no-store', signal }); }
    catch { check(); return fail('CONFLUENCE_UNAVAILABLE'); }
    check();
    if (!response.ok) fail(response.status === 404 || response.status === 412 ? 'CONFLUENCE_OBSERVATION_CHANGED'
      : response.status === 401 ? 'CONFLUENCE_UNAUTHORIZED' : response.status === 403 ? 'CONFLUENCE_FORBIDDEN'
      : response.status === 429 ? 'CONFLUENCE_RATE_LIMITED' : 'CONFLUENCE_UNAVAILABLE');
    if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !response.body) fail('CONFLUENCE_INVALID_RESPONSE');
    const length = response.headers.get('content-length');
    if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > CONFLUENCE_LIMITS.responseBytes)) fail('CONFLUENCE_LIMIT');
    reader = response.body.getReader();
    const chunks: Uint8Array[] = []; let size = 0;
    for (;;) {
      const part = await reader.read(); check(); if (part.done) break;
      size += part.value.byteLength;
      if (size > CONFLUENCE_LIMITS.responseBytes || chunks.length >= 2048) fail('CONFLUENCE_LIMIT');
      chunks.push(part.value);
    }
    reader.releaseLock(); reader = undefined;
    const payload: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    check();
    const verified = verifyConfluencePagePayload(selected.observation, payload);
    if (verified.page.pageId !== selected.page.pageId) fail('CONFLUENCE_OBSERVATION_CHANGED');
    check(); return payload;
    } catch (error) { cancel(); throw error; }
    finally { try { reader?.releaseLock(); } catch { /* A noncooperative pending read cannot delay cancellation. */ } }
  }
  try { return await abortable(request(), signal); }
  catch (error) { timeout.abort(); cancel(); if (caller?.aborted) fail('CONFLUENCE_CANCELLED'); if (error instanceof ConfluenceConnectorError) throw error; return fail('CONFLUENCE_INVALID_RESPONSE'); }
  finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); }
}
export function planConfluenceSync(currentInput: unknown, previousInput?: unknown) {
  const current = parseObservation(currentInput), previous = previousInput === undefined ? undefined : parseObservation(previousInput);
  if (previous && hash(previous.source) !== hash(current.source)) fail('CONFLUENCE_INVALID_SNAPSHOT');
  const prior = new Map(previous?.pages.map(page => [page.pageId, page]) ?? []);
  const added: ConfluenceObservedPage[] = [], changed: Array<{ pageId: string; beforeVersion: number; after: ConfluenceObservedPage; unversionedChange: boolean }> = [], unchanged: string[] = [];
  for (const page of current.pages) {
    const before = prior.get(page.pageId); prior.delete(page.pageId);
    if (!before) { added.push(page); continue; }
    if (page.version < before.version) fail('CONFLUENCE_OBSERVATION_CHANGED');
    if (canonicalJson(page) === canonicalJson(before)) unchanged.push(page.pageId);
    else changed.push({ pageId: page.pageId, beforeVersion: before.version, after: page, unversionedChange: before.version === page.version });
  }
  return { schemaVersion: 'confluence-sync-plan/v1' as const, sourceDigest: hash(current.source), baselineDigest: previous?.digest ?? null,
    observationDigest: current.digest, added, changed, unchanged,
    noLongerVisible: [...prior.values()].sort(pageOrder).map(page => ({ pageId: page.pageId, reason: 'not-visible-in-current-observation' as const })),
    permissionMapping: 'unverified' as const, dispatchAllowed: false as const, checkpointAdvanced: false as const };
}
