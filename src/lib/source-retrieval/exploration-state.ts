import { sha256, type SourceStopReason } from './contracts';

export interface ExplorationState {
  readonly version: 'progressive-source-exploration/v1';
  readonly tenantId: string;
  readonly corpusId: string;
  readonly actorId: string;
  readonly conversationId: string;
  readonly turnRevision: number;
  readonly discoveryEpoch: string;
  readonly readDocumentIds: readonly string[];
  readonly readRanges: readonly Readonly<{ documentId: string; startOffset: number; endOffset: number; sourceTextHash: string }>[];
  readonly unresolved: readonly string[];
  readonly lastStopReason: SourceStopReason | null;
}

export function createExplorationState(input: {
  tenantId: string; corpusId: string; actorId: string; conversationId: string; discoveryEpoch: string;
}): ExplorationState {
  return Object.freeze({ version: 'progressive-source-exploration/v1', ...input, turnRevision: 0,
    readDocumentIds: Object.freeze([]), readRanges: Object.freeze([]), unresolved: Object.freeze([]), lastStopReason: null });
}

export function advanceExplorationState(state: ExplorationState, input: {
  expectedTurnRevision: number;
  discoveryEpoch: string;
  readDocumentIds: readonly string[];
  readRanges: readonly Readonly<{ documentId: string; startOffset: number; endOffset: number; sourceTextHash: string }>[];
  unresolved: readonly string[];
  stopReason: SourceStopReason;
}): ExplorationState {
  if (!Number.isSafeInteger(input.expectedTurnRevision) || input.expectedTurnRevision !== state.turnRevision) throw new Error('EXPLORATION_CONFLICT');
  if (input.discoveryEpoch !== state.discoveryEpoch) throw new Error('SOURCE_EPOCH_CHANGED');
  const readDocumentIds = [...new Set([...state.readDocumentIds, ...input.readDocumentIds])].slice(-24);
  const readRanges = [...state.readRanges, ...input.readRanges].slice(-48);
  const unresolved = [...new Set(input.unresolved.filter(value => value.trim()))].slice(0, 12);
  return Object.freeze({ ...state, turnRevision: state.turnRevision + 1, readDocumentIds: Object.freeze(readDocumentIds),
    readRanges: Object.freeze(readRanges.map(value => Object.freeze({ ...value }))), unresolved: Object.freeze(unresolved),
    lastStopReason: input.stopReason });
}

export function explorationDigest(state: ExplorationState): string { return sha256(JSON.stringify(state)); }
