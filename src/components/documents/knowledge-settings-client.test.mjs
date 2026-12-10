import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({ resolve(s, c, next) { try { return next(s, c); } catch (e) {
  if (e.code === 'ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s + '.ts', c); throw e;
} } });
const client = await import('./knowledge-settings-client.ts');
const { parseMetadataSchema } = await import('../../lib/documents/metadata-form-contract.ts');
const hash = 'sha256:' + 'a'.repeat(64);
const schema = (corpusId = 'corpus') => parseMetadataSchema({ success: true, enabled: true, scope: { tenantId: 'tenant', corpusId },
  knowledgeConfig: { source: 'legacy', revision: null, configDigest: hash, indexFingerprint: hash }, fields: [], defaultFilterCount: 0 });
const configuration = () => ({ schemaVersion: 1, ingestion: { parser: 'builtin', parserRevision: hash }, embedding: { model: 'kept-embedding' },
  retrieval: { strategy: 'hybrid', topK: 3 }, metadata: { fields: [], filter: [] }, answer: { model: 'kept-model', maxOutputTokens: 256 } });
const revision = (number = '1', config = configuration(), source) => ({ revision: number, configuration: config, configDigest: hash, indexFingerprint: hash, ...(source ? { source } : {}) });
const state = (extra = {}) => ({ version: '1', active: revision(), draft: null, indexChange: 'unchanged', ...extra });
const load = (value = state(), selected = schema()) => client.loadKnowledgeSettings(selected, async () => Response.json(value));
const lost = async () => { throw Error('PRIVATE_NETWORK_BODY'); };
async function unknown(operation) {
  let error;
  try { await operation(); } catch (caught) { error = caught; }
  assert.ok(error instanceof client.ConfigMutationUnknownError); return error;
}

test('issued sessions freeze the selected scope and complete state without write IO', async () => {
  let call;
  const session = await client.loadKnowledgeSettings(schema(), async (url, options) => { call = { url, options }; return Response.json(state()); });
  assert.equal(call.url, '/rag-api/knowledge-bases/corpus/config/draft');
  assert.equal(call.options.method, undefined); assert.equal(call.options.cache, 'no-store');
  assert.equal(call.options.redirect, 'error');
  assert.equal(new Headers(call.options.headers).get('x-rag-workspace-id'), 'tenant');
  assert.ok(Object.isFrozen(session.state.active.configuration.ingestion));
  assert.deepEqual(session.state.active.configuration.answer, configuration().answer);
  assert.equal(await client.loadKnowledgeSettings(schema(), async () => new Response(null, { status: 403 })), null);
});

test('initialization and explicit legacy import each save one new draft without activation', async () => {
  for (const [operation, suffix, source] of [['initializeKnowledgeSettings', '', 'manual'], ['importLegacyKnowledgeSettings', '/import-legacy', 'legacy-import']]) {
    const session = await load(state({ version: '0', active: null, indexChange: 'unverified' }));
    let calls = 0;
    const result = await client[operation](session, async (url, options) => {
      calls++; assert.equal(url, '/rag-api/knowledge-bases/corpus/config' + suffix);
      assert.equal(options.redirect, 'error');
      assert.equal(options.method, 'POST'); assert.deepEqual(JSON.parse(options.body), { expectedVersion: '0' });
      return Response.json(state({ version: '1', active: null, draft: revision('1', configuration(), source), indexChange: 'unverified' }));
    });
    assert.equal(calls, 1); assert.equal(result.state.active, null); assert.equal(result.state.draft.source, source);
  }
});

test('initialization refuses an already active configuration before dispatch', async () => {
  await assert.rejects(client.initializeKnowledgeSettings(await load(), async () => assert.fail('must not dispatch')));
});

test('full save snapshots caller input, preserves unrelated sections and never changes active', async () => {
  const session = await load(), selected = configuration(); selected.answer.maxOutputTokens = 512;
  let release, sent;
  const pending = client.saveKnowledgeSettings(session, selected, async (_url, options) => {
    sent = JSON.parse(options.body); return new Promise(resolve => { release = resolve; });
  });
  void pending.catch(() => {});
  assert.equal(typeof release, 'function');
  selected.answer.model = 'late-mutation';
  release(Response.json(state({ version: '2', draft: revision('2', sent.configuration) })));
  const result = await pending;
  assert.equal(sent.expectedVersion, '1'); assert.equal(sent.configuration.answer.model, 'kept-model');
  assert.deepEqual(sent.configuration.embedding, configuration().embedding);
  assert.deepEqual(result.state.active, session.state.active); assert.equal(result.state.draft.revision, '2');
});

test('first activation submits original draft revision rather than the incremented head', async () => {
  const draft = revision('2');
  const session = await load(state({ version: '2', active: null, draft, indexChange: 'unverified' }));
  assert.equal(client.knowledgeActivationBlocker(session), '');
  const result = await client.activateKnowledgeSettings(session, async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), { expectedVersion: '2', draftRevision: '2' });
    return Response.json(state({ version: '3', active: draft, draft }));
  });
  assert.equal(result.state.active.revision, '2'); assert.equal(result.state.version, '3');
  for (const value of [state(), state({ draft: revision() }), state({ version: '2', draft: revision('2'), indexChange: 'rebuild-required' })]) {
    const blocked = await load(value); assert.ok(client.knowledgeActivationBlocker(blocked));
    await assert.rejects(client.activateKnowledgeSettings(blocked, async () => assert.fail('blocked')));
  }
});

test('forged or copied sessions cannot authorize writes', async () => {
  const session = await load();
  for (const method of ['saveKnowledgeSettings', 'importLegacyKnowledgeSettings', 'activateKnowledgeSettings']) {
    const args = method === 'saveKnowledgeSettings' ? [configuration()] : [];
    await assert.rejects(client[method]({ state: session.state }, ...args, async () => assert.fail('unissued')));
  }
});

test('definite CAS rejection differs from unknown transport or malformed success', async () => {
  const session = await load();
  await assert.rejects(client.saveKnowledgeSettings(session, configuration(), async () => Response.json({ error: { code: 'KNOWLEDGE_CONFIG_CONFLICT' } }, { status: 409 })),
    error => error instanceof client.KnowledgeSettingsHttpError && error.code === 'KNOWLEDGE_CONFIG_CONFLICT' && !(error instanceof client.ConfigMutationUnknownError));
  for (const send of [lost, async () => Response.json({}, { status: 503 }), async () => Response.json(state()),
    async () => Response.json(state({ version: '2', draft: revision('2'), active: revision('2') }))]) {
    const error = await unknown(() => client.saveKnowledgeSettings(session, configuration(), send));
    assert.equal(error.expectedVersion, '1'); assert.equal(error.operation, 'save'); assert.doesNotMatch(error.message, /PRIVATE/);
  }
});

test('activation rejects a successful envelope that rewrites the saved draft or active identity', async () => {
  const draft = revision('2'); const session = await load(state({ version: '2', draft }));
  const other = configuration(); other.answer.model = 'unexpected';
  for (const payload of [state({ version: '3', active: draft, draft: revision('3', other) }),
    state({ version: '3', active: { ...draft, indexFingerprint: 'sha256:' + 'b'.repeat(64) }, draft })]) {
    await unknown(() => client.activateKnowledgeSettings(session, async () => Response.json(payload)));
  }
});

test('unknown save stays pending at the same head and only compares exact later desired state', async () => {
  const session = await load(), next = configuration(); next.retrieval.topK = 4;
  const error = await unknown(() => client.saveKnowledgeSettings(session, next, lost));
  assert.equal(client.reconcileKnowledgeMutation(await load(), error), 'pending');
  assert.equal(client.reconcileKnowledgeMutation(await load(state({ version: '2', draft: revision('2', next) })), error), 'expected');
  assert.equal(client.reconcileKnowledgeMutation(await load(state({ version: '2', draft: revision('2') })), error), 'changed');
  assert.throws(() => client.reconcileKnowledgeMutation(awaitSessionCopy(session), error));
});
function awaitSessionCopy(session) { return { state: session.state }; }

test('unknown activation checks the exact active revision and cannot cross scopes or forged tickets', async () => {
  const draft = revision('2'), session = await load(state({ version: '2', draft }));
  const error = await unknown(() => client.activateKnowledgeSettings(session, lost));
  assert.equal(client.reconcileKnowledgeMutation(await load(state({ version: '2', draft })), error), 'pending');
  assert.equal(client.reconcileKnowledgeMutation(await load(state({ version: '3', active: draft, draft })), error), 'expected');
  assert.equal(client.reconcileKnowledgeMutation(await load(state({ version: '3', active: revision('3'), draft: revision('3') })), error), 'changed');
  assert.throws(() => client.reconcileKnowledgeMutation(awaitSessionCopy(session), error));
  const other = await load(state(), schema('other'));
  assert.throws(() => client.reconcileKnowledgeMutation(other, error));
  assert.throws(() => client.reconcileKnowledgeMutation(session, new client.ConfigMutationUnknownError('save', '2')));
});

test('unknown initialization or import never claims success solely from a new head', async () => {
  for (const method of ['initializeKnowledgeSettings', 'importLegacyKnowledgeSettings']) {
    const session = await load(state({ version: '0', active: null, indexChange: 'unverified' }));
    const error = await unknown(() => client[method](session, lost));
    const later = await load(state({ version: '1', active: null, draft: revision('1', configuration(), method.startsWith('initialize') ? 'manual' : 'legacy-import'), indexChange: 'unverified' }));
    assert.equal(client.reconcileKnowledgeMutation(later, error), 'changed');
  }
});

test('pre-cancelled and invalid oversized saves do no network IO; post-send cancellation remains unknown', async () => {
  const session = await load(), controller = new AbortController(); controller.abort();
  await assert.rejects(client.saveKnowledgeSettings(session, configuration(), async () => assert.fail('preabort'), controller.signal), { name: 'AbortError' });
  await assert.rejects(client.saveKnowledgeSettings(session, { ...configuration(), extra: 'x'.repeat(32769) }, async () => assert.fail('oversized')));
  const during = new AbortController();
  await unknown(() => client.saveKnowledgeSettings(session, configuration(), async () => { during.abort(); return Response.json(state({ version: '2', draft: revision('2') })); }, during.signal));
});

test('state bounds reject malformed identities, declared metadata and oversized configuration', async () => {
  for (const payload of [state({ version: '01' }), state({ active: { ...revision(), configDigest: 'fake' } }),
    state({ active: revision('2') }), state({ active: revision('1', { ...configuration(), metadata: { fields: [], filter: [{ field: 'undeclared', operator: 'eq', value: true }] } }) }),
    state({ active: revision('1', { ...configuration(), extra: 'x'.repeat(32769) }) })]) await assert.rejects(load(payload));
});

test('initializing an imported draft preserves the server replacement and rejects false success claims', async () => {
  const session = await load(state({ version: '1', active: null, draft: revision('1', configuration(), 'legacy-import'), indexChange: 'unverified' }));
  const prepared = configuration(); prepared.embedding.model = 'observed-publication-alias';
  const next = await client.initializeKnowledgeSettings(session, async () => Response.json(state({ version: '2', active: null,
    draft: revision('2', prepared, 'manual'), indexChange: 'unverified' })));
  assert.equal(next.state.draft.configuration.embedding.model, 'observed-publication-alias');
  for (const payload of [state({ version: '2', active: null, draft: revision('2', prepared, 'legacy-import'), indexChange: 'unverified' }),
    state({ version: '2', active: revision(), draft: revision('2', prepared, 'manual') })]) {
    await unknown(() => client.initializeKnowledgeSettings(session, async () => Response.json(payload)));
  }
});

test('configuration byte limits preserve two exact 32KiB revisions and reject lossy input before IO', async () => {
  const maximum = { ...configuration(), extra: '' };
  maximum.extra = 'x'.repeat(32768 - new TextEncoder().encode(JSON.stringify(maximum)).byteLength);
  const session = await load(state({ active: revision('1', maximum), draft: revision('1', maximum) }));
  assert.equal(new TextEncoder().encode(JSON.stringify(session.state.active.configuration)).byteLength, 32768);
  let getterCalls = 0;
  const getter = configuration(); Object.defineProperty(getter, 'extra', { enumerable: true, get() { getterCalls++; return 'hidden'; } });
  for (const value of [{ ...configuration(), extra: '中'.repeat(11000) }, { ...configuration(), extra: NaN },
    { ...configuration(), extra: undefined }, { ...configuration(), extra: new Date() }, getter]) {
    await assert.rejects(client.saveKnowledgeSettings(session, value, async () => assert.fail('invalid input must not dispatch')));
  }
  assert.equal(getterCalls, 0);
});

test('safe HTTP error mapping reports model preparation without exposing arbitrary error data', async () => {
  const session = await load();
  await assert.rejects(client.saveKnowledgeSettings(session, configuration(), async () => Response.json({
    error: { code: 'KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED', message: 'PRIVATE_MODEL_ENDPOINT' },
  }, { status: 409 })), error => error instanceof client.KnowledgeSettingsHttpError && /模型管理员/.test(error.message) && !/PRIVATE/.test(error.message));
  await assert.rejects(client.saveKnowledgeSettings(session, configuration(), async () => Response.json({
    error: { code: 'PRIVATE bearer=secret', message: 'PRIVATE_MODEL_ENDPOINT' },
  }, { status: 422 })), error => error.code === 'CONFIGURATION_REJECTED' && !/PRIVATE|secret/.test(error.message));
});

test('cancelled late reads issue no session, and each uncertain mutation attempts its HTTP request only once', async () => {
  const controller = new AbortController(); let release;
  const pending = client.loadKnowledgeSettings(schema(), async () => new Promise(resolve => { release = resolve; }), controller.signal);
  controller.abort(); release(Response.json(state()));
  await assert.rejects(pending, { name: 'AbortError' });
  const session = await load(); let sends = 0;
  const error = await unknown(() => client.saveKnowledgeSettings(session, configuration(), async () => { sends++; throw Error('network'); }));
  assert.equal(sends, 1); assert.equal(client.reconcileKnowledgeMutation(await load(), error), 'pending');
  assert.ok(Object.isFrozen(error));
});

test('read failures never expose raw transport or malformed response bodies to the UI', async () => {
  for (const fetcher of [async () => { throw Error('PRIVATE_NETWORK_DETAIL'); }, async () => new Response('PRIVATE_RESPONSE_BODY')]) {
    await assert.rejects(client.loadKnowledgeSettings(schema(), fetcher), error => !/PRIVATE/.test(error.message));
  }
});
