import * as f from './corpus-candidate-client-fixture.mjs';
import * as roots from './corpus-root-client-fixture.mjs';
import * as filters from '../corpus-candidate-filter-protocol.ts';
import * as resources from '../corpus-query-resources.ts';
import {PostgresCorpusCandidateReaderStore} from '../corpus-candidate-read.ts';
import {corpusBuildShardId,corpusBuildFrameHash} from '../corpus-build-protocol.ts';
import {createCorpusPhysicalRowFromBinding} from '../corpus-physical-row.ts';
import {createPublicationChunk} from '../milvus-publication-generation.ts';

/** Real reader issuance/hashes/canonical reconstruction around a deterministic
 * SQL transport fixture. SDK authentication remains the separate integration oracle. */
export function candidateQueryFixture({documents=130,tombstones=[]}={}){
  const seed=f.candidateFixture(),recipe=JSON.parse(seed.view.recipeJson),rows=[],counts=new Map();
  const shards=roots.shards(8,'2');
  for(let i=0;i<documents;i++){
    const documentId='query-canonical-document-'+String(i).padStart(3,'0'),shardId=corpusBuildShardId(documentId),sourceRow=structuredClone(seed.sourceRow);
    sourceRow.member={...sourceRow.member,documentId,shardId,assetId:f.id(10000+i)};
    sourceRow.logicalChunkId=createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['external']},{documentId,generation:1,documentVersion:sourceRow.member.contentVersion,trustLevel:'external',chunkIndex:0,content:seed.row.content,embedding:[0.25,...Array(767).fill(0)]},768).id;
    const row=createCorpusPhysicalRowFromBinding({binding:{scope:f.scope,shardId,physicalGeneration:shards[shardId].physicalGeneration,indexFingerprint:seed.view.root.indexFingerprint,embedding:recipe.embedding},row:sourceRow,metadataFields:recipe.metadataFields});
    const hit={provider:'milvus',shardId,physicalGeneration:row.physicalGeneration,documentId,documentGeneration:'1',chunkIndex:0,logicalChunkId:row.logicalChunkId,rowDigest:row.rowDigest};
    rows.push({hit,row,sourceRow,score:1-i/(documents+1)});counts.set(shardId,(counts.get(shardId)??0)+1);
  }
  const activeShards=shards.filter(s=>counts.has(s.shardId)).map(s=>({...s,rowCount:counts.get(s.shardId)}));
  const root=roots.root({...f.scope,indexFingerprint:seed.view.root.indexFingerprint,documentCount:documents,chunkCount:documents,shards:activeShards});
  const view=f.viewFromRoot(root,recipe,{tombstones:[...tombstones].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)))}),events=[],calls=[],states=new Map();
  function proofPage(pinId){
    const values=view.root.shards.flatMap(shard=>shard.providers.map(provider=>{
      const binding={requestId:view.root.requestId,tenantId:view.tenantId,corpusId:view.corpusId,buildFence:'1',attemptId:f.id(20000+shard.shardId),shardId:shard.shardId,provider:provider.provider,operationId:provider.operationId,physicalGeneration:shard.physicalGeneration,planDigest:view.root.planDigest,snapshotDigest:view.root.snapshotDigest,indexFingerprint:view.root.indexFingerprint,reservedName:provider.resourceName,backendId:provider.backendId,backendIdentity:provider.backendIdentity,resourceId:provider.resourceId};
      binding.ownerMarker=corpusBuildFrameHash(['corpus-provider-owner/v1',binding.tenantId,binding.corpusId,binding.requestId,binding.buildFence,binding.attemptId,binding.provider,binding.operationId,binding.physicalGeneration,binding.planDigest,binding.backendId,binding.backendIdentity]);
      const value={provider:provider.provider,shardId:shard.shardId,physicalGeneration:shard.physicalGeneration,resourceReferenceId:provider.resourceReferenceId,resourceEpoch:provider.resourceEpoch,sealDigest:provider.sealDigest,schemaDigest:f.sha('a'),bindingJson:f.pgJson(binding)};
      value.projectionDigest=resources.computeCorpusQueryResourceProjectionDigest(view.viewDigest,pinId,value);return value;
    }));
    const page={profile:'corpus-query-resources/v1',pinId,rootId:view.root.rootId,viewDigest:view.viewDigest,resourceVectorDigest:view.root.resourceVectorDigest,resources:values,onlineActivationAllowed:false,physicalDeletionAuthorized:false};
    page.receiptDigest=resources.computeCorpusQueryResourcesDigest(page);return page;
  }
  function filterPage(pinId){
    const docs=rows.filter(r=>!tombstones.includes(r.hit.documentId)).map(({hit,sourceRow})=>({documentId:hit.documentId,documentGeneration:hit.documentGeneration,shardId:hit.shardId,contentVersion:sourceRow.member.contentVersion,manifestDigest:sourceRow.member.manifestDigest,sourceJson:f.pgJson(sourceRow.source),sourceCreatedAt:sourceRow.sourceCreatedAt})).sort((a,b)=>Buffer.compare(Buffer.from(a.documentId),Buffer.from(b.documentId)));
    for(const d of docs)d.projectionDigest=filters.computeCorpusCandidateFilterProjectionDigest(view.viewDigest,pinId,d);
    const page={profile:'corpus-candidate-filter-documents/v1',pinId,rootId:view.root.rootId,headRevision:view.headRevision,visibilityEpoch:view.visibilityEpoch,viewDigest:view.viewDigest,documentCount:docs.length,documents:docs,onlineActivationAllowed:false,physicalDeletionAuthorized:false};
    page.receiptDigest=filters.computeCorpusCandidateFilterDocumentsDigest(page);return page;
  }
  const client=f.fakeClient((sql,args)=>{
    if(sql.includes('read_corpus_candidate_view')){events.push('view');return view;}
    if(sql.includes('acquire_corpus_candidate_reader_pin')){events.push('acquire');states.set(args[0],'active');return f.pin(view,args[0]);}
    if(sql.includes('read_corpus_candidate_reader_pin')){events.push(args[4]?'current':'history');return f.pin(view,args[0],states.get(args[0]));}
    if(sql.includes('finish_corpus_candidate_reader_pin')){const state=args[4]?'released':'unknown';events.push(state);states.set(args[0],state);return f.pin(view,args[0],state);}
    if(sql.includes('read_corpus_candidate_filter_documents')){events.push('filter');return filterPage(args[0]);}
    if(sql.includes('read_corpus_query_resource_proofs')){events.push('proofs');return proofPage(args[0]);}
    if(sql.includes('read_corpus_candidate_chunks')){events.push('canonical');const hits=JSON.parse(args[4]);return f.pageForCandidates(view,args[0],hits,hits.map(h=>rows.find(r=>r.hit.logicalChunkId===h.logicalChunkId).sourceRow));}
    throw Error('Unexpected query SQL');
  });
  const store=new PostgresCorpusCandidateReaderStore(client);
  const select=(resource,filter)=>rows.filter(r=>r.hit.shardId===resource.shardId&&!tombstones.includes(r.hit.documentId)
    &&(!filter.milvus?.parameters.allowedDocumentIds||filter.milvus.parameters.allowedDocumentIds.includes(r.hit.documentId))
    &&(!filter.milvus?.parameters.queryDocumentId||filter.milvus.parameters.queryDocumentId===r.hit.documentId));
  const page=(selected,limit,provider)=>({hits:selected.slice(0,limit).map(r=>({candidate:{...r.hit,provider},score:provider==='milvus'?r.score:r.score*100,header:{contentVersion:r.row.contentVersion,trustLevel:r.row.trustLevel}})),total:selected.length,exhausted:selected.length<=limit});
  const port={async open(proofs){events.push('open');if(proofs.resources.length!==activeShards.length*2)throw Error('partial pin');},async assertResources(){events.push('resources-current');},
    async dense(input){calls.push({kind:'dense',...input});return page(select(input.resource,input.filter),input.limit,'milvus');},
    async lexical(input){calls.push({kind:'lexical',...input});return page(rows.filter(r=>input.resources.some(s=>s.shardId===r.hit.shardId)&&!tombstones.includes(r.hit.documentId)),input.limit,'elasticsearch');},
    async point(input){calls.push({kind:'point',...input});const row=select(input.resource,input.filter).find(r=>r.hit.logicalChunkId===input.logicalChunkId);return row?{candidate:{...row.hit,provider:input.resource.provider},score:1,header:{contentVersion:row.row.contentVersion,trustLevel:row.row.trustLevel}}:undefined;},
    async close(){events.push('close');},
  };
  return {view,rows,store,client,events,calls,states,port,input:patch=>({store,scope:f.scope,actor:f.actor,trust:['external'],port,query:'canonical query',topK:6,strategy:'hybrid',metadataFilter:[],embedding:async()=>[0.25,...Array(767).fill(0)],...patch})};
}
