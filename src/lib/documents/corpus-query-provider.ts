import {MilvusClient,ConsistencyLevelEnum,LoadState} from '@zilliz/milvus2-sdk-node';
import {Client as ElasticsearchClient,type estypes} from '@elastic/elasticsearch';
import {types} from 'node:util';
import {parseCorpusQueryCredentialManifest,corpusQueryExpectedReaders,assertCorpusMilvusQueryReaderPrivileges,assertCorpusElasticsearchQueryReaderPrivileges,type CorpusQueryCredentialManifest,type CorpusQueryCredentialProfile,type CorpusQueryExpectedReader} from './corpus-query-credentials';
import {inspectCorpusMilvusSealIdentity,inspectCorpusElasticsearchSealIdentity} from './corpus-provider-schema';
import {parseCorpusQueryResourceBinding,type CorpusQueryResourceProof,type CorpusQueryResourceProofs} from './corpus-query-resources';
import {CorpusQueryError,CORPUS_QUERY_LIMITS,isIssuedCorpusQueryError,type CorpusRecallPort,type CorpusQueryHit} from './corpus-query-protocol';
import type {RagTrustLevel} from '../security/retrieval-scope';
import type {CorpusProviderBinding} from './corpus-provider-dispatch';
import type {CorpusCandidateCompiledMetadataFilter} from './corpus-candidate-filter-protocol';

const FIELDS=['tenant_id','corpus_id','shard_id','physical_generation','document_id','document_generation','chunk_index','id','row_digest','content_version','trust_level'];
const SHA=/^sha256:[a-f0-9]{64}$/,LOGICAL=/^pub:[a-f0-9]{64}$/;
const unavailable=()=>new CorpusQueryError('CORPUS_QUERY_UNAVAILABLE');
const invalid=()=>new CorpusQueryError('CORPUS_QUERY_PROTOCOL_INVALID');
function object(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v)||types.isProxy(v))throw invalid();return v as Record<string,unknown>;}
function same(a:readonly string[],b:readonly string[]){return a.length===b.length&&new Set(a).size===a.length&&a.every(n=>b.includes(n));}
function integer(value:unknown,min:number,max:number){const n=typeof value==='string'&&/^(0|[1-9][0-9]*)$/.test(value)?Number(value):value;if(typeof n!=='number'||!Number.isSafeInteger(n)||n<min||n>max)throw invalid();return n;}
function success(v:unknown){const r=object(v),s=object(r.status??r);if(s.error_code!=='Success'||s.code!==undefined&&Number(s.code)!==0)throw unavailable();}
function resourceKey(p:CorpusQueryResourceProof){return[p.provider,p.shardId,p.physicalGeneration,p.resourceReferenceId,p.resourceEpoch,p.sealDigest,p.schemaDigest,p.bindingJson,p.projectionDigest].join('\u0000');}
function trustedSecret(ref:string,env:NodeJS.ProcessEnv):string {
 if(types.isProxy(env))throw unavailable();const d=Object.getOwnPropertyDescriptor(env,ref.slice(4));if(!d||!('value'in d)||typeof d.value!=='string'||!d.value||d.value.length>64*1024)throw unavailable();return d.value;
}
function allowedTrust(filter:CorpusCandidateCompiledMetadataFilter):string[]{
 if(filter.provider==='milvus'){const t=filter.milvus?.parameters.trustLevels;if(!Array.isArray(t)||!t.length||t.some(t=>typeof t!=='string'))throw invalid();return t as string[];}
 const found:string[][]=[];let nodes=0;
 function visit(value:unknown,depth:number){if(++nodes>2000||depth>12)throw invalid();if(Array.isArray(value)){for(const v of value)visit(v,depth+1);return;}if(value&&typeof value==='object'){const r=object(value);if(r.terms&&typeof r.terms==='object'){const t=object(r.terms).trust_level;if(t!==undefined){if(!Array.isArray(t)||!t.length||t.some(x=>typeof x!=='string'))throw invalid();found.push(t as string[]);}}for(const [k,v]of Object.entries(r))if(k!=='terms')visit(v,depth+1);}}
 visit(filter.elasticsearch?.query,0);if(found.length!==1)throw invalid();return found[0];
}
function rawHit(raw:unknown,b:CorpusProviderBinding,filter:CorpusCandidateCompiledMetadataFilter,score:unknown):CorpusQueryHit {
 const r=object(raw);if(r.tenant_id!==b.tenantId||r.corpus_id!==b.corpusId||integer(r.shard_id,0,7)!==b.shardId||r.physical_generation!==b.physicalGeneration||typeof r.content_version!=='string'||!SHA.test(r.content_version)||typeof r.trust_level!=='string'||!['trusted','reviewed','external','quarantined'].includes(r.trust_level)||!allowedTrust(filter).includes(r.trust_level))throw invalid();
 if(typeof r.document_id!=='string'||!r.document_id||Buffer.byteLength(r.document_id,'utf8')>1024||/[\u0000-\u001f\u007f]/.test(r.document_id)||typeof r.document_generation!=='string'||!/^[1-9][0-9]{0,18}$/.test(r.document_generation)||BigInt(r.document_generation)>BigInt('9223372036854775807')||typeof r.id!=='string'||!LOGICAL.test(r.id)||typeof r.row_digest!=='string'||!SHA.test(r.row_digest)||typeof score!=='number'||!Number.isFinite(score))throw invalid();
 return{candidate:{provider:b.provider,shardId:b.shardId,physicalGeneration:b.physicalGeneration,documentId:r.document_id,documentGeneration:r.document_generation,chunkIndex:integer(r.chunk_index,0,999),logicalChunkId:r.id,rowDigest:r.row_digest},score,header:{contentVersion:r.content_version,trustLevel:r.trust_level as RagTrustLevel}};
}
interface Route {proof:CorpusQueryResourceProof;binding:CorpusProviderBinding;profile:CorpusQueryCredentialProfile;reader:CorpusQueryExpectedReader;milvus?:MilvusClient;elasticsearch?:ElasticsearchClient}
interface Options {manifest:CorpusQueryCredentialManifest;env?:NodeJS.ProcessEnv;timeoutMs?:number}

/** Constructs only independent read-only SDK clients from trusted secret refs.
 * There is intentionally no client, callback, token or administrator override. */
export function createCorpusQueryRecallPort(options:Options):CorpusRecallPort {
 if(!options||typeof options!=='object'||types.isProxy(options)||Object.getPrototypeOf(options)!==Object.prototype&&Object.getPrototypeOf(options)!==null||Object.getOwnPropertySymbols(options).length||!Object.hasOwn(options,'manifest')||Object.keys(options).some(k=>!['manifest','env','timeoutMs'].includes(k))||Object.values(Object.getOwnPropertyDescriptors(options)).some(d=>!('value'in d)||!d.enumerable))throw unavailable();
 const manifest=parseCorpusQueryCredentialManifest(options.manifest),env=options.env??process.env,timeoutMs=options.timeoutMs??30_000;
 if(!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>CORPUS_QUERY_LIMITS.deadlineMs)throw unavailable();
 const readers=corpusQueryExpectedReaders(manifest),routes=new Map<string,Route>(),milvus=new Map<CorpusQueryCredentialProfile,MilvusClient>(),es=new Map<CorpusQueryCredentialProfile,ElasticsearchClient>();
 let state:'new'|'opening'|'open'|'failed'|'closing'|'closed'='new',deadline=0,responseBytes=0,closeFailed=false;const pending=new Set<Promise<unknown>>();
 let activeWire=0;const waitingWire:(()=>void)[]=[];
 function acquireWire():Promise<void>{if(activeWire<CORPUS_QUERY_LIMITS.concurrency){activeWire++;return Promise.resolve();}return new Promise(resolve=>waitingWire.push(resolve));}
 function releaseWire(){const next=waitingWire.shift();if(next)next();else activeWire--;}
 function check(signal?:AbortSignal,opening=false){if(signal?.aborted||state!=='open'&&!(opening&&state==='opening')||Date.now()>=deadline)throw unavailable();}
 function timeout(){const left=deadline-Date.now();if(left<1)throw unavailable();return Math.min(timeoutMs,left);}
 async function wire<T>(work:()=>Promise<T>,signal:AbortSignal):Promise<T>{
  check(signal,true);
  // Count/search and identity inspectors have nested fan-out. Apply the shared
  // budget at the SDK boundary so four branches cannot start eight requests.
  const task=(async()=>{await acquireWire();try{check(signal,true);const out=await work();
   const bytes=Buffer.byteLength(JSON.stringify(out),'utf8');responseBytes+=bytes;
   if(bytes>CORPUS_QUERY_LIMITS.responseBytes||responseBytes>CORPUS_QUERY_LIMITS.responseTotalBytes)throw new CorpusQueryError('CORPUS_QUERY_BUDGET_EXCEEDED');
   check(signal,true);return out;
  }catch(error){state='failed';throw error;}finally{releaseWire();}})();
  pending.add(task);try{return await task;}finally{pending.delete(task);}
 }
 async function settle<T>(work:readonly (()=>Promise<T>)[],concurrency=4):Promise<T[]>{let next=0;const values:T[]=[],errors:unknown[]=[];await Promise.allSettled(Array.from({length:Math.min(concurrency,work.length)},async()=>{for(;;){const at=next++;if(at>=work.length)return;try{values[at]=await work[at]();}catch(e){errors.push(e);}}}));if(errors.length)throw errors.find(isIssuedCorpusQueryError)??unavailable();return values;}
 function route(proof:CorpusQueryResourceProof,filter:CorpusCandidateCompiledMetadataFilter,signal:AbortSignal):Route {
  check(signal);const r=routes.get(resourceKey(proof));if(!r||filter.skip||filter.provider!==r.binding.provider||filter.shardId!==r.binding.shardId||filter.physicalGeneration!==r.binding.physicalGeneration||filter.backendId!==r.binding.backendId||filter.resourceReferenceId!==r.proof.resourceReferenceId||filter.resourceId!==r.binding.resourceId||filter.resourceName!==r.binding.reservedName||Buffer.byteLength(JSON.stringify(filter),'utf8')>256*1024)throw invalid();allowedTrust(filter);return r;
 }
 async function privileges(profile:CorpusQueryCredentialProfile,signal:AbortSignal){const reader=readers.find(r=>r.provider===profile.provider&&r.backendId===profile.backendId&&r.username===profile.username)!;
  if(profile.provider==='milvus'){const client=milvus.get(profile)!;const results=await settle([()=>wire(()=>client.describeUser({username:profile.username,includeRoleInfo:true,timeout:timeout()}),signal),()=>wire(()=>client.listGrants({roleName:profile.role,db_name:'*',timeout:timeout()}),signal),()=>wire(()=>client.listGrants({roleName:'public',db_name:'*',timeout:timeout()}),signal)] as (()=>Promise<unknown>)[]);assertCorpusMilvusQueryReaderPrivileges(reader,results[0],{[profile.role]:results[1],public:results[2]});}
  else{const client=es.get(profile)!;const [identity,privileges]=await settle([()=>wire(()=>client.security.authenticate({}, {signal,maxRetries:0,requestTimeout:timeout()}),signal),()=>wire(()=>client.security.getUserPrivileges({}, {signal,maxRetries:0,requestTimeout:timeout()}),signal)] as (()=>Promise<unknown>)[]);assertCorpusElasticsearchQueryReaderPrivileges(reader,identity,privileges);}
 }
 async function identity(r:Route,signal:AbortSignal){const b=r.binding;let result:{resourceId:string;schemaDigest:string};
  if(r.milvus){const client=r.milvus;result=await inspectCorpusMilvusSealIdentity({hasCollection:args=>wire(()=>client.hasCollection({...args,timeout:timeout()}),signal),describeCollection:args=>wire(()=>client.describeCollection({...args,timeout:timeout()}),signal),listAliases:args=>wire(()=>client.listAliases({...args,timeout:timeout()}),signal),describeIndex:args=>wire(()=>client.describeIndex({...args,timeout:timeout()}),signal)},b);
   const loaded=await wire(()=>client.getLoadState({collection_name:b.reservedName,timeout:timeout()}),signal);success(loaded);if(loaded.state!==LoadState.LoadStateLoaded)throw unavailable();
  }else{const client=r.elasticsearch!;result=await inspectCorpusElasticsearchSealIdentity({transport:client.transport,info:(...args:Parameters<ElasticsearchClient['info']>)=>wire(()=>client.info(...args),signal),indices:{get:(...args:Parameters<ElasticsearchClient['indices']['get']>)=>wire(()=>client.indices.get(...args),signal)} as ElasticsearchClient['indices']} as unknown as Parameters<typeof inspectCorpusElasticsearchSealIdentity>[0],b,signal);}
  if(result.resourceId!==b.resourceId||result.schemaDigest!==r.proof.schemaDigest)throw invalid();
 }
 async function safe<T>(work:()=>Promise<T>):Promise<T>{try{return await work();}catch(error){state='failed';throw isIssuedCorpusQueryError(error)?error:unavailable();}}
 const port:CorpusRecallPort={
  async open(proofs:CorpusQueryResourceProofs,signal:AbortSignal){return safe(async()=>{
   if(state!=='new'||signal.aborted||proofs.profile!=='corpus-query-resources/v1'||proofs.onlineActivationAllowed!==false||proofs.physicalDeletionAuthorized!==false||!Array.isArray(proofs.resources)||!proofs.resources.length||proofs.resources.length>16)throw invalid();state='opening';deadline=Date.now()+timeoutMs;
   const parsed=proofs.resources.map(proof=>({proof,binding:parseCorpusQueryResourceBinding(proof)})),groups=new Map<string,typeof parsed>();for(const r of parsed){const key=[r.binding.provider,r.binding.backendId,r.binding.backendIdentity].join(':');const group=groups.get(key)??[];group.push(r);groups.set(key,group);}
   const used:CorpusQueryCredentialProfile[]=[];for(const group of groups.values()){const b=group[0].binding,names=group.map(r=>r.binding.reservedName);const matches=manifest.profiles.filter(p=>p.provider===b.provider&&p.backendId===b.backendId&&p.backendIdentity===b.backendIdentity&&same(p.resources,names));if(matches.length!==1)throw unavailable();const profile=matches[0];used.push(profile);
    const password=trustedSecret(profile.passwordRef,env);if(password.length<8||/[\u0000\r\n]/.test(password))throw unavailable();const reader=readers.find(r=>r.provider===profile.provider&&r.backendId===profile.backendId&&r.username===profile.username)!;
    if(profile.provider==='milvus'){const ca=profile.endpoint.caRef?trustedSecret(profile.endpoint.caRef,env):undefined;const client=new MilvusClient({address:profile.endpoint.address,username:profile.username,password,ssl:profile.endpoint.tls,...(ca?{tls:{rootCert:Buffer.from(ca,'utf8')}}:{}),database:'default',logLevel:'error',trace:false,timeout:timeoutMs,maxRetries:0,isGlobal:false,__SKIP_CONNECT__:true,channelOptions:{'grpc.enable_retries':0,'grpc.max_receive_message_length':CORPUS_QUERY_LIMITS.responseBytes}});milvus.set(profile,client);
     for(const entry of group){const key=resourceKey(entry.proof);if(routes.has(key))throw invalid();routes.set(key,{...entry,profile,reader,milvus:client});}
    }else{const ca=trustedSecret(profile.endpoint.caRef,env);const client=new ElasticsearchClient({node:profile.endpoint.node,auth:{username:profile.username,password},tls:{ca},maxRetries:0,requestTimeout:timeoutMs,maxResponseSize:CORPUS_QUERY_LIMITS.responseBytes});es.set(profile,client);for(const entry of group){const key=resourceKey(entry.proof);if(routes.has(key))throw invalid();routes.set(key,{...entry,profile,reader,elasticsearch:client});}}
   }
   await settle(used.map(p=>()=>privileges(p,signal)));await settle([...routes.values()].map(r=>()=>identity(r,signal)));check(signal,true);state='open';
  });},
  async assertResources(signal){return safe(async()=>{check(signal);await settle([...milvus.keys(),...es.keys()].map(p=>()=>privileges(p,signal)));await settle([...routes.values()].map(r=>()=>identity(r,signal)));});},
  async dense(input){return safe(async()=>{const {resource,filter,vector,signal}=input,r=route(resource,filter,signal),limit=integer(input.limit,1,64);if(!r.milvus||!filter.milvus||!Array.isArray(vector)||vector.length!==768||vector.some(v=>typeof v!=='number'||!Number.isFinite(v)))throw invalid();const client=r.milvus,m=filter.milvus;
   const [count,found]=await settle([()=>wire(()=>client.query({collection_name:r.binding.reservedName,filter:m.expression,exprValues:m.parameters,consistency_level:ConsistencyLevelEnum.Strong,output_fields:['count(*)'],timeout:timeout()}),signal),()=>wire(()=>client.search({collection_name:r.binding.reservedName,vector,filter:m.expression,exprValues:m.parameters,consistency_level:ConsistencyLevelEnum.Strong,anns_field:'embedding',metric_type:'COSINE',params:{ef:Math.max(64,limit)},output_fields:FIELDS,limit,round_decimal:-1,timeout:timeout()}),signal)] as (()=>Promise<unknown>)[]);
   success(count);success(found);const data=object(count).data;if(!Array.isArray(data)||data.length!==1)throw invalid();const total=integer(object(data[0])['count(*)'],0,13_500),rows=object(found).results;if(!Array.isArray(rows)||rows.length>limit)throw invalid();const hits=rows.map(row=>rawHit(row,r.binding,filter,object(row).score));if(hits.length!==Math.min(total,limit)||new Set(hits.map(h=>h.candidate.logicalChunkId)).size!==hits.length)throw invalid();return{hits,total,exhausted:total<=limit};
  });},
  async lexical(input){return safe(async()=>{check(input.signal);const limit=integer(input.limit,1,64);if(!Array.isArray(input.resources)||!input.resources.length||input.resources.length>8||input.filters.length!==input.resources.length||typeof input.query!=='string'||!input.query.trim()||Buffer.byteLength(input.query,'utf8')>8000)throw invalid();const selected=input.resources.map((p,i)=>route(p,input.filters[i],input.signal));if(selected.some(r=>!r.elasticsearch)||new Set(selected.map(r=>r.binding.reservedName)).size!==selected.length||new Set(selected.map(r=>r.elasticsearch)).size!==1)throw invalid();const client=selected[0].elasticsearch!;
   const raw=await wire(()=>client.search({index:selected.map(r=>r.binding.reservedName),search_type:'dfs_query_then_fetch',size:limit,track_total_hits:true,_source:FIELDS,allow_partial_search_results:false,allow_no_indices:false,ignore_unavailable:false,expand_wildcards:'none',timeout:timeout()+'ms',sort:['_score',{id:'asc'}],query:{bool:{must:[{match:{content:{query:input.query,analyzer:'cjk'}}}],filter:[{bool:{minimum_should_match:1,should:selected.map((r,i)=>({bool:{filter:[{term:{_index:r.binding.reservedName}},input.filters[i].elasticsearch!.query as estypes.QueryDslQueryContainer]}}))}}]}}},{signal:input.signal,maxRetries:0,requestTimeout:timeout()}),input.signal);
   const response=object(raw),shards=object(response._shards);if(response.timed_out!==false||integer(shards.failed,0,100)!==0)throw unavailable();const hitsData=object(response.hits),totalData=object(hitsData.total);if(totalData.relation!=='eq')throw invalid();const total=integer(totalData.value,0,100_000),rows=hitsData.hits;if(!Array.isArray(rows)||rows.length!==Math.min(limit,total))throw invalid();const hits=rows.map(value=>{const hit=object(value),r=selected.find(r=>r.binding.reservedName===hit._index);if(!r||hit._id!==object(hit._source).id)throw invalid();return rawHit(hit._source,r.binding,input.filters[selected.indexOf(r)],hit._score);});if(new Set(hits.map(h=>h.candidate.logicalChunkId)).size!==hits.length)throw invalid();return{hits,total,exhausted:total<=limit};
  });},
  async point(input){return safe(async()=>{const {filter,logicalChunkId,signal}=input,r=route(input.resource,filter,signal);if(!LOGICAL.test(logicalChunkId))throw invalid();
   if(r.milvus){const m=filter.milvus;if(!m)throw invalid();const result=await wire(()=>r.milvus!.query({collection_name:r.binding.reservedName,filter:`(${m.expression}) && id == {queryLogicalId}`,exprValues:{...m.parameters,queryLogicalId:logicalChunkId},consistency_level:ConsistencyLevelEnum.Strong,output_fields:FIELDS,limit:2,timeout:timeout()}),signal);success(result);const rows=result.data;if(!Array.isArray(rows)||rows.length>1)throw invalid();if(!rows.length)return;const hit=rawHit(rows[0],r.binding,filter,1);if(hit.candidate.logicalChunkId!==logicalChunkId)throw invalid();return hit;}
   const result=await wire(()=>r.elasticsearch!.search({index:r.binding.reservedName,size:2,track_total_hits:true,_source:FIELDS,allow_partial_search_results:false,allow_no_indices:false,ignore_unavailable:false,expand_wildcards:'none',query:{bool:{filter:[filter.elasticsearch!.query as estypes.QueryDslQueryContainer,{term:{id:logicalChunkId}}]}}},{signal,maxRetries:0,requestTimeout:timeout()}),signal);if(result.timed_out||result._shards.failed!==0)throw unavailable();const total=result.hits.total;if(!total||typeof total==='number'||total.relation!=='eq'||total.value>1||result.hits.hits.length!==total.value)throw invalid();if(!total.value)return;const raw=result.hits.hits[0];if(raw._index!==r.binding.reservedName||raw._id!==logicalChunkId)throw invalid();const hit=rawHit(raw._source,r.binding,filter,1);if(hit.candidate.logicalChunkId!==logicalChunkId)throw invalid();return hit;
  });},
  async close(){if(state==='closed'){if(closeFailed)throw unavailable();return;}state='closing';while(pending.size)await Promise.allSettled([...pending]);const result=await Promise.allSettled([...[...milvus.values()].map(c=>Promise.resolve().then(()=>c.closeConnection())),...[...es.values()].map(c=>Promise.resolve().then(()=>c.close()))]);state='closed';closeFailed=result.some(r=>r.status==='rejected');if(closeFailed)throw unavailable();},
 };
 return Object.freeze(port);
}
