import {queryPostgres,PostgresQueryError,type PostgresQueryClient} from '../postgres/client';
import {corpusBuildFrameHash,type CorpusBuildScope} from './corpus-build-protocol';
import {copyCorpusDispatchData,corpusDispatchClosed,corpusDispatchUuid,corpusDispatchHash,corpusDispatchText,corpusDispatchInteger,freezeCorpusDispatchData,type CorpusProvider} from './corpus-provider-dispatch';

export interface CorpusTrustedProviderSeal {
 provider:CorpusProvider;operationId:string;backendId:string;backendIdentity:string;reservedName:string;
 writerUsername:string;writerRole:string;observerUsername:string;observerRole:string;adminUsername:string;
 state:'registered'|'written'|'drained'|'sealed'|'unknown';resourceId:string|null;eventCount:number;lastAcknowledgedSequence:number;
 writerSettlementDigest:string|null;writerFenceDigest:string|null;isolationDigest:string|null;schemaDigest:string|null;
 readbackDigest:string|null;verificationProfile:string|null;sealDigest:string|null;
}
export interface CorpusTrustedSealAttempt {
 profile:'corpus-trusted-seal-attempt/v1';sealAttemptId:string;requestId:string;tenantId:string;corpusId:string;buildFence:string;shardId:number;
 attemptId:string;planDigest:string;snapshotDigest:string;indexFingerprint:string;physicalGeneration:string;configurationDigest:string;
 state:'open'|'unknown'|'sealed';expectedRowCount:number;manifestDigest:string|null;rowCount:number|null;providers:readonly CorpusTrustedProviderSeal[];
 rootActivationAllowed:false;physicalDeletionAuthorized:false;
}
export interface CorpusTrustedSealAction {profile:'corpus-trusted-seal-action/v1';attempt:CorpusTrustedSealAttempt;provider:CorpusTrustedProviderSeal|null;issued:boolean}
export interface CorpusTrustedSealContext {scope:CorpusBuildScope;requestId:string;fence:string;shardId:number}
export interface CorpusTrustedSealLease extends CorpusTrustedSealContext {token:string;serviceToken:string}
export type CorpusTrustedSealEventKind='create_writer_role'|'create_writer_user'|'assign_writer_role'|'grant_writer'|'create_observer_role'|'create_observer_user'|'assign_observer_role'|'grant_observer'|'revoke_writer'|'remove_writer_role'|'delete_writer_user'|'drop_writer_role'|'disable_writer'|'retire_observer_user'|'retire_observer_role'|'revoke_observer'|'remove_observer_role';
export type CorpusTrustedSealActionName='open'|'begin_event'|'ack_event'|'unknown'|'written'|'drained'|'seal';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SCOPE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROVIDERS=['milvus','elasticsearch'] as const;
export class CorpusTrustedSealError extends Error {
 readonly code:string;readonly status:number;readonly requestId?:string;
 constructor(code='CORPUS_SEAL_UNAVAILABLE',requestId?:string){super('The private corpus seal could not be verified.');this.name='CorpusTrustedSealError';this.code=code;
  this.status=code==='CORPUS_SEAL_INVALID'?400:code==='CORPUS_SEAL_FORBIDDEN'?403:code==='CORPUS_SEAL_NOT_FOUND'?404:code==='CORPUS_SEAL_CAPACITY_EXCEEDED'?422:['CORPUS_SEAL_CONFLICT','CORPUS_SEAL_SOURCE_CHANGED','CORPUS_SEAL_CONFIG_CHANGED'].includes(code)?409:503;this.requestId=requestId;}
 toJSON(){return{name:this.name,code:this.code,status:this.status,message:this.message,...(this.requestId?{requestId:this.requestId}:{})};}
}
/** A reversible full UUID encoding keeps both Milvus principal names below 32 bytes. */
export function corpusTrustedActor(operationId:string,kind:'writer_user'|'writer_role'|'observer_user'|'observer_role'):string {
 if(!UUID.test(operationId))throw invalid();const prefixes={writer_user:'csw_',writer_role:'cswr_',observer_user:'cso_',observer_role:'csor_'};
 if(!Object.hasOwn(prefixes,kind))throw invalid();const bytes=Buffer.from(operationId.replaceAll('-',''),'hex');let acc=0,bits=0,encoded='';
 for(const byte of bytes){acc=(acc<<8)|byte;bits+=8;while(bits>=5){bits-=5;encoded+='abcdefghijklmnopqrstuvwxyz234567'[(acc>>>bits)&31];}}
 if(bits)encoded+='abcdefghijklmnopqrstuvwxyz234567'[(acc<<(5-bits))&31];return prefixes[kind]+encoded;
}
export function corpusTrustedSealDigest(values:readonly string[]):string{return corpusBuildFrameHash(['corpus-trusted-service/v1',...values]);}
export function checkedCorpusSealContext(value:CorpusTrustedSealContext):CorpusTrustedSealContext {
 const row=copyCorpusDispatchData(value,65536);
 if(!row?.scope||typeof row.scope.tenantId!=='string'||typeof row.scope.corpusId!=='string'||!SCOPE.test(row.scope.tenantId)||!SCOPE.test(row.scope.corpusId)||typeof row.requestId!=='string'||!UUID.test(row.requestId)||typeof row.fence!=='string'||!/^[1-9][0-9]{0,18}$/.test(row.fence)||BigInt(row.fence)>BigInt('9223372036854775807'))throw invalid();
 return freezeCorpusDispatchData({scope:{tenantId:row.scope.tenantId,corpusId:row.scope.corpusId},requestId:row.requestId,fence:row.fence,shardId:corpusDispatchInteger(row.shardId,0,7)});
}
function nullableHash(value:unknown){return value===null?null:corpusDispatchHash(value);}
function provider(value:unknown,expected:CorpusProvider):CorpusTrustedProviderSeal {
 const r=corpusDispatchClosed(value,['provider','operationId','backendId','backendIdentity','reservedName','writerUsername','writerRole','observerUsername','observerRole','adminUsername','state','resourceId','eventCount','lastAcknowledgedSequence','writerSettlementDigest','writerFenceDigest','isolationDigest','schemaDigest','readbackDigest','verificationProfile','sealDigest']);
 if(r.provider!==expected||typeof r.state!=='string'||!['registered','written','drained','sealed','unknown'].includes(r.state))throw invalid();
 const operationId=corpusDispatchUuid(r.operationId),eventCount=corpusDispatchInteger(r.eventCount,0,128),lastAcknowledgedSequence=corpusDispatchInteger(r.lastAcknowledgedSequence,0,eventCount);
 for(const [field,kind] of [['writerUsername','writer_user'],['writerRole','writer_role'],['observerUsername','observer_user'],['observerRole','observer_role']] as const)if(r[field]!==corpusTrustedActor(operationId,kind))throw invalid();
 const resourceId=r.resourceId===null?null:corpusDispatchText(r.resourceId,128);
 if(resourceId&&!(expected==='milvus'?/^[1-9][0-9]{0,18}$/:/^[A-Za-z0-9_-]{1,128}$/).test(resourceId))throw invalid();
 const verificationProfile=r.verificationProfile===null?null:corpusDispatchText(r.verificationProfile,100);
 if(verificationProfile!==null&&verificationProfile!==(expected==='milvus'?'milvus-corpus-auth-fenced-strong/v1':'elasticsearch-corpus-auth-write-block-pit/v1'))throw invalid();
 return {provider:expected,operationId,backendId:corpusDispatchUuid(r.backendId),backendIdentity:corpusDispatchText(r.backendIdentity,256),reservedName:corpusDispatchText(r.reservedName,255),
  writerUsername:r.writerUsername as string,writerRole:r.writerRole as string,observerUsername:r.observerUsername as string,observerRole:r.observerRole as string,adminUsername:corpusDispatchText(r.adminUsername,256),state:r.state as CorpusTrustedProviderSeal['state'],resourceId,eventCount,lastAcknowledgedSequence,
  writerSettlementDigest:nullableHash(r.writerSettlementDigest),writerFenceDigest:nullableHash(r.writerFenceDigest),isolationDigest:nullableHash(r.isolationDigest),schemaDigest:nullableHash(r.schemaDigest),readbackDigest:nullableHash(r.readbackDigest),verificationProfile,sealDigest:nullableHash(r.sealDigest)};
}
export function parseCorpusTrustedSealAttempt(value:unknown,context:CorpusTrustedSealContext):CorpusTrustedSealAttempt {
 const r=corpusDispatchClosed(copyCorpusDispatchData(value,65536),['profile','sealAttemptId','requestId','tenantId','corpusId','buildFence','shardId','attemptId','planDigest','snapshotDigest','indexFingerprint','physicalGeneration','configurationDigest','state','expectedRowCount','manifestDigest','rowCount','providers','rootActivationAllowed','physicalDeletionAuthorized']);
 if(r.profile!=='corpus-trusted-seal-attempt/v1'||r.requestId!==context.requestId||r.tenantId!==context.scope.tenantId||r.corpusId!==context.scope.corpusId||r.buildFence!==context.fence||r.shardId!==context.shardId||r.rootActivationAllowed!==false||r.physicalDeletionAuthorized!==false||!Array.isArray(r.providers)||r.providers.length!==2||typeof r.state!=='string'||!['open','unknown','sealed'].includes(r.state))throw invalid();
 const providers=PROVIDERS.map((p,i)=>provider((r.providers as unknown[])[i],p)),physicalGeneration=corpusDispatchUuid(r.physicalGeneration);
 if(providers.some(p=>p.reservedName!=='rag_corpus_'+physicalGeneration.replaceAll('-','')))throw invalid();
 const expectedRowCount=corpusDispatchInteger(r.expectedRowCount,1,13500),rowCount=r.rowCount===null?null:corpusDispatchInteger(r.rowCount,1,13500),manifestDigest=nullableHash(r.manifestDigest);
 if(r.state==='sealed'&&(rowCount!==expectedRowCount||!manifestDigest||providers.some(p=>p.state!=='sealed'||!p.sealDigest||!p.verificationProfile)))throw invalid();
 return freezeCorpusDispatchData({profile:'corpus-trusted-seal-attempt/v1',sealAttemptId:corpusDispatchUuid(r.sealAttemptId),requestId:context.requestId,tenantId:context.scope.tenantId,corpusId:context.scope.corpusId,buildFence:context.fence,shardId:context.shardId,attemptId:corpusDispatchUuid(r.attemptId),planDigest:corpusDispatchHash(r.planDigest),snapshotDigest:corpusDispatchHash(r.snapshotDigest),indexFingerprint:corpusDispatchHash(r.indexFingerprint),physicalGeneration,configurationDigest:corpusDispatchHash(r.configurationDigest),state:r.state as CorpusTrustedSealAttempt['state'],expectedRowCount,manifestDigest,rowCount,providers,rootActivationAllowed:false,physicalDeletionAuthorized:false});
}
/** Raw coordinator transport. Its receipts carry no JavaScript proof authority. */
export class PostgresCorpusTrustedSealStore {
 readonly #client:PostgresQueryClient;constructor(client:PostgresQueryClient){this.#client=client;}
 async action(input:CorpusTrustedSealLease,action:CorpusTrustedSealActionName,body:unknown):Promise<CorpusTrustedSealAction>{
  let context:CorpusTrustedSealContext,token:string,serviceToken:string,copied:unknown;
  try{const data=corpusDispatchClosed(copyCorpusDispatchData(input,65536),['scope','requestId','fence','shardId','token','serviceToken']);context=checkedCorpusSealContext({scope:data.scope as CorpusBuildScope,requestId:data.requestId as string,fence:data.fence as string,shardId:data.shardId as number});token=corpusDispatchUuid(data.token);serviceToken=corpusDispatchUuid(data.serviceToken);copied=copyCorpusDispatchData(body,65536);if(!['open','begin_event','ack_event','unknown','written','drained','seal'].includes(action))throw invalid();}
  catch{throw invalid();}
  try{const result=await queryPostgres<{result:unknown}>(this.#client,'select public.rag_corpus_trusted_seal($1::uuid,$2,$3,$4::uuid,$5::bigint,$6::integer,$7::uuid,$8,$9::jsonb) as result',[context.requestId,context.scope.tenantId,context.scope.corpusId,token,context.fence,context.shardId,serviceToken,action,JSON.stringify(copied)],'control private corpus seal');
   if(result.rows.length!==1)throw invalid();const row=corpusDispatchClosed(result.rows[0].result,['profile','attempt','provider','issued']);if(row.profile!=='corpus-trusted-seal-action/v1'||typeof row.issued!=='boolean')throw invalid();
   const attempt=parseCorpusTrustedSealAttempt(row.attempt,context);let selected:CorpusTrustedProviderSeal|null=null;if(row.provider!==null){const name=(row.provider as {provider:CorpusProvider})?.provider;if(!PROVIDERS.includes(name))throw invalid();selected=provider(row.provider,name);if(JSON.stringify(selected)!==JSON.stringify(attempt.providers.find(p=>p.provider===name)))throw invalid();}
   return freezeCorpusDispatchData({profile:'corpus-trusted-seal-action/v1',attempt,provider:selected,issued:row.issued});
  }catch(error){throw mapped(error,context.requestId,true);}
 }
 async read(input:CorpusTrustedSealContext):Promise<CorpusTrustedSealAttempt|undefined>{
  let c:CorpusTrustedSealContext;try{c=checkedCorpusSealContext(input);}catch{throw invalid();}
  try{const r=await queryPostgres<{result:unknown}>(this.#client,'select public.rag_read_corpus_trusted_seal($1::uuid,$2,$3,$4::bigint,$5::integer) as result',[c.requestId,c.scope.tenantId,c.scope.corpusId,c.fence,c.shardId],'read private corpus seal');if(r.rows.length!==1)throw invalid();return r.rows[0].result===null?undefined:parseCorpusTrustedSealAttempt(r.rows[0].result,c);}catch(e){throw mapped(e,c.requestId,false);}
 }
}
function invalid(){return new CorpusTrustedSealError('CORPUS_SEAL_INVALID');}
function mapped(error:unknown,requestId:string,mutation:boolean){if(error instanceof CorpusTrustedSealError)return error;const codes:Record<string,string>={'22023':'CORPUS_SEAL_INVALID',P0002:'CORPUS_SEAL_NOT_FOUND',P0001:'CORPUS_SEAL_CONFLICT',P0038:'CORPUS_SEAL_SOURCE_CHANGED',P0039:'CORPUS_SEAL_CONFIG_CHANGED','42501':'CORPUS_SEAL_FORBIDDEN','54000':'CORPUS_SEAL_CAPACITY_EXCEEDED'};
 return new CorpusTrustedSealError(error instanceof PostgresQueryError&&error.code&&Object.hasOwn(codes,error.code)?codes[error.code]:mutation?'CORPUS_SEAL_UNKNOWN':'CORPUS_SEAL_UNAVAILABLE',requestId);}
