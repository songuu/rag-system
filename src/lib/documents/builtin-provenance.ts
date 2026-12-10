import type { LoadedDocument } from '../document-pipeline';
import { createCanonicalPdfDocumentText, PDF_PAGE_SEPARATOR } from '../rag/multimodal/pdf-asset-manifest';
import type { DocumentBlock, ParsedDocumentV2 } from './layout-parser';
import { DOCUMENT_PREPARATION_LIMITS, DocumentPreparationError } from './document-preparation-error';
export { DocumentPreparationError } from './document-preparation-error';

const MAX_SOURCE_CHARACTERS = 2_000_000;
const MAX_SOURCE_BLOCKS = 20_000;

/** Source annotations describe the loader's canonical text, never guessed physical pages. */
export function createBuiltinParsedDocument(document: LoadedDocument, parserVersion: string, filename: string): ParsedDocumentV2 {
  if (typeof document.content !== 'string' || document.content.length > MAX_SOURCE_CHARACTERS || !parserVersion) {
    throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
  }
  if (document.metadata.type === 'pdf') {
    const parsed = document.pdfParsed;
    if (!parsed || !Number.isSafeInteger(parsed.pages) || parsed.pages < 1 || parsed.pages > 1000) throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
    let canonical: string;
    try { canonical = createCanonicalPdfDocumentText(parsed); }
    catch (cause) { throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID', cause); }
    if (canonical !== document.content) throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
    const texts = parsed.pageTexts?.length === parsed.pages ? parsed.pageTexts : parsed.pages === 1 ? [parsed.text] : [];
    const blocks: DocumentBlock[] = [];
    let offset = 0;
    for (const [index, text] of texts.entries()) {
      const normalized = text.replace(/\r\n/g, '\n').trim();
      if (normalized) blocks.push({ blockType: 'text', text: normalized, headingPath: [], pageNumber: index + 1,
        sourceStartOffset: offset, sourceEndOffset: offset + normalized.length });
      offset += normalized.length + (index < texts.length - 1 ? PDF_PAGE_SEPARATOR.length : 0);
    }
    if (!blocks.length) throw new DocumentPreparationError('DOCUMENT_OCR_REQUIRED');
    return { parserId: String(document.metadata.parseMethod ?? 'builtin-pdf'), parserVersion, content: canonical,
      blocks, pageCount: parsed.pages, ocrState: document.ocrState ?? 'not-needed' };
  }
  if (!document.content.trim()) throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
  const blocks = document.sourceBlocks ?? (document.metadata.type === 'markdown' || /\.(?:md|markdown)$/i.test(filename)
    ? markdownSourceBlocks(document.content) : [{ blockType: 'text' as const, text: document.content, headingPath: [], sourceStartOffset: 0, sourceEndOffset: document.content.length }]);
  validateBuiltinSourceBlocks(document.content, blocks);
  if (blocks.some(block => block.pageNumber !== undefined || block.boundingBox !== undefined)) throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
  return { parserId: String(document.metadata.parseMethod ?? `builtin-${document.metadata.type}`), parserVersion,
    content: document.content, blocks, ocrState: 'not-applicable' };
}

/** Shared validation keeps loader annotations unable to hide or invent source text. */
export function validateBuiltinSourceBlocks(content: string, blocks: readonly DocumentBlock[]): void {
  if (!blocks.length || blocks.length > MAX_SOURCE_BLOCKS) throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
  let end = 0;
  for (const block of blocks) {
    if (!['title', 'text', 'table', 'figure', 'list', 'equation'].includes(block.blockType)
      || !Number.isSafeInteger(block.sourceStartOffset) || !Number.isSafeInteger(block.sourceEndOffset)
      || block.sourceStartOffset < end || block.sourceEndOffset <= block.sourceStartOffset || block.sourceEndOffset > content.length
      || content.slice(block.sourceStartOffset, block.sourceEndOffset) !== block.text || content.slice(end, block.sourceStartOffset).trim()
      || !Array.isArray(block.headingPath) || block.headingPath.length > DOCUMENT_PREPARATION_LIMITS.headingDepth || block.headingPath.some(heading => typeof heading !== 'string' || heading.length > DOCUMENT_PREPARATION_LIMITS.headingLength)
      || block.tableHeader !== undefined && (typeof block.tableHeader !== 'string' || block.tableHeader.length > 65_000)) {
      throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
    }
    end = block.sourceEndOffset;
  }
  if (content.slice(end).trim()) throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
}

export function markdownSourceBlocks(content: string): DocumentBlock[] {
  const blocks: DocumentBlock[] = [], headings: string[] = [];
  let offset = 0;
  let fenced: { marker: string; length: number } | undefined;
  for (const line of content.match(/[^\n]*(?:\n|$)/g) ?? []) {
    if (!line) continue;
    const wasFenced = Boolean(fenced), fence = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(line);
    if (fence) {
      if (!fenced && (fence[1][0] === '~' || !fence[2].includes('`'))) fenced = { marker: fence[1][0], length: fence[1].length };
      else if (fenced && fence[1][0] === fenced.marker && fence[1].length >= fenced.length && !fence[2].trim()) fenced = undefined;
    }
    const heading = !wasFenced && !fenced && /^ {0,3}(#{1,6})[ \t]+([^\r\n]*)/.exec(line);
    if (heading) {
      headings.length = Math.min(headings.length, heading[1].length - 1);
      const label = heading[2].replace(/[ \t]+#+[ \t]*$/, '').trim();
      if (label) headings.push(label);
    }
    if (line.trim()) blocks.push({ blockType: heading ? 'title' : 'text', text: line, headingPath: [...headings],
      sourceStartOffset: offset, sourceEndOffset: offset + line.length });
    offset += line.length;
  }
  return blocks;
}
