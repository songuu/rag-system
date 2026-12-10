import {createHash} from 'node:crypto';
const protocol=await import('../corpus-build-protocol.ts'),backup=await import('../corpus-backup-protocol.ts');
const {corpusBuildFrameHash:frame}={...protocol.default,...protocol};
const {computeCorpusBackupInventoryDigest}={...backup.default,...backup};

export const corpusBackupFixtureId=n=>`00000000-0000-4000-8000-${n.toString(16).padStart(12,'0')}`;
export const corpusBackupFixtureHash=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const id=corpusBackupFixtureId,hash=corpusBackupFixtureHash;
const compare=(left,right)=>left<right?-1:left>right?1:0;
const order=(left,right)=>compare(left.provider,right.provider)||compare(left.backendId,right.backendId)||compare(left.resourceId,right.resourceId);

export function corpusBackupFixturePair(number,shardId,{tenantId='tenant',corpusId='corpus'}={}){
 const physicalGeneration=id(number*10+1),sealAttemptId=id(100000+number),manifestDigest=hash('manifest-'+number);
 return ['milvus','elasticsearch'].map((provider,index)=>{
  const binding={requestId:id(500),tenantId,corpusId,buildFence:'1',attemptId:id(1000+number),shardId,provider,
   operationId:id(10000+number*2+index),physicalGeneration,planDigest:hash('plan'),snapshotDigest:hash('snapshot'),indexFingerprint:hash('index'),
   reservedName:'rag_corpus_'+physicalGeneration.replaceAll('-',''),backendId:id(provider==='milvus'?9001:9002),
   backendIdentity:provider==='milvus'?'milvus-cluster:fixture':'elasticsearch-cluster:fixture',
   resourceId:provider==='milvus'?String(100000+number):'ES_'+String(number).padStart(5,'0')};
  binding.ownerMarker=frame(['corpus-provider-owner/v1',binding.tenantId,binding.corpusId,binding.requestId,binding.buildFence,binding.attemptId,
   binding.provider,binding.operationId,binding.physicalGeneration,binding.planDigest,binding.backendId,binding.backendIdentity]);
  return {provider,shardId,physicalGeneration,resourceReferenceId:id(20000+number*2+index),resourceEpoch:'3',sealAttemptId,
   operationId:binding.operationId,backendId:binding.backendId,backendIdentity:binding.backendIdentity,resourceId:binding.resourceId,
   resourceName:binding.reservedName,rowCount:10,manifestDigest,sealDigest:hash('seal-'+number+'-'+provider),schemaDigest:hash('schema-'+provider),bindingJson:JSON.stringify(binding)};
 });
}
function root(generation,pairs,state){return {rootId:id(30000+generation),generation:String(generation),state,
 rootDigest:hash('root-'+generation),resourceVectorDigest:hash('vector-'+generation),resourceReferenceIds:pairs.flat().map(resource=>resource.resourceReferenceId)};}

/** Plain mutable receipts for protocol/store tests; no database or provider calls. */
export function createCorpusBackupReceipt({pinId=id(60000),tenantId='tenant',corpusId='corpus',state='active',layout='single'}={}){
 const scope={tenantId,corpusId},pair=(number,shard)=>corpusBackupFixturePair(number,shard,scope);
 let resources,roots;
 if(layout==='maximum'){
  const groups=Array.from({length:32},(_,r)=>Array.from({length:8},(_,shard)=>pair(r*8+shard+1,shard)));
  roots=groups.map((pairs,index)=>root(index+1,pairs,index===31?'active':'retained'));resources=groups.flat(2);
 }else if(layout==='nine-pairs'){
  const first=Array.from({length:8},(_,shard)=>pair(shard+1,shard)),changed=pair(9,0);
  roots=[root(1,first,'retained'),root(2,[changed,...first.slice(1)],'active')];resources=[...first.flat(),...changed];
 }else if(layout==='single'){
  const only=pair(1,0);roots=[root(1,[only],'active')];resources=only;
 }else throw new Error('Unknown corpus backup test layout.');
 const receipt={profile:'corpus-backup-pin/v1',pinId,...scope,state,inventoryDigest:'',roots,resources:resources.sort(order),
  archiveComplete:false,onlineActivationAllowed:false,physicalDeletionAuthorized:false};
 receipt.inventoryDigest=computeCorpusBackupInventoryDigest(receipt);return receipt;
}
