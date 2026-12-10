import * as build from './corpus-build-client-fixture.mjs';
import {summarizeCorpusBuildMembers,computeCorpusBuildDigests} from '../corpus-build-protocol.ts';
import {computeCorpusShardInputDigests,computeCorpusShardIntentPlanDigest} from '../corpus-shard-intents.ts';

export {scope,requestId,token,sha,knowledge,members} from './corpus-build-client-fixture.mjs';
export const id=number=>`00000000-0000-4000-8000-${number.toString(16).padStart(12,'0')}`;
export function plan(extra={},members=build.members()){
  const receipt={...build.receipt(),...summarizeCorpusBuildMembers(members)};
  Object.assign(receipt,computeCorpusBuildDigests(receipt));
  const digests=computeCorpusShardInputDigests(build.scope,receipt.indexFingerprint,members);
  const shards=receipt.shards.map(shard=>{
    if(!shard.documentCount)return {...shard,inputDigest:digests[shard.shardId],physicalGeneration:null,milvus:null,elasticsearch:null};
    const physicalGeneration=id(10+shard.shardId),reservedName='rag_corpus_'+physicalGeneration.replaceAll('-','');
    return {...shard,inputDigest:digests[shard.shardId],physicalGeneration,
      milvus:{operationId:id(30+shard.shardId),reservedName,backendId:null,resourceId:null},
      elasticsearch:{operationId:id(50+shard.shardId),reservedName,backendId:null,resourceId:null}};
  });
  const value={profile:'corpus-shard-intents/v1',requestId:receipt.requestId,tenantId:receipt.tenantId,corpusId:receipt.corpusId,
    buildFence:'1',attemptId:id(1),state:'not_dispatched',layoutMode:'document',activeRootId:null,
    providerDispatchAllowed:false,physicalDeletionAuthorized:false,configHeadVersion:receipt.configHeadVersion,
    configRevision:receipt.configRevision,configDigest:receipt.configDigest,indexFingerprint:receipt.indexFingerprint,
    memberDigest:receipt.memberDigest,sourceFingerprint:receipt.sourceFingerprint,layoutDigest:receipt.layoutDigest,snapshotDigest:receipt.snapshotDigest,
    hashProfile:'sha256-docid/v1',shardCount:8,documentCount:receipt.documentCount,chunkCount:receipt.chunkCount,shards};
  return rehash({...value,...extra});
}
export function rehash(value){return {...value,planDigest:computeCorpusShardIntentPlanDigest(value)};}
