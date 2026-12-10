import { createHash } from 'node:crypto';
import { canonicalJson } from '../rag/eval/canonical-json';

export const CONNECTOR_SYNC_CHECKPOINT_SCHEMA = 'connector-sync-checkpoint/v1' as const;
export type ConnectorSyncProvider = 's3' | 'webdav' | 'confluence';
export type ConnectorAclMappingStatus = 'unverified' | 'verified' | 'revoked';

export interface ConnectorSourceAclMapping {
  readonly tenantId: string;
  readonly corpusId: string;
  readonly provider: ConnectorSyncProvider;
  readonly namespaceKey: string;
  readonly mappingRevision: number;
  readonly status: ConnectorAclMappingStatus;
  readonly allowedRoleMap: Readonly<Record<string, readonly string[]>>;
  readonly mappingDigest: string;
  readonly verifiedByActorId: string | null;
  readonly verifiedAt: string | null;
}

export interface ConnectorSyncCheckpoint {
  readonly schemaVersion: typeof CONNECTOR_SYNC_CHECKPOINT_SCHEMA;
  readonly tenantId: string;
  readonly corpusId: string;
  readonly provider: ConnectorSyncProvider;
  readonly namespaceKey: string;
  readonly checkpointRevision: number;
  readonly cursorToken: string | null;
  readonly observationDigest: string;
  readonly aclMappingRevision: number;
  readonly aclMappingDigest: string;
  readonly lastRequestId: string;
  readonly syncedDocumentCount: number;
  readonly noLongerVisibleCount: number;
  readonly checkpointDigest: string;
  readonly updatedAt: string;
}

export interface ConnectorSyncItem {
  readonly sourceKey: string;
  readonly logicalDocumentId: string;
  readonly sourcePrincipalGroups: readonly string[];
  readonly changeKind: 'added' | 'modified' | 'unchanged' | 'no_longer_visible';
}

export interface ConnectorSyncDispatchOutcome {
  readonly sourceKey: string;
  readonly status: 'accepted' | 'unchanged' | 'no_longer_visible' | 'acl_denied' | 'failed' | 'unknown';
  readonly requestId?: string;
}

export interface ConnectorSyncStorePort {
  getAclMapping(scope: {
    tenantId: string;
    corpusId: string;
    provider: ConnectorSyncProvider;
    namespaceKey: string;
  }): Promise<ConnectorSourceAclMapping | null>;
  getCheckpoint(scope: {
    tenantId: string;
    corpusId: string;
    provider: ConnectorSyncProvider;
    namespaceKey: string;
  }): Promise<ConnectorSyncCheckpoint | null>;
  advanceCheckpointCas(input: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly provider: ConnectorSyncProvider;
    readonly namespaceKey: string;
    readonly expectedRevision: number;
    readonly requestId: string;
    readonly cursorToken: string | null;
    readonly observationDigest: string;
    readonly aclMappingRevision: number;
    readonly aclMappingDigest: string;
    readonly syncedDocumentCount: number;
    readonly noLongerVisibleCount: number;
  }): Promise<ConnectorSyncCheckpoint>;
}

export type ConnectorSyncErrorCode =
  | 'CONNECTOR_SYNC_INVALID_INPUT'
  | 'CONNECTOR_SYNC_UNAUTHORIZED'
  | 'CONNECTOR_SYNC_ACL_UNVERIFIED'
  | 'CONNECTOR_SYNC_ACL_CHANGED'
  | 'CONNECTOR_SYNC_CHECKPOINT_CONFLICT'
  | 'CONNECTOR_SYNC_CANCELLED'
  | 'CONNECTOR_SYNC_STORE_UNAVAILABLE';

export class ConnectorSyncError extends Error {
  readonly code: ConnectorSyncErrorCode;
  readonly status: number;
  constructor(code: ConnectorSyncErrorCode, status: number, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ConnectorSyncError';
    this.code = code;
    this.status = status;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROVIDERS = new Set<ConnectorSyncProvider>(['s3', 'webdav', 'confluence']);

export function computeAclMappingDigest(allowedRoleMap: Readonly<Record<string, readonly string[]>>): string {
  return 'sha256:' + createHash('sha256').update(canonicalJson(allowedRoleMap), 'utf8').digest('hex');
}

export function buildCheckpointPayload(input: {
  readonly tenantId: string;
  readonly corpusId: string;
  readonly provider: ConnectorSyncProvider;
  readonly namespaceKey: string;
  readonly checkpointRevision: number;
  readonly cursorToken: string | null;
  readonly observationDigest: string;
  readonly aclMappingRevision: number;
  readonly aclMappingDigest: string;
  readonly lastRequestId: string;
  readonly syncedDocumentCount: number;
  readonly noLongerVisibleCount: number;
}): { readonly checkpointJson: string; readonly checkpointDigest: string } {
  const payload = {
    schemaVersion: CONNECTOR_SYNC_CHECKPOINT_SCHEMA,
    tenantId: input.tenantId,
    corpusId: input.corpusId,
    provider: input.provider,
    namespaceKey: input.namespaceKey,
    checkpointRevision: input.checkpointRevision,
    cursorToken: input.cursorToken,
    observationDigest: input.observationDigest,
    aclMappingRevision: input.aclMappingRevision,
    aclMappingDigest: input.aclMappingDigest,
    lastRequestId: input.lastRequestId,
    syncedDocumentCount: input.syncedDocumentCount,
    noLongerVisibleCount: input.noLongerVisibleCount,
  };
  const checkpointJson = canonicalJson(payload);
  const checkpointDigest = 'sha256:' + createHash('sha256').update(checkpointJson, 'utf8').digest('hex');
  return { checkpointJson, checkpointDigest };
}

function assertValidScope(scope: {
  tenantId: string;
  corpusId: string;
  provider: ConnectorSyncProvider;
  namespaceKey: string;
}) {
  if (
    !SCOPE_RE.test(scope.tenantId)
    || !SCOPE_RE.test(scope.corpusId)
    || !PROVIDERS.has(scope.provider)
    || typeof scope.namespaceKey !== 'string'
    || scope.namespaceKey.trim().length === 0
    || scope.namespaceKey.length > 512
  ) {
    throw new ConnectorSyncError('CONNECTOR_SYNC_INVALID_INPUT', 400, 'Invalid connector sync scope.');
  }
}

function isItemAllowedByAclMapping(
  item: ConnectorSyncItem,
  mapping: ConnectorSourceAclMapping,
  targetCorpusRole: string,
): boolean {
  const mappedGroups = mapping.allowedRoleMap[targetCorpusRole];
  if (!Array.isArray(mappedGroups) || mappedGroups.length === 0) return false;
  if (!Array.isArray(item.sourcePrincipalGroups) || item.sourcePrincipalGroups.length === 0) return false;
  const allowedSet = new Set(mappedGroups);
  // Fail-closed: every declared source principal group required on the object must map to an allowed group.
  return item.sourcePrincipalGroups.some(group => allowedSet.has(group));
}

export interface ConnectorSyncBatchResult {
  readonly syncRequestId: string;
  readonly provider: ConnectorSyncProvider;
  readonly namespaceKey: string;
  readonly aclMappingRevision: number;
  readonly aclMappingDigest: string;
  readonly outcomes: readonly ConnectorSyncDispatchOutcome[];
  readonly acceptedCount: number;
  readonly unchangedCount: number;
  readonly aclDeniedCount: number;
  readonly failedOrUnknownCount: number;
  readonly noLongerVisibleKeys: readonly string[];
  readonly automaticDeletionsExecuted: 0;
  readonly checkpointAdvanced: boolean;
  readonly checkpoint: ConnectorSyncCheckpoint | null;
}

/**
 * Coordinates a fail-closed inbound connector sync batch:
 * 1. Requires an explicitly verified source ACL mapping (never falls back to unverified).
 * 2. Re-verifies authorization before reading, dispatching, and checkpoint commit.
 * 3. Treats `no_longer_visible` as observation-only (never triggers automatic delete/revoke).
 * 4. Advances checkpoint via CAS only when zero items are failed/unknown and ACL mapping is unchanged.
 */
export async function executeConnectorSyncBatch(input: {
  readonly scope: {
    readonly tenantId: string;
    readonly corpusId: string;
    readonly provider: ConnectorSyncProvider;
    readonly namespaceKey: string;
  };
  readonly syncRequestId: string;
  readonly expectedCheckpointRevision: number;
  readonly cursorToken: string | null;
  readonly observationDigest: string;
  readonly targetCorpusRole: string;
  readonly items: readonly ConnectorSyncItem[];
  readonly store: ConnectorSyncStorePort;
  readonly authorize: () => Promise<void>;
  readonly dispatchItem: (item: ConnectorSyncItem, signal?: AbortSignal) => Promise<{
    readonly status: 'accepted' | 'failed' | 'unknown';
    readonly requestId?: string;
  }>;
  readonly signal?: AbortSignal;
}): Promise<ConnectorSyncBatchResult> {
  assertValidScope(input.scope);
  if (!UUID_RE.test(input.syncRequestId) || !SHA256_RE.test(input.observationDigest)) {
    throw new ConnectorSyncError('CONNECTOR_SYNC_INVALID_INPUT', 400, 'Invalid syncRequestId or observationDigest.');
  }
  if (!Number.isInteger(input.expectedCheckpointRevision) || input.expectedCheckpointRevision < 0) {
    throw new ConnectorSyncError('CONNECTOR_SYNC_INVALID_INPUT', 400, 'expectedCheckpointRevision must be a non-negative integer.');
  }
  if (input.signal?.aborted) {
    throw new ConnectorSyncError('CONNECTOR_SYNC_CANCELLED', 499, 'Connector sync was cancelled before start.');
  }

  try {
    await input.authorize();
  } catch (cause) {
    throw new ConnectorSyncError('CONNECTOR_SYNC_UNAUTHORIZED', 403, 'Caller is not authorized to execute connector sync.', { cause });
  }

  const mapping = await input.store.getAclMapping(input.scope);
  if (!mapping || mapping.status !== 'verified' || !mapping.verifiedByActorId || !mapping.verifiedAt) {
    throw new ConnectorSyncError('CONNECTOR_SYNC_ACL_UNVERIFIED', 403, 'Source ACL mapping must be explicitly verified before sync.');
  }
  const recomputedDigest = computeAclMappingDigest(mapping.allowedRoleMap);
  if (recomputedDigest !== mapping.mappingDigest) {
    throw new ConnectorSyncError('CONNECTOR_SYNC_ACL_UNVERIFIED', 403, 'Source ACL mapping digest mismatch.');
  }

  const existingCheckpoint = await input.store.getCheckpoint(input.scope);
  const currentRevision = existingCheckpoint?.checkpointRevision ?? 0;
  if (currentRevision !== input.expectedCheckpointRevision) {
    if (
      existingCheckpoint
      && existingCheckpoint.lastRequestId === input.syncRequestId
      && existingCheckpoint.observationDigest === input.observationDigest
      && existingCheckpoint.aclMappingRevision === mapping.mappingRevision
      && existingCheckpoint.aclMappingDigest === mapping.mappingDigest
    ) {
      return Object.freeze({
        syncRequestId: input.syncRequestId,
        provider: input.scope.provider,
        namespaceKey: input.scope.namespaceKey,
        aclMappingRevision: mapping.mappingRevision,
        aclMappingDigest: mapping.mappingDigest,
        outcomes: Object.freeze([]),
        acceptedCount: existingCheckpoint.syncedDocumentCount,
        unchangedCount: 0,
        aclDeniedCount: 0,
        failedOrUnknownCount: 0,
        noLongerVisibleKeys: Object.freeze([]),
        automaticDeletionsExecuted: 0,
        checkpointAdvanced: false,
        checkpoint: existingCheckpoint,
      });
    }
    throw new ConnectorSyncError('CONNECTOR_SYNC_CHECKPOINT_CONFLICT', 409, 'Connector sync checkpoint revision conflict.');
  }

  const outcomes: ConnectorSyncDispatchOutcome[] = [];
  const noLongerVisibleKeys: string[] = [];
  let acceptedCount = 0;
  let unchangedCount = 0;
  let aclDeniedCount = 0;
  let failedOrUnknownCount = 0;

  for (const item of input.items) {
    if (input.signal?.aborted) {
      throw new ConnectorSyncError('CONNECTOR_SYNC_CANCELLED', 499, 'Connector sync cancelled during batch processing.');
    }
    if (item.changeKind === 'no_longer_visible') {
      // Never treat temporary disappearance as deletion; record for audit/operator review only.
      noLongerVisibleKeys.push(item.sourceKey);
      outcomes.push(Object.freeze({ sourceKey: item.sourceKey, status: 'no_longer_visible' }));
      continue;
    }
    if (item.changeKind === 'unchanged') {
      unchangedCount += 1;
      outcomes.push(Object.freeze({ sourceKey: item.sourceKey, status: 'unchanged' }));
      continue;
    }
    if (!isItemAllowedByAclMapping(item, mapping, input.targetCorpusRole)) {
      aclDeniedCount += 1;
      outcomes.push(Object.freeze({ sourceKey: item.sourceKey, status: 'acl_denied' }));
      continue;
    }

    try {
      await input.authorize();
    } catch (cause) {
      throw new ConnectorSyncError('CONNECTOR_SYNC_UNAUTHORIZED', 403, 'Caller authorization revoked during connector sync.', { cause });
    }

    try {
      const dispatch = await input.dispatchItem(item, input.signal);
      if (dispatch.status === 'accepted') {
        acceptedCount += 1;
        outcomes.push(Object.freeze({ sourceKey: item.sourceKey, status: 'accepted', requestId: dispatch.requestId }));
      } else {
        failedOrUnknownCount += 1;
        outcomes.push(Object.freeze({ sourceKey: item.sourceKey, status: dispatch.status, requestId: dispatch.requestId }));
      }
    } catch {
      failedOrUnknownCount += 1;
      outcomes.push(Object.freeze({ sourceKey: item.sourceKey, status: 'unknown' }));
    }
  }

  // Never advance checkpoint if any dispatch failed or had unknown outcome.
  if (failedOrUnknownCount > 0) {
    return Object.freeze({
      syncRequestId: input.syncRequestId,
      provider: input.scope.provider,
      namespaceKey: input.scope.namespaceKey,
      aclMappingRevision: mapping.mappingRevision,
      aclMappingDigest: mapping.mappingDigest,
      outcomes: Object.freeze(outcomes),
      acceptedCount,
      unchangedCount,
      aclDeniedCount,
      failedOrUnknownCount,
      noLongerVisibleKeys: Object.freeze(noLongerVisibleKeys),
      automaticDeletionsExecuted: 0,
      checkpointAdvanced: false,
      checkpoint: existingCheckpoint,
    });
  }

  // Re-check authorization and ACL mapping stability before committing checkpoint advance.
  try {
    await input.authorize();
  } catch (cause) {
    throw new ConnectorSyncError('CONNECTOR_SYNC_UNAUTHORIZED', 403, 'Caller authorization revoked before checkpoint commit.', { cause });
  }
  const latestMapping = await input.store.getAclMapping(input.scope);
  if (
    !latestMapping
    || latestMapping.status !== 'verified'
    || latestMapping.mappingRevision !== mapping.mappingRevision
    || latestMapping.mappingDigest !== mapping.mappingDigest
  ) {
    throw new ConnectorSyncError('CONNECTOR_SYNC_ACL_CHANGED', 409, 'Source ACL mapping changed or was revoked before checkpoint commit.');
  }

  const advanced = await input.store.advanceCheckpointCas({
    tenantId: input.scope.tenantId,
    corpusId: input.scope.corpusId,
    provider: input.scope.provider,
    namespaceKey: input.scope.namespaceKey,
    expectedRevision: input.expectedCheckpointRevision,
    requestId: input.syncRequestId,
    cursorToken: input.cursorToken,
    observationDigest: input.observationDigest,
    aclMappingRevision: mapping.mappingRevision,
    aclMappingDigest: mapping.mappingDigest,
    syncedDocumentCount: acceptedCount,
    noLongerVisibleCount: noLongerVisibleKeys.length,
  });

  return Object.freeze({
    syncRequestId: input.syncRequestId,
    provider: input.scope.provider,
    namespaceKey: input.scope.namespaceKey,
    aclMappingRevision: mapping.mappingRevision,
    aclMappingDigest: mapping.mappingDigest,
    outcomes: Object.freeze(outcomes),
    acceptedCount,
    unchangedCount,
    aclDeniedCount,
    failedOrUnknownCount: 0,
    noLongerVisibleKeys: Object.freeze(noLongerVisibleKeys),
    automaticDeletionsExecuted: 0,
    checkpointAdvanced: true,
    checkpoint: advanced,
  });
}
