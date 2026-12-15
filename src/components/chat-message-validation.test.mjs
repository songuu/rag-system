import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve('src');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      return nextResolve(pathToFileURL(path.join(root, `${specifier.slice(2)}.ts`)).href, context);
    }
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { projectMessageValidation } = await import('../lib/indexeddb.ts');

test('projectMessageValidation preserves only allowlisted scalar fields and strips extra secrets', () => {
  const projected = projectMessageValidation({
    version: 'answer-validation/v1',
    strictEvidence: true,
    passed: true,
    status: 'partial',
    reason: 'partial_verified_claims',
    repairAttempts: 1,
    persistToHistory: true,
    rawPrompt: 'SECRET_PROMPT',
    evidenceBody: 'PRIVATE_TEXT',
  });
  assert.deepEqual(projected, {
    version: 'answer-validation/v1',
    strictEvidence: true,
    passed: true,
    status: 'partial',
    reason: 'partial_verified_claims',
    repairAttempts: 1,
    persistToHistory: true,
  });
  assert.equal('rawPrompt' in projected, false);
  assert.equal('evidenceBody' in projected, false);
});

test('projectMessageValidation rejects malformed versions, statuses, reasons, or repair attempts', () => {
  assert.equal(projectMessageValidation(null), undefined);
  assert.equal(projectMessageValidation({ version: 'wrong' }), undefined);
  assert.equal(
    projectMessageValidation({
      version: 'answer-validation/v1',
      strictEvidence: true,
      passed: false,
      status: 'unknown_status',
      reason: 'ok',
      repairAttempts: 0,
      persistToHistory: false,
    }),
    undefined,
  );
  assert.equal(
    projectMessageValidation({
      version: 'answer-validation/v1',
      strictEvidence: true,
      passed: false,
      status: 'abstained',
      reason: 'injected_reason',
      repairAttempts: 0,
      persistToHistory: false,
    }),
    undefined,
  );
  assert.equal(
    projectMessageValidation({
      version: 'answer-validation/v1',
      strictEvidence: true,
      passed: false,
      status: 'abstained',
      reason: 'repair_failed',
      repairAttempts: 2,
      persistToHistory: false,
    }),
    undefined,
  );
});

test('ChatMessage.tsx renders accessible role="status" disclosures for repaired, partial, abstained, and retracted states', async () => {
  const source = await readFile(path.resolve('src/components/ChatMessage.tsx'), 'utf8');
  assert.match(source, /message\.validation\?\.status === 'repaired'/);
  assert.match(source, /message\.validation\?\.status === 'partial'/);
  assert.match(source, /message\.validation\?\.status === 'abstained'/);
  assert.match(source, /message\.validation\?\.status === 'retracted'/);
  assert.match(source, /严格证据模式下仅保留有来源支撑的陈述/);
  assert.match(source, /已撤回且未写入会话历史/);
});

test('ChatMessage.tsx never passes retrieved content into dangerouslySetInnerHTML', async () => {
  const source = await readFile(path.resolve('src/components/ChatMessage.tsx'), 'utf8');
  assert.doesNotMatch(source, /dangerouslySetInnerHTML/);
});
