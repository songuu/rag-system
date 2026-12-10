import {normalizeCorpusBackupExpectedReaders,corpusBackupExpectedReadersDigest,combineCorpusExpectedReaders,type CorpusBackupExpectedReader} from './corpus-backup-credentials';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {Client as PgClient,type ClientConfig} from 'pg';
import {Client as EsClient} from '@elastic/elasticsearch';
import {MilvusClient} from '@zilliz/milvus2-sdk-node';
import {PublicationOwnerSession} from './publication-owner-session';
import {PostgresCorpusBuildStore} from './corpus-build-store';
import type {CorpusBuildMember} from './corpus-build-protocol';
import {assertCorpusBuildOperatorPostgresCapability} from './corpus-build-capability';
import {assertCorpusTrustedSealCoordinatorPostgresCapability} from './corpus-trusted-seal-capability';
import {runPostgresCorpusProviderDispatch} from './corpus-provider-dispatch-runtime';
import {createCorpusMilvusProviderPort,createCorpusElasticsearchProviderPort,buildCorpusElasticsearchWriterRole} from './corpus-provider-adapters';
import {copyCorpusDispatchData,corpusProviderOwnerMarker,corpusProviderBinding,corpusDispatchUuid,corpusDispatchInteger,type CorpusProvider,type CorpusProviderBinding} from './corpus-provider-dispatch';
import {createCorpusPhysicalRow} from './corpus-physical-row';
import {buildCorpusSealExpectedIndex,observeCorpusMilvusSeal,observeCorpusElasticsearchSeal,type CorpusSealReadbackObservation} from './corpus-seal-observer';
import {PostgresCorpusTrustedSealStore,CorpusTrustedSealError,checkedCorpusSealContext,corpusTrustedSealDigest,type CorpusTrustedSealContext,type CorpusTrustedSealLease,type CorpusTrustedSealAttempt,type CorpusTrustedSealEventKind} from './corpus-trusted-seals';
import {assertCorpusMilvusSuccess,assertCorpusMilvusIsolation,assertCorpusMilvusRejected,assertCorpusElasticsearchIsolation,assertCorpusElasticsearchRejected,corpusElasticsearchObserverRole} from './corpus-trusted-seal-rbac';

import {normalizeCorpusQueryExpectedReaders,corpusQueryExpectedReadersDigest,type CorpusQueryExpectedReader} from './corpus-query-credentials';

interface Credential {username:string;password:string}
interface Backend {backendId:string;backendIdentity:string}
export interface TrustedCorpusSealConfig {
 enabled:true;operatorPostgres:ClientConfig;coordinatorPostgres:ClientConfig;
 milvus:{address:string;admin:Credential;backend:Backend};
 elasticsearch:{node:string;ca:string;admin:Credential;backend:Backend};env?:NodeJS.ProcessEnv;timeoutMs?:number;expectedReaders?:CorpusQueryExpectedReader[];expectedBackupReaders?:CorpusBackupExpectedReader[];
}
export interface CorpusTrustedSealRequest extends CorpusTrustedSealContext {token:string}
interface Proof {lease:CorpusTrustedSealLease;body:unknown}
const proofs=new WeakMap<object,Proof>();
/** Public sink accepts only proof objects issued by the genuine service below. */
export async function recordVerifiedCorpusTrustedSeal(store:Pick<PostgresCorpusTrustedSealStore,'action'>,proof:object):Promise<CorpusTrustedSealAttempt>{
 const issued=proof&&typeof proof==='object'?proofs.get(proof):undefined;if(!issued)throw new CorpusTrustedSealError('CORPUS_SEAL_FORBIDDEN');proofs.delete(proof);
 return(await store.action(issued.lease,'seal',issued.body)).attempt;
}
function credential(value:unknown):Credential {const r=record(value,['username','password']);if(typeof r.username!=='string'||!r.username||typeof r.password!=='string'||r.password.length<8)throw invalid();return{username:r.username,password:r.password};}
function postgres(value:unknown):ClientConfig {const r=record(value,['host','port','user','password','database']);if(!['127.0.0.1','localhost','::1'].includes(String(r.host))||!Number.isInteger(r.port)||Number(r.port)<1||Number(r.port)>65535||typeof r.database!=='string'||!/^[A-Za-z0-9_]{1,63}$/.test(r.database))throw invalid();const c=credential({username:r.user,password:r.password});return{host:String(r.host),port:Number(r.port),user:c.username,password:c.password,database:r.database};}
function record(value:unknown,keys:readonly string[],maxBytes=65536):Record<string,unknown>{const r=copyCorpusDispatchData(value,maxBytes);if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).sort().join(',')!==[...keys].sort().join(','))throw invalid();return r as Record<string,unknown>;}
function backend(value:unknown):Backend {const r=record(value,['backendId','backendIdentity']);if(typeof r.backendIdentity!=='string'||!r.backendIdentity||r.backendIdentity.length>256)throw invalid();return{backendId:corpusDispatchUuid(r.backendId),backendIdentity:r.backendIdentity};}
function validate(value:TrustedCorpusSealConfig):TrustedCorpusSealConfig {
 const keys=['enabled','operatorPostgres','coordinatorPostgres','milvus','elasticsearch',...(Object.hasOwn(value,'env')?['env']:[]),...(Object.hasOwn(value,'timeoutMs')?['timeoutMs']:[]),...(Object.hasOwn(value,'expectedReaders')?['expectedReaders']:[]),...(Object.hasOwn(value,'expectedBackupReaders')?['expectedBackupReaders']:[])];
 const r=record(value,keys,Object.hasOwn(value,'expectedBackupReaders')?2*1024*1024:65536);if(r.enabled!==true)throw invalid();const op=postgres(r.operatorPostgres),co=postgres(r.coordinatorPostgres);
 if(op.host!==co.host||op.port!==co.port||op.database!==co.database||op.user===co.user)throw invalid();
 const m=record(r.milvus,['address','admin','backend']),e=record(r.elasticsearch,['node','ca','admin','backend']);
 if(typeof m.address!=='string'||!/^(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/.test(m.address)||Number(m.address.slice(m.address.lastIndexOf(':')+1))<1||Number(m.address.slice(m.address.lastIndexOf(':')+1))>65535||typeof e.node!=='string'||typeof e.ca!=='string'||!e.ca)throw invalid();
 const url=new URL(e.node);if(url.protocol!=='https:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw invalid();
 const expectedReaders=normalizeCorpusQueryExpectedReaders(r.expectedReaders??[]),expectedBackupReaders=normalizeCorpusBackupExpectedReaders(r.expectedBackupReaders??[]);for(const reader of combineCorpusExpectedReaders(expectedReaders,expectedBackupReaders)){const target=reader.provider==='milvus'?backend(m.backend):backend(e.backend);if(reader.backendId!==target.backendId||reader.backendIdentity!==target.backendIdentity)throw invalid();}
 const timeoutMs=r.timeoutMs===undefined?30000:corpusDispatchInteger(r.timeoutMs,1000,30000);
 return{enabled:true,operatorPostgres:op,coordinatorPostgres:co,milvus:{address:m.address,admin:credential(m.admin),backend:backend(m.backend)},elasticsearch:{node:url.toString(),ca:e.ca,admin:credential(e.admin),backend:backend(e.backend)},...(r.env===undefined?{}:{env:r.env as NodeJS.ProcessEnv}),timeoutMs,expectedReaders,expectedBackupReaders};
}
const secret=()=>`Aa1${randomBytes(24).toString('hex')}`;
const providers=['milvus','elasticsearch'] as const;

/** Native audit inventories have a separate budget from row and actor traffic.
 * Large backup-reader roles must remain auditable before C42 can seal a shard. */
export function corpusTrustedSealResponseLimits(input:TrustedCorpusSealConfig):Readonly<{actor:number;milvusAdmin:number;elasticsearchAdmin:number}>{
 const cfg=validate(input),actor=1048576;
 return Object.freeze({actor,milvusAdmin:cfg.expectedBackupReaders!.some(r=>r.provider==='milvus')?16*1024*1024:actor,
  elasticsearchAdmin:cfg.expectedBackupReaders!.some(r=>r.provider==='elasticsearch')?16*1024*1024:actor});
}

/** Dedicated authenticated backend service. No caller SDK clients, authority
 * booleans or verification callbacks can enter this constructor. */
export class TrustedCorpusSealService {
 readonly #config:TrustedCorpusSealConfig;#busy=false;
 constructor(config:TrustedCorpusSealConfig){try{this.#config=validate(config);}catch{throw invalid();}}
 async buildAndSeal(input:CorpusTrustedSealRequest):Promise<CorpusTrustedSealAttempt>{
  if(this.#busy)throw new CorpusTrustedSealError('CORPUS_SEAL_CONFLICT');this.#busy=true;
  let operator:PgClient|undefined,coordinator:PgClient|undefined,globalOwner:PublicationOwnerSession|undefined;
  const mc:MilvusClient[]=[],ec:EsClient[]=[];let store:PostgresCorpusTrustedSealStore|undefined,lease:CorpusTrustedSealLease|undefined,attempt:CorpusTrustedSealAttempt|undefined;
  let failed=false,closing=false,commitPhase=false;const abort=new AbortController();const pending=new Set<Promise<unknown>>();const latest=new Map<CorpusProvider,{sequence:number;eventDigest:string}>();
  try{
   let safe:Record<string,unknown>;try{safe=record(input,['scope','requestId','token','fence','shardId']);}catch{throw invalid();}const context=checkedCorpusSealContext({scope:safe.scope as CorpusTrustedSealContext['scope'],requestId:safe.requestId as string,fence:safe.fence as string,shardId:safe.shardId as number}),token=corpusDispatchUuid(safe.token),serviceToken=randomUUID(),cfg=this.#config;
   const privatePg=(options:ClientConfig,name:string)=>new PgClient({...options,connectionTimeoutMillis:cfg.timeoutMs,statement_timeout:cfg.timeoutMs,lock_timeout:cfg.timeoutMs,query_timeout:cfg.timeoutMs!+1000,application_name:name});
   lease={...context,token,serviceToken};operator=privatePg(cfg.operatorPostgres,'rag-corpus-trusted-source');coordinator=privatePg(cfg.coordinatorPostgres,'rag-corpus-trusted-coordinator');globalOwner=new PublicationOwnerSession({...cfg.coordinatorPostgres,statement_timeout:cfg.timeoutMs,lock_timeout:cfg.timeoutMs,query_timeout:cfg.timeoutMs!+1000},300000);
   // Idle pg sessions emit an error outside query promises. Convert it to the
   // same fail-closed state as a rejected RPC, never an uncaught process error.
   for(const client of [operator,coordinator]){const lost=()=>{if(!closing){failed=true;abort.abort();}};client.on('error',lost);client.on('end',lost);}
   await globalOwner.start();await operator.connect();await coordinator.connect();await Promise.all([assertCorpusBuildOperatorPostgresCapability(operator),assertCorpusTrustedSealCoordinatorPostgresCapability(coordinator)]);
   store=new PostgresCorpusTrustedSealStore(coordinator);const build=new PostgresCorpusBuildStore(operator,{env:cfg.env});
   const plan=await build.readShardIntents({...context});if(!plan||!plan.shards[context.shardId].chunkCount)throw invalid();
   await build.renew({...context,token,leaseSeconds:300});const members:CorpusBuildMember[]=[];let afterDocumentId:string|undefined;do{const page=await build.readMembers({...context,afterDocumentId,limit:200});members.push(...page.items);afterDocumentId=page.nextAfter??undefined;}while(afterDocumentId);
   const first=await build.readPreparedFeed({...context,token,limit:64});
   const expected=await buildCorpusSealExpectedIndex({plan,members,embedding:first.embedding,shardId:context.shardId,rows:(async function*(){let page=first;for(;;){for(const row of page.rows)yield createCorpusPhysicalRow({plan:page.plan,embedding:page.embedding,shardId:context.shardId,row});if(!page.nextCursor)break;page=await build.readPreparedFeed({...context,token,limit:64,cursor:page.nextCursor});}})()});
   const configurationDigest=corpusTrustedSealConfigurationDigest(cfg);const milvusReaders=cfg.expectedReaders!.filter(r=>r.provider==='milvus'),esReaders=cfg.expectedReaders!.filter(r=>r.provider==='elasticsearch'),milvusBackupReaders=cfg.expectedBackupReaders!.filter(r=>r.provider==='milvus'),esBackupReaders=cfg.expectedBackupReaders!.filter(r=>r.provider==='elasticsearch');
   const limits=corpusTrustedSealResponseLimits(cfg);
   const newMilvus=(credentials?:Credential,responseBytes=limits.actor)=>{const client=new MilvusClient({address:cfg.milvus.address,...credentials,timeout:cfg.timeoutMs,maxRetries:0,isGlobal:false,__SKIP_CONNECT__:true,channelOptions:{'grpc.enable_retries':0,'grpc.max_receive_message_length':responseBytes}});mc.push(client);return client;};
   const newEs=(credentials?:Credential,responseBytes=limits.actor)=>{const client=new EsClient({node:cfg.elasticsearch.node,...(credentials?{auth:credentials}:{}),tls:{ca:cfg.elasticsearch.ca},maxRetries:0,requestTimeout:cfg.timeoutMs,maxResponseSize:responseBytes});ec.push(client);return client;};
   const ma=newMilvus(cfg.milvus.admin,limits.milvusAdmin),ea=newEs(cfg.elasticsearch.admin,limits.elasticsearchAdmin),anonymousM=newMilvus(),defaultM=newMilvus({username:'root',password:'Milvus'}),anonymousE=newEs();
   await Promise.all([assertCorpusMilvusRejected(anonymousM),assertCorpusMilvusRejected(defaultM),assertCorpusElasticsearchRejected(anonymousE)]);
   const bindingFor=(provider:CorpusProvider,resourceId:string|null):CorpusProviderBinding=>{const shard=plan.shards[context.shardId],intent=shard[provider]!;const b={requestId:context.requestId,...context.scope,buildFence:context.fence,attemptId:plan.attemptId,shardId:context.shardId,provider,operationId:intent.operationId,physicalGeneration:shard.physicalGeneration!,planDigest:plan.planDigest,snapshotDigest:plan.snapshotDigest,indexFingerprint:plan.indexFingerprint,reservedName:intent.reservedName,...cfg[provider==='milvus'?'milvus':'elasticsearch'].backend,resourceId};return{...b,ownerMarker:corpusProviderOwnerMarker(b)};};
   await Promise.all([assertCorpusMilvusIsolation(ma,undefined,'baseline',milvusReaders,milvusBackupReaders),assertCorpusElasticsearchIsolation(ea,bindingFor('elasticsearch',null),undefined,'baseline',cfg.elasticsearch.admin.username,esReaders,esBackupReaders)]);
   const opened=await store.action(lease,'open',{configurationDigest,providers:providers.map(provider=>({provider,...cfg[provider==='milvus'?'milvus':'elasticsearch'].backend,adminUsername:cfg[provider==='milvus'?'milvus':'elasticsearch'].admin.username}))});attempt=opened.attempt;
   let renewedAt=Date.now();const current=async(checkSource=true)=>{if(failed||pending.size)throw new CorpusTrustedSealError('CORPUS_SEAL_UNKNOWN',context.requestId);await globalOwner!.assertOwner();if(Date.now()-renewedAt>60000){await build.renew({...context,token,leaseSeconds:300});renewedAt=Date.now();}if(checkSource)await build.readPreparedFeed({...context,token,limit:1});await globalOwner!.assertOwner();};
   const event=async<T>(provider:CorpusProvider,kind:CorpusTrustedSealEventKind,args:readonly string[],work:()=>Promise<T>):Promise<T>=>{
    await current();const actor=attempt!.providers.find(p=>p.provider===provider)!,sequence=actor.eventCount+1,eventDigest=corpusTrustedSealDigest(['event',attempt!.sealAttemptId,provider,String(sequence),kind,...args]);
    const started=await store!.action(lease!,'begin_event',{provider,sequence,kind,eventDigest});attempt=started.attempt;if(!started.issued)throw new CorpusTrustedSealError('CORPUS_SEAL_CONFLICT');latest.set(provider,{sequence,eventDigest});
    await current();const promise=Promise.resolve().then(()=>{if(failed||abort.signal.aborted||globalOwner!.signal.aborted)throw new CorpusTrustedSealError('CORPUS_SEAL_UNKNOWN');return work();});pending.add(promise);
    try{const result=await promise;pending.delete(promise);const acknowledgementDigest=corpusTrustedSealDigest(['event-ack',eventDigest]);attempt=(await store!.action(lease!,'ack_event',{provider,sequence,eventDigest,acknowledgementDigest})).attempt;return result;}
    catch{pending.delete(promise);failed=true;await store!.action(lease!,'unknown',{provider,sequence,eventDigest}).catch(()=>undefined);throw new CorpusTrustedSealError('CORPUS_SEAL_UNKNOWN',context.requestId);}
   };
   const observations:CorpusSealReadbackObservation[]=[];
   const proof=await globalOwner.execute(async ownerSignal=>{
    const signal=AbortSignal.any([ownerSignal,abort.signal]);
    for(const provider of providers){
     const actor=attempt!.providers.find(p=>p.provider===provider)!,writerPassword=secret(),observerPassword=secret();let b=bindingFor(provider,null);
     if(provider==='milvus'){
      await event(provider,'create_writer_role',[actor.writerRole],async()=>assertCorpusMilvusSuccess(await ma.createRole({roleName:actor.writerRole})));
      await event(provider,'create_writer_user',[actor.writerUsername],async()=>assertCorpusMilvusSuccess(await ma.createUser({username:actor.writerUsername,password:writerPassword})));
      await event(provider,'assign_writer_role',[actor.writerUsername,actor.writerRole],async()=>assertCorpusMilvusSuccess(await ma.addUserToRole({username:actor.writerUsername,roleName:actor.writerRole})));
      for(const privilege of ['CreateCollection','CollectionReadWrite'])await event(provider,'grant_writer',[actor.writerRole,privilege,b.reservedName],async()=>assertCorpusMilvusSuccess(await ma.grantPrivilegeV2({role:actor.writerRole,privilege,db_name:'default',collection_name:privilege==='CreateCollection'?'*':b.reservedName})));
      await event(provider,'create_observer_role',[actor.observerRole],async()=>assertCorpusMilvusSuccess(await ma.createRole({roleName:actor.observerRole})));
      await event(provider,'create_observer_user',[actor.observerUsername],async()=>assertCorpusMilvusSuccess(await ma.createUser({username:actor.observerUsername,password:observerPassword})));
      await event(provider,'assign_observer_role',[actor.observerUsername,actor.observerRole],async()=>assertCorpusMilvusSuccess(await ma.addUserToRole({username:actor.observerUsername,roleName:actor.observerRole})));
      await event(provider,'grant_observer',[actor.observerRole,'CollectionReadOnly',b.reservedName],async()=>assertCorpusMilvusSuccess(await ma.grantPrivilegeV2({role:actor.observerRole,privilege:'CollectionReadOnly',db_name:'default',collection_name:b.reservedName})));
     }else{
      const allUsers=await ea.security.getUser(),allRoles=await ea.security.getRole();if([actor.writerUsername,actor.observerUsername].some(n=>Object.hasOwn(allUsers,n))||[actor.writerRole,actor.observerRole].some(n=>Object.hasOwn(allRoles,n)))throw new CorpusTrustedSealError('CORPUS_SEAL_CONFLICT');
      await event(provider,'create_writer_role',[actor.writerRole,b.reservedName],async()=>{if((await ea.security.putRole({name:actor.writerRole,...buildCorpusElasticsearchWriterRole(b)})).role.created!==true)throw invalid();});
      await event(provider,'create_writer_user',[actor.writerUsername,actor.writerRole],async()=>{if((await ea.security.putUser({username:actor.writerUsername,password:writerPassword,roles:[actor.writerRole]})).created!==true)throw invalid();});
      await event(provider,'create_observer_role',[actor.observerRole,b.reservedName],async()=>{if((await ea.security.putRole({name:actor.observerRole,...corpusElasticsearchObserverRole(b)})).role.created!==true)throw invalid();});
      await event(provider,'create_observer_user',[actor.observerUsername,actor.observerRole],async()=>{if((await ea.security.putUser({username:actor.observerUsername,password:observerPassword,roles:[actor.observerRole]})).created!==true)throw invalid();});
     }
     const writerM=provider==='milvus'?newMilvus({username:actor.writerUsername,password:writerPassword}):undefined,observerM=provider==='milvus'?newMilvus({username:actor.observerUsername,password:observerPassword}):undefined;
     const writerE=provider==='elasticsearch'?newEs({username:actor.writerUsername,password:writerPassword}):undefined,observerE=provider==='elasticsearch'?newEs({username:actor.observerUsername,password:observerPassword}):undefined;
     const active=async()=>{await current();if(provider==='milvus')await assertCorpusMilvusIsolation(ma,actor,'active',milvusReaders,milvusBackupReaders);else await assertCorpusElasticsearchIsolation(ea,b,actor,'active',cfg.elasticsearch.admin.username,esReaders,esBackupReaders);};
     await active();const port=provider==='milvus'?createCorpusMilvusProviderPort({enabled:true,client:writerM!,backend:cfg.milvus.backend,assertBackendBinding:active}):createCorpusElasticsearchProviderPort({enabled:true,client:writerE!,backend:cfg.elasticsearch.backend,assertBackendBinding:active});
     const result=await runPostgresCorpusProviderDispatch({postgresConfig:cfg.operatorPostgres,request:{...context,token},port,env:cfg.env,timeoutMs:cfg.timeoutMs});
     if(!result.operation||result.operation.state!=='completed'||result.manifest.manifestDigest!==expected.manifest.manifestDigest)throw new CorpusTrustedSealError('CORPUS_SEAL_UNKNOWN');
     b=corpusProviderBinding(result.operation);attempt=(await store!.action(lease!,'written',{provider,resourceId:b.resourceId})).attempt;
     const writerSettlementDigest=corpusTrustedSealDigest(['settled',provider,b.operationId,b.resourceId!,String(result.operation.lastSequence),String(result.operation.lastAcknowledgedSequence),result.manifest.manifestDigest]);
     if(provider==='milvus'){
      for(const privilege of ['CreateCollection','CollectionReadWrite'])await event(provider,'revoke_writer',[actor.writerRole,privilege,b.reservedName],async()=>assertCorpusMilvusSuccess(await ma.revokePrivilegeV2({role:actor.writerRole,privilege,db_name:'default',collection_name:privilege==='CreateCollection'?'*':b.reservedName})));
      await event(provider,'remove_writer_role',[actor.writerUsername,actor.writerRole],async()=>assertCorpusMilvusSuccess(await ma.removeUserFromRole({username:actor.writerUsername,roleName:actor.writerRole})));
      await event(provider,'delete_writer_user',[actor.writerUsername],async()=>assertCorpusMilvusSuccess(await ma.deleteUser({username:actor.writerUsername})));
      await event(provider,'drop_writer_role',[actor.writerRole],async()=>assertCorpusMilvusSuccess(await ma.dropRole({roleName:actor.writerRole})));
      await assertCorpusMilvusRejected(newMilvus({username:actor.writerUsername,password:writerPassword}));await writerM!.closeConnection();await assertCorpusMilvusIsolation(ma,actor,'fenced',milvusReaders,milvusBackupReaders);
     }else{
      await event(provider,'disable_writer',[actor.writerUsername],async()=>{await ea.security.disableUser({username:actor.writerUsername});if((await ea.security.getUser({username:actor.writerUsername}))[actor.writerUsername]?.enabled!==false)throw invalid();});
      await event(provider,'delete_writer_user',[actor.writerUsername],async()=>{if((await ea.security.deleteUser({username:actor.writerUsername})).found!==true)throw invalid();});
      await event(provider,'drop_writer_role',[actor.writerRole],async()=>{if((await ea.security.deleteRole({name:actor.writerRole})).found!==true)throw invalid();});
      await assertCorpusElasticsearchRejected(newEs({username:actor.writerUsername,password:writerPassword}));await writerE!.close();await assertCorpusElasticsearchIsolation(ea,b,actor,'fenced',cfg.elasticsearch.admin.username,esReaders,esBackupReaders);
     }
     await current();const writerFenceDigest=corpusTrustedSealDigest(['fenced',provider,b.operationId,actor.writerUsername,actor.writerRole]);
     const isolationDigest=corpusTrustedSealDigest(['authenticated-isolation',configurationDigest,provider,b.backendId,b.backendIdentity,actor.writerUsername,actor.observerUsername]);
     attempt=(await store!.action(lease!,'drained',{provider,resourceId:b.resourceId,writerSettlementDigest,writerFenceDigest,isolationDigest})).attempt;
     // Each bounded page checks the live owner; complete source freshness is
     // checked on both sides and again by the atomic seal SQL transaction.
     await current();const observerCurrent=()=>current(false);
     const observed=provider==='milvus'?await observeCorpusMilvusSeal({client:observerM!,binding:b,expected,assertCurrent:observerCurrent,signal}):await observeCorpusElasticsearchSeal({client:observerE!,binding:b,expected,assertCurrent:observerCurrent,signal});await current();
     observations.push(observed);
     if(provider==='milvus'){
      await event(provider,'revoke_observer',[actor.observerRole,'CollectionReadOnly',b.reservedName],async()=>assertCorpusMilvusSuccess(await ma.revokePrivilegeV2({role:actor.observerRole,privilege:'CollectionReadOnly',db_name:'default',collection_name:b.reservedName})));
      await event(provider,'remove_observer_role',[actor.observerUsername,actor.observerRole],async()=>assertCorpusMilvusSuccess(await ma.removeUserFromRole({username:actor.observerUsername,roleName:actor.observerRole})));
      await event(provider,'retire_observer_user',[actor.observerUsername],async()=>assertCorpusMilvusSuccess(await ma.deleteUser({username:actor.observerUsername})));
      await event(provider,'retire_observer_role',[actor.observerRole],async()=>assertCorpusMilvusSuccess(await ma.dropRole({roleName:actor.observerRole})));await observerM!.closeConnection();await assertCorpusMilvusIsolation(ma,undefined,'retired',milvusReaders,milvusBackupReaders);
     }else{
      await event(provider,'retire_observer_user',[actor.observerUsername],async()=>{if((await ea.security.deleteUser({username:actor.observerUsername})).found!==true)throw invalid();});await event(provider,'retire_observer_role',[actor.observerRole],async()=>{if((await ea.security.deleteRole({name:actor.observerRole})).found!==true)throw invalid();});await observerE!.close();await assertCorpusElasticsearchIsolation(ea,b,undefined,'retired',cfg.elasticsearch.admin.username,esReaders,esBackupReaders);
     }
    }
    await current();if(signal.aborted||failed||pending.size||observations.length!==2)throw new CorpusTrustedSealError('CORPUS_SEAL_UNKNOWN');
    const issued=Object.freeze({profile:'corpus-trusted-service-proof/v1'});proofs.set(issued,{lease:lease!,body:{manifestDigest:expected.manifest.manifestDigest,rowCount:expected.manifest.rowCount,providers:observations.map(o=>({provider:o.provider,resourceId:o.binding.resourceId,schemaDigest:o.schemaDigest,readbackDigest:o.readbackDigest,isolationDigest:attempt!.providers.find(p=>p.provider===o.provider)!.isolationDigest}))}});
    return issued;
   });
   // The bounded physical phase must settle and pass execute's final owner
   // check before SQL commit begins. A lost commit ACK is metadata ambiguity;
   // it never reclassifies known ACKed retirements or permits another RPC.
   await current();await globalOwner.assertOwner();if(failed||abort.signal.aborted||pending.size||globalOwner.signal.aborted)throw new CorpusTrustedSealError('CORPUS_SEAL_UNKNOWN');commitPhase=true;return await recordVerifiedCorpusTrustedSeal(store,proof);
  }catch(error){failed=true;if(commitPhase)throw new CorpusTrustedSealError('CORPUS_SEAL_COMMIT_UNKNOWN',lease?.requestId);if(store&&lease)for(const [provider,identity]of latest)await store.action(lease,'unknown',{provider,...identity}).catch(()=>undefined);if(error instanceof CorpusTrustedSealError)throw error;throw new CorpusTrustedSealError('CORPUS_SEAL_UNKNOWN');}
  finally{closing=true;await Promise.allSettled([...mc.map(c=>c.closeConnection()),...ec.map(c=>c.close()),operator?.end(),coordinator?.end()]);await globalOwner?.close().catch(()=>undefined);this.#busy=false;}
 }
}
function invalid(){return new CorpusTrustedSealError('CORPUS_SEAL_INVALID');}

/** Empty inventories intentionally retain the original C42 configuration hash. */
export function corpusTrustedSealConfigurationDigest(config:TrustedCorpusSealConfig):string {
 const cfg=validate(config),readersDigest=corpusQueryExpectedReadersDigest(cfg.expectedReaders??[]),backupDigest=corpusBackupExpectedReadersDigest(cfg.expectedBackupReaders??[]);
 return corpusTrustedSealDigest(['configuration',cfg.operatorPostgres.host!,String(cfg.operatorPostgres.port),cfg.operatorPostgres.database!,cfg.milvus.address,cfg.milvus.backend.backendId,cfg.milvus.backend.backendIdentity,cfg.elasticsearch.node,createHash('sha256').update(cfg.elasticsearch.ca).digest('hex'),cfg.elasticsearch.backend.backendId,cfg.elasticsearch.backend.backendIdentity,...(readersDigest?['expected-readers/v1',readersDigest]:[]),...(backupDigest?['expected-backup-readers/v1',backupDigest]:[])]);
}
