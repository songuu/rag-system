import { createHash } from 'node:crypto';
import { getPostgresClient } from '../../postgres/client';
import { createRetrievalScope } from '../../security/retrieval-scope';
import type { RagSecurityContext } from '../../security/request-context';
import { readPublicationView, readPublicationSource, readPublicationChunk, assertPublicationViewCurrent } from '../../documents/publication-view';
import { assertPublicationReaderPostgresCapability } from '../../documents/publication-reader-capability';
import { issueDocumentAnswerCitations, previewDocumentCitation, type DocumentCitationDependencies, type DocumentCitationChunk } from './document-citations';
import type { RagEvidence } from '../core/types';
import { publicationReadWithin } from '../../documents/publication-read-deadline';
import {selectCitationPageRegions} from './page-regions';
import {parseChunkSourceMap} from '../../documents/source-map-contract';
import {mapProcessedSelection} from '../../documents/source-preprocessing';

/** Citation previews read the immutable publication source, never a mutable
 * Milvus collection or legacy document row. Signed locators are still scoped
 * to the authenticated actor and version by the shared citation protocol. */
async function dependencies(security: RagSecurityContext, signal: AbortSignal) {
  const scope = createRetrievalScope({ tenantId: security.tenantId, corpusId: security.corpusId, enforceIsolation: true });
  const db = getPostgresClient();
  if (!db) throw new Error('Publication citation authority is unavailable.');
  await publicationReadWithin(() => assertPublicationReaderPostgresCapability(db), signal);
  const view = await publicationReadWithin(() => readPublicationView(scope, db), signal);
  // Each bounded immutable chunk is read once. PDF identity bytes are binary,
  // so they must never be decoded and sliced as if they were parsed text.
  const chunks = new Map<string,Promise<DocumentCitationChunk>>();
  const sourceDependencies: DocumentCitationDependencies = {
    async readAuthority(source) {
      signal.throwIfAborted();
      if (source.tenantId !== scope.tenantId || source.corpusId !== scope.corpusId || !scope.allowedTrustLevels.includes(source.trustLevel)) return null;
      const doc = view.documents.find(item => item.documentId === source.documentId && item.contentVersion === source.documentVersion);
      return doc ? { revision: `${doc.generation}:${doc.revision}:${doc.assetRevision}`, chunkCount: doc.sourceChunks.length, source: doc.originalName } : null;
    },
    async readChunk(source, authority, _scope, chunkIndex) {
      signal.throwIfAborted();
      if (source.tenantId !== scope.tenantId || source.corpusId !== scope.corpusId || !scope.allowedTrustLevels.includes(source.trustLevel)) return null;
      const doc = view.documents.find(item => item.documentId === source.documentId && item.contentVersion === source.documentVersion);
      if (!doc || `${doc.generation}:${doc.revision}:${doc.assetRevision}` !== authority.revision) return null;
      const chunk = doc.sourceChunks.find(item => item.id === source.chunkId && (chunkIndex === undefined || item.chunkIndex === chunkIndex));
      if (!chunk) return null;
      let pending = chunks.get(chunk.id);
      if (!pending) {
        pending = publicationReadWithin(() => readPublicationChunk(view,doc.documentId,chunk.chunkIndex,scope,db),signal)
          .then(source=>({id:chunk.id,chunkIndex:chunk.chunkIndex,content:source.content,metadata:source.metadata,
            ...(chunk.startOffset===undefined?{}:{sourceStartOffset:chunk.startOffset}),...(chunk.page===undefined?{}:{page:chunk.page})}));
        chunks.set(chunk.id,pending);
      }
      const result = await pending;
      signal.throwIfAborted();
      if (`sha256:${createHash('sha256').update(result.content).digest('hex')}` !== chunk.contentDigest) return null;
      return result;
    },
    async readPageImage(source,chunk,selection) {
      const doc = view.documents.find(item=>item.documentId===source.documentId&&item.contentVersion===source.documentVersion);
      if (!doc || doc.contentType !== 'application/pdf' || chunk.sourceStartOffset === undefined
        || typeof doc.byteSize !== 'number' || doc.byteSize<1 || doc.byteSize>8*1024*1024) return;
      try {
        let start = chunk.sourceStartOffset+selection.startOffset;
        let end = chunk.sourceStartOffset+selection.endOffset;
        const metadata = chunk.metadata;
        if (metadata && Object.hasOwn(metadata,'sourceMap')) {
          const map = parseChunkSourceMap(metadata.sourceMap);
          const descriptor = doc.sourceChunks.find(item=>item.id===chunk.id&&item.chunkIndex===chunk.chunkIndex);
          if (map.processedEndOffset-map.processedStartOffset !== chunk.content.length
            || map.sourceStartOffset !== chunk.sourceStartOffset || map.sourceStartOffset !== descriptor?.startOffset
            || map.sourceEndOffset !== descriptor?.endOffset || map.sourceStartOffset !== metadata.startOffset
            || map.sourceEndOffset !== metadata.endOffset || map.originalTextHash !== metadata.sourceTextHash
            || map.originalTextLength !== metadata.sourceTextLength || map.processedTextHash !== metadata.processedTextHash) return;
          if (!Array.isArray(metadata.sourceRegions) || metadata.sourceRegions.length>64
            || metadata.sourceRegions.some(region=>!region || typeof region!=='object' || Array.isArray(region)
              || !Number.isSafeInteger(region.startOffset) || region.startOffset<0
              || !Number.isSafeInteger(region.endOffset) || region.endOffset<=region.startOffset
              || region.endOffset>map.originalTextLength)) return;
          // Saved geometry uses raw coordinates. A shortened chunk cannot safely
          // use the legacy additive offsets, even when its text hash is valid.
          const raw = mapProcessedSelection(map,selection.startOffset,selection.endOffset);
          start = raw.startOffset; end = raw.endOffset;
        }
        const regions = selectCitationPageRegions(metadata?.sourceRegions,start,end);
        const count = metadata?.parsedPageCount;
        if (!regions || !Number.isSafeInteger(count) || Number(count)<1 || Number(count)>100) return;
        const original = await publicationReadWithin(()=>readPublicationSource(view,doc.documentId,scope,db),signal);
        const {renderCitationPageImage}=await import('./page-image');
        return await renderCitationPageImage(original.bytes,Number(count),regions,signal);
      } catch {
        // Invalid provenance or an unavailable renderer degrades to verified text.
        // Live view, token expiry and cancellation are checked again afterwards.
        signal.throwIfAborted();
        return;
      }
    },
  };
  return { sourceDependencies, assertCurrent: () => publicationReadWithin(() => assertPublicationViewCurrent(view, scope, db), signal) };
}

export async function issuePublishedAnswerCitations(input: { answer: string; servedEvidence: readonly RagEvidence[]; security: RagSecurityContext; signal?: AbortSignal }) {
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(input.signal ? [input.signal] : [])]);
  const source = await dependencies(input.security, signal);
  const result = await issueDocumentAnswerCitations({ ...input, signal, dependencies: source.sourceDependencies });
  await source.assertCurrent();
  return result;
}
export async function previewPublishedCitation(input: { locator: string; security: RagSecurityContext; signal?: AbortSignal }) {
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(input.signal ? [input.signal] : [])]);
  // Validate the signed actor/version token before any source IO.
  const { createCitationLocatorCodec, CitationError } = await import('./locator-codec');
  const locator = createCitationLocatorCodec().decodeDocument(input.locator);
  if (locator.actorId !== input.security.actorId || locator.tenantId !== input.security.tenantId || locator.corpusId !== input.security.corpusId) throw new CitationError('RAG_CITATION_INVALID');
  if (process.env.RAG_CORPUS_QUERY_MODE === 'private-canary') {
    if (input.security.accessMode !== 'oidc' || input.security.role !== 'owner' || !input.security.enforceIsolation) throw new CitationError('RAG_CITATION_SOURCE_UNAVAILABLE');
    const {previewCorpusCitation}=await import('../../documents/corpus-query-runtime');
    return previewCorpusCitation({...input,signal});
  }
  const source = await dependencies(input.security, signal);
  const result = await previewDocumentCitation({ ...input, signal, dependencies: source.sourceDependencies });
  await source.assertCurrent();
  return result;
}
