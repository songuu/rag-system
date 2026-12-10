import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyReleaseCandidate } from './verify-release-candidate.mjs';

test('T15: verifyReleaseCandidate enforces contiguous migrations, PUBLIC revokes on 0055+, and keeps G4 production authorization false', async () => {
  const incomplete = await verifyReleaseCandidate({ gateEvidence: {} });
  assert.equal(incomplete.localCandidateReady, false);
  assert.equal(incomplete.productionReleaseAuthorized, false);
  assert.ok(incomplete.migrationCount >= 56);
  assert.ok(incomplete.blockers.includes('gate_unverified:productionBuildPassed'));

  const localReady = await verifyReleaseCandidate({
    gateEvidence: {
      unitAndIntegrationTestsPassed: true,
      typecheckPassed: true,
      lintPassed: true,
      productionBuildPassed: true,
      migrationDryRunPassed: true,
      recoveryDrillPassed: true,
      rollbackRunbookPresent: true,
    },
  });
  assert.equal(localReady.localCandidateReady, true);
  assert.equal(localReady.blockers.length, 0);
  // Even when all local gates pass, G4 production cutover remains explicitly false until human approval.
  assert.equal(localReady.productionReleaseAuthorized, false);
});
