import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); }
    catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { createAgenticErrorDiagnostic } = await import('./agentic-error-diagnostic.ts');

test('diagnostic retains known source locations without exception contents', () => {
  const error = new TypeError('private query and api_key=secret');
  error.stack = 'TypeError: private query and api_key=secret\n    at run (E:\\project\\src\\lib\\agentic-rag.ts:123:45)\n    at call (E:\\project\\src\\lib\\semantic-cache.ts:22:3)\n    at private (E:\\project\\src\\lib\\private-query.ts:1:2)';
  assert.deepEqual(createAgenticErrorDiagnostic(error, 'workflow'), {
    phase: 'workflow', name: 'TypeError', frames: ['agentic-rag.ts:123:45', 'semantic-cache.ts:22:3'],
  });
  assert.doesNotMatch(JSON.stringify(createAgenticErrorDiagnostic(error, 'workflow')), /private|secret|api_key/);
});

test('diagnostic bounds stack and handles non-errors', () => {
  assert.deepEqual(createAgenticErrorDiagnostic('private query', 'semantic-cache-write'), {
    phase: 'semantic-cache-write', name: 'Error', frames: [],
  });
});
