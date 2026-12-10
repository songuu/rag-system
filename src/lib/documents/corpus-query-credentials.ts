import {assertCorpusMilvusReadOnlyPrincipal,assertCorpusElasticsearchReadOnlyPrincipal,CORPUS_READONLY_MILVUS_PRIVILEGES,CORPUS_READONLY_MILVUS_PUBLIC_GRANTS} from './corpus-reader-privileges';
import {types} from 'node:util';
import {corpusBuildFrameHash} from './corpus-build-protocol';

export type CorpusQueryProvider='milvus'|'elasticsearch';
export interface CorpusQueryExpectedReader {
 provider:CorpusQueryProvider;backendId:string;backendIdentity:string;username:string;role:string;resources:string[];
}
export interface CorpusMilvusQueryProfile extends CorpusQueryExpectedReader {
 provider:'milvus';passwordRef:string;endpoint:{address:string;tls:boolean;caRef:string|null};
}
export interface CorpusElasticsearchQueryProfile extends CorpusQueryExpectedReader {
 provider:'elasticsearch';passwordRef:string;endpoint:{node:string;caRef:string};
}
export type CorpusQueryCredentialProfile=CorpusMilvusQueryProfile|CorpusElasticsearchQueryProfile;
export interface CorpusQueryCredentialManifest {profile:'corpus-query-credentials/v1';profiles:CorpusQueryCredentialProfile[]}
export class CorpusQueryCredentialError extends Error {
 readonly code='CORPUS_QUERY_CREDENTIALS_UNAVAILABLE';
 constructor(){super('Corpus read-only credential configuration or effective permissions could not be verified.');this.name='CorpusQueryCredentialError';}
}
export const CORPUS_QUERY_CREDENTIAL_LIMITS=Object.freeze({manifestBytes:128*1024,profiles:32,resources:16});
export const CORPUS_MILVUS_QUERY_PRIVILEGES=CORPUS_READONLY_MILVUS_PRIVILEGES;
export const CORPUS_MILVUS_QUERY_PUBLIC_GRANTS=CORPUS_READONLY_MILVUS_PUBLIC_GRANTS;
const fields=['provider','backendId','backendIdentity','username','role','resources'];
const secretRef=/^env:RAG_CORPUS_QUERY_[A-Z0-9_]{1,96}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const resourcePattern=/^rag_corpus_[a-f0-9]{32}$/;
const failure=()=>new CorpusQueryCredentialError();
function closed(v:unknown,keys:readonly string[]):Record<string,unknown>{const r=object(v);if(Object.keys(r).sort().join(',')!==[...keys].sort().join(','))throw failure();return r;}
function object(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))throw failure();return v as Record<string,unknown>;}
function freeze<T>(value:T):T{if(value&&typeof value==='object'){for(const v of Object.values(value))freeze(v);Object.freeze(value);}return value;}
/** The manifest is data, not a callback or a serializer. Never evaluate getters. */
function copy<T>(value:T,maxBytes=CORPUS_QUERY_CREDENTIAL_LIMITS.manifestBytes):T {
 const seen=new Set<object>();let nodes=0;
 function visit(v:unknown,depth:number):unknown{
  if(++nodes>10000||depth>16)throw failure();
  if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
  if(typeof v==='string'){if(Buffer.byteLength(v,'utf8')>maxBytes||Buffer.from(v,'utf8').toString('utf8')!==v)throw failure();return v;}
  if(!v||typeof v!=='object'||types.isProxy(v)||seen.has(v)||Object.getOwnPropertySymbols(v).length)throw failure();
  const array=Array.isArray(v),proto=Object.getPrototypeOf(v);if(array?proto!==Array.prototype:proto!==Object.prototype&&proto!==null)throw failure();
  seen.add(v);const ds=Object.getOwnPropertyDescriptors(v);let out:unknown;
  if(array){if(v.length>512||Object.keys(ds).length!==v.length+1)throw failure();out=Array.from({length:v.length},(_,i)=>{const d=ds[String(i)];if(!d||!('value'in d)||!d.enumerable)throw failure();return visit(d.value,depth+1);});}
  else out=Object.fromEntries(Object.entries(ds).map(([k,d])=>{if(!('value'in d)||!d.enumerable)throw failure();return[k,visit(d.value,depth+1)];}));
  seen.delete(v);return out;
 }
 const out=visit(value,0);if(Buffer.byteLength(JSON.stringify(out),'utf8')>maxBytes)throw failure();return out as T;
}
function name(value:unknown):string {if(typeof value!=='string'||!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)||['root','admin','public','elastic','superuser','kibana_system','logstash_system','beats_system','apm_system','remote_monitoring_user'].includes(value.toLowerCase()))throw failure();return value;}
function reader(value:unknown):CorpusQueryExpectedReader {
 const r=closed(value,fields);if(!['milvus','elasticsearch'].includes(String(r.provider))||typeof r.backendId!=='string'||!uuid.test(r.backendId)||typeof r.backendIdentity!=='string'||r.backendIdentity.length<1||r.backendIdentity.length>256||/[\u0000-\u0020\u007f]/.test(r.backendIdentity))throw failure();
 if(r.provider==='elasticsearch'&&!/^elasticsearch-cluster:[A-Za-z0-9_-]{1,128}$/.test(r.backendIdentity))throw failure();
 if(!Array.isArray(r.resources)||!r.resources.length||r.resources.length>CORPUS_QUERY_CREDENTIAL_LIMITS.resources||r.resources.some(x=>typeof x!=='string'||!resourcePattern.test(x))||new Set(r.resources).size!==r.resources.length)throw failure();
 const username=name(r.username);if(r.provider==='milvus'&&!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(username))throw failure();
 return{provider:r.provider as CorpusQueryProvider,backendId:r.backendId,backendIdentity:r.backendIdentity,username,role:name(r.role),resources:[...r.resources].sort() as string[]};
}
export function normalizeCorpusQueryExpectedReaders(value:unknown):CorpusQueryExpectedReader[]{
 const v=copy(value);if(!Array.isArray(v)||v.length>CORPUS_QUERY_CREDENTIAL_LIMITS.profiles)throw failure();const out=v.map(reader).sort((a,b)=>{const x=[a.provider,a.backendId,a.username].join(':'),y=[b.provider,b.backendId,b.username].join(':');return x<y?-1:x>y?1:0;});
 const users=new Set<string>(),roles=new Set<string>();for(const r of out){const prefix=r.provider+':'+r.backendId+':';if(users.has(prefix+r.username)||roles.has(prefix+r.role))throw failure();users.add(prefix+r.username);roles.add(prefix+r.role);}
 return freeze(out);
}
export function parseCorpusQueryCredentialManifest(value:unknown):CorpusQueryCredentialManifest{
 const r=closed(copy(value),['profile','profiles']);if(r.profile!=='corpus-query-credentials/v1'||!Array.isArray(r.profiles)||!r.profiles.length||r.profiles.length>CORPUS_QUERY_CREDENTIAL_LIMITS.profiles)throw failure();
 const profiles=r.profiles.map(value=>{const p=closed(value,[...fields,'passwordRef','endpoint']),base=reader(Object.fromEntries(fields.map(k=>[k,p[k]])));
  if(typeof p.passwordRef!=='string'||!secretRef.test(p.passwordRef))throw failure();
  if(base.provider==='milvus'){
   const e=closed(p.endpoint,['address','tls','caRef']);if(typeof e.address!=='string'||typeof e.tls!=='boolean'||e.caRef!==null&&(typeof e.caRef!=='string'||!secretRef.test(e.caRef)))throw failure();
   const match=/^(localhost|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[a-fA-F0-9:]+\]):([1-9][0-9]{0,4})$/.exec(e.address);if(!match||Number(match[2])>65535||!e.tls&&!['127.0.0.1','localhost','[::1]'].includes(match[1])||!e.tls&&e.caRef!==null)throw failure();
   return{...base,provider:'milvus' as const,passwordRef:p.passwordRef,endpoint:{address:e.address,tls:e.tls,caRef:e.caRef as string|null}};
  }
  const e=closed(p.endpoint,['node','caRef']);if(typeof e.node!=='string'||typeof e.caRef!=='string'||!secretRef.test(e.caRef))throw failure();
  let u:URL;try{u=new URL(e.node);}catch{throw failure();}if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw failure();
  return{...base,provider:'elasticsearch' as const,passwordRef:p.passwordRef,endpoint:{node:u.toString(),caRef:e.caRef}};
 });
 normalizeCorpusQueryExpectedReaders(profiles.map(p=>Object.fromEntries(fields.map(k=>[k,p[k as keyof typeof p]]))));
 // Current and retained roots may share physical resources. Only an identical
 // complete grant set would make credential selection ambiguous.
 const sets=new Set<string>();for(const p of profiles){const key=[p.provider,p.backendId,p.backendIdentity,...p.resources].join(':');if(sets.has(key))throw failure();sets.add(key);}
 return freeze({profile:'corpus-query-credentials/v1',profiles});
}
export function corpusQueryExpectedReaders(manifest:CorpusQueryCredentialManifest):CorpusQueryExpectedReader[]{return normalizeCorpusQueryExpectedReaders(parseCorpusQueryCredentialManifest(manifest).profiles.map(p=>Object.fromEntries(fields.map(k=>[k,p[k as keyof typeof p]]))));}
export function corpusQueryExpectedReadersDigest(value:unknown):string|null{
 const v=normalizeCorpusQueryExpectedReaders(value);return v.length?corpusBuildFrameHash(['corpus-query/readers/v1',String(v.length),...v.flatMap(r=>[r.provider,r.backendId,r.backendIdentity,r.username,r.role,String(r.resources.length),...r.resources])]):null;
}
/** Deployment/IaC can apply these explicit grants; the query factory never does. */
export function buildCorpusMilvusQueryReaderGrants(value:CorpusQueryExpectedReader){const r=reader(copy(value));if(r.provider!=='milvus')throw failure();return freeze(r.resources.flatMap(collection_name=>CORPUS_MILVUS_QUERY_PRIVILEGES.map(privilege=>({role:r.role,privilege,db_name:'default',collection_name}))));}
export function buildCorpusElasticsearchQueryReaderRole(value:CorpusQueryExpectedReader){const r=reader(copy(value));if(r.provider!=='elasticsearch')throw failure();return freeze({cluster:['monitor'],indices:[{names:r.resources,privileges:['read','view_index_metadata'],allow_restricted_indices:false}],applications:[],run_as:[],metadata:{profile:'corpus-query-reader/v1'}});}
export function assertCorpusMilvusQueryReaderPrivileges(value:CorpusQueryExpectedReader,description:unknown,grants:unknown):void{
 try{const r=reader(copy(value));if(r.provider!=='milvus')throw failure();assertCorpusMilvusReadOnlyPrincipal(r,copy(description),copy(grants));}catch{throw failure();}
}
/** Keep the existing query-purpose response budget and 16-entry closed profile. */
export function assertCorpusElasticsearchQueryReaderPrivileges(value:CorpusQueryExpectedReader,identity:unknown,privileges:unknown):void{
 try{const r=reader(copy(value)),p=copy(privileges);if(r.provider!=='elasticsearch'||!Array.isArray(object(p).indices)||(object(p).indices as unknown[]).length>16)throw failure();assertCorpusElasticsearchReadOnlyPrincipal(r,copy(identity),p);}catch{throw failure();}
}
