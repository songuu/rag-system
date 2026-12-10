import { parseMetadataSchema } from '../documents/metadata-form-contract';

type WorkspaceRole = 'viewer' | 'member' | 'admin' | 'owner';
export interface KnowledgeWorkspaceChoice { readonly tenantId: string; readonly corpusId: string; readonly role: WorkspaceRole }
export interface KnowledgeWorkspaceSelection {
  readonly mode: 'oidc' | 'legacy'; readonly principalId: string | null;
  readonly tenantId: string | null; readonly corpusId: string | null; readonly role: WorkspaceRole | null; readonly key: string;
}
export type KnowledgeWorkspaceDirectory =
  | Readonly<{ mode: 'oidc'; principalId: string; displayName?: string; choices: readonly Readonly<KnowledgeWorkspaceChoice>[] }>
  | Readonly<{ mode: 'legacy'; selection: KnowledgeWorkspaceSelection }>
  | Readonly<{ mode: 'anonymous' }>;
interface TransportOptions { origin: string; fetcher: typeof fetch; signal?: AbortSignal }
interface IssuedSelection { origin: string }
const directories = new WeakMap<object, { origin: string }>();
const selections = new WeakMap<object, IssuedSelection>();
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_JSON_BYTES = 128 * 1024;
const API_PREFIX = '/rag-api';
const SESSION_PATH = API_PREFIX + '/auth/session';
const roles = new Set(['viewer', 'member', 'admin', 'owner']);

export class KnowledgeWorkspaceContextChangedError extends Error {
  readonly code = 'KNOWLEDGE_WORKSPACE_CONTEXT_CHANGED';
  constructor() {
    super('当前账号或知识库授权无法确认，请重新读取授权目录并核对原操作结果。原请求不会自动重发。');
    this.name = 'KnowledgeWorkspaceContextChangedError';
  }
}
export class KnowledgeWorkspaceDirectoryError extends Error {
  readonly code = 'KNOWLEDGE_WORKSPACE_DIRECTORY_UNAVAILABLE';
  constructor() {
    super('无法读取当前账号和知识库授权，请稍后重试。');
    this.name = 'KnowledgeWorkspaceDirectoryError';
  }
}
function safeDirectoryFailure(error: unknown, signal?: AbortSignal): Error {
  let reason = error, aborted = false, name: unknown;
  try { aborted = signal?.aborted === true; if (aborted) reason = signal!.reason; } catch { /* Only fixed messages may cross this boundary. */ }
  try { if (reason && typeof reason === 'object') name = (reason as { name?: unknown }).name; } catch { /* Hostile error getters carry no displayable context. */ }
  if (name === 'TimeoutError') return new DOMException('知识库授权目录读取已超时，请稍后重试。', 'TimeoutError');
  if (aborted || name === 'AbortError') return new DOMException('知识库授权目录读取已取消。', 'AbortError');
  // JSON.parse and transport errors can contain private response snippets.
  // The shell displays Error.message, so never forward those errors or causes.
  return new KnowledgeWorkspaceDirectoryError();
}
function invalid(): Error { return new Error('知识库选择或请求范围无效，请从当前授权目录重新选择。'); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
function identifier(value: unknown): string { if (typeof value !== 'string' || !SAFE_ID.test(value)) throw invalid(); return value; }
function normalizedOrigin(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw invalid();
  return url.origin;
}
function deadline(signals: (AbortSignal | null | undefined)[], milliseconds = 30_000) {
  const signal = AbortSignal.any([...signals.filter((s): s is AbortSignal => !!s), AbortSignal.timeout(milliseconds)]);
  const expires = performance.now() + milliseconds;
  return { signal, check() { signal.throwIfAborted(); if (performance.now() >= expires) throw new DOMException('知识库请求已超时。', 'TimeoutError'); } };
}
function discard(response: Response) { try { void response.body?.cancel().catch(() => {}); } catch { /* A consumed response has nothing left to expose. */ } }
async function bounded<T>(port: () => Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const abort = () => { if (!settled) { settled = true; reject(signal.reason); } };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return port(); }).then(value => {
      signal.removeEventListener('abort', abort);
      if (settled || signal.aborted) { late?.(value); if (!settled) reject(signal.reason); return; }
      settled = true; resolve(value);
    }, error => { signal.removeEventListener('abort', abort); if (!settled) { settled = true; reject(error); } });
  });
}
async function json(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok || !response.body) { discard(response); throw invalid(); }
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_JSON_BYTES)) { discard(response); throw invalid(); }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const part = await bounded(() => reader.read(), signal);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_JSON_BYTES) throw invalid();
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) { void reader.cancel().catch(() => {}); throw error; }
  finally { try { reader.releaseLock(); } catch { /* Abort can leave a non-cooperative read pending. */ } }
}
type Session = Readonly<{ mode: 'legacy' }> | Readonly<{ mode: 'anonymous' }> | Readonly<{
  mode: 'oidc'; principalId: string; displayName?: string; choices: readonly Readonly<KnowledgeWorkspaceChoice>[]; csrfToken?: string;
}>;
function parseSession(raw: unknown): Session {
  const body = object(raw);
  if (body.enabled === false && body.authenticated === false) return { mode: 'legacy' };
  if (body.enabled === true && body.authenticated === false) return { mode: 'anonymous' };
  if (body.enabled !== true || body.authenticated !== true) throw invalid();
  const principal = object(body.principal), principalId = identifier(principal.id);
  if (principal.displayName !== undefined && (typeof principal.displayName !== 'string' || principal.displayName.length > 256 || /[\u0000-\u001f\u007f]/.test(principal.displayName))) throw invalid();
  if (!Array.isArray(body.knowledgeBases) || body.knowledgeBases.length > 1000) throw invalid();
  const seen = new Set<string>();
  const choices = body.knowledgeBases.map(value => {
    const item = object(value), tenantId = identifier(item.tenantId), corpusId = identifier(item.corpusId), key = JSON.stringify([tenantId, corpusId]);
    if (seen.has(key) || typeof item.role !== 'string' || !roles.has(item.role)) throw invalid();
    seen.add(key); return Object.freeze({ tenantId, corpusId, role: item.role as WorkspaceRole });
  });
  return { mode: 'oidc', principalId, displayName: principal.displayName as string | undefined,
    choices: Object.freeze(choices), csrfToken: typeof body.csrfToken === 'string' ? body.csrfToken : undefined };
}
async function readSession(options: TransportOptions, origin: string, signal: AbortSignal, checkParent: () => void): Promise<Session> {
  const budget = deadline([signal]); let response: Response | undefined;
  const check = () => { checkParent(); budget.check(); };
  try {
    check();
    response = await bounded(() => options.fetcher(new URL(SESSION_PATH, origin), {
      signal: budget.signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    }), budget.signal, discard);
    check(); const session = parseSession(await json(response, budget.signal)); check(); return session;
  } catch (error) { if (response) discard(response); throw error; }
}
function issue(origin: string, value: Omit<KnowledgeWorkspaceSelection, 'key'>): KnowledgeWorkspaceSelection {
  const selection = Object.freeze({ ...value, key: JSON.stringify([value.mode, value.principalId, value.tenantId, value.corpusId, value.role]) });
  selections.set(selection, { origin }); return selection;
}
async function readDirectory(options: TransportOptions, origin: string, budget: ReturnType<typeof deadline>): Promise<KnowledgeWorkspaceDirectory> {
  const session = await readSession(options, origin, budget.signal, budget.check); budget.check();
  if (session.mode === 'anonymous') return Object.freeze({ mode: 'anonymous' });
  if (session.mode === 'legacy') {
    const response = await bounded(() => options.fetcher(new URL(API_PREFIX + '/documents/metadata-schema', origin), {
      signal: budget.signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    }), budget.signal, discard);
    const schema = parseMetadataSchema(await json(response, budget.signal)); budget.check();
    return Object.freeze({ mode: 'legacy', selection: issue(origin, { mode: 'legacy', principalId: null,
      tenantId: schema.enabled ? schema.scope.tenantId : null, corpusId: schema.enabled ? schema.scope.corpusId : null, role: null }) });
  }
  const directory = Object.freeze({ mode: 'oidc' as const, principalId: session.principalId, displayName: session.displayName, choices: session.choices });
  directories.set(directory, { origin }); return directory;
}
export async function loadKnowledgeWorkspaceDirectory(options: TransportOptions): Promise<KnowledgeWorkspaceDirectory> {
  let budget: ReturnType<typeof deadline> | undefined;
  try {
    const origin = normalizedOrigin(options.origin);
    budget = deadline([options.signal]);
    return await readDirectory(options, origin, budget);
  } catch (error) { throw safeDirectoryFailure(error, budget?.signal); }
}
export function selectKnowledgeWorkspace(directory: KnowledgeWorkspaceDirectory, choice: { tenantId: string; corpusId: string }): KnowledgeWorkspaceSelection {
  const issued = directories.get(directory);
  if (!issued || directory.mode !== 'oidc') throw invalid();
  const tenantId = identifier(choice.tenantId), corpusId = identifier(choice.corpusId);
  const selected = directory.choices.find(item => item.tenantId === tenantId && item.corpusId === corpusId);
  if (!selected) throw invalid();
  return issue(issued.origin, { mode: 'oidc', principalId: directory.principalId, tenantId, corpusId, role: selected.role });
}
function checkedRequest(selection: KnowledgeWorkspaceSelection, origin: string, input: RequestInfo | URL, init?: RequestInit) {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : undefined;
  const url = new URL(request?.url ?? String(input), origin);
  if (url.origin !== origin || url.username || url.password || url.hash || !url.pathname.startsWith(API_PREFIX + '/')
    || url.pathname.startsWith(API_PREFIX + '/auth/') || /%2f|%5c|%00/i.test(url.pathname)) throw invalid();
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase(), headers = new Headers(init?.headers ?? request?.headers);
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)
    || headers.has('authorization') || headers.has('cookie') || headers.has('proxy-authorization')
    || init?.credentials && init.credentials !== 'same-origin' || request && request.credentials !== 'same-origin'
    || init?.redirect && init.redirect !== 'error' || request?.redirect === 'manual'
    || init?.mode && !['cors', 'same-origin'].includes(init.mode) || request?.mode === 'no-cors') throw invalid();
  for (const [header, value] of [['x-rag-workspace-id', selection.tenantId], ['x-rag-corpus-id', selection.corpusId], ['x-rag-expected-principal-id', selection.principalId]] as const) {
    if (headers.has(header) && (value === null || headers.get(header) !== value)) throw invalid();
    if (value !== null) headers.set(header, value);
  }
  for (const [name, value] of [['tenantId', selection.tenantId], ['workspaceId', selection.tenantId], ['corpusId', selection.corpusId]] as const) {
    const values = url.searchParams.getAll(name);
    if (values.length > 1 || values.length === 1 && (value === null || values[0] !== value)) throw invalid();
  }
  const parts = url.pathname.slice(API_PREFIX.length + 1).split('/').map(part => decodeURIComponent(part));
  if (parts.some(part => part === '.' || part === '..' || /[%/\\\u0000-\u001f\u007f]/.test(part))) throw invalid();
  if (parts[0] === 'knowledge-bases' && (selection.corpusId === null || parts[1] !== selection.corpusId)) throw invalid();
  // The existing raw receiver accepts 50MiB with a 125-second client budget.
  // Retained-source recovery shares that bounded receiver budget. Shorter
  // caller signals still win; cancellation and all other routes retain
  // the ordinary 30-second cap. This is not a caller-configurable deadline.
  const upload = method === 'POST' && url.pathname === API_PREFIX + '/documents/publications' && !url.searchParams.has('action');
  const retry=method==='POST'&&url.pathname===API_PREFIX+'/documents/publications'
    &&url.searchParams.getAll('action').length===1&&url.searchParams.get('action')==='retry'
    &&[...url.searchParams.keys()].every(key=>key==='action');
  return { request, method, headers, milliseconds: upload||retry ? 125_000 : 30_000 };
}
function sameSession(selection: KnowledgeWorkspaceSelection, session: Session): boolean {
  if (selection.mode === 'legacy') return session.mode === 'legacy';
  return session.mode === 'oidc' && session.principalId === selection.principalId
    && session.choices.some(choice => choice.tenantId === selection.tenantId && choice.corpusId === selection.corpusId && choice.role === selection.role);
}
export function createKnowledgeWorkspaceFetch(selection: KnowledgeWorkspaceSelection,
  options: TransportOptions & { onInvalidated?: () => void }): typeof fetch {
  const issued = selections.get(selection), origin = normalizedOrigin(options.origin);
  if (!issued || issued.origin !== origin) throw invalid();
  let invalidated = false;
  const invalidate = () => { if (!invalidated) { invalidated = true; try { options.onInvalidated?.(); } catch { /* Notification cannot replace the original scope failure. */ } } };
  return async (input, init) => {
    if (invalidated) throw new KnowledgeWorkspaceContextChangedError();
    // Capture the native request before any session IO. Reading the caller's
    // URL or RequestInit again after that await could send a different target,
    // method or body than the one whose scope was checked. Request snapshots
    // body metadata/bytes with native semantics; no upload body is read in JS.
    const capturedInit = { ...init };
    const capturedInput = input instanceof Request ? input : new URL(String(input), origin).href;
    const snapshot = new Request(capturedInput, capturedInit);
    const checked = checkedRequest(selection, origin, snapshot, { redirect: capturedInit.redirect });
    const budget = deadline([options.signal, snapshot.signal], checked.milliseconds);
    budget.check(); let response: Response | undefined;
    try {
      const session = await readSession(options, origin, budget.signal, budget.check); budget.check();
      if (!sameSession(selection, session)) throw new KnowledgeWorkspaceContextChangedError();
      if (!['GET', 'HEAD', 'OPTIONS'].includes(checked.method) && selection.mode === 'oidc') {
        if (session.mode !== 'oidc' || !session.csrfToken || !/^[A-Za-z0-9_-]{43}$/.test(session.csrfToken)) throw new KnowledgeWorkspaceContextChangedError();
        checked.headers.set('x-rag-csrf-token', session.csrfToken);
      }
      response = await bounded(() => options.fetcher(snapshot, { headers: checked.headers,
        signal: budget.signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store' }), budget.signal, discard);
      budget.check();
      const observed = await readSession(options, origin, budget.signal, budget.check); budget.check();
      if (!sameSession(selection, observed)) throw new KnowledgeWorkspaceContextChangedError();
      if (response.status === 409) {
        const clone = response.clone();
        const payload = object(await json(new Response(clone.body, { status: 200, headers: clone.headers }), budget.signal)); budget.check();
        if (payload.error && object(payload.error).code === 'RAG_PRINCIPAL_CHANGED') throw new KnowledgeWorkspaceContextChangedError();
      }
      return response;
    } catch {
      if (response) discard(response);
      // A failed post-write observation cannot establish whether the mutation
      // committed. Throwing keeps the caller's original unknown-write ticket.
      if (budget.signal.aborted) throw budget.signal.reason;
      invalidate(); throw new KnowledgeWorkspaceContextChangedError();
    }
  };
}
