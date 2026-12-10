import {types} from 'node:util';
import {corpusBuildFrameHash,compareCorpusBuildDocumentIds,type CorpusBuildScope} from './corpus-build-protocol';
import {parseCorpusPhysicalRow,type CorpusPhysicalRow} from './corpus-physical-row';
import type {CorpusShardIntentPlan} from './corpus-shard-intents';

export type CorpusProvider='milvus'|'elasticsearch';
export type CorpusProviderCommandKind='create'|'index'|'insert'|'flush'|'load'|'refresh'|'write_block';
export interface CorpusProviderPosition {documentId:string;chunkIndex:number}
export interface CorpusProviderBinding {
  requestId:string;tenantId:string;corpusId:string;buildFence:string;attemptId:string;shardId:number;provider:CorpusProvider;
  operationId:string;physicalGeneration:string;planDigest:string;snapshotDigest:string;indexFingerprint:string;
  reservedName:string;backendId:string;backendIdentity:string;ownerMarker:string;resourceId:string|null;
}
export interface CorpusProviderOperation extends CorpusProviderBinding {
  profile:'corpus-provider-operation/v1';publisherPinId:string|null;state:'open'|'unknown'|'completed';expectedRowCount:number;
  acknowledgedRows:number;lastSequence:number;lastAcknowledgedSequence:number;lastPosition:CorpusProviderPosition|null;
  observationCount:number;latestObservation:CorpusProviderHistoricalObservation|null;
  sealed:false;rootActivationAllowed:false;physicalDeletionAuthorized:false;
}
export interface CorpusProviderStep {
  profile:'corpus-provider-step/v1';operationId:string;sequence:number;kind:CorpusProviderCommandKind;commandDigest:string;
  state:'started'|'acknowledged'|'unknown';rowCount:number;encodedBytes:number;first:CorpusProviderPosition|null;last:CorpusProviderPosition|null;
  sourceBatchDigest:string|null;resourceId:string|null;acknowledgementDigest:string|null;
}
export interface CorpusProviderDispatchReceipt {profile:'corpus-provider-dispatch/v1';operation:CorpusProviderOperation;step:CorpusProviderStep|null;issued:boolean}
export interface CorpusProviderDispatchPage {profile:'corpus-provider-dispatch-page/v1';operation:CorpusProviderOperation;steps:readonly CorpusProviderStep[];nextAfterSequence:number|null}
export interface CorpusProviderContext {scope:CorpusBuildScope;requestId:string;fence:string;shardId:number;provider:CorpusProvider;plan?:CorpusShardIntentPlan}
export interface CorpusProviderCommandDraft {binding:CorpusProviderBinding;sequence:number;kind:CorpusProviderCommandKind;rows:readonly CorpusPhysicalRow[]}
export interface CorpusProviderCommand extends CorpusProviderCommandDraft {encodedBytes:number;commandDigest:string}
/** The structural shape carries no authority; the runtime's private WeakMap is required. */
export interface CorpusProviderPermit {readonly kind:'corpus-provider-permit/v1'}
export interface CorpusProviderAcknowledgement {resourceId:string;acknowledgementDigest:string}
export interface CorpusProviderObservation {resourceId:string|null;observation:'absent'|'matching'|'mismatch';observationDigest:string}
export interface CorpusProviderHistoricalObservation extends CorpusProviderObservation {sequence:number;commandDigest:string}
export interface CorpusProviderPort {
  readonly provider:CorpusProvider;readonly backend:{backendId:string;backendIdentity:string};
  measure(command:CorpusProviderCommandDraft):number;
  execute(permit:CorpusProviderPermit,command:CorpusProviderCommand,signal:AbortSignal):Promise<CorpusProviderAcknowledgement>;
  observe(binding:CorpusProviderBinding,signal:AbortSignal):Promise<CorpusProviderObservation>;
}
export const CORPUS_PROVIDER_LIMITS=Object.freeze({batchRows:64,wireBytes:1024*1024,rows:13500,steps:13504,readSteps:100,dtoBytes:1024*1024});
const BINDING=['requestId','tenantId','corpusId','buildFence','attemptId','shardId','provider','operationId','physicalGeneration','planDigest','snapshotDigest','indexFingerprint','reservedName','backendId','backendIdentity','ownerMarker','resourceId'] as const;
const OPERATION=['profile',...BINDING,'publisherPinId','state','expectedRowCount','acknowledgedRows','lastSequence','lastAcknowledgedSequence','lastPosition','observationCount','latestObservation','sealed','rootActivationAllowed','physicalDeletionAuthorized'];
const STEP=['profile','operationId','sequence','kind','commandDigest','state','rowCount','encodedBytes','first','last','sourceBatchDigest','resourceId','acknowledgementDigest'];
const SHA=/^sha256:[a-f0-9]{64}$/;const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const V4=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;const SCOPE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX=BigInt('9223372036854775807');

/** Copies untrusted protocol data without invoking accessors, proxy traps or toJSON. */
export function copyCorpusDispatchData<T>(value:T,maxBytes=CORPUS_PROVIDER_LIMITS.dtoBytes):T {
  const ancestors=new Set<object>();let nodes=0;
  const walk=(item:unknown,depth:number):unknown=>{
    if(++nodes>100000||depth>64)throw invalid();
    if(item===null||typeof item==='boolean')return item;
    if(typeof item==='string'){if(Buffer.byteLength(item,'utf8')>maxBytes||Buffer.from(item,'utf8').toString('utf8')!==item)throw invalid();return item;}
    if(typeof item==='number'){if(!Number.isFinite(item))throw invalid();return item;}
    if(!item||typeof item!=='object'||types.isProxy(item)||ancestors.has(item)||Object.getOwnPropertySymbols(item).length)throw invalid();
    const proto=Object.getPrototypeOf(item);if(!Array.isArray(item)&&proto!==Object.prototype&&proto!==null)throw invalid();
    ancestors.add(item);let result:unknown;
    if(Array.isArray(item)){
      // Keep vector descriptor allocation bounded to the current element.
      if(item.length>10000||Object.getOwnPropertyNames(item).length!==item.length+1)throw invalid();
      const output:unknown[]=[];
      for(let index=0;index<item.length;index++){const property=Object.getOwnPropertyDescriptor(item,String(index));if(!property||!('value'in property)||!property.enumerable)throw invalid();output.push(walk(property.value,depth+1));}
      result=output;
    }else{
      const descriptors=Object.getOwnPropertyDescriptors(item);
      result=Object.fromEntries(Object.entries(descriptors).map(([key,property])=>{if(!('value'in property)||!property.enumerable)throw invalid();return [key,walk(property.value,depth+1)];}));
    }
    ancestors.delete(item);return result;
  };
  const copied=walk(value,0);if(Buffer.byteLength(JSON.stringify(copied),'utf8')>maxBytes)throw invalid();return copied as T;
}
export function corpusProviderOwnerMarker(value:Omit<CorpusProviderBinding,'ownerMarker'|'resourceId'>|Record<string,unknown>):string {
  return corpusBuildFrameHash(['corpus-provider-owner/v1',String(value.tenantId),String(value.corpusId),String(value.requestId),String(value.buildFence),String(value.attemptId),String(value.provider),String(value.operationId),String(value.physicalGeneration),String(value.planDigest),String(value.backendId),String(value.backendIdentity)]);
}
export function parseCorpusProviderOperation(value:unknown,context?:CorpusProviderContext):CorpusProviderOperation {
  const row=closed(copyCorpusDispatchData(value),OPERATION);
  if(row.profile!=='corpus-provider-operation/v1'||row.sealed!==false||row.rootActivationAllowed!==false||row.physicalDeletionAuthorized!==false)throw invalid();
  const binding=parseBinding(row,false),state=row.state;
  if(state!=='open'&&state!=='unknown'&&state!=='completed')throw invalid();
  const expectedRowCount=integer(row.expectedRowCount,1,13500),acknowledgedRows=integer(row.acknowledgedRows,0,expectedRowCount),lastSequence=integer(row.lastSequence,0,13504),lastAcknowledgedSequence=integer(row.lastAcknowledgedSequence,0,lastSequence);
  if(lastSequence-lastAcknowledgedSequence>1)throw invalid();
  const lastPosition=position(row.lastPosition),publisherPinId=row.publisherPinId===null?null:uuid(row.publisherPinId);
  if((binding.resourceId===null)!==(publisherPinId===null)||(acknowledgedRows===0)!==(lastPosition===null)||state==='completed'&&(acknowledgedRows!==expectedRowCount||lastSequence!==lastAcknowledgedSequence))throw invalid();
  if(context){
    if(binding.requestId!==context.requestId||binding.tenantId!==context.scope.tenantId||binding.corpusId!==context.scope.corpusId||binding.buildFence!==context.fence||binding.shardId!==context.shardId||binding.provider!==context.provider)throw invalid();
    const plan=context.plan;if(plan){const shard=plan.shards[binding.shardId],intent=shard?.[binding.provider];
      if(!intent||plan.attemptId!==binding.attemptId||plan.planDigest!==binding.planDigest||plan.snapshotDigest!==binding.snapshotDigest||plan.indexFingerprint!==binding.indexFingerprint||shard.physicalGeneration!==binding.physicalGeneration||intent.operationId!==binding.operationId||intent.reservedName!==binding.reservedName||shard.chunkCount!==expectedRowCount)throw invalid();}
  }
  const observationCount=integer(row.observationCount,0,128),latestObservation=row.latestObservation===null?null:parseCorpusProviderObservation(row.latestObservation,binding.provider);
  if((observationCount===0)!==(latestObservation===null)||latestObservation&&latestObservation.sequence>lastSequence)throw invalid();
  return freeze({profile:'corpus-provider-operation/v1',...binding,publisherPinId,state,expectedRowCount,acknowledgedRows,lastSequence,lastAcknowledgedSequence,lastPosition,observationCount,latestObservation,sealed:false,rootActivationAllowed:false,physicalDeletionAuthorized:false});
}
export function corpusProviderBinding(operation:CorpusProviderOperation):CorpusProviderBinding {
  const row=parseCorpusProviderOperation(operation);return freeze(Object.fromEntries(BINDING.map(key=>[key,row[key]])) as unknown as CorpusProviderBinding);
}
export function parseCorpusProviderStep(value:unknown,operation:CorpusProviderOperation):CorpusProviderStep {
  const row=closed(copyCorpusDispatchData(value),STEP),kind=commandKind(row.kind,operation.provider),state=row.state;
  if(row.profile!=='corpus-provider-step/v1'||row.operationId!==operation.operationId||typeof state!=='string'||!['started','acknowledged','unknown'].includes(state))throw invalid();
  const sequence=integer(row.sequence,1,13504),rowCount=integer(row.rowCount,0,64),encodedBytes=integer(row.encodedBytes,1,1048576),first=position(row.first),last=position(row.last),sourceBatchDigest=row.sourceBatchDigest===null?null:hash(row.sourceBatchDigest);
  if(kind==='insert'?(rowCount<1||!first||!last||!sourceBatchDigest||compareCorpusBuildDocumentIds(first.documentId,last.documentId)>0||first.documentId===last.documentId&&first.chunkIndex>last.chunkIndex):(rowCount!==0||first!==null||last!==null||sourceBatchDigest!==null))throw invalid();
  const resourceId=row.resourceId===null?null:resource(row.resourceId,operation.provider),acknowledgementDigest=row.acknowledgementDigest===null?null:hash(row.acknowledgementDigest);
  if(state==='acknowledged'?!resourceId||!acknowledgementDigest:resourceId!==null||acknowledgementDigest!==null)throw invalid();
  if(resourceId&&operation.resourceId&&resourceId!==operation.resourceId)throw invalid();
  return freeze({profile:'corpus-provider-step/v1',operationId:operation.operationId,sequence,kind,commandDigest:hash(row.commandDigest),state:state as CorpusProviderStep['state'],rowCount,encodedBytes,first,last,sourceBatchDigest,resourceId,acknowledgementDigest});
}
export function parseCorpusProviderDispatchReceipt(value:unknown,context:CorpusProviderContext):CorpusProviderDispatchReceipt {
  const row=closed(copyCorpusDispatchData(value),['profile','operation','step','issued']);
  if(row.profile!=='corpus-provider-dispatch/v1'||typeof row.issued!=='boolean')throw invalid();
  const operation=parseCorpusProviderOperation(row.operation,context),step=row.step===null?null:parseCorpusProviderStep(row.step,operation);
  if(row.issued&&(!step||step.state!=='started'||step.sequence!==operation.lastSequence||operation.state!=='open'))throw invalid();
  return freeze({profile:'corpus-provider-dispatch/v1',operation,step,issued:row.issued});
}
export function parseCorpusProviderDispatchPage(value:unknown,context:CorpusProviderContext,input:{afterSequence:number;limit:number}):CorpusProviderDispatchPage {
  const row=closed(copyCorpusDispatchData(value),['profile','operation','steps','nextAfterSequence']);if(row.profile!=='corpus-provider-dispatch-page/v1'||!Array.isArray(row.steps))throw invalid();
  const operation=parseCorpusProviderOperation(row.operation,context),limit=integer(input.limit,1,100),after=integer(input.afterSequence,0,13504);
  if(row.steps.length>limit)throw invalid();const steps=row.steps.map(item=>parseCorpusProviderStep(item,operation));
  for(let index=0;index<steps.length;index++)if(steps[index].sequence!==after+index+1||steps[index].sequence>operation.lastSequence)throw invalid();
  const nextAfterSequence=row.nextAfterSequence===null?null:integer(row.nextAfterSequence,1,13504);
  if(nextAfterSequence!==null&&(steps.length!==limit||steps.at(-1)?.sequence!==nextAfterSequence||nextAfterSequence>=operation.lastSequence))throw invalid();
  if(nextAfterSequence===null&&after<operation.lastSequence&&steps.at(-1)?.sequence!==operation.lastSequence)throw invalid();
  return freeze({profile:'corpus-provider-dispatch-page/v1',operation,steps,nextAfterSequence});
}
export function corpusProviderSourceBatchDigest(operationId:string,sequence:number,rows:readonly Pick<CorpusPhysicalRow,'documentId'|'documentGeneration'|'chunkIndex'|'sourceDescriptorDigest'>[]):string {
  uuid(operationId);integer(sequence,1,13504);if(!Array.isArray(rows)||rows.length<1||rows.length>64)throw invalid();
  return corpusBuildFrameHash(['corpus-dispatch-source-batch/v1',operationId,String(sequence),String(rows.length),...rows.flatMap(row=>[text(row.documentId,1024),decimal(row.documentGeneration),String(integer(row.chunkIndex,0,999)),hash(row.sourceDescriptorDigest)])]);
}
export function createCorpusProviderCommand(draft:CorpusProviderCommandDraft,encodedBytes:number):CorpusProviderCommand {
  const binding=parseBinding(copyCorpusDispatchData(draft.binding),true),sequence=integer(draft.sequence,1,13504),kind=commandKind(draft.kind,binding.provider);
  if(!Array.isArray(draft.rows)||draft.rows.length>64)throw invalid();
  if(kind==='insert'?draft.rows.length===0:draft.rows.length!==0)throw invalid();
  const rows=draft.rows.map(row=>parseCorpusPhysicalRow(row));
  for(const row of rows)if(row.tenantId!==binding.tenantId||row.corpusId!==binding.corpusId||row.shardId!==binding.shardId||row.physicalGeneration!==binding.physicalGeneration||row.indexFingerprint!==binding.indexFingerprint)throw invalid();
  const command={binding,sequence,kind,rows,encodedBytes:integer(encodedBytes,1,1048576)};
  return freeze({...command,commandDigest:corpusProviderCommandDigest(command)});
}
export function corpusProviderCommandDigest(command:Omit<CorpusProviderCommand,'commandDigest'>):string {
  const b=command.binding,sourceDigest=command.rows.length?corpusProviderSourceBatchDigest(b.operationId,command.sequence,command.rows):'';
  return corpusBuildFrameHash(['corpus-provider-command/v1','corpus-provider-schema/v1',b.requestId,b.tenantId,b.corpusId,b.buildFence,b.attemptId,String(b.shardId),b.provider,b.operationId,b.physicalGeneration,b.planDigest,b.snapshotDigest,b.indexFingerprint,b.backendId,b.backendIdentity,b.reservedName,b.resourceId??'',b.ownerMarker,String(command.sequence),command.kind,String(command.encodedBytes),String(command.rows.length),sourceDigest,...command.rows.map(row=>row.rowDigest)]);
}
export function corpusProviderBeginBody(command:CorpusProviderCommand){return freeze({sequence:command.sequence,kind:command.kind,commandDigest:command.commandDigest,rowCount:command.rows.length,encodedBytes:command.encodedBytes,
  first:command.rows.length?{documentId:command.rows[0].documentId,chunkIndex:command.rows[0].chunkIndex}:null,last:command.rows.length?{documentId:command.rows.at(-1)!.documentId,chunkIndex:command.rows.at(-1)!.chunkIndex}:null,
  sourceBatchDigest:command.rows.length?corpusProviderSourceBatchDigest(command.binding.operationId,command.sequence,command.rows):null});}
export function corpusDispatchContext(value:CorpusProviderContext):CorpusProviderContext {
  const row=copyCorpusDispatchData(value);if(!row||!row.scope||!SCOPE.test(text(row.scope.tenantId,128))||!SCOPE.test(text(row.scope.corpusId,128)))throw invalid();
  return {...row,scope:{tenantId:row.scope.tenantId,corpusId:row.scope.corpusId},requestId:uuid(row.requestId),fence:decimal(row.fence),shardId:integer(row.shardId,0,7),provider:provider(row.provider)};
}
export function parseCorpusProviderObservation(value:unknown,p:CorpusProvider):CorpusProviderHistoricalObservation {
  const row=closed(copyCorpusDispatchData(value),['sequence','commandDigest','resourceId','observation','observationDigest']);
  if(row.observation!=='absent'&&row.observation!=='matching'&&row.observation!=='mismatch')throw invalid();
  const resourceId=row.resourceId===null?null:resource(row.resourceId,p);
  if(row.observation==='absent'&&resourceId!==null||row.observation==='matching'&&resourceId===null)throw invalid();
  return freeze({sequence:integer(row.sequence,1,13504),commandDigest:hash(row.commandDigest),resourceId,observation:row.observation,observationDigest:hash(row.observationDigest)});
}
function parseBinding(value:unknown,strict:boolean):CorpusProviderBinding {
  const row=strict?closed(value,BINDING):value as Record<string,unknown>;
  const result:CorpusProviderBinding={requestId:uuid(row.requestId),tenantId:text(row.tenantId,128),corpusId:text(row.corpusId,128),buildFence:decimal(row.buildFence),attemptId:uuid(row.attemptId,true),shardId:integer(row.shardId,0,7),provider:provider(row.provider),operationId:uuid(row.operationId,true),physicalGeneration:uuid(row.physicalGeneration,true),planDigest:hash(row.planDigest),snapshotDigest:hash(row.snapshotDigest),indexFingerprint:hash(row.indexFingerprint),reservedName:text(row.reservedName,255),backendId:uuid(row.backendId),backendIdentity:text(row.backendIdentity,256),ownerMarker:hash(row.ownerMarker),resourceId:row.resourceId===null?null:resource(row.resourceId,provider(row.provider))};
  if(!SCOPE.test(result.tenantId)||!SCOPE.test(result.corpusId)||result.reservedName!=='rag_corpus_'+result.physicalGeneration.replaceAll('-','')||result.ownerMarker!==corpusProviderOwnerMarker(result))throw invalid();
  return freeze(result);
}
export function corpusDispatchClosed(value:unknown,fields:readonly string[]):Record<string,unknown>{return closed(value,fields);}
export function corpusDispatchHash(value:unknown):string{return hash(value);}
export function corpusDispatchUuid(value:unknown):string{return uuid(value);}
export function corpusDispatchInteger(value:unknown,min:number,max:number):number{return integer(value,min,max);}
export function corpusDispatchText(value:unknown,max:number):string{return text(value,max);}
export function corpusDispatchResource(value:unknown,p:CorpusProvider):string{return resource(value,p);}
export function freezeCorpusDispatchData<T>(value:T):T{return freeze(value);}
function closed(value:unknown,fields:readonly string[]):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==[...fields].sort().join(','))throw invalid();return value as Record<string,unknown>;}
function hash(value:unknown):string{if(typeof value!=='string'||!SHA.test(value))throw invalid();return value;}
function uuid(value:unknown,v4=false):string{if(typeof value!=='string'||!(v4?V4:UUID).test(value))throw invalid();return value;}
function provider(value:unknown):CorpusProvider{if(value!=='milvus'&&value!=='elasticsearch')throw invalid();return value;}
function commandKind(value:unknown,p:CorpusProvider):CorpusProviderCommandKind{const kinds=p==='milvus'?['create','index','insert','flush','load']:['create','insert','refresh','write_block'];if(typeof value!=='string'||!kinds.includes(value))throw invalid();return value as CorpusProviderCommandKind;}
function resource(value:unknown,p:CorpusProvider):string{const result=text(value,128);if(!(p==='milvus'?/^[1-9][0-9]{0,18}$/:/^[A-Za-z0-9_-]{1,128}$/).test(result)||p==='milvus'&&BigInt(result)>MAX)throw invalid();return result;}
function decimal(value:unknown):string{if(typeof value!=='string'||!/^[1-9][0-9]{0,18}$/.test(value)||BigInt(value)>MAX)throw invalid();return value;}
function integer(value:unknown,min:number,max:number):number{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw invalid();return value;}
function text(value:unknown,max:number):string{if(typeof value!=='string'||!value||value!==value.trim()||Buffer.byteLength(value,'utf8')>max||/[\u0000-\u001f\u007f]/.test(value)||Buffer.from(value,'utf8').toString('utf8')!==value)throw invalid();return value;}
function position(value:unknown):CorpusProviderPosition|null{if(value===null)return null;const row=closed(value,['documentId','chunkIndex']);return freeze({documentId:text(row.documentId,1024),chunkIndex:integer(row.chunkIndex,0,999)});}
function freeze<T>(value:T):T{if(value&&typeof value==='object'){Object.freeze(value);for(const child of Object.values(value))freeze(child);}return value;}
function invalid(){return new Error('Invalid corpus provider dispatch protocol.');}
