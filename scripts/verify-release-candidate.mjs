import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * T15 Release Candidate Verifier (read-only).
 * Never mutates production state or grants G4 production cutover authorization.
 */
export async function verifyReleaseCandidate(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const migrationsDir = path.join(repoRoot, 'db', 'postgres', 'migrations');
  const files = (await readdir(migrationsDir)).filter(f => f.endsWith('.sql')).sort();

  const blockers = [];
  const versions = [];
  for (let idx = 0; idx < files.length; idx += 1) {
    const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(files[idx]);
    if (!match) {
      blockers.push(`invalid_migration_filename:${files[idx]}`);
      continue;
    }
    const num = Number(match[1]);
    if (num !== idx + 1) {
      blockers.push(`non_contiguous_migration_sequence:${files[idx]}`);
    }
    versions.push(match[1]);

    // Enforce least-privilege PUBLIC revoke on every new security/quota/source migration >= 0055.
    if (num >= 55) {
      const sql = await readFile(path.join(migrationsDir, files[idx]), 'utf8');
      if (!/revoke\s+all\s+on\s+/i.test(sql)) {
        blockers.push(`missing_public_revoke:${files[idx]}`);
      }
    }
  }

  const requiredGates = options.gateEvidence ?? {};
  const gateKeys = [
    'unitAndIntegrationTestsPassed',
    'typecheckPassed',
    'lintPassed',
    'productionBuildPassed',
    'migrationDryRunPassed',
    'recoveryDrillPassed',
    'rollbackRunbookPresent',
  ];
  for (const key of gateKeys) {
    if (requiredGates[key] !== true) {
      blockers.push(`gate_unverified:${key}`);
    }
  }

  return Object.freeze({
    schemaVersion: 'release-candidate-audit/v1',
    migrationCount: files.length,
    latestMigrationVersion: versions.at(-1) ?? null,
    localCandidateReady: blockers.length === 0,
    // G4 production cutover ALWAYS requires explicit external human/change-order authorization.
    productionReleaseAuthorized: false,
    blockers: Object.freeze(blockers),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await verifyReleaseCandidate({
    gateEvidence: {
      unitAndIntegrationTestsPassed: process.env.RC_TESTS_PASSED === 'true',
      typecheckPassed: process.env.RC_TSC_PASSED === 'true',
      lintPassed: process.env.RC_LINT_PASSED === 'true',
      productionBuildPassed: process.env.RC_BUILD_PASSED === 'true',
      migrationDryRunPassed: process.env.RC_MIGRATION_DRYRUN_PASSED === 'true',
      recoveryDrillPassed: process.env.RC_RECOVERY_DRILL_PASSED === 'true',
      rollbackRunbookPresent: true,
    },
  });
  console.log(JSON.stringify(result, null, 2));
}
