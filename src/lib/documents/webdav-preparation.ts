import {createHash} from 'node:crypto';
import {canonicalJson} from '../rag/eval/canonical-json';
import {readWebDavObservedFile,captureWebDavFileSelection,planWebDavSync,WebDavConnectorError,type WebDavConnectorConfig} from './webdav-connector';
import {preparePublicationDocument} from './publication-preparation';
import {resolvePublicationPreparationSettings} from './preparation-settings';
import {DocumentPreparationError} from './document-preparation-error';

export const WEBDAV_PREPARATION_LIMITS=Object.freeze({timeoutMs:30000});
type Code='WEBDAV_PREPARATION_UNAVAILABLE'|'WEBDAV_PREPARATION_SETTINGS_CHANGED'|'WEBDAV_PREPARATION_FAILED'
  |'WEBDAV_PREPARATION_LIMIT'|'WEBDAV_PREPARATION_CANCELLED'|'WEBDAV_PREPARATION_TIMEOUT'|'WEBDAV_PREPARATION_OCR_REQUIRED'|'WEBDAV_PREPARATION_OCR_UNSUPPORTED';
export class WebDavPreparationError extends Error{
  readonly code:Code;
  constructor(code:Code){super('WebDAV offline preparation failed: '+code);this.name='WebDavPreparationError';this.code=code;}
}
function fail(code:Code):never{throw new WebDavPreparationError(code);}
function recipe(){
  try{const settings=resolvePublicationPreparationSettings();if(settings.parser!=='builtin')fail('WEBDAV_PREPARATION_UNAVAILABLE');return {settings,key:canonicalJson(settings)};}
  catch{return fail('WEBDAV_PREPARATION_UNAVAILABLE');}
}
function assertOcrPolicy(ocrEnabled:boolean,files:readonly {format:string}[]){
  if(ocrEnabled&&files.some(file=>file.format==='pdf'))fail('WEBDAV_PREPARATION_OCR_UNSUPPORTED');
}
/** Bounded local preparation evidence, never a KB recipe, ACL grant or queue handoff. */
export async function prepareWebDavDocument(config:WebDavConnectorConfig,observation:unknown,href:unknown,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  const caller=options.signal,providerFetch=options.fetch,expires=performance.now()+WEBDAV_PREPARATION_LIMITS.timeoutMs;
  const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),WEBDAV_PREPARATION_LIMITS.timeoutMs);
  const signal=AbortSignal.any([timeout.signal,...(caller?[caller]:[])]);
  const check=()=>{if(caller?.aborted)fail('WEBDAV_PREPARATION_CANCELLED');if(signal.aborted||performance.now()>=expires)fail('WEBDAV_PREPARATION_TIMEOUT');};
  try{
    check();const initialRecipe=recipe();
    const checkRecipe=()=>{let current:string;try{current=recipe().key;}catch{return fail('WEBDAV_PREPARATION_SETTINGS_CHANGED');}
      if(current!==initialRecipe.key)fail('WEBDAV_PREPARATION_SETTINGS_CHANGED');};
    const selected=captureWebDavFileSelection(config,observation,[href]);assertOcrPolicy(initialRecipe.settings.ocrEnabled,selected.files);
    const source=await readWebDavObservedFile(selected.config,selected.observation,selected.files[0].entry.href,{fetch:providerFetch,signal});check();checkRecipe();
    const prepared=await preparePublicationDocument(source.bytes,source.filename,{},signal);check();checkRecipe();
    const receipt=Object.freeze({schemaVersion:'webdav-preparation/v1',sourceDigest:source.sourceDigest,observationDigest:source.observationDigest,
      sourceBindingDigest:source.sourceBindingDigest,href:source.entry.href,etag:source.entry.etag,filename:source.filename,
      sourceByteHash:source.sourceByteHash,sourceBytes:source.bytes.length,etagMatched:true,byteLengthMatched:true,contentVerification:'read-and-hashed',
      documentVersion:prepared.documentVersion,chunkHash:prepared.chunkHash,configurationDigest:prepared.configurationDigest,
      sourceTextHash:prepared.sourceTextHash,chunkCount:prepared.chunks.length,ocrState:prepared.ocrState,
      knowledgeRevisionVerified:false,permissionMapping:'unverified',queueDispatched:false,checkpointAdvanced:false,productionCapable:false});
    return {prepared,receipt};
  }catch(error){
    check();if(error instanceof WebDavConnectorError||error instanceof WebDavPreparationError)throw error;
    if(error instanceof DocumentPreparationError&&error.code==='DOCUMENT_BUDGET_EXCEEDED')fail('WEBDAV_PREPARATION_LIMIT');
    if(error instanceof DocumentPreparationError&&error.code==='DOCUMENT_OCR_REQUIRED')fail('WEBDAV_PREPARATION_OCR_REQUIRED');
    if(error instanceof DocumentPreparationError&&error.code==='DOCUMENT_OCR_UNSUPPORTED')fail('WEBDAV_PREPARATION_OCR_UNSUPPORTED');
    return fail('WEBDAV_PREPARATION_FAILED');
  }finally{clearTimeout(timer);}
}

export const WEBDAV_BATCH_LIMITS=Object.freeze({files:64,bytes:8*1024*1024,chunks:10000,timeoutMs:60000});
type BatchCode='WEBDAV_BATCH_INVALID'|'WEBDAV_BATCH_LIMIT'|'WEBDAV_BATCH_CANCELLED'|'WEBDAV_BATCH_TIMEOUT'|'WEBDAV_BATCH_SETTINGS_CHANGED'|'WEBDAV_BATCH_FAILED';
export class WebDavBatchPreparationError extends Error{
  readonly code:BatchCode;
  constructor(code:BatchCode){super('WebDAV offline batch preparation failed: '+code);this.name='WebDavBatchPreparationError';this.code=code;}
}
function batchFail(code:BatchCode):never{throw new WebDavBatchPreparationError(code);}
const digest=(value:unknown)=>'sha256:'+createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Prepare every observed file, preserving collections as explicitly unread direct children. */
export function prepareWebDavBatch(config:WebDavConnectorConfig,observation:unknown,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return prepareWebDavSelection(config,observation,options);
}

/** A previous observation selects work; it proves neither preparation nor a committed checkpoint. */
export function prepareWebDavDelta(config:WebDavConnectorConfig,observation:unknown,previous:unknown,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return prepareWebDavSelection(config,observation,options,{previous});
}

async function prepareWebDavSelection(config:WebDavConnectorConfig,observation:unknown,options:{fetch?:typeof fetch;signal?:AbortSignal},delta?:{previous:unknown}){
  const caller=options.signal,providerFetch=options.fetch,expires=performance.now()+WEBDAV_BATCH_LIMITS.timeoutMs;
  const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),WEBDAV_BATCH_LIMITS.timeoutMs);
  const signal=AbortSignal.any([timeout.signal,...(caller?[caller]:[])]);
  const check=()=>{if(caller?.aborted)batchFail('WEBDAV_BATCH_CANCELLED');if(signal.aborted||performance.now()>=expires)batchFail('WEBDAV_BATCH_TIMEOUT');};
  try{
    check();if(delta&&delta.previous===undefined)batchFail('WEBDAV_BATCH_INVALID');
    const initialRecipe=recipe(),plan=planWebDavSync(observation,delta?.previous);
    const selectedEntries=delta?[...plan.added,...plan.changed.map(change=>change.after)]:plan.added;
    const hrefs=selectedEntries.filter(entry=>entry.kind==='file').map(entry=>entry.href).sort();
    if(hrefs.length>WEBDAV_BATCH_LIMITS.files)batchFail('WEBDAV_BATCH_LIMIT');
    // Own the entire source, selection and credentials and reject all unsupported files before any GET.
    const selected=captureWebDavFileSelection(config,observation,hrefs);
    assertOcrPolicy(initialRecipe.settings.ocrEnabled,selected.files);
    if(selected.observation.digest!==plan.observationDigest||digest(selected.config.source)!==plan.sourceDigest)batchFail('WEBDAV_BATCH_FAILED');
    if(selected.files.reduce((sum,file)=>sum+file.entry.contentLength,0)>WEBDAV_BATCH_LIMITS.bytes)batchFail('WEBDAV_BATCH_LIMIT');
    const checkRecipe=()=>{let current:string;try{current=recipe().key;}catch{return batchFail('WEBDAV_BATCH_SETTINGS_CHANGED');}
      if(current!==initialRecipe.key)batchFail('WEBDAV_BATCH_SETTINGS_CHANGED');};
    const files:Array<Awaited<ReturnType<typeof prepareWebDavDocument>>['receipt']>=[];let chunkCount=0,sourceBytes=0;
    for(const file of selected.files){
      check();checkRecipe();const {receipt}=await prepareWebDavDocument(selected.config,selected.observation,file.entry.href,{fetch:providerFetch,signal});
      check();checkRecipe();chunkCount+=receipt.chunkCount;sourceBytes+=receipt.sourceBytes;
      if(chunkCount>WEBDAV_BATCH_LIMITS.chunks||sourceBytes>WEBDAV_BATCH_LIMITS.bytes)batchFail('WEBDAV_BATCH_LIMIT');files.push(receipt);
    }
    check();checkRecipe();
    const selection=delta?{schemaVersion:'webdav-delta-preparation/v1',baselineDigest:plan.baselineDigest,baselinePreparationVerified:false,
      addedHrefs:Object.freeze(plan.added.map(entry=>entry.href)),changedHrefs:Object.freeze(plan.changed.map(change=>change.after.href)),
      unchangedMetadataHrefs:Object.freeze([...plan.unchangedMetadata]),unchangedDisposition:'not-prepared-or-reused',
      noLongerVisible:Object.freeze(plan.noLongerVisible.map(entry=>Object.freeze({...entry})))}:{schemaVersion:'webdav-batch-preparation/v1'};
    const base={...selection,status:'completed',scopeMode:'direct-children',sourceDigest:plan.sourceDigest,
      observationDigest:plan.observationDigest,preparationRecipeDigest:digest(['webdav-batch-recipe/v1',initialRecipe.key]),
      observedEntryCount:selected.observation.entries.length,fileCount:files.length,sourceBytes,chunkCount,files:Object.freeze(files),
      unreadCollectionHrefs:Object.freeze(selected.observation.entries.filter(entry=>entry.kind==='collection').map(entry=>entry.href)),
      contentVerification:delta?(files.length?'selected-files-read-and-hashed':'no-selected-files'):(files.length?'files-read-and-hashed':'no-files'),
      knowledgeRevisionVerified:false,permissionMapping:'unverified',
      queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    // Two individually bounded observations can exceed the canonical output budget when combined.
    let manifestDigest:string;try{manifestDigest=digest(base);}catch{return batchFail('WEBDAV_BATCH_LIMIT');}
    check();return Object.freeze({...base,manifestDigest});
  }catch(error){
    check();if(error instanceof WebDavBatchPreparationError||error instanceof WebDavPreparationError||error instanceof WebDavConnectorError)throw error;
    return batchFail('WEBDAV_BATCH_FAILED');
  }finally{clearTimeout(timer);}
}
