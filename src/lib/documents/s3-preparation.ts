import {createHash} from 'node:crypto';
import {canonicalJson} from '../rag/eval/canonical-json';
import {captureS3ObjectSelection,captureS3ObjectSelections,readS3ObservedObject,planS3Sync,S3ConnectorError,type S3ConnectorConfig} from './s3-connector';
import {preparePublicationDocument} from './publication-preparation';
import {resolvePublicationPreparationSettings} from './preparation-settings';
import {DocumentPreparationError} from './document-preparation-error';
export const S3_PREPARATION_LIMITS=Object.freeze({timeoutMs:30000});
type Code='S3_PREPARATION_UNAVAILABLE'|'S3_PREPARATION_SETTINGS_CHANGED'|'S3_PREPARATION_FAILED'|'S3_PREPARATION_LIMIT'
  |'S3_PREPARATION_CANCELLED'|'S3_PREPARATION_TIMEOUT'|'S3_PREPARATION_OCR_REQUIRED'|'S3_PREPARATION_OCR_UNSUPPORTED';
export class S3PreparationError extends Error{
  readonly code:Code;
  constructor(code:Code){super('S3 offline preparation failed: '+code);this.name='S3PreparationError';this.code=code;}
}

export const S3_BATCH_LIMITS=Object.freeze({objects:64,bytes:8*1024*1024,chunks:10000,timeoutMs:60000});
type BatchCode='S3_BATCH_INVALID'|'S3_BATCH_LIMIT'|'S3_BATCH_CANCELLED'|'S3_BATCH_TIMEOUT'|'S3_BATCH_SETTINGS_CHANGED'|'S3_BATCH_FAILED';
export class S3BatchPreparationError extends Error{
  readonly code:BatchCode;
  constructor(code:BatchCode){super('S3 offline batch preparation failed: '+code);this.name='S3BatchPreparationError';this.code=code;}
}
function batchFail(code:BatchCode):never{throw new S3BatchPreparationError(code);}
const digest=(value:unknown)=>'sha256:'+createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Prepare every observed object, keeping child prefixes and the root marker explicitly unread. */
export function prepareS3Batch(config:S3ConnectorConfig,observation:unknown,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return prepareS3Selection(config,observation,options);
}

/** Compare observations only: unchanged content is neither prepared nor treated as a reusable publication. */
export function prepareS3Delta(config:S3ConnectorConfig,observation:unknown,previous:unknown,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return prepareS3Selection(config,observation,options,{previous});
}

async function prepareS3Selection(config:S3ConnectorConfig,observation:unknown,options:{fetch?:typeof fetch;signal?:AbortSignal},delta?:{previous:unknown}){
  const caller=options.signal,providerFetch=options.fetch,expires=performance.now()+S3_BATCH_LIMITS.timeoutMs;
  const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),S3_BATCH_LIMITS.timeoutMs),signal=AbortSignal.any([timeout.signal,...(caller?[caller]:[])]);
  const check=()=>{if(caller?.aborted)batchFail('S3_BATCH_CANCELLED');if(signal.aborted||performance.now()>=expires)batchFail('S3_BATCH_TIMEOUT');};
  try{
    check();if(delta&&delta.previous===undefined)batchFail('S3_BATCH_INVALID');
    const initial=recipe(),plan=planS3Sync(observation,delta?.previous),entries=delta?[...plan.added,...plan.changed.map(item=>item.after)]:plan.added,
      keys=entries.filter(item=>item.kind==='object').map(item=>item.key).sort();
    if(keys.length>S3_BATCH_LIMITS.objects)batchFail('S3_BATCH_LIMIT');
    // Own all metadata, credentials and selected formats before the first GET, including an empty set.
    const selected=captureS3ObjectSelections(config,observation,keys);
    if(selected.observation.digest!==plan.observationDigest||digest(selected.config.source)!==plan.sourceDigest)batchFail('S3_BATCH_FAILED');
    if(initial.settings.ocrEnabled&&selected.objects.some(item=>item.format==='pdf'))fail('S3_PREPARATION_OCR_UNSUPPORTED');
    if(selected.objects.reduce((sum,item)=>sum+item.entry.size,0)>S3_BATCH_LIMITS.bytes)batchFail('S3_BATCH_LIMIT');
    const checkRecipe=()=>{try{if(recipe().key===initial.key)return;}catch{/* Unavailable settings after admission are explicit batch drift. */}batchFail('S3_BATCH_SETTINGS_CHANGED');};
    const objects:Array<Awaited<ReturnType<typeof prepareS3Document>>['receipt']>=[];let sourceBytes=0,chunkCount=0;
    for(const item of selected.objects){
      check();checkRecipe();const {receipt}=await prepareS3Document(selected.config,selected.observation,item.entry.key,{fetch:providerFetch,signal});check();checkRecipe();
      sourceBytes+=receipt.sourceBytes;chunkCount+=receipt.chunkCount;
      if(sourceBytes>S3_BATCH_LIMITS.bytes||chunkCount>S3_BATCH_LIMITS.chunks)batchFail('S3_BATCH_LIMIT');objects.push(receipt);
    }
    check();checkRecipe();
    const selection=delta?{schemaVersion:'s3-delta-preparation/v1',baselineDigest:plan.baselineDigest,baselinePreparationVerified:false,
      addedKeys:Object.freeze(plan.added.map(item=>item.key)),changedKeys:Object.freeze(plan.changed.map(item=>item.after.key)),
      unchangedMetadataKeys:Object.freeze([...plan.unchangedMetadata]),unchangedDisposition:'not-prepared-or-reused',
      noLongerVisible:Object.freeze(plan.noLongerVisible.map(item=>Object.freeze({...item}))),prefixMarkerChanged:plan.prefixMarkerChanged}
      :{schemaVersion:'s3-batch-preparation/v1'};
    const base={...selection,status:'completed',scopeMode:'direct-children',sourceDigest:plan.sourceDigest,
      observationDigest:plan.observationDigest,preparationRecipeDigest:digest(['s3-batch-recipe/v1',initial.key]),observedEntryCount:selected.observation.entries.length,
      objectCount:objects.length,sourceBytes,chunkCount,objects:Object.freeze(objects),
      unreadPrefixKeys:Object.freeze(selected.observation.entries.filter(item=>item.kind==='prefix').map(item=>item.key)),
      unreadPrefixMarkerKey:selected.observation.prefixMarker?.key??null,
      contentVerification:delta?(objects.length?'selected-objects-read-and-hashed':'no-selected-objects'):(objects.length?'objects-read-and-hashed':'no-objects'),
      knowledgeRevisionVerified:false,permissionMapping:'unverified',queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    let manifestDigest:string;try{manifestDigest=digest(base);}catch{return batchFail('S3_BATCH_LIMIT');}
    check();return Object.freeze({...base,manifestDigest});
  }catch(error){
    check();if(error instanceof S3BatchPreparationError||error instanceof S3PreparationError||error instanceof S3ConnectorError)throw error;
    return batchFail('S3_BATCH_FAILED');
  }finally{clearTimeout(timer);}
}
function fail(code:Code):never{throw new S3PreparationError(code);}
function recipe(){try{const settings=resolvePublicationPreparationSettings();if(settings.parser!=='builtin')fail('S3_PREPARATION_UNAVAILABLE');return {settings,key:canonicalJson(settings)};}catch{return fail('S3_PREPARATION_UNAVAILABLE');}}

/** Real preparation evidence only, without actor/KB revision/ACL or publication authority. */
export async function prepareS3Document(config:S3ConnectorConfig,observation:unknown,key:unknown,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  const caller=options.signal,providerFetch=options.fetch,expires=performance.now()+S3_PREPARATION_LIMITS.timeoutMs;
  const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),S3_PREPARATION_LIMITS.timeoutMs),signal=AbortSignal.any([timeout.signal,...(caller?[caller]:[])]);
  const check=()=>{if(caller?.aborted)fail('S3_PREPARATION_CANCELLED');if(signal.aborted||performance.now()>=expires)fail('S3_PREPARATION_TIMEOUT');};
  try{
    check();const initial=recipe(),selected=captureS3ObjectSelection(config,observation,key);
    if(selected.format==='pdf'&&initial.settings.ocrEnabled)fail('S3_PREPARATION_OCR_UNSUPPORTED');
    const checkRecipe=()=>{try{if(recipe().key===initial.key)return;}catch{/* Map unavailable settings after admission to explicit drift. */}fail('S3_PREPARATION_SETTINGS_CHANGED');};
    const source=await readS3ObservedObject(selected.config,selected.observation,selected.entry.key,{fetch:providerFetch,signal});check();checkRecipe();
    const prepared=await preparePublicationDocument(source.bytes,source.filename,{},signal);check();checkRecipe();
    const receipt=Object.freeze({schemaVersion:'s3-preparation/v1',sourceDigest:source.sourceDigest,observationDigest:source.observationDigest,sourceBindingDigest:source.sourceBindingDigest,
      key:source.entry.key,etag:source.entry.etag,filename:source.filename,sourceByteHash:source.sourceByteHash,sourceBytes:source.bytes.length,
      etagMatched:true,byteLengthMatched:true,contentVerification:'read-and-hashed',documentVersion:prepared.documentVersion,chunkHash:prepared.chunkHash,
      configurationDigest:prepared.configurationDigest,sourceTextHash:prepared.sourceTextHash,chunkCount:prepared.chunks.length,ocrState:prepared.ocrState,
      knowledgeRevisionVerified:false,permissionMapping:'unverified',queueDispatched:false,checkpointAdvanced:false,productionCapable:false});
    return {prepared,receipt};
  }catch(error){
    check();if(error instanceof S3ConnectorError||error instanceof S3PreparationError)throw error;
    if(error instanceof DocumentPreparationError){if(error.code==='DOCUMENT_BUDGET_EXCEEDED')fail('S3_PREPARATION_LIMIT');if(error.code==='DOCUMENT_OCR_REQUIRED')fail('S3_PREPARATION_OCR_REQUIRED');if(error.code==='DOCUMENT_OCR_UNSUPPORTED')fail('S3_PREPARATION_OCR_UNSUPPORTED');}
    return fail('S3_PREPARATION_FAILED');
  }finally{clearTimeout(timer);}
}
