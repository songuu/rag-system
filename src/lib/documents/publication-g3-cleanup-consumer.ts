import { createHash } from 'node:crypto';
import { canonicalJson } from '../rag/eval/canonical-json';
import type {
  PublicationCleanupReferenceProof,
  PublicationReferenceCandidate,
  PublicationResourceProvider,
} from './publication-resource-references';

export const G3_CLEANUP_CONSUMER_SCHEMA = 'publication-g3-cleanup-receipt/v1' as const;

export interface G3BoundResourceTarget {
  readonly provider: PublicationResourceProvider;
  readonly backendId: string;
  readonly resourceName: string;
  readonly resourceId: string;
}

export interface G3PhysicalDeletionPermit {
  readonly changeOrderId: string;
  readonly environment: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly documentId: string;
  readonly generation: string;
  readonly manifestDigest: string;
  readonly withdrawalRevision: string;
  readonly resourceIdentities: readonly G3BoundResourceTarget[];
  readonly backupSnapshotRef: string;
  readonly retentionVerifiedUntil: string;
  readonly approvedBy: string;
  readonly rollbackOwner: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly permitDigest: string;
}

export type G3CleanupErrorCode =
  | 'G3_READ_ONLY_DEFAULT'
  | 'G3_PERMIT_REQUIRED'
  | 'G3_PERMIT_INVALID'
  | 'G3_PERMIT_EXPIRED'
  | 'G3_PROOF_CONTRACT_VIOLATION'
  | 'G3_PRECONDITION_FAILED'
  | 'G3_CONCURRENCY_LOCK_FAILED';

export class G3PhysicalCleanupError extends Error {
  readonly code: G3CleanupErrorCode;
  readonly blockers: readonly string[];
  constructor(code: G3CleanupErrorCode, message: string, blockers: readonly string[] = []) {
    super(message);
    this.name = 'G3PhysicalCleanupError';
    this.code = code;
    this.blockers = Object.freeze([...blockers]);
  }
}

export interface G3ProviderDeleteOutcome {
  readonly provider: PublicationResourceProvider;
  readonly backendId: string;
  readonly resourceName: string;
  readonly resourceId: string;
  readonly attempts: 1;
  readonly status: 'deleted_verified_absent' | 'unknown';
  readonly identityRetainedForReconcile: boolean;
  readonly responseDigest: string | null;
}

export interface G3SecondaryAssetCheck {
  readonly retentionSatisfied: boolean;
  readonly backupPinCount: number;
  readonly activeReferenceCount: number;
  readonly graphVersionedDeletionProven: boolean;
}

export interface G3CleanupExecutionReceipt {
  readonly schemaVersion: typeof G3_CLEANUP_CONSUMER_SCHEMA;
  readonly mode: 'dry-run' | 'authorized-execute';
  readonly overallOutcome: 'dry-run-eligible' | 'dry-run-blocked' | 'deleted-verified' | 'unknown-reconcile-required';
  readonly changeOrderId: string | null;
  readonly operator: string;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly documentId: string;
  readonly generation: string;
  readonly manifestDigest: string;
  readonly withdrawalRevision: string;
  readonly blockers: readonly string[];
  readonly providerOutcomes: readonly G3ProviderDeleteOutcome[];
  readonly reconcileQueue: readonly G3BoundResourceTarget[];
  readonly secondaryAssetGuardPassed: boolean;
  readonly originalsRetained: boolean;
  readonly headAdvanced: false;
  readonly executedAt: string;
}

export interface G3CleanupConsumerPorts {
  readonly inspectProof: () => Promise<PublicationCleanupReferenceProof>;
  readonly verifyWriterDrainProven: () => Promise<boolean>;
  readonly deleteProviderResourceOnce: (target: G3BoundResourceTarget) => Promise<{ readonly status: 'ok' | 'unknown'; readonly responseDigest: string | null }>;
  readonly verifyProviderResourceAbsent: (target: G3BoundResourceTarget) => Promise<boolean>;
  readonly checkSecondaryAssets: () => Promise<G3SecondaryAssetCheck>;
  readonly deleteSecondaryAssets?: () => Promise<boolean>;
  readonly recordAuditReceipt?: (receipt: G3CleanupExecutionReceipt) => Promise<void>;
  readonly now?: () => Date;
}

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;

export function computeG3PermitDigest(permit: Omit<G3PhysicalDeletionPermit, 'permitDigest'>): string {
  const normalized = {
    ...permit,
    resourceIdentities: [...permit.resourceIdentities].sort((a, b) =>
      `${a.provider}:${a.backendId}:${a.resourceId}`.localeCompare(`${b.provider}:${b.backendId}:${b.resourceId}`),
    ),
  };
  return 'sha256:' + createHash('sha256').update(canonicalJson(normalized), 'utf8').digest('hex');
}

function resourceKey(target: Pick<G3BoundResourceTarget, 'provider' | 'backendId' | 'resourceName' | 'resourceId'>): string {
  return `${target.provider}|${target.backendId}|${target.resourceName}|${target.resourceId}`;
}

function validateProofPreconditions(
  proof: PublicationCleanupReferenceProof,
  expected: { tenantId: string; corpusId: string; documentId: string; withdrawalRevision: string },
  writerDrainProven: boolean,
): string[] {
  // Hard contract: proof itself NEVER authorizes physical deletion.
  if (proof.physicalDeletionAuthorized !== false || proof.originalsRetained !== true) {
    throw new G3PhysicalCleanupError('G3_PROOF_CONTRACT_VIOLATION', 'Reference proof violated immutable read-only contract.');
  }
  const blockers = new Set<string>(proof.blockers);
  if (proof.tenantId !== expected.tenantId || proof.corpusId !== expected.corpusId || proof.documentId !== expected.documentId) {
    blockers.add('scope_mismatch');
  }
  if (proof.withdrawalRevision !== expected.withdrawalRevision) {
    blockers.add('withdrawal_revision_changed');
  }
  if (!proof.eligible) blockers.add('proof_not_eligible');
  if (proof.activeRoots > 0) blockers.add('active_root_reference');
  if (proof.retainedRoots > 0) blockers.add('retained_root_reference');
  if (proof.pins > 0) blockers.add('active_pins_present');
  if (proof.unknownWriters > 0) blockers.add('unknown_writers_present');
  if (proof.candidates.length === 0 || proof.candidates.length !== proof.expectedResourceCount) {
    blockers.add('resource_set_incomplete');
  }
  for (const candidate of proof.candidates) {
    if (candidate.state !== 'gc_fenced') blockers.add('candidate_not_gc_fenced');
    if (candidate.rootCount > 0 || candidate.pinCount > 0 || candidate.unknownWriterCount > 0) {
      blockers.add('candidate_references_present');
    }
  }
  if (!writerDrainProven) blockers.add('writer_drain_unproven');
  return Array.from(blockers).sort();
}

function validatePermit(
  permit: G3PhysicalDeletionPermit,
  context: {
    tenantId: string;
    corpusId: string;
    documentId: string;
    generation: string;
    manifestDigest: string;
    withdrawalRevision: string;
  },
  candidates: readonly PublicationReferenceCandidate[],
  now: Date,
): void {
  if (
    !permit.changeOrderId?.trim()
    || !permit.environment?.trim()
    || !permit.backupSnapshotRef?.trim()
    || !permit.approvedBy?.trim()
    || !permit.rollbackOwner?.trim()
    || !SHA256_RE.test(permit.manifestDigest)
    || !SHA256_RE.test(permit.permitDigest)
  ) {
    throw new G3PhysicalCleanupError('G3_PERMIT_INVALID', 'G3 permit is missing required change-order metadata.');
  }
  const { permitDigest, ...unsigned } = permit;
  if (computeG3PermitDigest(unsigned) !== permitDigest) {
    throw new G3PhysicalCleanupError('G3_PERMIT_INVALID', 'G3 permit digest verification failed.');
  }
  const expiresAt = new Date(permit.expiresAt);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
    throw new G3PhysicalCleanupError('G3_PERMIT_EXPIRED', 'G3 physical deletion permit has expired.');
  }
  if (
    permit.tenantId !== context.tenantId
    || permit.corpusId !== context.corpusId
    || permit.documentId !== context.documentId
    || permit.generation !== context.generation
    || permit.manifestDigest !== context.manifestDigest
    || permit.withdrawalRevision !== context.withdrawalRevision
  ) {
    throw new G3PhysicalCleanupError('G3_PERMIT_INVALID', 'G3 permit does not match target document, generation, or manifest.');
  }
  const permitKeys = new Set(permit.resourceIdentities.map(resourceKey));
  const candidateKeys = new Set(candidates.map(resourceKey));
  if (permitKeys.size !== candidateKeys.size || [...candidateKeys].some(k => !permitKeys.has(k))) {
    throw new G3PhysicalCleanupError('G3_PERMIT_INVALID', 'G3 permit resource identities do not match proof candidates exactly.');
  }
}

/**
 * Implements the G3 physical cleanup consumer protocol defined in docs/deployment/publication-resource-cleanup-g3.md.
 * Default execution is strictly read-only (`executePhysicalDelete` defaults to `false`).
 * Provider RPCs are NEVER retried; unknown outcomes permanently retain resource identity for reconcile.
 */
export async function runG3PhysicalCleanupConsumer(input: {
  readonly executePhysicalDelete?: boolean;
  readonly deleteSecondaryAssetsIfCleared?: boolean;
  readonly operator: string;
  readonly target: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly documentId: string;
    readonly generation: string;
    readonly manifestDigest: string;
    readonly withdrawalRevision: string;
  };
  readonly permit?: G3PhysicalDeletionPermit | null;
  readonly ports: G3CleanupConsumerPorts;
}): Promise<G3CleanupExecutionReceipt> {
  const now = (input.ports.now ?? (() => new Date()))();
  const executePhysicalDelete = input.executePhysicalDelete === true;
  if (!input.operator?.trim()) {
    throw new G3PhysicalCleanupError('G3_PERMIT_INVALID', 'Operator identity is required.');
  }

  // Step 1: Read current proof & writer drain evidence.
  const initialProof = await input.ports.inspectProof();
  const writerDrainProven = await input.ports.verifyWriterDrainProven();
  const blockers = validateProofPreconditions(initialProof, input.target, writerDrainProven);

  if (!executePhysicalDelete) {
    const receipt: G3CleanupExecutionReceipt = Object.freeze({
      schemaVersion: G3_CLEANUP_CONSUMER_SCHEMA,
      mode: 'dry-run',
      overallOutcome: blockers.length === 0 ? 'dry-run-eligible' : 'dry-run-blocked',
      changeOrderId: input.permit?.changeOrderId ?? null,
      operator: input.operator,
      ...input.target,
      blockers: Object.freeze(blockers),
      providerOutcomes: Object.freeze([]),
      reconcileQueue: Object.freeze([]),
      secondaryAssetGuardPassed: false,
      originalsRetained: true,
      headAdvanced: false,
      executedAt: now.toISOString(),
    });
    await input.ports.recordAuditReceipt?.(receipt);
    return receipt;
  }

  if (!input.permit) {
    throw new G3PhysicalCleanupError('G3_PERMIT_REQUIRED', 'Explicit G3 physical deletion permit is required for execution.');
  }
  validatePermit(input.permit, input.target, initialProof.candidates, now);
  if (blockers.length > 0) {
    throw new G3PhysicalCleanupError('G3_PRECONDITION_FAILED', 'G3 cleanup preconditions are not met.', blockers);
  }

  // Step 2 & 3: Exact-identity single-shot provider delete (NO RETRY) + non-existence readback.
  const orderedTargets: G3BoundResourceTarget[] = [...initialProof.candidates]
    .map(c => ({ provider: c.provider, backendId: c.backendId, resourceName: c.resourceName, resourceId: c.resourceId }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.resourceId.localeCompare(b.resourceId));

  const providerOutcomes: G3ProviderDeleteOutcome[] = [];
  const reconcileQueue: G3BoundResourceTarget[] = [];

  for (const target of orderedTargets) {
    let deleteResult: { readonly status: 'ok' | 'unknown'; readonly responseDigest: string | null };
    try {
      deleteResult = await input.ports.deleteProviderResourceOnce(target);
    } catch {
      deleteResult = { status: 'unknown', responseDigest: null };
    }

    if (deleteResult.status !== 'ok') {
      reconcileQueue.push(Object.freeze(target));
      providerOutcomes.push(Object.freeze({
        ...target,
        attempts: 1,
        status: 'unknown',
        identityRetainedForReconcile: true,
        responseDigest: deleteResult.responseDigest,
      }));
      continue;
    }

    let absent = false;
    try {
      absent = await input.ports.verifyProviderResourceAbsent(target);
    } catch {
      absent = false;
    }

    if (!absent) {
      reconcileQueue.push(Object.freeze(target));
      providerOutcomes.push(Object.freeze({
        ...target,
        attempts: 1,
        status: 'unknown',
        identityRetainedForReconcile: true,
        responseDigest: deleteResult.responseDigest,
      }));
    } else {
      providerOutcomes.push(Object.freeze({
        ...target,
        attempts: 1,
        status: 'deleted_verified_absent',
        identityRetainedForReconcile: false,
        responseDigest: deleteResult.responseDigest,
      }));
    }
  }

  // Step 4: Re-read PostgreSQL proof to confirm no concurrent regression occurred during delete.
  let postProofConsistent = false;
  try {
    const postProof = await input.ports.inspectProof();
    const postBlockers = validateProofPreconditions(postProof, input.target, writerDrainProven);
    postProofConsistent = postBlockers.length === 0;
  } catch {
    postProofConsistent = false;
  }

  const allProvidersVerifiedAbsent = reconcileQueue.length === 0
    && providerOutcomes.length === orderedTargets.length
    && providerOutcomes.every(o => o.status === 'deleted_verified_absent');

  // Step 5: Secondary asset guard (originals / PDF / Neo4j graph).
  let secondaryAssetGuardPassed = false;
  let originalsRetained = true;
  if (allProvidersVerifiedAbsent && postProofConsistent) {
    try {
      const secondary = await input.ports.checkSecondaryAssets();
      secondaryAssetGuardPassed = secondary.retentionSatisfied
        && secondary.backupPinCount === 0
        && secondary.activeReferenceCount === 0
        && secondary.graphVersionedDeletionProven;
      if (secondaryAssetGuardPassed && input.deleteSecondaryAssetsIfCleared === true && input.ports.deleteSecondaryAssets) {
        const deleted = await input.ports.deleteSecondaryAssets();
        originalsRetained = !deleted;
      }
    } catch {
      secondaryAssetGuardPassed = false;
      originalsRetained = true;
    }
  }

  const overallOutcome: G3CleanupExecutionReceipt['overallOutcome'] = allProvidersVerifiedAbsent && postProofConsistent
    ? 'deleted-verified'
    : 'unknown-reconcile-required';

  const receipt: G3CleanupExecutionReceipt = Object.freeze({
    schemaVersion: G3_CLEANUP_CONSUMER_SCHEMA,
    mode: 'authorized-execute',
    overallOutcome,
    changeOrderId: input.permit.changeOrderId,
    operator: input.operator,
    ...input.target,
    blockers: Object.freeze(postProofConsistent ? [] : ['post_delete_proof_inconsistent']),
    providerOutcomes: Object.freeze(providerOutcomes),
    reconcileQueue: Object.freeze(reconcileQueue),
    secondaryAssetGuardPassed,
    originalsRetained,
    headAdvanced: false,
    executedAt: now.toISOString(),
  });

  await input.ports.recordAuditReceipt?.(receipt);
  return receipt;
}
