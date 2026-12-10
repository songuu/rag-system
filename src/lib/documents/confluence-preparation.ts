import { createHash } from 'node:crypto';
import { canonicalJson } from '../rag/eval/canonical-json';
import { ConfluenceConnectorError, planConfluenceSync } from './confluence-connector';
import { ConfluenceContentError, projectConfluencePage } from './confluence-content';
import { resolvePublicationPreparationSettings } from './preparation-settings';
import { preparePublicationDocument } from './publication-preparation';

type PreparationCode = 'CONFLUENCE_PREPARATION_UNAVAILABLE' | 'CONFLUENCE_PREPARATION_FAILED' | 'CONFLUENCE_PREPARATION_CANCELLED';
export class ConfluencePagePreparationError extends Error {
  readonly code: PreparationCode;
  constructor(code: PreparationCode) {
    super('Confluence offline preparation failed: ' + code);
    this.name = 'ConfluencePagePreparationError'; this.code = code;
  }
}

/** Produces local evidence only. No KB recipe, ACL grant, embedding, or queue authority is inferred. */
export async function prepareConfluencePage(observation: unknown, payload: unknown, options: { signal?: AbortSignal } = {}) {
  const signal = options.signal ?? new AbortController().signal;
  try {
    if (signal.aborted) throw new ConfluencePagePreparationError('CONFLUENCE_PREPARATION_CANCELLED');
    // Own the verified text before yielding, so later caller mutations cannot alter preparation.
    const projection = projectConfluencePage(observation, payload);
    return await prepareProjectedPage(projection, signal);
  } catch (error) {
    if (signal.aborted) throw new ConfluencePagePreparationError('CONFLUENCE_PREPARATION_CANCELLED');
    if (error instanceof ConfluencePagePreparationError || error instanceof ConfluenceConnectorError || error instanceof ConfluenceContentError) throw error;
    throw new ConfluencePagePreparationError('CONFLUENCE_PREPARATION_FAILED');
  }
}

function preparationRecipe(): string {
    let settings: ReturnType<typeof resolvePublicationPreparationSettings>;
    try { settings = resolvePublicationPreparationSettings(); }
    catch { throw new ConfluencePagePreparationError('CONFLUENCE_PREPARATION_UNAVAILABLE'); }
    if (settings.parser !== 'builtin') throw new ConfluencePagePreparationError('CONFLUENCE_PREPARATION_UNAVAILABLE');
    return canonicalJson(settings);
}

// Private: only projections verified against an observation may reach this path.
async function prepareProjectedPage(projection: ReturnType<typeof projectConfluencePage>, signal: AbortSignal) {
    preparationRecipe();
    const prepared = await preparePublicationDocument(Buffer.from(projection.text, 'utf8'), projection.filename, {}, signal);
    if (signal.aborted) throw new ConfluencePagePreparationError('CONFLUENCE_PREPARATION_CANCELLED');
    // Enumerate receipt fields so future projection fields cannot accidentally disclose source text.
    const receipt = Object.freeze({ schemaVersion: 'confluence-preparation/v1', profile: projection.profile, filename: projection.filename,
      sourceDigest: projection.sourceDigest, bindingDigest: projection.bindingDigest, textDigest: projection.textDigest,
      projectionDigest: projection.projectionDigest, observationDigest: projection.observationDigest, originalBodyDigest: projection.originalBodyDigest,
      pageId: projection.pageId, spaceId: projection.spaceId, version: projection.version, omissions: projection.omissions,
      documentVersion: prepared.documentVersion, chunkHash: prepared.chunkHash, configurationDigest: prepared.configurationDigest,
      sourceTextHash: prepared.sourceTextHash, chunkCount: prepared.chunks.length, ocrState: prepared.ocrState, lexicalProfile: prepared.lexicalProfile,
      knowledgeRevisionVerified: false, permissionMapping: 'unverified', queueDispatched: false, checkpointAdvanced: false, productionCapable: false });
    return { projection, prepared, receipt };
}

export const CONFLUENCE_BATCH_LIMITS = Object.freeze({pages:200,sourceBytes:16*1024*1024,projectionBytes:16*1024*1024,chunks:10000,timeoutMs:60000});
type BatchCode = 'CONFLUENCE_BATCH_INVALID'|'CONFLUENCE_BATCH_LIMIT'|'CONFLUENCE_BATCH_SETTINGS_CHANGED'|'CONFLUENCE_BATCH_CANCELLED'|'CONFLUENCE_BATCH_FAILED';
export class ConfluenceBatchPreparationError extends Error {
  readonly code: BatchCode;
  constructor(code:BatchCode){super('Confluence offline batch preparation failed: '+code);this.name='ConfluenceBatchPreparationError';this.code=code;}
}
function batchFail(code:BatchCode):never{throw new ConfluenceBatchPreparationError(code);}

/** A complete local preparation receipt, never publication or checkpoint authority. */
export function prepareConfluenceBatch(observation:unknown,payloads:readonly unknown[],options:{signal?:AbortSignal}={}) {
  return prepareConfluenceSelection(observation,payloads,options);
}

/** Content delta only: a previous observation proves neither prior preparation nor a committed sync. */
export function prepareConfluenceDelta(observation:unknown,previous:unknown,payloads:readonly unknown[],options:{signal?:AbortSignal}={}) {
  return prepareConfluenceSelection(observation,payloads,options,{previous});
}

async function prepareConfluenceSelection(observation:unknown,payloads:readonly unknown[],options:{signal?:AbortSignal},delta?:{previous:unknown}) {
  const callerSignal=options.signal;
  const deadline=performance.now()+CONFLUENCE_BATCH_LIMITS.timeoutMs;
  const signal=AbortSignal.any([AbortSignal.timeout(CONFLUENCE_BATCH_LIMITS.timeoutMs),...(callerSignal?[callerSignal]:[])]);
  const check=()=>{
    if(callerSignal?.aborted)batchFail('CONFLUENCE_BATCH_CANCELLED');
    if(signal.aborted||performance.now()>=deadline)batchFail('CONFLUENCE_BATCH_LIMIT');
  };
  try{
    check();
    if(!Array.isArray(payloads))batchFail('CONFLUENCE_BATCH_INVALID');
    if(payloads.length>CONFLUENCE_BATCH_LIMITS.pages)batchFail('CONFLUENCE_BATCH_LIMIT');
    if(delta&&delta.previous===undefined)batchFail('CONFLUENCE_BATCH_INVALID');
    const plan=planConfluenceSync(observation,delta?.previous);
    const selected=delta?[...plan.added,...plan.changed.map(page=>page.after)]:plan.added;
    const expected=new Set(selected.map(page=>page.pageId));
    if(payloads.length!==expected.size)batchFail('CONFLUENCE_BATCH_INVALID');
    if(selected.reduce((sum,page)=>sum+page.bodyBytes,0)>CONFLUENCE_BATCH_LIMITS.sourceBytes)batchFail('CONFLUENCE_BATCH_LIMIT');
    const recipe=preparationRecipe(),seen=new Set<string>(),projections:Array<ReturnType<typeof projectConfluencePage>>=[];
    let projectionBytes=0;
    // Own every verified projection before the first await, not just the first page.
    for(const payload of payloads){
      check();const projection=projectConfluencePage(observation,payload);
      if(projection.observationDigest!==plan.observationDigest||projection.sourceDigest!==plan.sourceDigest
        ||!expected.has(projection.pageId)||seen.has(projection.pageId))batchFail('CONFLUENCE_BATCH_INVALID');
      seen.add(projection.pageId);projectionBytes+=Buffer.byteLength(projection.text,'utf8');
      if(projectionBytes>CONFLUENCE_BATCH_LIMITS.projectionBytes)batchFail('CONFLUENCE_BATCH_LIMIT');
      projections.push(projection);
    }
    if(seen.size!==expected.size)batchFail('CONFLUENCE_BATCH_INVALID');
    projections.sort((a,b)=>a.pageId.length-b.pageId.length||(a.pageId<b.pageId?-1:a.pageId>b.pageId?1:0));
    const pages:Array<Awaited<ReturnType<typeof prepareProjectedPage>>['receipt']>=[];
    let chunkCount=0,configurationDigest:string|null=null;
    const checkRecipe=()=>{if(preparationRecipe()!==recipe)batchFail('CONFLUENCE_BATCH_SETTINGS_CHANGED');};
    for(const projection of projections){
      check();checkRecipe();
      const {receipt}=await prepareProjectedPage(projection,signal);
      check();checkRecipe();
      configurationDigest??=receipt.configurationDigest;
      if(receipt.configurationDigest!==configurationDigest)batchFail('CONFLUENCE_BATCH_SETTINGS_CHANGED');
      chunkCount+=receipt.chunkCount;if(chunkCount>CONFLUENCE_BATCH_LIMITS.chunks)batchFail('CONFLUENCE_BATCH_LIMIT');
      pages.push(receipt);
    }
    check();checkRecipe();
    const selection=delta?{schemaVersion:'confluence-delta-preparation/v1',baselineDigest:plan.baselineDigest,
      baselinePreparationVerified:false,observedPageCount:selected.length+plan.unchanged.length,
      addedPageIds:Object.freeze(plan.added.map(page=>page.pageId)),
      changedPages:Object.freeze(plan.changed.map(page=>Object.freeze({pageId:page.pageId,beforeVersion:page.beforeVersion,
        afterVersion:page.after.version,unversionedChange:page.unversionedChange}))),
      unchangedPageIds:Object.freeze([...plan.unchanged]),unchangedDisposition:'not-prepared-or-reused',
      noLongerVisible:Object.freeze(plan.noLongerVisible.map(page=>Object.freeze({...page})))}
      :{schemaVersion:'confluence-batch-preparation/v1'};
    const base={...selection,status:'completed',sourceDigest:plan.sourceDigest,
      observationDigest:plan.observationDigest,configurationDigest,pageCount:pages.length,chunkCount,pages:Object.freeze(pages),
      knowledgeRevisionVerified:false,permissionMapping:'unverified',queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
    const manifestDigest='sha256:'+createHash('sha256').update(canonicalJson(base)).digest('hex');
    check();return Object.freeze({...base,manifestDigest});
  }catch(error){
    if(callerSignal?.aborted)batchFail('CONFLUENCE_BATCH_CANCELLED');
    if(signal.aborted||performance.now()>=deadline)batchFail('CONFLUENCE_BATCH_LIMIT');
    if(error instanceof ConfluenceBatchPreparationError||error instanceof ConfluencePagePreparationError
      ||error instanceof ConfluenceConnectorError||error instanceof ConfluenceContentError)throw error;
    return batchFail('CONFLUENCE_BATCH_FAILED');
  }
}
