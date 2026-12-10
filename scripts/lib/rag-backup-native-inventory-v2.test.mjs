import test from 'node:test';
import assert from 'node:assert/strict';
import {buildNativeInventoryGroups,createNativeInventoryReceipt,assertNativeInventoryReceipt,verifyNativeBackendInventory} from './rag-backup-native-inventory-v2.mjs';
const backendId='11111111-1111-4111-8111-111111111111';
const resource=provider=>({provider,backendId,backendIdentity:provider==='milvus'?'milvus-fixture':'elasticsearch-cluster:fixture',resourceName:provider==='milvus'?'rag_publication_known':'rag-publication-known',resourceId:provider==='milvus'?'123':'known-uuid'});
const wire={signal:new AbortController().signal,remaining:()=>30000,rpc:async task=>task()};
test('native metadata must contain every expected identity and no unregistered physical resource',async()=>{
 for(const provider of ['milvus','elasticsearch']){
  const r=resource(provider),[group]=buildNativeInventoryGroups([r]);let orphan=false,different=false;
  const client=provider==='milvus'?{async showCollections(args){assert.equal(args.type,0);assert.equal(args.db_name,'default');return {status:{error_code:'Success'},collection_names:[r.resourceName,...(orphan?['unregistered']:[])],collection_ids:[different?'999':r.resourceId,...(orphan?['456']:[])]};}}:
   {cluster:{async state(args){assert.equal(args.local,false);return {metadata:{indices:{[r.resourceName]:{system:false,settings:{index:{uuid:different?'other':r.resourceId}}},'.security-7':{system:true,settings:{index:{uuid:'security-uuid'}}},...(orphan?{'.hidden-orphan':{system:false,settings:{index:{uuid:'orphan-uuid'}}}}:{})}}};}}};
  await verifyNativeBackendInventory({group,client,wire});orphan=true;await assert.rejects(verifyNativeBackendInventory({group,client,wire}));orphan=false;different=true;await assert.rejects(verifyNativeBackendInventory({group,client,wire}));
 }
});
test('partial, duplicate and malformed native metadata cannot attest whole-backend coverage',async()=>{
 const [group]=buildNativeInventoryGroups([resource('elasticsearch')]);
 for(const metadata of [{},{indices:{}},{indices:{known:{settings:{index:{uuid:'id'}}}}},{indices:{known:{system:'false',settings:{index:{uuid:'id'}}}}}]){
  await assert.rejects(verifyNativeBackendInventory({group,wire,client:{cluster:{state:async()=>({metadata})}}}));
 }
 const [m]=buildNativeInventoryGroups([resource('milvus')]);
 for(const response of [{status:{error_code:'Success'},collection_names:['a'],collection_ids:[]},{status:{error_code:'Success'},collection_names:['a','a'],collection_ids:['123','456']},{status:{error_code:'Success'},collection_names:['a'],collection_ids:[9007199254740992]}]){
  await assert.rejects(verifyNativeBackendInventory({group:m,wire,client:{showCollections:async()=>response}}));
 }
 let getter=false;const object={};Object.defineProperty(object,'metadata',{enumerable:true,get(){getter=true;throw new Error('PRIVATE_METADATA');}});
 await assert.rejects(verifyNativeBackendInventory({group,wire,client:{cluster:{state:async()=>object}}}));assert.equal(getter,false);
});
test('Milvus catalog uses native identity arrays and ignores the SDK-derived loaded-only view',async()=>{
 const r=resource('milvus'),[group]=buildNativeInventoryGroups([r]);
 const response={status:{error_code:'Success'},collection_names:[r.resourceName],collection_ids:[r.resourceId],inMemory_percentages:[],data:[{name:r.resourceName,id:r.resourceId,loadedPercentage:undefined}]};
 await verifyNativeBackendInventory({group,wire,client:{showCollections:async()=>response}});
});
test('archive inventory receipts bind provider, backend, native names and IDs without carrying rows or secrets',()=>{
 const resources=[resource('milvus'),resource('elasticsearch')],receipt=createNativeInventoryReceipt(resources);
 assert.equal(receipt.backends.length,2);assert.equal(receipt.backends.every(b=>b.resourceCount===1),true);assert.equal(Object.isFrozen(receipt),true);
 assert.deepEqual(assertNativeInventoryReceipt(receipt,resources),receipt);assert.throws(()=>assertNativeInventoryReceipt(receipt,[{...resources[0],resourceId:'999'},resources[1]]));
 assert.equal(JSON.stringify(receipt).includes('password'),false);assert.deepEqual(createNativeInventoryReceipt([]).backends,[]);
});
test('only UUID-bound members of the two explicit hidden engine data streams are excluded',async()=>{
 const r=resource('elasticsearch'),[group]=buildNativeInventoryGroups([r]),name='.ds-ilm-history-7-2026.11.20-000001';
 const base={metadata:{indices:{[r.resourceName]:{system:false,settings:{index:{uuid:r.resourceId}}},[name]:{system:false,settings:{index:{uuid:'engine-id',hidden:'true',provided_name:name}}}},
  data_stream:{data_stream:{'ilm-history-7':{name:'ilm-history-7',hidden:true,system:false,timestamp_field:{name:'@timestamp'},indices:[{index_name:name,index_uuid:'engine-id'}]}}}}};
 const verify=value=>verifyNativeBackendInventory({group,wire,client:{cluster:{state:async()=>value}}});await verify(base);
 for(const mode of ['missing-membership','wrong-uuid','visible','different-stream','provided-name','timestamp']){
  const value=structuredClone(base),stream=value.metadata.data_stream.data_stream['ilm-history-7'];
  if(mode==='missing-membership')delete value.metadata.data_stream;
  if(mode==='wrong-uuid')stream.indices[0].index_uuid='other-id';
  if(mode==='visible')stream.hidden=false;
  if(mode==='different-stream'){value.metadata.data_stream.data_stream.custom=stream;delete value.metadata.data_stream.data_stream['ilm-history-7'];}
  if(mode==='provided-name')value.metadata.indices[name].settings.index.provided_name='other';
  if(mode==='timestamp')stream.timestamp_field.name='custom_timestamp';await assert.rejects(verify(value));
 }
});
