import {createHash} from 'node:crypto';
import {canonicalJson} from '../rag/eval/canonical-json';
import type {RagTrustLevel} from '../security/retrieval-scope';

export interface PreparedPublicationChunkPayload {
  chunkIndex:number;content:string;embeddingBase64:string;metadataJson:string;descriptorJson:string;
}
export interface PreparedPublicationChunkDescriptor {
  chunkIndex:number;trustLevel:RagTrustLevel;source:string|null;page:number|null;
  startOffset?:number;endOffset?:number;contentDigest:string;embeddingDigest:string;metadataDigest:string;
}
export interface DecodedPreparedPublicationChunk extends PreparedPublicationChunkPayload {
  descriptor:Readonly<PreparedPublicationChunkDescriptor>;
  metadata:Readonly<Record<string,unknown>>;
  vector:readonly number[];
}
export const PREPARED_PUBLICATION_CHUNK_MAX_BYTES=256*1024;
const SHA=/^sha256:[a-f0-9]{64}$/;
const TRUST=new Set(['trusted','reviewed','external','quarantined']);
const PAYLOAD_FIELDS=['chunkIndex','content','embeddingBase64','metadataJson','descriptorJson'];
const DESCRIPTOR_FIELDS=['chunkIndex','trustLevel','source','page','contentDigest','embeddingDigest','metadataDigest'];

/** Validates one immutable prepared item without loading its source or sibling chunks.
 * The digest is supplied by the authoritative manifest reader, not this decoder. */
export function decodePreparedPublicationChunk(input:{payload:unknown;chunkIndex:number;dimension:number;sourceDescriptorDigest:string}):DecodedPreparedPublicationChunk {
  try {
    const chunkIndex=integer(input.chunkIndex,0,999),dimension=integer(input.dimension,1,65536);
    if(typeof input.sourceDescriptorDigest!=='string'||!SHA.test(input.sourceDescriptorDigest))throw invalid();
    // Canonicalization rejects proxies, accessors, malformed Unicode and non-JSON values
    // before any property on the caller's payload is read.
    const encoded=canonicalJson(input.payload);
    if(Buffer.byteLength(encoded,'utf8')>PREPARED_PUBLICATION_CHUNK_MAX_BYTES)throw invalid();
    const payload=closed(JSON.parse(encoded),PAYLOAD_FIELDS);
    if(payload.chunkIndex!==chunkIndex||typeof payload.content!=='string'||!payload.content.trim()
      ||Buffer.byteLength(payload.content,'utf8')>65000||typeof payload.embeddingBase64!=='string'
      ||typeof payload.metadataJson!=='string'||typeof payload.descriptorJson!=='string')throw invalid();
    const value=JSON.parse(payload.descriptorJson) as Record<string,unknown>;
    if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();
    const hasOffsets=Object.hasOwn(value,'startOffset')||Object.hasOwn(value,'endOffset');
    const descriptor=closed(value,hasOffsets?[...DESCRIPTOR_FIELDS,'startOffset','endOffset']:DESCRIPTOR_FIELDS);
    if(canonicalJson(descriptor)!==payload.descriptorJson||descriptor.chunkIndex!==chunkIndex
      ||typeof descriptor.trustLevel!=='string'||!TRUST.has(descriptor.trustLevel)
      ||sha(payload.descriptorJson)!==input.sourceDescriptorDigest)throw invalid();
    if(descriptor.source!==null)text(descriptor.source,8000);
    if(descriptor.page!==null)integer(descriptor.page,0,Number.MAX_SAFE_INTEGER);
    if(hasOffsets&&integer(descriptor.endOffset,0,Number.MAX_SAFE_INTEGER)<integer(descriptor.startOffset,0,Number.MAX_SAFE_INTEGER))throw invalid();
    for(const key of ['contentDigest','embeddingDigest','metadataDigest'])if(typeof descriptor[key]!=='string'||!SHA.test(descriptor[key]))throw invalid();
    const bytes=Buffer.from(payload.embeddingBase64,'base64');
    if(bytes.length!==dimension*4||bytes.toString('base64')!==payload.embeddingBase64)throw invalid();
    const vector:number[]=[];
    for(let index=0;index<dimension;index++){
      const coordinate=bytes.readFloatLE(index*4);if(!Number.isFinite(coordinate))throw invalid();vector.push(Object.is(coordinate,-0)?0:coordinate);
    }
    const metadata=JSON.parse(payload.metadataJson) as unknown;
    if(!metadata||typeof metadata!=='object'||Array.isArray(metadata)||canonicalJson(metadata)!==payload.metadataJson
      ||descriptor.contentDigest!==sha(payload.content)||descriptor.embeddingDigest!==sha(bytes)||descriptor.metadataDigest!==sha(payload.metadataJson))throw invalid();
    return deepFreeze({chunkIndex,content:payload.content,embeddingBase64:payload.embeddingBase64,metadataJson:payload.metadataJson,
      descriptorJson:payload.descriptorJson,descriptor:descriptor as unknown as PreparedPublicationChunkDescriptor,
      metadata:metadata as Record<string,unknown>,vector});
  }catch{throw invalid();}
}
function closed(value:unknown,fields:readonly string[]):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==[...fields].sort().join(','))throw invalid();
  return value as Record<string,unknown>;
}
function integer(value:unknown,min:number,max:number):number{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw invalid();return value;}
function text(value:unknown,max:number):string{if(typeof value!=='string'||!value||value!==value.trim()||Buffer.byteLength(value,'utf8')>max||/[\u0000-\u001f\u007f]/.test(value))throw invalid();return value;}
function sha(value:string|Uint8Array):string{return 'sha256:'+createHash('sha256').update(value).digest('hex');}
function deepFreeze<T>(value:T):T{if(value&&typeof value==='object'){Object.freeze(value);for(const child of Object.values(value))deepFreeze(child);}return value;}
function invalid():Error{return new Error('Invalid prepared publication chunk.');}
