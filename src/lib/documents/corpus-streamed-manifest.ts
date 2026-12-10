import {createHash} from 'node:crypto';
import {canonicalJson} from '../rag/eval/canonical-json';
import type {MetadataField} from '../knowledge/config-schema';
import {compareCorpusBuildDocumentIds,computeCorpusBuildDigests,parseCorpusBuildMember,summarizeCorpusBuildMembers,
  type CorpusBuildEmbedding,type CorpusBuildMember} from './corpus-build-protocol';
import {parseCorpusShardIntentPlan,verifyCorpusShardIntentMembers,type CorpusShardIntentPlan} from './corpus-shard-intents';
import {parseCorpusPhysicalEmbedding,parseCorpusPhysicalRow,updateCorpusProtocolFrames,type CorpusPhysicalRow} from './corpus-physical-row';

export const CORPUS_STREAMED_MANIFEST_LIMITS=Object.freeze({rows:13500,descriptorBytes:16*1024*1024,encodedRowBytes:4*1024*1024*1024});
export interface CorpusStreamedManifestReceipt {
  profile:'corpus-streamed-manifest/v1';requestId:string;tenantId:string;corpusId:string;buildFence:string;attemptId:string;
  planDigest:string;snapshotDigest:string;indexFingerprint:string;shardId:number;physicalGeneration:string|null;
  embedding:CorpusBuildEmbedding;expectedRowCount:number;rowCount:number;documentCount:number;encodedRowBytes:string;descriptorBytes:string;manifestDigest:string;
  providerDispatchAllowed:false;physicalDeletionAuthorized:false;
}
export interface CorpusStreamedManifest {
  append(row:CorpusPhysicalRow):void;
  finish():CorpusStreamedManifestReceipt;
}

/** SHA256 over ordered four-byte-big-endian length-prefixed UTF8 fields.
 * Header: profile, request, tenant, corpus, fence, attempt, plan, snapshot, index,
 * shard, physical generation (empty for an empty shard), embedding provider/model/
 * revision/dimension/schema, expected rows, expected documents. Per-row descriptor:
 * document, document generation, chunk index, logical ID, source descriptor, row digest.
 * Only immutable member headers, counters and hash state survive each append;
 * this data-only receipt neither proves a provider write nor authorizes one. */
export function createCorpusStreamedManifest(input:{plan:CorpusShardIntentPlan;members:readonly CorpusBuildMember[];embedding:CorpusBuildEmbedding;shardId:number;metadataFields?:readonly MetadataField[]}):CorpusStreamedManifest {
  try {
    const plan=parseCorpusShardIntentPlan(JSON.parse(canonicalJson(input.plan)),{scope:input.plan,requestId:input.plan.requestId},input.plan.buildFence);
    const embedding=parseCorpusPhysicalEmbedding(input.embedding,plan);
    if(!Number.isSafeInteger(input.shardId)||input.shardId<0||input.shardId>7)throw invalid();
    const shardId=input.shardId,shard=plan.shards[shardId];
    if(!Array.isArray(input.members)||input.members.length<1||input.members.length>1000)throw invalid();
    const allMembers=input.members.map(member=>parseCorpusBuildMember(JSON.parse(canonicalJson(member))))
      .sort((left,right)=>compareCorpusBuildDocumentIds(left.documentId,right.documentId));
    verifyCorpusShardIntentMembers(plan,allMembers);
    const summary=summarizeCorpusBuildMembers(allMembers),digests=computeCorpusBuildDigests({...plan,...summary,embedding});
    if(digests.sourceFingerprint!==plan.sourceFingerprint||digests.layoutDigest!==plan.layoutDigest||digests.snapshotDigest!==plan.snapshotDigest)throw invalid();
    const members=allMembers.filter(member=>member.shardId===shardId);
    if(shard.chunkCount>CORPUS_STREAMED_MANIFEST_LIMITS.rows||members.length!==shard.documentCount)throw invalid();
    // Copy optional schema so caller mutation during a long stream cannot alter validation.
    const metadataFields=input.metadataFields===undefined?undefined:JSON.parse(canonicalJson(input.metadataFields)) as MetadataField[];
    const digest=createHash('sha256');
    let descriptorBytes=updateCorpusProtocolFrames(digest,['corpus-streamed-manifest/v1',plan.requestId,plan.tenantId,plan.corpusId,
      plan.buildFence,plan.attemptId,plan.planDigest,plan.snapshotDigest,plan.indexFingerprint,String(shardId),shard.physicalGeneration??'',
      embedding.provider,embedding.model,embedding.revision,String(embedding.dimension),embedding.indexSchema,String(shard.chunkCount),String(shard.documentCount)]);
    let state:'open'|'failed'|'finished'='open',rowCount=0,memberIndex=0,chunkIndex=0,encodedRowBytes=0,documentProjection:string|undefined;
    const assertOpen=()=>{if(state!=='open')throw invalid();};
    return Object.freeze({
      append(value:CorpusPhysicalRow):void {
        assertOpen();
        try {
          if(rowCount>=shard.chunkCount||rowCount>=CORPUS_STREAMED_MANIFEST_LIMITS.rows)throw invalid();
          const row=parseCorpusPhysicalRow(value,metadataFields),member=members[memberIndex];
          if(!member||row.tenantId!==plan.tenantId||row.corpusId!==plan.corpusId||row.shardId!==shardId||row.physicalGeneration!==shard.physicalGeneration
            ||row.indexFingerprint!==plan.indexFingerprint||row.embeddingRevision!==embedding.revision||row.embeddingDimension!==embedding.dimension
            ||row.documentId!==member.documentId||row.documentGeneration!==member.documentGeneration||row.contentVersion!==member.contentVersion
            ||row.sourceManifestDigest!==member.manifestDigest||row.canonicalMetadataDigest!==member.canonicalMetadataDigest||row.chunkIndex!==chunkIndex)throw invalid();
          const filter=row.filterMetadata,projection=canonicalJson([filter.filename,filter.file_type,filter.uploaded_at,filter.custom]);
          if(documentProjection!==undefined&&projection!==documentProjection)throw invalid();
          documentProjection=projection;
          encodedRowBytes+=Buffer.byteLength(JSON.stringify(row),'utf8');
          if(encodedRowBytes>CORPUS_STREAMED_MANIFEST_LIMITS.encodedRowBytes)throw invalid();
          descriptorBytes+=updateCorpusProtocolFrames(digest,[row.documentId,row.documentGeneration,String(row.chunkIndex),row.logicalChunkId,row.sourceDescriptorDigest,row.rowDigest]);
          if(descriptorBytes>CORPUS_STREAMED_MANIFEST_LIMITS.descriptorBytes)throw invalid();
          rowCount++;chunkIndex++;
          if(chunkIndex===member.chunkCount){memberIndex++;chunkIndex=0;documentProjection=undefined;}
        }catch{state='failed';throw invalid();}
      },
      finish():CorpusStreamedManifestReceipt {
        assertOpen();
        try {
          if(rowCount!==shard.chunkCount||memberIndex!==members.length||chunkIndex!==0)throw invalid();
          const manifestDigest='sha256:'+digest.digest('hex');state='finished';
          return Object.freeze({profile:'corpus-streamed-manifest/v1',requestId:plan.requestId,tenantId:plan.tenantId,corpusId:plan.corpusId,
            buildFence:plan.buildFence,attemptId:plan.attemptId,planDigest:plan.planDigest,snapshotDigest:plan.snapshotDigest,indexFingerprint:plan.indexFingerprint,
            shardId,physicalGeneration:shard.physicalGeneration,embedding,expectedRowCount:shard.chunkCount,rowCount,documentCount:members.length,
            encodedRowBytes:String(encodedRowBytes),descriptorBytes:String(descriptorBytes),manifestDigest,providerDispatchAllowed:false,physicalDeletionAuthorized:false});
        }catch{state='failed';throw invalid();}
      },
    });
  }catch{throw invalid();}
}
function invalid():Error{return new Error('Invalid corpus streamed manifest protocol.');}
