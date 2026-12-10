import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFile, unlink, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { runMigrationSession } from '../../../../../scripts/migrate-postgres.mjs';
import { createPrivateDirectory } from '../../../../../scripts/lib/rag-backup-state.mjs';
// Resolve the application's real modules; neither runtime services nor auth are mocked.
registerHooks({ resolve(specifier, context, next) {
        if (specifier.startsWith('@/'))
            return next(pathToFileURL(path.resolve('src', specifier.slice(2) + '.ts')).href, context);
        if (specifier.startsWith('.')) {
            const file = new URL(specifier, context.parentURL);
            if (!existsSync(file) && existsSync(new URL(file.href + '.ts')))
                return next(file.href + '.ts', context);
        }
        return next(specifier, context);
    } });
const enabled = process.env.T07_HTTP_ALLOW_LOCAL_DRILL === '1';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 60000 }).trim();
const publicUrl = 'https://t07-lifecycle.invalid';
function safeFailure(stage, error) {
    if (error instanceof assert.AssertionError)
        return error;
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'UNAVAILABLE';
    return new Error(`Lifecycle HTTP drill failed during ${stage} (${code}).`);
}
test('T07 actual route enforces OIDC authorization and scoped lifecycle contracts through the restricted application role', { skip: !enabled, timeout: 180000 }, async () => {
    const suffix = randomBytes(8).toString('hex'), containerName = 'rag-lifecycle-http-t07-' + suffix;
    const database = 'rag_lifecycle_http_test_' + suffix, ownerRole = 'rag_t07_http_owner', appRole = 'rag_t07_http_app_' + suffix;
    const ownerPassword = randomBytes(32).toString('hex'), appPassword = randomBytes(32).toString('hex');
    const root = path.resolve('.codex-tmp'), directory = path.join(root, 't07-http-' + suffix);
    const envPath = path.join(directory, 'postgres.env'), reportPath = path.join(root, 't07-http-drill-' + suffix + '.json');
    await mkdir(root, { recursive: true });
    await createPrivateDirectory(directory);
    await writeFile(envPath, `POSTGRES_USER=${ownerRole}\nPOSTGRES_PASSWORD=${ownerPassword}\nPOSTGRES_DB=${database}\n`, { flag: 'wx', mode: 0o600 });
    const report = { profile: 't07-lifecycle-http/v1', fixtureId: suffix, containerName, image: 'postgres:17-bookworm', database,
        productionActivated: false, physicalDeletionComplete: false, providerCalls: 0 };
    await writeFile(reportPath, JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 });
    let owner, containerId, closePool, passed = false, stage = 'provisioning', originalFetch;
    const previousEnv = new Map();
    const installEnv = values => { for (const [key, value] of Object.entries(values)) {
        if (!previousEnv.has(key))
            previousEnv.set(key, process.env[key]);
        if (value === undefined)
            delete process.env[key];
        else
            process.env[key] = value;
    } };
    try {
        containerId = docker('run', '--pull=never', '--rm', '-d', '--name', containerName, '--env-file', envPath, '--publish', '127.0.0.1:0:5432', '--tmpfs', '/var/lib/postgresql/data:rw,size=1g', 'postgres:17-bookworm');
        assert.match(containerId, /^[a-f0-9]{64}$/);
        report.containerId = containerId;
        await writeFile(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
        const ports = JSON.parse(docker('inspect', containerId, '--format', '{{json .NetworkSettings.Ports}}'))['5432/tcp'];
        assert.equal(ports.length, 1);
        assert.equal(ports[0].HostIp, '127.0.0.1');
        const ownerUrl = `postgresql://${ownerRole}:${ownerPassword}@127.0.0.1:${ports[0].HostPort}/${database}`;
        const appUrl = `postgresql://${appRole}:${appPassword}@127.0.0.1:${ports[0].HostPort}/${database}`;
        for (let attempt = 0; attempt < 60; attempt++) {
            const client = new pg.Client({ connectionString: ownerUrl, connectionTimeoutMillis: 500 });
            try {
                await client.connect();
                owner = client;
                break;
            }
            catch {
                await client.end().catch(() => { });
                await delay(200);
            }
        }
        assert.ok(owner);
        assert.equal((await owner.query('select current_database() as name')).rows[0].name, database);
        await owner.query(`create role "${appRole}" login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password ${pg.escapeLiteral(appPassword)}`);
        stage = 'migrations';
        report.migrations = (await runMigrationSession(owner, { appRole, seedScope: { tenantId: 't07-http-tenant', corpusId: 't07-http-corpus' } })).applied.length;
        assert.ok(report.migrations >= 36, 'This drill requires the runtime, reference and scoped HTTP identity migrations.');
        installEnv({ NODE_ENV: 'test', RAG_ACCESS_MODE: 'oidc', RAG_PERSISTENCE_BACKEND: 'postgres', RAG_VECTOR_BACKEND: 'milvus',
            DATABASE_URL: appUrl, POSTGRES_URL: undefined, POSTGRES_SSL_MODE: 'disable', RAG_DEFAULT_TENANT_ID: 't07-http-tenant', RAG_DEFAULT_CORPUS_ID: 't07-http-corpus',
            RAG_AUTH_PUBLIC_URL: publicUrl, RAG_OIDC_ISSUER: 'https://t07-idp.invalid', RAG_OIDC_CLIENT_ID: 'fixture-client', RAG_OIDC_CLIENT_SECRET: randomBytes(24).toString('hex'),
            RAG_UNIFIED_PUBLICATION_MODE: 'active', RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS: 'true', MODEL_PROVIDER: 'ollama', OLLAMA_LLM_MODEL: 'llama3.1',
            EMBEDDING_PROVIDER: 'ollama', OLLAMA_EMBEDDING_MODEL: 'nomic-embed-text', RAG_ALLOWED_LLM_MODELS: 'llama3.1', RAG_ALLOWED_EMBEDDING_MODELS: 'nomic-embed-text' });
        originalFetch = globalThis.fetch;
        globalThis.fetch = async () => { report.providerCalls++; throw new Error('This SQL/auth HTTP fixture cannot call a provider.'); };
        const [{ GET, POST }, { getPostgresClient, closePostgresPool }, { getPostgresRuntimeConfig }, { PostgresRagAuthStore }, { createRagSecret, deriveRagCsrfToken, hashRagSecret }, { preparePublicationAsset, PostgresPublicationAssetStore }, { PostgresDocumentPublicationStore }, { materializePublicationManifests }, { resolveKnowledgeConfig, knowledgeConfigIdentity }] = await Promise.all([
            import('./route.ts'), import('../../../../lib/postgres/client.ts'), import('../../../../lib/postgres/env.ts'), import('../../../../lib/security/postgres-auth-store.ts'),
            import('../../../../lib/security/session.ts'), import('../../../../lib/documents/publication-asset-store.ts'), import('../../../../lib/documents/publication-control.ts'),
            import('../../../../lib/documents/publication-publisher.ts'), import('../../../../lib/knowledge/config-resolver.ts'),
        ]);
        closePool = closePostgresPool;
        const app = getPostgresClient(getPostgresRuntimeConfig());
        assert.ok(app);
        const connected = (await app.query('select current_user as role,session_user as session_role,current_database() as database')).rows[0];
        assert.equal(connected.role, appRole);
        assert.equal(connected.session_role, appRole);
        assert.equal(connected.database, database);
        const auth = new PostgresRagAuthStore(getPostgresRuntimeConfig(), app);
        const scope = { tenantId: 't07-http-tenant', corpusId: 't07-http-corpus', enforceIsolation: true, allowedTrustLevels: ['external'] };
        const foreign = { tenantId: 't07-http-foreign', corpusId: 't07-http-foreign-corpus', enforceIsolation: true, allowedTrustLevels: ['external'] };
        await owner.query('insert into public.tenants(id,name) values($1,$2)', [foreign.tenantId, 'HTTP foreign fixture']);
        await owner.query("insert into public.corpora(tenant_id,id,name,source_kind) values($1,$2,$3,'integration')", [foreign.tenantId, foreign.corpusId, 'HTTP foreign fixture']);
        const now = new Date(), expiry = new Date(now.getTime() + 15 * 60000), principals = new Map();
        stage = 'identity fixtures';
        for (const [name, selectedScope, role] of [['viewer', scope, 'viewer'], ['member', scope, 'member'], ['admin', scope, 'admin'], ['owner', scope, 'owner'], ['foreign', foreign, 'member']]) {
            const principal = await auth.upsertPrincipal({ issuer: 'https://t07-idp.invalid', subject: name + '-' + suffix, displayName: 'Lifecycle fixture ' + name });
            await owner.query('insert into public.rag_workspace_members(principal_id,tenant_id,role) values($1,$2,$3)', [principal.id, selectedScope.tenantId, role]);
            await owner.query('insert into public.rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,$4)', [principal.id, selectedScope.tenantId, selectedScope.corpusId, role]);
            const session = createRagSecret('session');
            await auth.createSession({ tokenHash: hashRagSecret('session', session), principalId: principal.id, createdAt: now.toISOString(), expiresAt: expiry.toISOString() });
            principals.set(name, { principal, scope: selectedScope, role, session, csrf: deriveRagCsrfToken(session) });
        }
        const principal = principals.get('member').principal, credential = createRagSecret('api'), credentialId = randomUUID();
        await auth.createApiCredential({ id: credentialId, tokenHash: hashRagSecret('api', credential), principalId: principal.id, tenantId: scope.tenantId, corpusId: scope.corpusId,
            role: 'member', createdAt: now.toISOString(), expiresAt: expiry.toISOString(), revokedAt: null });
        let resourceNumber = 0;
        const control = new PostgresDocumentPublicationStore(owner), assets = new PostgresPublicationAssetStore(owner);
        async function published(documentId, selectedScope = scope, withIdentity = true) {
            const knowledge = await resolveKnowledgeConfig(selectedScope, { client: owner, env: process.env });
            const profile = knowledge.config.embedding, sourceBytes = Buffer.from('T07 HTTP synthetic content ' + documentId), number = ++resourceNumber;
            const prepared = preparePublicationAsset({ ...selectedScope, documentId, sourceBytes, sourceIdentityBytes: sourceBytes, originalName: documentId + '.txt', contentType: 'text/plain', sourceKind: 'text',
                embedding: { model: profile.model, revision: profile.revision ?? 'sha256:' + 'c'.repeat(64), dimension: profile.dimension, indexSchema: profile.indexSchema },
                splitter: { name: 'fixture', revision: '1', chunkSize: 500, chunkOverlap: 0 }, chunks: [{ chunkIndex: 0, content: sourceBytes.toString(), trustLevel: 'external',
                        embedding: Array.from({ length: profile.dimension }, (_, i) => i === 0 ? 1 : 0), metadata: withIdentity ? { knowledgeConfig: knowledgeConfigIdentity(knowledge) } : {} }] });
            const candidate = await control.begin({ ...selectedScope, documentId, idempotencyKey: randomUUID(), contentVersion: prepared.contentVersion, manifestDigest: prepared.manifestDigest,
                physicalCollection: 'codex_t07_http_' + randomBytes(12).toString('hex'), requiredProviders: ['milvus', 'elasticsearch'] });
            const attempt = await control.claim(candidate, 120000);
            await assets.stage(attempt, prepared);
            const data = materializePublicationManifests(selectedScope, attempt, prepared), indexName = 'codex-generation-seal-' + randomBytes(16).toString('hex');
            const indexUuid = 'fixture_http_' + randomBytes(12).toString('hex'), marker = 'a'.repeat(64), digest = 'sha256:' + 'b'.repeat(64);
            // These are SQL fixtures. No collection/index exists and no production backend seal is asserted.
            await owner.query(`insert into public.elasticsearch_publication_operations(operation_id,tenant_id,corpus_id,document_id,generation,revision,manifest_digest,physical_collection,content_version,index_name,owner_marker,state,index_uuid) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'bound',$12)`, [randomUUID(), selectedScope.tenantId, selectedScope.corpusId, documentId, attempt.generation, attempt.revision, prepared.manifestDigest, attempt.physicalCollection, prepared.contentVersion, indexName, marker, indexUuid]);
            for (const [provider, name, id, profileName, manifest] of [['milvus', attempt.physicalCollection, '987654' + number, 'milvus-exclusive-strong-v1', data.milvusManifestJson],
                ['elasticsearch', indexName, indexUuid, 'elasticsearch-write-block-pit-v1', data.elasticsearchManifestJson]])
                await owner.query('select public.rag_record_publication_seal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)', [selectedScope.tenantId, selectedScope.corpusId, documentId, attempt.generation, attempt.revision, attempt.leaseToken, attempt.physicalCollection, provider, name, id, profileName, digest, digest, manifest]);
            await owner.query('select public.rag_publish_document_generation($1,$2,$3,$4,$5,$6,$7,$8)', [selectedScope.tenantId, selectedScope.corpusId, documentId, attempt.generation, attempt.revision, attempt.leaseToken, attempt.physicalCollection, prepared.manifestDigest]);
            return { documentId, headRevision: (BigInt(attempt.revision) + 1n).toString(), prepared };
        }
        const docs = new Map();
        stage = 'retained publication fixtures';
        for (const name of ['member', 'admin', 'owner', 'delete', 'reenable', 'foreign-reuse', 'foreign-raw-reuse', 'credential'])
            docs.set(name, await published(name + '-doc'));
        const foreignDoc = await published('foreign-doc', foreign);
        const browserHeaders = (name, extra = {}) => {
            const actor = principals.get(name);
            return { cookie: '__Host-rag-session=' + actor.session, origin: publicUrl, 'x-rag-csrf-token': actor.csrf,
                'x-rag-workspace-id': actor.scope.tenantId, 'x-rag-corpus-id': actor.scope.corpusId, ...extra };
        };
        const command = (doc, action = 'revoke', requestId = randomUUID()) => ({ documentId: doc.documentId, requestId, expectedRevision: doc.headRevision, action });
        const request = (body, headers = {}) => new Request(publicUrl + '/api/documents/lifecycle', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
        const read = (query, headers = {}) => GET(new Request(publicUrl + '/api/documents/lifecycle?' + new URLSearchParams(query), { headers }));
        const checked = async (response, status) => {
            const text = await response.text();
            assert.equal(response.status, status, text);
            assert.equal(response.headers.get('cache-control'), 'private, no-store');
            const body = JSON.parse(text);
            assert.ok(!text.includes(ownerPassword) && !text.includes(appPassword) && !text.includes('postgresql://'));
            return body;
        };
        stage = 'authentication before body';
        const unauthenticated = request('{');
        await checked(await POST(unauthenticated), 401);
        assert.equal(unauthenticated.bodyUsed, false);
        const viewer = request('{', browserHeaders('viewer'));
        await checked(await POST(viewer), 403);
        assert.equal(viewer.bodyUsed, false);
        const badCsrf = request('{', browserHeaders('member', { 'x-rag-csrf-token': 'wrong' }));
        await checked(await POST(badCsrf), 403);
        assert.equal(badCsrf.bodyUsed, false);
        await checked(await POST(request('{', browserHeaders('member', { origin: 'https://foreign.invalid' }))), 403);
        const invalid = await POST(request({ ...command(docs.get('member')), tenantId: foreign.tenantId }, browserHeaders('member')));
        await checked(invalid, 400);
        stage = 'mutation scope absence';
        for (const action of ['revoke', 'delete', 'enable']) {
            for (const documentId of ['nonexistent-' + suffix, foreignDoc.documentId]) {
                await checked(await POST(request({ documentId, requestId: randomUUID(), expectedRevision: '1', action }, browserHeaders('member'))), 404);
            }
        }
        stage = 'role matrix and CAS';
        for (const name of ['member', 'admin', 'owner']) {
            const doc = docs.get(name), input = command(doc);
            const receipt = await checked(await POST(request(input, browserHeaders(name))), 202);
            assert.equal(receipt.receipt.enabled, false);
            assert.equal(receipt.receipt.state, 'revoked');
            assert.equal(receipt.receipt.physicalDeletionAuthorized, false);
            const current = (await owner.query('select revoked,active_generation,revision::text from public.document_publication_heads where tenant_id=$1 and corpus_id=$2 and document_id=$3', [scope.tenantId, scope.corpusId, doc.documentId])).rows[0];
            assert.equal(current.revoked, true);
            assert.equal(current.active_generation, null);
            assert.deepEqual((await checked(await POST(request(input, browserHeaders(name))), 202)).receipt, receipt.receipt);
            const afterReplay = (await owner.query('select revision::text from public.document_publication_heads where tenant_id=$1 and corpus_id=$2 and document_id=$3', [scope.tenantId, scope.corpusId, doc.documentId])).rows[0].revision;
            assert.equal(afterReplay, current.revision);
            await checked(await POST(request({ ...input, requestId: randomUUID() }, browserHeaders(name))), 409);
            const state = await checked(await read({ documentId: doc.documentId }, browserHeaders(name)), 200);
            assert.equal(state.state.enabled, false);
            assert.equal(state.state.revoked, true);
            const observed = await checked(await read({ documentId: doc.documentId, requestId: input.requestId, action: 'revoke' }, browserHeaders(name)), 200);
            assert.equal(observed.status.requestId, input.requestId);
            await checked(await read({ documentId: doc.documentId }, browserHeaders('viewer')), 403);
        }
        stage = 'deletion proof and immutable pending intent';
        const deletion = command(docs.get('delete'), 'delete');
        const deletionBody = await checked(await POST(request(deletion, browserHeaders('member'))), 202);
        assert.equal(deletionBody.receipt.cleanupState, 'pending_reference_proof');
        const proof = await checked(await read({ documentId: deletion.documentId, cleanupRequestId: deletion.requestId }, browserHeaders('member')), 200);
        assert.equal(proof.status.physicalDeletionAuthorized, false);
        assert.equal(proof.status.coverage, 'index-resources');
        assert.equal(proof.status.resources.length, 2);
        assert.ok(proof.status.blockers.length > 0 || proof.status.resources.some(resource => resource.blockers.length > 0));
        assert.equal((await owner.query('select count(*)::int n from public.publication_cleanup_requests')).rows[0].n, 1);
        assert.equal((await owner.query('select count(*)::int n from public.document_publication_assets where document_id=$1', [deletion.documentId])).rows[0].n, 1);
        stage = 'reenable acceptance';
        const reenableDoc = docs.get('reenable'), withdrawal = command(reenableDoc);
        await checked(await POST(request(withdrawal, browserHeaders('member'))), 202);
        const disabledState = await checked(await read({ documentId: reenableDoc.documentId }, browserHeaders('member')), 200);
        const enable = { ...command(reenableDoc, 'enable'), expectedRevision: disabledState.state.headRevision };
        const queued = await checked(await POST(request(enable, browserHeaders('member'))), 202);
        assert.equal(queued.receipt.state, 'queued');
        assert.equal(queued.receipt.enabled, false);
        assert.equal(queued.receipt.requestId, enable.requestId);
        const queuedState = await checked(await read({ documentId: reenableDoc.documentId }, browserHeaders('member')), 200);
        assert.equal(queuedState.state.enabled, false);
        assert.equal(queuedState.state.reenableRequestId, enable.requestId);
        const queueRows = (await owner.query('select state from public.publication_requests where tenant_id=$1 and corpus_id=$2 and document_id=$3', [scope.tenantId, scope.corpusId, reenableDoc.documentId])).rows;
        assert.equal(queueRows.length, 1);
        assert.equal(queueRows[0].state, 'queued');
        await checked(await POST(request({ ...enable, documentId: deletion.documentId, requestId: randomUUID(), expectedRevision: deletionBody.receipt.revision }, browserHeaders('member'))), 409);
        assert.equal((await owner.query('select count(*)::int n from public.publication_requests where tenant_id=$1 and corpus_id=$2 and document_id=$3', [scope.tenantId, scope.corpusId, deletion.documentId])).rows[0].n, 0);
        assert.equal((await owner.query('select revision::text from public.document_publication_heads where tenant_id=$1 and corpus_id=$2 and document_id=$3', [scope.tenantId, scope.corpusId, deletion.documentId])).rows[0].revision, deletionBody.receipt.revision);
        stage = 'UUID namespace and status isolation';
        const publicId = randomUUID();
        await checked(await POST(request(command(foreignDoc, 'delete', publicId), browserHeaders('foreign'))), 202);
        // A foreign public UUID remains a fresh key in this document's managed HTTP scope.
        const reuse = command(docs.get('foreign-reuse'), 'revoke', publicId);
        await checked(await POST(request(reuse, browserHeaders('member'))), 202);
        const foreignInternalId = (await owner.query('select request_id from public.document_publication_withdrawals where tenant_id=$1 and corpus_id=$2 and document_id=$3', [foreign.tenantId, foreign.corpusId, foreignDoc.documentId])).rows[0].request_id;
        assert.notEqual(foreignInternalId, publicId);
        // Even a disclosed internal UUID is treated as this document's fresh public key.
        await checked(await POST(request(command(docs.get('foreign-raw-reuse'), 'revoke', foreignInternalId), browserHeaders('member'))), 202);
        const foreignStatus = await checked(await read({ documentId: docs.get('credential').documentId, requestId: publicId, action: 'delete' }, browserHeaders('member')), 200);
        assert.equal(foreignStatus.status.state, 'unknown');
        const randomStatus = await checked(await read({ documentId: docs.get('credential').documentId, requestId: randomUUID(), action: 'delete' }, browserHeaders('member')), 200);
        assert.equal(randomStatus.status.state, 'unknown');
        for (const cleanupRequestId of [publicId, foreignInternalId, randomUUID()]) {
            const absentProof = await checked(await read({ documentId: docs.get('credential').documentId, cleanupRequestId }, browserHeaders('member')), 200);
            assert.equal(absentProof.status.state, 'unknown');
            assert.equal(absentProof.status.physicalDeletionAuthorized, false);
            assert.equal(absentProof.status.resources, undefined);
        }
        await checked(await read({ documentId: deletion.documentId, cleanupRequestId: deletion.requestId }, browserHeaders('viewer')), 403);
        await checked(await read({ documentId: 'foreign-doc' }, browserHeaders('member')), 404);
        stage = 'credential scope and revocation';
        const expiredSession = createRagSecret('session'), expiredApi = createRagSecret('api');
        const priorCreated = new Date(now.getTime() - 120000).toISOString(), priorExpired = new Date(now.getTime() - 60000).toISOString();
        await auth.createSession({ tokenHash: hashRagSecret('session', expiredSession), principalId: principal.id, createdAt: priorCreated, expiresAt: priorExpired });
        await auth.createApiCredential({ id: randomUUID(), tokenHash: hashRagSecret('api', expiredApi), principalId: principal.id, tenantId: scope.tenantId, corpusId: scope.corpusId, role: 'member', createdAt: priorCreated, expiresAt: priorExpired, revokedAt: null });
        await checked(await read({ documentId: docs.get('credential').documentId }, { cookie: '__Host-rag-session=' + expiredSession }), 401);
        await checked(await read({ documentId: docs.get('credential').documentId }, { authorization: 'Bearer ' + expiredApi }), 401);
        const apiHeaders = { authorization: 'Bearer ' + credential };
        await checked(await read({ documentId: docs.get('credential').documentId, corpusId: foreign.corpusId }, apiHeaders), 404);
        await checked(await POST(request(command(docs.get('credential')), apiHeaders)), 202);
        await owner.query('update public.rag_auth_api_credentials set revoked_at=clock_timestamp() where id=$1', [credentialId]);
        await checked(await read({ documentId: docs.get('credential').documentId }, apiHeaders), 401);
        await owner.query('update public.rag_auth_principals set disabled=true where id=$1', [principals.get('admin').principal.id]);
        await checked(await read({ documentId: docs.get('admin').documentId }, browserHeaders('admin')), 401);
        await owner.query('delete from public.rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3', [principal.id, scope.tenantId, scope.corpusId]);
        await checked(await read({ documentId: docs.get('member').documentId }, browserHeaders('member')), 404);
        stage = 'application capability isolation';
        for (const table of ['document_publication_heads', 'document_publication_withdrawals', 'publication_cleanup_requests', 'publication_resources', 'publication_resource_roots', 'publication_lifecycle_http_requests'])
            await assert.rejects(app.query('select * from public.' + table + ' limit 1'), error => error.code === '42501');
        assert.equal(report.providerCalls, 0);
        report.verified = { actualRouteAndRuntime: true, restrictedApplicationRole: true, currentOidcMemberships: true, roleMatrix: true,
            authBeforeBody: true, csrfOriginAndToken: true, serverDerivedScope: true, mutationAbsenceAndForeignScope404: true, casAndIdempotentReplay: true, readonlyReferenceProof: true,
            deferredEnableHiddenUntilPublication: true, publicUuidScopedPerDocument: true, foreignStatusIndistinguishable: true,
            credentialScopeAndRevocation: true, expiredCredentialsAndSessions: true, disabledPrincipal: true, aclRevocation: true, protectedAuthorityTables: true, noProviderCalls: true };
        report.status = 'passed';
        passed = true;
    }
    catch (error) {
        report.status = 'failed';
        report.failedStage = stage;
        report.errorCode = typeof error?.code === 'string' ? error.code : error.name;
        // Keep diagnostic causes in the owner-only fixture directory, never in public TAP/report output.
        await writeFile(path.join(directory, 'failure.txt'), String(error?.stack ?? error), { flag: 'wx', mode: 0o600 });
        throw safeFailure(stage, error);
    }
    finally {
        if (originalFetch)
            globalThis.fetch = originalFetch;
        await Promise.allSettled([owner?.end(), closePool?.()]);
        for (const [key, value] of previousEnv) {
            if (value === undefined)
                delete process.env[key];
            else
                process.env[key] = value;
        }
        if (passed) {
            const record = JSON.parse(docker('inspect', containerId))[0];
            assert.equal(record.Id, containerId);
            assert.equal(record.Name, '/' + containerName);
            assert.equal(record.Config.Image, 'postgres:17-bookworm');
            assert.deepEqual(record.HostConfig.Tmpfs, { '/var/lib/postgresql/data': 'rw,size=1g' });
            assert.equal(record.Mounts.filter(m => ['bind', 'volume'].includes(m.Type)).length, 0);
            docker('stop', containerId);
            assert.equal(path.dirname(envPath), directory);
            await unlink(envPath);
            report.containerRemoved = true;
            report.credentialsDestroyed = true;
        }
        await writeFile(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
        process.stdout.write(JSON.stringify({ t07HttpDrill: report.status, reportPath }) + '\n');
    }
});
