export type ServiceComponentRole = 'web' | 'ingestion-worker' | 'search-index-worker' | 'graph-control-worker';

export interface ComponentHealthSnapshot {
  readonly component: ServiceComponentRole;
  readonly healthy: boolean;
  readonly ready: boolean;
  readonly dependencies: Readonly<Record<string, boolean>>;
  readonly queueBacklog: number;
  readonly oldestQueuedAgeSeconds: number;
  readonly errorRate5m: number;
  readonly checkedAt: string;
}

export interface OperationalAlertInput {
  readonly components: readonly ComponentHealthSnapshot[];
  readonly workspaceMonthlyCostUsedRatio: number;
  readonly unknownUsageCount1h: number;
}

export interface OperationalAlert {
  readonly code:
    | 'COMPONENT_UNHEALTHY'
    | 'DEPENDENCY_DOWN'
    | 'QUEUE_BACKLOG_HIGH'
    | 'QUEUE_LAG_HIGH'
    | 'ERROR_RATE_HIGH'
    | 'COST_BUDGET_WARNING'
    | 'COST_BUDGET_CRITICAL'
    | 'UNKNOWN_USAGE_SPIKE';
  readonly severity: 'warning' | 'critical';
  readonly component: ServiceComponentRole | 'workspace-billing';
  readonly message: string;
}

export interface OperationalAlertThresholds {
  readonly maxQueueBacklog: number;
  readonly maxOldestQueuedAgeSeconds: number;
  readonly maxErrorRate5m: number;
  readonly costWarningRatio: number;
  readonly costCriticalRatio: number;
  readonly maxUnknownUsageCount1h: number;
}

export const DEFAULT_ALERT_THRESHOLDS: OperationalAlertThresholds = Object.freeze({
  maxQueueBacklog: 200,
  maxOldestQueuedAgeSeconds: 600,
  maxErrorRate5m: 0.01,
  costWarningRatio: 0.8,
  costCriticalRatio: 0.95,
  maxUnknownUsageCount1h: 5,
});

/**
 * Evaluates separated Web/Worker health, queue backlog, error rate, dependencies, and cost alerts (T14).
 */
export function evaluateOperationalAlerts(
  input: OperationalAlertInput,
  thresholds: OperationalAlertThresholds = DEFAULT_ALERT_THRESHOLDS,
): readonly OperationalAlert[] {
  const alerts: OperationalAlert[] = [];

  for (const comp of input.components) {
    if (!comp.healthy || !comp.ready) {
      alerts.push(Object.freeze({
        code: 'COMPONENT_UNHEALTHY',
        severity: 'critical',
        component: comp.component,
        message: `${comp.component} is not healthy/ready.`,
      }));
    }
    for (const [dep, ok] of Object.entries(comp.dependencies)) {
      if (!ok) {
        alerts.push(Object.freeze({
          code: 'DEPENDENCY_DOWN',
          severity: 'critical',
          component: comp.component,
          message: `Dependency ${dep} is unavailable for ${comp.component}.`,
        }));
      }
    }
    if (comp.queueBacklog > thresholds.maxQueueBacklog) {
      alerts.push(Object.freeze({
        code: 'QUEUE_BACKLOG_HIGH',
        severity: 'warning',
        component: comp.component,
        message: `Queue backlog ${comp.queueBacklog} exceeds threshold ${thresholds.maxQueueBacklog}.`,
      }));
    }
    if (comp.oldestQueuedAgeSeconds > thresholds.maxOldestQueuedAgeSeconds) {
      alerts.push(Object.freeze({
        code: 'QUEUE_LAG_HIGH',
        severity: 'critical',
        component: comp.component,
        message: `Oldest queued job age ${comp.oldestQueuedAgeSeconds}s exceeds ${thresholds.maxOldestQueuedAgeSeconds}s.`,
      }));
    }
    if (comp.errorRate5m > thresholds.maxErrorRate5m) {
      alerts.push(Object.freeze({
        code: 'ERROR_RATE_HIGH',
        severity: 'critical',
        component: comp.component,
        message: `5m error rate ${(comp.errorRate5m * 100).toFixed(2)}% exceeds ${(thresholds.maxErrorRate5m * 100).toFixed(2)}%.`,
      }));
    }
  }

  if (input.workspaceMonthlyCostUsedRatio >= thresholds.costCriticalRatio) {
    alerts.push(Object.freeze({
      code: 'COST_BUDGET_CRITICAL',
      severity: 'critical',
      component: 'workspace-billing',
      message: `Workspace monthly cost usage reached ${(input.workspaceMonthlyCostUsedRatio * 100).toFixed(1)}%.`,
    }));
  } else if (input.workspaceMonthlyCostUsedRatio >= thresholds.costWarningRatio) {
    alerts.push(Object.freeze({
      code: 'COST_BUDGET_WARNING',
      severity: 'warning',
      component: 'workspace-billing',
      message: `Workspace monthly cost usage reached ${(input.workspaceMonthlyCostUsedRatio * 100).toFixed(1)}%.`,
    }));
  }

  if (input.unknownUsageCount1h > thresholds.maxUnknownUsageCount1h) {
    alerts.push(Object.freeze({
      code: 'UNKNOWN_USAGE_SPIKE',
      severity: 'warning',
      component: 'workspace-billing',
      message: `Unknown provider usage events in 1h (${input.unknownUsageCount1h}) exceed ${thresholds.maxUnknownUsageCount1h}.`,
    }));
  }

  return Object.freeze(alerts);
}

export interface RecoveryDrillMetrics {
  readonly rpoHours: number;
  readonly rtoHours: number;
  readonly isolatedEnvironment: boolean;
  readonly originalsRestored: boolean;
  readonly aclVerified: boolean;
  readonly publicationHeadsVerified: boolean;
  readonly revocationEnforcedAfterRestore: boolean;
  readonly citationsVerified: boolean;
  readonly keyReferencesVerified: boolean;
}

export function evaluateRecoveryDrillSlo(metrics: RecoveryDrillMetrics): {
  readonly passed: boolean;
  readonly blockers: readonly string[];
} {
  const blockers: string[] = [];
  if (!metrics.isolatedEnvironment) blockers.push('must_run_in_isolated_environment');
  if (metrics.rpoHours > 24) blockers.push('rpo_exceeds_24h');
  if (metrics.rtoHours > 4) blockers.push('rto_exceeds_4h');
  if (!metrics.originalsRestored) blockers.push('originals_not_verified');
  if (!metrics.aclVerified) blockers.push('acl_not_verified');
  if (!metrics.publicationHeadsVerified) blockers.push('publication_heads_not_verified');
  if (!metrics.revocationEnforcedAfterRestore) blockers.push('revocation_not_enforced_after_restore');
  if (!metrics.citationsVerified) blockers.push('citations_not_verified');
  if (!metrics.keyReferencesVerified) blockers.push('key_references_not_verified');
  return Object.freeze({ passed: blockers.length === 0, blockers: Object.freeze(blockers) });
}
