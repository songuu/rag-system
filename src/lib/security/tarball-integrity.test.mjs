import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const ALLOWLISTED_TARBALL_DEPENDENCIES = new Map([
  ['xlsx', 'https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz'],
]);

test('external URL tarball dependencies remain strictly allowlisted and SHA-512 integrity-pinned in pnpm-lock.yaml', () => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lockfile = readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');

  const allDeps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
  };

  for (const [name, spec] of Object.entries(allDeps)) {
    if (typeof spec === 'string' && /^https?:\/\//i.test(spec)) {
      assert.equal(
        ALLOWLISTED_TARBALL_DEPENDENCIES.get(name),
        spec,
        `Unexpected external URL dependency ${name}@${spec}; external tarballs bypass npm audit and require explicit allowlisting`
      );
      const escapedUrl = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.match(
        lockfile,
        new RegExp(`tarball:\\s*${escapedUrl}[\\s\\S]{0,300}integrity:\\s*sha512-[A-Za-z0-9+/=]+`),
        `External tarball ${name} must have a pinned sha512 integrity hash in pnpm-lock.yaml`
      );
    }
  }
});
