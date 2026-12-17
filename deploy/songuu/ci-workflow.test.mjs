import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(directory, '..', '..');
const ciWorkflow = readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8').replaceAll('\r\n', '\n');
const postgresProvisioner = readFileSync(path.join(root, 'deploy', 'songuu', 'provision-postgres-host.sh'), 'utf8').replaceAll('\r\n', '\n');

test('PR CI workflow enforces lint, typecheck, high-severity audit, and pinned PostgreSQL 17 gates', () => {
  const provisionedImage = postgresProvisioner.match(
    /readonly CONTAINER_IMAGE='(?<image>postgres:17-[^']+@sha256:[0-9a-f]{64})'/
  )?.groups?.image;
  assert.ok(provisionedImage, 'host provisioner must pin a PostgreSQL 17 digest');
  assert.match(ciWorkflow, /pull_request:\n\s+branches:\s*\["master"\]/);
  assert.ok(ciWorkflow.includes(`image: ${provisionedImage}`), 'CI must reuse the pinned PostgreSQL 17 image digest');
  assert.match(ciWorkflow, /pnpm audit --prod --audit-level=high/);
  assert.match(ciWorkflow, /pnpm lint/);
  assert.match(ciWorkflow, /pnpm exec tsc --noEmit --incremental false/);
  assert.match(ciWorkflow, /pnpm test\b/);
  assert.match(ciWorkflow, /pnpm test:postgres:integration/);
  assert.match(ciWorkflow, /pnpm graph:control-worker:build/);
  assert.match(ciWorkflow, /pnpm search:index-worker:build/);
  assert.match(ciWorkflow, /pnpm ingestion:worker:build/);
});
