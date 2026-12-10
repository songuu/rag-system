import {createHash} from 'node:crypto';
import {canonicalJson} from '../rag/eval/canonical-json';
import { PostgresQueryError, queryPostgres, type PostgresQueryClient } from '../postgres/client';
import { PostgresKnowledgeConfigStore } from '../knowledge/postgres-config-store';
import { resolveKnowledgeConfig, assertKnowledgeConfigModelPolicy, assertKnowledgeConfigEmbedding, knowledgeConfigIdentity, type ResolvedKnowledgeConfig } from '../knowledge/config-resolver';
import { parseKnowledgeBaseConfig, knowledgeConfigDigest, knowledgeIndexFingerprint, knowledgeIndexCompatible } from '../knowledge/config-schema';
import { assertIngestionAuthorized, type IngestionAuthorizationIdentity } from './ingestion-authorization';
import { type PreparedPublicationAsset } from './publication-asset-store';
import type { PublicationLifecycleScope } from './publication-lifecycle';
import type { PublicationProvider, PublicationCandidate, PublicationAttempt } from './publication-control-cas';
import type { PublicationClaim } from './publication-request-queue';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^sha256:[a-f0-9]{64}$/;
const MAX = BigInt('9223372036854775807');
export type ReenableState = 'queued' | 'publishing' | 'published' | 'cancelled' | 'failed';
export interface PublicationLifecycleState {
    assetId: string;
    tenantId: string;
    corpusId: string;
    documentId: string;
    headRevision: string;
    revoked: boolean;
    enabled: boolean;
    lifecycle: 'active' | 'deleting' | 'deleted';
    reenableRequestId: string | null;
    reenableState: ReenableState | null;
}
export interface ReenableInput {
    scope: PublicationLifecycleScope;
    requestId: string;
    expectedRevision: string;
    actorId: string;
    accessMode: IngestionAuthorizationIdentity['accessMode'];
    role: IngestionAuthorizationIdentity['role'];
    apiCredentialId?: string;
}
export interface ReenableReceipt {
    requestId: string;
    tenantId: string;
    corpusId: string;
    documentId: string;
    action: 'enable';
    state: ReenableState;
    expectedRevision: string;
    acceptedRevision: string;
    sourceGeneration: string;
    manifestDigest: string;
    enabled: false;
    currentlyEnabled?: boolean;
}
export class PublicationReenableError extends Error {
    readonly code: string;
    readonly status: number;
    readonly requestId?: string;
    constructor(code: string, message: string, status: number, requestId?: string, cause?: unknown) { super(message, { cause }); this.name = 'PublicationReenableError'; this.code = code; this.status = status; this.requestId = requestId; }
}
type Dependencies = {
    env?: NodeJS.ProcessEnv;
    authorize?: typeof assertIngestionAuthorized;
    resolveKnowledge?: (scope: PublicationLifecycleScope, client: PostgresQueryClient, env: NodeJS.ProcessEnv) => Promise<ResolvedKnowledgeConfig>;
    configStore?: Pick<PostgresKnowledgeConfigStore, 'withActiveRevision'>;
};
export class PostgresPublicationReenableStore {
    private readonly client: PostgresQueryClient;
    private readonly dependencies: Dependencies;
    constructor(client: PostgresQueryClient, dependencies: Dependencies = {}) { this.client = client; this.dependencies = dependencies; }
    async state({ scope }: {
        scope: PublicationLifecycleScope;
    }): Promise<Readonly<PublicationLifecycleState> | undefined> { checkedScope(scope); try {
        const r = await queryPostgres<{
            result: unknown;
        }>(this.client, 'select public.rag_read_publication_lifecycle_state($1,$2,$3,$4::text[]) as result', [scope.tenantId, scope.corpusId, scope.documentId, [...scope.allowedTrustLevels]], 'read scoped publication lifecycle state');
        if (r.rows.length !== 1)
            throw new Error('Lifecycle state cardinality mismatch.');
        if (r.rows[0].result === null)
            return undefined;
        const value = record(r.rows[0].result);
        if (!UUID.test(String(value.assetId)) || value.tenantId !== scope.tenantId || value.corpusId !== scope.corpusId || value.documentId !== scope.documentId || !revision(value.headRevision, true) || typeof value.revoked !== 'boolean' || typeof value.enabled !== 'boolean' || value.enabled && value.revoked || !['active', 'deleting', 'deleted'].includes(String(value.lifecycle)) || value.enabled && value.lifecycle !== 'active' || value.reenableRequestId !== null && !UUID.test(String(value.reenableRequestId)) || value.reenableState !== null && !states.has(String(value.reenableState)))
            throw new Error('Lifecycle state identity mismatch.');
        return Object.freeze({ assetId: value.assetId, tenantId: value.tenantId, corpusId: value.corpusId, documentId: value.documentId, headRevision: value.headRevision, revoked: value.revoked, enabled: value.enabled, lifecycle: value.lifecycle, reenableRequestId: value.reenableRequestId, reenableState: value.reenableState }) as unknown as Readonly<PublicationLifecycleState>;
    }
    catch (cause) {
        throw mapped(cause);
    } }
    async readReenableRequest({ scope, requestId }: {
        scope: PublicationLifecycleScope;
        requestId: string;
    }): Promise<Readonly<ReenableReceipt> | undefined> { checkedScope(scope); checkedId(requestId); requestId = requestId.toLowerCase(); try {
        const r = await queryPostgres<{
            result: unknown;
        }>(this.client, 'select public.rag_read_publication_reenable_request($1::uuid,$2,$3,$4,$5::text[]) as result', [requestId, scope.tenantId, scope.corpusId, scope.documentId, [...scope.allowedTrustLevels]], 'read scoped reenable request');
        if (r.rows.length !== 1)
            throw new Error('Reenable receipt cardinality mismatch.');
        return r.rows[0].result === null ? undefined : receipt(r.rows[0].result, scope, requestId, false);
    }
    catch (cause) {
        throw mapped(cause);
    } }
    async requestReenable(input: ReenableInput): Promise<Readonly<ReenableReceipt>> {
        checkedInput(input);
        input = { ...input, requestId: input.requestId.toLowerCase() };
        const env = this.dependencies.env ?? process.env;
        const authorize = this.dependencies.authorize ?? assertIngestionAuthorized;
        const actor = identity(input);
        let dispatched = false;
        const probe = async (client: PostgresQueryClient) => { const r = await requestSql(client, input, null, null, null); if (r === null)
            return undefined; return receipt(r, input.scope, input.requestId, true, input.expectedRevision); };
        try {
            await authorize(actor, this.client, { env });
            const previous = await probe(this.client);
            if (previous)
                return previous;
            const initial = await this.resolve(input.scope, this.client, env);
            const configStore = this.dependencies.configStore ?? new PostgresKnowledgeConfigStore(this.client);
            return await configStore.withActiveRevision(input.scope, initial.revision, async (tx) => {
                await authorize(actor, tx, { env, lock: true });
                const replay = await probe(tx);
                if (replay)
                    return replay;
                const current = await this.resolve(input.scope, tx, env);
                if (current.source !== initial.source || current.revision !== initial.revision || current.configDigest !== initial.configDigest || current.indexFingerprint !== initial.indexFingerprint)
                    throw conflict();
                const result = await queryPostgres<SourceRow>(tx, 'select * from public.rag_read_publication_reenable_preparation($1,$2,$3,$4::bigint,$5::text[])', [input.scope.tenantId, input.scope.corpusId, input.scope.documentId, input.expectedRevision, [...input.scope.allowedTrustLevels]], 'read retained preparation for reenable');
                if (result.rows.length !== 1)
                    throw reprepare();
                const row = result.rows[0];
                if (!revision(row.source_generation))
                    throw reprepare();
                const manifest = checkedPreparation(row, input.scope);
                await compatiblePreparation(tx, input.scope, row.preparation_identities, current);
                assertKnowledgeConfigModelPolicy(current.config, env);
                assertKnowledgeConfigEmbedding(current, [manifest.embedding as {model:string;revision:string;dimension:number;indexSchema:string}]);
                await authorize(actor, tx, { env, lock: true });
                assertKnowledgeConfigModelPolicy(current.config, env);
                dispatched = true;
                const accepted = await requestSql(tx, input, row.source_generation, row.manifest_digest, current);
                return receipt(accepted, input.scope, input.requestId, true, input.expectedRevision);
            });
        }
        catch (cause) {
            if (known(cause))
                throw cause;
            const error = mapped(cause);
            if (error.status !== 503)
                throw error;
            if (dispatched)
                throw new PublicationReenableError('PUBLICATION_REENABLE_UNKNOWN', 'Reenable outcome is unknown; inspect the original request before retrying.', 503, input.requestId, cause);
            throw error;
        }
    }
    private async resolve(scope: PublicationLifecycleScope, client: PostgresQueryClient, env: NodeJS.ProcessEnv) { const value = await (this.dependencies.resolveKnowledge?.(scope, client, env) ?? resolveKnowledgeConfig(scope, { client, env })); assertKnowledgeConfigModelPolicy(value.config, env); return value; }
}
interface SourceRow {
    source_generation: string;
    content_version: string;
    manifest_digest: string;
    manifest_json: string;
    preparation_identities: unknown;
}
const states = new Set(['queued', 'publishing', 'published', 'cancelled', 'failed']);
async function requestSql(client: PostgresQueryClient, input: ReenableInput, generation: string | null, digest: string | null, knowledge: ResolvedKnowledgeConfig | null) { const r = await queryPostgres<{
    result: unknown;
}>(client, 'select public.rag_request_publication_reenable($1::uuid,$2,$3,$4,$5::bigint,$6,$7,$8,$9::uuid,$10::bigint,$11,$12::jsonb,$13::text[]) as result', [input.requestId, input.scope.tenantId, input.scope.corpusId, input.scope.documentId, input.expectedRevision, input.actorId, input.accessMode, input.role, input.apiCredentialId ?? null, generation, digest, knowledge ? JSON.stringify(knowledge) : null, [...input.scope.allowedTrustLevels]], 'request lifecycle-bound publication reenable'); if (r.rows.length !== 1)
    throw new Error('Reenable receipt cardinality mismatch.'); return r.rows[0].result; }
function checkedPreparation(row:SourceRow,scope:PublicationLifecycleScope):Record<string,unknown>{
    if(typeof row.manifest_json!=='string'||Buffer.byteLength(row.manifest_json)>262144||!HASH.test(row.manifest_digest)||'sha256:'+createHash('sha256').update(row.manifest_json).digest('hex')!==row.manifest_digest) throw new Error('Retained preparation manifest is damaged.');
    const manifest=record(JSON.parse(row.manifest_json)), source=record(manifest.source);
    if(canonicalJson(manifest)!==row.manifest_json||manifest.tenantId!==scope.tenantId||manifest.corpusId!==scope.corpusId||manifest.documentId!==scope.documentId||manifest.contentVersion!==row.content_version||!HASH.test(row.content_version)||source.identityDigest!==row.content_version||!HASH.test(String(source.rawDigest))||!Array.isArray(manifest.chunks)||!Array.isArray(row.preparation_identities)||manifest.chunks.length!==row.preparation_identities.length)throw new Error('Retained preparation identity mismatch.');
    return manifest;
}
async function compatiblePreparation(client: PostgresQueryClient, scope: PublicationLifecycleScope, value:unknown, current: ResolvedKnowledgeConfig) {
    if (!Array.isArray(value) || !value.length || !value[0] || value.some(v=>JSON.stringify(v)!==JSON.stringify(value[0]))) throw reprepare();
    const identities=value;
    const prior = record(identities[0]);
    const expected = knowledgeConfigIdentity(current);
    if (prior.source === expected.source && prior.revision === expected.revision && prior.configDigest === expected.configDigest && prior.indexFingerprint === expected.indexFingerprint)
        return;
    if (prior.source !== 'active' || !revision(prior.revision) || !HASH.test(String(prior.configDigest)) || !HASH.test(String(prior.indexFingerprint)))
        throw reprepare();
    const result = await queryPostgres<{
        config_json: unknown;
        config_digest: string;
        index_fingerprint: string;
    }>(client, 'select config_json,config_digest,index_fingerprint from public.knowledge_base_config_revisions where tenant_id=$1 and corpus_id=$2 and revision=$3::bigint', [scope.tenantId, scope.corpusId, prior.revision], 'read retained preparation configuration identity');
    if (result.rows.length !== 1)
        throw reprepare();
    const old = result.rows[0], config = parseKnowledgeBaseConfig(old.config_json);
    if (old.config_digest !== prior.configDigest || old.index_fingerprint !== prior.indexFingerprint || knowledgeConfigDigest(config) !== prior.configDigest || knowledgeIndexFingerprint(config) !== prior.indexFingerprint || !knowledgeIndexCompatible(config, current.config))
        throw reprepare();
}
export async function assertPublicationClaimCurrent(claim: PublicationClaim, client: PostgresQueryClient, env: NodeJS.ProcessEnv = process.env): Promise<void> { const a = claim.admission; const scope = { tenantId: claim.asset.tenantId, corpusId: claim.asset.corpusId }; await assertIngestionAuthorized({ ...scope, ...a.submitter, requestId: claim.requestId }, client, { env, lock: true }); const current = await resolveKnowledgeConfig(scope, { client, env }); if (current.source !== a.knowledge.source || current.revision !== a.knowledge.revision || current.configDigest !== a.knowledge.configDigest || current.indexFingerprint !== a.knowledge.indexFingerprint)
    throw conflict(); assertKnowledgeConfigModelPolicy(current.config, env); }
export async function beginPublicationClaim(client: PostgresQueryClient, operationId: string, asset: PreparedPublicationAsset, collectionName: string, providers: PublicationProvider[]): Promise<PublicationCandidate> { const r = await queryPostgres<{
    result: unknown;
}>(client, 'select public.rag_begin_publication_claim($1::uuid,$2,$3::text[]) as result', [operationId, collectionName, providers], 'begin lifecycle-bound publication claim'); const value = record(r.rows[0]?.result); if (r.rows.length !== 1 || !revision(value.generation) || !revision(value.revision) || value.manifestDigest !== asset.manifestDigest || value.physicalCollection !== collectionName)
    throw new Error('Lifecycle-bound publication candidate mismatch.'); return { tenantId: asset.tenantId, corpusId: asset.corpusId, documentId: asset.documentId, generation: value.generation as string, revision: value.revision as string, manifestDigest: asset.manifestDigest, physicalCollection: collectionName }; }
export async function publishPublicationClaim(client: PostgresQueryClient, operationId: string, attempt: PublicationAttempt): Promise<PublicationCandidate & {
    assetId: string;
}> { const r = await queryPostgres<{
    result: unknown;
}>(client, 'select public.rag_publish_publication_claim($1::uuid,$2::bigint,$3::bigint,$4::uuid,$5,$6) as result', [operationId, attempt.generation, attempt.revision, attempt.leaseToken, attempt.physicalCollection, attempt.manifestDigest], 'publish lifecycle-bound fresh generation'); const value = record(r.rows[0]?.result); if (r.rows.length !== 1 || value.tenantId !== attempt.tenantId || value.corpusId !== attempt.corpusId || value.documentId !== attempt.documentId || value.generation !== attempt.generation || value.revision !== (BigInt(attempt.revision) + BigInt(1)).toString() || value.manifestDigest !== attempt.manifestDigest || value.physicalCollection !== attempt.physicalCollection || !UUID.test(String(value.assetId)))
    throw new Error('Lifecycle-bound publication receipt mismatch.'); return value as unknown as PublicationCandidate & {
    assetId: string;
}; }
function checkedScope(s: PublicationLifecycleScope) { if (!s || s.enforceIsolation !== true || typeof s.tenantId !== 'string' || typeof s.corpusId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s.tenantId) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s.corpusId) || typeof s.documentId !== 'string' || !s.documentId || s.documentId.trim() !== s.documentId || s.documentId.length > 256 || /[\u0000-\u001f\u007f]/.test(s.documentId) || !Array.isArray(s.allowedTrustLevels) || s.allowedTrustLevels.length < 1 || s.allowedTrustLevels.length > 4 || s.allowedTrustLevels.some(v => !['trusted', 'reviewed', 'external', 'quarantined'].includes(v)))
    throw invalid(); }
function checkedId(value: string) { if (typeof value !== 'string' || !UUID.test(value))
    throw invalid(); }
function checkedInput(i: ReenableInput) { checkedScope(i?.scope); checkedId(i?.requestId); if (!revision(i?.expectedRevision) || BigInt(i.expectedRevision) >= MAX || typeof i.actorId !== 'string' || !i.actorId || i.actorId.trim() !== i.actorId || i.actorId.length > 256 || /[\u0000-\u001f\u007f]/.test(i.actorId) || !['oidc', 'single-tenant-token', 'local-dev'].includes(i.accessMode) || !['member', 'admin', 'owner'].includes(i.role) || i.apiCredentialId !== undefined && (!UUID.test(i.apiCredentialId) || i.accessMode !== 'oidc'))
    throw invalid(); }
function identity(i: ReenableInput): IngestionAuthorizationIdentity { return { tenantId: i.scope.tenantId, corpusId: i.scope.corpusId, requestId: i.requestId, actorId: i.actorId, accessMode: i.accessMode, role: i.role, ...(i.apiCredentialId ? { apiCredentialId: i.apiCredentialId } : {}) }; }
function revision(value: unknown, zero = false): value is string { return typeof value === 'string' && (zero ? /^(0|[1-9][0-9]{0,18})$/ : /^[1-9][0-9]{0,18}$/).test(value) && BigInt(value) <= MAX; }
function record(v: unknown): Record<string, unknown> { if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new Error('Publication authority returned an invalid record.'); return v as Record<string, unknown>; }
function receipt(v: unknown, s: PublicationLifecycleScope, id: string, accepted: boolean, expected?: string): Readonly<ReenableReceipt> { const r = record(v); if (r.requestId !== id || r.tenantId !== s.tenantId || r.corpusId !== s.corpusId || r.documentId !== s.documentId || r.action !== 'enable' || !revision(r.expectedRevision) || !revision(r.acceptedRevision) || BigInt(r.acceptedRevision) !== BigInt(r.expectedRevision) + BigInt(1) || !revision(r.sourceGeneration) || !HASH.test(String(r.manifestDigest)) || r.enabled !== false || !states.has(String(r.state)) || accepted && r.state !== 'queued' || !accepted && typeof r.currentlyEnabled !== 'boolean' || expected !== undefined && r.expectedRevision !== expected)
    throw new Error('Reenable receipt identity mismatch.'); return Object.freeze({ requestId: id, tenantId: s.tenantId, corpusId: s.corpusId, documentId: s.documentId, action: 'enable', state: r.state, expectedRevision: r.expectedRevision, acceptedRevision: r.acceptedRevision, sourceGeneration: r.sourceGeneration, manifestDigest: r.manifestDigest, enabled: false, ...(!accepted ? { currentlyEnabled: r.currentlyEnabled } : {}) }) as unknown as Readonly<ReenableReceipt>; }
function known(e: unknown): e is Error & {
    status: number;
} { return e instanceof Error && 'status' in e && typeof e.status === 'number' && [400, 403, 404, 409, 422].includes(e.status); }
function mapped(e: unknown): PublicationReenableError { if (e instanceof PublicationReenableError)
    return e; if (e instanceof PostgresQueryError) {
    if (e.code === '22023')
        return invalid();
    if (e.code === 'P0034')
        return reprepare();
    if (e.code === 'P0002')
        return new PublicationReenableError('PUBLICATION_REENABLE_NOT_FOUND', 'Publication document is unavailable.', 404);
    if (e.code === 'P0001' || e.code === '23505')
        return conflict();
    if (e.code === '42501')
        return new PublicationReenableError('PUBLICATION_REENABLE_FORBIDDEN', 'Publication submitter no longer has ingest capability.', 403);
} return new PublicationReenableError('PUBLICATION_REENABLE_UNAVAILABLE', 'Publication reenable authority is unavailable.', 503, undefined, e); }
function invalid() { return new PublicationReenableError('PUBLICATION_REENABLE_INVALID', 'Publication reenable parameters are invalid.', 400); }
function conflict() { return new PublicationReenableError('PUBLICATION_REENABLE_CONFLICT', 'Publication lifecycle or configuration changed.', 409); }
function reprepare() { return new PublicationReenableError('PUBLICATION_REENABLE_REPREPARATION_REQUIRED', 'Retained preparation is missing or incompatible; prepare the source again.', 409); }
