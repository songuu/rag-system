import {PostgresQueryError,queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {types} from 'node:util';
import {resolveKnowledgeConfig,assertKnowledgeConfigModelPolicy,type ResolvedKnowledgeConfig} from '../knowledge/config-resolver';
import {parseKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint} from '../knowledge/config-schema';
import {parseCorpusShardIntentPlan,type CorpusShardIntentPlan} from './corpus-shard-intents';
import {corpusDispatchContext,copyCorpusDispatchData,corpusDispatchHash,corpusDispatchUuid,corpusDispatchInteger,
  corpusDispatchText,corpusDispatchResource,corpusProviderBeginBody,parseCorpusProviderDispatchReceipt,parseCorpusProviderDispatchPage,
  createCorpusProviderCommand,parseCorpusProviderObservation,type CorpusProviderHistoricalObservation,
  type CorpusProviderContext,type CorpusProviderCommand,type CorpusProviderDispatchReceipt,type CorpusProviderDispatchPage} from './corpus-provider-dispatch';

export interface CorpusProviderLeaseInput extends CorpusProviderContext {plan:CorpusShardIntentPlan;token:string;ownerToken:string}
export type CorpusProviderDispatchErrorCode='CORPUS_DISPATCH_INVALID'|'CORPUS_DISPATCH_NOT_FOUND'|'CORPUS_DISPATCH_CONFLICT'|'CORPUS_DISPATCH_SOURCE_CHANGED'|'CORPUS_DISPATCH_CONFIG_CHANGED'|'CORPUS_DISPATCH_CAPACITY_EXCEEDED'|'CORPUS_DISPATCH_FORBIDDEN'|'CORPUS_DISPATCH_UNAVAILABLE'|'CORPUS_DISPATCH_UNKNOWN';
const ERRORS:Record<CorpusProviderDispatchErrorCode,{status:number;message:string}>={
  CORPUS_DISPATCH_INVALID:{status:400,message:'Corpus provider dispatch input is invalid.'},CORPUS_DISPATCH_NOT_FOUND:{status:404,message:'Corpus provider operation is unavailable in this scope.'},
  CORPUS_DISPATCH_CONFLICT:{status:409,message:'Corpus provider owner, source position or command changed.'},CORPUS_DISPATCH_SOURCE_CHANGED:{status:409,message:'Corpus provider source changed.'},
  CORPUS_DISPATCH_CONFIG_CHANGED:{status:409,message:'Corpus provider active configuration changed.'},CORPUS_DISPATCH_CAPACITY_EXCEEDED:{status:422,message:'Corpus provider command exceeds its budget.'},
  CORPUS_DISPATCH_FORBIDDEN:{status:403,message:'Corpus provider dispatch is not admitted.'},CORPUS_DISPATCH_UNAVAILABLE:{status:503,message:'Corpus provider authority is unavailable.'},
  CORPUS_DISPATCH_UNKNOWN:{status:503,message:'Corpus provider outcome is unknown; inspect the original operation.'},
};
/** Closed diagnostics deliberately exclude backend causes and both lease secrets. */
export class CorpusProviderDispatchError extends Error {
  readonly code:CorpusProviderDispatchErrorCode;readonly status:number;readonly requestId?:string;readonly operationId?:string;
  constructor(code:CorpusProviderDispatchErrorCode,requestId?:string,operationId?:string){super(ERRORS[code].message);this.name='CorpusProviderDispatchError';this.code=code;this.status=ERRORS[code].status;this.requestId=requestId;this.operationId=operationId;}
  toJSON(){return {name:this.name,code:this.code,status:this.status,message:this.message,...(this.requestId?{requestId:this.requestId}:{}),...(this.operationId?{operationId:this.operationId}:{})};}
}
interface Dependencies {env?:NodeJS.ProcessEnv;resolveKnowledge?:(scope:CorpusProviderContext['scope'],client:PostgresQueryClient,env:NodeJS.ProcessEnv)=>Promise<ResolvedKnowledgeConfig>;assertModelPolicy?:typeof assertKnowledgeConfigModelPolicy}
export const CORPUS_PROVIDER_DISPATCH_SQL='select public.rag_corpus_provider_dispatch($1::uuid,$2,$3,$4::uuid,$5::bigint,$6::integer,$7,$8::uuid,$9,$10::jsonb) as result';
export const CORPUS_PROVIDER_DISPATCH_READ_SQL='select public.rag_read_corpus_provider_dispatch($1::uuid,$2,$3,$4::bigint,$5::integer,$6,$7::integer,$8::integer) as result';

/** Requires an explicit private operator connection. No application pool fallback exists. */
export class PostgresCorpusProviderDispatchStore {
  readonly #client:PostgresQueryClient;readonly #dependencies:Dependencies;
  constructor(client:PostgresQueryClient,dependencies:Dependencies={}){this.#client=client;this.#dependencies=dependencies;}
  async open(input:CorpusProviderLeaseInput&{backendId:string;backendIdentity:string}):Promise<CorpusProviderDispatchReceipt>{
    const value=checkedLease(input),fields=ownFields(input,['backendId','backendIdentity']),body=validated(()=>({backendId:corpusDispatchUuid(fields.backendId),backendIdentity:corpusDispatchText(fields.backendIdentity,256)}));
    await this.#admit(value);return this.#action(value,'open',body,true);
  }
  async begin(input:CorpusProviderLeaseInput&{command:CorpusProviderCommand}):Promise<CorpusProviderDispatchReceipt>{
    const value=checkedLease(input),supplied=validated(()=>copyCorpusDispatchData(ownFields(input,['command']).command as CorpusProviderCommand,2*1024*1024)),command=validated(()=>createCorpusProviderCommand(supplied,supplied.encodedBytes)),b=command.binding,shard=value.plan.shards[value.shardId],intent=shard[value.provider];
    if(command.commandDigest!==supplied.commandDigest||b.operationId!==intent?.operationId||b.requestId!==value.requestId||b.tenantId!==value.scope.tenantId||b.corpusId!==value.scope.corpusId||b.buildFence!==value.fence||b.shardId!==value.shardId||b.provider!==value.provider||b.attemptId!==value.plan.attemptId||b.physicalGeneration!==shard.physicalGeneration||b.reservedName!==intent.reservedName||b.planDigest!==value.plan.planDigest||b.snapshotDigest!==value.plan.snapshotDigest||b.indexFingerprint!==value.plan.indexFingerprint)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID',value.requestId);
    const body=corpusProviderBeginBody(command);await this.#admit(value);
    const result=await this.#action(value,'begin',body,true);
    if(!result.step||result.step.commandDigest!==command.commandDigest||result.step.sequence!==command.sequence)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNKNOWN',value.requestId,result.operation.operationId);
    return result;
  }
  async check(input:CorpusProviderLeaseInput&{sequence:number;commandDigest:string}):Promise<CorpusProviderDispatchReceipt>{
    const value=checkedLease(input),body=validated(()=>commandIdentity(input));await this.#admit(value);const result=await this.#action(value,'check',body,false);
    if(result.issued||!result.step||result.step.state!=='started'||result.operation.state!=='open'||result.step.sequence!==body.sequence||result.step.commandDigest!==body.commandDigest)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT',value.requestId,result.operation.operationId);
    return result;
  }
  async acknowledge(input:CorpusProviderLeaseInput&{sequence:number;commandDigest:string;resourceId:string;acknowledgementDigest:string}):Promise<CorpusProviderDispatchReceipt>{
    const value=checkedLease(input),fields=ownFields(input,['resourceId','acknowledgementDigest']),body=validated(()=>({...commandIdentity(input),resourceId:corpusDispatchResource(fields.resourceId,value.provider),acknowledgementDigest:corpusDispatchHash(fields.acknowledgementDigest)}));
    return this.#action(value,'ack',body,true);
  }
  async unknown(input:CorpusProviderLeaseInput&{sequence:number;commandDigest:string}):Promise<CorpusProviderDispatchReceipt>{
    const value=checkedLease(input),body=validated(()=>commandIdentity(input));return this.#action(value,'unknown',body,true);
  }
  async observe(input:CorpusProviderContext&CorpusProviderHistoricalObservation&{token?:string;ownerToken?:string}):Promise<CorpusProviderDispatchReceipt>{
    const value=checkedContext(input),body=validated(()=>parseCorpusProviderObservation(ownFields(input,['sequence','commandDigest','resourceId','observation','observationDigest']),value.provider));
    return this.#action(value,'observe',body,true);
  }
  async read(input:CorpusProviderContext&{afterSequence?:number;limit?:number}):Promise<CorpusProviderDispatchPage|undefined>{
    const context=checkedContext(input),fields=ownFields(input,['afterSequence','limit']),afterSequence=validated(()=>corpusDispatchInteger(fields.afterSequence??0,0,13504)),limit=validated(()=>corpusDispatchInteger(fields.limit??50,1,100));
    try{const result=await queryPostgres<{result:unknown}>(this.#client,CORPUS_PROVIDER_DISPATCH_READ_SQL,[context.requestId,context.scope.tenantId,context.scope.corpusId,context.fence,context.shardId,context.provider,afterSequence,limit],'read private corpus provider journal');
      if(result.rows.length!==1)throw new Error('Invalid corpus provider read cardinality.');return result.rows[0]?.result===null?undefined:parseCorpusProviderDispatchPage(result.rows[0]?.result,context,{afterSequence,limit});
    }catch(error){throw mapped(error,context.requestId,false);}
  }
  async #action(input:CorpusProviderContext&{token?:string;ownerToken?:string},action:string,body:unknown,mutation:boolean):Promise<CorpusProviderDispatchReceipt>{
    try{const result=await queryPostgres<{result:unknown}>(this.#client,CORPUS_PROVIDER_DISPATCH_SQL,[input.requestId,input.scope.tenantId,input.scope.corpusId,input.token??null,input.fence,input.shardId,input.provider,input.ownerToken??null,action,JSON.stringify(body)],'control private corpus provider journal');
      if(result.rows.length!==1)throw new Error('Invalid corpus provider action cardinality.');return parseCorpusProviderDispatchReceipt(result.rows[0]?.result,input);
    }catch(error){throw mapped(error,input.requestId,mutation);}
  }
  async #admit(input:CorpusProviderLeaseInput):Promise<void>{
    const env=this.#dependencies.env??process.env;let knowledge:ResolvedKnowledgeConfig;
    try{
      const supplied=await(this.#dependencies.resolveKnowledge?.(input.scope,this.#client,env)??resolveKnowledgeConfig(input.scope,{client:this.#client,env})),config=parseKnowledgeBaseConfig(supplied.config),plan=input.plan;
      if(supplied.source!=='active'||supplied.scope.tenantId!==input.scope.tenantId||supplied.scope.corpusId!==input.scope.corpusId||supplied.headVersion!==plan.configHeadVersion||supplied.revision!==plan.configRevision||knowledgeConfigDigest(config)!==supplied.configDigest||knowledgeIndexFingerprint(config)!==supplied.indexFingerprint||supplied.configDigest!==plan.configDigest||supplied.indexFingerprint!==plan.indexFingerprint||!config.embedding.revision||config.embedding.dimension!==768)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFIG_CHANGED',input.requestId);
      knowledge={...supplied,config};
    }catch(error){if(error instanceof CorpusProviderDispatchError)throw error;throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNAVAILABLE',input.requestId);}
    try{(this.#dependencies.assertModelPolicy??assertKnowledgeConfigModelPolicy)(knowledge.config,env);}catch{throw new CorpusProviderDispatchError('CORPUS_DISPATCH_FORBIDDEN',input.requestId);}
  }
}
function checkedContext(input:CorpusProviderContext):CorpusProviderContext {
  // The command owns a separate bounded envelope. Copying it together with the
  // small identity/plan would reject a valid near-1MiB provider batch.
  try{const context=corpusDispatchContext(ownFields(input,['scope','requestId','fence','shardId','provider','plan']) as unknown as CorpusProviderContext);return context.plan?{...context,plan:parseCorpusShardIntentPlan(context.plan,{scope:context.scope,requestId:context.requestId},context.fence)}:context;}
  catch{throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID');}
}
function checkedLease(input:CorpusProviderLeaseInput):CorpusProviderLeaseInput {
  try{const context=checkedContext(input),fields=ownFields(input,['token','ownerToken']),token=corpusDispatchUuid(fields.token),ownerToken=corpusDispatchUuid(fields.ownerToken);if(!context.plan)throw new Error('Missing corpus plan.');return {...context,plan:context.plan,token,ownerToken};}
  catch{throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID');}
}
function commandIdentity(value:{sequence:unknown;commandDigest:unknown}){const fields=ownFields(value,['sequence','commandDigest']);return {sequence:corpusDispatchInteger(fields.sequence,1,13504),commandDigest:corpusDispatchHash(fields.commandDigest)};}
function ownFields(value:unknown,keys:readonly string[]):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value)||types.isProxy(value))throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID');
  const prototype=Object.getPrototypeOf(value);
  if(prototype!==Object.prototype&&prototype!==null||Object.getOwnPropertySymbols(value).length)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID');
  const descriptors=Object.getOwnPropertyDescriptors(value);
  if(Object.values(descriptors).some(property=>!('value'in property)||!property.enumerable))throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID');
  return Object.fromEntries(keys.filter(key=>Object.hasOwn(descriptors,key)).map(key=>[key,descriptors[key].value]));
}
function validated<T>(work:()=>T):T{try{return work();}catch(error){if(error instanceof CorpusProviderDispatchError)throw error;throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID');}}
function mapped(error:unknown,requestId:string,mutation:boolean):CorpusProviderDispatchError {
  if(error instanceof CorpusProviderDispatchError)return error;
  const codes:Record<string,CorpusProviderDispatchErrorCode>={'22023':'CORPUS_DISPATCH_INVALID',P0002:'CORPUS_DISPATCH_NOT_FOUND',P0001:'CORPUS_DISPATCH_CONFLICT',P0038:'CORPUS_DISPATCH_SOURCE_CHANGED',P0039:'CORPUS_DISPATCH_CONFIG_CHANGED','54000':'CORPUS_DISPATCH_CAPACITY_EXCEEDED','42501':'CORPUS_DISPATCH_FORBIDDEN'};
  if(error instanceof PostgresQueryError&&error.code&&Object.hasOwn(codes,error.code))return new CorpusProviderDispatchError(codes[error.code],requestId);
  return new CorpusProviderDispatchError(mutation?'CORPUS_DISPATCH_UNKNOWN':'CORPUS_DISPATCH_UNAVAILABLE',requestId);
}
