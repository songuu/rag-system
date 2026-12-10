import { estimateTokens, sha256, type NavigationCard, type SourceNavigationDocument, type SourceNavigationBudget } from './contracts';

const WORD = /[\p{L}\p{N}_]+/gu;
const CJK = /[\u3400-\u9fff]/u;

export function navigationTerms(value: string): string[] {
  const terms = new Set<string>();
  for (const token of value.toLocaleLowerCase().match(WORD) ?? []) if (token.length > 1) terms.add(token);
  for (const char of value) if (CJK.test(char)) terms.add(char);
  return [...terms];
}

function sourceKeywords(document: SourceNavigationDocument): string[] {
  const values: string[] = [document.source, document.contentType];
  const allowed = new Set(['title', 'subject', 'description', 'keywords', 'tags', 'category']);
  for (const [key, value] of Object.entries(document.metadata ?? {})) {
    if (!allowed.has(key)) continue;
    if (typeof value === 'string') values.push(value);
    else if (Array.isArray(value) && value.every(item => typeof item === 'string')) values.push(...value);
  }
  return [...new Set(values.flatMap(navigationTerms))].slice(0, 24);
}

export function createNavigationCard(document: SourceNavigationDocument): NavigationCard {
  const keywords = sourceKeywords(document);
  const validity = { from: document.validFrom ?? null, to: document.validTo ?? null };
  const sourceDigest = sha256(JSON.stringify([document.documentId, document.documentVersion, document.source,
    document.contentType, document.byteSize, document.trustLevel, document.updatedAt ?? null, validity, keywords]));
  return Object.freeze({ documentId: document.documentId, documentVersion: document.documentVersion, source: document.source,
    contentType: document.contentType, trustLevel: document.trustLevel, byteSize: document.byteSize,
    keywords: Object.freeze(keywords), validity: Object.freeze(validity), sourceDigest });
}

export function createNavigationCards(documents: readonly SourceNavigationDocument[]): NavigationCard[] {
  const unique = new Map<string, NavigationCard>();
  for (const document of documents) {
    if (!document.enabled || document.lifecycle !== 'active') continue;
    const card = createNavigationCard(document);
    const key = `${card.documentId}\u0000${card.documentVersion}`;
    if (!unique.has(key)) unique.set(key, card);
  }
  return [...unique.values()].sort((a, b) => a.documentId.localeCompare(b.documentId));
}

function scoreCard(card: NavigationCard, terms: readonly string[], selected: ReadonlySet<string>): number {
  if (selected.has(card.documentId)) return 1000;
  return terms.reduce((total, term) => total + (card.keywords.includes(term) ? 3 : 0), 0);
}

function fitCardToBudget(card: NavigationCard, maxTokens: number): NavigationCard | null {
  if (estimateTokens(JSON.stringify(card)) <= maxTokens) return card;
  const compact = Object.freeze({ ...card, keywords: Object.freeze([]) });
  return estimateTokens(JSON.stringify(compact)) <= maxTokens ? compact : null;
}

export function compactNavigation(cards: readonly NavigationCard[], query: string, budget: SourceNavigationBudget,
  selectedDocumentIds: readonly string[] = []): NavigationCard[] {
  const terms = navigationTerms(query), selected = new Set(selectedDocumentIds);
  const ranked = [...cards].sort((a, b) => scoreCard(b, terms, selected) - scoreCard(a, terms, selected) || a.documentId.localeCompare(b.documentId));
  const output: NavigationCard[] = [];
  let tokens = 0;
  for (const card of ranked) {
    if (output.length >= budget.maxCards) break;
    const remainingTokens = budget.maxNavigationTokens - tokens;
    const compact = fitCardToBudget(card, remainingTokens);
    if (!compact) {
      if (output.length > 0) break;
      continue;
    }
    const cardTokens = estimateTokens(JSON.stringify(compact));
    output.push(compact); tokens += cardTokens;
  }
  return output;
}

export function navigationDigest(cards: readonly NavigationCard[]): string {
  return sha256(JSON.stringify(cards.map(card => [card.documentId, card.documentVersion, card.sourceDigest])));
}
