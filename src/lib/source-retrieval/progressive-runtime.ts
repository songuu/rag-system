import type { PostgresQueryClient } from '../postgres/client';
import type { PublicationView } from '../documents/publication-view';
import type { RagRetrievalScope } from '../security/retrieval-scope';
import { estimateTokens, normalizeBudget, ProgressiveSourceError, type ProgressiveSourceRequest, type ProgressiveSourceResult, type SourceNavigationDocument, validateRequest } from './contracts';
import { compactNavigation, createNavigationCards, navigationDigest } from './navigation-compaction';
import { readPublishedSourceRanges } from './source-reader';

function sourceDocuments(view: PublicationView): SourceNavigationDocument[] {
  return view.documents.map(document => ({ documentId: document.documentId, documentVersion: document.contentVersion,
    tenantId: view.tenantId, corpusId: view.corpusId, source: document.originalName, contentType: document.contentType,
    byteSize: document.byteSize, trustLevel: document.milvus.chunks[0]?.trustLevel ?? 'external', enabled: true, lifecycle: 'active',
    ...(document.createdAt ? { updatedAt: document.createdAt } : {}), metadata: document.documentMetadata }));
}

export async function runProgressiveSourceRetrieval(input: {
  view: PublicationView;
  scope: RagRetrievalScope;
  client: PostgresQueryClient;
  request: ProgressiveSourceRequest;
  signal?: AbortSignal;
}): Promise<ProgressiveSourceResult> {
  const request = validateRequest(input.request);
  const budget = normalizeBudget(request.budget);
  const discoveryEpoch = input.view.digest;
  if (request.expectedDiscoveryEpoch !== undefined && request.expectedDiscoveryEpoch !== discoveryEpoch) {
    throw new ProgressiveSourceError('SOURCE_EPOCH_CHANGED', 'The published source set changed. Retry discovery.', 409);
  }
  const cards = createNavigationCards(sourceDocuments(input.view));
  const query = [request.question, ...(request.history ?? []).map(item => item.content)].join('\n');
  const navigation = compactNavigation(cards, query, budget, request.documentIds ?? []);
  const requested = request.documentIds ?? [];
  const requestedCards = requested.map(id => cards.find(card => card.documentId === id));
  if (requestedCards.some(card => !card)) throw new ProgressiveSourceError('SOURCE_READ_UNAVAILABLE', 'A requested source is unavailable.', 404);
  if (!navigation.length && !requestedCards.length) {
    const navigationBudgetBlocked = cards.length > 0;
    return Object.freeze({ version: 'progressive-source/v1', discoveryEpoch, navigation: Object.freeze([]), evidence: Object.freeze([]),
      diagnostics: Object.freeze({ embeddingExecuted: false, documentsRead: 0, spansRead: 0, tokenEstimate: 0,
        stopReason: navigationBudgetBlocked ? 'budget' as const : 'no_gain' as const, coverage: 'metadata-only',
        navigationTruncated: navigationBudgetBlocked, navigationDigest: navigationDigest([]) }) });
  }
  const navigationCardCompacted = navigation.some(card => {
    const original = cards.find(candidate => candidate.documentId === card.documentId && candidate.documentVersion === card.documentVersion);
    return Boolean(original && original.keywords.length > card.keywords.length);
  });
  const navigationTruncated = !(request.documentIds?.length)
    && (cards.length > navigation.length || navigationCardCompacted || estimateTokens(JSON.stringify(navigation)) > budget.maxNavigationTokens);
  const sourceCandidates = (requestedCards.length ? requestedCards : navigation) as typeof cards;
  const selected = sourceCandidates.slice(0, budget.maxDocuments);
  const evidence = [];
  let tokenEstimate = 0;
  let readDocuments = 0;
  let budgetStopped = navigationTruncated || selected.length < sourceCandidates.length;
  for (const card of selected) {
    if (evidence.length >= budget.maxSpans || tokenEstimate >= budget.maxReadTokens) {
      budgetStopped = true;
      break;
    }
    input.signal?.throwIfAborted();
    const result = await readPublishedSourceRanges({ view: input.view, scope: input.scope, client: input.client, documentId: card.documentId,
      selector: { query: request.question, maxCharacters: budget.maxSpanCharacters }, signal: input.signal });
    readDocuments++;
    for (const span of result.spans) {
      const nextTokens = estimateTokens(span.content);
      if (evidence.length >= budget.maxSpans || tokenEstimate + nextTokens > budget.maxReadTokens) {
        budgetStopped = true;
        break;
      }
      evidence.push(span); tokenEstimate += nextTokens;
    }
  }
  const stopReason = evidence.length === 0 ? (budgetStopped ? 'budget' : 'no_gain') : (budgetStopped ? 'budget' : 'sufficient');
  return Object.freeze({ version: 'progressive-source/v1', discoveryEpoch, navigation: Object.freeze(navigation), evidence: Object.freeze(evidence),
    diagnostics: Object.freeze({ embeddingExecuted: false as const, documentsRead: readDocuments, spansRead: evidence.length, tokenEstimate,
      stopReason, coverage: evidence.length ? 'source-range' as const : 'metadata-only' as const, navigationTruncated, navigationDigest: navigationDigest(navigation) }) });
}
