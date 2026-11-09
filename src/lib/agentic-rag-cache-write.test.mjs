import assert from 'node:assert/strict';
import test from 'node:test';

const agenticModule = await import('./agentic-rag.ts');
const { AgenticRAGSystem } = agenticModule.AgenticRAGSystem ? agenticModule : agenticModule.default;

function createSystem(writeCache) {
  const system = Object.create(AgenticRAGSystem.prototype);
  system.config = { enableSemanticCache: true };
  system.graph = { invoke: async () => ({ answer: 'answer', context: 'context', workflowSteps: [] }) };
  system.semanticCache = { get: async () => ({ hit: false }), set: writeCache };
  return system;
}

test('a cache timeout does not discard a completed answer', async () => {
  const calls = [];
  const system = createSystem(async (...args) => {
    calls.push(args);
    throw new DOMException('private provider details', 'TimeoutError');
  });
  const originalError = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args);
  try {
    const result = await system.query('question', { skipSemanticCache: true });
    assert.equal(result.answer, 'answer');
    assert.equal(result.error, undefined);
    assert.deepEqual(calls, [['question', 'answer', 'context']]);
    assert.equal(logs[0][1].phase, 'semantic-cache-write');
    assert.equal(logs[0][1].name, 'TimeoutError');
    assert.doesNotMatch(JSON.stringify(logs), /private provider details|question/);
  } finally {
    console.error = originalError;
  }
});

test('a successful cache write preserves the completed answer', async () => {
  const calls = [];
  const system = createSystem(async (...args) => calls.push(args));
  const result = await system.query('question', { skipSemanticCache: true });
  assert.equal(result.answer, 'answer');
  assert.equal(result.error, undefined);
  assert.deepEqual(calls, [['question', 'answer', 'context']]);
});

test('request cancellation during a cache write propagates', async () => {
  const controller = new AbortController();
  const reason = new DOMException('cancelled', 'AbortError');
  const system = createSystem(async () => { controller.abort(reason); throw reason; });
  await assert.rejects(
    system.query('question', { skipSemanticCache: true, signal: controller.signal }),
    error => error === reason,
  );
});

test('a cache read timeout falls back to executing the workflow', async () => {
  const system = createSystem(async () => {});
  system.semanticCache.get = async () => { throw new DOMException('timeout', 'TimeoutError'); };
  const originalError = console.error;
  console.error = () => {};
  try {
    const result = await system.query('question', {});
    assert.equal(result.answer, 'answer');
    assert.equal(result.error, undefined);
  } finally {
    console.error = originalError;
  }
});

test('cache identity errors do not fall back to an unscoped workflow', async () => {
  const system = createSystem(async () => {});
  const identityError = new Error('missing cache identity');
  system.semanticCache.get = async () => { throw identityError; };
  await assert.rejects(system.query('question', {}), error => error === identityError);

  system.semanticCache.set = async () => { throw identityError; };
  const originalError = console.error;
  console.error = () => {};
  try {
    const result = await system.query('question', { skipSemanticCache: true });
    assert.equal(result.error, 'AGENTIC_QUERY_FAILED');
    assert.equal(result.answer, '');
  } finally {
    console.error = originalError;
  }
});

test('request cancellation during a cache read propagates', async () => {
  const controller = new AbortController();
  const reason = new DOMException('cancelled', 'AbortError');
  const system = createSystem(async () => {});
  system.semanticCache.get = async () => { controller.abort(reason); throw reason; };
  await assert.rejects(system.query('question', { signal: controller.signal }), error => error === reason);
});
