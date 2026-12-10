import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { evaluateOperationalAlerts, evaluateRecoveryDrillSlo } = await import('./service-health-and-alerts.ts');

test('T14: evaluates separated Web/Worker health, queue backlog/lag, dependency outage, and cost/unknown-usage alerts', () => {
  const now = '2026-12-08T12:00:00.000Z';
  const healthyComponents = [
    { component: 'web', healthy: true, ready: true, dependencies: { postgres: true, elasticsearch: true, milvus: true }, queueBacklog: 0, oldestQueuedAgeSeconds: 0, errorRate5m: 0.001, checkedAt: now },
    { component: 'ingestion-worker', healthy: true, ready: true, dependencies: { postgres: true }, queueBacklog: 12, oldestQueuedAgeSeconds: 30, errorRate5m: 0, checkedAt: now },
    { component: 'search-index-worker', healthy: true, ready: true, dependencies: { postgres: true, elasticsearch: true }, queueBacklog: 5, oldestQueuedAgeSeconds: 15, errorRate5m: 0, checkedAt: now },
    { component: 'graph-control-worker', healthy: true, ready: true, dependencies: { postgres: true, neo4j: true }, queueBacklog: 2, oldestQueuedAgeSeconds: 10, errorRate5m: 0, checkedAt: now },
  ];
  assert.equal(evaluateOperationalAlerts({ components: healthyComponents, workspaceMonthlyCostUsedRatio: 0.4, unknownUsageCount1h: 0 }).length, 0);

  const degraded = [
    { ...healthyComponents[0], errorRate5m: 0.05 },
    { ...healthyComponents[1], queueBacklog: 350, oldestQueuedAgeSeconds: 900, dependencies: { postgres: false } },
  ];
  const alerts = evaluateOperationalAlerts({ components: degraded, workspaceMonthlyCostUsedRatio: 0.96, unknownUsageCount1h: 8 });
  const codes = new Set(alerts.map(a => a.code));
  assert.ok(codes.has('ERROR_RATE_HIGH'));
  assert.ok(codes.has('QUEUE_BACKLOG_HIGH'));
  assert.ok(codes.has('QUEUE_LAG_HIGH'));
  assert.ok(codes.has('DEPENDENCY_DOWN'));
  assert.ok(codes.has('COST_BUDGET_CRITICAL'));
  assert.ok(codes.has('UNKNOWN_USAGE_SPIKE'));
});

test('T14 / AC-12: recovery drill SLO fails if RPO>24h, RTO>4h, or post-restore revocation/ACL/citation check missing', () => {
  const ok = evaluateRecoveryDrillSlo({
    rpoHours: 1, rtoHours: 0.5, isolatedEnvironment: true, originalsRestored: true,
    aclVerified: true, publicationHeadsVerified: true, revocationEnforcedAfterRestore: true,
    citationsVerified: true, keyReferencesVerified: true,
  });
  assert.equal(ok.passed, true);

  const bad = evaluateRecoveryDrillSlo({
    rpoHours: 36, rtoHours: 5, isolatedEnvironment: true, originalsRestored: true,
    aclVerified: true, publicationHeadsVerified: true, revocationEnforcedAfterRestore: false,
    citationsVerified: true, keyReferencesVerified: true,
  });
  assert.equal(bad.passed, false);
  assert.ok(bad.blockers.includes('rpo_exceeds_24h'));
  assert.ok(bad.blockers.includes('rto_exceeds_4h'));
  assert.ok(bad.blockers.includes('revocation_not_enforced_after_restore'));
});
