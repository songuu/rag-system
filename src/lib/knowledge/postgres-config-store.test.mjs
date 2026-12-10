import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { PostgresKnowledgeConfigStore } = await import('./postgres-config-store.ts');
const { PostgresQueryError } = await import('../postgres/client.ts');
const { createDefaultKnowledgeBaseConfig, knowledgeConfigDigest, knowledgeIndexFingerprint } = await import('./config-schema.ts');
const scope = { tenantId: 'tenant-a', corpusId: 'corpus-a' };
const now = '2026-11-10T00:00:00.000Z';
const actorId = 'local-owner';

function executable() {
  const value = createDefaultKnowledgeBaseConfig();
  value.ingestion.parserRevision = 'sha256:' + 'a'.repeat(64);
  value.embedding.model = 'rag-publication-' + 'b'.repeat(64) + ':latest';
  value.embedding.revision = 'sha256:' + 'c'.repeat(64);
  return value;
}
function fixture({ published = false, wrapTransactionErrors = false } = {}) {
  let head = null;
  let revisions = new Map();
  const calls = [];
  const query = async (sql, values = []) => {
    calls.push({ sql, values });
    if (/rag_lock_knowledge_config/.test(sql)) return { rows: [] };
    if (/insert into public\.knowledge_base_config_heads/.test(sql)) {
      head ??= { version: '0', draft: null, active: null }; return { rows: [] };
    }
    if (/select h\.version/.test(sql)) return { rows: head ? [{ version: head.version,
      draft: revisions.get(head.draft) ?? null, active: revisions.get(head.active) ?? null }] : [] };
    if (/insert into public\.knowledge_base_config_revisions/.test(sql)) {
      const [tenant_id, corpus_id, revision, config_json, config_digest, index_fingerprint, actor_id, source] = values;
      revisions.set(revision, { tenant_id, corpus_id, revision, config_json: JSON.parse(config_json), config_digest,
        index_fingerprint, actor_id, source, created_at: now }); return { rows: [] };
    }
    if (/update public\.knowledge_base_config_heads/.test(sql)) {
      if (head.version !== values[2]) return { rows: [] };
      head.version = (BigInt(head.version) + 1n).toString();
      if (/set draft_revision/.test(sql)) head.draft = values[3]; else head.active = values[3];
      return { rows: [{ version: head.version }] };
    }
    if (/rag_knowledge_config_has_publications/.test(sql)) return { rows: [{ present: published }] };
    if (/insert into public\.knowledge_base_config_audit_events/.test(sql)) return { rows: [] };
    if (/select r\.tenant_id/.test(sql)) return { rows: [...revisions.values()].reverse().filter(r => !values[2] || BigInt(r.revision) < BigInt(values[2])).slice(0, values[3]) };
    assert.fail('Unexpected store SQL');
  };
  const client = { query, async withTransaction(operation, work) {
    const before = structuredClone({ head, revisions }); calls.push({ begin: operation });
    try { const value = await work({ query }); calls.push({ committed: true }); return value; }
    catch (error) { ({ head, revisions } = before); calls.push({ rolledBack: true }); throw wrapTransactionErrors ? new PostgresQueryError(operation, error) : error; }
  } };
  return { store: new PostgresKnowledgeConfigStore(client), calls, client,
    corrupt() { const value = revisions.values().next().value; value.config_digest = 'sha256:' + 'f'.repeat(64); } };
}
test('knowledge config reads an absent state without creating or activating anything', async () => {
  const f = fixture(); assert.deepEqual(await f.store.getState(scope), { version: '0', draft: null, active: null });
  assert.equal(f.calls.length, 1);
});

test('builtin filter-only changes activate without rewriting old fingerprints or weakening reindex guards', async()=>{
  const f=fixture(),config=executable();
  await f.store.saveDraft(scope,{expectedVersion:'0',config,actorId,source:'manual'});
  const before=await f.store.activate(scope,{expectedVersion:'1',draftRevision:'1',actorId});
  const next=structuredClone(config);next.metadata.filter=[{field:'filename',operator:'eq',value:'a.pdf'}];
  await f.store.saveDraft(scope,{expectedVersion:'2',config:next,actorId,source:'manual'});
  const active=await f.store.activate(scope,{expectedVersion:'3',draftRevision:'3',actorId});
  assert.deepEqual(active.active.config.metadata.filter,next.metadata.filter);
  assert.notEqual(active.active.configDigest,before.active.configDigest);
  assert.equal((await f.store.listRevisions(scope,{limit:10})).find(r=>r.revision==='1').indexFingerprint,before.active.indexFingerprint);
  next.ingestion.chunking.sizeChars=600;
  await f.store.saveDraft(scope,{expectedVersion:'4',config:next,actorId,source:'manual'});
  await assert.rejects(f.store.activate(scope,{expectedVersion:'5',draftRevision:'5',actorId}),{code:'KNOWLEDGE_CONFIG_REINDEX_REQUIRED'});
});

test('real transaction wrappers preserve domain conflicts and fence callback failures', async () => {
  const f = fixture({ wrapTransactionErrors: true });
  const config = executable();
  await f.store.saveDraft(scope, { expectedVersion: '0', config, actorId, source: 'manual' });
  await assert.rejects(f.store.saveDraft(scope, { expectedVersion: '0', config, actorId, source: 'manual' }), { code: 'KNOWLEDGE_CONFIG_CONFLICT' });
  const failure = new Error('enqueue failure');
  await assert.rejects(f.store.withActiveRevision(scope, null, async () => { throw failure; }), error => error === failure);
  await f.store.activate(scope, { expectedVersion: '1', draftRevision: '1', actorId });
  await assert.rejects(f.store.withActiveRevision(scope, null, async () => assert.fail('stale enqueue')), { code: 'KNOWLEDGE_CONFIG_CHANGED' });
});
test('draft saves and activation compare the same head version and retain immutable history', async () => {
  const f = fixture(); const config = executable();
  const first = await f.store.saveDraft(scope, { expectedVersion: '0', config, actorId, source: 'legacy-import' });
  assert.equal(first.version, '1'); assert.equal(first.active, null); assert.equal(first.draft.revision, '1');
  assert.equal(first.draft.configDigest, knowledgeConfigDigest(config));
  assert.equal(first.draft.indexFingerprint, knowledgeIndexFingerprint(config));
  const active = await f.store.activate(scope, { expectedVersion: '1', draftRevision: '1', actorId });
  assert.equal(active.version, '2'); assert.equal(active.active.revision, '1');
  await assert.rejects(f.store.saveDraft(scope, { expectedVersion: '1', config, actorId, source: 'manual' }), { code: 'KNOWLEDGE_CONFIG_CONFLICT' });
  const changed = structuredClone(config); changed.answer.contextTokenBudget = 3000;
  const draft = await f.store.saveDraft(scope, { expectedVersion: '2', config: changed, actorId, source: 'manual' });
  assert.equal(draft.version, '3'); assert.equal(draft.active.revision, '1'); assert.equal(draft.draft.revision, '3');
  assert.deepEqual((await f.store.listRevisions(scope, { limit: 1 })).map(r => r.revision), ['3']);
  assert.deepEqual((await f.store.listRevisions(scope, { limit: 5, beforeRevision: '3' })).map(r => r.revision), ['1']);
  assert.equal(f.calls.filter(c => c.sql?.includes('knowledge_base_config_audit_events')).length, 3);
  const locks = f.calls.filter(c => c.sql?.includes('rag_lock_knowledge_config'));
  assert.ok(locks.length > 0);
  for (const call of locks) {
    assert.deepEqual(call.values, [scope.tenantId, scope.corpusId]);
    assert.match(call.sql, /public\.rag_lock_knowledge_config\(\$1,\$2,false\)/);
  }
});
test('first activation rejects existing publications and leaves its draft and version untouched', async () => {
  const f = fixture({ published: true });
  const before = await f.store.saveDraft(scope, { expectedVersion: '0', config: executable(), actorId, source: 'manual' });
  await assert.rejects(f.store.activate(scope, { expectedVersion: '1', draftRevision: '1', actorId }), { code: 'KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED' });
  assert.deepEqual(await f.store.getState(scope), before);
});
test('index changes cannot replace active configuration without rebuild authority', async () => {
  const f = fixture(); const config = executable();
  await f.store.saveDraft(scope, { expectedVersion: '0', config, actorId, source: 'manual' });
  await f.store.activate(scope, { expectedVersion: '1', draftRevision: '1', actorId });
  config.ingestion.chunking.sizeChars = 600;
  const before = await f.store.saveDraft(scope, { expectedVersion: '2', config, actorId, source: 'manual' });
  await assert.rejects(f.store.activate(scope, { expectedVersion: '3', draftRevision: '3', actorId }), { code: 'KNOWLEDGE_CONFIG_REINDEX_REQUIRED' });
  assert.deepEqual(await f.store.getState(scope), before);
});

test('Docling OCR can be activated initially but either toggle preserves the active index until a rebuild', async () => {
  for (const initial of [false, true]) {
    const f = fixture(), config = executable();
    config.ingestion.parser = 'docling'; config.ingestion.ocrEnabled = initial;
    await f.store.saveDraft(scope, { expectedVersion: '0', config, actorId, source: 'manual' });
    const active = await f.store.activate(scope, { expectedVersion: '1', draftRevision: '1', actorId });
    assert.equal(active.active.config.ingestion.ocrEnabled, initial);
    config.ingestion.ocrEnabled = !initial;
    const before = await f.store.saveDraft(scope, { expectedVersion: '2', config, actorId, source: 'manual' });
    await assert.rejects(f.store.activate(scope, { expectedVersion: '3', draftRevision: '3', actorId }), { code: 'KNOWLEDGE_CONFIG_REINDEX_REQUIRED' });
    assert.deepEqual(await f.store.getState(scope), before);
  }
});
test('active revision fence runs the callback only for the locked current identity', async () => {
  const f = fixture(); const marker = {};
  assert.equal(await f.store.withActiveRevision(scope, null, async tx => { assert.equal(typeof tx.query, 'function'); return marker; }), marker);
  await f.store.saveDraft(scope, { expectedVersion: '0', config: executable(), actorId, source: 'manual' });
  await f.store.activate(scope, { expectedVersion: '1', draftRevision: '1', actorId });
  await assert.rejects(f.store.withActiveRevision(scope, null, async () => assert.fail('stale ingestion must not enqueue')), { code: 'KNOWLEDGE_CONFIG_CHANGED' });
  const workError = new Error('caller operation failed');
  await assert.rejects(f.store.withActiveRevision(scope, '1', async () => { throw workError; }), error => error === workError);
});
test('malformed scope, CAS and pagination reject before database IO; writes require transactions', async () => {
  const f = fixture();
  await assert.rejects(f.store.getState({ ...scope, corpusId: '../escape' }), { code: 'KNOWLEDGE_CONFIG_INVALID' });
  await assert.rejects(f.store.saveDraft(scope, { expectedVersion: '01', config: executable(), actorId, source: 'manual' }), { code: 'KNOWLEDGE_CONFIG_INVALID' });
  await assert.rejects(f.store.listRevisions(scope, { limit: 51 }), { code: 'KNOWLEDGE_CONFIG_INVALID' });
  assert.equal(f.calls.length, 0);
  const store = new PostgresKnowledgeConfigStore({ query: async () => assert.fail('no partial writes') });
  await assert.rejects(store.saveDraft(scope, { expectedVersion: '0', config: executable(), actorId, source: 'manual' }), { code: 'KNOWLEDGE_CONFIG_UNAVAILABLE' });
});
test('stored configuration digest corruption fails closed instead of falling back to defaults', async () => {
  const f = fixture(); await f.store.saveDraft(scope, { expectedVersion: '0', config: executable(), actorId, source: 'manual' }); f.corrupt();
  await assert.rejects(f.store.getState(scope), { code: 'KNOWLEDGE_CONFIG_UNAVAILABLE' });
});
