import { isDeepStrictEqual } from 'node:util';

/** Evidence must describe this checkout, not just an old minimum version. */
export function verifyMigrationInventory(expected, ledger, replay) {
  const identities = expected.map(({ version, name, checksum }) => ({ version, name, checksum }));
  if (!identities.length || !isDeepStrictEqual(ledger, identities)) throw new Error('Migration inventory does not match the checkout.');
  if (!isDeepStrictEqual(replay.applied, []) || !isDeepStrictEqual(replay.skipped, identities.map(row => row.version))) {
    throw new Error('Migration replay was not entirely skipped in checkout order.');
  }
  return { migrationCount: identities.length, latestMigration: identities.at(-1).version };
}
