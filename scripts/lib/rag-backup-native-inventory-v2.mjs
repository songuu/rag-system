import {copyBackupPlanData,stableBackupJson,backupSha,freezeBackupData,compareBackupStrings} from './rag-backup-document-resources.mjs';
import {types} from 'node:util';
const PROFILE='rag-backup-native-inventory/v1',MAX_RESOURCES=4608,MAX_NATIVE=8192;
const ENGINE_STREAMS=Object.freeze(['.logs-elasticsearch.deprecation-default','ilm-history-7']);
export class BackupNativeInventoryError extends Error {
 constructor(){super('RAG v2 native backend inventory could not be verified.');this.name='BackupNativeInventoryError';Object.freeze(this);}
}
const fail=()=>{throw new BackupNativeInventoryError();};
const text=(value,max)=>typeof value==='string'&&value.length>0&&value===value.trim()&&Buffer.byteLength(value)<=max&&!/[\x00-\x20\x7f]/.test(value);
const key=group=>stableBackupJson([group.provider,group.backendId,group.backendIdentity]);
const sortRows=rows=>rows.sort((a,b)=>compareBackupStrings(a.name,b.name)||compareBackupStrings(a.id,b.id));
function milvusCatalogIdentity(value){
 if(!value||typeof value!=='object'||types.isProxy(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.getOwnPropertySymbols(value).length)fail();
 const fields=Object.getOwnPropertyDescriptors(value);if(Object.values(fields).some(d=>!('value'in d)||!d.enumerable))fail();
 // SDK showCollections() appends a derived data[] view whose loadedPercentage
 // is undefined for unloaded collections. Admission must use the complete raw
 // names/IDs arrays, not that loaded-only presentation of the native response.
 const keys=['status','collection_names','collection_ids'];if(keys.some(k=>!fields[k]))fail();
 return copyBackupPlanData(Object.fromEntries(keys.map(k=>[k,fields[k].value])),32*1024*1024);
}
function nativeId(value,provider){
 if(provider==='milvus'){
  if(typeof value==='number'){if(!Number.isSafeInteger(value))fail();value=String(value);}
  if(typeof value!=='string'||!/^[1-9][0-9]{0,18}$/.test(value))fail();
 }else if(typeof value!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value))fail();return value;
}
function rowsOf(rows,provider){
 if(!Array.isArray(rows)||rows.length>MAX_NATIVE)fail();const names=new Set(),ids=new Set();
 for(const row of rows){row.id=nativeId(row.id,provider);if(!text(row.name,255)||names.has(row.name)||ids.has(row.id))fail();names.add(row.name);ids.add(row.id);}
 return sortRows(rows);
}
export function buildNativeInventoryGroups(input){
 try{
  const resources=copyBackupPlanData(input),groups=new Map();if(!Array.isArray(resources)||resources.length>MAX_RESOURCES)fail();
  for(const resource of resources){
   if(!['milvus','elasticsearch'].includes(resource.provider)||!text(resource.backendId,128)||!text(resource.backendIdentity,256)||!text(resource.resourceName,255))fail();
   const binding={provider:resource.provider,backendId:resource.backendId,backendIdentity:resource.backendIdentity},id=key(binding);
   if(!groups.has(id))groups.set(id,{...binding,namespace:resource.provider==='milvus'?'default':'indices',resources:[]});
   groups.get(id).resources.push({name:resource.resourceName,id:nativeId(resource.resourceId,resource.provider)});
  }
  if(groups.size>32)fail();const result=[...groups.values()].sort((a,b)=>compareBackupStrings(key(a),key(b)));
  for(const group of result)rowsOf(group.resources,group.provider);return freezeBackupData(result);
 }catch{fail();}
}
function receipt(group){
 const {resources,...binding}=group;
 return {...binding,resourceCount:resources.length,inventoryDigest:backupSha(stableBackupJson([PROFILE,binding,resources]))};
}
export function createNativeInventoryReceipt(resources){return freezeBackupData({profile:PROFILE,engineDataStreams:[...ENGINE_STREAMS],backends:buildNativeInventoryGroups(resources).map(receipt)});}
export function assertNativeInventoryReceipt(input,resources){
 try{const actual=copyBackupPlanData(input,65536),expected=createNativeInventoryReceipt(resources);if(stableBackupJson(actual)!==stableBackupJson(expected))fail();return expected;}catch{fail();}
}
function engineMembers(metadata,indices){
 const streams=metadata.data_stream?.data_stream,members=new Map();
 if(streams===undefined)return members;if(!streams||typeof streams!=='object'||Array.isArray(streams)||Object.keys(streams).length>MAX_NATIVE)fail();
 for(const name of ENGINE_STREAMS){
  const stream=streams[name];if(stream===undefined)continue;
  if(!stream||stream.name!==undefined&&stream.name!==name||stream.hidden!==true||stream.system!==false||stream.timestamp_field?.name!=='@timestamp'||!Array.isArray(stream.indices)||!stream.indices.length||stream.indices.length>MAX_NATIVE)fail();
  const prefix='.ds-'+name+'-';
  for(const member of stream.indices){
   const nativeName=member?.index_name,id=nativeId(member?.index_uuid,'elasticsearch');
   if(typeof nativeName!=='string'||!nativeName.startsWith(prefix)||!/^\d{4}\.(?:0[1-9]|1[0-2])\.(?:0[1-9]|[12][0-9]|3[01])-\d{6}$/.test(nativeName.slice(prefix.length))||members.has(nativeName))fail();
   const index=indices[nativeName],settings=index?.settings?.index;
   if(index?.system!==false||settings?.uuid!==id||![true,'true'].includes(settings.hidden)||settings.provided_name!==nativeName)fail();members.set(nativeName,id);
  }
 }
 return members;
}
/** Success is insufficient: the caller first proves the dedicated native
 * principal's complete metadata authority, then compares the actual namespace.
 * In particular, Milvus can return a successful permission-filtered list. */
export async function verifyNativeBackendInventory({group:input,client,wire}){
 try{
  const group=copyBackupPlanData(input),expected=rowsOf(group.resources,group.provider);let actual;
  if(group.provider==='milvus'){
   const raw=await wire.rpc(async()=>milvusCatalogIdentity(await client.showCollections({type:0,db_name:'default',timeout:wire.remaining()}))),status=raw.status??raw;
   if(status.error_code!=='Success'||status.code!==undefined&&status.code!==0&&status.code!=='0'||!Array.isArray(raw.collection_names)||!Array.isArray(raw.collection_ids)||raw.collection_names.length!==raw.collection_ids.length)fail();
   actual=rowsOf(raw.collection_names.map((name,index)=>({name,id:raw.collection_ids[index]})),group.provider);
  }else if(group.provider==='elasticsearch'){
   const raw=copyBackupPlanData(await wire.rpc(()=>client.cluster.state({metric:'metadata',flat_settings:false,local:false,
    filter_path:['metadata.indices.*.settings.index.uuid','metadata.indices.*.settings.index.hidden','metadata.indices.*.settings.index.provided_name','metadata.indices.*.system','metadata.data_stream']},{signal:wire.signal,maxRetries:0,requestTimeout:wire.remaining()})),32*1024*1024);
   const value=raw.body??raw,indices=value.metadata?.indices;
   if(!indices||typeof indices!=='object'||Array.isArray(indices)||Object.keys(indices).length>MAX_NATIVE)fail();const rows=[];
   for(const [name,index] of Object.entries(indices)){
    if(!index||typeof index!=='object'||typeof index.system!=='boolean')fail();
    // Do not equate an arbitrary dot-prefixed user index with a system index.
    if(index.system)continue;rows.push({name,id:index.settings?.index?.uuid});
   }
   // These are explicit engine observability namespaces, not arbitrary dot
   // indices. Every excluded backing index must also be a UUID-bound member of
   // the same native cluster-state data-stream snapshot and remain hidden.
   const engine=engineMembers(value.metadata,indices);
   actual=rowsOf(rows,group.provider).filter(row=>engine.get(row.name)!==row.id);
  }else fail();
  if(stableBackupJson(actual)!==stableBackupJson(expected))fail();return freezeBackupData(receipt(group));
 }catch{fail();}
}
