import type { RagEvalCorpusDocument, RagEvalScope } from './types';
import type { RagEvalRetrievalStages } from './retrieval-stage-metrics';
import { PUBLICATION_STAGE_DISPLAY_LIMIT, type PublicationCandidateStage, type PublicationCandidateStageId } from '../../documents/publication-candidate-stages';

interface ObservationOptions {
  corpus: ReadonlyMap<string, RagEvalCorpusDocument>; scope: RagEvalScope;
  finalCandidates?: readonly string[]; context: readonly string[]; rerankEnabled: boolean;
  reranking?: { before: readonly string[]; after: readonly string[] };
  rerankExecutionObserved?: boolean;
}
const order: PublicationCandidateStageId[] = ['dense', 'lexical', 'fusion', 'parent-dedup', 'rerank', 'context'];
const kinds: Record<PublicationCandidateStageId, readonly string[]> = {
  dense: ['cosine'], lexical: ['bm25'], fusion: ['cosine', 'bm25', 'rrf', 'weighted'],
  'parent-dedup': ['retrieval'], rerank: ['provider-relevance'], context: ['context-selection'],
};
const decisions: Record<PublicationCandidateStageId, readonly string[]> = {
  dense: ['retained', 'threshold'], lexical: ['retained'], fusion: ['retained', 'top-k', 'zero-weight'],
  'parent-dedup': ['retained', 'parent-duplicate', 'top-k'], rerank: ['retained', 'threshold', 'top-k'],
  context: ['retained', 'context-truncated', 'context-budget'],
};
function fail(reason: string): never { throw new Error('[rag-eval live Ask] invalid publication stage observation: ' + reason); }
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) fail('shape');
  return value as Record<string, unknown>;
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail('count');
  return value;
}
const retained = (decision: string) => decision === 'retained' || decision === 'context-truncated';
const complete = (stage: PublicationCandidateStage | undefined): stage is PublicationCandidateStage => Boolean(stage && stage.omittedCount === 0 && stage.status !== 'disabled');
const known = (stage: PublicationCandidateStage | undefined): stage is PublicationCandidateStage => Boolean(stage && stage.omittedCount === 0);
const allIds = (stage: PublicationCandidateStage) => stage.candidates.map(row => row.chunkId);
const retainedIds = (stage: PublicationCandidateStage) => stage.candidates.filter(row => retained(row.decision)).map(row => row.chunkId);
function same(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every(value => right.includes(value));
}
function checkSelection(stage: PublicationCandidateStage, selected: readonly string[]): void {
  if (stage.retainedCount !== selected.length || stage.candidates.some(row => retained(row.decision) !== selected.includes(row.chunkId))
    || !same(retainedIds(stage), selected.slice(0, retainedIds(stage).length))) fail('selection proof');
}

/** A display prefix is not a complete evaluation snapshot. Never infer omitted candidates. */
export function observePublicationCandidateStages(value: unknown, options: ObservationOptions): RagEvalRetrievalStages {
  if (!Array.isArray(value) || value.length > order.length) fail('stage list');
  const stages = new Map<PublicationCandidateStageId, PublicationCandidateStage>();
  const generations = new Map<string, string>();
  let previous = -1;
  for (const entry of value) {
    const raw = object(entry, ['stage', 'status', 'scoreKind', 'totalCount', 'retainedCount', 'omittedCount', 'candidates']);
    const index = order.indexOf(raw.stage as PublicationCandidateStageId);
    if (index < 0 || index <= previous) fail('stage order');
    previous = index;
    const stage = order[index];
    if (typeof raw.status !== 'string' || !['completed', 'disabled', 'empty'].includes(raw.status)
      || typeof raw.scoreKind !== 'string' || !kinds[stage].includes(raw.scoreKind)) fail('stage semantics');
    const totalCount = count(raw.totalCount), retainedCount = count(raw.retainedCount), omittedCount = count(raw.omittedCount);
    if (!Array.isArray(raw.candidates) || raw.candidates.length > PUBLICATION_STAGE_DISPLAY_LIMIT
      || totalCount !== raw.candidates.length + omittedCount || retainedCount > totalCount) fail('candidate counts');
    if (raw.status !== 'completed' && (totalCount || retainedCount || omittedCount)) fail('inactive candidates');
    if (raw.status === 'completed' && totalCount === 0) fail('empty completed stage');
    if (raw.status === 'disabled' && !['dense', 'lexical', 'rerank'].includes(stage)) fail('disabled selection');
    const seen = new Set<string>();
    const candidates = raw.candidates.map((candidate, position) => {
      const row = object(candidate, ['position', 'documentId', 'documentVersion', 'generation', 'chunkId', 'score', 'decision']);
      if (row.position !== position + 1 || typeof row.chunkId !== 'string' || seen.has(row.chunkId)) fail('candidate position or duplicate');
      seen.add(row.chunkId);
      const original = options.corpus.get(row.chunkId);
      if (!original || row.documentId !== original.documentId || typeof row.documentVersion !== 'string'
        || row.documentVersion !== original.documentVersion) fail('frozen identity');
      if (original.tenantId !== options.scope.tenantId || original.corpusId !== options.scope.corpusId
        || !options.scope.allowedTrustLevels.some(level => level === original.trustLevel)) fail('candidate scope');
      if (typeof row.generation !== 'string' || !/^[1-9][0-9]{0,18}$/.test(row.generation)) fail('generation');
      const frozenGeneration = original.metadata?.publicationGeneration;
      if (typeof frozenGeneration === 'string' && frozenGeneration !== row.generation) fail('frozen generation');
      const documentKey = JSON.stringify([row.documentId, row.documentVersion]);
      const prior = generations.get(documentKey);
      if (prior !== undefined && prior !== row.generation) fail('generation drift');
      generations.set(documentKey, row.generation);
      if (typeof row.decision !== 'string' || !decisions[stage].includes(row.decision)) fail('candidate decision');
      if (stage === 'context' ? row.score !== null : typeof row.score !== 'number' || !Number.isFinite(row.score)) fail('candidate score');
      return { position: position + 1, documentId: original.documentId, documentVersion: original.documentVersion!,
        generation: row.generation, chunkId: row.chunkId, score: row.score,
        decision: row.decision } as PublicationCandidateStage['candidates'][number];
    });
    const shownRetained = candidates.filter(row => retained(row.decision)).length;
    if (shownRetained > retainedCount || retainedCount > shownRetained + omittedCount) fail('retained count');
    stages.set(stage, { stage, status: raw.status, scoreKind: raw.scoreKind, totalCount, retainedCount, omittedCount, candidates } as PublicationCandidateStage);
  }
  const dense = stages.get('dense'), lexical = stages.get('lexical');
  const fusion = stages.get('fusion'), parent = stages.get('parent-dedup'), rerank = stages.get('rerank'), context = stages.get('context');
  const sourcesKnown = known(dense) && known(lexical);
  if (dense?.status === 'disabled' && lexical?.status === 'disabled') fail('retrieval disabled');
  const visibleSources = [...new Set([...(dense ? retainedIds(dense) : []), ...(lexical ? retainedIds(lexical) : [])])];
  if (complete(fusion) && visibleSources.some(id => !allIds(fusion).includes(id))) fail('retrieval to fusion');
  if (fusion && sourcesKnown && (fusion.totalCount !== visibleSources.length || allIds(fusion).some(id => !visibleSources.includes(id)))) fail('retrieval to fusion');
  if (rerank && (options.rerankEnabled ? rerank.status === 'disabled' : rerank.status !== 'disabled')) fail('rerank configuration');
  if (rerank && rerank.status !== 'completed' && (options.reranking || options.rerankExecutionObserved)) fail('uncalled rerank lane proof');
  if (fusion && parent && parent.totalCount !== fusion.retainedCount) fail('parent input count');
  if (fusion && parent) {
    const visibleRetained = retainedIds(fusion), observedInput = allIds(parent);
    const sharedPrefix = Math.min(visibleRetained.length, observedInput.length);
    if (!same(visibleRetained.slice(0, sharedPrefix), observedInput.slice(0, sharedPrefix))
      || fusion.candidates.some(row => !retained(row.decision) && observedInput.includes(row.chunkId))) fail('fusion to parent');
  }
  if (complete(fusion) && complete(parent) && !same(retainedIds(fusion), allIds(parent))) fail('fusion to parent');
  if (rerank && rerank.status !== 'disabled' && parent && rerank.totalCount !== parent.retainedCount) fail('rerank input count');
  if (complete(parent) && complete(rerank) && !sameSet(retainedIds(parent), allIds(rerank))) fail('parent to rerank');
  if (rerank && rerank.status !== 'disabled' && parent) {
    if (complete(parent) && allIds(rerank).some(id => !retainedIds(parent).includes(id))) fail('parent to rerank');
    if (complete(rerank) && retainedIds(parent).some(id => !allIds(rerank).includes(id))) fail('parent to rerank');
  }
  if (options.finalCandidates) {
    if (rerank && rerank.status !== 'disabled') checkSelection(rerank, options.finalCandidates);
    if (rerank?.status === 'disabled' && parent) checkSelection(parent, options.finalCandidates);
    if (complete(fusion) && options.finalCandidates.some(id => !retainedIds(fusion).includes(id))) fail('final outside fusion');
    if (context && (context.totalCount !== options.finalCandidates.length
      || !same(allIds(context), options.finalCandidates.slice(0, context.candidates.length)))) fail('context input');
  }
  if (context) checkSelection(context, options.context);
  if (options.reranking && rerank) {
    const proof = options.reranking;
    if (rerank.totalCount !== proof.before.length || allIds(rerank).some(id => !proof.before.includes(id))) fail('rerank lane proof');
    checkSelection(rerank, proof.after);
  }
  return { ...(sourcesKnown && complete(fusion) ? { candidates: retainedIds(fusion) } : {}),
    ...(complete(rerank) && rerank.status === 'completed' ? { reranked: retainedIds(rerank) } : {}),
    ...(complete(context) ? { context: retainedIds(context) } : {}) };
}
