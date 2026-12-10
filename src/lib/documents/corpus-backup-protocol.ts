import {createHash} from 'node:crypto';
import {corpusBuildFrameHash} from './corpus-build-protocol';
import {copyCorpusRootData,corpusRootClosed,corpusRootDecimal,corpusRootHash,corpusRootInteger,corpusRootUuid,
  freezeCorpusRootData,parseCorpusRootScope} from './corpus-root-protocol';
import {parseCorpusProviderSchemaBinding} from './corpus-provider-schema';

export interface CorpusBackupRoot {
  rootId:string;generation:string;state:'active'|'retained';rootDigest:string;resourceVectorDigest:string;resourceReferenceIds:string[];
}
export interface CorpusBackupResource {
  provider:'milvus'|'elasticsearch';shardId:number;physicalGeneration:string;resourceReferenceId:string;resourceEpoch:string;
  sealAttemptId:string;operationId:string;backendId:string;backendIdentity:string;resourceId:string;resourceName:string;
  rowCount:number;manifestDigest:string;sealDigest:string;schemaDigest:string;bindingJson:string;
}
export interface CorpusBackupPinReceipt {
  profile:'corpus-backup-pin/v1';pinId:string;tenantId:string;corpusId:string;state:'active'|'released'|'unknown';
  inventoryDigest:string;roots:CorpusBackupRoot[];resources:CorpusBackupResource[];
  archiveComplete:false;onlineActivationAllowed:false;physicalDeletionAuthorized:false;
}
export const CORPUS_BACKUP_LIMITS=Object.freeze({roots:32,resources:512,inventoryBytes:2*1024*1024,bindingBytes:8192});
const ROOT_FIELDS=['rootId','generation','state','rootDigest','resourceVectorDigest','resourceReferenceIds'];
const RESOURCE_FIELDS=['provider','shardId','physicalGeneration','resourceReferenceId','resourceEpoch','sealAttemptId','operationId',
  'backendId','backendIdentity','resourceId','resourceName','rowCount','manifestDigest','sealDigest','schemaDigest','bindingJson'];
const RECEIPT_FIELDS=['profile','pinId','tenantId','corpusId','state','inventoryDigest','roots','resources',
  'archiveComplete','onlineActivationAllowed','physicalDeletionAuthorized'];
type Inventory=Pick<CorpusBackupPinReceipt,'pinId'|'tenantId'|'corpusId'|'roots'|'resources'>;
type SealedBinding=ReturnType<typeof parseCorpusProviderSchemaBinding>;
const compare=(left:string,right:string)=>left<right?-1:left>right?1:0;
const resourceOrder=(left:CorpusBackupResource,right:CorpusBackupResource)=>compare(left.provider,right.provider)
  ||compare(left.backendId,right.backendId)||compare(left.resourceId,right.resourceId);
const invalid=()=>new Error('The private corpus backup inventory could not be verified.');

function rootDigest(root:CorpusBackupRoot):string {
  return corpusBuildFrameHash(['corpus-backup/root/v1',root.rootId,root.generation,root.state,root.rootDigest,root.resourceVectorDigest,
    String(root.resourceReferenceIds.length),...root.resourceReferenceIds]);
}
function resourceDigest(resource:CorpusBackupResource):string {
  const fields=['corpus-backup/resource/v1',resource.provider,String(resource.shardId),resource.physicalGeneration,resource.resourceReferenceId,
    resource.resourceEpoch,resource.sealAttemptId,resource.operationId,resource.backendId,resource.backendIdentity,resource.resourceId,
    resource.resourceName,String(resource.rowCount),resource.manifestDigest,resource.sealDigest,resource.schemaDigest,resource.bindingJson];
  // The shared build helper caps each field at 4KiB; an original binding is
  // allowed 8KiB here. Preserve its exact bytes with the same length framing.
  const digest=createHash('sha256');
  for(const field of fields){
    if(typeof field!=='string')throw invalid();
    const bytes=Buffer.from(field,'utf8');if(bytes.length>CORPUS_BACKUP_LIMITS.bindingBytes||bytes.toString('utf8')!==field)throw invalid();
    const size=Buffer.allocUnsafe(4);size.writeUInt32BE(bytes.length);digest.update(size).update(bytes);
  }
  return 'sha256:'+digest.digest('hex');
}
export function computeCorpusBackupInventoryDigest(input:Inventory):string {
  try{
    const inventory=copyCorpusRootData(input,CORPUS_BACKUP_LIMITS.inventoryBytes);
    return corpusBuildFrameHash(['corpus-backup/inventory/v1',inventory.pinId,inventory.tenantId,inventory.corpusId,
      String(inventory.roots.length),String(inventory.resources.length),...inventory.roots.map(rootDigest),...inventory.resources.map(resourceDigest)]);
  }catch{throw invalid();}
}
function text(value:unknown,maxBytes:number):string {
  if(typeof value!=='string'||!value||value!==value.trim()||Buffer.byteLength(value,'utf8')>maxBytes||/[\u0000-\u001f\u007f]/.test(value))throw invalid();
  return value;
}
function parseRoot(value:unknown):CorpusBackupRoot {
  const root=corpusRootClosed(value,ROOT_FIELDS);
  if(root.state!=='active'&&root.state!=='retained'||!Array.isArray(root.resourceReferenceIds)
    ||root.resourceReferenceIds.length<2||root.resourceReferenceIds.length>16||root.resourceReferenceIds.length%2)throw invalid();
  const resourceReferenceIds=root.resourceReferenceIds.map(corpusRootUuid);
  if(new Set(resourceReferenceIds).size!==resourceReferenceIds.length)throw invalid();
  return {rootId:corpusRootUuid(root.rootId),generation:corpusRootDecimal(root.generation),state:root.state,
    rootDigest:corpusRootHash(root.rootDigest),resourceVectorDigest:corpusRootHash(root.resourceVectorDigest),resourceReferenceIds};
}
function parseResource(value:unknown,scope:{tenantId:string;corpusId:string}):{resource:CorpusBackupResource;binding:SealedBinding} {
  const row=corpusRootClosed(value,RESOURCE_FIELDS);
  if(row.provider!=='milvus'&&row.provider!=='elasticsearch'||typeof row.bindingJson!=='string'
    ||Buffer.byteLength(row.bindingJson,'utf8')>CORPUS_BACKUP_LIMITS.bindingBytes)throw invalid();
  const resource:CorpusBackupResource={provider:row.provider,shardId:corpusRootInteger(row.shardId,0,7),
    physicalGeneration:corpusRootUuid(row.physicalGeneration),resourceReferenceId:corpusRootUuid(row.resourceReferenceId),
    resourceEpoch:corpusRootDecimal(row.resourceEpoch),sealAttemptId:corpusRootUuid(row.sealAttemptId),operationId:corpusRootUuid(row.operationId),
    backendId:corpusRootUuid(row.backendId),backendIdentity:text(row.backendIdentity,256),resourceId:text(row.resourceId,128),
    resourceName:text(row.resourceName,255),rowCount:corpusRootInteger(row.rowCount,1,13500),manifestDigest:corpusRootHash(row.manifestDigest),
    sealDigest:corpusRootHash(row.sealDigest),schemaDigest:corpusRootHash(row.schemaDigest),bindingJson:row.bindingJson};
  const binding=parseCorpusProviderSchemaBinding(JSON.parse(resource.bindingJson) as SealedBinding,resource.provider);
  if(binding.tenantId!==scope.tenantId||binding.corpusId!==scope.corpusId||binding.shardId!==resource.shardId
    ||binding.physicalGeneration!==resource.physicalGeneration||binding.operationId!==resource.operationId||binding.backendId!==resource.backendId
    ||binding.backendIdentity!==resource.backendIdentity||binding.resourceId!==resource.resourceId||binding.reservedName!==resource.resourceName)throw invalid();
  return {resource,binding};
}

/** A frozen inventory covers retained physical rows as well as current rows;
 * it does not select current document heads or confer archive completion. */
export function parseCorpusBackupPinReceipt(value:unknown,binding:{pinId:string;tenantId:string;corpusId:string}):CorpusBackupPinReceipt {
  try{
    const expected=corpusRootClosed(copyCorpusRootData(binding),['pinId','tenantId','corpusId']);
    const scope=parseCorpusRootScope({tenantId:expected.tenantId,corpusId:expected.corpusId}),pinId=corpusRootUuid(expected.pinId);
    const receipt=corpusRootClosed(copyCorpusRootData(value,CORPUS_BACKUP_LIMITS.inventoryBytes),RECEIPT_FIELDS);
    if(receipt.profile!=='corpus-backup-pin/v1'||receipt.pinId!==pinId||receipt.tenantId!==scope.tenantId||receipt.corpusId!==scope.corpusId
      ||!['active','released','unknown'].includes(receipt.state as string)||receipt.archiveComplete!==false
      ||receipt.onlineActivationAllowed!==false||receipt.physicalDeletionAuthorized!==false
      ||!Array.isArray(receipt.roots)||receipt.roots.length<1||receipt.roots.length>CORPUS_BACKUP_LIMITS.roots
      ||!Array.isArray(receipt.resources)||receipt.resources.length<2||receipt.resources.length>CORPUS_BACKUP_LIMITS.resources)throw invalid();
    const roots=receipt.roots.map(parseRoot),parsed=receipt.resources.map(value=>parseResource(value,scope)),resources=parsed.map(value=>value.resource);
    const rootsSeen=new Set<string>(),resourcesById=new Map<string,typeof parsed[number]>(),physicalKeys=new Set<string>();
    for(let index=0;index<roots.length;index++){
      const root=roots[index],previous=roots[index-1];
      if(rootsSeen.has(root.rootId)||previous&&(BigInt(previous.generation)>BigInt(root.generation)
        ||previous.generation===root.generation&&compare(previous.rootId,root.rootId)>=0))throw invalid();
      rootsSeen.add(root.rootId);
    }
    for(let index=0;index<parsed.length;index++){
      const item=parsed[index],resource=item.resource,key=JSON.stringify([resource.provider,resource.backendId,resource.resourceId]);
      if(resourcesById.has(resource.resourceReferenceId)||physicalKeys.has(key)||index>0&&resourceOrder(resources[index-1],resource)>=0)throw invalid();
      resourcesById.set(resource.resourceReferenceId,item);physicalKeys.add(key);
    }
    const covered=new Set<string>();
    for(const root of roots){
      let previousShard=-1;
      for(let offset=0;offset<root.resourceReferenceIds.length;offset+=2){
        const dense=resourcesById.get(root.resourceReferenceIds[offset]),lexical=resourcesById.get(root.resourceReferenceIds[offset+1]);
        if(!dense||!lexical)throw invalid();
        const left=dense.resource,right=lexical.resource;
        if(left.provider!=='milvus'||right.provider!=='elasticsearch'||left.shardId<=previousShard||left.shardId!==right.shardId
          ||left.physicalGeneration!==right.physicalGeneration||left.rowCount!==right.rowCount||left.manifestDigest!==right.manifestDigest
          ||left.sealAttemptId!==right.sealAttemptId)throw invalid();
        for(const field of ['requestId','buildFence','attemptId','planDigest','snapshotDigest','indexFingerprint'] as const)
          if(dense.binding[field]!==lexical.binding[field])throw invalid();
        previousShard=left.shardId;covered.add(left.resourceReferenceId);covered.add(right.resourceReferenceId);
      }
    }
    if(covered.size!==resources.length)throw invalid();
    const inventory={pinId,...scope,roots,resources},inventoryDigest=corpusRootHash(receipt.inventoryDigest);
    if(inventoryDigest!==computeCorpusBackupInventoryDigest(inventory))throw invalid();
    return freezeCorpusRootData({profile:'corpus-backup-pin/v1',...inventory,state:receipt.state as CorpusBackupPinReceipt['state'],inventoryDigest,
      archiveComplete:false,onlineActivationAllowed:false,physicalDeletionAuthorized:false});
  }catch{throw invalid();}
}
