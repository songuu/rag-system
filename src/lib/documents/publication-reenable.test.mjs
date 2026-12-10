import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
registerHooks({ resolve(s, c, n) { try {
        return n(s, c);
    }
    catch (e) {
        if (e?.code === 'ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts'))
            return n(s + '.ts', c);
        throw e;
    } } });
const { PostgresPublicationReenableStore } = await import('./publication-reenable.ts');
const scope = { tenantId: 'tenant', corpusId: 'corpus', documentId: 'doc', enforceIsolation: true, allowedTrustLevels: ['external'] };
const id = 'a43f50a2-4d34-40c7-8a9c-cc518556bbab';
const state = { assetId: 'ab4ccc72-240d-43b2-96b8-d78da991df7f', tenantId: 'tenant', corpusId: 'corpus', documentId: 'doc', headRevision: '4', revoked: true, enabled: false, lifecycle: 'active', reenableRequestId: null, reenableState: null };
test('scoped state returns absence and refuses forged enabled states', async () => { let value = state; const client = { query: async () => ({ rows: [{ result: value }] }) }; const store = new PostgresPublicationReenableStore(client); assert.deepEqual(await store.state({ scope }), state); value = null; assert.equal(await store.state({ scope }), undefined); value = { ...state, enabled: true }; await assert.rejects(store.state({ scope })); });
test('input is rejected before authority calls', async () => { let calls = 0; const store = new PostgresPublicationReenableStore({ query: async () => { calls++; throw new Error(); } }); for (const patch of [{ expectedRevision: '01' }, { expectedRevision: '0' }, { actorId: '' }, { scope: { ...scope, tenantId: undefined } }, { scope: { ...scope, enforceIsolation: false } }, { requestId: 'x' }, { role: 'viewer' }, { accessMode: 'unsupported' }])
    await assert.rejects(store.requestReenable({ scope, requestId: id, expectedRevision: '4', actorId: 'actor', role: 'member', accessMode: 'local-dev', ...patch })); assert.equal(calls, 0); });
test('receipt inspection does not revive a pointer and missing stays unobserved', async () => { const client = { query: async () => ({ rows: [{ result: null }] }) }; assert.equal(await new PostgresPublicationReenableStore(client).readReenableRequest({ scope, requestId: id }), undefined); });
const { createDefaultKnowledgeBaseConfig, knowledgeConfigDigest, knowledgeIndexFingerprint } = await import('../knowledge/config-schema.ts');
const { preparePublicationAsset } = await import('./publication-asset-store.ts');
function snapshot(rev = '1', topK = 3) { const config = createDefaultKnowledgeBaseConfig(); config.ingestion.parserRevision = 'sha256:' + 'a'.repeat(64); config.embedding.model = 'rag-publication-' + 'b'.repeat(64) + ':latest'; config.embedding.revision = 'sha256:' + 'c'.repeat(64); config.embedding.dimension = 2; config.retrieval.topK = topK; return { scope: { tenantId: scope.tenantId, corpusId: scope.corpusId }, headVersion: rev, source: 'active', revision: rev, config, configDigest: knowledgeConfigDigest(config), indexFingerprint: knowledgeIndexFingerprint(config) }; }
function prepared(k, withIdentity = true) { const knowledgeConfig = { source: k.source, revision: k.revision, configDigest: k.configDigest, indexFingerprint: k.indexFingerprint }; return preparePublicationAsset({ ...scope, sourceBytes: Buffer.from('retained bytes'), sourceIdentityBytes: Buffer.from('retained bytes'), originalName: 'retained.txt', contentType: 'text/plain', sourceKind: 'text', embedding: k.config.embedding, splitter: { name: 'fixed', revision: '1', chunkSize: 500, chunkOverlap: 0 }, chunks: [{ chunkIndex: 0, content: 'retained bytes', trustLevel: 'external', embedding: [1, 0], metadata: withIdentity ? { knowledgeConfig } : {} }] }); }
function fixture(options = {}) {
    const old = options.old ?? snapshot(), current = options.current ?? old, asset = options.asset ?? prepared(old), calls = [];
    let stored = null;
    const accepted = { requestId: id, tenantId: scope.tenantId, corpusId: scope.corpusId, documentId: scope.documentId, action: 'enable', state: 'queued', expectedRevision: '4', acceptedRevision: '5', sourceGeneration: '1', manifestDigest: asset.manifestDigest, enabled: false };
    const client = { async query(sql, values) { calls.push({ sql, values }); if (sql.includes('rag_request_publication_reenable')) {
            if (values[9] === null)
                return { rows: [{ result: stored }] };
            stored = accepted;
            if (options.lostAck)
                throw Object.assign(new Error('private lost ack'), { code: 'ECONNRESET' });
            return { rows: [{ result: accepted }] };
        } if (sql.includes('rag_read_publication_reenable_preparation'))
            return { rows: [{ source_generation: '1', content_version: asset.contentVersion, manifest_digest: asset.manifestDigest, manifest_json: asset.manifestJson, preparation_identities: JSON.parse(asset.chunksJson).map(c=>JSON.parse(c.metadataJson).knowledgeConfig??null) }] }; if (sql.includes('knowledge_base_config_revisions'))
            return { rows: [{ config_json: old.config, config_digest: old.configDigest, index_fingerprint: old.indexFingerprint }] }; if (sql.includes('rag_read_publication_reenable_request'))
            return { rows: [{ result: stored ? { ...stored, currentlyEnabled: false } : null }] }; throw new Error('Unexpected SQL'); } };
    const dependencies = { env: { RAG_ALLOWED_LLM_MODELS: 'llama3.1', RAG_ALLOWED_EMBEDDING_MODELS: 'nomic-embed-text' }, authorize: async (_i, _c, o) => { calls.push({ auth: true, lock: o.lock === true }); }, resolveKnowledge: async () => current, configStore: { async withActiveRevision(_s, revision, work) { calls.push({ fence: revision }); return work(client); } } };
    return { client, calls, asset, accepted, dependencies, store: new PostgresPublicationReenableStore(client, dependencies) };
}
const input = { scope, requestId: id, expectedRevision: '4', actorId: 'actor', accessMode: 'local-dev', role: 'member' };
test('reenable copies retained preparation under config/ACL fence without reviving an old pointer', async () => { const f = fixture(); assert.deepEqual(await f.store.requestReenable(input), f.accepted); assert.equal(f.calls.filter(c => c.fence).length, 1); assert.equal(f.calls.filter(c => c.sql?.includes('rag_request_publication_reenable') && c.values[9] !== null).length, 1); assert.ok(f.calls.some(c => c.auth && c.lock)); assert.ok(f.calls.filter(c => c.sql).every(c => !/^update|active_generation\s*=/i.test(c.sql))); assert.equal((await f.store.requestReenable(input)).enabled, false); assert.equal(f.calls.filter(c => c.sql?.includes('rag_request_publication_reenable') && c.values[9] !== null).length, 1); });
test('missing preparation identity fails with explicit re-preparation before enqueue', async () => { const old = snapshot(), f = fixture({ old, asset: prepared(old, false) }); await assert.rejects(f.store.requestReenable(input), e => e.code === 'PUBLICATION_REENABLE_REPREPARATION_REQUIRED' && e.status === 409); assert.equal(f.calls.filter(c => c.sql?.includes('rag_request_publication_reenable') && c.values[9] !== null).length, 0); });
test('query-only config changes reuse the proven recipe, changed index inputs do not', async () => { const old = snapshot(), current = snapshot('2', 2), compatible = fixture({ old, current }); assert.equal((await compatible.store.requestReenable(input)).state, 'queued'); const changed = snapshot('2'); changed.config.ingestion.chunking.sizeChars = 400; changed.configDigest = knowledgeConfigDigest(changed.config); changed.indexFingerprint = knowledgeIndexFingerprint(changed.config); const f = fixture({ old, current: changed }); await assert.rejects(f.store.requestReenable(input), e => e.status === 409 && e.code === 'PUBLICATION_REENABLE_REPREPARATION_REQUIRED'); });
test('config revision or operator model policy changes fail before accepting work', async () => { const f = fixture(); let reads = 0; f.dependencies.resolveKnowledge = async () => ++reads === 1 ? snapshot() : snapshot('2'); await assert.rejects(f.store.requestReenable(input), e => e.status === 409); const denied = fixture(); denied.dependencies.env.RAG_ALLOWED_EMBEDDING_MODELS = 'different'; await assert.rejects(denied.store.requestReenable(input), e => e.status === 403); assert.equal(denied.calls.filter(c => c.sql?.includes('rag_request_publication_reenable') && c.values[9] !== null).length, 0); });
test('lost enqueue acknowledgment retains identity and remains reconcilable', async () => { const f = fixture({ lostAck: true }); await assert.rejects(f.store.requestReenable(input), e => e.code === 'PUBLICATION_REENABLE_UNKNOWN' && e.requestId === id); const seen = await f.store.readReenableRequest({ scope, requestId: id }); assert.equal(seen.state, 'queued'); assert.equal(seen.currentlyEnabled, false); });

test('unavailable retained source returns explicit re-preparation rather than accepting work',async()=>{
 const f=fixture(),query=f.client.query.bind(f.client);f.client.query=async(sql,values)=>{if(sql.includes('rag_read_publication_reenable_preparation'))throw Object.assign(new Error('private source missing'),{code:'P0034'});return query(sql,values);};
 await assert.rejects(f.store.requestReenable(input),e=>e.status===409&&e.code==='PUBLICATION_REENABLE_REPREPARATION_REQUIRED');assert.equal(f.calls.filter(c=>c.sql?.includes('rag_request_publication_reenable')&&c.values[9]!==null).length,0);
});
