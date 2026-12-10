import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({ resolve(specifier, context, nextResolve) {
  try { return nextResolve(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
    throw error;
  }
} });
const { compactNavigation, createNavigationCards, navigationDigest, navigationTerms } = await import('./navigation-compaction.ts');
const { DEFAULT_SOURCE_NAVIGATION_BUDGET, estimateTokens } = await import('./contracts.ts');

const document = (id, source, metadata = {}) => ({ documentId: id, documentVersion: `sha256:${id.padEnd(64, 'a')}`, tenantId: 'tenant', corpusId: 'corpus', source, contentType: 'text/plain', byteSize: 10, trustLevel: 'external', enabled: true, lifecycle: 'active', metadata });

test('navigation terms preserve words and CJK signals', () => {
  const terms = navigationTerms('报销 policy 2026');
  assert.ok(terms.includes('报'));
  assert.ok(terms.includes('policy'));
  assert.ok(terms.includes('2026'));
});

test('navigation cards deduplicate and exclude inactive documents', () => {
  const cards = createNavigationCards([document('a', 'expense-policy.md', { topic: '报销' }), document('a', 'expense-policy.md', { topic: '报销' }), { ...document('b', 'old.md'), lifecycle: 'revoked' }]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].source, 'expense-policy.md');
});

test('compaction applies selection priority and hard bounds', () => {
  const cards = createNavigationCards([document('a', 'expense-policy.md', { topic: '报销' }), document('b', 'security.md', { topic: '安全' }), document('c', 'random.md', { topic: '其他' })]);
  const selected = compactNavigation(cards, '报销', { ...DEFAULT_SOURCE_NAVIGATION_BUDGET, maxCards: 2, maxNavigationTokens: 200 }, ['c']);
  assert.equal(selected[0].documentId, 'c');
  assert.ok(selected.length <= 2);
  assert.match(navigationDigest(selected), /^sha256:/);
});

test('navigation digest changes when validity or allowlisted metadata changes', () => {
  const base = document('policy', 'policy.md', { title: '旧制度' });
  const changed = { ...base, validFrom: '2026-01-01', metadata: { title: '新制度' } };
  assert.notEqual(navigationDigest(createNavigationCards([base])), navigationDigest(createNavigationCards([changed])));
});

test('compaction keeps a single oversized card within the token budget', () => {
  const cards = createNavigationCards([document('large', 'large.md', { title: 'keyword '.repeat(400) })]);
  const selected = compactNavigation(cards, 'keyword', { ...DEFAULT_SOURCE_NAVIGATION_BUDGET, maxCards: 1, maxNavigationTokens: 128 });
  assert.equal(selected.length, 1);
  assert.ok(estimateTokens(JSON.stringify(selected[0])) <= 128);
});
