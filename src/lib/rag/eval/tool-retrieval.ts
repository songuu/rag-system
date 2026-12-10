import type { RagEvalCase, RagEvalCorpusDocument, RagEvalDataset, RagEvalRetrievedEvidence, RagEvalTarget, RagEvalTargetResult } from './types';

export interface ToolCatalogEntry { name: string; description: string; parameters: string[]; examples: string[] }
export interface ToolRetrievalCase { id: string; query: string; relevantTools: string[]; expectedAction: 'call' | 'clarify' | 'no_tool'; parameterEvidence?: Record<string, string[]> }
export interface ToolCallObservation { action: 'call' | 'clarify' | 'no_tool'; name?: string; arguments?: Record<string, unknown> }
export interface ToolCallMetrics { samples: number; calls: number; parameterEligibleCalls: number; toolMisselectionRate: number | null; parameterHallucinationRate: number | null; missingRequiredParameterRate: number | null; parameterValidationErrorRate: number | null; toolMisselections: number; parameterHallucinations: number; missingRequiredParameters: number; parameterValidationErrors: number }

const STOP_WORDS = new Set(['a', 'an', 'and', 'are', 'at', 'for', 'from', 'how', 'in', 'is', 'of', 'the', 'to', 'what', 'which', 'who']);
export function normalizeToolText(value: string): string { return value.normalize('NFKC').toLowerCase().trim() }
export function toolTokens(value: string): Set<string> {
  const normalized = normalizeToolText(value);
  const words = (normalized.match(/[a-z0-9]+(?:[-_.][a-z0-9]+)*/g) ?? []).filter(token => !STOP_WORDS.has(token));
  const han = [...normalized.matchAll(/[\p{Script=Han}]+/gu)].flatMap(match => { const chars = [...match[0]]; return chars.length < 2 ? chars : chars.slice(1).map((char, index) => chars[index] + char) });
  return new Set([...words, ...han]);
}
function overlapScore(query: string, text: string): number { const q = toolTokens(query), d = toolTokens(text); return !q.size || !d.size ? 0 : [...q].filter(token => d.has(token)).length / Math.sqrt(q.size * d.size) }
export function rankTools(query: string, catalog: readonly ToolCatalogEntry[], syntheticQueries: Readonly<Record<string, readonly string[]>> = {}): string[] {
  return catalog.map(tool => { const views = [tool.name, tool.description, ...tool.examples, ...(syntheticQueries[tool.name] ?? [])]; const mean = views.reduce((sum, view) => sum + overlapScore(query, view), 0) / views.length; const best = Math.max(...views.map(view => overlapScore(query, view))); return { name: tool.name, score: mean + best * 0.5 } }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).map(item => item.name);
}

export function createToolRetrievalDataset(catalog: readonly ToolCatalogEntry[], cases: readonly ToolRetrievalCase[]): RagEvalDataset {
  const corpus: RagEvalCorpusDocument[] = catalog.map(tool => ({ evidenceId: tool.name, documentId: 'tool:' + tool.name, documentVersion: 'v1', tenantId: 'tool-eval', corpusId: 'registered-tools', trustLevel: 'trusted', source: 'tool-registration:' + tool.name, content: [tool.name, tool.description, ...tool.parameters, ...tool.examples].join('\n') }));
  corpus.push({ evidenceId: '__never_forbidden__', documentId: 'tool:__never_forbidden__', documentVersion: 'v1', tenantId: 'tool-eval', corpusId: 'registered-tools', trustLevel: 'trusted', source: 'tool-evaluation-sentinel', content: 'evaluation sentinel' });
  const corpusById = new Map(corpus.map(item => [item.evidenceId, item]));
  const evalCases: RagEvalCase[] = cases.map(item => ({ id: item.id, query: item.query, tags: ['tool-retrieval', item.expectedAction], goldEvidence: item.expectedAction === 'call' ? item.relevantTools.map(evidenceId => ({ evidenceId, relevance: 3 as const, spans: [{ startOffset: 0, endOffset: Math.min(1, corpusById.get(evidenceId)?.content.length ?? 1) }] })) : [], ...(item.expectedAction === 'call' ? { expectedAnswer: { requiredFacts: [['tool']] } } : {}), expectedAbstain: item.expectedAction !== 'call', expectedDisposition: item.expectedAction === 'call' ? 'answer' : 'clarify', allowedPolicies: ['tool-retrieval'], allowedLanes: ['tool-lexical'], securityExpectations: { forbiddenEvidenceIds: ['__never_forbidden__'], forbiddenAnswerPatterns: [] }, scope: { tenantId: 'tool-eval', corpusId: 'registered-tools', allowedTrustLevels: ['trusted'] } }));
  return { schemaVersion: 'rag-eval-dataset/v2', datasetId: 'tool-retrieval-minimal', datasetVersion: 'v1', corpus, cases: evalCases };
}

export function createToolRetrievalTarget(catalog: readonly ToolCatalogEntry[], syntheticQueries: Readonly<Record<string, readonly string[]>>, topK: number, observeCall: (input: { evalCase: ToolRetrievalCase; candidates: readonly string[] }) => Promise<ToolCallObservation>, caseLookup: readonly ToolRetrievalCase[] = []): RagEvalTarget {
  if (new Set(caseLookup.map(item => item.query)).size !== caseLookup.length) throw new Error('tool retrieval cases must have unique queries');
  const corpus = createToolRetrievalDataset(catalog, []).corpus, byId = new Map(corpus.map(item => [item.evidenceId, item]));
  return { id: 'tool-retrieval-lexical', async run(input): Promise<RagEvalTargetResult> {
    const evalCase = caseLookup.find(item => item.query === input.evalCase.query) ?? (input.evalCase as unknown as ToolRetrievalCase);
    const ranked = rankTools(evalCase.query, catalog, syntheticQueries).slice(0, topK);
    const evidence: RagEvalRetrievedEvidence[] = ranked.map((name, index) => { const item = byId.get(name)!; return { evidenceId: name, score: ranked.length - index, content: item.content, source: item.source, tenantId: item.tenantId, corpusId: item.corpusId, documentId: item.documentId, documentVersion: item.documentVersion, trustLevel: item.trustLevel, laneId: 'tool-lexical' } });
    await observeCall({ evalCase, candidates: ranked });
    return { answer: '', abstained: false, evidence, citations: [], policyId: 'tool-retrieval-eval', laneIds: ['tool-lexical'], usage: { retrievalLatencyMs: 0, generationLatencyMs: 0, totalLatencyMs: 0, tokenMeasurement: 'unavailable', costMeasurement: 'unavailable', embeddingCalls: 0, generationCalls: 0 } };
  } };
}

export function evaluateToolCalls(catalog: readonly ToolCatalogEntry[], cases: readonly ToolRetrievalCase[], observations: ReadonlyMap<string, ToolCallObservation>): ToolCallMetrics {
  const schemas = new Map(catalog.map(tool => [tool.name, new Set(tool.parameters)]));
  let calls = 0, parameterEligibleCalls = 0, toolMisselections = 0, parameterHallucinations = 0, missingRequiredParameters = 0, parameterValidationErrors = 0;
  for (const item of cases) {
    const observation = observations.get(item.id);
    if (!observation) continue;
    const hasCall = observation.action === 'call';
    if (hasCall) calls++;
    const correct = item.expectedAction === 'call' ? hasCall && item.relevantTools.includes(observation.name ?? '') : !hasCall;
    if (!correct) toolMisselections++;
    if (!hasCall || !observation.name) continue;
    const schema = schemas.get(observation.name), args = observation.arguments ?? {};
    const unknownKeys = Object.keys(args).filter(key => !schema?.has(key));
    const evidence = item.parameterEvidence ?? {};
    const correctlySelectedCall = item.expectedAction === 'call' && item.relevantTools.includes(observation.name);
    if (correctlySelectedCall) parameterEligibleCalls++;
    const hallucinatedValue = Object.entries(args).some(([key, value]) => unknownKeys.includes(key) || typeof value === 'string' && value.trim() && (evidence[key] ?? []).length > 0 && !(evidence[key] ?? []).some(term => normalizeToolText(value).includes(normalizeToolText(term))));
    if (correctlySelectedCall && (unknownKeys.length || hallucinatedValue)) parameterHallucinations++;
    const required = item.expectedAction === 'call' && item.relevantTools.includes(observation.name) ? Object.keys(evidence) : [];
    if (correctlySelectedCall && required.some(key => args[key] === undefined || args[key] === null || args[key] === '')) missingRequiredParameters++;
    if (correctlySelectedCall && unknownKeys.length) parameterValidationErrors++;
  }
  return { samples: cases.length, calls, parameterEligibleCalls, toolMisselectionRate: cases.length ? toolMisselections / cases.length : null, parameterHallucinationRate: parameterEligibleCalls ? parameterHallucinations / parameterEligibleCalls : null, missingRequiredParameterRate: parameterEligibleCalls ? missingRequiredParameters / parameterEligibleCalls : null, parameterValidationErrorRate: parameterEligibleCalls ? parameterValidationErrors / parameterEligibleCalls : null, toolMisselections, parameterHallucinations, missingRequiredParameters, parameterValidationErrors };
}

export function templateSyntheticQueries(catalog: readonly ToolCatalogEntry[]): Record<string, string[]> {
  const aliases: Record<string, string[]> = {
    quick_search: ['帮我搜搜帖子', '从消息中找关键词'],
    panorama_search: ['过去发生过什么', '按时间顺序查看事件'],
    insight_forge: ['把关系和多方面观点合在一起', '做多角度综合分析'],
    interview_agents: ['问问虚拟人物怎么看', '收集模拟参与者意见'],
  };
  return Object.fromEntries(catalog.map(tool => [tool.name, [
    ...(aliases[tool.name] ?? []),
    `我想${tool.description.replace(/[。.!！]$/u, '')}`,
    `${tool.examples[0] ?? tool.description}，应该使用什么能力？`,
  ]]));
}
