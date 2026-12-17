import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendCompletedTurn,
  isCanonicalCreateAgentQueryAnalysis,
  safeAnswerString,
} from './home-message-utils.ts';

test('appendCompletedTurn enforces whole-turn cap and bounds total history length', () => {
  assert.deepEqual(appendCompletedTurn([], '', 'answer'), []);
  assert.deepEqual(appendCompletedTurn([], 'q'.repeat(1001), 'answer'), []);

  let history = [];
  for (let i = 1; i <= 5; i++) {
    history = appendCompletedTurn(history, `q${i}`, `a${i}`);
  }
  assert.equal(history.length, 8);
  assert.equal(history[0].content, 'q2');
  assert.equal(history.at(-1).content, 'a5');
});

test('safeAnswerString normalizes strings, AIMessage content blocks, and nullish values', () => {
  assert.equal(safeAnswerString(null), '');
  assert.equal(safeAnswerString('plain text'), 'plain text');
  assert.equal(safeAnswerString({ content: 'from message' }), 'from message');
  assert.equal(safeAnswerString({ content: [{ text: 'part1' }, 'part2'] }), 'part1part2');
});

test('isCanonicalCreateAgentQueryAnalysis discriminates canonical analysis payloads', () => {
  assert.equal(isCanonicalCreateAgentQueryAnalysis(null), false);
  assert.equal(isCanonicalCreateAgentQueryAnalysis({ analysisMode: 'legacy' }), false);
  assert.equal(isCanonicalCreateAgentQueryAnalysis({ analysisMode: 'canonical-create-agent' }), true);
});
