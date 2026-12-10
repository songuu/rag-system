import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
registerHooks({ resolve(specifier, context, next) { if (specifier.startsWith('.')) {
        const url = new URL(specifier, context.parentURL);
        if (!existsSync(url) && existsSync(new URL(url.href + '.ts')))
            return next(url.href + '.ts', context);
    } return next(specifier, context); } });
const { createPublicationLifecycleHttpHandler } = await import('./publication-lifecycle-http.ts');
const { PublicationLifecycleError } = await import('./publication-lifecycle.ts');
const { resolvePrincipalKnowledgeContext } = await import('../security/knowledge-access.ts');
const { createRagSecret, deriveRagCsrfToken, hashRagSecret } = await import('../security/session.ts');
const id = '31c72732-45e0-437d-a266-797af920a137';
const env = { NODE_ENV: 'production', RAG_ACCESS_MODE: 'single-tenant-token', RAG_SINGLE_TENANT_TOKEN: 'fixture-secret-token', RAG_SINGLE_TENANT_ROLE: 'member', RAG_DEFAULT_TENANT_ID: 'tenant-a', RAG_DEFAULT_CORPUS_ID: 'corpus-a', RAG_UNIFIED_PUBLICATION_MODE: 'active', RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS: 'true' };
const command = { documentId: 'doc-1', requestId: id, expectedRevision: '4', action: 'delete' };
function fixture(overrides = {}) {
    const calls = [];
    const receipt = { requestId: id, documentId: 'doc-1', action: 'enable', expectedRevision: '4', revision: '5', state: 'queued', enabled: false, cleanupState: null, physicalDeletionAuthorized: false };
    const state = { documentId: 'doc-1', headRevision: '4', revoked: false, enabled: true, lifecycle: 'active', reenableRequestId: null, reenableState: null };
    const proof = { requestId: id, documentId: 'doc-1', coverage: 'index-resources', physicalDeletionAuthorized: false, blockers: ['retained_root'], resources: [{ provider: 'milvus', resourceId: '123', resourceName: 'collection_a', state: 'live', blockers: ['retained_root'], activeRoots: 0, retainedRoots: 1, pins: 0, unknownWriters: 0 }] };
    const services = { async withdraw(input) { calls.push(['withdraw', input]); return { requestId: id, tenantId: 'tenant-a', corpusId: 'corpus-a', documentId: 'doc-1', action: input.action, expectedRevision: '4', withdrawalRevision: '5', cleanupState: input.action === 'delete' ? 'pending_reference_proof' : null, executable: false }; }, async reenable(input) { calls.push(['reenable', input]); return { ...receipt }; }, async state(scope) { calls.push(['state', scope]); return { ...state }; }, async receipt(...args) { calls.push(['receipt', ...args]); return { ...receipt }; }, async proof(...args) { calls.push(['proof', ...args]); return { ...proof }; }, ...overrides.services };
    const options = { env: { ...env, ...overrides.env }, services: async (context) => { calls.push(['services', context]); return services; }, ...overrides };
    options.env = { ...env, ...overrides.env };
    options.services = async (context) => { calls.push(['services', context]); return services; };
    return { calls, services, receipt, state, proof, options, handler: createPublicationLifecycleHttpHandler(options) };
}
const headers = { authorization: 'Bearer fixture-secret-token', 'content-type': 'application/json' };
const post = (body = command, extra = {}) => new Request('https://rag.invalid/api/documents/lifecycle', { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
const get = query => new Request('https://rag.invalid/api/documents/lifecycle?' + query, { headers });
test('authorization precedes body reads and storage construction; current viewer cannot mutate or inspect', async () => {
    for (const role of ['viewer', 'member', 'admin', 'owner']) {
        const f = fixture({ env: { RAG_SINGLE_TENANT_ROLE: role } });
        const response = await f.handler(post());
        assert.equal(response.status, role === 'viewer' ? 403 : 202);
        if (role === 'viewer')
            assert.deepEqual(f.calls, []);
    }
    const f = fixture();
    let bodyReads = 0;
    const request = { url: 'https://rag.invalid/api/documents/lifecycle', method: 'POST', headers: new Headers({ 'content-type': 'application/json' }), signal: new AbortController().signal, get body() { bodyReads++; throw new Error('body must not be read'); } };
    assert.equal((await f.handler(request)).status, 401);
    assert.equal(bodyReads, 0);
    assert.deepEqual(f.calls, []);
    const viewer = fixture({ env: { RAG_SINGLE_TENANT_ROLE: 'viewer' } });
    assert.equal((await viewer.handler(get('documentId=doc-1'))).status, 403);
    assert.deepEqual(viewer.calls, []);
});
test('submission derives actor, tenant, corpus and trust only from current authenticated context', async () => { const f = fixture(); const response = await f.handler(post()); assert.equal(response.status, 202); const body = await response.json(); assert.equal(body.receipt.state, 'revoked'); assert.equal(body.receipt.enabled, false); assert.equal(body.receipt.physicalDeletionAuthorized, false); assert.equal(body.receipt.cleanupState, 'pending_reference_proof'); const input = f.calls.find(c => c[0] === 'withdraw')[1]; assert.equal(input.actorId, 'single-tenant-operator'); assert.deepEqual(input.scope, { tenantId: 'tenant-a', corpusId: 'corpus-a', documentId: 'doc-1', enforceIsolation: true, allowedTrustLevels: ['trusted', 'reviewed', 'external'] }); assert.equal(response.headers.get('cache-control'), 'private, no-store'); assert.match(response.headers.get('vary'), /Cookie/); assert.equal((await f.handler(new Request('https://rag.invalid/api/documents/lifecycle?corpusId=other', { method: 'POST', headers, body: JSON.stringify(command) }))).status, 403); });
test('forged context fields and malformed/bigint or unknown request contracts are rejected before services', async () => {
    for (const body of [{ ...command, tenantId: 'other' }, { ...command, actorId: 'owner' }, { ...command, referenceCount: 0 }, { ...command, resourceId: '123' }, { ...command, expectedRevision: 4 }, { ...command, expectedRevision: '04' }, { ...command, expectedRevision: '9223372036854775807' }, { ...command, requestId: 'bad' }, { ...command, documentId: '\n' }, { ...command, action: 'purge' }]) {
        const f = fixture();
        assert.equal((await f.handler(post(body))).status, 400);
        assert.deepEqual(f.calls, []);
    }
    for (const query of ['documentId=doc-1&tenantId=other', 'documentId=doc-1&documentId=doc-2', 'documentId=doc-1&requestId=' + id, 'documentId=doc-1&requestId=' + id + '&action=enable&cleanupRequestId=' + id]) {
        const f = fixture();
        assert.equal((await f.handler(get(query))).status, 400);
        assert.deepEqual(f.calls, []);
    }
});
test('mode fails closed and paused intake keeps withdrawal/status/proof available', async () => { for (const mode of ['off', 'shadow', 'invalid', '']) {
    const f = fixture({ env: { RAG_UNIFIED_PUBLICATION_MODE: mode } });
    assert.equal((await f.handler(post())).status, 503);
    assert.deepEqual(f.calls, []);
} const paused = fixture({ env: { RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS: 'false' } }); assert.equal((await paused.handler(post({ ...command, action: 'enable' }))).status, 503); assert.deepEqual(paused.calls, []); assert.equal((await paused.handler(post())).status, 202); assert.equal((await paused.handler(get('documentId=doc-1&cleanupRequestId=' + id))).status, 200); assert.equal((await paused.handler(get('documentId=doc-1'))).status, 200); });
test('reenable acceptance stays queued/hidden and keeps submitting credential metadata server-derived', async () => { const f = fixture(); const response = await f.handler(post({ ...command, action: 'enable' })); assert.equal(response.status, 202); const body = await response.json(); assert.equal(body.receipt.state, 'queued'); assert.equal(body.receipt.enabled, false); const input = f.calls.find(c => c[0] === 'reenable')[1]; assert.equal(input.actorId, 'single-tenant-operator'); assert.equal(input.accessMode, 'single-tenant-token'); assert.equal(input.role, 'member'); assert.equal(input.apiCredentialId, undefined); });
test('state absence is scoped 404, while unobserved operation/proof is unknown and never deletion authority', async () => { const f = fixture({ services: { state: async () => undefined, receipt: async () => undefined, proof: async () => undefined } }); assert.equal((await f.handler(get('documentId=doc-1'))).status, 404); for (const query of ['documentId=doc-1&requestId=' + id + '&action=enable', 'documentId=doc-1&cleanupRequestId=' + id]) {
    const r = await f.handler(get(query));
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.status.state, 'unknown');
    assert.equal(b.status.physicalDeletionAuthorized, false);
} });
test('receipt and proof responses use a closed DTO, reject forged deletion permission and hide raw backend errors', async () => { const f = fixture(); f.proof.privateData = 'private-database-url'; const p = await f.handler(get('documentId=doc-1&cleanupRequestId=' + id)); assert.equal(p.status, 200); assert.ok(!JSON.stringify(await p.json()).includes('privateData')); const forged = fixture({ services: { proof: async () => ({ ...f.proof, physicalDeletionAuthorized: true }) } }); assert.equal((await forged.handler(get('documentId=doc-1&cleanupRequestId=' + id))).status, 503); const broken = fixture({ services: { withdraw: async () => { throw new Error('postgresql://user:private-secret@127.0.0.1'); } } }); const bad = await broken.handler(post()); assert.equal(bad.status, 503); const text = await bad.text(); assert.ok(!text.includes('private-secret')); assert.ok(text.includes(id)); });
test('unknown commit returns the submitted request id for reconciliation and no purged result', async () => { const f = fixture({ services: { withdraw: async () => { throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_UNKNOWN', 'private cause', 503, { requestId: id }); } } }); const r = await f.handler(post()); assert.equal(r.status, 503); const b = await r.json(); assert.equal(b.operationRequestId, id); assert.equal(b.error.code, 'PUBLICATION_LIFECYCLE_UNKNOWN'); assert.equal(b.physicalDeletionAuthorized, false); });
test('body limit, malformed UTF-8 and idle deadline cancel input before storage', async () => { const large = fixture(); assert.equal((await large.handler(post({ ...command, padding: 'x'.repeat(9000) }))).status, 413); assert.deepEqual(large.calls, []); const bad = fixture(); assert.equal((await bad.handler(new Request('https://rag.invalid/api/documents/lifecycle', { method: 'POST', headers, body: Uint8Array.from([255]) }))).status, 400); let cancelled = false; const slow = fixture({ bodyTimeoutMs: 20 }); const request = new Request('https://rag.invalid/api/documents/lifecycle', { method: 'POST', headers, body: new ReadableStream({ cancel() { cancelled = true; } }), duplex: 'half' }); assert.equal((await slow.handler(request)).status, 408); assert.equal(cancelled, true); assert.deepEqual(slow.calls, []); });
test('OIDC browser mutations use the actual session CSRF guard; API credentials stay corpus-bound and revocable', async () => {
    const token = createRagSecret('session'), api = createRagSecret('api'), principal = { id: '31c72732-45e0-437d-a266-797af920a138', issuer: 'https://idp.invalid', subject: 'test', disabled: false, systemAdministrator: false };
    let revoked = false;
    const expiry = new Date(Date.now() + 60000).toISOString();
    const store = { async findSession(hash) { return hash === hashRagSecret('session', token) ? { principal, expiresAt: expiry } : null; }, async findApiCredential(hash) { return !revoked && hash === hashRagSecret('api', api) ? { principal, credential: { id: '31c72732-45e0-437d-a266-797af920a139', principalId: principal.id, tenantId: 'tenant-a', corpusId: 'corpus-a', role: 'member', createdAt: new Date().toISOString(), expiresAt: expiry, revokedAt: null } } : null; }, async getKnowledgeAccess(_p, t, c) { return t === 'tenant-a' && c === 'corpus-a' ? { tenantId: t, corpusId: c, workspaceRole: 'owner', knowledgeRole: 'member' } : null; } };
    const f = fixture({ authorize: (request, options) => resolvePrincipalKnowledgeContext(request, store, { env, publicUrl: 'https://rag.invalid', requestId: 'csrf-fixture', requestedCorpusId: options.requestedCorpusId }) });
    const browser = extra => new Request('https://rag.invalid/api/documents/lifecycle', { method: 'POST', headers: { 'content-type': 'application/json', cookie: '__Host-rag-session=' + token, ...extra }, body: JSON.stringify(command) });
    assert.equal((await f.handler(browser({}))).status, 403);
    assert.equal((await f.handler(browser({ origin: 'https://evil.invalid', 'x-rag-csrf-token': deriveRagCsrfToken(token) }))).status, 403);
    assert.deepEqual(f.calls, []);
    assert.equal((await f.handler(browser({ origin: 'https://rag.invalid', 'x-rag-csrf-token': deriveRagCsrfToken(token) }))).status, 202);
    const apiRequest = () => new Request('https://rag.invalid/api/documents/lifecycle', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + api }, body: JSON.stringify({ ...command, action: 'enable' }) });
    assert.equal((await f.handler(apiRequest())).status, 202);
    assert.equal(f.calls.find(c => c[0] === 'reenable')[1].apiCredentialId, '31c72732-45e0-437d-a266-797af920a139');
    assert.equal((await f.handler(new Request('https://rag.invalid/api/documents/lifecycle?corpusId=foreign', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + api }, body: JSON.stringify(command) }))).status, 404);
    revoked = true;
    assert.equal((await f.handler(apiRequest())).status, 401);
});
test('malformed authoritative response revisions fail closed as unavailable rather than blaming request input', async () => {
    const f = fixture();
    const broken = fixture({ services: { state: async () => ({ ...f.state, headRevision: 'not-a-revision' }) } });
    assert.equal((await broken.handler(get('documentId=doc-1'))).status, 503);
    const wrong = fixture({ services: { reenable: async () => ({ ...f.receipt, revision: '0' }) } });
    assert.equal((await wrong.handler(post({ ...command, action: 'enable' }))).status, 503);
});

test('cleanup proof accepts the full 4096-resource protocol vector and rejects overflow',async()=>{
 const base=fixture().proof;
 for(const [size,status] of [[1026,200],[4096,200],[4097,503]]){
  const resources=Array.from({length:size},(_,i)=>({...base.resources[0],resourceId:String(i+1),resourceName:'collection_'+i}));
  const f=fixture({services:{proof:async()=>({...base,resources})}});
  const response=await f.handler(get('documentId=doc-1&cleanupRequestId='+id));assert.equal(response.status,status);
  if(status===200)assert.equal((await response.json()).status.resources.length,size);
 }
});
