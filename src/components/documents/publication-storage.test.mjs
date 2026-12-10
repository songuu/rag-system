import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !specifier.endsWith('.ts')) {
      return next(specifier + '.ts', context);
    }
    throw error;
  }
} });
const { createScopedPublicationStorage, publicationStorageEventMatches } = await import('./publication-storage.ts');
const { savePublicationRecords, loadPublicationRecords, dismissPublicationRecord, submitStoredPublicationFile,
  PUBLICATION_STORAGE_KEY, PUBLICATION_RECORD_PREFIX } = await import('./publication-client.ts');

const identity = (principalId = 'user-a', tenantId = 'tenant-a', corpusId = 'corpus-a') => ({ principalId, tenantId, corpusId });
const requestId = '1fdfd827-b0da-4fd1-a99b-2f434e7f473b';
const item = (name = 'private-a.txt', phase = 'unknown') => ({ requestId, documentId: `upload:${requestId}`,
  name, phase, createdAt: '2026-11-30T00:00:00.000Z' });
function memoryStorage() {
  const entries = new Map(), reads = [];
  return { entries, reads, get length() { return entries.size; }, key(index) { return [...entries.keys()][index] ?? null; },
    getItem(key) { reads.push(key); return entries.get(key) ?? null; },
    setItem(key, value) { entries.set(key, String(value)); }, removeItem(key) { entries.delete(key); } };
}

test('the same request ID is isolated across two principals and two knowledge bases', () => {
  const raw = memoryStorage();
  const scopes = [identity(), identity('user-a', 'tenant-a', 'corpus-b'), identity('user-b'), identity('user-b', 'tenant-a', 'corpus-b')];
  const views = scopes.map(scope => createScopedPublicationStorage(raw, scope));
  for (const [index, view] of views.entries()) savePublicationRecords(view, [item(`private-${index}.txt`, 'pending')]);
  savePublicationRecords(views[0], [item('private-0.txt', 'published')]);
  for (const [index, view] of views.entries()) {
    assert.deepEqual(loadPublicationRecords(view), [item(`private-${index}.txt`, index === 0 ? 'published' : 'pending')]);
    assert.equal(view.length, index === 0 ? 3 : 2);
  }
  assert.ok([...raw.entries.keys()].every(key => key.startsWith('rag.document-publication.v3:')));
});

test('namespace encoding separates tenant boundaries and delimiter-shaped identities', () => {
  const raw = memoryStorage();
  const scopes = [identity('user:a', 'b', 'c'), identity('user', 'a:b', 'c'), identity('user', 'a', 'b:c'), identity('user', 'tenant-b')];
  const views = scopes.map(scope => createScopedPublicationStorage(raw, scope));
  views.forEach((view, index) => view.setItem('same:key', String(index)));
  views.forEach((view, index) => assert.equal(view.getItem('same:key'), String(index)));
  assert.equal(raw.length, 4);
});

test('same-scope tabs retain monotone phase observations and dismiss tombstones without affecting other scopes', () => {
  const raw = memoryStorage(), first = createScopedPublicationStorage(raw, identity());
  const stale = createScopedPublicationStorage(raw, identity()), other = createScopedPublicationStorage(raw, identity('user-b'));
  savePublicationRecords(first, [item()]);
  savePublicationRecords(other, [item('other-user.txt', 'pending')]);
  savePublicationRecords(first, [item('private-a.txt', 'published')]);
  savePublicationRecords(stale, [item()]);
  assert.equal(loadPublicationRecords(first)[0].phase, 'published');
  assert.deepEqual(dismissPublicationRecord(first, requestId), []);
  savePublicationRecords(stale, [item('private-a.txt', 'published')]);
  assert.deepEqual(loadPublicationRecords(first), []);
  assert.deepEqual(loadPublicationRecords(other), [item('other-user.txt', 'pending')]);
  assert.throws(() => dismissPublicationRecord(other, requestId), /待确认/);
});

test('unowned v1 and v2 records are never adopted, read as values or deleted', () => {
  const raw = memoryStorage(), legacy = item('unowned.txt', 'published');
  raw.setItem(PUBLICATION_STORAGE_KEY, JSON.stringify([legacy]));
  raw.setItem(PUBLICATION_RECORD_PREFIX + requestId, JSON.stringify(legacy));
  raw.setItem(PUBLICATION_RECORD_PREFIX + requestId + ':phase:published', 'true');
  const before = new Map(raw.entries), view = createScopedPublicationStorage(raw, identity());
  assert.deepEqual(loadPublicationRecords(view), []);
  assert.equal(view.length, 0); assert.equal(view.key(0), null);
  savePublicationRecords(view, [item()]);
  for (const [key, value] of before) {
    assert.equal(raw.entries.get(key), value);
    assert.equal(raw.reads.includes(key), false);
  }
  assert.deepEqual(loadPublicationRecords(view), [item()]);
});

test('raw physical keys cannot escape the view through get, remove, set or enumeration', () => {
  const raw = memoryStorage(), own = createScopedPublicationStorage(raw, identity());
  const other = createScopedPublicationStorage(raw, identity('user-b'));
  other.setItem('secret', 'other-private-value');
  const foreignPhysicalKey = raw.key(0);
  assert.equal(own.getItem(foreignPhysicalKey), null);
  own.removeItem(foreignPhysicalKey);
  assert.equal(other.getItem('secret'), 'other-private-value');
  own.setItem(foreignPhysicalKey, 'scoped-local-value');
  assert.equal(other.getItem('secret'), 'other-private-value');
  assert.equal(own.getItem(foreignPhysicalKey), 'scoped-local-value');
  assert.equal(own.length, 1); assert.equal(own.key(0), foreignPhysicalKey); assert.equal(own.key(1), null);
  own.removeItem(foreignPhysicalKey); assert.equal(own.length, 0); assert.equal(other.length, 1);
});

test('storage events refresh only the original namespace, including independent same-scope tabs', () => {
  const raw = memoryStorage(), scope = identity(), otherScope = identity('user-b');
  createScopedPublicationStorage(raw, scope).setItem('first', 'a');
  createScopedPublicationStorage(raw, otherScope).setItem('second', 'b');
  const [own, other] = [...raw.entries.keys()];
  assert.equal(publicationStorageEventMatches(scope, own), true);
  assert.equal(publicationStorageEventMatches(scope, other), false);
  assert.equal(publicationStorageEventMatches(scope, PUBLICATION_STORAGE_KEY), false);
  assert.equal(publicationStorageEventMatches(scope, PUBLICATION_RECORD_PREFIX + requestId), false);
  assert.equal(publicationStorageEventMatches(scope, own + ':malformed'), false);
  assert.equal(publicationStorageEventMatches(scope, null), true);
});

test('a view snapshots identity and does not persist unrelated identity fields', () => {
  const raw = memoryStorage(), mutable = { ...identity(), csrfToken: 'csrf-secret', accessToken: 'token-secret' };
  const view = createScopedPublicationStorage(raw, mutable);
  mutable.principalId = 'user-b'; mutable.tenantId = 'tenant-b'; mutable.corpusId = 'corpus-b';
  view.setItem('identity', 'original');
  assert.equal(createScopedPublicationStorage(raw, identity()).getItem('identity'), 'original');
  assert.equal(createScopedPublicationStorage(raw, mutable).getItem('identity'), null);
  assert.equal(Object.isFrozen(view), true);
  assert.doesNotMatch(JSON.stringify([...raw.entries]), /csrf-secret|token-secret/);
});

test('invalid identity components fail before any storage access', () => {
  const raw = { get length() { assert.fail('invalid identities must not enumerate storage'); } };
  const bad = ['', ' user', 'user ', 'a/b', 'a\\b', 'a\nb', '\u0000', '\ud800', '用户', 'a'.repeat(129), null, 7];
  for (const field of ['principalId', 'tenantId', 'corpusId']) for (const value of bad) {
    assert.throws(() => createScopedPublicationStorage(raw, { ...identity(), [field]: value }), /identity|身份/i);
    assert.throws(() => publicationStorageEventMatches({ ...identity(), [field]: value }, null), /identity|身份/i);
  }
  assert.throws(() => createScopedPublicationStorage(raw, null), /identity|身份/i);
  assert.throws(() => createScopedPublicationStorage(raw, []), /identity|身份/i);
});

test('logical key round trips remain collision free for punctuation, Unicode and empty strings', () => {
  const raw = memoryStorage(), view = createScopedPublicationStorage(raw, identity());
  const keys = ['', ':', '"', '资料', '\ud800', 'rag.document-publication.v3:[other]:', 'a\u0000b'];
  keys.forEach((key, index) => view.setItem(key, String(index)));
  assert.equal(raw.length, keys.length);
  assert.deepEqual(Array.from({ length: view.length }, (_, index) => view.key(index)), keys);
  keys.forEach((key, index) => assert.equal(view.getItem(key), String(index)));
  assert.equal(view.key(-1), null); assert.equal(view.key(0.5), null);
});

test('storage failures carry operation context and prevent dispatch before a durable upload identity exists', async () => {
  const cause = new Error('storage denied');
  const assertContext = callback => assert.throws(callback, error => error.cause === cause && /发布记录/.test(error.message));
  const blocked = { get length() { throw cause; }, key() { throw cause; }, getItem() { throw cause; }, setItem() { throw cause; }, removeItem() { throw cause; } };
  const view = createScopedPublicationStorage(blocked, identity());
  assertContext(() => view.length); assertContext(() => view.key(0)); assertContext(() => view.getItem('x'));
  assertContext(() => view.setItem('x', 'y')); assertContext(() => view.removeItem('x'));
  let dispatches = 0;
  await assert.rejects(submitStoredPublicationFile(new File(['body'], 'a.txt'), item(), view, async () => {
    dispatches++; return Response.json({});
  }), /发布记录/);
  assert.equal(dispatches, 0);
});

test('listKeys returns a frozen scoped snapshot with one physical enumeration',()=>{
  const raw=memoryStorage(),own=createScopedPublicationStorage(raw,identity()),other=createScopedPublicationStorage(raw,identity('user-b'));
  own.setItem('one','1');own.setItem('two','2');other.setItem('hidden','3');let enumerations=0;const key=raw.key;raw.key=index=>{enumerations++;return key(index);};
  const keys=own.listKeys();assert.deepEqual(keys,['one','two']);assert.equal(Object.isFrozen(keys),true);assert.equal(enumerations,raw.length);
  own.setItem('three','3');assert.deepEqual(keys,['one','two']);assert.deepEqual(own.listKeys(),['one','two','three']);
});

test('listKeys retains safe storage failure context',()=>{
  const cause=Error('private storage failure'),storage={get length(){throw cause;},key(){throw cause;}};
  assert.throws(()=>createScopedPublicationStorage(storage,identity()).listKeys(),error=>error.cause===cause&&/发布记录/.test(error.message)&&!error.message.includes('private'));
});
