import { preparePublicationDocument } from './publication-preparation';
import { resolvePublicationEmbedding } from './publication-embedding';
import { createRetrievalScope, stampDocumentScope } from '../security/retrieval-scope';
import type { PostgresQueryClient } from '../postgres/client';
import { enqueuePipelinePublication, PublicationEnqueueUnknownError } from './publication-queue-ingest';
import { PublicationRequestQueue } from './publication-request-queue';
import { resolveKnowledgeConfig, knowledgeConfigIdentity, type ResolvedKnowledgeConfig } from '../knowledge/config-resolver';
import { PostgresKnowledgeConfigStore } from '../knowledge/postgres-config-store';
import { validatePublicationUpload } from './publication-upload-validation';
export { validatePublicationUpload } from './publication-upload-validation';

let preparing = false;

/** Prepare and enqueue one small file; never performs a legacy storage write. */
export async function enqueueUploadedPublication(input: Record<string, unknown>,
  context: { tenantId: string; corpusId: string }, client: PostgresQueryClient, signal?: AbortSignal, timeoutMs = 30_000) {
  const {bytes,requestId,filename,contentType,documentId,documentMetadata}=validatePublicationUpload(input);
  const invalid = () => Object.assign(new Error('Invalid publication request.'), { status: 400 });
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw invalid();
  if (preparing) throw Object.assign(new Error('Publication preparation is busy.'), { status: 429 });
  preparing = true;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => { if (controller.signal.aborted) throw new Error('Publication preparation cancelled.'); };
  const task = (async () => {
  check();
  const previous = await new PublicationRequestQueue(client).state(requestId, { tenantId: context.tenantId, corpusId: context.corpusId, documentId });
  check();
  // The lightweight status query does not prove this new payload matches the
  // stored snapshot. Never report it as accepted or silently reuse the ID.
  if (previous !== 'not_observed') throw Object.assign(new Error('Publication request identity already exists.'),
    { status: 409, requestId, documentId });
  const knowledge = await resolveKnowledgeConfig(context, { client });
  const activeConfig = knowledge.source === 'active' ? knowledge.config : undefined;
  const identity = activeConfig ? knowledgeConfigIdentity(knowledge) : undefined;
  check();
  const embedding = await resolvePublicationEmbedding({ signal: controller.signal,
    ...(activeConfig ? { model: activeConfig.embedding.model, revision: activeConfig.embedding.revision!,
      dimension: activeConfig.embedding.dimension, authorizeConfiguredSource: true as const } : {}) });
  check();
  const scope = createRetrievalScope({ tenantId: context.tenantId, corpusId: context.corpusId, enforceIsolation: true });
  const metadata = stampDocumentScope({ documentId, document_id: documentId,
    ...(identity ? { knowledgeConfig: identity } : {}) }, scope, 'external');
  const prepared = await preparePublicationDocument(bytes, filename, metadata, controller.signal, activeConfig, documentMetadata);
  const { document, chunks, identityBytes, documentVersion } = prepared;
  check();
  if (input.expectedChunkHash !== undefined && input.expectedChunkHash !== prepared.chunkHash) {
    throw Object.assign(new Error('Publication preview no longer matches preparation.'), { status: 409, code: 'PUBLICATION_PREVIEW_CHANGED' });
  }
  check();
  for (const chunk of chunks) prepared.verifySourceChunk(chunk);
  prepared.assertEmbeddingCapacity(embedding.config.dimension);
  const vectors = await embedding.embedDocuments(chunks.map(chunk => chunk.embeddingContent ?? chunk.content), controller.signal);
  const documents = chunks.map((chunk, index) => ({ ...chunk, embedding: vectors[index] }));
  check();
  let dispatched = false;
  try {
    // Parser/model IO must settle before taking the same short transaction lock
    // as activation. A legacy preparation cannot slip behind the first active config.
    const accepted = await new PostgresKnowledgeConfigStore(client).withActiveRevision(context, knowledge.revision, async transaction => {
      check();
      dispatched = true;
      return enqueuePipelinePublication(requestId, { serverMetadata: metadata, documentId, documentVersion,
        sourceBytes: bytes, sourceIdentityBytes: identityBytes, originalName: filename,
        contentType, sourceKind: document.metadata.type, documentMetadata:prepared.documentMetadata,
        embedding: embedding.config,
        splitter: prepared.splitter, lexicalProfile: prepared.lexicalProfile, documents,
      }, transaction, controller.signal);
    });
    return identity ? { ...accepted, knowledgeConfig: identity } : accepted;
  } catch (error) {
    // A lost COMMIT result can follow a successful enqueue callback. Preserve
    // its request-specific reconciliation path instead of claiming a known failure.
    if (dispatched && !(error instanceof PublicationEnqueueUnknownError)) throw new PublicationEnqueueUnknownError(requestId, error);
    throw error;
  }
  })();
  // Promise.race cannot cancel parsers or database calls. Keep the single
  // preparation slot until all underlying work actually settles.
  void task.then(() => { preparing = false; }, () => { preparing = false; });
  try {
    const cancelled = new Promise<never>((_, reject) => {
      const abort = () => reject(new PublicationEnqueueUnknownError(requestId));
      controller.signal.addEventListener('abort', abort, { once: true });
      if (controller.signal.aborted) abort();
      timer = setTimeout(() => controller.abort(), timeoutMs);
    });
    return await Promise.race([task, cancelled]);
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Read-only preview uses identical parser, source identity and chunk engine. */
export async function previewUploadedPublication(input: Record<string, unknown>, signal: AbortSignal, timeoutMs=30_000,
  knowledge?: ResolvedKnowledgeConfig) {
  const {bytes,filename,documentMetadata}=validatePublicationUpload(input);
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>30_000) throw new Error('Invalid preview timeout.');
  signal.throwIfAborted();
  if(preparing) throw Object.assign(new Error('Publication preparation is busy.'),{status:429});
  preparing=true;
  const controller=new AbortController();
  const onAbort=()=>controller.abort();
  signal.addEventListener('abort',onAbort,{once:true});
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  const activeConfig=knowledge?.source==='active'?knowledge.config:undefined;
  const task=preparePublicationDocument(bytes,filename,{},controller.signal,activeConfig,documentMetadata);
  void task.then(()=>{preparing=false;},()=>{preparing=false;});
  let rejectCancelled:()=>void=()=>{};
  const cancellation=new Promise<never>((_,reject)=>{
    rejectCancelled=()=>reject(new Error('Publication preview cancelled or timed out.'));
    controller.signal.addEventListener('abort',rejectCancelled,{once:true});
    if(controller.signal.aborted) rejectCancelled();
  });
  try {
    const prepared=await Promise.race([task,cancellation]);
    prepared.assertEmbeddingCapacity(knowledge?.config.embedding.dimension ?? 768);
    return {chunkHash:prepared.chunkHash,configurationDigest:prepared.configurationDigest,
      ...(Object.keys(prepared.documentMetadata).length?{documentMetadata:prepared.documentMetadata}:{}),
      sourceTextHash:prepared.sourceTextHash,processedTextHash:prepared.processedTextHash,ocrState:prepared.ocrState,
      ...(activeConfig?.ingestion.chunking.parentChild ? {parentChild:activeConfig.ingestion.chunking.parentChild} : {}),
      ...(activeConfig && knowledge ? {knowledgeConfig:knowledgeConfigIdentity(knowledge)} : {}),
      chunks:prepared.chunks.map(chunk=>({content:chunk.content,startOffset:chunk.metadata.startOffset,endOffset:chunk.metadata.endOffset,
        pageNumber:chunk.metadata.pageNumber,headingPath:chunk.metadata.headingPath,sourceRegions:chunk.metadata.sourceRegions,
        ...(chunk.metadata.sourceMap ? {sourceMap:chunk.metadata.sourceMap} : {}),
        ...(chunk.metadata.processedStartOffset === undefined ? {} : {processedStartOffset:chunk.metadata.processedStartOffset,processedEndOffset:chunk.metadata.processedEndOffset}),
        ...(chunk.metadata.parentId ? {parentId:chunk.metadata.parentId,childIndex:chunk.metadata.childIndex,childContent:chunk.embeddingContent,
          childStartOffset:chunk.metadata.childStartOffset,childEndOffset:chunk.metadata.childEndOffset,
          processedChildStartOffset:chunk.metadata.processedChildStartOffset,processedChildEndOffset:chunk.metadata.processedChildEndOffset} : {})})),splitter:prepared.splitter};
  } finally {clearTimeout(timer);signal.removeEventListener('abort',onAbort);controller.signal.removeEventListener('abort',rejectCancelled);}
}
