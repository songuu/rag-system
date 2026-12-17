import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const appDir = path.dirname(fileURLToPath(import.meta.url));

test('App Router defines root error, global-error, and not-found boundaries following Next.js 16 contract', () => {
  const errorSource = readFileSync(path.join(appDir, 'error.tsx'), 'utf8');
  const globalErrorSource = readFileSync(path.join(appDir, 'global-error.tsx'), 'utf8');
  const notFoundSource = readFileSync(path.join(appDir, 'not-found.tsx'), 'utf8');

  assert.match(errorSource, /^['"]use client['"];/m);
  assert.match(errorSource, /\bretry:\s*\(\)\s*=>\s*void/);
  assert.doesNotMatch(errorSource, /error\.stack|error\.message/, 'must not display raw error messages or stacks in production UI');

  assert.match(globalErrorSource, /^['"]use client['"];/m);
  assert.match(globalErrorSource, /<html\b/);
  assert.match(globalErrorSource, /<body\b/);
  assert.match(globalErrorSource, /\bretry:\s*\(\)\s*=>\s*void/);
  assert.doesNotMatch(globalErrorSource, /error\.stack|error\.message/);

  assert.match(notFoundSource, /export default function NotFoundPage/);
  assert.match(notFoundSource, /href="\/"/);
});
