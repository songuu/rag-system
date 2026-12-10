import {combineCorpusExpectedReaders,normalizeCorpusBackupExpectedReaders,buildCorpusElasticsearchBackupReaderRole,type CorpusBackupExpectedReader} from './corpus-backup-credentials';
import type {MilvusClient} from '@zilliz/milvus2-sdk-node';
import type {Client as EsClient} from '@elastic/elasticsearch';
import {buildCorpusElasticsearchWriterRole} from './corpus-provider-adapters';
import type {CorpusProviderBinding} from './corpus-provider-dispatch';
import {buildCorpusElasticsearchQueryReaderRole,CORPUS_MILVUS_QUERY_PRIVILEGES,type CorpusQueryExpectedReader} from './corpus-query-credentials';
import {CORPUS_READONLY_MILVUS_INVENTORY_GRANT} from './corpus-reader-privileges';
import type {CorpusTrustedProviderSeal} from './corpus-trusted-seals';

export const CORPUS_MILVUS_WRITER_GRANTS=Object.freeze(['CreateCollection','CollectionReadWrite'] as const);
const READ=['Query','Search','IndexDetail','GetFlushState','GetLoadState','GetLoadingProgress','HasPartition','ShowPartitions','DescribeCollection','DescribeAlias','GetStatistics','ListAliases'];
const WRITE=[...READ,'Load','Release','Insert','Delete','Upsert','Import','Flush','Compaction','LoadBalance','CreateIndex','DropIndex','CreatePartition','DropPartition'];
export function assertCorpusMilvusSuccess(value:unknown):void {
 const v=value as {status?:{error_code?:string;code?:number};error_code?:string;code?:number};const s=v?.status??v;
 if(!s||s.error_code!=='Success'||s.code!==undefined&&Number(s.code)!==0)throw failure();
}
export function corpusElasticsearchObserverRole(binding:CorpusProviderBinding){return {cluster:['monitor'],indices:[{names:[binding.reservedName],privileges:['read','view_index_metadata'],allow_restricted_indices:false}],applications:[],run_as:[],metadata:{profile:'corpus-trusted-observer/v1',operation_id:binding.operationId}};}
function equalSet(value:unknown,expected:readonly string[]):boolean{return Array.isArray(value)&&value.length===expected.length&&new Set(value).size===expected.length&&value.every(v=>typeof v==='string'&&expected.includes(v));}
function object(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw failure();return value as Record<string,unknown>;}
export type CorpusActorPhase='baseline'|'active'|'fenced'|'retired';

/** Exact inventory for a dedicated authenticated backend. Admin/OS are the
 * explicit trusted boundary; no role may silently grant a second data writer. */
export async function assertCorpusMilvusIsolation(admin:MilvusClient,actor:CorpusTrustedProviderSeal|undefined,phase:CorpusActorPhase,expectedReaders:readonly CorpusQueryExpectedReader[]=[],expectedBackupReaders:readonly CorpusBackupExpectedReader[]=[]):Promise<void>{
 const [db,groups,users,roles]=await Promise.all([admin.listDatabases(),admin.listPrivilegeGroups(),admin.listUsers(),admin.listRoles({includeUserInfo:true})]);
 for(const value of [db,groups,users,roles])assertCorpusMilvusSuccess(value);
 if(!equalSet(db.db_names,['default']))throw failure();
 for(const [name,privileges] of [['CollectionReadOnly',READ],['CollectionReadWrite',WRITE]] as const){const matches=groups.privilege_groups?.filter(g=>g.group_name===name);
  if(matches?.length!==1||!equalSet(matches[0].privileges?.map(p=>p.name),privileges))throw failure();}
 const backupReaders=normalizeCorpusBackupExpectedReaders(expectedBackupReaders),readers=combineCorpusExpectedReaders(expectedReaders,backupReaders);if(readers.some(r=>r.provider!=='milvus'||[actor?.writerUsername,actor?.observerUsername].includes(r.username)||[actor?.writerRole,actor?.observerRole].includes(r.role)))throw failure();
 const hasWriter=phase==='active',hasObserver=phase==='active'||phase==='fenced';
 const expectedUsers=['root',...readers.map(r=>r.username),...(actor&&hasWriter?[actor.writerUsername]:[]),...(actor&&hasObserver?[actor.observerUsername]:[])];
 if(!equalSet(users.usernames,expectedUsers))throw failure();
 const expectedRoles=new Map<string,string[]>([['admin',[]],['public',[]]]);
 if(actor&&hasWriter)expectedRoles.set(actor.writerRole,[actor.writerUsername]);if(actor&&hasObserver)expectedRoles.set(actor.observerRole,[actor.observerUsername]);
 for(const r of readers)expectedRoles.set(r.role,[r.username]);
 if(!Array.isArray(roles.results)||!equalSet(roles.results.map(item=>item.role?.name),[...expectedRoles.keys()]))throw failure();
 // A repeated role must not stand in for a missing role. Validate every user
 // relationship before beginning any of the dependent grant reads.
 const roleNames=roles.results.map(item=>{const name=item.role?.name;
  if(!name||!expectedRoles.has(name)||!Array.isArray(item.users)||!equalSet(item.users.map(u=>u.name),expectedRoles.get(name)!))throw failure();
  return name;
 });
 for(const name of roleNames){
  if(name==='admin')continue;const grants=await admin.listGrants({roleName:name,db_name:'*'});assertCorpusMilvusSuccess(grants);
  const actual=(grants.entities??[]).map(g=>`${g.object?.name}:${g.object_name}:${g.db_name}:${g.grantor?.privilege?.name}`);
  const reader=readers.find(r=>r.role===name);
  const permitted=reader?[...reader.resources.flatMap(n=>CORPUS_MILVUS_QUERY_PRIVILEGES.map(p=>`Collection:${n}:default:${p}`)),...(backupReaders.some(r=>r.role===name)?[CORPUS_READONLY_MILVUS_INVENTORY_GRANT]:[])]:name==='public'?['Collection:*:*:IndexDetail','Global:*:*:DescribeCollection','Global:*:*:ListAliases']:
   name===actor?.writerRole?[`Global:*:default:CreateCollection`,`Global:${actor.reservedName}:default:CollectionReadWrite`]:[`Global:${actor!.reservedName}:default:CollectionReadOnly`];
  if(!equalSet(actual,permitted))throw failure();
 }
}
export async function assertCorpusMilvusRejected(client:MilvusClient):Promise<void>{
 try{const result=await client.hasCollection({collection_name:'corpus_auth_probe'});const status=result.status;
  if(status?.code===7||status?.error_code==='PermissionDenied'||status?.error_code==='Unauthenticated')return;
 }catch(error){if(error&&typeof error==='object'&&'code'in error&&[7,16].includes(Number(error.code)))return;}
 throw failure();
}

/** Whole native-user and effective-privilege inventory, not just one successful
 * target request. File realms, anonymous actors, API keys and service tokens
 * would invalidate the claim that this service exclusively controls writers. */
export async function assertCorpusElasticsearchIsolation(admin:EsClient,binding:CorpusProviderBinding,actor:CorpusTrustedProviderSeal|undefined,phase:CorpusActorPhase,adminUsername:string,expectedReaders:readonly CorpusQueryExpectedReader[]=[],expectedBackupReaders:readonly CorpusBackupExpectedReader[]=[]):Promise<void>{
 const backupReaders=normalizeCorpusBackupExpectedReaders(expectedBackupReaders),readers=combineCorpusExpectedReaders(expectedReaders,backupReaders);if(readers.some(r=>r.provider!=='elasticsearch'||[adminUsername,actor?.writerUsername,actor?.observerUsername].includes(r.username)||[actor?.writerRole,actor?.observerRole].includes(r.role)))throw failure();
 const [nodes,users,mappings,keys,accounts,template,identity]=await Promise.all([
  admin.nodes.info({metric:'settings'}),admin.security.getUser(),admin.security.getRoleMapping(),admin.security.queryApiKeys({size:1}),
  admin.security.getServiceAccounts(),admin.indices.simulateIndexTemplate({name:binding.reservedName}),admin.security.authenticate()]);
 if(identity.username!==adminUsername||!equalSet(identity.roles,['superuser'])||!users[adminUsername]?.enabled||!equalSet(users[adminUsername].roles,['superuser']))throw failure();
 const ns=Object.values(nodes.nodes);if(ns.length!==1||nodes._nodes?.failed!==0)throw failure();
 const security=object(object(object(ns[0].settings).xpack).security),authc=object(security.authc),realms=object(authc.realms),file=object(realms.file);
 if(security.enabled!=='true'||object(object(security.http).ssl).enabled!=='true'||authc.anonymous!==undefined||!Object.keys(file).length||Object.values(file).some(v=>object(v).enabled!=='false')||Object.keys(realms).some(k=>!['file','native'].includes(k)))throw failure();
 if(Object.keys(mappings).length||keys.total!==0||Object.keys(template).length)throw failure();
 for(const key of Object.keys(accounts)){const [namespace,service,...rest]=key.split('/');if(!namespace||!service||rest.length)throw failure();const credentials=await admin.security.getServiceCredentials({namespace,service});
  if(credentials.count||Object.keys(credentials.tokens).length||credentials.nodes_credentials._nodes.failed||Object.keys(credentials.nodes_credentials.file_tokens).length)throw failure();}
 const hasWriter=phase==='active',hasObserver=phase==='active'||phase==='fenced';
 const expected=new Map<string,{role:string;spec:ReturnType<typeof buildCorpusElasticsearchWriterRole>|ReturnType<typeof corpusElasticsearchObserverRole>|ReturnType<typeof buildCorpusElasticsearchQueryReaderRole>}>();
 if(actor&&hasWriter)expected.set(actor.writerUsername,{role:actor.writerRole,spec:buildCorpusElasticsearchWriterRole(binding)});
 if(actor&&hasObserver)expected.set(actor.observerUsername,{role:actor.observerRole,spec:corpusElasticsearchObserverRole(binding)});
 for(const r of readers)expected.set(r.username,{role:r.role,spec:backupReaders.some(b=>b.role===r.role)?buildCorpusElasticsearchBackupReaderRole(r):buildCorpusElasticsearchQueryReaderRole(r)});
 const enabled=Object.entries(users).filter(([,u])=>u.enabled).map(([name])=>name);if(!equalSet(enabled,[adminUsername,...expected.keys()]))throw failure();
 for(const [name,{role,spec}] of expected){if(!equalSet(users[name]?.roles,[role]))throw failure();const got=object((await admin.security.getRole({name:role}))[role]);
  const known=['cluster','indices','applications','run_as','metadata','transient_metadata','description','global','remote_indices','remote_cluster'];if(Object.keys(got).some(k=>!known.includes(k))||['global','remote_indices','remote_cluster'].some(k=>got[k]!==undefined&&!equalSet(got[k],[])))throw failure();
  if(!equalSet(got.cluster,spec.cluster)||!equalSet(got.run_as,[])||!equalSet(got.applications,[])||!Array.isArray(got.indices)||got.indices.length!==1)throw failure();
  const grant=object(got.indices[0]);if(!equalSet(grant.names,spec.indices[0].names)||!equalSet(grant.privileges,spec.indices[0].privileges)||grant.allow_restricted_indices!==false||Object.keys(grant).some(k=>!['names','privileges','allow_restricted_indices'].includes(k)))throw failure();
 }
 const mutation=['write','manage','create_index','delete_index','create_doc','index','delete','all'],clusterMutation=['manage','manage_security','manage_api_key','manage_index_templates','all'];
 const resourceNames=[...new Set([binding.reservedName,...readers.flatMap(r=>r.resources)])];
 for(const name of enabled){const result=await admin.security.hasPrivileges({index:[{names:resourceNames,privileges:mutation}],cluster:clusterMutation},{headers:{'es-security-runas-user':name}});
  const targets=resourceNames.map(n=>result.index?.[n]);if(targets.some(target=>!target||mutation.some(p=>typeof target[p]!=='boolean')))throw failure();
  if(!result.cluster||clusterMutation.some(p=>typeof result.cluster[p]!=='boolean')||name!==adminUsername&&Object.values(result.cluster).some(Boolean))throw failure();
  if(name!==adminUsername&&targets.some((target,i)=>(name!==actor?.writerUsername||resourceNames[i]!==binding.reservedName)&&Object.values(target!).some(Boolean)))throw failure();
 }
}
export async function assertCorpusElasticsearchRejected(client:EsClient):Promise<void>{try{await client.security.authenticate();}catch(error){const v=error as {statusCode?:number;meta?:{statusCode?:number}};if(v.statusCode===401||v.meta?.statusCode===401)return;}throw failure();}
function failure(){return new Error('Corpus authenticated backend isolation could not be verified.');}
