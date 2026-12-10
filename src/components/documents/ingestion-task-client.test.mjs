import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createServer } from 'node:http';
import test from 'node:test';

registerHooks({ resolve(specifier, context, nextResolve) {
  try { return nextResolve(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !specifier.endsWith('.ts')) return nextResolve(specifier + '.ts', context);
    throw error;
  }
} });
const { createIngestionTaskClient, IngestionTaskReadSupersededError } = await import('./ingestion-task-client.ts');

const record = { requestId: '1fdfd827-b0da-4fd1-a99b-2f434e7f473b', documentId: 'upload:1fdfd827-b0da-4fd1-a99b-2f434e7f473b', name: 'a.txt', createdAt: '2026-11-30T00:00:00.000Z', phase: 'pending' };
function memoryStorage() {
  const entries = new Map();
  return { entries, get length() { return entries.size; }, key(index) { return [...entries.keys()][index] ?? null; },
    getItem(key) { return entries.get(key) ?? null; }, setItem(key, value) { entries.set(key, String(value)); }, removeItem(key) { entries.delete(key); } };
}
function payload(state, overrides = {}) {
  return { success: true, requestId: record.requestId, status: {
    ingestionState: state, queueState: state === 'queued' || state === 'running' || state === 'prepared' ? 'queued' : undefined,
    attemptState: state === 'running' ? 'staging' : state === 'queued' || state === 'prepared' ? 'queued' : 'failed',
    currentlyActive: false, backendVerified: false, ...overrides,
  } };
}
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

test('starting a background read does not revoke the last completed snapshot; cancellation fences that older read', async () => {
  let gets=0,posts=0;const pending=deferred();
  const client=createIngestionTaskClient({storage:memoryStorage(),fetcher:async(_url,init)=>{
    if(init?.method==='POST'){posts++;return Response.json({success:true});}
    if(++gets===2)return pending.promise;
    return Response.json(payload(gets===1?'queued':'cancelled'));
  }});
  const visible=await client.read(record),background=client.read(record);
  const outcome=await client.cancel(visible);assert.equal(outcome.outcome,'cancelled');assert.equal(posts,1);
  pending.resolve(Response.json(payload('queued')));await assert.rejects(background,IngestionTaskReadSupersededError);
});

test('status reads use the issued scoped transport, immutable identity, exact GET query and bounded signal', async () => {
  const input = { ...record }, pending = deferred(); let options, url;
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async (path, init) => { url = path; options = init; return pending.promise; } });
  const read = client.read(input); input.requestId = 'changed'; input.documentId = 'changed'; input.name = 'changed';
  pending.resolve(Response.json(payload('queued'))); const snapshot = await read;
  assert.equal(url, '/rag-api/documents/publications?' + new URLSearchParams({ requestId: record.requestId, documentId: record.documentId }));
  assert.equal(options.cache, 'no-store'); assert.ok(options.signal instanceof AbortSignal);
  assert.equal(snapshot.record.name, record.name); assert.equal(snapshot.canCancel, true);
  assert.equal(Object.isFrozen(snapshot), true); assert.equal(Object.isFrozen(snapshot.record), true);
});

test('client construction is lazy and invalid task identities fail before network or storage', async () => {
  let access = 0, network = 0;
  const storage = { get length() { access++; throw Error('secret'); }, getItem() { access++; throw Error('secret'); }, setItem() { access++; throw Error('secret'); } };
  const client = createIngestionTaskClient({ storage, fetcher: async () => { network++; throw Error('secret'); } });
  assert.equal(access, 0);
  await assert.rejects(client.read({ ...record, documentId: 'different' }), /任务|记录|标识/);
  assert.equal(access, 0); assert.equal(network, 0);
});

test('POST acknowledgement alone cannot confirm cancellation; original GET must observe cancelled', async () => {
  const calls = [], storage = memoryStorage(); let gets = 0;
  const client = createIngestionTaskClient({ storage, fetcher: async (url, init) => {
    calls.push({ url, init });
    return init?.method === 'POST' ? Response.json({ success: true, ingestionState: 'cancelled' }) : Response.json(payload(++gets === 1 ? 'queued' : 'cancelled'));
  } });
  const snapshot = await client.read(record), result = await client.cancel(snapshot);
  assert.equal(result.outcome, 'cancelled'); assert.equal(result.snapshot.stage, 'cancelled');
  assert.equal(client.cancellation(record).kind, 'cancelled'); assert.equal(calls.length, 3);
  const post = calls[1]; assert.equal(post.url, '/rag-api/documents/publications?action=cancel');
  assert.deepEqual(JSON.parse(post.init.body), { requestId: record.requestId });
  assert.equal(new Headers(post.init.headers).get('Content-Type'), 'application/json');
});

test('readback queued keeps durable unknown even when POST says cancelled; reload only reads', async () => {
  const storage = memoryStorage(); let posts = 0;
  const fetcher = async (_url, init) => { if (init?.method === 'POST') { posts++; return Response.json({ success: true, ingestionState: 'cancelled' }); } return Response.json(payload('queued')); };
  const client = createIngestionTaskClient({ storage, fetcher }), result = await client.cancel(await client.read(record));
  assert.equal(result.outcome, 'unknown'); assert.equal(client.cancellation(record).blocked, true);
  await assert.rejects(client.cancel(result.snapshot)); assert.equal(posts, 1);
  const reloaded = createIngestionTaskClient({ storage, fetcher });
  assert.equal(reloaded.cancellation(record).kind, 'unknown'); await reloaded.read(record); assert.equal(posts, 1);
  await assert.rejects(reloaded.cancel(await reloaded.read(record))); assert.equal(posts, 1);
});

test('prepared 409 handoff and failed 200 are confirmed as not cancelled, never cancelled', async () => {
  for (const [state, status] of [['prepared', 409], ['failed', 200]]) {
    let gets = 0;
    const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async (_url, init) => init?.method === 'POST'
      ? Response.json({ success: status === 200, ingestionState: state, error: { code: 'INGESTION_NOT_CANCELLABLE', message: 'private' } }, { status })
      : Response.json(payload(++gets === 1 ? 'running' : state)) });
    const result = await client.cancel(await client.read(record));
    assert.equal(result.outcome, 'not-cancelled'); assert.equal(result.snapshot.ingestionState, state);
    assert.equal(client.cancellation(record).kind, 'not-cancelled');
  }
});

test('lost POST acknowledgement still reconciles once through original GET', async () => {
  let gets = 0, posts = 0;
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async (_url, init) => {
    if (init?.method === 'POST') { posts++; throw Error('private socket detail'); }
    return Response.json(payload(++gets === 1 ? 'running' : 'cancelled'));
  } });
  const result = await client.cancel(await client.read(record)); assert.equal(result.outcome, 'cancelled'); assert.equal(posts, 1); assert.equal(gets, 2);
});

test('lost acknowledgement plus unavailable readback retains unknown and does not replay', async () => {
  let gets = 0, posts = 0;
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async (_url, init) => {
    if (init?.method === 'POST') { posts++; throw Error('private socket detail'); }
    if (++gets > 1) return Response.json({ error: { message: 'private database detail' } }, { status: 503 });
    return Response.json(payload('queued'));
  } });
  const snapshot = await client.read(record), result = await client.cancel(snapshot);
  assert.equal(result.outcome, 'unknown'); assert.equal(client.cancellation(record).blocked, true);
  await assert.rejects(client.cancel(snapshot), error => !error.message.includes('private'));
  assert.equal(posts, 1);
});

test('duplicate synchronous cancel clicks cannot dispatch a second POST', async () => {
  let posts = 0, gets = 0; const pending = deferred();
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async (_url, init) => {
    if (init?.method === 'POST') { posts++; return pending.promise; }
    return Response.json(payload(++gets === 1 ? 'queued' : 'cancelled'));
  } });
  const snapshot = await client.read(record), first = client.cancel(snapshot);
  await assert.rejects(client.cancel(snapshot)); assert.equal(posts, 1);
  pending.resolve(Response.json({ success: true })); assert.equal((await first).outcome, 'cancelled');
  await assert.rejects(client.cancel(snapshot)); assert.equal(posts, 1);
});

test('forged, foreign-client and stale issued snapshots cannot cancel', async () => {
  let posts = 0; const fetcher = async (_url, init) => { if (init?.method === 'POST') posts++; return Response.json(payload('queued')); };
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher }), other = createIngestionTaskClient({ storage: memoryStorage(), fetcher });
  const first = await client.read(record), second = await client.read(record);
  await assert.rejects(client.cancel({ ...second })); await assert.rejects(other.cancel(second)); await assert.rejects(client.cancel(first));
  assert.equal(posts, 0);
});

test('newer status read fences a non-cooperative late response', async () => {
  const pending = deferred(); let gets = 0;
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async () => ++gets === 1 ? pending.promise : Response.json(payload('running')) });
  const oldRead = client.read(record), current = await client.read(record);
  pending.resolve(Response.json(payload('queued')));
  await assert.rejects(oldRead, IngestionTaskReadSupersededError); assert.equal(current.stage, 'running');
});

test('cancel invalidates earlier reads so late queued cannot overwrite observed cancellation', async () => {
  const pending = deferred(); let gets = 0;
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async (_url, init) => {
    if (init?.method === 'POST') return Response.json({ success: true });
    gets++; return gets === 1 ? pending.promise : Response.json(payload(gets === 2 ? 'running' : 'cancelled'));
  } });
  const oldRead = client.read(record), snapshot = await client.read(record), result = await client.cancel(snapshot);
  pending.resolve(Response.json(payload('queued'))); await assert.rejects(oldRead, IngestionTaskReadSupersededError);
  assert.equal(result.outcome, 'cancelled'); assert.equal(client.cancellation(record).blocked, false);
});

test('already-aborted cancel writes no intent and sends no POST', async () => {
  let posts = 0; const storage = memoryStorage(), controller = new AbortController();
  const client = createIngestionTaskClient({ storage, fetcher: async (_url, init) => { if (init?.method === 'POST') posts++; return Response.json(payload('queued')); } });
  const snapshot = await client.read(record); controller.abort();
  await assert.rejects(client.cancel(snapshot, controller.signal), error => error.name === 'AbortError');
  assert.equal(posts, 0); assert.equal(storage.length, 0);
});

test('aborted non-cooperative POST remains unknown and late response cannot trigger GET or settle', async () => {
  let posts = 0, gets = 0; const pending = deferred(), controller = new AbortController();
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async (_url, init) => {
    if (init?.method === 'POST') { posts++; return pending.promise; } gets++; return Response.json(payload('queued'));
  } });
  const snapshot = await client.read(record), cancel = client.cancel(snapshot, controller.signal); controller.abort();
  const result = await cancel; assert.equal(result.outcome, 'unknown'); assert.equal(posts, 1); assert.equal(gets, 1);
  pending.resolve(Response.json({ success: true, ingestionState: 'cancelled' })); await new Promise(resolve => setImmediate(resolve));
  assert.equal(client.cancellation(record).blocked, true); assert.equal(gets, 1);
});

test('intent storage failure prevents POST; failed resolution stays unknown', async () => {
  let posts = 0, gets = 0; const storage = memoryStorage(), setItem = storage.setItem;
  const client = createIngestionTaskClient({ storage, fetcher: async (_url, init) => {
    if (init?.method === 'POST') { posts++; return Response.json({ success: true }); }
    return Response.json(payload(++gets === 1 ? 'queued' : 'cancelled'));
  } });
  const snapshot = await client.read(record); storage.setItem = () => { throw Error('private quota'); };
  await assert.rejects(client.cancel(snapshot)); assert.equal(posts, 0);
  storage.setItem = (key, value) => { if (key.includes(':resolved:')) throw Error('private quota'); setItem(key, value); };
  const result = await client.cancel(snapshot); assert.equal(result.outcome, 'unknown'); assert.equal(posts, 1); assert.equal(client.cancellation(record).blocked, true);
});

test('malformed, oversized and mismatched GET data cannot authorize cancellation or leak messages', async () => {
  const bodies = [new Response('broken-json'), new Response('x'.repeat(32769)), new Response('{}', { headers: { 'Content-Length': '32769' } })];
  for (const response of bodies) {
    const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async () => response });
    await assert.rejects(client.read(record), error => !error.message.includes('broken-json') && !error.message.includes('xxxx'));
  }
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: async () => Response.json({ ...payload('queued'), requestId: 'other', error: { message: 'private' } }) });
  const snapshot = await client.read(record); assert.equal(snapshot.canCancel, false); assert.equal(snapshot.stage, 'unknown');
  await assert.rejects(client.cancel(snapshot));
});

test('caller abort bounds non-cooperative GET and streaming body reads', async () => {
  for (const fetcher of [async () => new Promise(() => {}), async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); } }))]) {
    const controller = new AbortController(), client = createIngestionTaskClient({ storage: memoryStorage(), fetcher });
    const pending = client.read(record, controller.signal); controller.abort();
    await assert.rejects(pending, error => error.name === 'AbortError');
  }
});

test('synchronous transport abort still consumes its rejected promise without an unhandled rejection', async () => {
  const controller = new AbortController();
  const client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: () => {
    controller.abort(); return Promise.reject(Error('private transport failure'));
  } });
  await assert.rejects(client.read(record, controller.signal), error => error.name === 'AbortError');
  await new Promise(resolve => setImmediate(resolve));
});

test('real local HTTP cancellation uses one POST and exact original GET identity', async () => {
  let state = 'running', posts = 0; const identities = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'POST' && url.searchParams.get('action') === 'cancel') {
      let text = ''; for await (const chunk of request) text += chunk;
      assert.deepEqual(JSON.parse(text), { requestId: record.requestId }); posts++; state = 'cancelled';
      response.end(JSON.stringify({ success: true, requestId: record.requestId, documentId: record.documentId, ingestionState: state }));
    } else {
      identities.push([url.searchParams.get('requestId'), url.searchParams.get('documentId')]); response.end(JSON.stringify(payload(state)));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`, client = createIngestionTaskClient({ storage: memoryStorage(), fetcher: (path, init) => fetch(origin + path, init) });
    assert.equal((await client.cancel(await client.read(record))).outcome, 'cancelled'); assert.equal(posts, 1);
    assert.deepEqual(identities, [[record.requestId, record.documentId], [record.requestId, record.documentId]]);
  } finally { server.closeAllConnections(); await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
