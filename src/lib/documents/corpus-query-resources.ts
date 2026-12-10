import {corpusBuildFrameHash} from './corpus-build-protocol';
import {copyCorpusRootData,corpusRootClosed,corpusRootDecimal,corpusRootHash,corpusRootInteger,corpusRootInvalid,corpusRootUuid,freezeCorpusRootData,parseCorpusRoot} from './corpus-root-protocol';
import {parseCorpusProviderSchemaBinding} from './corpus-provider-schema';
import type {CorpusCandidateViewData} from './corpus-candidate-read';
import type {CorpusProviderBinding} from './corpus-provider-dispatch';

export interface CorpusQueryResourceProof {
 provider:'milvus'|'elasticsearch';shardId:number;physicalGeneration:string;resourceReferenceId:string;
 resourceEpoch:string;sealDigest:string;schemaDigest:string;bindingJson:string;projectionDigest:string;
}
export interface CorpusQueryResourceProofs {
 profile:'corpus-query-resources/v1';pinId:string;rootId:string;viewDigest:string;resourceVectorDigest:string;
 resources:CorpusQueryResourceProof[];receiptDigest:string;onlineActivationAllowed:false;physicalDeletionAuthorized:false;
}
export const CORPUS_QUERY_RESOURCE_LIMITS=Object.freeze({resources:16,bindingBytes:8192,pageBytes:192*1024});
const fields=['provider','shardId','physicalGeneration','resourceReferenceId','resourceEpoch','sealDigest','schemaDigest','bindingJson','projectionDigest'];

export function computeCorpusQueryResourceProjectionDigest(viewDigest:string,pinId:string,value:Omit<CorpusQueryResourceProof,'projectionDigest'>):string {
 const r=copyCorpusRootData(value,CORPUS_QUERY_RESOURCE_LIMITS.bindingBytes+2048);
 return corpusBuildFrameHash(['corpus-query/resource/v1',corpusRootHash(viewDigest),corpusRootUuid(pinId),String(r.shardId),r.provider,r.physicalGeneration,r.resourceReferenceId,r.resourceEpoch,r.sealDigest,r.schemaDigest,r.bindingJson]);
}
export function computeCorpusQueryResourcesDigest(value:Omit<CorpusQueryResourceProofs,'receiptDigest'>):string {
 const r=copyCorpusRootData(value,CORPUS_QUERY_RESOURCE_LIMITS.pageBytes);
 return corpusBuildFrameHash(['corpus-query/resources/v1',r.pinId,r.rootId,r.viewDigest,r.resourceVectorDigest,String(r.resources.length),...r.resources.map(p=>p.projectionDigest)]);
}
/** Only original, sealed build facts belong here; no credential or mutable lease fields. */
export function parseCorpusQueryResourceBinding(proof:CorpusQueryResourceProof):CorpusProviderBinding {
 const r=copyCorpusRootData(proof,CORPUS_QUERY_RESOURCE_LIMITS.bindingBytes+2048);
 if(typeof r.bindingJson!=='string'||Buffer.byteLength(r.bindingJson,'utf8')>CORPUS_QUERY_RESOURCE_LIMITS.bindingBytes)throw corpusRootInvalid();
 let raw:unknown;try{raw=JSON.parse(r.bindingJson);}catch{throw corpusRootInvalid();}
 const binding=parseCorpusProviderSchemaBinding(raw as CorpusProviderBinding,r.provider);
 if(binding.resourceId===null||binding.shardId!==r.shardId||binding.physicalGeneration!==r.physicalGeneration)throw corpusRootInvalid();
 return binding;
}
export function parseCorpusQueryResourceProofs(value:unknown,view:CorpusCandidateViewData,pinId:string):CorpusQueryResourceProofs {
 const r=corpusRootClosed(copyCorpusRootData(value,CORPUS_QUERY_RESOURCE_LIMITS.pageBytes),['profile','pinId','rootId','viewDigest','resourceVectorDigest','resources','receiptDigest','onlineActivationAllowed','physicalDeletionAuthorized']);
 const v=copyCorpusRootData(view,384*1024),root=parseCorpusRoot(v.root);
 if(r.profile!=='corpus-query-resources/v1'||r.pinId!==corpusRootUuid(pinId)||r.rootId!==root.rootId||r.viewDigest!==corpusRootHash(v.viewDigest)||r.resourceVectorDigest!==root.resourceVectorDigest||r.onlineActivationAllowed!==false||r.physicalDeletionAuthorized!==false||!Array.isArray(r.resources)||r.resources.length!==root.shards.length*2||r.resources.length>CORPUS_QUERY_RESOURCE_LIMITS.resources)throw corpusRootInvalid();
 const expected=root.shards.flatMap(shard=>shard.providers.map(provider=>({shard,provider})));
 const resources=r.resources.map((raw,index)=>{
  const p=corpusRootClosed(raw,fields),{shard,provider}=expected[index];
  const proof:CorpusQueryResourceProof={provider:p.provider as CorpusQueryResourceProof['provider'],shardId:corpusRootInteger(p.shardId,0,7),physicalGeneration:corpusRootUuid(p.physicalGeneration),resourceReferenceId:corpusRootUuid(p.resourceReferenceId),resourceEpoch:corpusRootDecimal(p.resourceEpoch),sealDigest:corpusRootHash(p.sealDigest),schemaDigest:corpusRootHash(p.schemaDigest),bindingJson:p.bindingJson as string,projectionDigest:corpusRootHash(p.projectionDigest)};
  if(proof.provider!==provider.provider||proof.shardId!==shard.shardId||proof.physicalGeneration!==shard.physicalGeneration||proof.resourceReferenceId!==provider.resourceReferenceId||proof.resourceEpoch!==provider.resourceEpoch||proof.sealDigest!==provider.sealDigest)throw corpusRootInvalid();
  const binding=parseCorpusQueryResourceBinding(proof);
  if(binding.tenantId!==root.tenantId||binding.corpusId!==root.corpusId||binding.indexFingerprint!==root.indexFingerprint||binding.operationId!==provider.operationId||binding.backendId!==provider.backendId||binding.backendIdentity!==provider.backendIdentity||binding.resourceId!==provider.resourceId||binding.reservedName!==provider.resourceName||proof.projectionDigest!==computeCorpusQueryResourceProjectionDigest(v.viewDigest,pinId,proof))throw corpusRootInvalid();
  return proof;
 });
 const result:CorpusQueryResourceProofs={profile:'corpus-query-resources/v1',pinId,rootId:root.rootId,viewDigest:v.viewDigest,resourceVectorDigest:root.resourceVectorDigest,resources,receiptDigest:corpusRootHash(r.receiptDigest),onlineActivationAllowed:false,physicalDeletionAuthorized:false};
 if(result.receiptDigest!==computeCorpusQueryResourcesDigest(result))throw corpusRootInvalid();
 return freezeCorpusRootData(result);
}
