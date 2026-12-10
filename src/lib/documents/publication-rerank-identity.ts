import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { canonicalJson } from '../rag/eval/canonical-json';
import type { RerankerInput, RerankerOutput, RerankerProvider } from '../rag/retrieval/rerank-providers';

export interface RerankIdentity {
  readonly profile: 'publication-rerank-identity/v1';
  readonly provider: 'siliconflow' | 'cohere' | 'voyage';
  readonly model: string;
  readonly revision: string;
  readonly deploymentDigest: string;
}
declare const deploymentBrand: unique symbol;
export interface RerankDeployment { readonly [deploymentBrand]: true }
export interface VerifiedRerankPort {
  observe(signal: AbortSignal): Promise<unknown>;
  rerank(request: {
    query: string; documents: readonly { id: string; content: string }[]; topN: number;
    invocationId: string; requestDigest: string; signal: AbortSignal;
  }): Promise<unknown>;
}
interface ExecutionBinding {
  query: string; tenantId: string; corpusId: string;
  knowledgeConfig: { source: 'active'; revision: string; configDigest: string; indexFingerprint: string };
  viewDigest: string;
}
export interface VerifiedRerankExecution {
  readonly identity: RerankIdentity;
  readonly queryDigest: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly knowledgeConfig: Readonly<ExecutionBinding['knowledgeConfig']>;
  readonly viewDigest: string;
  readonly status: 'completed' | 'empty';
  readonly actualInvocation: boolean;
  readonly candidateCount: number;
  readonly invocationId: string;
  readonly requestDigest: string;
}
interface Deployment { pin: RerankIdentity; observe: VerifiedRerankPort['observe']; rerank: VerifiedRerankPort['rerank'] }
interface Invocation { identity?: RerankIdentity; invocationId: string; requestDigest: string; candidateCount: number }
interface ObservationScope { active: boolean }
interface ExecutionScope {
  active: boolean; failed: boolean; phase: 'idle' | 'running' | 'completed' | 'empty';
  deployment: Deployment; binding: ExecutionBinding; signal: AbortSignal; timeoutMs: number;
  provider?: RerankerProvider; invocation?: Invocation; observationToken?: ObservationScope;
}
// Next route chunks and source-loaded eval entrypoints share the SAME opaque
// authority. No JSON field, exported constructor or shape can mint a handle.
const globals = globalThis as typeof globalThis & { __ragVerifiedPublicationRerankV1?: {
  deployments: WeakMap<RerankDeployment, Deployment>; scopes: AsyncLocalStorage<ExecutionScope>;
  responses: WeakMap<Response, VerifiedRerankExecution>;
  observationScopes?: AsyncLocalStorage<ObservationScope>; responseObservations?: WeakMap<Response, ObservationScope>;
} };
const registry = globals.__ragVerifiedPublicationRerankV1 ??= {
  deployments: new WeakMap<RerankDeployment, Deployment>(), scopes: new AsyncLocalStorage<ExecutionScope>(),
  responses: new WeakMap<Response, VerifiedRerankExecution>(),
};
// Older loaded chunks may already own the registry; add new authority maps
// without replacing their handles, active execution scopes or receipts.
const observationScopes = registry.observationScopes ??= new AsyncLocalStorage<ObservationScope>();
const responseObservations = registry.responseObservations ??= new WeakMap<Response, ObservationScope>();
const LIMITS = Object.freeze({ candidates: 50, documentBytes: 32768, totalBytes: 262144, queryBytes: 8000,
  timeoutMs: 8000, responseBytes: 16 * 1024 * 1024 });
type FailureCode = 'invalid-deployment' | 'invalid-identity' | 'identity-mismatch' | 'invalid-binding'
  | 'invalid-input' | 'invalid-response' | 'scope-unavailable' | 'scope-conflict' | 'config-mismatch'
  | 'execution-incomplete' | 'observation-mismatch' | 'response-replay' | 'cancelled' | 'deadline-exceeded' | 'port-failed' | 'operation-failed';
function failure(code: FailureCode): Error {
  return Object.assign(new Error(`[publication-rerank identity] ${code}`), { code: 'PUBLICATION_RERANK_IDENTITY_UNAVAILABLE' });
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
}
function data(value: unknown): unknown { return JSON.parse(canonicalJson(value)); }
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('invalid-input');
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).length !== keys.length || keys.some(key => !Object.hasOwn(fields, key))) throw failure('invalid-input');
  return fields;
}
function text(value: unknown, maxBytes = 512): string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)
    || Buffer.byteLength(value) > maxBytes) throw failure('invalid-input');
  return value;
}
function identifier(value: unknown): string {
  const result = text(value, 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(result)) throw failure('invalid-input');
  return result;
}
function ordinaryRows(input: unknown): unknown[] {
  if (!input || typeof input !== 'object' || types.isProxy(input) || !Array.isArray(input)
    || Object.getPrototypeOf(input) !== Array.prototype || input.length < 1 || input.length > LIMITS.candidates) throw failure('invalid-input');
  const keys = Reflect.ownKeys(input);
  if (keys.length !== input.length + 1) throw failure('invalid-input');
  const result: unknown[] = [];
  for (let index = 0; index < input.length; index++) {
    const property = Object.getOwnPropertyDescriptor(input, String(index));
    if (!property || !Object.hasOwn(property, 'value') || !property.enumerable) throw failure('invalid-input');
    result.push(property.value);
  }
  return result;
}
function digest(value: unknown): string {
  if (typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value)) throw failure('invalid-input');
  return value;
}
function hash(value: string): string { return 'sha256:' + createHash('sha256').update(value, 'utf8').digest('hex'); }
function identity(value: unknown): RerankIdentity {
  try {
    const v = record(data(value), ['profile', 'provider', 'model', 'revision', 'deploymentDigest']);
    if (v.profile !== 'publication-rerank-identity/v1' || !['siliconflow', 'cohere', 'voyage'].includes(v.provider as string)) throw failure('invalid-identity');
    return freeze({ profile: 'publication-rerank-identity/v1', provider: v.provider as RerankIdentity['provider'],
      model: text(v.model), revision: digest(v.revision), deploymentDigest: digest(v.deploymentDigest) });
  } catch { throw failure('invalid-identity'); }
}
function checkedBinding(value: unknown): ExecutionBinding {
  try {
    const v = record(data(value), ['query', 'tenantId', 'corpusId', 'knowledgeConfig', 'viewDigest']);
    const k = record(v.knowledgeConfig, ['source', 'revision', 'configDigest', 'indexFingerprint']);
    if (k.source !== 'active' || typeof k.revision !== 'string' || !/^[1-9][0-9]{0,18}$/.test(k.revision)) throw failure('invalid-binding');
    const query = checkedQuery(v.query);
    return freeze({ query, tenantId: identifier(v.tenantId), corpusId: identifier(v.corpusId),
      knowledgeConfig: { source: 'active', revision: k.revision, configDigest: digest(k.configDigest), indexFingerprint: digest(k.indexFingerprint) },
      viewDigest: digest(v.viewDigest) });
  } catch { throw failure('invalid-binding'); }
}
function checkedQuery(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > LIMITS.queryBytes) throw failure('invalid-input');
  // canonicalJson rejects lone surrogates rather than hashing lossy UTF-8.
  canonicalJson(value); return value;
}
function deployment(handle: RerankDeployment): Deployment {
  const value = registry.deployments.get(handle);
  if (!value) throw failure('invalid-deployment');
  return value;
}
function assertIdentity(actual: unknown, expected: RerankIdentity): RerankIdentity {
  const observed = identity(actual);
  if (canonicalJson(observed) !== canonicalJson(expected)) throw failure('identity-mismatch');
  return observed;
}
function assertScope(scope: ExecutionScope): void {
  if (!scope.active || scope.failed || registry.scopes.getStore() !== scope || scope.signal.aborted
    || scope.observationToken && !scope.observationToken.active) throw failure('scope-unavailable');
}
function timeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > LIMITS.timeoutMs) throw failure('invalid-input');
  return value;
}
interface Budget { signal: AbortSignal; check(): void; run<T>(operation: () => Promise<T>): Promise<T> }
async function bounded<T>(signal: AbortSignal, timeoutMs: number, operation: (budget: Budget) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const deadline = performance.now() + timeoutMs;
  const check = () => {
    if (signal.aborted) throw failure('cancelled');
    if (combined.aborted || performance.now() >= deadline) { controller.abort(); throw failure('deadline-exceeded'); }
  };
  let rejectAbort: (reason: unknown) => void = () => {};
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  // Initial deadline checks may abort before the first race subscribes. Observe
  // that rejection immediately while preserving the original rejecting promise.
  void aborted.catch(() => {});
  const onAbort = () => rejectAbort(failure(signal.aborted ? 'cancelled' : 'deadline-exceeded'));
  combined.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const run = async <U>(invoke: () => Promise<U>): Promise<U> => {
    check();
    let pending: Promise<U>;
    try { pending = Promise.resolve(invoke()); } catch { throw failure('port-failed'); }
    const result = await Promise.race([pending, aborted]); check(); return result;
  };
  try {
    check();
    const result = await operation({ signal: combined, check, run });
    check(); return result;
  } finally { clearTimeout(timer); combined.removeEventListener('abort', onAbort); }
}

/** Constructing a server-owned handle pins expected bytes; it performs no IO. */
export function createRerankDeployment(pin: unknown, port: VerifiedRerankPort): RerankDeployment {
  try {
    const frozenPin = identity(pin);
    const observe = port?.observe, rerank = port?.rerank;
    if (typeof observe !== 'function' || typeof rerank !== 'function') throw failure('invalid-deployment');
    const handle = Object.freeze(Object.create(null)) as RerankDeployment;
    registry.deployments.set(handle, { pin: frozenPin, observe: observe.bind(port), rerank: rerank.bind(port) });
    return handle;
  } catch { throw failure('invalid-deployment'); }
}
export async function observeRerankDeployment(handle: RerankDeployment, signal: AbortSignal): Promise<RerankIdentity> {
  try {
    const selected = deployment(handle);
    return await bounded(signal, LIMITS.timeoutMs, async budget => assertIdentity(await budget.run(() => selected.observe(budget.signal)), selected.pin));
  } catch { throw failure('identity-mismatch'); }
}

/** Only an active server execution can resolve this provider; no scope leaves
 * normal production selection unchanged in the caller. */
export function resolveVerifiedPublicationReranker(config: { enabled: boolean; provider?: string; model?: string }): RerankerProvider | undefined {
  const scope = registry.scopes.getStore(); if (!scope) return undefined;
  try {
    assertScope(scope);
    const value = record(data(config), ['enabled', 'provider', 'model']);
    if (value.enabled !== true || value.provider !== scope.deployment.pin.provider || value.model !== scope.deployment.pin.model) throw failure('config-mismatch');
    return scope.provider ??= Object.freeze({ name: scope.deployment.pin.provider, model: scope.deployment.pin.model,
      rerank: (query: string, documents: RerankerInput[], topN?: number, options?: { signal?: AbortSignal }) =>
        invoke(scope, query, documents, topN, options?.signal) });
  } catch { scope.failed = true; throw failure('config-mismatch'); }
}
function requestDigest(query: string, documents: readonly RerankerInput[], topN: number): string {
  return hash(canonicalJson({ queryDigest: hash(query), topN,
    documents: documents.map(item => ({ id: item.id, contentDigest: hash(item.content) })) }));
}
async function invoke(scope: ExecutionScope, query: string, input: RerankerInput[], topN: number | undefined, signal?: AbortSignal): Promise<RerankerOutput[]> {
  try {
    assertScope(scope);
    if (scope.phase !== 'idle') throw failure('scope-conflict');
    // Reserve synchronously so two calls in Promise.all cannot both enter IO.
    scope.phase = 'running';
    if (checkedQuery(query) !== scope.binding.query) throw failure('invalid-input');
    const candidates = ordinaryRows(input);
    let totalBytes = 0;
    const ids = new Set<string>();
    // Snapshot each closed row individually: JSON escaping can exceed 256 KiB
    // despite the admitted UTF-8 body total remaining within its own limit.
    const documents = candidates.map(row => {
      const value = record(data(row), ['id', 'content']); const id = text(value.id);
      if (ids.has(id) || typeof value.content !== 'string' || !value.content.trim()) throw failure('invalid-input');
      ids.add(id); const bytes = Buffer.byteLength(value.content); totalBytes += bytes;
      if (bytes > LIMITS.documentBytes || totalBytes > LIMITS.totalBytes) throw failure('invalid-input');
      return Object.freeze({ id, content: value.content });
    });
    const count = topN ?? documents.length;
    if (!Number.isSafeInteger(count) || count !== documents.length) throw failure('invalid-input');
    const invocation = { invocationId: randomUUID(), requestDigest: requestDigest(query, documents, count), candidateCount: documents.length };
    scope.invocation = invocation;
    const combined = AbortSignal.any([scope.signal, ...(signal ? [signal] : [])]);
    return await bounded(combined, scope.timeoutMs, async budget => {
      const check = () => { assertScope(scope); budget.check(); };
      check(); assertIdentity(await budget.run(() => scope.deployment.observe(budget.signal)), scope.deployment.pin);
      check();
      const raw = await budget.run(() => scope.deployment.rerank(Object.freeze({ query, documents: Object.freeze(documents), topN: count,
        invocationId: invocation.invocationId, requestDigest: invocation.requestDigest, signal: budget.signal })));
      check();
      const result = record(data(raw), ['identity', 'invocationId', 'requestDigest', 'ranking']);
      assertIdentity(result.identity, scope.deployment.pin);
      if (result.invocationId !== invocation.invocationId || result.requestDigest !== invocation.requestDigest
        || !Array.isArray(result.ranking) || result.ranking.length !== documents.length) throw failure('invalid-response');
      const seen = new Set<number>();
      const rows = result.ranking.map(value => {
        const row = record(value, ['index', 'score']);
        const index = row.index, score = row.score;
        if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= documents.length || seen.has(index)
          || typeof score !== 'number' || !Number.isFinite(score)) throw failure('invalid-response');
        seen.add(index); return { ...documents[index], originalIndex: index, relevanceScore: score };
      });
      check();
      const observed = assertIdentity(await budget.run(() => scope.deployment.observe(budget.signal)), scope.deployment.pin);
      check(); scope.invocation = { ...invocation, identity: observed }; scope.phase = 'completed';
      return rows;
    });
  } catch { scope.failed = true; throw failure('invalid-response'); }
}

/** The publication function explicitly confirms zero candidates. Legacy calls
 * outside a verified scope remain transparent. Finalization still observes IO. */
export function recordVerifiedRerankEmpty(provider: RerankerProvider, query: string): void {
  const scope = registry.scopes.getStore(); if (!scope) return;
  try {
    assertScope(scope);
    if (provider !== scope.provider || !scope.provider || checkedQuery(query) !== scope.binding.query || scope.phase !== 'idle') throw failure('scope-conflict');
    scope.phase = 'empty'; scope.invocation = { invocationId: randomUUID(), requestDigest: requestDigest(query, [], 0), candidateCount: 0 };
  } catch { scope.failed = true; throw failure('scope-conflict'); }
}

export async function withVerifiedRerankExecution<T extends Response>(handle: RerankDeployment,
  binding: ExecutionBinding, operation: () => Promise<T>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
  let scope: ExecutionScope | undefined;
  let cancel: (() => void) | undefined;
  try {
    if (registry.scopes.getStore()) throw failure('scope-conflict');
    const observationToken = observationScopes.getStore();
    if (observationToken && !observationToken.active) throw failure('scope-unavailable');
    const signal = options.signal ?? new AbortController().signal;
    scope = { active: true, failed: false, phase: 'idle', deployment: deployment(handle), binding: checkedBinding(binding),
      signal, timeoutMs: timeout(options.timeoutMs ?? LIMITS.timeoutMs), observationToken };
    const current = scope;
    cancel = () => { current.failed = true; current.active = false; };
    signal.addEventListener('abort', cancel, { once: true });
    return await registry.scopes.run(current, async () => {
      assertScope(current);
      const response = await cancellable(operation(), signal);
      assertScope(current);
      if (!(response instanceof Response) || !response.ok || !['completed', 'empty'].includes(current.phase) || !current.invocation) throw failure('execution-incomplete');
      if (current.phase === 'empty') {
        const observed = await bounded(signal, current.timeoutMs, async budget =>
          assertIdentity(await budget.run(() => current.deployment.observe(budget.signal)), current.deployment.pin));
        assertScope(current); current.invocation.identity = observed;
      }
      const body = await responsePayload(response, signal);
      assertScope(current);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure('invalid-response');
      const value = body as Record<string, unknown>, expected = current.binding;
      if (value.success !== true || value.question !== expected.query || value.publicationViewDigest !== expected.viewDigest
        || canonicalJson(value.knowledgeConfig) !== canonicalJson(expected.knowledgeConfig) || !current.invocation.identity) throw failure('invalid-response');
      const receipt: VerifiedRerankExecution = freeze({ identity: current.invocation.identity, queryDigest: hash(expected.query),
        tenantId: expected.tenantId, corpusId: expected.corpusId, knowledgeConfig: expected.knowledgeConfig, viewDigest: expected.viewDigest,
        status: current.phase as 'completed' | 'empty', actualInvocation: current.phase === 'completed', candidateCount: current.invocation.candidateCount,
        invocationId: current.invocation.invocationId, requestDigest: current.invocation.requestDigest });
      // Check and issue without an await: concurrent scopes cannot replace the
      // proof of an already-issued Response, even after another real call.
      if (registry.responses.has(response)) throw failure('response-replay');
      registry.responses.set(response, receipt);
      if (current.observationToken) responseObservations.set(response, current.observationToken);
      return response;
    });
  } catch { if (scope) scope.failed = true; throw failure('operation-failed'); }
  finally { if (scope) { scope.active = false; if (cancel) scope.signal.removeEventListener('abort', cancel); } }
}
export function readVerifiedRerankExecution(response: Response): VerifiedRerankExecution | undefined {
  // Frozen facts are readable, but copying either facts or Response confers no authority.
  return registry.responses.get(response);
}
async function cancellable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void pending.catch(() => {}); throw failure('cancelled'); }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      onAbort = () => reject(failure('cancelled')); signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]);
  } finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
}
async function responsePayload(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = Response.prototype.clone.call(response).body?.getReader();
  if (!reader) throw failure('invalid-response');
  let bytes = 0; const chunks: Uint8Array[] = [];
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const next = await cancellable(reader.read(), signal);
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > LIMITS.responseBytes) throw failure('invalid-response');
      chunks.push(next.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { cancel(); throw failure('invalid-response'); }
  finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
}

/** Bind one invocation of Ask to its own private receipt origin. Historical
 * Responses and concurrent invocations have different tokens regardless of
 * whether their public query/configuration facts happen to be identical. */
export async function withVerifiedRerankObservation<T extends Response>(operation: () => Promise<T>): Promise<T> {
  if (observationScopes.getStore()) throw failure('scope-conflict');
  const token: ObservationScope = { active: true };
  return observationScopes.run(token, async () => {
    try {
      const response = await operation();
      if (!(response instanceof Response) || responseObservations.get(response) !== token) throw failure('observation-mismatch');
      return response;
    } catch { throw failure('observation-mismatch'); }
    finally { token.active = false; }
  });
}
