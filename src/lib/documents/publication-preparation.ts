import { createHash } from 'node:crypto';
import { canonicalJson } from '../rag/eval/canonical-json';
import { loadDocument, splitDocument, PIPELINE_WORK_LIMITS, type LoadedDocument, type DocumentChunk } from '../document-pipeline';
import { createDoclingParser, parsedTextHash, type ParsedDocumentV2 } from './layout-parser';
import { chunkParsedDocument, type ChunkProfile } from './chunking-profile';
import { createBuiltinParsedDocument } from './builtin-provenance';
import { DocumentPreparationError } from './document-preparation-error';
import { preprocessParsedSource, preprocessTextField, projectProcessedRange, validatePreparedProjection, type PreprocessingFlags } from './source-preprocessing';
import { preparePublicationAsset, PUBLICATION_ASSET_LIMITS } from './publication-asset-store';
import { assertSafeZipArchive } from '../security/zip-safety';
import { resolvePublicationPreparationSettings, assertKnowledgePreparationAvailable } from './preparation-settings';
import { DEFAULT_KNOWLEDGE_SEPARATORS, type KnowledgeBaseConfig } from '../knowledge/config-schema';
import { parseDocumentMetadata, type DocumentMetadata } from './document-metadata';

/** One frozen preparation recipe is shared by preview, upload and the worker. */
export async function preparePublicationDocument(bytes: Buffer, filename: string, metadata: Record<string, unknown>, signal: AbortSignal,
    knowledgeConfig?: KnowledgeBaseConfig, values?:DocumentMetadata) {
    signal.throwIfAborted();
    const metadataFields=knowledgeConfig?.metadata.fields??[];
    const documentMetadata=parseDocumentMetadata(values,metadataFields);
    const settings = resolvePublicationPreparationSettings();
    if (knowledgeConfig) assertKnowledgePreparationAvailable(knowledgeConfig);
    const parser = knowledgeConfig?.ingestion.parser ?? settings.parser;
    const profile = (knowledgeConfig?.ingestion.chunking.mode ?? settings.profile) as ChunkProfile;
    const lexicalProfile = knowledgeConfig?.retrieval.policy.lexicalProfile ?? settings.lexicalProfile;
    const builtinRevision = knowledgeConfig?.ingestion.parserRevision ?? settings.builtinRevision;
    const chunkSize = knowledgeConfig?.ingestion.chunking.sizeChars ?? 500;
    const chunkOverlap = knowledgeConfig?.ingestion.chunking.overlapChars ?? 50;
    const separators = knowledgeConfig?.ingestion.chunking.separators;
    const parentChild = knowledgeConfig?.ingestion.chunking.parentChild;
    const flags = knowledgeConfig?.ingestion.preprocessing ?? { normalizeWhitespace: false, removeUrls: false, removeEmails: false };
    const ocrRequested = knowledgeConfig?.ingestion.ocrEnabled ?? settings.ocrEnabled;
    // Only an explicit frozen knowledge recipe enables the new Docling path.
    // A legacy PDF flag must not silently turn on OCR for a different parser.
    if (ocrRequested && (parser === 'docling' ? !knowledgeConfig : /\.pdf$/i.test(filename)))
        throw new DocumentPreparationError('DOCUMENT_OCR_UNSUPPORTED');
    const ocrEnabled = parser === 'docling' && ocrRequested;
    let document: LoadedDocument, parsed: ParsedDocumentV2;
    try {
        if (parser === 'docling') {
            if (!/\.(pdf|docx)$/i.test(filename)) throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
            if (/\.docx$/i.test(filename)) assertSafeZipArchive(bytes);
            parsed = await createDoclingParser({ endpoint: process.env.RAG_DOCLING_URL || '',
                revision: knowledgeConfig?.ingestion.parserRevision ?? process.env.RAG_DOCLING_REVISION ?? '', ocrEnabled })
                .parse({ fileName: filename, bytes, signal });
            document = { content: parsed.content, metadata: { source: filename, type: /\.pdf$/i.test(filename) ? 'pdf' : 'docx' } };
        } else {
            document = await loadDocument(bytes, { filename });
            parsed = createBuiltinParsedDocument(document, builtinRevision, filename);
        }
    } catch (cause) {
        signal.throwIfAborted();
        if (cause instanceof DocumentPreparationError) throw cause;
        // Raw loader diagnostics may contain uploaded text; expose only this typed outer error.
        throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID', cause);
    }
    signal.throwIfAborted();
    const identity = document.pdfAssetSource ?? (parser === 'docling' ? bytes : document.content);
    const identityBytes = typeof identity === 'string' ? Buffer.from(identity, 'utf8') : Buffer.from(identity);
    const documentVersion = 'sha256:' + createHash('sha256').update(identityBytes).digest('hex');
    document.metadata = { ...document.metadata, ...metadata, documentVersion, document_version: documentVersion };
    const processed = preprocessParsedSource(parsed, flags);
    const cleanMetadata = cleanTextMetadata(document.metadata, flags);
    const result = await chunkParsedDocument(processed.parsed, { profile, chunkSize, chunkOverlap, separators, parentChild }).catch(cause => {
        throw new DocumentPreparationError(cause instanceof Error && /budget|count/i.test(cause.message)
            ? 'DOCUMENT_BUDGET_EXCEEDED' : 'DOCUMENT_SOURCE_INVALID', cause);
    });
    const customSeparators = separators !== undefined && (separators.length !== DEFAULT_KNOWLEDGE_SEPARATORS.length
        || separators.some((value, index) => value !== DEFAULT_KNOWLEDGE_SEPARATORS[index]));
    const extendedRecipe = processed.enabled || customSeparators || profile === 'parent-child';
    const recipe = extendedRecipe
        ? ['publication-preparation/v2', result.configurationDigest, lexicalProfile, processed.recipeDigest]
        : [result.configurationDigest, lexicalProfile];
    // OCR can return the same text as digital extraction. Its execution policy
    // must still invalidate preview confirmation, while old default hashes stay stable.
    const executionRecipe=ocrEnabled?['publication-preparation/ocr-v1',recipe]:recipe;
    const configurationDigest = parsedTextHash(JSON.stringify(metadataFields.length||Object.keys(documentMetadata).length
        ? ['publication-preparation/metadata-v1',executionRecipe,metadataFields,canonicalJson(documentMetadata)] : executionRecipe));
    const legacySplitter = parser === 'builtin' && profile === 'general' && !extendedRecipe;
    // Default TXT IDs and recipe hashes are persisted identities.
    let projectionBytes = 0;
    const chunks: DocumentChunk[] = legacySplitter
        ? await splitDocument(document, { chunkSize, chunkOverlap, maxChunks: PIPELINE_WORK_LIMITS.maxChunksPerDocument })
        : result.chunks.map((chunk, index) => {
            const projected = projectProcessedRange(processed, chunk.startOffset, chunk.endOffset);
            const child = chunk.childStartOffset === undefined || chunk.childEndOffset === undefined ? undefined
                : projectProcessedRange(processed, chunk.childStartOffset, chunk.childEndOffset);
            const preparedChunk = { id: 'chunk-' + parsedTextHash(JSON.stringify([documentVersion, configurationDigest, index, chunk])).slice(7), content: chunk.content,
                ...(chunk.embeddingContent ? { embeddingContent: chunk.embeddingContent }
                    : chunk.tableHeader ? { embeddingContent: chunk.tableHeader + '\n' + chunk.content } : {}),
                metadata: { ...cleanMetadata, startOffset: projected.startOffset, endOffset: projected.endOffset,
                    headingPath: chunk.headingPath, ...(chunk.pageNumber === undefined ? {} : { pageNumber: chunk.pageNumber }),
                    chunkIndex: index, totalChunks: result.chunks.length, sourceTextHash: processed.originalTextHash, sourceTextLength: parsed.content.length,
                    ...(processed.enabled ? { sourceMap: projected.sourceMap, processedTextHash: processed.processedTextHash,
                        processedTextLength: processed.processedTextLength, processedStartOffset: chunk.startOffset, processedEndOffset: chunk.endOffset } : {}),
                    ...(child ? { parentId: chunk.parentId, childIndex: chunk.childIndex, childStartOffset: child.startOffset, childEndOffset: child.endOffset,
                        processedStartOffset: chunk.startOffset, processedEndOffset: chunk.endOffset,
                        processedChildStartOffset: chunk.childStartOffset, processedChildEndOffset: chunk.childEndOffset,
                        childTextHash: parsedTextHash(chunk.embeddingContent!), parentTextHash: parsedTextHash(chunk.content) } : {}) } };
            projectionBytes += Buffer.byteLength(JSON.stringify(preparedChunk), 'utf8');
            if (projectionBytes > PUBLICATION_ASSET_LIMITS.chunkPayloadBytes) throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
            return preparedChunk;
        });
    // Region endpoints map to original coordinates without allocating a whole-block source map.
    const regions = processed.parsed.blocks.map(block => ({
        startOffset: projectProcessedRange(processed, block.sourceStartOffset, block.sourceStartOffset + 1).startOffset,
        endOffset: projectProcessedRange(processed, block.sourceEndOffset - 1, block.sourceEndOffset).endOffset,
        ...(block.pageNumber === undefined ? {} : { pageNumber: block.pageNumber }),
        ...(block.pageSize ? { pageSize: block.pageSize } : {}),
        ...(block.boundingBox ? { boundingBox: block.boundingBox, coordinateOrigin: block.coordinateOrigin } : {}), headingPath: block.headingPath,
    }));
    const sourceRegions = (start: number, end: number) => regions.filter(block => block.endOffset > start && block.startOffset < end);
    for (const chunk of chunks) {
        const first = sourceRegions(Number(chunk.metadata.startOffset), Number(chunk.metadata.endOffset))[0];
        if (first?.pageNumber !== undefined) chunk.metadata.pageNumber = first.pageNumber;
        if (first?.headingPath.length) chunk.metadata.headingPath = first.headingPath;
    }
    const chunkHash = parsedTextHash(JSON.stringify([configurationDigest, processed.originalTextHash, parsed.pageCount ?? null,
        chunks.map(chunk => [chunk.content, chunk.embeddingContent ?? chunk.content, chunk.metadata.startOffset, chunk.metadata.endOffset,
            chunk.metadata.pageNumber ?? null, chunk.metadata.headingPath ?? [], sourceRegions(Number(chunk.metadata.startOffset), Number(chunk.metadata.endOffset)),
            ...(extendedRecipe ? [processed.processedTextHash, chunk.metadata.sourceMap ?? null, chunk.metadata.parentId ?? null,
                chunk.metadata.childIndex ?? null, chunk.metadata.childStartOffset ?? null, chunk.metadata.childEndOffset ?? null] : [])])]));
    const verifySourceChunk = (chunk: DocumentChunk) => {
        if (processed.enabled) validatePreparedProjection(parsed.content, chunk, flags, processed);
        else {
            const { startOffset, endOffset } = chunk.metadata;
            if (!Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset) || Number(startOffset) < 0
                || Number(endOffset) <= Number(startOffset) || Number(endOffset) > parsed.content.length
                || parsed.content.slice(Number(startOffset), Number(endOffset)) !== chunk.content)
                throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
        }
        if (chunk.metadata.parentId !== undefined) {
            const start = Number(chunk.metadata.processedChildStartOffset), end = Number(chunk.metadata.processedChildEndOffset);
            const parentStart = Number(chunk.metadata.processedStartOffset), parentEnd = Number(chunk.metadata.processedEndOffset);
            const child = projectProcessedRange(processed, start, end);
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < parentStart || end > parentEnd
                || processed.parsed.content.slice(start, end) !== chunk.embeddingContent
                || chunk.metadata.childStartOffset !== child.startOffset || chunk.metadata.childEndOffset !== child.endOffset)
                throw new DocumentPreparationError('DOCUMENT_SOURCE_INVALID');
        }
    };
    let metadataBytes = 0;
    for (const chunk of chunks) {
        verifySourceChunk(chunk);
        Object.assign(chunk.metadata, { parserId: parsed.parserId, parserVersion: parsed.parserVersion, chunkProfile: profile,
            ...(ocrEnabled ? { ocrState: 'requested' } : {}),
            ...(parsed.pageCount ? { parsedPageCount: parsed.pageCount } : {}), preparationHash: chunkHash, configurationDigest, lexicalProfile,
            sourceRegions: sourceRegions(Number(chunk.metadata.startOffset), Number(chunk.metadata.endOffset)) });
        metadataBytes += Buffer.byteLength(JSON.stringify(chunk.metadata), 'utf8') + Buffer.byteLength(chunk.content, 'utf8');
        if (metadataBytes > PUBLICATION_ASSET_LIMITS.chunkPayloadBytes) throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
    }
    const splitter = legacySplitter ? { name: 'recursive-character', revision: 'pipeline/v1', chunkSize, chunkOverlap }
        : { name: `block-${profile}`, revision: configurationDigest, chunkSize, chunkOverlap };
    let basePayloadBytes: number | undefined;
    let baseChunks: Record<string, unknown>[] = [];
    const checkedDimensions = new Set<number>();
    const assertEmbeddingCapacity = (dimension: number) => {
        if (!Number.isSafeInteger(dimension) || dimension < 1 || dimension > 65536
            || chunks.length * dimension * 4 > PUBLICATION_ASSET_LIMITS.vectorBytes) throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
        try {
            if (basePayloadBytes === undefined) {
                // The canonical serializer accounts for double-escaped metadata. Vector digest length is fixed.
                const asset = preparePublicationAsset({ tenantId: 'capacity', corpusId: 'capacity', documentId: 'capacity',
                    sourceBytes: Buffer.from('capacity'), sourceIdentityBytes: Buffer.from('capacity'), originalName: 'capacity.txt',
                    contentType: 'text/plain', sourceKind: 'text', embedding: { model: 'capacity', revision: 'capacity', dimension: 1, indexSchema: 'capacity' }, splitter,
                    chunks: chunks.map((chunk, index) => ({ chunkIndex: index, content: chunk.content, embedding: [0], trustLevel: 'external',
                        source: chunk.metadata.source, page: chunk.metadata.pageNumber, startOffset: chunk.metadata.startOffset, endOffset: chunk.metadata.endOffset,
                        metadata: Object.fromEntries(Object.entries(chunk.metadata).filter(([, value]) => value !== undefined)) })) });
                basePayloadBytes = Buffer.byteLength(asset.chunksJson, 'utf8');
                baseChunks = JSON.parse(asset.chunksJson);
            }
            if (basePayloadBytes + chunks.length * (4 * Math.ceil(dimension * 4 / 3) - 8) > PUBLICATION_ASSET_LIMITS.chunkPayloadBytes)
                throw new Error('Publication chunk payload capacity exceeded.');
            if (!checkedDimensions.has(dimension)) {
                const placeholder = 'A'.repeat(4 * Math.ceil(dimension * 4 / 3));
                for (const payload of baseChunks) canonicalJson({ ...payload, embeddingBase64: placeholder });
                checkedDimensions.add(dimension);
            }
        } catch (cause) { throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED', cause); }
    };
    assertEmbeddingCapacity(1);
    return { document, chunks, identityBytes, documentVersion, chunkHash, configurationDigest, lexicalProfile, splitter, documentMetadata,
        sourceTextHash: processed.originalTextHash, ...(processed.enabled ? { processedTextHash: processed.processedTextHash } : {}),
        ocrState: parsed.ocrState ?? 'not-requested', verifySourceChunk, assertEmbeddingCapacity };
}

function cleanTextMetadata<T extends Record<string, unknown>>(metadata: T, flags: PreprocessingFlags): T {
    const cleaned = { ...metadata };
    // Identity/scope labels remain immutable. Human-readable context follows the body policy.
    for (const key of ['title', 'author', 'url', 'subject', 'description', 'keywords', 'sheets']) {
        const value = metadata[key];
        if (typeof value === 'string') Object.assign(cleaned, { [key]: preprocessTextField(value, flags) });
        else if (Array.isArray(value) && value.every(item => typeof item === 'string'))
            Object.assign(cleaned, { [key]: value.map(item => preprocessTextField(item, flags)) });
    }
    return cleaned;
}
