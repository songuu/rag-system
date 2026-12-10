import type {ResolvedKnowledgeConfig} from '../knowledge/config-resolver';
import type {IngestionJob,IngestionScope,IngestionSubmitter} from './ingestion-job-store';

export const INGESTION_MANUAL_RETRY_MAX_DEPTH=3;
export const INGESTION_RETRY_COPY_TIMEOUT_MS=120_000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export interface IngestionRetryIdentity {parentRequestId:string;retryRequestId:string}
export type AcceptIngestionRetryInput=IngestionScope&IngestionSubmitter&IngestionRetryIdentity&{
  knowledge:ResolvedKnowledgeConfig;signal?:AbortSignal;
};
export type ReadIngestionRetryInput=IngestionScope&IngestionSubmitter&IngestionRetryIdentity;
export interface IngestionRetryReceipt extends IngestionRetryIdentity {
  rootRequestId:string;depth:number;job:IngestionJob;replayed:boolean;
}
export interface IngestionRetryStore {
  acceptRetry(input:AcceptIngestionRetryInput):Promise<IngestionRetryReceipt>;
  getRetry(input:ReadIngestionRetryInput):Promise<IngestionRetryReceipt|null>;
}
const ERRORS={
  INGESTION_RETRY_INVALID:[400,'The ingestion retry request is invalid.'],
  INGESTION_RETRY_NOT_FOUND:[404,'The requested resource is unavailable.'],
  INGESTION_RETRY_NOT_ELIGIBLE:[409,'This task cannot be accepted for retry. Inspect its current publication state.'],
  INGESTION_RETRY_SOURCE_UNAVAILABLE:[409,'The retained source is unavailable. Select the original file again.'],
  INGESTION_RETRY_LIMIT:[409,'The manual retry limit has been reached.'],
  INGESTION_RETRY_CONFLICT:[409,'The retry identity is already bound to different input or another child.'],
  INGESTION_RETRY_CANCELLED:[409,'The retry acceptance was cancelled before completion.'],
  INGESTION_RETRY_UNAVAILABLE:[503,'Ingestion retry is temporarily unavailable.'],
  INGESTION_RETRY_UNKNOWN:[503,'The retry outcome is unknown. Inspect the original retry identity before continuing.'],
} as const;
export type IngestionRetryErrorCode=keyof typeof ERRORS;
export class IngestionRetryError extends Error {
  readonly status:number;
  readonly code:IngestionRetryErrorCode;
  readonly parentRequestId?:string;
  readonly retryRequestId?:string;
  constructor(code:IngestionRetryErrorCode,options:Partial<IngestionRetryIdentity>&{cause?:unknown}={}){
    super(ERRORS[code][1],{cause:options.cause});this.name='IngestionRetryError';
    this.code=code;this.status=ERRORS[code][0];this.parentRequestId=options.parentRequestId;this.retryRequestId=options.retryRequestId;
  }
}

/** Identity is supplied by the caller; scope, source and authority are derived on the server. */
export function parseIngestionRetryIdentity(value:unknown):IngestionRetryIdentity {
  if(!value||typeof value!=='object'||Array.isArray(value)
    ||![Object.prototype,null].includes(Object.getPrototypeOf(value))
    ||Reflect.ownKeys(value).length!==2||!Object.hasOwn(value,'parentRequestId')||!Object.hasOwn(value,'retryRequestId'))throw new IngestionRetryError('INGESTION_RETRY_INVALID');
  const {parentRequestId,retryRequestId}=value as Record<string,unknown>;
  if(typeof parentRequestId!=='string'||!UUID.test(parentRequestId)||typeof retryRequestId!=='string'||!UUID.test(retryRequestId)
    ||parentRequestId.toLowerCase()===retryRequestId.toLowerCase())throw new IngestionRetryError('INGESTION_RETRY_INVALID');
  return {parentRequestId:parentRequestId.toLowerCase(),retryRequestId:retryRequestId.toLowerCase()};
}

export function parseIngestionRetryQuery(query:URLSearchParams):IngestionRetryIdentity {
  if(query.getAll('action').length!==1||query.get('action')!=='retry'
    ||query.getAll('parentRequestId').length!==1||query.getAll('retryRequestId').length!==1
    ||[...query.keys()].some(key=>!['action','parentRequestId','retryRequestId'].includes(key)))throw new IngestionRetryError('INGESTION_RETRY_INVALID');
  return parseIngestionRetryIdentity({parentRequestId:query.get('parentRequestId'),retryRequestId:query.get('retryRequestId')});
}

/** Never spread a stored job into an HTTP response: it includes identity and source metadata. */
export function ingestionRetryAcknowledgement(receipt:IngestionRetryReceipt){
  let identity:IngestionRetryIdentity;
  try{identity=parseIngestionRetryIdentity({parentRequestId:receipt.parentRequestId,retryRequestId:receipt.retryRequestId});}
  catch(cause){throw new IngestionRetryError('INGESTION_RETRY_UNAVAILABLE',{cause});}
  if(!UUID.test(receipt.rootRequestId)||!Number.isInteger(receipt.depth)||receipt.depth<1||receipt.depth>INGESTION_MANUAL_RETRY_MAX_DEPTH
    ||receipt.job.requestId!==identity.retryRequestId||receipt.job.documentId!==`upload:${identity.retryRequestId}`
    ||!['queued','running','prepared','failed','cancelled'].includes(receipt.job.state)||typeof receipt.replayed!=='boolean')throw new IngestionRetryError('INGESTION_RETRY_UNAVAILABLE');
  return {success:true as const,status:'accepted' as const,...identity,rootRequestId:receipt.rootRequestId.toLowerCase(),depth:receipt.depth,
    requestId:receipt.job.requestId,documentId:receipt.job.documentId,ingestionState:receipt.job.state,replayed:receipt.replayed,backendVerified:false as const};
}

export function ingestionRetryFailure(error:IngestionRetryError){
  const safe={success:false as const,error:{code:error.code,message:error.message}};
  if(error.code!=='INGESTION_RETRY_UNKNOWN')return safe;
  let identity:IngestionRetryIdentity|undefined;
  try{identity=parseIngestionRetryIdentity({parentRequestId:error.parentRequestId,retryRequestId:error.retryRequestId});}catch{/* Invalid internal metadata must not become a public request identity. */}
  return {...safe,status:'unknown' as const,...(identity?{...identity,requestId:identity.retryRequestId,documentId:`upload:${identity.retryRequestId}`}:{})};
}
