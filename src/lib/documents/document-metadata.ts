import { canonicalJson } from '../rag/eval/canonical-json';
import type { MetadataField } from '../knowledge/config-schema';
import { parseDocumentMetadataValues } from './metadata-form-contract';
import { RequestValidationError } from '../security/request-validation';

export type DocumentMetadata = Record<string,string|number|boolean|null>;
export const DOCUMENT_METADATA_MAX_BYTES = 4096;

/** Values never spread into server identity. Without fields only the envelope
 * is checked; a frozen schema additionally checks declared types and presence. */
export function parseDocumentMetadata(value:unknown,fields?:readonly MetadataField[]):DocumentMetadata {
  try {
    const encoded=canonicalJson(value===undefined?{}:value);
    if(Buffer.byteLength(encoded,'utf8')>DOCUMENT_METADATA_MAX_BYTES)throw new Error('budget');
    return parseDocumentMetadataValues(JSON.parse(encoded),fields);
  } catch {
    throw new RequestValidationError('DOCUMENT_METADATA_INVALID','Document metadata does not match the knowledge schema or exceeds its budget.',422);
  }
}
