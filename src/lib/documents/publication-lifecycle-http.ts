import { randomUUID } from 'node:crypto';
import { assertCapability, RagSecurityError, resolveRagSecurityContext, type RagSecurityContext, type ResolveRagSecurityContextOptions, } from '../security/request-context';
import { createRetrievalScope } from '../security/retrieval-scope';
import { readJsonObjectWithLimit, RequestValidationError } from '../security/request-validation';
import { ingestionSource } from './ingestion-upload';
import { IngestionError } from './ingestion-job-store';
import type { PublicationLifecycleScope, PublicationWithdrawalInput, PublicationWithdrawalReceipt } from './publication-lifecycle';
export type LifecycleHttpAction = 'revoke' | 'delete' | 'enable';
export interface LifecycleHttpReceipt {
    requestId: string;
    documentId: string;
    action: LifecycleHttpAction;
    expectedRevision: string;
    revision: string;
    state: 'revoked' | 'queued' | 'publishing' | 'published' | 'cancelled' | 'failed';
    enabled: boolean;
    cleanupState: string | null;
    physicalDeletionAuthorized: false;
}
export interface LifecycleHttpState {
    documentId: string;
    headRevision: string;
    revoked: boolean;
    enabled: boolean;
    lifecycle: 'active' | 'deleting' | 'deleted';
    reenableRequestId: string | null;
    reenableState: string | null;
}
export interface LifecycleHttpCleanupResource {
    provider: 'milvus' | 'elasticsearch';
    resourceId: string;
    resourceName: string;
    state: string;
    blockers: readonly string[];
    activeRoots: number;
    retainedRoots: number;
    pins: number;
    unknownWriters: number;
}
export interface LifecycleHttpCleanupProof {
    requestId: string;
    documentId: string;
    coverage: 'index-resources';
    blockers: readonly string[];
    resources: readonly LifecycleHttpCleanupResource[];
    physicalDeletionAuthorized: false;
}
export interface LifecycleHttpReenableInput {
    scope: PublicationLifecycleScope;
    requestId: string;
    expectedRevision: string;
    actorId: string;
    accessMode: RagSecurityContext['accessMode'];
    role: RagSecurityContext['role'];
    apiCredentialId?: string;
}
export interface LifecycleHttpServices {
    withdraw(input: PublicationWithdrawalInput): Promise<Readonly<PublicationWithdrawalReceipt>>;
    reenable(input: LifecycleHttpReenableInput): Promise<LifecycleHttpReceipt>;
    state(scope: PublicationLifecycleScope): Promise<LifecycleHttpState | undefined>;
    receipt(scope: PublicationLifecycleScope, requestId: string, action: LifecycleHttpAction): Promise<LifecycleHttpReceipt | undefined>;
    proof(scope: PublicationLifecycleScope, cleanupRequestId: string): Promise<LifecycleHttpCleanupProof | undefined>;
}
export interface PublicationLifecycleHttpDependencies {
    env?: NodeJS.ProcessEnv;
    authorize?: (request: Request, options: ResolveRagSecurityContextOptions) => Promise<RagSecurityContext>;
    services(context: RagSecurityContext): LifecycleHttpServices | Promise<LifecycleHttpServices>;
    /** Internal test budget; callers cannot choose a body deadline over HTTP. */
    bodyTimeoutMs?: number;
}
const MAX_BYTES = 8192;
const MAX_BIGINT = BigInt('9223372036854775807');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_WORD = /^[a-z][a-z0-9_]{0,95}$/;
const STATES = new Set(['revoked', 'queued', 'publishing', 'published', 'cancelled', 'failed']);
const HEADERS = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private, no-store',
    vary: 'Cookie, Authorization, x-rag-workspace-id, x-rag-corpus-id',
    'x-content-type-options': 'nosniff',
};
class LifecycleHttpError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, message: string, status: number) { super(message); this.code = code; this.status = status; }
}
const invalid = () => new LifecycleHttpError('PUBLICATION_LIFECYCLE_INVALID', '文档生命周期操作参数无效。', 400);
const unavailable = () => new LifecycleHttpError('PUBLICATION_LIFECYCLE_UNAVAILABLE', '文档生命周期服务暂不可用。', 503);
/** Authentication and current scope precede body consumption and storage construction. */
export function createPublicationLifecycleHttpHandler(deps: PublicationLifecycleHttpDependencies) {
    const bodyTimeoutMs = deps.bodyTimeoutMs ?? 5000;
    if (!Number.isSafeInteger(bodyTimeoutMs) || bodyTimeoutMs < 1 || bodyTimeoutMs > 10000)
        throw new Error('Invalid lifecycle body deadline.');
    return async (request: Request): Promise<Response> => {
        let correlationId: string = randomUUID();
        let operationRequestId: string | undefined;
        const response = (body: Record<string, unknown>, status: number, extra?: Record<string, string>) => new Response(JSON.stringify({ requestId: correlationId, ...body }), { status, headers: { ...HEADERS, ...extra } });
        try {
            if (!['GET', 'POST'].includes(request.method))
                return response({ success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'This method is not supported.' } }, 405, { allow: 'GET, POST' });
            const url = new URL(request.url);
            const env = deps.env ?? process.env;
            const context = await (deps.authorize ?? resolveRagSecurityContext)(request, {
                capability: 'ingest', requestedCorpusId: url.searchParams.get('corpusId') ?? undefined,
                env, requestIdFactory: () => correlationId,
            });
            correlationId = context.requestId;
            // Enforce the contract even when an adapter supplies a custom authenticator.
            assertCapability(context, 'ingest');
            if (env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() !== 'active')
                throw unavailable();
            const query = checkedQuery(url, request.method);
            if (request.method === 'POST') {
                const raw = await readCommandBody(request, bodyTimeoutMs);
                const command = checkedCommand(raw);
                operationRequestId = command.requestId;
                assertCapability(context, command.action === 'enable' ? 'ingest' : 'delete-document');
                if (command.action === 'enable' && env.RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS !== 'true')
                    throw new LifecycleHttpError('PUBLICATION_REENABLE_UNAVAILABLE', '重新启用接收已暂停。', 503);
                const scope = lifecycleScope(context, command.documentId);
                const services = await deps.services(context);
                let receipt: LifecycleHttpReceipt;
                if (command.action === 'enable') {
                    receipt = checkedReceipt(await services.reenable({ scope, requestId: command.requestId, expectedRevision: command.expectedRevision,
                        actorId: context.actorId, accessMode: context.accessMode, role: context.role,
                        ...(context.apiCredentialId ? { apiCredentialId: context.apiCredentialId } : {}) }), command.documentId, command.requestId, command.action, command.expectedRevision);
                }
                else {
                    const stored = await services.withdraw({ scope, requestId: command.requestId, expectedRevision: command.expectedRevision, actorId: context.actorId, action: command.action });
                    if (stored.tenantId !== scope.tenantId || stored.corpusId !== scope.corpusId || stored.executable !== false)
                        throw unavailable();
                    receipt = checkedReceipt({ requestId: stored.requestId, documentId: stored.documentId, action: stored.action, expectedRevision: stored.expectedRevision,
                        revision: stored.withdrawalRevision, state: 'revoked', enabled: false, cleanupState: stored.cleanupState, physicalDeletionAuthorized: false }, command.documentId, command.requestId, command.action, command.expectedRevision);
                }
                return response({ success: true, receipt, physicalDeletionAuthorized: false }, 202);
            }
            const scope = lifecycleScope(context, query.documentId!);
            if (query.cleanupRequestId)
                assertCapability(context, 'delete-document');
            const services = await deps.services(context);
            if (query.requestId) {
                operationRequestId = query.requestId;
                const value = await services.receipt(scope, query.requestId, query.action!);
                return response({ success: true, status: value === undefined ? unknown(query.requestId) : checkedReceipt(value, scope.documentId, query.requestId, query.action!) }, 200);
            }
            if (query.cleanupRequestId) {
                operationRequestId = query.cleanupRequestId;
                const value = await services.proof(scope, query.cleanupRequestId);
                return response({ success: true, status: value === undefined ? unknown(query.cleanupRequestId) : checkedProof(value, scope.documentId, query.cleanupRequestId) }, 200);
            }
            const state = await services.state(scope);
            if (state === undefined)
                throw new LifecycleHttpError('PUBLICATION_LIFECYCLE_NOT_FOUND', '文档不存在或无权访问。', 404);
            return response({ success: true, state: checkedState(state, scope.documentId) }, 200);
        }
        catch (error) {
            if (error instanceof RagSecurityError)
                return response({ success: false, ...error.toResponseBody(), physicalDeletionAuthorized: false }, error.status);
            const known = publicFailure(error);
            return response({ success: false, error: { code: known.code, message: known.message }, physicalDeletionAuthorized: false,
                ...(operationRequestId && known.status === 503 ? { operationRequestId } : {}) }, known.status);
        }
    };
}
function checkedQuery(url: URL, method: string): {
    documentId?: string;
    requestId?: string;
    cleanupRequestId?: string;
    action?: LifecycleHttpAction;
} {
    const allowed = method === 'POST' ? ['corpusId'] : ['corpusId', 'documentId', 'requestId', 'cleanupRequestId', 'action'];
    for (const key of url.searchParams.keys())
        if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1)
            throw invalid();
    if (method === 'POST')
        return {};
    const documentId = checkedDocument(url.searchParams.get('documentId'));
    const request = url.searchParams.get('requestId'), cleanup = url.searchParams.get('cleanupRequestId'), action = url.searchParams.get('action');
    if (request !== null && cleanup !== null || request === null && action !== null || request !== null && action === null)
        throw invalid();
    return { documentId, ...(request !== null ? { requestId: checkedUuid(request), action: checkedAction(action) } : {}), ...(cleanup !== null ? { cleanupRequestId: checkedUuid(cleanup) } : {}) };
}
function checkedCommand(raw: Record<string, unknown>) {
    if (Object.keys(raw).sort().join(',') !== 'action,documentId,expectedRevision,requestId')
        throw invalid();
    const expectedRevision = checkedRevision(raw.expectedRevision, false);
    if (BigInt(expectedRevision) >= MAX_BIGINT)
        throw invalid();
    return { documentId: checkedDocument(raw.documentId), requestId: checkedUuid(raw.requestId), expectedRevision, action: checkedAction(raw.action) };
}
function checkedDocument(value: unknown): string {
    if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value))
        throw invalid();
    return value;
}
function checkedUuid(value: unknown): string { if (typeof value !== 'string' || !UUID.test(value))
    throw invalid(); return value.toLowerCase(); }
function checkedAction(value: unknown): LifecycleHttpAction { if (value !== 'revoke' && value !== 'delete' && value !== 'enable')
    throw invalid(); return value; }
function checkedRevision(value: unknown, zero: boolean): string {
    if (typeof value !== 'string' || !(zero ? /^(0|[1-9][0-9]{0,18})$/ : /^[1-9][0-9]{0,18}$/).test(value) || BigInt(value) > MAX_BIGINT)
        throw invalid();
    return value;
}
function outputRevision(value: unknown, zero: boolean): string { try {
    return checkedRevision(value, zero);
}
catch {
    throw unavailable();
} }
function lifecycleScope(context: RagSecurityContext, documentId: string): PublicationLifecycleScope {
    return { ...createRetrievalScope({ tenantId: context.tenantId, corpusId: context.corpusId, enforceIsolation: true }), documentId };
}
function checkedReceipt(value: LifecycleHttpReceipt, documentId: string, requestId: string, action: LifecycleHttpAction, expectedRevision?: string): LifecycleHttpReceipt {
    if (!value || value.requestId !== requestId || value.documentId !== documentId || value.action !== action || !STATES.has(value.state)
        || typeof value.enabled !== 'boolean' || value.physicalDeletionAuthorized !== false
        || value.enabled && (value.action !== 'enable' || value.state !== 'published')
        || value.cleanupState !== null && (typeof value.cleanupState !== 'string' || !SAFE_WORD.test(value.cleanupState))
        || expectedRevision !== undefined && value.expectedRevision !== expectedRevision)
        throw unavailable();
    return { requestId, documentId, action, expectedRevision: outputRevision(value.expectedRevision, false), revision: outputRevision(value.revision, false),
        state: value.state, enabled: value.enabled, cleanupState: value.cleanupState, physicalDeletionAuthorized: false };
}
function checkedState(value: LifecycleHttpState, documentId: string): LifecycleHttpState {
    if (!value || value.documentId !== documentId || typeof value.revoked !== 'boolean' || typeof value.enabled !== 'boolean'
        || !['active', 'deleting', 'deleted'].includes(value.lifecycle) || value.enabled && (value.revoked || value.lifecycle !== 'active')
        || value.reenableRequestId !== null && (typeof value.reenableRequestId !== 'string' || !UUID.test(value.reenableRequestId))
        || value.reenableState !== null && (typeof value.reenableState !== 'string' || !SAFE_WORD.test(value.reenableState)))
        throw unavailable();
    return { documentId, headRevision: outputRevision(value.headRevision, true), revoked: value.revoked, enabled: value.enabled, lifecycle: value.lifecycle,
        reenableRequestId: value.reenableRequestId, reenableState: value.reenableState };
}
function checkedProof(value: LifecycleHttpCleanupProof, documentId: string, requestId: string): LifecycleHttpCleanupProof {
    const blockers = (items: readonly string[]) => { if (!Array.isArray(items) || items.length > 64 || items.some(v => typeof v !== 'string' || !SAFE_WORD.test(v)))
        throw unavailable(); return [...items]; };
    const count = (value: number) => { if (!Number.isSafeInteger(value) || value < 0)
        throw unavailable(); return value; };
    if (!value || value.requestId !== requestId || value.documentId !== documentId || value.coverage !== 'index-resources' || value.physicalDeletionAuthorized !== false || !Array.isArray(value.resources) || value.resources.length > 4096)
        throw unavailable();
    const resources = value.resources.map(r => {
        if (!r || !['milvus', 'elasticsearch'].includes(r.provider) || typeof r.resourceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(r.resourceId)
            || typeof r.resourceName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,254}$/.test(r.resourceName) || typeof r.state !== 'string' || !SAFE_WORD.test(r.state))
            throw unavailable();
        return { provider: r.provider, resourceId: r.resourceId, resourceName: r.resourceName, state: r.state, blockers: blockers(r.blockers),
            activeRoots: count(r.activeRoots), retainedRoots: count(r.retainedRoots), pins: count(r.pins), unknownWriters: count(r.unknownWriters) };
    });
    return { requestId, documentId, coverage: 'index-resources', resources, blockers: blockers(value.blockers), physicalDeletionAuthorized: false };
}
function unknown(requestId: string) { return { requestId, state: 'unknown', physicalDeletionAuthorized: false }; }
async function readCommandBody(request: Request, timeoutMs: number): Promise<Record<string, unknown>> {
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
        throw new LifecycleHttpError('UNSUPPORTED_MEDIA_TYPE', '请求内容必须为 JSON。', 415);
    const started = performance.now(), chunks: Uint8Array[] = [], deadline = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; deadline.abort(); }, timeoutMs);
    try {
        const bounded = new Request(request, { signal: AbortSignal.any([request.signal, deadline.signal]) });
        // The outer deadline distinguishes timeout from malformed input. The
        // transport reader owns cancellation; its longer fallback cannot win
        // this deadline or leave a pending source read behind.
        for await (const chunk of ingestionSource(bounded, MAX_BYTES, { idleTimeoutMs: timeoutMs + 1000, totalTimeoutMs: timeoutMs + 1000 })) {
            if (performance.now() - started >= timeoutMs) { timedOut = true; throw new Error('body deadline'); }
            chunks.push(chunk);
        }
        if (performance.now() - started >= timeoutMs) timedOut = true;
        if (timedOut) throw new Error('body deadline');
    }
    catch (error) {
        if (timedOut) throw new LifecycleHttpError('PUBLICATION_LIFECYCLE_BODY_TIMEOUT', '读取操作参数超时。', 408);
        if (error instanceof IngestionError && error.code === 'INGESTION_TOO_LARGE')
            throw new RequestValidationError('REQUEST_BODY_TOO_LARGE', '请求内容超过允许大小。', 413);
        throw invalid();
    }
    finally { clearTimeout(timer); }
    const data = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)));
    // Keep fatal UTF-8 and object checks shared with other JSON endpoints.
    return readJsonObjectWithLimit(new Request(request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: data }), MAX_BYTES);
}
function publicFailure(error: unknown): {
    code: string;
    message: string;
    status: number;
} {
    if (error instanceof LifecycleHttpError)
        return error;
    if (error instanceof RequestValidationError)
        return { code: error.code, message: '文档操作参数无效或超过允许大小。', status: error.status };
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    const known: Record<string, number> = { PUBLICATION_LIFECYCLE_INVALID: 400, PUBLICATION_LIFECYCLE_NOT_FOUND: 404, PUBLICATION_LIFECYCLE_CONFLICT: 409,
        PUBLICATION_LIFECYCLE_UNKNOWN: 503, PUBLICATION_LIFECYCLE_UNAVAILABLE: 503,
        PUBLICATION_REENABLE_INVALID: 400, PUBLICATION_REENABLE_NOT_FOUND: 404, PUBLICATION_REENABLE_CONFLICT: 409, PUBLICATION_REENABLE_UNKNOWN: 503,
        PUBLICATION_REENABLE_UNAVAILABLE: 503, PUBLICATION_REENABLE_REPREPARATION_REQUIRED: 409, PUBLICATION_REENABLE_PREPARATION_REQUIRED: 409,
        PUBLICATION_REENABLE_REINDEX_REQUIRED: 409, PUBLICATION_REENABLE_CONFIG_CHANGED: 409, PUBLICATION_REENABLE_FORBIDDEN: 403,
        KNOWLEDGE_CONFIG_INVALID: 422, KNOWLEDGE_CONFIG_UNSUPPORTED: 422, KNOWLEDGE_CONFIG_CONFLICT: 409, KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED: 409, KNOWLEDGE_CONFIG_NOT_FOUND: 404, KNOWLEDGE_CONFIG_UNAVAILABLE: 503, KNOWLEDGE_CONFIG_CHANGED: 409, KNOWLEDGE_CONFIG_REINDEX_REQUIRED: 409, RAG_MODEL_FORBIDDEN: 403 };
    const status = Object.hasOwn(known, code) ? known[code] : 503;
    return { code: Object.hasOwn(known, code) ? code : 'PUBLICATION_LIFECYCLE_UNAVAILABLE', status,
        message: status === 422 ? '知识库配置无法用于此操作。' : status === 400 ? '文档生命周期操作参数无效。' : status === 403 ? '无权执行此操作。' : status === 404 ? '文档不存在或无权访问。' : status === 409 ? '文档版本或准备配置已改变，请刷新后重试。' : '操作结果暂不可核验，请使用原请求 ID 查询。' };
}
