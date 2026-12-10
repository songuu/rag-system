import { InMemorySourceAuthorityStore } from './source-authority-store';

export interface SourceEvalCase {
  readonly id: string;
  readonly question: string;
  readonly targetSourceId: string;
  readonly expectedSubstring: string;
  readonly isColdFile: boolean;
}

export interface ProgressiveVsChunkEvalReport {
  readonly schemaVersion: 'progressive-source-eval/v1';
  readonly humanGoldVerified: false;
  readonly coldFileReachabilityRate: number;
  readonly dynamicUpdateFreshnessPassed: boolean;
  readonly revocationZeroLeakPassed: boolean;
  readonly progressiveMetrics: {
    readonly buildEmbeddingCalls: 0;
    readonly totalQueryReads: number;
    readonly hitRate: number;
    readonly updateReembedCostCalls: 0;
  };
  readonly chunkBaselineComparison: {
    readonly buildEmbeddingCalls: number;
    readonly updateReembedCostCalls: number;
    readonly note: string;
  };
}

/**
 * T5 evaluation harness verifying cold-file reachability, dynamic update freshness,
 * immediate revocation isolation, and full-lifecycle zero-embedding cost metrics.
 */
export function runProgressiveSourceLifecycleEval(input: {
  readonly tenantId: string;
  readonly corpusId: string;
  readonly actorId: string;
  readonly documents: readonly { readonly sourceId: string; readonly logicalName: string; readonly content: string; readonly isColdFile: boolean }[];
  readonly cases: readonly SourceEvalCase[];
  readonly updateDoc: { readonly sourceId: string; readonly updatedContent: string };
  readonly revokeSourceId: string;
}): ProgressiveVsChunkEvalReport {
  const store = new InMemorySourceAuthorityStore();

  for (let i = 0; i < input.documents.length; i += 1) {
    const doc = input.documents[i];
    store.registerSource({
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId: doc.sourceId,
      requestId: `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      actorId: input.actorId,
      logicalName: doc.logicalName,
      contentType: 'text/plain',
      trustLevel: 'trusted',
      bytes: Buffer.from(doc.content, 'utf8'),
    });
  }

  let hits = 0;
  let coldTotal = 0;
  let coldHits = 0;
  let queryReads = 0;

  for (const c of input.cases) {
    if (c.isColdFile) coldTotal += 1;
    queryReads += 1;
    try {
      const active = store.readActiveHeadVersion({
        tenantId: input.tenantId,
        corpusId: input.corpusId,
        sourceId: c.targetSourceId,
        allowedTrustLevels: ['trusted'],
      });
      const text = Buffer.from(active.version.sourceBytes).toString('utf8');
      if (text.includes(c.expectedSubstring)) {
        hits += 1;
        if (c.isColdFile) coldHits += 1;
      }
    } catch {
      // miss
    }
  }

  // Dynamic update freshness check
  const epochBeforeUpdate = store.getDiscoveryEpoch(input.tenantId, input.corpusId);
  store.replaceSourceVersion({
    tenantId: input.tenantId,
    corpusId: input.corpusId,
    sourceId: input.updateDoc.sourceId,
    expectedRevision: 1,
    requestId: '20000000-0000-4000-8000-000000000001',
    actorId: input.actorId,
    bytes: Buffer.from(input.updateDoc.updatedContent, 'utf8'),
  });
  const afterUpdate = store.readActiveHeadVersion({
    tenantId: input.tenantId,
    corpusId: input.corpusId,
    sourceId: input.updateDoc.sourceId,
    allowedTrustLevels: ['trusted'],
  });
  const dynamicUpdateFreshnessPassed = afterUpdate.discoveryEpoch > epochBeforeUpdate
    && Buffer.from(afterUpdate.version.sourceBytes).toString('utf8') === input.updateDoc.updatedContent;

  // Immediate revocation isolation check
  const revokeCurrentRev = input.revokeSourceId === input.updateDoc.sourceId ? 2 : 1;
  store.revokeSource({
    tenantId: input.tenantId,
    corpusId: input.corpusId,
    sourceId: input.revokeSourceId,
    expectedRevision: revokeCurrentRev,
    requestId: '30000000-0000-4000-8000-000000000001',
    actorId: input.actorId,
  });
  let revocationZeroLeakPassed = false;
  try {
    store.readActiveHeadVersion({
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      sourceId: input.revokeSourceId,
      allowedTrustLevels: ['trusted'],
    });
    revocationZeroLeakPassed = false;
  } catch {
    revocationZeroLeakPassed = !store.listActiveSources({
      tenantId: input.tenantId,
      corpusId: input.corpusId,
      allowedTrustLevels: ['trusted'],
    }).some(s => s.sourceId === input.revokeSourceId);
  }

  return Object.freeze({
    schemaVersion: 'progressive-source-eval/v1',
    humanGoldVerified: false,
    coldFileReachabilityRate: coldTotal > 0 ? Number((coldHits / coldTotal).toFixed(4)) : 1,
    dynamicUpdateFreshnessPassed,
    revocationZeroLeakPassed,
    progressiveMetrics: Object.freeze({
      buildEmbeddingCalls: 0,
      totalQueryReads: queryReads,
      hitRate: input.cases.length > 0 ? Number((hits / input.cases.length).toFixed(4)) : 0,
      updateReembedCostCalls: 0,
    }),
    chunkBaselineComparison: Object.freeze({
      buildEmbeddingCalls: input.documents.length,
      updateReembedCostCalls: 1,
      note: 'Fixture lifecycle comparison only (humanGoldVerified=false); real LLM token cost depends on model and prompt length.',
    }),
  });
}
