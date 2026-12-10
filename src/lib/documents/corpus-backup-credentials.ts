import {assertCorpusMilvusInventoryReadOnlyPrincipal,assertCorpusElasticsearchReadOnlyPrincipal,CORPUS_READONLY_MILVUS_PRIVILEGES,CORPUS_READONLY_MILVUS_PUBLIC_GRANTS} from './corpus-reader-privileges';
import {types} from 'node:util';
import {corpusBuildFrameHash} from './corpus-build-protocol';
import {normalizeCorpusQueryExpectedReaders} from './corpus-query-credentials';

export type CorpusBackupProvider='milvus'|'elasticsearch';
export interface CorpusBackupExpectedReader {
 provider:CorpusBackupProvider;backendId:string;backendIdentity:string;username:string;role:string;resources:string[];
}
export interface CorpusMilvusQueryProfile extends CorpusBackupExpectedReader {
 provider:'milvus';passwordRef:string;endpoint:{address:string;tls:boolean;caRef:string|null};
}
export interface CorpusElasticsearchQueryProfile extends CorpusBackupExpectedReader {
 provider:'elasticsearch';passwordRef:string;endpoint:{node:string;caRef:string};
}
export type CorpusBackupCredentialProfile=CorpusMilvusQueryProfile|CorpusElasticsearchQueryProfile;
export interface CorpusBackupCredentialManifest {profile:'corpus-backup-credentials/v1';profiles:CorpusBackupCredentialProfile[]}
export class CorpusBackupCredentialError extends Error {
 readonly code='CORPUS_BACKUP_CREDENTIALS_UNAVAILABLE';
 constructor(){super('Corpus backup read-only credential configuration or effective permissions could not be verified.');this.name='CorpusBackupCredentialError';}
}
export const CORPUS_BACKUP_CREDENTIAL_LIMITS=Object.freeze({manifestBytes:2*1024*1024,profiles:32,resources:4096,totalResources:8192});
export const CORPUS_MILVUS_BACKUP_PRIVILEGES=CORPUS_READONLY_MILVUS_PRIVILEGES;
export const CORPUS_MILVUS_BACKUP_PUBLIC_GRANTS=CORPUS_READONLY_MILVUS_PUBLIC_GRANTS;
const fields=['provider','backendId','backendIdentity','username','role','resources'];
const secretRef=/^env:RAG_CORPUS_BACKUP_[A-Z0-9_]{1,96}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const resourcePattern=/^[A-Za-z_][A-Za-z0-9_-]{0,254}$/;
const failure=()=>new CorpusBackupCredentialError();
function closed(v:unknown,keys:readonly string[]):Record<string,unknown>{const r=object(v);if(Object.keys(r).sort().join(',')!==[...keys].sort().join(','))throw failure();return r;}
function object(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))throw failure();return v as Record<string,unknown>;}
function freeze<T>(value:T):T{if(value&&typeof value==='object'){for(const v of Object.values(value))freeze(v);Object.freeze(value);}return value;}
/** The manifest is data, not a callback or a serializer. Never evaluate getters. */
function copy<T>(value:T,maxBytes=CORPUS_BACKUP_CREDENTIAL_LIMITS.manifestBytes):T {
 const seen=new Set<object>();let nodes=0;
 function visit(v:unknown,depth:number):unknown{
  if(++nodes>50000||depth>16)throw failure();
  if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
  if(typeof v==='string'){if(Buffer.byteLength(v,'utf8')>maxBytes||Buffer.from(v,'utf8').toString('utf8')!==v)throw failure();return v;}
  if(!v||typeof v!=='object'||types.isProxy(v)||seen.has(v)||Object.getOwnPropertySymbols(v).length)throw failure();
  const array=Array.isArray(v),proto=Object.getPrototypeOf(v);if(array?proto!==Array.prototype:proto!==Object.prototype&&proto!==null)throw failure();
  seen.add(v);const ds=Object.getOwnPropertyDescriptors(v);let out:unknown;
  if(array){if(v.length>8192||Object.keys(ds).length!==v.length+1)throw failure();out=Array.from({length:v.length},(_,i)=>{const d=ds[String(i)];if(!d||!('value'in d)||!d.enumerable)throw failure();return visit(d.value,depth+1);});}
  else out=Object.fromEntries(Object.entries(ds).map(([k,d])=>{if(!('value'in d)||!d.enumerable)throw failure();return[k,visit(d.value,depth+1)];}));
  seen.delete(v);return out;
 }
 const out=visit(value,0);if(Buffer.byteLength(JSON.stringify(out),'utf8')>maxBytes)throw failure();return out as T;
}
function name(value:unknown):string {if(typeof value!=='string'||!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)||['root','admin','public','elastic','superuser','kibana_system','logstash_system','beats_system','apm_system','remote_monitoring_user'].includes(value.toLowerCase()))throw failure();return value;}
function reader(value:unknown):CorpusBackupExpectedReader {
 const r=closed(value,fields);if(!['milvus','elasticsearch'].includes(String(r.provider))||typeof r.backendId!=='string'||!uuid.test(r.backendId)||typeof r.backendIdentity!=='string'||r.backendIdentity.length<1||r.backendIdentity.length>256||/[\u0000-\u0020\u007f]/.test(r.backendIdentity))throw failure();
 if(r.provider==='elasticsearch'&&!/^elasticsearch-cluster:[A-Za-z0-9_-]{1,128}$/.test(r.backendIdentity))throw failure();
 if(!Array.isArray(r.resources)||!r.resources.length||r.resources.length>CORPUS_BACKUP_CREDENTIAL_LIMITS.resources||r.resources.some(x=>typeof x!=='string'||!resourcePattern.test(x))||new Set(r.resources).size!==r.resources.length)throw failure();
 if(r.provider==='elasticsearch'&&r.resources.some(v=>typeof v!=='string'||!/^[a-z][a-z0-9_-]{0,254}$/.test(v)))throw failure();
 const username=name(r.username);if(r.provider==='milvus'&&!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(username))throw failure();
 return{provider:r.provider as CorpusBackupProvider,backendId:r.backendId,backendIdentity:r.backendIdentity,username,role:name(r.role),resources:[...r.resources].sort() as string[]};
}
export function normalizeCorpusBackupExpectedReaders(value:unknown):CorpusBackupExpectedReader[]{
 const v=copy(value);if(!Array.isArray(v)||v.length>CORPUS_BACKUP_CREDENTIAL_LIMITS.profiles)throw failure();const out=v.map(reader).sort((a,b)=>{const x=[a.provider,a.backendId,a.username].join(':'),y=[b.provider,b.backendId,b.username].join(':');return x<y?-1:x>y?1:0;});
 const users=new Set<string>(),roles=new Set<string>();for(const r of out){const prefix=r.provider+':'+r.backendId+':';if(users.has(prefix+r.username)||roles.has(prefix+r.role))throw failure();users.add(prefix+r.username);roles.add(prefix+r.role);}
 if(out.reduce((sum,r)=>sum+r.resources.length,0)>CORPUS_BACKUP_CREDENTIAL_LIMITS.totalResources)throw failure();return freeze(out);
}
export function parseCorpusBackupCredentialManifest(value:unknown):CorpusBackupCredentialManifest{
 const r=closed(copy(value),['profile','profiles']);if(r.profile!=='corpus-backup-credentials/v1'||!Array.isArray(r.profiles)||!r.profiles.length||r.profiles.length>CORPUS_BACKUP_CREDENTIAL_LIMITS.profiles)throw failure();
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
 normalizeCorpusBackupExpectedReaders(profiles.map(p=>Object.fromEntries(fields.map(k=>[k,p[k as keyof typeof p]]))));
 // Current and retained roots may share physical resources. Only an identical
 // complete grant set would make credential selection ambiguous.
 const sets=new Set<string>();for(const p of profiles){const key=[p.provider,p.backendId,p.backendIdentity,...p.resources].join(':');if(sets.has(key))throw failure();sets.add(key);}
 return freeze({profile:'corpus-backup-credentials/v1',profiles});
}
export function corpusBackupExpectedReaders(manifest:CorpusBackupCredentialManifest):CorpusBackupExpectedReader[]{return normalizeCorpusBackupExpectedReaders(parseCorpusBackupCredentialManifest(manifest).profiles.map(p=>Object.fromEntries(fields.map(k=>[k,p[k as keyof typeof p]]))));}
export function corpusBackupExpectedReadersDigest(value:unknown):string|null{
 // Native inventory is additional metadata authority, so nonempty attestations
 // must not reuse the old data-only purpose digest. Empty C42 hashes stay intact.
 const v=normalizeCorpusBackupExpectedReaders(value);return v.length?corpusBuildFrameHash(['corpus-backup/readers/v2',String(v.length),...v.flatMap(r=>[r.provider,r.backendId,r.backendIdentity,r.username,r.role,String(r.resources.length),...r.resources])]):null;
}
/** A principal cannot be authorized twice through different purpose lists. */
export function combineCorpusExpectedReaders(query:unknown,backup:unknown):CorpusBackupExpectedReader[]{
 const all=[...normalizeCorpusQueryExpectedReaders(query),...normalizeCorpusBackupExpectedReaders(backup)];
 const users=new Set<string>(),roles=new Set<string>();for(const r of all){const key=r.provider+':'+r.backendId+':';if(users.has(key+r.username)||roles.has(key+r.role))throw failure();users.add(key+r.username);roles.add(key+r.role);}
 return freeze(all);
}
/** Deployment/IaC can apply these explicit grants; the query factory never does. */
export function buildCorpusMilvusBackupReaderGrants(value:CorpusBackupExpectedReader){const r=reader(copy(value));if(r.provider!=='milvus')throw failure();return freeze([
 ...r.resources.flatMap(collection_name=>CORPUS_MILVUS_BACKUP_PRIVILEGES.map(privilege=>({role:r.role,privilege,db_name:'default',collection_name}))),
 {role:r.role,privilege:'IndexDetail' as const,db_name:'default',collection_name:'*'},
]);}
export function buildCorpusElasticsearchBackupReaderRole(value:CorpusBackupExpectedReader){const r=reader(copy(value));if(r.provider!=='elasticsearch')throw failure();return freeze({cluster:['monitor'],indices:[{names:r.resources,privileges:['read','view_index_metadata'],allow_restricted_indices:false}],applications:[],run_as:[],metadata:{profile:'corpus-backup-reader/v1'}});}
export function assertCorpusMilvusBackupReaderPrivileges(value:CorpusBackupExpectedReader,description:unknown,grants:unknown):void{
 try{const r=reader(copy(value));if(r.provider!=='milvus')throw failure();assertCorpusMilvusInventoryReadOnlyPrincipal(r,description,grants);}catch{throw failure();}
}
/** Backup responses have an independent bounded privilege comparator; query limits remain unchanged. */
export function assertCorpusElasticsearchBackupReaderPrivileges(value:CorpusBackupExpectedReader,identity:unknown,privileges:unknown):void{
 try{const r=reader(copy(value));if(r.provider!=='elasticsearch')throw failure();assertCorpusElasticsearchReadOnlyPrincipal(r,identity,privileges);}catch{throw failure();}
}
