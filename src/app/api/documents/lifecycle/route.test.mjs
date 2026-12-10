import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const virtual = source => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) });
const key = 'publicationLifecycleHttpRouteDependencies';
registerHooks({
    load(url, context, next) {
        if (url.startsWith('data:text/javascript,'))
            return { format: 'module', shortCircuit: true, source: decodeURIComponent(url.slice('data:text/javascript,'.length)) };
        return next(url, context);
    },
    resolve(specifier, context, next) {
        if (specifier === '@/lib/documents/publication-lifecycle-runtime')
            return virtual(`export function createPublicationLifecycleRuntimeDependencies(){return globalThis.${key};}`);
        if (specifier.startsWith('@/'))
            return next(pathToFileURL(path.resolve('src', specifier.slice(2) + '.ts')).href, context);
        if (specifier.startsWith('.')) {
            const url = new URL(specifier, context.parentURL);
            if (!existsSync(url) && existsSync(new URL(url.href + '.ts')))
                return next(url.href + '.ts', context);
        }
        return next(specifier, context);
    } });
const { GET, POST, runtime } = await import('./route.ts');
const { RagSecurityError } = await import('../../../../lib/security/request-context.ts');
const id = '31c72732-45e0-437d-a266-797af920a137';
function fixture() { let calls = 0; globalThis[key] = { env: { RAG_UNIFIED_PUBLICATION_MODE: 'active', RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS: 'true' }, async authorize() { return { actorId: 'actor', tenantId: 'tenant-a', corpusId: 'corpus-a', role: 'member', accessMode: 'oidc', requestId: 'route-request', enforceIsolation: true }; }, services() { calls++; return { async state(scope) { return { documentId: scope.documentId, headRevision: '4', revoked: false, enabled: true, lifecycle: 'active', reenableRequestId: null, reenableState: null }; }, async withdraw(input) { return { ...input.scope, requestId: input.requestId, expectedRevision: input.expectedRevision, withdrawalRevision: '5', action: input.action, cleanupState: 'pending_reference_proof', executable: false }; } }; } }; return { get calls() { return calls; } }; }
test('node lifecycle route delegates GET and POST to the authorized managed contract', async () => { const f = fixture(); assert.equal(runtime, 'nodejs'); const get = await GET(new Request('https://rag.invalid/api/documents/lifecycle?documentId=doc-1')); assert.equal(get.status, 200); assert.equal((await get.json()).state.headRevision, '4'); const post = await POST(new Request('https://rag.invalid/api/documents/lifecycle', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ documentId: 'doc-1', requestId: id, expectedRevision: '4', action: 'delete' }) })); assert.equal(post.status, 202); assert.equal((await post.json()).receipt.cleanupState, 'pending_reference_proof'); assert.equal(f.calls, 2); });
test('route authentication rejection precedes runtime services and body consumption', async () => { const f = fixture(); globalThis[key].authorize = async () => { throw new RagSecurityError({ code: 'RAG_AUTH_REQUIRED', status: 401, message: 'Authentication required.', requestId: 'route-auth' }); }; const response = await POST(new Request('https://rag.invalid/api/documents/lifecycle', { method: 'POST', body: '{' })); assert.equal(response.status, 401); assert.equal(f.calls, 0); assert.equal(response.headers.get('cache-control'), 'private, no-store'); });
