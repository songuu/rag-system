import {PostgresQueryError,queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {resolveKnowledgeConfig,assertKnowledgeConfigModelPolicy,type ResolvedKnowledgeConfig} from '../knowledge/config-resolver';
import {parseKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint} from '../knowledge/config-schema';
import {parseCorpusBuildReceipt,parseCorpusBuildLease,parseCorpusBuildMemberPage,type CorpusBuildScope,type CorpusBuildBinding,
  type CorpusBuildReceipt,type CorpusBuildLeaseReceipt,type CorpusBuildMemberPage} from './corpus-build-protocol';
import {parseCorpusShardIntentPlan,type CorpusShardIntentPlan} from './corpus-shard-intents';
import {CORPUS_PREPARED_FEED_LIMITS,decodeCorpusPreparedFeedCursor,parseCorpusPreparedFeed,type CorpusPreparedFeedPage} from './corpus-prepared-feed';
export type {CorpusBuildScope,CorpusBuildReceipt,CorpusBuildLeaseReceipt,CorpusBuildMemberPage} from './corpus-build-protocol';
export type {CorpusShardIntentPlan,CorpusShardIntent,CorpusProviderIntent} from './corpus-shard-intents';
export type {CorpusPreparedFeedPage,CorpusPreparedFeedRow} from './corpus-prepared-feed';

export type CorpusBuildErrorCode='CORPUS_BUILD_INVALID'|'CORPUS_BUILD_NOT_FOUND'|'CORPUS_BUILD_CONFLICT'|'CORPUS_BUILD_SOURCE_CHANGED'|
  'CORPUS_BUILD_CONFIG_CHANGED'|'CORPUS_BUILD_CAPACITY_EXCEEDED'|'CORPUS_BUILD_FORBIDDEN'|'CORPUS_BUILD_UNAVAILABLE'|'CORPUS_BUILD_UNKNOWN';
const ERRORS:Record<CorpusBuildErrorCode,{status:number;message:string}>={
  CORPUS_BUILD_INVALID:{status:400,message:'Corpus build input is invalid.'},
  CORPUS_BUILD_NOT_FOUND:{status:404,message:'Corpus build is unavailable in this scope.'},
  CORPUS_BUILD_CONFLICT:{status:409,message:'Corpus build state, request or lease changed.'},
  CORPUS_BUILD_SOURCE_CHANGED:{status:409,message:'Corpus build source changed; inspect the original request.'},
  CORPUS_BUILD_CONFIG_CHANGED:{status:409,message:'An admitted active configuration with a pinned embedding revision is required.'},
  CORPUS_BUILD_CAPACITY_EXCEEDED:{status:422,message:'Corpus build exceeds its admission budget.'},
  CORPUS_BUILD_FORBIDDEN:{status:403,message:'Corpus build admission is not permitted.'},
  CORPUS_BUILD_UNAVAILABLE:{status:503,message:'Corpus build authority is unavailable.'},
  CORPUS_BUILD_UNKNOWN:{status:503,message:'Corpus build outcome is unknown; reconcile the original request.'},
};
/** Backend causes may contain a lease token. Only this closed diagnostic crosses callers. */
export class CorpusBuildError extends Error {
  readonly code:CorpusBuildErrorCode;readonly status:number;readonly requestId?:string;
  constructor(code:CorpusBuildErrorCode,requestId?:string){super(ERRORS[code].message);this.name='CorpusBuildError';this.code=code;this.status=ERRORS[code].status;this.requestId=requestId;}
  toJSON(){return {name:this.name,code:this.code,status:this.status,message:this.message,...(this.requestId?{requestId:this.requestId}:{})};}
}
export interface CorpusBuildRequest {scope:CorpusBuildScope;requestId:string}
export interface CorpusBuildMembersRequest extends CorpusBuildRequest {afterDocumentId?:string;limit?:number}
export interface CorpusBuildClaimRequest extends CorpusBuildRequest {expectedFence:string;leaseSeconds:number}
export interface CorpusBuildRenewRequest extends CorpusBuildRequest {token:string;fence:string;leaseSeconds:number}
export interface CorpusBuildAbandonRequest extends CorpusBuildRequest {token:string;fence:string}
export interface CorpusShardPrepareRequest extends CorpusBuildRequest {token:string;fence:string}
export interface CorpusShardReadRequest extends CorpusBuildRequest {fence:string}
export interface CorpusPreparedFeedRequest extends CorpusBuildRequest {token:string;fence:string;shardId:number;limit?:number;cursor?:string}
interface Dependencies {
  env?:NodeJS.ProcessEnv;
  resolveKnowledge?:(scope:CorpusBuildScope,client:PostgresQueryClient,env:NodeJS.ProcessEnv)=>Promise<ResolvedKnowledgeConfig>;
  assertModelPolicy?:typeof assertKnowledgeConfigModelPolicy;
}
const SCOPE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH=/^sha256:[a-f0-9]{64}$/;
const MAX=BigInt('9223372036854775807');

/** Private operator adapter: an explicit connection is required, never the app pool. */
export class PostgresCorpusBuildStore {
  private readonly client:PostgresQueryClient;
  private readonly dependencies:Dependencies;
  constructor(client:PostgresQueryClient,dependencies:Dependencies={}){this.client=client;this.dependencies=dependencies;}
  async request(input:CorpusBuildRequest):Promise<CorpusBuildReceipt>{
    const binding=checkedBinding(input),knowledge=await this.admittedKnowledge(binding);
    return this.call(binding,'rag_request_corpus_build($1::uuid,$2,$3,$4::jsonb)',[JSON.stringify(knowledge)],true,value=>{
      const receipt=parseCorpusBuildReceipt(value,binding);assertConfiguration(receipt,knowledge);return receipt;
    });
  }
  async read(input:CorpusBuildRequest):Promise<CorpusBuildReceipt|undefined>{
    const binding=checkedBinding(input);
    return this.call(binding,'rag_read_corpus_build($1::uuid,$2,$3)',[],false,value=>value===null?undefined:parseCorpusBuildReceipt(value,binding));
  }
  async readMembers(input:CorpusBuildMembersRequest):Promise<CorpusBuildMemberPage>{
    const binding=checkedBinding(input),limit=boundedInteger(input.limit??50,1,200),after=input.afterDocumentId===undefined?undefined:documentId(input.afterDocumentId);
    return this.call(binding,'rag_read_corpus_build_members($1::uuid,$2,$3,$4,$5::integer)',[after??null,limit],false,value=>parseCorpusBuildMemberPage(value,{afterDocumentId:after,limit}));
  }
  async claim(input:CorpusBuildClaimRequest):Promise<CorpusBuildLeaseReceipt>{
    const binding=checkedBinding(input),expectedFence=fence(input.expectedFence,true),leaseSeconds=boundedInteger(input.leaseSeconds,1,300);
    if(BigInt(expectedFence)===MAX)throw new CorpusBuildError('CORPUS_BUILD_CONFLICT',binding.requestId);
    const knowledge=await this.admittedKnowledge(binding);
    return this.call(binding,'rag_claim_corpus_build($1::uuid,$2,$3,$4::bigint,$5::integer)',[expectedFence,leaseSeconds],true,value=>{
      const result=parseCorpusBuildLease(value,binding);assertConfiguration(result.receipt,knowledge);
      if(result.lease.fence!==(BigInt(expectedFence)+BigInt(1)).toString())throw new Error('Invalid corpus build claim fencing.');
      return result;
    });
  }
  async renew(input:CorpusBuildRenewRequest):Promise<CorpusBuildLeaseReceipt>{
    const binding=checkedBinding(input),token=checkedUuid(input.token),expectedFence=fence(input.fence,false),leaseSeconds=boundedInteger(input.leaseSeconds,1,300);
    const knowledge=await this.admittedKnowledge(binding);
    return this.call(binding,'rag_renew_corpus_build($1::uuid,$2,$3,$4::uuid,$5::bigint,$6::integer)',[token,expectedFence,leaseSeconds],true,value=>{
      const result=parseCorpusBuildLease(value,binding);assertConfiguration(result.receipt,knowledge);
      if(result.lease.token!==token||result.lease.fence!==expectedFence)throw new Error('Invalid corpus build renewal identity.');
      return result;
    });
  }
  async abandon(input:CorpusBuildAbandonRequest):Promise<CorpusBuildReceipt>{
    const binding=checkedBinding(input),token=checkedUuid(input.token),expectedFence=fence(input.fence,false);
    return this.call(binding,'rag_abandon_corpus_build($1::uuid,$2,$3,$4::uuid,$5::bigint)',[token,expectedFence],true,value=>{
      const receipt=parseCorpusBuildReceipt(value,binding);
      if(receipt.state!=='abandoned'||receipt.fence!==expectedFence)throw new Error('Invalid abandoned build receipt.');return receipt;
    });
  }
  async prepareShardIntents(input:CorpusShardPrepareRequest):Promise<CorpusShardIntentPlan>{
    const binding=checkedBinding(input),token=checkedUuid(input.token),expectedFence=fence(input.fence,false);
    const knowledge=await this.admittedKnowledge(binding);
    return this.call(binding,'rag_prepare_corpus_shard_intents($1::uuid,$2,$3,$4::uuid,$5::bigint)',[token,expectedFence],true,value=>{
      const plan=parseCorpusShardIntentPlan(value,binding,expectedFence);assertConfigurationIdentity(plan,knowledge);return plan;
    });
  }
  async readShardIntents(input:CorpusShardReadRequest):Promise<CorpusShardIntentPlan|undefined>{
    const binding=checkedBinding(input),expectedFence=fence(input.fence,false);
    return this.call(binding,'rag_read_corpus_shard_intents($1::uuid,$2,$3,$4::bigint)',[expectedFence],false,
      value=>value===null?undefined:parseCorpusShardIntentPlan(value,binding,expectedFence));
  }
  async readPreparedFeed(input:CorpusPreparedFeedRequest):Promise<CorpusPreparedFeedPage>{
    const binding=checkedBinding(input),token=checkedUuid(input.token),buildFence=fence(input.fence,false),
      shardId=boundedInteger(input.shardId,0,7),limit=boundedInteger(input.limit??CORPUS_PREPARED_FEED_LIMITS.defaultRows,1,CORPUS_PREPARED_FEED_LIMITS.maxRows);
    const context={...binding,buildFence,shardId,limit};
    let cursor;
    try{cursor=input.cursor===undefined?null:decodeCorpusPreparedFeedCursor(input.cursor,context);}
    catch{throw new CorpusBuildError('CORPUS_BUILD_INVALID',binding.requestId);}
    const knowledge=await this.admittedKnowledge(binding);
    return this.call(binding,'rag_read_corpus_prepared_feed($1::uuid,$2,$3,$4::uuid,$5::bigint,$6::integer,$7::integer,$8::jsonb)',
      [token,buildFence,shardId,limit,cursor===null?null:JSON.stringify(cursor)],false,value=>{
        const page=parseCorpusPreparedFeed(value,{...context,cursor,metadataFields:knowledge.config.metadata.fields});
        assertConfigurationIdentity(page.plan,knowledge);
        if(Object.entries(knowledge.config.embedding).some(([key,value])=>page.embedding[key as keyof typeof page.embedding]!==value))throw new Error('Corpus prepared feed embedding differs.');
        return page;
      });
  }
  private async admittedKnowledge(binding:CorpusBuildBinding):Promise<ResolvedKnowledgeConfig>{
    const env=this.dependencies.env??process.env;let knowledge:ResolvedKnowledgeConfig;
    try{
      const supplied=await (this.dependencies.resolveKnowledge?.(binding.scope,this.client,env)??resolveKnowledgeConfig(binding.scope,{client:this.client,env}));
      const config=parseKnowledgeBaseConfig(supplied.config);
      if(supplied.source!=='active'||supplied.scope.tenantId!==binding.scope.tenantId||supplied.scope.corpusId!==binding.scope.corpusId||!positiveDecimal(supplied.headVersion)||!positiveDecimal(supplied.revision)
        ||BigInt(supplied.revision)>BigInt(supplied.headVersion)||!config.embedding.revision||!HASH.test(config.embedding.revision)||config.embedding.dimension!==768
        ||knowledgeConfigDigest(config)!==supplied.configDigest||knowledgeIndexFingerprint(config)!==supplied.indexFingerprint)
        throw new CorpusBuildError('CORPUS_BUILD_CONFIG_CHANGED',binding.requestId);
      knowledge={scope:{...binding.scope},source:'active',headVersion:supplied.headVersion,revision:supplied.revision,configDigest:supplied.configDigest,indexFingerprint:supplied.indexFingerprint,config};
    }catch(error){
      if(error instanceof CorpusBuildError)throw error;
      if(error&&typeof error==='object'&&'status'in error&&[400,409,422].includes(Number(error.status)))throw new CorpusBuildError('CORPUS_BUILD_CONFIG_CHANGED',binding.requestId);
      throw new CorpusBuildError('CORPUS_BUILD_UNAVAILABLE',binding.requestId);
    }
    try{(this.dependencies.assertModelPolicy??assertKnowledgeConfigModelPolicy)(knowledge.config,env);}
    catch{throw new CorpusBuildError('CORPUS_BUILD_FORBIDDEN',binding.requestId);}
    return knowledge;
  }
  private async call<T>(binding:CorpusBuildBinding,expression:string,tail:unknown[],mutation:boolean,parse:(value:unknown)=>T):Promise<T>{
    try{
      const result=await queryPostgres<{result:unknown}>(this.client,'select public.'+expression+' as result',
        [binding.requestId,binding.scope.tenantId,binding.scope.corpusId,...tail],'control private corpus build');
      if(result.rows.length!==1)throw new Error('Invalid corpus build receipt cardinality.');
      return parse(result.rows[0]?.result);
    }catch(error){throw mapped(error,binding.requestId,mutation);}
  }
}
function assertConfiguration(receipt:CorpusBuildReceipt,knowledge:ResolvedKnowledgeConfig){
  assertConfigurationIdentity(receipt,knowledge);
  if(Object.entries(knowledge.config.embedding).some(([key,value])=>receipt.embedding[key as keyof typeof receipt.embedding]!==value))throw new Error('Corpus build configuration binding differs.');
}
function assertConfigurationIdentity(receipt:Pick<CorpusBuildReceipt,'configHeadVersion'|'configRevision'|'configDigest'|'indexFingerprint'>,knowledge:ResolvedKnowledgeConfig){
  if(receipt.configHeadVersion!==knowledge.headVersion||receipt.configRevision!==knowledge.revision||receipt.configDigest!==knowledge.configDigest||receipt.indexFingerprint!==knowledge.indexFingerprint)throw new Error('Corpus build configuration binding differs.');
}
function checkedBinding(input:CorpusBuildRequest):CorpusBuildBinding{
  const tenantId=input?.scope?.tenantId,corpusId=input?.scope?.corpusId;
  if(typeof tenantId!=='string'||typeof corpusId!=='string'||!SCOPE.test(tenantId)||!SCOPE.test(corpusId))throw new CorpusBuildError('CORPUS_BUILD_INVALID');
  return {scope:{tenantId,corpusId},requestId:checkedUuid(input.requestId)};
}
function checkedUuid(value:unknown):string{if(typeof value!=='string'||!UUID.test(value))throw new CorpusBuildError('CORPUS_BUILD_INVALID');return value.toLowerCase();}
function positiveDecimal(value:unknown):value is string{return typeof value==='string'&&/^[1-9][0-9]{0,18}$/.test(value)&&BigInt(value)<=MAX;}
function fence(value:unknown,zero:boolean):string{if(typeof value!=='string'||!(zero?/^(0|[1-9][0-9]{0,18})$/:/^[1-9][0-9]{0,18}$/).test(value)||BigInt(value)>MAX)throw new CorpusBuildError('CORPUS_BUILD_INVALID');return value;}
function boundedInteger(value:unknown,min:number,max:number):number{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw new CorpusBuildError('CORPUS_BUILD_INVALID');return value;}
function documentId(value:unknown):string{if(typeof value!=='string'||!value||value!==value.trim()||value.length>256||/[\u0000-\u001f\u007f]/.test(value)||Buffer.from(value,'utf8').toString('utf8')!==value)throw new CorpusBuildError('CORPUS_BUILD_INVALID');return value;}
function mapped(error:unknown,requestId:string,mutation:boolean):CorpusBuildError{
  if(error instanceof CorpusBuildError)return error;
  if(error instanceof PostgresQueryError){
    const codes:Record<string,CorpusBuildErrorCode>={'22023':'CORPUS_BUILD_INVALID',P0002:'CORPUS_BUILD_NOT_FOUND',P0001:'CORPUS_BUILD_CONFLICT',P0038:'CORPUS_BUILD_SOURCE_CHANGED',P0039:'CORPUS_BUILD_CONFIG_CHANGED','54000':'CORPUS_BUILD_CAPACITY_EXCEEDED','42501':'CORPUS_BUILD_FORBIDDEN'};
    if(error.code&&Object.hasOwn(codes,error.code))return new CorpusBuildError(codes[error.code],requestId);
  }
  // A five-character code may be a transport error (EPIPE/EPERM), not a rollback acknowledgement.
  // Preserve the original request for reconciliation whenever a mutation's result is unrecognized.
  return new CorpusBuildError(mutation?'CORPUS_BUILD_UNKNOWN':'CORPUS_BUILD_UNAVAILABLE',requestId);
}
