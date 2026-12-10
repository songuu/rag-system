/** Browser-safe projection metadata. Hash authority and source reconstruction remain server responsibilities. */
export interface PreprocessingFlags { normalizeWhitespace: boolean; removeUrls: boolean; removeEmails: boolean }
export interface SourceMapSpan {
  readonly outputStart: number; readonly outputEnd: number;
  readonly sourceStart: number; readonly sourceEnd: number;
  readonly kind: 'copy' | 'replacement';
}
export interface ChunkSourceMap {
  readonly version: 'source-map/v1'; readonly flags: Readonly<PreprocessingFlags>; readonly recipeDigest: string;
  readonly originalTextHash: string; readonly processedTextHash: string;
  readonly originalTextLength: number; readonly processedTextLength: number;
  readonly processedStartOffset: number; readonly processedEndOffset: number;
  readonly sourceStartOffset: number; readonly sourceEndOffset: number;
  readonly spans: readonly SourceMapSpan[];
}
export const SOURCE_MAP_LIMITS = Object.freeze({ maxTextLength: 2_000_000, maxChunkSpans: 4096 });
export class SourceMapContractError extends Error {
  readonly code = 'SOURCE_PROJECTION_INVALID';
  readonly status = 422;
  constructor() { super('The source projection is invalid.'); this.name = 'SourceMapContractError'; }
}
const DIGEST = /^sha256:[a-f0-9]{64}$/;

export function parseSourcePreprocessingFlags(value: unknown): PreprocessingFlags {
  const flags = record(value, ['normalizeWhitespace','removeUrls','removeEmails']);
  if (Object.values(flags).some(value => typeof value !== 'boolean')) throw invalid();
  return { normalizeWhitespace: flags.normalizeWhitespace as boolean, removeUrls: flags.removeUrls as boolean, removeEmails: flags.removeEmails as boolean };
}

/** Validate bounded numeric metadata without trusting a claimed recipe hash or executing property accessors. */
export function parseChunkSourceMap(value: unknown): ChunkSourceMap {
  const map = record(value, ['version','flags','recipeDigest','originalTextHash','processedTextHash','originalTextLength','processedTextLength',
    'processedStartOffset','processedEndOffset','sourceStartOffset','sourceEndOffset','spans']);
  const flags = parseSourcePreprocessingFlags(map.flags);
  if (map.version !== 'source-map/v1'
    || typeof map.recipeDigest !== 'string' || !DIGEST.test(map.recipeDigest)
    || typeof map.originalTextHash !== 'string' || !DIGEST.test(map.originalTextHash)
    || typeof map.processedTextHash !== 'string' || !DIGEST.test(map.processedTextHash)
    || !integer(map.originalTextLength, 1, SOURCE_MAP_LIMITS.maxTextLength)
    || !integer(map.processedTextLength, 1, map.originalTextLength as number)
    || !Array.isArray(map.spans) || !map.spans.length || map.spans.length > SOURCE_MAP_LIMITS.maxChunkSpans) throw invalid();
  range(map.processedStartOffset, map.processedEndOffset, map.processedTextLength as number);
  range(map.sourceStartOffset, map.sourceEndOffset, map.originalTextLength as number);
  const length = (map.processedEndOffset as number) - (map.processedStartOffset as number);
  const spans: SourceMapSpan[] = []; let output = 0, source = 0;
  for (const entry of map.spans) {
    const span = record(entry, ['outputStart','outputEnd','sourceStart','sourceEnd','kind']);
    range(span.outputStart, span.outputEnd, length);
    range(span.sourceStart, span.sourceEnd, map.originalTextLength as number);
    if (span.outputStart !== output || (span.sourceStart as number) < source || span.kind !== 'copy' && span.kind !== 'replacement'
      || span.kind === 'copy' && (span.outputEnd as number) - (span.outputStart as number) !== (span.sourceEnd as number) - (span.sourceStart as number)
      || span.kind === 'replacement' && (span.outputEnd as number) - (span.outputStart as number) !== 1) throw invalid();
    output = span.outputEnd as number; source = span.sourceEnd as number;
    spans.push({ outputStart: span.outputStart as number, outputEnd: span.outputEnd as number, sourceStart: span.sourceStart as number,
      sourceEnd: span.sourceEnd as number, kind: span.kind as SourceMapSpan['kind'] });
  }
  if (output !== length || spans[0].sourceStart !== map.sourceStartOffset || spans[spans.length - 1].sourceEnd !== map.sourceEndOffset) throw invalid();
  if (!Object.values(flags).some(Boolean) && (map.originalTextHash !== map.processedTextHash
    || map.originalTextLength !== map.processedTextLength || map.sourceStartOffset !== map.processedStartOffset
    || map.sourceEndOffset !== map.processedEndOffset || spans.some(span => span.kind !== 'copy'))) throw invalid();
  return { version: 'source-map/v1', flags, recipeDigest: map.recipeDigest, originalTextHash: map.originalTextHash,
    processedTextHash: map.processedTextHash, originalTextLength: map.originalTextLength as number, processedTextLength: map.processedTextLength as number,
    processedStartOffset: map.processedStartOffset as number, processedEndOffset: map.processedEndOffset as number,
    sourceStartOffset: map.sourceStartOffset as number, sourceEndOffset: map.sourceEndOffset as number, spans };
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getOwnPropertySymbols(value).length) throw invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value), names = Object.keys(descriptors);
  if (names.length !== keys.length || names.some(key => !keys.includes(key) || !descriptors[key].enumerable
    || !Object.hasOwn(descriptors[key], 'value'))) throw invalid();
  return Object.fromEntries(names.map(key => [key, descriptors[key].value]));
}
function integer(value: unknown, min: number, max: number): value is number { return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max; }
function range(start: unknown, end: unknown, length: number): void {
  if (!integer(start, 0, length) || !integer(end, (start as number) + 1, length)) throw invalid();
}
function invalid() { return new SourceMapContractError(); }
