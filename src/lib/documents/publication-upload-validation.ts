import { INGESTION_PREVIEW_MAX_BYTES, IngestionError } from './ingestion-job-store';
import { parseDocumentMetadata } from './document-metadata';

export function validatePublicationUploadMetadata(input: Record<string, unknown>) {
  if (typeof input.filename !== 'string' || input.filename !== input.filename.trim() || !input.filename
    || input.filename.length > 200 || /[\\/\u0000-\u001f\u007f]/.test(input.filename)
    || !/\.(txt|md|markdown|pdf|docx|xlsx|csv|json)$/i.test(input.filename)
    || typeof input.contentType !== 'string' || !input.contentType.trim() || input.contentType.length > 200
    || typeof input.requestId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId)
    || input.expectedChunkHash !== undefined && (typeof input.expectedChunkHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input.expectedChunkHash))) {
    throw new IngestionError('INGESTION_INVALID');
  }
  const requestId = input.requestId.toLowerCase();
  return { requestId, filename: input.filename, contentType: input.contentType,
    documentId: `upload:${requestId}`,
    ...(input.expectedChunkHash === undefined ? {} : { expectedChunkHash: input.expectedChunkHash as string }),
    ...(input.documentMetadata===undefined?{}:{documentMetadata:parseDocumentMetadata(input.documentMetadata)}) };
}

/** The legacy preview envelope stays small; raw ingestion has a separate streaming limit. */
export function validatePublicationUpload(input: Record<string, unknown>) {
  try {
  const metadata = validatePublicationUploadMetadata(input);
  if (Object.keys(input).some(key => !['filename', 'contentType', 'contentBase64', 'requestId', 'expectedChunkHash', 'documentMetadata'].includes(key))
    || typeof input.contentBase64 !== 'string' || input.contentBase64.length > 2_800_000) throw new IngestionError('INGESTION_INVALID');
  const bytes = Buffer.from(input.contentBase64, 'base64');
  if (!bytes.length || bytes.length > INGESTION_PREVIEW_MAX_BYTES || bytes.toString('base64') !== input.contentBase64) throw new IngestionError('INGESTION_INVALID');
  return { ...metadata, bytes };
  } catch (cause) {
    if (!(cause instanceof IngestionError)) throw cause;
    throw Object.assign(new Error('Invalid publication request.', { cause }), { code: cause.code, status: cause.status });
  }
}
