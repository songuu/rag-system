import {randomUUID} from 'node:crypto';
import type {ClientConfig} from 'pg';
import {PostgresQueryError} from '../postgres/client';
import {corpusBuildFrameHash,type CorpusBuildMember,type CorpusBuildScope,type CorpusBuildEmbedding} from './corpus-build-protocol';
import {parseCorpusShardIntentPlan,type CorpusShardIntentPlan} from './corpus-shard-intents';
import {createCorpusPhysicalRowFromBinding,parseCorpusPhysicalEmbedding,type CorpusPhysicalRow,type CorpusPhysicalRowBinding} from './corpus-physical-row';
import {createCorpusStreamedManifest,type CorpusStreamedManifestReceipt} from './corpus-streamed-manifest';
import {PostgresCorpusBuildStore,type CorpusPreparedFeedPage} from './corpus-build-store';
import {assertCorpusBuildOperatorPostgresCapability} from './corpus-build-capability';
import {CorpusProviderOwnerSession} from './corpus-provider-owner-session';
import {CorpusProviderDispatchError,PostgresCorpusProviderDispatchStore,type CorpusProviderLeaseInput} from './corpus-provider-dispatch-store';
import {copyCorpusDispatchData,corpusDispatchClosed,corpusDispatchContext,corpusDispatchUuid,corpusDispatchInteger,corpusDispatchHash,
  corpusDispatchResource,corpusDispatchText,corpusProviderBinding,createCorpusProviderCommand,corpusProviderCommandDigest,freezeCorpusDispatchData,
  parseCorpusProviderDispatchReceipt,parseCorpusProviderObservation,parseCorpusProviderOperation,
  type CorpusProviderContext,type CorpusProviderOperation,type CorpusProviderCommand,type CorpusProviderCommandKind,type CorpusProviderPermit,
  type CorpusProviderPort,type CorpusProviderDispatchReceipt,type CorpusProviderDispatchPage} from './corpus-provider-dispatch';

export interface CorpusProviderRuntimeRequest {scope:CorpusBuildScope;requestId:string;token:string;fence:string;shardId:number;ownerToken?:string}
export interface CorpusProviderRuntimeOwner {readonly signal:AbortSignal;bindOperation(operationId:string):Promise<void>;assertOwner():Promise<void>;execute<T>(work:(signal:AbortSignal)=>Promise<T>):Promise<T>;close():Promise<void>}
export interface CorpusProviderRuntimeReceipt {
  profile:'corpus-provider-runtime/v1';provider:'milvus'|'elasticsearch';operation:CorpusProviderOperation|null;
  manifest:CorpusStreamedManifestReceipt;sealed:false;rootActivationAllowed:false;physicalDeletionAuthorized:false;
}
type BuildPort=Pick<PostgresCorpusBuildStore,'readShardIntents'|'readMembers'|'readPreparedFeed'>;
type JournalPort=Pick<PostgresCorpusProviderDispatchStore,'open'|'begin'|'check'|'acknowledge'|'unknown'|'observe'|'read'>;
interface PermitState {command:CorpusProviderCommand;used:boolean;guard:()=>Promise<void>;signal:AbortSignal;genuinePostgresIssuer:boolean}
const permits=new WeakMap<object,PermitState>();

/** Adapter-only gate. The issuer is private and a copied journal receipt cannot
 * create authority. Spending occurs before the await so concurrent use fails. */
export async function consumeCorpusProviderPermit(permit:CorpusProviderPermit,command:CorpusProviderCommand,options:{requirePostgresIssuer?:true}={}):Promise<void>{
  const state=permit&&typeof permit==='object'?permits.get(permit):undefined;
  if(!state||state.used||state.command!==command||state.signal.aborted||options.requirePostgresIssuer===true&&!state.genuinePostgresIssuer||command.commandDigest!==corpusProviderCommandDigest(command))throw new CorpusProviderDispatchError('CORPUS_DISPATCH_FORBIDDEN');
  state.used=true;await state.guard();if(state.signal.aborted)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT');
}

interface RuntimePorts {request:CorpusProviderRuntimeRequest;owner:CorpusProviderRuntimeOwner;store:JournalPort;buildStore:BuildPort;port:CorpusProviderPort}

/** Trusted injected/test transport. Its permits cannot pass the real SDK
 * adapters' requirePostgresIssuer gate, even if its ports imitate PG receipts. */
export async function runCorpusProviderDispatch(input:RuntimePorts):Promise<CorpusProviderRuntimeReceipt>{return runDispatch(input,false);}

/** Private production entry. Owner, journal and source ports share one genuine
 * non-pooled PG connection; callers cannot inject an issuer or a database port.
 * Backend attestation/credential isolation remains the configured SDK port's gate.
 * Completion still does not issue a provider seal or activate a corpus root. */
export async function runPostgresCorpusProviderDispatch(input:{postgresConfig:ClientConfig;request:CorpusProviderRuntimeRequest;port:CorpusProviderPort;env?:NodeJS.ProcessEnv;timeoutMs?:number}):Promise<CorpusProviderRuntimeReceipt>{
  let owner:CorpusProviderOwnerSession|undefined,handedOff=false;
  try{
    const request=checkedRequest(input.request);owner=new CorpusProviderOwnerSession(input.postgresConfig,input.timeoutMs??30000);await owner.start();
    try{await assertCorpusBuildOperatorPostgresCapability(owner);}catch(error){throw new CorpusProviderDispatchError(error instanceof PostgresQueryError?'CORPUS_DISPATCH_UNAVAILABLE':'CORPUS_DISPATCH_FORBIDDEN',request.requestId);}
    const store=new PostgresCorpusProviderDispatchStore(owner,{env:input.env}),buildStore=new PostgresCorpusBuildStore(owner,{env:input.env});
    handedOff=true;return await runDispatch({request,owner,store,buildStore,port:input.port},true);
  }catch(error){
    if(error instanceof CorpusProviderDispatchError)throw error;throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNAVAILABLE');
  }finally{if(!handedOff)await owner?.close().catch(()=>undefined);}
}

async function runDispatch(input:RuntimePorts,genuinePostgresIssuer:boolean):Promise<CorpusProviderRuntimeReceipt>{
  let context:CorpusProviderContext|undefined,lease:CorpusProviderLeaseInput|undefined,operation:CorpusProviderOperation|undefined,pending:CorpusProviderCommand|undefined;
  const {owner,store,buildStore,port}=input;
  try{
    const request=checkedRequest(input.request),provider=port.provider;
    context=corpusDispatchContext({...request,provider});
    const suppliedPlan=await buildStore.readShardIntents(request);
    if(!suppliedPlan)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_NOT_FOUND',request.requestId);
    const plan=parseCorpusShardIntentPlan(suppliedPlan,{scope:request.scope,requestId:request.requestId},request.fence);context={...context,plan};
    lease={...context,plan,token:request.token,ownerToken:request.ownerToken};
    const members=await readMembers(buildStore,request),first=await buildStore.readPreparedFeed({...request,limit:64});
    const embedding=assertFeedPage(first,plan);
    const stream=createCorpusStreamedManifest({plan,members,embedding,shardId:request.shardId});
    if(plan.shards[request.shardId].chunkCount===0){
      if(first.rows.length||first.nextCursor!==null)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT',request.requestId);
      return freezeCorpusDispatchData({profile:'corpus-provider-runtime/v1',provider,operation:null,manifest:stream.finish(),sealed:false,rootActivationAllowed:false,physicalDeletionAuthorized:false});
    }
    const physicalGeneration=plan.shards[request.shardId].physicalGeneration;
    if(!physicalGeneration)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT',request.requestId);
    // Capture data from the validated immutable plan once. Each page still
    // validates its complete plan and embedding before any of its rows is used.
    const rowBinding:CorpusPhysicalRowBinding=Object.freeze({scope:Object.freeze({...request.scope}),shardId:request.shardId,
      physicalGeneration,indexFingerprint:plan.indexFingerprint,embedding});
    const backend=corpusDispatchClosed(copyCorpusDispatchData(port.backend),['backendId','backendIdentity']);
    let receipt=parseCorpusProviderDispatchReceipt(await store.open({...lease,backendId:corpusDispatchUuid(backend.backendId),backendIdentity:corpusDispatchText(backend.backendIdentity,256)}),context);
    operation=receipt.operation;
    // A started or acknowledged command is history, never a request to resend.
    if(receipt.issued||receipt.step!==null||operation.state!=='open'||operation.lastSequence!==0||operation.resourceId!==null)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT',request.requestId,operation.operationId);
    await owner.bindOperation(operation.operationId);
    const dispatch=async(kind:CorpusProviderCommandKind,rows:readonly CorpusPhysicalRow[]=[])=>{
      const draft=freezeCorpusDispatchData({binding:corpusProviderBinding(operation!),sequence:operation!.lastSequence+1,kind,rows:[...rows]});
      const command=createCorpusProviderCommand(draft,port.measure(draft));pending=command;
      const started=parseCorpusProviderDispatchReceipt(await store.begin({...lease!,command}),context!);
      if(!started.issued||!started.step||started.step.state!=='started'||started.step.commandDigest!==command.commandDigest||started.operation.resourceId!==command.binding.resourceId)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT',request.requestId,operation!.operationId);
      operation=started.operation;
      receipt=await owner.execute(async(signal)=>{
        const permit=Object.freeze({kind:'corpus-provider-permit/v1' as const});
        const state:PermitState={command,used:false,signal,genuinePostgresIssuer,guard:async()=>{
          await owner.assertOwner();const checked=parseCorpusProviderDispatchReceipt(await store.check({...lease!,sequence:command.sequence,commandDigest:command.commandDigest}),context!);
          if(checked.operation.state!=='open'||checked.operation.resourceId!==command.binding.resourceId||!checked.step||checked.step.state!=='started'||checked.step.commandDigest!==command.commandDigest)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT',request.requestId,operation!.operationId);
          await owner.assertOwner();
        }};
        permits.set(permit,state);
        const observation=await port.execute(permit,command,signal);
        if(!state.used)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_FORBIDDEN',request.requestId,operation!.operationId);
        const copied=corpusDispatchClosed(copyCorpusDispatchData(observation),['resourceId','acknowledgementDigest']);
        // ACK is a historical fact, including after local timeout/source drift.
        // It must be attempted before another current-owner/source check.
        const ack=parseCorpusProviderDispatchReceipt(await store.acknowledge({...lease!,sequence:command.sequence,commandDigest:command.commandDigest,
          resourceId:corpusDispatchResource(copied.resourceId,provider),acknowledgementDigest:corpusDispatchHash(copied.acknowledgementDigest)}),context!);
        if(ack.issued||!ack.step||ack.step.state!=='acknowledged'||ack.step.commandDigest!==command.commandDigest||ack.step.sequence!==command.sequence)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNKNOWN',request.requestId,operation!.operationId);
        await owner.assertOwner();return ack;
      });
      operation=receipt.operation;pending=undefined;
      if(operation.state==='unknown')throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNKNOWN',request.requestId,operation.operationId);
    };
    await dispatch('create');if(provider==='milvus')await dispatch('index');
    let batch:CorpusPhysicalRow[]=[],batchBytes=2;
    const dispatchBatch=async(rows:readonly CorpusPhysicalRow[]):Promise<void>=>{
      if(!rows.length)return;
      const currentOperation=operation;
      if(!currentOperation)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNAVAILABLE',request.requestId);
      const draft={binding:corpusProviderBinding(currentOperation),sequence:currentOperation.lastSequence+1,kind:'insert' as const,rows};
      const measured=port.measure(draft);
      if(typeof measured!=='number'||!Number.isSafeInteger(measured)||measured<1)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID',request.requestId,currentOperation.operationId);
      if(measured>1048576){
        if(rows.length===1)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CAPACITY_EXCEEDED',request.requestId,currentOperation.operationId);
        // Split before issuing a command. No failed or unknown RPC is retried,
        // and each suffix obtains its binding/sequence after the prefix ACK.
        const middle=Math.floor(rows.length/2);
        await dispatchBatch(rows.slice(0,middle));await dispatchBatch(rows.slice(middle));return;
      }
      await dispatch('insert',rows);
    };
    const flushBatch=async()=>{const rows=batch;batch=[];batchBytes=2;await dispatchBatch(rows);};
    let page=first;
    for(;;){
      assertFeedPage(page,plan,embedding);
      for(const source of page.rows){
        const row=createCorpusPhysicalRowFromBinding({binding:rowBinding,row:source});stream.append(row);
        // JSON bytes only bound retained staging data; the actual provider wire
        // size is still checked on every command before its durable begin.
        const rowBytes=Buffer.byteLength(JSON.stringify(row),'utf8');
        if(batch.length&&(batch.length===64||batchBytes+rowBytes+1>1048576))await flushBatch();
        batchBytes+=rowBytes+(batch.length?1:0);batch.push(row);
      }
      if(page.nextCursor===null)break;
      page=await buildStore.readPreparedFeed({...request,limit:64,cursor:page.nextCursor});
    }
    await flushBatch();const manifest=stream.finish();
    if(provider==='milvus'){await dispatch('flush');await dispatch('load');}else{await dispatch('refresh');await dispatch('write_block');}
    await owner.assertOwner();const finalSource=await buildStore.readPreparedFeed({...request,limit:1});assertFeedPage(finalSource,plan,embedding);await owner.assertOwner();
    // Commands update the receipt through an async closure; parse the final
    // value again before reporting completion instead of relying on its old state.
    const completed=parseCorpusProviderOperation(operation,context);
    if(completed.state!=='completed'||completed.acknowledgedRows!==manifest.rowCount||manifest.rowCount!==completed.expectedRowCount)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNKNOWN',request.requestId,completed.operationId);
    return freezeCorpusDispatchData({profile:'corpus-provider-runtime/v1',provider,operation:completed,manifest,sealed:false,rootActivationAllowed:false,physicalDeletionAuthorized:false});
  }catch(error){
    if(lease&&pending){await store.unknown({...lease,sequence:pending.sequence,commandDigest:pending.commandDigest}).catch(()=>undefined);}
    if(error instanceof CorpusProviderDispatchError)throw error;
    throw new CorpusProviderDispatchError(operation?'CORPUS_DISPATCH_UNKNOWN':'CORPUS_DISPATCH_UNAVAILABLE',context?.requestId,operation?.operationId);
  }finally{await owner.close().catch(()=>undefined);}
}

/** Historical observation never sends a mutation, resumes a step, releases a
 * pin or converts a clean readback into a claim that prior RPCs have drained. */
export async function observeCorpusProviderDispatch(input:{context:CorpusProviderContext;sequence:number;store:Pick<JournalPort,'read'|'observe'>;port:CorpusProviderPort;signal?:AbortSignal}):Promise<CorpusProviderDispatchReceipt>{
  const context=corpusDispatchContext(input.context),sequence=corpusDispatchInteger(input.sequence,1,13504);
  const page=await input.store.read({...context,afterSequence:sequence-1,limit:1});
  if(!page||page.steps[0]?.sequence!==sequence||input.port.provider!==context.provider||input.port.backend.backendId!==page.operation.backendId||input.port.backend.backendIdentity!==page.operation.backendIdentity)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT',context.requestId);
  const observed=await input.port.observe(corpusProviderBinding(page.operation),input.signal??new AbortController().signal);
  const fact=parseCorpusProviderObservation({sequence,commandDigest:page.steps[0].commandDigest,...copyCorpusDispatchData(observed)},context.provider);
  return input.store.observe({...context,...fact});
}
function checkedRequest(value:CorpusProviderRuntimeRequest):CorpusProviderRuntimeRequest&{ownerToken:string} {
  try{
  const copied=copyCorpusDispatchData(value),row=corpusDispatchClosed(copied,['scope','requestId','token','fence','shardId',...(Object.hasOwn(copied,'ownerToken')?['ownerToken']:[])]);
  const base=corpusDispatchContext({scope:row.scope as CorpusBuildScope,requestId:row.requestId as string,fence:row.fence as string,shardId:row.shardId as number,provider:'milvus'});
  return {scope:base.scope,requestId:base.requestId,fence:base.fence,shardId:base.shardId,
    token:corpusDispatchUuid(row.token),ownerToken:row.ownerToken===undefined?randomUUID():corpusDispatchUuid(row.ownerToken)};
  }catch{throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID');}
}
async function readMembers(store:BuildPort,request:CorpusProviderRuntimeRequest):Promise<CorpusBuildMember[]>{
  const members:CorpusBuildMember[]=[];let afterDocumentId:string|undefined;
  do{const page=await store.readMembers({...request,limit:200,afterDocumentId});if(members.length+page.items.length>1000)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CAPACITY_EXCEEDED',request.requestId);
    members.push(...page.items);if(page.nextAfter!==null&&(!page.items.length||page.nextAfter!==page.items.at(-1)?.documentId||afterDocumentId===page.nextAfter))throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT',request.requestId);
    afterDocumentId=page.nextAfter??undefined;
  }while(afterDocumentId);return members;
}
function assertFeedPage(page:CorpusPreparedFeedPage,expected:CorpusShardIntentPlan,initialEmbedding?:CorpusBuildEmbedding):CorpusBuildEmbedding {
  const current=copyCorpusDispatchData(page.plan,65536);
  // Preserve the established source-drift error even when a changed digest
  // no longer matches its accompanying plan body.
  if(current.planDigest!==expected.planDigest||current.snapshotDigest!==expected.snapshotDigest||current.attemptId!==expected.attemptId)
    throw new CorpusProviderDispatchError('CORPUS_DISPATCH_SOURCE_CHANGED',expected.requestId);
  parseCorpusShardIntentPlan(current,{scope:{tenantId:expected.tenantId,corpusId:expected.corpusId},requestId:expected.requestId},expected.buildFence);
  const embedding=parseCorpusPhysicalEmbedding(page.embedding,expected);
  const fields=['provider','model','revision','dimension','indexSchema'] as const;
  if(initialEmbedding&&fields.some(key=>embedding[key]!==initialEmbedding[key]))throw new CorpusProviderDispatchError('CORPUS_DISPATCH_SOURCE_CHANGED',expected.requestId);
  return embedding;
}

/** Data-only helper for adapter acknowledgement/observation digests. */
export function corpusProviderObservationDigest(values:readonly string[]):string{return corpusBuildFrameHash(['corpus-provider-observation/v1',...values]);}
export type {CorpusProviderDispatchPage};
