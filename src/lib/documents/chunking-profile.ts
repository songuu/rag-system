import type { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import splitterPackage from '@langchain/textsplitters/package.json' with { type: 'json' };
import { parsedTextHash, type ParsedDocumentV2 } from './layout-parser';
import { PublicationTextSplitter, splitSeparatorFreeText } from './separator-free-chunking';
export type ChunkProfile = 'general' | 'heading' | 'table-row' | 'page' | 'one' | 'parent-child';
export interface ParentChildChunkRecipe {
    childSizeChars: number;
    childOverlapChars: number;
}
export interface ChunkingProfile {
    profile?: ChunkProfile;
    chunkSize?: number;
    chunkOverlap?: number;
    maxChunks?: number;
    separators?: readonly string[];
    parentChild?: ParentChildChunkRecipe;
}
export interface ParsedSourceChunk {
    content: string;
    startOffset: number;
    endOffset: number;
    pageNumber?: number;
    headingPath: readonly string[];
    tableHeader?: string;
    parentId?: string;
    childStartOffset?: number;
    childEndOffset?: number;
    childIndex?: number;
    embeddingContent?: string;
}
const DEFAULT_SEPARATORS = ['\n\n', '\n', '。', '！', '？', '.', '!', '?', '；', ';', ' ', ''];
/** Shared by preview and publication; content is always a canonical source slice. */
export async function chunkParsedDocument(document: ParsedDocumentV2, config: ChunkingProfile = {}) {
    const { profile = 'general', chunkSize = 500, chunkOverlap = 50, maxChunks = 1000 } = config;
    if (!['general', 'heading', 'table-row', 'page', 'one', 'parent-child'].includes(profile) || !Number.isSafeInteger(chunkSize) || chunkSize < 100 || chunkSize > 4000
        || !Number.isSafeInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap > chunkSize / 2
        || !Number.isSafeInteger(maxChunks) || maxChunks < 1 || maxChunks > 1000)
        throw new Error('Invalid chunk profile or budget.');
    const separators = effectiveSeparators(config.separators);
    const childRecipe = config.parentChild;
    if (profile === 'parent-child') {
        if (!childRecipe || typeof childRecipe !== 'object' || Array.isArray(childRecipe)
            || Object.keys(childRecipe).some(key => !['childSizeChars', 'childOverlapChars'].includes(key))
            || !Number.isSafeInteger(childRecipe.childSizeChars) || childRecipe.childSizeChars < 16 || childRecipe.childSizeChars > chunkSize
            || !Number.isSafeInteger(childRecipe.childOverlapChars) || childRecipe.childOverlapChars < 0 || childRecipe.childOverlapChars > childRecipe.childSizeChars / 2)
            throw new Error('Invalid parent-child chunk recipe.');
    } else if (childRecipe !== undefined) throw new Error('Invalid parent-child recipe for this chunk profile.');
    if (!document.content.trim() || document.content.length > 2000000 || !document.parserId || !document.parserVersion || !wellFormed(document.content))
        throw new Error('Invalid parsed document source.');
    let end = 0;
    for (const b of document.blocks) {
        if (!Number.isSafeInteger(b.sourceStartOffset) || !Number.isSafeInteger(b.sourceEndOffset) || b.sourceStartOffset < end
            || b.sourceEndOffset <= b.sourceStartOffset || b.sourceEndOffset > document.content.length
            || document.content.slice(b.sourceStartOffset, b.sourceEndOffset) !== b.text
            || document.content.slice(end, b.sourceStartOffset).trim()
            || insideSurrogate(document.content, b.sourceStartOffset) || insideSurrogate(document.content, b.sourceEndOffset))
            throw new Error('Invalid parsed block source offsets.');
        end = b.sourceEndOffset;
    }
    if (!document.blocks.length || document.content.slice(end).trim())
        throw new Error('Parsed blocks do not cover source.');
    const legacyRecipe = profile !== 'parent-child' && separators.length === DEFAULT_SEPARATORS.length
        && separators.every((separator, index) => separator === DEFAULT_SEPARATORS[index]);
    const configurationDigest = parsedTextHash(JSON.stringify(legacyRecipe
        ? ['chunk-profile/v1', splitterPackage.version, document.parserId, document.parserVersion, profile, chunkSize, chunkOverlap]
        : ['chunk-profile/v2', splitterPackage.version, document.parserId, document.parserVersion, profile, chunkSize, chunkOverlap, separators, childRecipe ?? null]));
    const sourceTextHash = parsedTextHash(document.content);
    const boundaries = [0];
    let previous = '';
    if (profile !== 'general' && profile !== 'one')
        for (const [index, block] of document.blocks.entries()) {
            const key = profile === 'parent-child' ? JSON.stringify([block.pageNumber ?? null, block.headingPath])
                : profile === 'page' ? JSON.stringify(block.pageNumber) : profile === 'heading' ? JSON.stringify(block.headingPath)
                : block.blockType === 'table' ? `row:${index}` : 'text';
            // Attach only separator gaps to the next block, preserving full source coverage.
            if (index && key !== previous)
                boundaries.push(document.blocks[index - 1].sourceEndOffset);
            previous = key;
        }
    boundaries.push(document.content.length);
    const splitter = new PublicationTextSplitter({ chunkSize, chunkOverlap, separators });
    const childSplitter = childRecipe ? new PublicationTextSplitter({
        chunkSize: childRecipe.childSizeChars, chunkOverlap: childRecipe.childOverlapChars, separators,
    }) : undefined;
    const chunks: ParsedSourceChunk[] = [];
    for (let i = 0; i < boundaries.length - 1; i++) {
        const start = boundaries[i], stop = boundaries[i + 1];
        const text = document.content.slice(start, stop);
        const ranges = await alignedRanges(text, splitter, chunkOverlap, profile === 'one');
        for (const range of ranges) {
            const content = text.slice(range.start, range.end);
            if (!content.trim() || Buffer.byteLength(content, 'utf8') > 65000)
                throw new Error('Chunk content or count budget exceeded.');
            const startOffset = start + range.start, endOffset = start + range.end;
            const block = document.blocks.find(b => b.sourceEndOffset > startOffset);
            const parent = { content, startOffset, endOffset, headingPath: block?.headingPath ?? [],
                ...(block?.pageNumber === undefined ? {} : { pageNumber: block.pageNumber }) };
            if (!childSplitter || !childRecipe) {
                if (chunks.length >= maxChunks) throw new Error('Chunk content or count budget exceeded.');
                chunks.push({ ...parent, ...(profile === 'table-row' && block?.tableHeader ? { tableHeader: block.tableHeader } : {}) });
                continue;
            }
            const parentId = 'parent-' + parsedTextHash(JSON.stringify(['parent-child/v1', configurationDigest, sourceTextHash, startOffset, endOffset])).slice(7);
            const childRanges = await alignedRanges(content, childSplitter, childRecipe.childOverlapChars);
            for (const [childIndex, child] of childRanges.entries()) {
                if (chunks.length >= maxChunks) throw new Error('Chunk content or count budget exceeded.');
                const embeddingContent = content.slice(child.start, child.end);
                if (!embeddingContent.trim() || Buffer.byteLength(embeddingContent, 'utf8') > 65000) throw new Error('Child chunk content budget exceeded.');
                const childStartOffset = startOffset + child.start, childEndOffset = startOffset + child.end;
                const childBlock = document.blocks.find(b => b.sourceEndOffset > childStartOffset);
                chunks.push({ ...parent, parentId, childStartOffset, childEndOffset, childIndex, embeddingContent,
                    ...(childBlock?.tableHeader ? { tableHeader: childBlock.tableHeader } : {}) });
            }
        }
    }
    const chunkHash = parsedTextHash(JSON.stringify([configurationDigest, sourceTextHash, chunks,
        document.blocks.map(b => [b.blockType, b.sourceStartOffset, b.sourceEndOffset, b.pageNumber ?? null, b.headingPath, b.boundingBox ?? null, b.coordinateOrigin ?? null, b.pageSize ?? null]),document.pageCount ?? null]));
    return { configurationDigest, sourceTextHash, chunkHash, chunks };
}

function effectiveSeparators(value: readonly string[] | undefined): string[] {
    if (value === undefined) return [...DEFAULT_SEPARATORS];
    if (!Array.isArray(value) || !value.length || value.length > 32 || new Set(value).size !== value.length
        || value.some(item => typeof item !== 'string' || item.length > 256 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item))) {
        throw new Error('Invalid chunk separators.');
    }
    // A final character fallback prevents a long separator-free paragraph from bypassing the size budget.
    return [...value.filter(item => item !== ''), ''];
}

async function alignedRanges(text: string, splitter: RecursiveCharacterTextSplitter, overlap: number, one = false) {
    const pieces = one ? [text] : splitSeparatorFreeText(text, {
        chunkSize: splitter.chunkSize, chunkOverlap: overlap, separators: splitter.separators,
    }) ?? await splitter.splitText(text);
    const ranges: { start: number; end: number }[] = [];
    let cursor = 0, covered = 0;
    for (const [index, piece] of pieces.entries()) {
        const found = text.indexOf(piece, cursor);
        if (found < 0) throw new Error('Chunk cannot align to source.');
        let start = found > covered ? covered : found;
        let end = index === pieces.length - 1 ? text.length : found + piece.length;
        // Source slices may overlap by a surrogate pair rather than manufacture an invalid code point.
        if (insideSurrogate(text, start)) start--;
        if (insideSurrogate(text, end)) end++;
        ranges.push({ start, end });
        cursor = Math.max(found + 1, found + piece.length - overlap);
        covered = Math.max(covered, end);
    }
    return ranges;
}

function insideSurrogate(text: string, offset: number): boolean {
    return offset > 0 && offset < text.length && highSurrogate(text.charCodeAt(offset - 1)) && lowSurrogate(text.charCodeAt(offset));
}
function highSurrogate(value: number): boolean { return value >= 0xd800 && value <= 0xdbff; }
function lowSurrogate(value: number): boolean { return value >= 0xdc00 && value <= 0xdfff; }
function wellFormed(text: string): boolean {
    for (let index = 0; index < text.length; index++) {
        const value = text.charCodeAt(index);
        if (highSurrogate(value)) { if (!lowSurrogate(text.charCodeAt(++index))) return false; }
        else if (lowSurrogate(value)) return false;
    }
    return true;
}
