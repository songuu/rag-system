import { createHash } from 'node:crypto';
import type { DocumentBlock, ParsedDocumentV2 } from './layout-parser';
import { parseChunkSourceMap, parseSourcePreprocessingFlags, SOURCE_MAP_LIMITS,
  type PreprocessingFlags, type SourceMapSpan, type ChunkSourceMap } from './source-map-contract';
export type { PreprocessingFlags, SourceMapSpan, ChunkSourceMap } from './source-map-contract';

export interface PreprocessedSource {
  readonly enabled: boolean; readonly parsed: ParsedDocumentV2; readonly flags: Readonly<PreprocessingFlags>;
  readonly originalTextHash: string; readonly processedTextHash: string; readonly recipeDigest: string;
  readonly originalTextLength: number; readonly processedTextLength: number;
  readonly spans: readonly SourceMapSpan[];
}
type ErrorCode = 'SOURCE_PREPROCESSING_INVALID' | 'SOURCE_PREPROCESSING_EMPTY' | 'SOURCE_PREPROCESSING_BUDGET' | 'SOURCE_PROJECTION_INVALID';
export class SourcePreprocessingError extends Error {
  readonly status = 422;
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code === 'SOURCE_PREPROCESSING_EMPTY' ? 'Preprocessing left no usable document text.'
      : code === 'SOURCE_PREPROCESSING_BUDGET' ? 'Source preprocessing exceeds its mapping budget.'
        : code === 'SOURCE_PROJECTION_INVALID' ? 'The source projection is invalid.' : 'The parsed source or preprocessing recipe is invalid.');
    this.name = 'SourcePreprocessingError'; this.code = code;
  }
}
const MAX_TEXT = SOURCE_MAP_LIMITS.maxTextLength, MAX_GLOBAL_SPANS = 65_536, MAX_CHUNK_SPANS = SOURCE_MAP_LIMITS.maxChunkSpans;
const VERSION = 'source-map/v1';
const generated = new WeakMap<PreprocessedSource, string>();
const hash = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');
const recipeHash = (flags: PreprocessingFlags) => hash(JSON.stringify(['source-preprocessing/v1', flags.normalizeWhitespace, flags.removeUrls, flags.removeEmails]));
interface Transformation { text: string; spans: SourceMapSpan[] }
interface Edit { start: number; end: number; replacement: string }

/** UTF-16 coordinates remain tied to the original parsed text; no raw copy enters persisted metadata. */
export function preprocessParsedSource(parsed: ParsedDocumentV2, flags: PreprocessingFlags): PreprocessedSource {
  const recipe = checkedFlags(flags); validateParsed(parsed);
  const enabled = Object.values(recipe).some(Boolean);
  const transformed = transform(parsed.content, recipe);
  if (!transformed.text.trim()) throw new SourcePreprocessingError('SOURCE_PREPROCESSING_EMPTY');
  const document = enabled ? projectBlocks(parsed, transformed, recipe) : parsed;
  const result: PreprocessedSource = Object.freeze({ enabled, parsed: document, flags: Object.freeze(recipe),
    originalTextHash: hash(parsed.content), processedTextHash: hash(transformed.text), recipeDigest: recipeHash(recipe),
    originalTextLength: parsed.content.length, processedTextLength: transformed.text.length,
    spans: Object.freeze(transformed.spans.map(span => Object.freeze(span))) });
  generated.set(result, parsed.content);
  return result;
}

/** Labels use the same removal/normalization rules, without imposing body non-emptiness. */
export function preprocessTextField(value: string, flags: PreprocessingFlags): string {
  if (typeof value !== 'string' || value.length > MAX_TEXT) throw invalid();
  return transform(value, checkedFlags(flags)).text;
}

export function projectProcessedRange(result: PreprocessedSource, start: number, end: number): {
  startOffset: number; endOffset: number; sourceMap: ChunkSourceMap;
} {
  if (!generated.has(result)) throw projectionInvalid();
  range(start, end, result.processedTextLength);
  const spans = sliceSpans(result.spans, start, end, MAX_CHUNK_SPANS);
  if (!spans.length) throw projectionInvalid();
  const startOffset = spans[0].sourceStart, endOffset = spans[spans.length - 1].sourceEnd;
  const sourceMap: ChunkSourceMap = Object.freeze({ version: VERSION, flags: result.flags, recipeDigest: result.recipeDigest,
    originalTextHash: result.originalTextHash, processedTextHash: result.processedTextHash,
    originalTextLength: result.originalTextLength, processedTextLength: result.processedTextLength,
    processedStartOffset: start, processedEndOffset: end, sourceStartOffset: startOffset, sourceEndOffset: endOffset,
    spans: Object.freeze(spans.map(span => Object.freeze(span))) });
  return { startOffset, endOffset, sourceMap };
}

/** Convert an authorized immutable chunk's local selection to the original parsed span. */
export function mapProcessedSelection(value: unknown, start: number, end: number): { startOffset: number; endOffset: number } {
  const map = checkedChunkMap(value);
  range(start, end, map.processedEndOffset - map.processedStartOffset);
  const spans = sliceSpans(map.spans, start, end, MAX_CHUNK_SPANS);
  if (!spans.length) throw projectionInvalid();
  return { startOffset: spans[0].sourceStart, endOffset: spans[spans.length - 1].sourceEnd };
}

/** Cached helper results are immutable and provenance-bound; arbitrary supplied results are recomputed. */
export function validatePreparedProjection(rawCanonicalText: string, chunk: {
  content: string; metadata: { startOffset?: unknown; endOffset?: unknown; sourceMap?: unknown };
}, flags: PreprocessingFlags, cached?: PreprocessedSource): void {
  if (typeof rawCanonicalText !== 'string' || rawCanonicalText.length > MAX_TEXT || !chunk || typeof chunk.content !== 'string' || !chunk.metadata) throw projectionInvalid();
  const recipe = checkedFlags(flags), map = checkedChunkMap(chunk.metadata.sourceMap);
  if (map.recipeDigest !== recipeHash(recipe)) throw projectionInvalid();
  let result = cached;
  if (!result || generated.get(result) !== rawCanonicalText || result.recipeDigest !== map.recipeDigest
    || !result.enabled && result.parsed.content !== rawCanonicalText) {
    result = preprocessParsedSource({ parserId: 'projection-verification', parserVersion: '1', content: rawCanonicalText,
      blocks: [{ blockType: 'text', text: rawCanonicalText, headingPath: [], sourceStartOffset: 0, sourceEndOffset: rawCanonicalText.length }] }, recipe);
  }
  const expected = projectProcessedRange(result, map.processedStartOffset, map.processedEndOffset);
  if (result.parsed.content.slice(map.processedStartOffset, map.processedEndOffset) !== chunk.content
    || chunk.metadata.startOffset !== expected.startOffset || chunk.metadata.endOffset !== expected.endOffset
    || JSON.stringify(map) !== JSON.stringify(expected.sourceMap)) throw projectionInvalid();
}

function transform(text: string, flags: PreprocessingFlags): Transformation {
  let current: Transformation = { text, spans: text.length ? [{ outputStart: 0, outputEnd: text.length, sourceStart: 0, sourceEnd: text.length, kind: 'copy' }] : [] };
  if (flags.removeUrls) {
    const edits: Edit[] = [];
    const urls = /(?:(?:https?|ftps?|file):\/\/|www\.|mailto:)[^\s<>"'\x60，。！？；：）】》、“”‘’]+/giu;
    for (const match of current.text.matchAll(urls)) {
      const token = match[0].replace(/[.,;:!?)\]}，。！？；：）】》、]+$/u, '');
      if (token) pushEdit(edits, { start: match.index!, end: match.index! + token.length, replacement: ' ' });
    }
    current = applyEdits(current, edits);
  }
  if (flags.removeEmails) current = applyEdits(current, emailEdits(current.text));
  if (flags.normalizeWhitespace) {
    const edits: Edit[] = [];
    // Preserve line/paragraph/page boundaries. CRLF is one newline, while horizontal runs become one space.
    for (const match of current.text.matchAll(/\r\n?|[^\S\r\n\f\u2028\u2029]+/gu)) {
      const replacement = match[0].startsWith('\r') ? '\n' : ' ';
      if (match[0] !== replacement) pushEdit(edits, { start: match.index!, end: match.index! + match[0].length, replacement });
    }
    current = applyEdits(current, edits);
  }
  return current;
}

function emailEdits(text: string): Edit[] {
  const edits: Edit[] = [];
  const localCharacter = /[A-Za-z0-9.!#$%&'*+/=?^_\x60{|}~-]/;
  const domainCharacter = /[A-Za-z0-9.-]/;
  const local = /^[A-Za-z0-9!#$%&'*+/=?^_\x60{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_\x60{|}~-]+)*$/;
  const domain = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
  let previousEnd = 0;
  // Bound each candidate around '@'; a greedy unanchored email regex is quadratic on long non-email text.
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let start = at, end = at + 1;
    while (start > previousEnd && at - start <= 64 && localCharacter.test(text[start - 1])) start--;
    while (end < text.length && end - at <= 254 && domainCharacter.test(text[end])) end++;
    while (text[end - 1] === '.') end--;
    if (at - start < 1 || at - start > 64 || end - at - 1 > 253 || !local.test(text.slice(start, at)) || !domain.test(text.slice(at + 1, end))) continue;
    if (start > 0 && localCharacter.test(text[start - 1]) || end < text.length && domainCharacter.test(text[end]) && text[end] !== '.') continue;
    pushEdit(edits, { start, end, replacement: ' ' }); previousEnd = end;
  }
  return edits;
}

function applyEdits(current: Transformation, edits: readonly Edit[]): Transformation {
  if (!edits.length) return current;
  const parts: string[] = [], spans: SourceMapSpan[] = [];
  let cursor = 0, output = 0, mapCursor = 0;
  const copy = (start: number, end: number) => {
    if (end <= start) return;
    parts.push(current.text.slice(start, end));
    while (mapCursor < current.spans.length && current.spans[mapCursor].outputEnd <= start) mapCursor++;
    for (let i = mapCursor; i < current.spans.length && current.spans[i].outputStart < end; i++) {
      const span = current.spans[i], left = Math.max(start, span.outputStart), right = Math.min(end, span.outputEnd);
      appendSpan(spans, { outputStart: output + left - start, outputEnd: output + right - start,
        sourceStart: span.kind === 'copy' ? span.sourceStart + left - span.outputStart : span.sourceStart,
        sourceEnd: span.kind === 'copy' ? span.sourceStart + right - span.outputStart : span.sourceEnd, kind: span.kind }, MAX_GLOBAL_SPANS);
    }
    output += end - start;
  };
  for (const edit of edits) {
    copy(cursor, edit.start);
    while (mapCursor < current.spans.length && current.spans[mapCursor].outputEnd <= edit.start) mapCursor++;
    let last = mapCursor;
    while (last + 1 < current.spans.length && current.spans[last + 1].outputStart < edit.end) last++;
    const firstSpan = current.spans[mapCursor], lastSpan = current.spans[last];
    if (!firstSpan || !lastSpan || edit.start < cursor || edit.end <= edit.start) throw invalid();
    parts.push(edit.replacement);
    appendSpan(spans, { outputStart: output, outputEnd: output + 1,
      sourceStart: firstSpan.kind === 'copy' ? firstSpan.sourceStart + edit.start - firstSpan.outputStart : firstSpan.sourceStart,
      sourceEnd: lastSpan.kind === 'copy' ? lastSpan.sourceStart + edit.end - lastSpan.outputStart : lastSpan.sourceEnd,
      kind: 'replacement' }, MAX_GLOBAL_SPANS);
    output++; cursor = edit.end; mapCursor = last;
  }
  copy(cursor, current.text.length);
  return { text: parts.join(''), spans };
}

function projectBlocks(raw: ParsedDocumentV2, transformed: Transformation, flags: PreprocessingFlags): ParsedDocumentV2 {
  const blocks: DocumentBlock[] = []; let cursor = 0;
  for (const block of raw.blocks) {
    while (cursor < transformed.spans.length && transformed.spans[cursor].sourceEnd <= block.sourceStartOffset) cursor++;
    let start: number | undefined, end: number | undefined;
    for (let i = cursor; i < transformed.spans.length && transformed.spans[i].sourceStart < block.sourceEndOffset; i++) {
      const span = transformed.spans[i];
      if (span.kind === 'replacement' && (span.sourceStart < block.sourceStartOffset || span.sourceEnd > block.sourceEndOffset)) continue;
      const left = span.kind === 'copy' ? span.outputStart + Math.max(0, block.sourceStartOffset - span.sourceStart) : span.outputStart;
      const right = span.kind === 'copy' ? span.outputEnd - Math.max(0, span.sourceEnd - block.sourceEndOffset) : span.outputEnd;
      start ??= left; end = right;
    }
    if (start === undefined || end === undefined || !transformed.text.slice(start, end).trim()) continue;
    const headingPath = block.headingPath.map(value => preprocessTextField(value, flags)).filter(value => value.trim());
    const header = block.tableHeader === undefined ? undefined : preprocessTextField(block.tableHeader, flags);
    blocks.push(Object.freeze({ blockType: block.blockType, text: transformed.text.slice(start, end), headingPath: Object.freeze(headingPath),
      sourceStartOffset: start, sourceEndOffset: end,
      ...(block.pageNumber === undefined ? {} : { pageNumber: block.pageNumber }),
      ...(block.boundingBox ? { boundingBox: Object.freeze([block.boundingBox[0],block.boundingBox[1],block.boundingBox[2],block.boundingBox[3]] as const) } : {}),
      ...(block.coordinateOrigin ? { coordinateOrigin: block.coordinateOrigin } : {}),
      ...(block.pageSize ? { pageSize: Object.freeze([block.pageSize[0],block.pageSize[1]] as const) } : {}),
      ...(header?.trim() ? { tableHeader: header } : {}) }));
  }
  const parsed = { parserId: raw.parserId, parserVersion: raw.parserVersion, content: transformed.text, blocks: Object.freeze(blocks),
    ...(raw.pageCount === undefined ? {} : { pageCount: raw.pageCount }) };
  validateParsed(parsed);
  return Object.freeze(parsed);
}

function sliceSpans(spans: readonly SourceMapSpan[], start: number, end: number, budget: number): SourceMapSpan[] {
  const projected: SourceMapSpan[] = [];
  let low=0,high=spans.length;
  while(low<high){const middle=(low+high)>>>1;if(spans[middle].outputEnd<=start)low=middle+1;else high=middle;}
  for (let index=low;index<spans.length;index++) {
    const span=spans[index];
    if (span.outputStart >= end) break;
    const left = Math.max(start, span.outputStart), right = Math.min(end, span.outputEnd);
    appendSpan(projected, { outputStart: left - start, outputEnd: right - start,
      sourceStart: span.kind === 'copy' ? span.sourceStart + left - span.outputStart : span.sourceStart,
      sourceEnd: span.kind === 'copy' ? span.sourceStart + right - span.outputStart : span.sourceEnd, kind: span.kind }, budget);
  }
  return projected;
}
function appendSpan(spans: SourceMapSpan[], span: SourceMapSpan, budget: number): void {
  const last = spans[spans.length - 1];
  if (last?.kind === 'copy' && span.kind === 'copy' && last.outputEnd === span.outputStart && last.sourceEnd === span.sourceStart) {
    spans[spans.length - 1] = { ...last, outputEnd: span.outputEnd, sourceEnd: span.sourceEnd };
  } else { if (spans.length >= budget) throw new SourcePreprocessingError('SOURCE_PREPROCESSING_BUDGET'); spans.push(span); }
}
function pushEdit(edits: Edit[], edit: Edit): void {
  if (edits.length >= MAX_GLOBAL_SPANS) throw new SourcePreprocessingError('SOURCE_PREPROCESSING_BUDGET'); edits.push(edit);
}

function checkedChunkMap(value: unknown): ChunkSourceMap {
  let map: ChunkSourceMap;
  try { map = parseChunkSourceMap(value); } catch { throw projectionInvalid(); }
  if (map.recipeDigest !== recipeHash(map.flags)) throw projectionInvalid();
  return map;
}
function checkedFlags(value: unknown): PreprocessingFlags {
  try { return parseSourcePreprocessingFlags(value); } catch { throw invalid(); }
}
function validateParsed(parsed: ParsedDocumentV2): void {
  if (!parsed || typeof parsed.content !== 'string' || parsed.content.length > MAX_TEXT || typeof parsed.parserId !== 'string' || !parsed.parserId
    || typeof parsed.parserVersion !== 'string' || !parsed.parserVersion || !Array.isArray(parsed.blocks) || !parsed.blocks.length || parsed.blocks.length > 10_000) throw invalid();
  if (!parsed.content.trim()) throw new SourcePreprocessingError('SOURCE_PREPROCESSING_EMPTY');
  let previous = 0;
  for (const block of parsed.blocks) {
    if (!block || !integer(block.sourceStartOffset, previous, parsed.content.length) || !integer(block.sourceEndOffset, block.sourceStartOffset + 1, parsed.content.length)
      || block.text !== parsed.content.slice(block.sourceStartOffset, block.sourceEndOffset) || parsed.content.slice(previous, block.sourceStartOffset).trim()
      || !Array.isArray(block.headingPath) || block.headingPath.some((value: unknown) => typeof value !== 'string')
      || block.tableHeader !== undefined && typeof block.tableHeader !== 'string') throw invalid();
    previous = block.sourceEndOffset;
  }
  if (parsed.content.slice(previous).trim()) throw invalid();
}
function integer(value: unknown, min: number, max: number): value is number { return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max; }
function range(start: unknown, end: unknown, length: number): void {
  if (!integer(start, 0, length) || !integer(end, (start as number) + 1, length)) throw projectionInvalid();
}
function invalid() { return new SourcePreprocessingError('SOURCE_PREPROCESSING_INVALID'); }
function projectionInvalid() { return new SourcePreprocessingError('SOURCE_PROJECTION_INVALID'); }
