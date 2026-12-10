import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyMigrationInventory } from './publication-sandbox-migration-contract.mjs';

const expected = [
  { version: '0001', name: 'first', checksum: 'a'.repeat(64) },
  { version: '0002', name: 'second', checksum: 'b'.repeat(64) },
];
const replay = { applied: [], skipped: ['0001', '0002'] };

test('current schema requires every migration identity and an entirely skipped replay', () => {
  assert.deepEqual(verifyMigrationInventory(expected, structuredClone(expected), replay), { migrationCount: 2, latestMigration: '0002' });
  for (const ledger of [[], expected.slice(0, 1), [...expected].reverse(), [...expected, expected[0]], [{ ...expected[0], checksum: 'c'.repeat(64) }, expected[1]], [{ ...expected[0], name: 'changed' }, expected[1]]]) {
    assert.throws(() => verifyMigrationInventory(expected, ledger, replay), /Migration inventory/);
  }
  assert.throws(() => verifyMigrationInventory(expected, expected, { applied: ['0002'], skipped: ['0001'] }), /Migration replay/);
  assert.throws(() => verifyMigrationInventory(expected, expected, { applied: [], skipped: ['0002', '0001'] }), /Migration replay/);
  assert.throws(() => verifyMigrationInventory([], [], { applied: [], skipped: [] }), /Migration inventory/);
});
