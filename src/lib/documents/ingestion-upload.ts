import type { ResolvedKnowledgeConfig } from '../knowledge/config-resolver';
import { INGESTION_MAX_SOURCE_BYTES, INGESTION_SOURCE_CHUNK_BYTES, IngestionError,
  type IngestionJobStore, type IngestionScope, type IngestionSubmitter } from './ingestion-job-store';
import { validatePublicationUpload, validatePublicationUploadMetadata } from './publication-upload-validation';

interface Dependencies {
  store: Pick<IngestionJobStore, 'accept'>;
  resolveKnowledge: (scope: IngestionScope) => Promise<ResolvedKnowledgeConfig>;
}

/** Authenticated callers pass the server scope; no provider or parser is constructed here. */
export async function receiveIngestionUpload(request: Request, context: IngestionScope & IngestionSubmitter, dependencies: Dependencies) {
  const raw = request.headers.has('x-rag-request-id') || request.headers.has('x-rag-filename');
  let metadata, source: AsyncIterable<Uint8Array>;
  if (raw) {
    const encoded = request.headers.get('x-rag-filename');
    if (!encoded || encoded.length > 2048) throw new IngestionError('INGESTION_INVALID');
    let filename;
    try { filename = decodeURIComponent(encoded); } catch (cause) { throw new IngestionError('INGESTION_INVALID', { cause }); }
    let documentMetadata:unknown;
    const metadataHeader=request.headers.get('x-rag-document-metadata');
    if(metadataHeader!==null){
      if(metadataHeader.length>12288)throw new IngestionError('INGESTION_INVALID');
      try{documentMetadata=JSON.parse(decodeURIComponent(metadataHeader));}catch(cause){throw new IngestionError('INGESTION_INVALID',{cause});}
    }
    metadata = validatePublicationUploadMetadata({ filename, requestId: request.headers.get('x-rag-request-id'),
      ...(metadataHeader===null?{}:{documentMetadata}),
      contentType: request.headers.get('content-type') ?? 'application/octet-stream',
      ...(request.headers.has('x-rag-expected-chunk-hash') ? { expectedChunkHash: request.headers.get('x-rag-expected-chunk-hash') } : {}) });
    validateLength(request, INGESTION_MAX_SOURCE_BYTES);
    source = ingestionSource(request, INGESTION_MAX_SOURCE_BYTES);
  } else {
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new IngestionError('INGESTION_INVALID');
    const buffers = [];
    for await (const chunk of ingestionSource(request, 3 * 1024 * 1024)) buffers.push(Buffer.from(chunk));
    let body;
    try { body = JSON.parse(Buffer.concat(buffers).toString('utf8')); }
    catch (cause) { throw new IngestionError('INGESTION_INVALID', { cause }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new IngestionError('INGESTION_INVALID');
    const validated = validatePublicationUpload(body);
    metadata = validated;
    source = (async function* () { yield validated.bytes; })();
  }
  const scope = { tenantId: context.tenantId, corpusId: context.corpusId };
  const knowledge = await dependencies.resolveKnowledge(scope);
  return dependencies.store.accept({ ...metadata, scope, knowledge, source, signal: request.signal,
    ...(request.headers.has('x-rag-knowledge-config-revision')?{expectedKnowledgeRevision:request.headers.get('x-rag-knowledge-config-revision')!}:{}),
    actorId: context.actorId, accessMode: context.accessMode, role: context.role,
    ...(context.apiCredentialId ? { apiCredentialId: context.apiCredentialId } : {}) });
}

/** Yield slices under backpressure; only the bounded legacy envelope is buffered by its caller. */
export async function* ingestionSource(request: Request, maxBytes: number,
  options: { idleTimeoutMs?: number; totalTimeoutMs?: number } = {}): AsyncGenerator<Uint8Array> {
  const expected = validateLength(request, maxBytes);
  if (!request.body || request.signal.aborted) throw new IngestionError('INGESTION_INVALID');
  const reader = request.body.getReader();
  const deadline = Date.now() + (options.totalTimeoutMs ?? 120_000);
  let total = 0, completed = false;
  try {
    for (;;) {
      const remaining = Math.min(options.idleTimeoutMs ?? 15_000, deadline - Date.now());
      if (remaining <= 0 || request.signal.aborted) throw new IngestionError('INGESTION_INVALID');
      let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined;
      const read = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          abort = () => reject(new IngestionError('INGESTION_INVALID'));
          request.signal.addEventListener('abort', abort, { once: true });
          timer = setTimeout(abort, remaining);
          if (request.signal.aborted) abort();
        }),
      ]).finally(() => { if (timer) clearTimeout(timer); if (abort) request.signal.removeEventListener('abort', abort); });
      if (read.done) break;
      if (!(read.value instanceof Uint8Array)) throw new IngestionError('INGESTION_INVALID');
      total += read.value.byteLength;
      if (total > maxBytes) throw new IngestionError('INGESTION_TOO_LARGE');
      for (let offset = 0; offset < read.value.byteLength; offset += INGESTION_SOURCE_CHUNK_BYTES) {
        if (request.signal.aborted || Date.now() >= deadline) throw new IngestionError('INGESTION_INVALID');
        yield read.value.subarray(offset, offset + INGESTION_SOURCE_CHUNK_BYTES);
      }
    }
    if (!total || expected !== null && expected !== total) throw new IngestionError('INGESTION_INVALID');
    completed = true;
  } finally {
    if (!completed) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function validateLength(request: Request, maxBytes: number): number | null {
  const raw = request.headers.get('content-length');
  if (raw === null) return null;
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) throw new IngestionError('INGESTION_INVALID');
  const length = Number(raw);
  if (length > maxBytes) throw new IngestionError('INGESTION_TOO_LARGE');
  return length;
}
