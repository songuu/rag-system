import {createHash} from 'node:crypto';
import {candidateFixture,pgJson,viewFromRoot,id,sha} from './corpus-candidate-client-fixture.mjs';
import {root,shards} from './corpus-root-client-fixture.mjs';
import {corpusBuildShardId} from '../corpus-build-protocol.ts';

export {id,sha,pgJson};
export function frameHash(fields){const h=createHash('sha256');for(const field of fields){const b=Buffer.from(String(field)),n=Buffer.alloc(4);n.writeUInt32BE(b.length);h.update(n).update(b);}return 'sha256:'+h.digest('hex');}
export function projectionDigest(view,pinId,d){return frameHash(['corpus-candidate/filter-document/v1',view.viewDigest,pinId,d.documentId,d.documentGeneration,d.shardId,d.contentVersion,d.manifestDigest,d.sourceJson,d.sourceCreatedAt]);}
export function receiptDigest(d){return frameHash(['corpus-candidate/filter-documents/v1',d.pinId,d.rootId,d.headRevision,d.visibilityEpoch,d.viewDigest,d.documentCount,...d.documents.map(d=>d.projectionDigest)]);}
export function maskDigest(d){return frameHash(['corpus-candidate/filter-mask/v1',d.viewDigest,d.pinId,d.rootId,d.predicateDigest,d.documentIds.length,...d.documentIds,d.pages===null?'null':d.pages.length,...(d.pages??[])]);}
export function filterFixture({metadataFields=[{name:'department',type:'string',required:false}],defaultFilter=[],documents=[{documentId:'canonical-filter-doc',metadata:{department:'research'}}],tombstones=[]}={}){
 if(!documents.length&&!tombstones.length)tombstones=['withdrawn-only-member'];
 const seed=candidateFixture({metadataFields,documentMetadata:{}}),allIds=[...documents.map(d=>d.documentId),...tombstones],counts=new Map();
 for(const doc of allIds){const n=corpusBuildShardId(doc);counts.set(n,(counts.get(n)??0)+1);}
 const vector=shards(8,'2').filter(s=>counts.has(s.shardId)).map(s=>({...s,rowCount:counts.get(s.shardId)}));
 const r=root({tenantId:seed.view.tenantId,corpusId:seed.view.corpusId,documentCount:allIds.length||1,chunkCount:allIds.length||1,shards:vector.length?vector:shards(1,'2')});
 const view=viewFromRoot(r,{...JSON.parse(seed.view.recipeJson),metadataFields,defaultFilter},{tombstones:[...tombstones].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)))}),pinId=id(999);
 const rows=documents.map(d=>({documentId:d.documentId,documentGeneration:d.documentGeneration??'1',shardId:corpusBuildShardId(d.documentId),contentVersion:sha('a'),manifestDigest:sha('b'),
  sourceJson:d.sourceJson??pgJson({originalName:d.originalName??'a.pdf',sourceKind:d.sourceKind??'pdf',documentMetadata:d.metadata??{}}),sourceCreatedAt:d.sourceCreatedAt??'2026-11-11T05:00:00.123456Z'})).sort((a,b)=>Buffer.compare(Buffer.from(a.documentId),Buffer.from(b.documentId)));
 for(const d of rows)d.projectionDigest=projectionDigest(view,pinId,d);
 const snapshot={profile:'corpus-candidate-filter-documents/v1',pinId,rootId:view.root.rootId,headRevision:view.headRevision,visibilityEpoch:view.visibilityEpoch,viewDigest:view.viewDigest,documentCount:rows.length,documents:rows,onlineActivationAllowed:false,physicalDeletionAuthorized:false};snapshot.receiptDigest=receiptDigest(snapshot);
 const baseFilters=vector.flatMap(s=>s.providers.map(p=>({provider:p.provider,shardId:s.shardId,physicalGeneration:s.physicalGeneration,backendId:p.backendId,resourceReferenceId:p.resourceReferenceId,resourceId:p.resourceId,resourceName:p.resourceName,
  ...(p.provider==='milvus'?{milvus:{expression:'tenant_id == {tenantId} && corpus_id == {corpusId} && shard_id == {shardId} && physical_generation == {physicalGeneration} && trust_level in {trustLevels} && document_id != {tombstone0}',parameters:{tenantId:view.tenantId,corpusId:view.corpusId,shardId:s.shardId,physicalGeneration:s.physicalGeneration,trustLevels:['external'],tombstone0:tombstones[0]??'retired-document'}}}
   :{elasticsearch:{query:{bool:{filter:[{term:{tenant_id:view.tenantId}},{term:{corpus_id:view.corpusId}},{term:{shard_id:s.shardId}},{term:{physical_generation:s.physicalGeneration}},{terms:{trust_level:['external']}}],must_not:[{terms:{document_id:tombstones}}]}}}})})));
 return {view,pinId,snapshot,baseFilters};
}
