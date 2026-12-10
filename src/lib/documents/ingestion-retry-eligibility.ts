import type {IngestionScope,IngestionSubmitter} from './ingestion-job-store';
import {IngestionRetryError} from './ingestion-retry';

export const INGESTION_RETRY_ELIGIBILITY_REASONS=['AVAILABLE','ALREADY_RETRIED','INTAKE_PAUSED','NOT_FAILED',
  'NOT_ELIGIBLE','SOURCE_UNAVAILABLE','CONFIGURATION_CHANGED','MODEL_NOT_ALLOWED','LIMIT_REACHED'] as const;
export type IngestionRetryEligibilityReason=typeof INGESTION_RETRY_ELIGIBILITY_REASONS[number];
export type IngestionRetryEligibilityInput=IngestionScope&IngestionSubmitter&{parentRequestId:string};
export interface IngestionRetryEligibilityChild {
  readonly retryRequestId:string;
  readonly rootRequestId:string;
  readonly depth:number;
  readonly ingestionState:'queued'|'running'|'prepared'|'failed'|'cancelled';
  readonly createdAt:string;
}
export interface IngestionRetryEligibility {
  readonly success:true;
  readonly parentRequestId:string;
  readonly backendVerified:false;
  readonly eligibility:Readonly<{allowed:boolean;reason:IngestionRetryEligibilityReason}>;
  readonly child?:Readonly<IngestionRetryEligibilityChild>;
}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function identifier(value:unknown):string{
  if(typeof value!=='string'||!UUID.test(value))throw new IngestionRetryError('INGESTION_RETRY_INVALID');
  return value.toLowerCase();
}
function record(value:unknown):Record<string,unknown>|null{
  return value!==null&&typeof value==='object'&&!Array.isArray(value)
    &&[Object.prototype,null].includes(Object.getPrototypeOf(value))?value as Record<string,unknown>:null;
}
function exact(value:Record<string,unknown>,keys:readonly string[]):boolean{
  return Reflect.ownKeys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
}
function canonicalDate(value:unknown):value is string{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))return false;
  const date=new Date(value);return Number.isFinite(date.getTime())&&date.toISOString()===value;
}

export function parseIngestionRetryEligibilityQuery(params:URLSearchParams):string{
  if(params.getAll('action').length!==1||params.get('action')!=='retry-eligibility'
    ||params.getAll('parentRequestId').length!==1||[...params.keys()].some(key=>!['action','parentRequestId'].includes(key)))
    throw new IngestionRetryError('INGESTION_RETRY_INVALID');
  return identifier(params.get('parentRequestId'));
}

/** Client-safe projection: eligibility is admission advice, never a source SHA or publication proof. */
export function parseIngestionRetryEligibility(value:unknown,expectedParentRequestId:string):IngestionRetryEligibility{
  const parentRequestId=identifier(expectedParentRequestId),body=record(value),eligibility=record(body?.eligibility);
  if(!body||!exact(body,body.child===undefined?['success','parentRequestId','backendVerified','eligibility']:
    ['success','parentRequestId','backendVerified','eligibility','child'])||body.success!==true||body.parentRequestId!==parentRequestId
    ||body.backendVerified!==false||!eligibility||!exact(eligibility,['allowed','reason'])
    ||typeof eligibility.allowed!=='boolean'||!INGESTION_RETRY_ELIGIBILITY_REASONS.includes(eligibility.reason as IngestionRetryEligibilityReason)
    ||eligibility.allowed!==(eligibility.reason==='AVAILABLE')
    ||(body.child!==undefined)!==(eligibility.reason==='ALREADY_RETRIED'))throw new IngestionRetryError('INGESTION_RETRY_UNAVAILABLE');
  let child:IngestionRetryEligibilityChild|undefined;
  if(body.child!==undefined){
    const item=record(body.child);
    if(!item||!exact(item,['retryRequestId','rootRequestId','depth','ingestionState','createdAt'])
      ||typeof item.retryRequestId!=='string'||!UUID.test(item.retryRequestId)||item.retryRequestId!==item.retryRequestId.toLowerCase()
      ||item.retryRequestId===parentRequestId||typeof item.rootRequestId!=='string'||!UUID.test(item.rootRequestId)
      ||item.rootRequestId!==item.rootRequestId.toLowerCase()||item.rootRequestId===item.retryRequestId
      ||!Number.isInteger(item.depth)||Number(item.depth)<1||Number(item.depth)>3
      ||!['queued','running','prepared','failed','cancelled'].includes(String(item.ingestionState))||!canonicalDate(item.createdAt))
      throw new IngestionRetryError('INGESTION_RETRY_UNAVAILABLE');
    child=Object.freeze({retryRequestId:item.retryRequestId,rootRequestId:item.rootRequestId,depth:Number(item.depth),
      ingestionState:item.ingestionState as IngestionRetryEligibilityChild['ingestionState'],createdAt:item.createdAt});
  }
  return Object.freeze({success:true,parentRequestId,backendVerified:false,
    eligibility:Object.freeze({allowed:eligibility.allowed,reason:eligibility.reason as IngestionRetryEligibilityReason}),...(child?{child}:{})});
}

/** Stored jobs contain private source/authority data; copy only the declared child fields. */
export function projectIngestionRetryEligibility(parentRequestId:string,reason:IngestionRetryEligibilityReason,
  child?:IngestionRetryEligibilityChild):IngestionRetryEligibility{
  const parent=identifier(parentRequestId);
  return parseIngestionRetryEligibility({success:true,parentRequestId:parent,backendVerified:false,
    eligibility:{allowed:reason==='AVAILABLE',reason},...(child?{child:{retryRequestId:child.retryRequestId,
      rootRequestId:child.rootRequestId,depth:child.depth,ingestionState:child.ingestionState,createdAt:child.createdAt}}:{})},parent);
}
