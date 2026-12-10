import assert from 'node:assert/strict';
import test from 'node:test';
import { ProgressiveSourceError, normalizeBudget, validateRequest } from './contracts.ts';

test('request validation bounds history and question', () => {
  const value = validateRequest({ question: '  expense policy  ', history: [{ role: 'user', content: 'context' }] });
  assert.equal(value.question, 'expense policy');
  assert.equal(value.history.length, 1);
  assert.throws(() => validateRequest({ question: 'x'.repeat(2001) }), ProgressiveSourceError);
});

test('budget validation rejects values outside the canary bounds', () => {
  assert.equal(normalizeBudget({ maxCards: 2 }).maxCards, 2);
  assert.throws(() => normalizeBudget({ maxDocuments: 0 }), ProgressiveSourceError);
});
