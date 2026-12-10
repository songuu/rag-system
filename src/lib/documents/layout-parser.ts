import { createHash } from 'node:crypto';
import { DOCUMENT_PREPARATION_LIMITS, DocumentPreparationError, type DocumentOcrState } from './document-preparation-error';
export interface DocumentBlock {
    blockType: 'title' | 'text' | 'table' | 'figure' | 'list' | 'equation';
    text: string;
    headingPath: readonly string[];
    pageNumber?: number;
    boundingBox?: readonly [
        number,
        number,
        number,
        number
    ];
    coordinateOrigin?: 'TOPLEFT' | 'BOTTOMLEFT';
    pageSize?: readonly [number, number];
    tableHeader?: string;
    sourceStartOffset: number;
    sourceEndOffset: number;
}
export interface ParsedDocumentV2 {
    parserId: string;
    parserVersion: string;
    content: string;
    blocks: readonly DocumentBlock[];
    pageCount?: number;
    ocrState?: DocumentOcrState;
}
export interface DocumentParserPort {
    parse(input: {
        fileName: string;
        bytes: Uint8Array;
        signal: AbortSignal;
    }): Promise<ParsedDocumentV2>;
}
export const parsedTextHash = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');
const record = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid Docling document object.');
    return value as Record<string, unknown>;
};
/** Normalize only the reading-order tree; flat arrays also contain furniture. */
export function normalizeDoclingDocument(value: unknown, revision: string): ParsedDocumentV2 {
    if (!/^sha256:[a-f0-9]{64}$/.test(revision))
        throw new Error('Docling parser revision must be an immutable image digest.');
    const root = record(value);
    const blocks: DocumentBlock[] = [];
    const pageSizes = new Map<number, readonly [number,number]>();
    if (root.pages !== undefined) {
        const pages = record(root.pages);
        if (Object.keys(pages).length > 1000) throw new Error('Docling page budget exceeded.');
        for (const [key,rawPage] of Object.entries(pages)) {
            const page = record(rawPage), size = record(page.size);
            const number = Number(key);
            if (!/^[1-9][0-9]*$/.test(key) || number > 1000 || page.page_no !== number
                || typeof size.width !== 'number' || typeof size.height !== 'number'
                || !Number.isFinite(size.width) || !Number.isFinite(size.height)
                || size.width <= 0 || size.height <= 0 || size.width > 20000 || size.height > 20000)
                throw new Error('Invalid Docling page dimensions.');
            pageSizes.set(number,[size.width,size.height]);
        }
        if ([...pageSizes.keys()].some(n=>n>pageSizes.size)) throw new Error('Non-contiguous Docling pages.');
    }
    const parts: string[] = [];
    const headings: string[] = [];
    const visited = new Set<string>();
    let length = 0;
    let visits = 0;
    const append = (text: string, type: DocumentBlock['blockType'], item: Record<string, unknown>) => {
        if (!text.trim())
            return;
        if (text.length > 2000000 || blocks.length >= 10000 || length + text.length + 2 > 2000000)
            throw new Error('Docling text budget exceeded.');
        if (parts.length) {
            parts.push('\n\n');
            length += 2;
        }
        // A multi-page item requires charspan/row provenance mapping. Publishing its
        // first box for all text would fabricate a citation location on later pages.
        if (item.prov !== undefined && (!Array.isArray(item.prov) || item.prov.length > 1))
            throw new Error('Multi-region Docling provenance requires explicit source mapping.');
        const prov = Array.isArray(item.prov) && item.prov.length ? record(item.prov[0]) : undefined;
        const page = prov?.page_no;
        if (page !== undefined && (!Number.isSafeInteger(page) || Number(page) < 1 || Number(page) > 1000))
            throw new Error('Docling page budget exceeded.');
        const box = prov?.bbox === undefined ? undefined : record(prov.bbox);
        const coordinates = box ? [box.l, box.t, box.r, box.b] : undefined;
        if (coordinates && (coordinates.some(x => typeof x !== 'number' || !Number.isFinite(x))
            || !['TOPLEFT', 'BOTTOMLEFT'].includes(String(box?.coord_origin))))
            throw new Error('Invalid Docling bounding box.');
        blocks.push({ blockType: type, text, headingPath: [...headings], sourceStartOffset: length, sourceEndOffset: length + text.length,
            ...(page === undefined ? {} : { pageNumber: page as number }),
            ...(pageSizes.has(Number(page)) ? {pageSize:pageSizes.get(Number(page))!} : {}),
            ...(coordinates ? { boundingBox: coordinates as [
                    number,
                    number,
                    number,
                    number
                ], coordinateOrigin: box!.coord_origin as 'TOPLEFT' | 'BOTTOMLEFT' } : {}) });
        parts.push(text);
        length += text.length;
    };
    const walk = (item: Record<string, unknown>, depth: number) => {
        if (++visits > 20000 || depth > 64)
            throw new Error('Docling reference budget exceeded.');
        if (['page_header', 'page_footer'].includes(String(item.label)))
            return;
        if (item.label === 'table') {
            const data = record(item.data);
            const rows = Number(data.num_rows), cols = Number(data.num_cols);
            if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(cols) || rows < 1 || cols < 1 || rows * cols > 100000
                || !Array.isArray(data.table_cells) || data.table_cells.length > 100000)
                throw new Error('Invalid Docling table budget.');
            const table = Array.from({ length: rows }, () => Array<string>(cols).fill(''));
            let hasHeader = false;
            for (const raw of data.table_cells) {
                const cell = record(raw);
                const r = Number(cell.start_row_offset_idx), c = Number(cell.start_col_offset_idx);
                if (!Number.isSafeInteger(r) || !Number.isSafeInteger(c) || r < 0 || c < 0 || r >= rows || c >= cols || typeof cell.text !== 'string')
                    throw new Error('Invalid Docling table cell.');
                table[r][c] = cell.text;
                hasHeader ||= cell.column_header === true && r === 0;
            }
            for (const [index, row] of table.entries()) {
                const count = blocks.length;
                append(row.join('\t'), 'table', item);
                if (index > 0 && hasHeader && blocks.length > count)
                    blocks[blocks.length - 1].tableHeader = table[0].join('\t');
            }
        }
        else if (typeof item.text === 'string') {
            const title = ['section_header', 'title'].includes(String(item.label));
            if (title) {
                if (item.text.length > DOCUMENT_PREPARATION_LIMITS.headingLength) throw new Error('Docling heading label budget exceeded.');
                const level = item.label === 'title' ? 1 : Number(item.level ?? 1);
                if (!Number.isSafeInteger(level) || level < 1 || level > DOCUMENT_PREPARATION_LIMITS.headingDepth)
                    throw new Error('Invalid Docling heading depth.');
                headings.length = Math.min(headings.length, level - 1);
                headings.push(item.text);
            }
            append(item.text, title ? 'title' : item.label === 'list_item' ? 'list' : item.label === 'formula' ? 'equation' : 'text', item);
        }
        if (item.children !== undefined && !Array.isArray(item.children))
            throw new Error('Invalid Docling children.');
        for (const child of (item.children ?? []) as unknown[]) {
            const ref = record(child).$ref;
            if (typeof ref !== 'string' || !/^#\/(texts|tables|pictures|groups)\/\d+$/.test(ref) || visited.has(ref))
                throw new Error('Invalid or cyclic Docling reference.');
            visited.add(ref);
            const [, collection, index] = ref.split('/');
            const list = root[collection];
            if (!Array.isArray(list))
                throw new Error('Invalid Docling reference collection.');
            walk(record(list[Number(index)]), depth + 1);
        }
    };
    walk(record(root.body), 0);
    if (!blocks.length)
        throw new Error('Docling returned no usable text; OCR may be required.');
    return { parserId: 'docling', parserVersion: revision, content: parts.join(''), blocks,
        ...(pageSizes.size ? {pageCount:pageSizes.size} : {}) };
}
/** Endpoint and revision are server configuration, never request parameters. */
export function createDoclingParser(options: {
    endpoint: string;
    revision: string;
    fetch?: typeof fetch;
    maxResponseBytes?: number;
    ocrEnabled?: boolean;
}): DocumentParserPort {
    const endpoint = new URL(options.endpoint);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
        throw new Error('Invalid Docling endpoint.');
    if (!/^sha256:[a-f0-9]{64}$/.test(options.revision))
        throw new Error('Docling parser revision must be an immutable image digest.');
    const limit = options.maxResponseBytes ?? 8 * 1024 * 1024;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8 * 1024 * 1024)
        throw new Error('Invalid Docling response budget.');
    if (options.ocrEnabled !== undefined && typeof options.ocrEnabled !== 'boolean') throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
    return { async parse(input) {
            input.signal.throwIfAborted();
            if (!input.bytes.length || input.bytes.length > 2 * 1024 * 1024)
                throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
            const form = new FormData();
            form.append('files', new Blob([new Uint8Array(input.bytes)]), input.fileName);
            form.append('to_formats', 'json');
            form.append('do_ocr', String(options.ocrEnabled ?? false));
            form.append('image_export_mode', 'placeholder');
            const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30000)]);
            let response: Response;
            try { response = await withinAbort((options.fetch ?? fetch)(new URL('/v1/convert/file', endpoint), { method: 'POST', body: form, signal, redirect: 'error' }), signal); }
            catch (cause) { if (input.signal.aborted) throw input.signal.reason; throw new DocumentPreparationError('DOCUMENT_PARSER_UNAVAILABLE', cause); }
            if (!response.ok || !response.body) {
                void response.body?.cancel().catch(() => {});
                throw new DocumentPreparationError(response.status >= 500 ? 'DOCUMENT_PARSER_UNAVAILABLE' : 'DOCUMENT_SOURCE_INVALID');
            }
            const reader = response.body.getReader();
            const buffers: Uint8Array[] = [];
            let bytes = 0;
            const deadline = Date.now() + 30_000;
            try {
                while (true) {
                    signal.throwIfAborted();
                    if (Date.now() >= deadline) throw new DocumentPreparationError('DOCUMENT_PARSER_UNAVAILABLE');
                    const next = await withinAbort(reader.read(), signal);
                    if (next.done)
                        break;
                    if (!(next.value instanceof Uint8Array) || !next.value.byteLength) throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
                    bytes += next.value.byteLength;
                    if (bytes > limit)
                        throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
                    buffers.push(next.value);
                }
            }
            catch (cause) {
                if (input.signal.aborted) throw input.signal.reason;
                if (cause instanceof DocumentPreparationError) throw cause;
                throw new DocumentPreparationError('DOCUMENT_PARSER_UNAVAILABLE', cause);
            }
            finally {
                void reader.cancel().catch(() => {});
                reader.releaseLock();
            }
            signal.throwIfAborted();
            let decoded: unknown;
            try {
                decoded = JSON.parse(Buffer.concat(buffers).toString('utf8'));
            }
            catch {
                throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
            }
            const result = record(decoded);
            if (result.status !== 'success')
                throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
            try {
                const parsed = normalizeDoclingDocument(record(result.document).json_content, options.revision);
                return { ...parsed, ocrState: options.ocrEnabled ? 'requested' : 'not-requested' };
            } catch (cause) {
                if (cause instanceof Error && /no usable text/.test(cause.message) && /\.pdf$/i.test(input.fileName)) {
                    throw new DocumentPreparationError(options.ocrEnabled ? 'DOCUMENT_OCR_NO_TEXT' : 'DOCUMENT_OCR_REQUIRED', cause);
                }
                throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID', cause);
            }
        } };
}

async function withinAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    try {
        return await Promise.race([operation, new Promise<never>((_, reject) => {
            abort = () => reject(signal.reason); signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
        })]);
    } finally { if (abort) signal.removeEventListener('abort', abort); }
}
