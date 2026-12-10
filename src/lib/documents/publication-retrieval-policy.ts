import { createPublicationCandidateStage, type PublicationCandidateStage } from './publication-candidate-stages';

export interface PublicationRetrievalPolicy {
    denseCandidateK: number;
    lexicalCandidateK: number;
    lexicalProfile: 'cjk' | 'cjk-smartcn';
    fusion: {
        mode: 'rrf';
        rankConstant: number;
    } | {
        mode: 'weighted';
        semanticWeight: number;
        keywordWeight: number;
    };
    threshold?: {
        stage: 'dense' | 'rerank';
        value: number;
    };
}
export interface PublicationRank {
    documentId: string;
    generation: string;
    chunkId: string;
    score: number;
    denseRank?: number;
    lexicalRank?: number;
    stages?: {
        denseScore: number | null;
        lexicalScore: number | null;
        fusionScore: number;
        scoreKind: 'rrf' | 'weighted' | 'cosine' | 'bm25';
    };
}
export class PublicationRetrievalPolicyError extends Error {
    readonly status = 422;
    readonly code = 'INVALID_PUBLICATION_RETRIEVAL_POLICY';
    constructor() { super('Invalid or unsupported publication retrieval policy.'); this.name = 'PublicationRetrievalPolicyError'; }
}
export class PublicationLexicalProfileUnavailableError extends Error {
    readonly status = 422;
    readonly code = 'PUBLICATION_LEXICAL_PROFILE_UNAVAILABLE';
    constructor() { super('Publication Chinese lexical profile is unavailable; build a new generation.'); this.name = 'PublicationLexicalProfileUnavailableError'; }
}
function object(value: unknown, keys: string[]): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key)))
        throw new PublicationRetrievalPolicyError();
    return value as Record<string, unknown>;
}
function number(value: unknown, min: number, max: number, integer = false): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || integer && !Number.isSafeInteger(value))
        throw new PublicationRetrievalPolicyError();
    return value;
}
export function parsePublicationRetrievalPolicy(value: unknown, topK: number): PublicationRetrievalPolicy {
    number(topK, 1, 100, true);
    const input = object(value === undefined ? {} : value, ['denseCandidateK', 'lexicalCandidateK', 'fusion', 'threshold', 'lexicalProfile']);
    const rawFusion = object(input.fusion === undefined ? { mode: 'rrf' } : input.fusion, ['mode', 'rankConstant', 'semanticWeight', 'keywordWeight']);
    let fusion: PublicationRetrievalPolicy['fusion'];
    if (rawFusion.mode === 'rrf' && rawFusion.semanticWeight === undefined && rawFusion.keywordWeight === undefined) {
        fusion = { mode: 'rrf', rankConstant: number(rawFusion.rankConstant === undefined ? 60 : rawFusion.rankConstant, 1, 1000, true) };
    }
    else if (rawFusion.mode === 'weighted' && rawFusion.rankConstant === undefined) {
        const semanticWeight = number(rawFusion.semanticWeight, 0, 1), keywordWeight = number(rawFusion.keywordWeight, 0, 1);
        if (Math.abs(semanticWeight + keywordWeight - 1) > 1e-9)
            throw new PublicationRetrievalPolicyError();
        fusion = { mode: 'weighted', semanticWeight, keywordWeight };
    }
    else
        throw new PublicationRetrievalPolicyError();
    let threshold: PublicationRetrievalPolicy['threshold'];
    if (input.threshold !== undefined) {
        const raw = object(input.threshold, ['stage', 'value']);
        // The execution service must bind rerank thresholds to an enabled model.
        if (raw.stage !== 'dense' && raw.stage !== 'rerank')
            throw new PublicationRetrievalPolicyError();
        threshold = { stage: raw.stage, value: raw.stage === 'dense' ? number(raw.value, -1, 1)
            : number(raw.value, -Number.MAX_VALUE, Number.MAX_VALUE) };
    }
    const lexicalProfile = input.lexicalProfile === undefined ? 'cjk' : input.lexicalProfile;
    if (lexicalProfile !== 'cjk' && lexicalProfile !== 'cjk-smartcn')
        throw new PublicationRetrievalPolicyError();
    return { denseCandidateK: number(input.denseCandidateK === undefined ? topK : input.denseCandidateK, topK, 100, true),
        lexicalCandidateK: number(input.lexicalCandidateK === undefined ? topK : input.lexicalCandidateK, topK, 100, true), lexicalProfile, fusion,
        ...(threshold ? { threshold } : {}) };
}
export function resolvePublicationRetrievalPolicy(env: Record<string, string | undefined>, topK: number): PublicationRetrievalPolicy | undefined {
    const text = env.RAG_PUBLICATION_RETRIEVAL_POLICY;
    if (text === undefined)
        return undefined;
    if (text.length > 4096)
        throw new PublicationRetrievalPolicyError();
    let value: unknown;
    try {
        value = JSON.parse(text);
    }
    catch {
        throw new PublicationRetrievalPolicyError();
    }
    return parsePublicationRetrievalPolicy(value, topK);
}
type Results = readonly {
    documentId: string;
    generation: string;
    dense: readonly {
        id: string;
        score?: number;
    }[];
    lexical: readonly {
        score?: number;
        document: {
            chunk_id: string;
        };
    }[];
}[];
type GlobalLexical = readonly {
    score?: number;
    document: {
        document_id: string;
        publication_generation: string;
        chunk_id: string;
    };
}[];
/** Raw cosine gates dense admission; lexical matches remain independent evidence.
 * Weighted fusion uses positive cosine and corpus-candidate max-normalized BM25,
 * so its output has no absolute similarity-threshold interpretation. */
export function rankConfiguredPublicationCandidates(results: Results, topK: number, strategy: 'semantic' | 'keyword' | 'hybrid', globalLexical: GlobalLexical | undefined, policyInput: PublicationRetrievalPolicy, selectionLimit = topK): PublicationRank[] {
    return rankConfiguredPublicationCandidateStages(results, topK, strategy, globalLexical, policyInput, selectionLimit).ranking;
}

/** Stage observations use the exact arrays that drive ranking; they never rerun retrieval. */
export function rankConfiguredPublicationCandidateStages(results: Results, topK: number, strategy: 'semantic' | 'keyword' | 'hybrid', globalLexical: GlobalLexical | undefined, policyInput: PublicationRetrievalPolicy, selectionLimit = topK): { ranking: PublicationRank[]; candidateStages: PublicationCandidateStage[] } {
    const {ranking,candidateStages}=rankPublicationCandidateStages(results,topK,strategy,globalLexical,policyInput,selectionLimit,100);
    return {ranking,candidateStages};
}

/** Trusted shared-reader admission pool only. The request-facing policy keeps
 * its 100-hit contract; canonical verification has its own 256-row ceiling. */
export function rankCorpusPublicationCandidateStages(results: Results, topK: number, strategy: 'semantic' | 'keyword' | 'hybrid', globalLexical: GlobalLexical | undefined, policyInput: PublicationRetrievalPolicy, selectionLimit = 256): { ranking: PublicationRank[]; candidateStages: PublicationCandidateStage[]; poolExhausted:boolean } {
    const {ranking,candidateStages,eligibleCount}=rankPublicationCandidateStages(results,topK,strategy,globalLexical,policyInput,selectionLimit,256);
    return {ranking,candidateStages,poolExhausted:eligibleCount<=selectionLimit};
}
function rankPublicationCandidateStages(results:Results,topK:number,strategy:'semantic'|'keyword'|'hybrid',globalLexical:GlobalLexical|undefined,policyInput:PublicationRetrievalPolicy,selectionLimit:number,maxSelectionLimit:number):{ranking:PublicationRank[];candidateStages:PublicationCandidateStage[];eligibleCount:number} {
    const policy = parsePublicationRetrievalPolicy(policyInput, topK);
    number(selectionLimit, topK, maxSelectionLimit, true);
    if (!['semantic', 'keyword', 'hybrid'].includes(strategy))
        throw new PublicationRetrievalPolicyError();
    if (results.length > 1 && strategy !== 'semantic' && results.some(r => r.lexical.length) && !globalLexical)
        throw new Error('Publication ranking requires global lexical scores.');
    const denseBeforeGate = strategy === 'keyword' ? [] : results.flatMap(r => r.dense.map(item => ({ documentId: r.documentId, generation: r.generation, chunkId: item.id,
        score: number(item.score, -1.000001, 1.000001) })))
        .sort((a, b) => b.score - a.score || a.documentId.localeCompare(b.documentId) || a.chunkId.localeCompare(b.chunkId));
    const dense = denseBeforeGate.filter(item => policy.threshold?.stage !== 'dense' || item.score >= policy.threshold.value);
    const lexical = strategy === 'semantic' ? [] : globalLexical
        ? globalLexical.map(hit => ({ documentId: hit.document.document_id, generation: hit.document.publication_generation, chunkId: hit.document.chunk_id, score: hit.score }))
        : results.flatMap(r => r.lexical.map(hit => ({ documentId: r.documentId, generation: r.generation, chunkId: hit.document.chunk_id, score: hit.score })));
    const maxLexicalScore = lexical.reduce((max, item) => Math.max(max, number(item.score, 0, Number.MAX_VALUE)), 0);
    const allowed = new Set(results.flatMap(r => [...r.dense.map(i => i.id), ...r.lexical.map(i => i.document.chunk_id)]
        .map(chunkId => JSON.stringify([r.documentId, r.generation, chunkId]))));
    const entries = new Map<string, PublicationRank>();
    const add = (item: {
        documentId: string;
        generation: string;
        chunkId: string;
        score?: number;
    }, index: number, source: 'dense' | 'lexical') => {
        const key = JSON.stringify([item.documentId, item.generation, item.chunkId]);
        if (!item.chunkId || !allowed.has(key))
            throw new Error('Invalid publication candidate identity.');
        const entry = entries.get(key) ?? { documentId: item.documentId, generation: item.generation, chunkId: item.chunkId, score: 0,
            stages: { denseScore: null, lexicalScore: null, fusionScore: 0, scoreKind: strategy === 'semantic' ? 'cosine' : strategy === 'keyword' ? 'bm25' : policy.fusion.mode } };
        const field = source === 'dense' ? 'denseRank' : 'lexicalRank';
        if (entry[field] !== undefined)
            throw new Error('Duplicate publication candidate.');
        entry[field] = index + 1;
        const rawScore = item.score!;
        if (source === 'dense')
            entry.stages!.denseScore = rawScore;
        else
            entry.stages!.lexicalScore = rawScore;
        entry.score += strategy !== 'hybrid' ? rawScore : policy.fusion.mode === 'rrf' ? 1 / (policy.fusion.rankConstant + index + 1)
            : source === 'dense' ? policy.fusion.semanticWeight * Math.min(1, Math.max(0, rawScore))
                : policy.fusion.keywordWeight * (maxLexicalScore ? rawScore / maxLexicalScore : 0);
        entry.stages!.fusionScore = entry.score;
        entries.set(key, entry);
    };
    dense.forEach((item, index) => add(item, index, 'dense'));
    lexical.forEach((item, index) => add(item, index, 'lexical'));
    const sorted = [...entries.values()].sort((a, b) => b.score - a.score || a.documentId.localeCompare(b.documentId) || a.chunkId.localeCompare(b.chunkId));
    const eligible = sorted.filter(entry => strategy !== 'hybrid' || policy.fusion.mode !== 'weighted' || entry.score > 0);
    const ranking = eligible.slice(0, selectionLimit);
    const retained = new Set(ranking);
    const candidateStages = [
        createPublicationCandidateStage('dense', strategy === 'keyword' ? 'disabled' : denseBeforeGate.length ? 'completed' : 'empty', 'cosine',
            denseBeforeGate.map(item => ({ ...item, documentVersion: null, decision: policy.threshold?.stage === 'dense' && item.score < policy.threshold.value ? 'threshold' : 'retained' }))),
        createPublicationCandidateStage('lexical', strategy === 'semantic' ? 'disabled' : lexical.length ? 'completed' : 'empty', 'bm25',
            lexical.map(item => ({ ...item, documentVersion: null, score: item.score!, decision: 'retained' }))),
        createPublicationCandidateStage('fusion', sorted.length ? 'completed' : 'empty', strategy === 'semantic' ? 'cosine' : strategy === 'keyword' ? 'bm25' : policy.fusion.mode,
            sorted.map(item => ({ documentId: item.documentId, documentVersion: null, generation: item.generation, chunkId: item.chunkId, score: item.score,
                decision: retained.has(item) ? 'retained' : strategy === 'hybrid' && policy.fusion.mode === 'weighted' && item.score <= 0 ? 'zero-weight' : 'top-k' }))),
    ];
    return { ranking, candidateStages,eligibleCount:eligible.length };
}
