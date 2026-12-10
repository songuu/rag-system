import {createHash} from 'node:crypto';
import * as root from './corpus-root-client-fixture.mjs';
import * as build from './corpus-shard-intents-client-fixture.mjs';
import * as candidate from '../corpus-candidate-read.ts';
import {canonicalJson} from '../../rag/eval/canonical-json.ts';
import {createCorpusPhysicalRowFromBinding} from '../corpus-physical-row.ts';
import {createPublicationChunk} from '../milvus-publication-generation.ts';

export const {id,sha,actor,fakeClient}=root;
export const scope=build.scope;
const digest=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
// JSONB's text layout is deliberately different from canonicalJson.
export function pgJson(value){
  if(Array.isArray(value))return '['+value.map(pgJson).join(', ')+']';
  if(value&&typeof value==='object')return '{'+Object.keys(value).sort((a,b)=>Buffer.byteLength(a)-Buffer.byteLength(b)||Buffer.compare(Buffer.from(a),Buffer.from(b))).map(key=>JSON.stringify(key)+': '+pgJson(value[key])).join(', ')+'}';
  return JSON.stringify(value);
}
export function viewFromRoot(rootValue,recipe,{tombstones=[],actor:who=actor,trust=['external'],headRevision=rootValue.generation,visibilityEpoch=rootValue.publishedVisibilityEpoch}={}){
  const value={profile:'corpus-candidate-view/v1',tenantId:rootValue.tenantId,corpusId:rootValue.corpusId,actor:structuredClone(who),trust:[...trust],headRevision,visibilityEpoch,aclFingerprint:sha('d'),root:rootValue,
    recipeJson:typeof recipe==='string'?recipe:pgJson(recipe),tombstones,allowedDocumentCount:rootValue.documentCount-tombstones.length,onlineActivationAllowed:false,physicalDeletionAuthorized:false};
  value.recipeDigest=candidate.computeCorpusCandidateRecipeDigest(value.root.rootDigest,value.recipeJson);
  value.tombstoneDigest=candidate.computeCorpusCandidateTombstoneDigest(value);
  value.viewDigest=candidate.computeCorpusCandidateViewDigest(value);return value;
}
export function pin(view,pinId,state='active'){return {...root.pin(view,pinId,state),profile:'corpus-candidate-pin/v1'};}
export function pageForCandidates(view,pinId,candidates,sourceRows){
  const rows=candidates.map((hit,ordinal)=>{
    const source=sourceRows[ordinal]??sourceRows[0];
    const row={ordinal,candidate:hit,memberJson:pgJson(source.member),sourceJson:pgJson(source.source),sourceCreatedAt:source.sourceCreatedAt,payloadJson:pgJson(source.payload),sourceDescriptorDigest:source.sourceDescriptorDigest,logicalChunkId:source.logicalChunkId};
    row.projectionDigest=candidate.computeCorpusCandidateProjectionDigest(view.viewDigest,pinId,row);return row;
  });
  const value={profile:'corpus-candidate-page/v1',pinId,rootId:view.root.rootId,headRevision:view.headRevision,visibilityEpoch:view.visibilityEpoch,viewDigest:view.viewDigest,requestDigest:candidate.computeCorpusCandidateRequestDigest(view.viewDigest,candidates),rows,onlineActivationAllowed:false,physicalDeletionAuthorized:false};
  value.receiptDigest=candidate.computeCorpusCandidatePageDigest(value);return value;
}
export function candidateFixture({metadataFields=[{name:'department',type:'string',required:false}],documentMetadata={department:'research'},defaultFilter=[],sourceCreatedAt='2026-11-11T05:00:00.123456Z',rootPatch={}}={}){
  const member=build.members()[0],plan=build.plan(),embedding={...build.knowledge().config.embedding},bytes=Buffer.alloc(768*4);bytes.writeFloatLE(0.25,0);
  const content='canonical 商用文本\nrow',metadataJson=canonicalJson({private_note:'NEVER_OUTPUT'});
  const descriptorJson=canonicalJson({chunkIndex:0,trustLevel:'external',source:'a.pdf',page:2,startOffset:0,endOffset:10,contentDigest:digest(content),embeddingDigest:digest(bytes),metadataDigest:digest(metadataJson)});
  const payload={chunkIndex:0,content,embeddingBase64:bytes.toString('base64'),metadataJson,descriptorJson};
  const logicalChunkId=createPublicationChunk({...scope,enforceIsolation:true,allowedTrustLevels:['external']},{documentId:member.documentId,generation:1,documentVersion:member.contentVersion,trustLevel:'external',chunkIndex:0,content,embedding:[0.25,...Array(767).fill(0)]},768).id;
  const sourceRow={member,source:{originalName:'a.pdf',sourceKind:'pdf',documentMetadata},sourceCreatedAt,payload,sourceDescriptorDigest:digest(descriptorJson),logicalChunkId};
  const physicalGeneration=plan.shards[member.shardId].physicalGeneration,shard=root.shards(1,'2')[0];shard.shardId=member.shardId;shard.physicalGeneration=physicalGeneration;
  for(const provider of shard.providers)provider.resourceName='rag_corpus_'+physicalGeneration.replaceAll('-','');
  const rootValue=root.root({...scope,indexFingerprint:plan.indexFingerprint,shards:[shard],...rootPatch});
  const view=viewFromRoot(rootValue,{embedding,metadataFields,defaultFilter});
  const row=createCorpusPhysicalRowFromBinding({binding:{scope,shardId:member.shardId,physicalGeneration,indexFingerprint:rootValue.indexFingerprint,embedding},row:sourceRow,metadataFields});
  const hit={provider:'milvus',shardId:row.shardId,physicalGeneration:row.physicalGeneration,documentId:row.documentId,documentGeneration:row.documentGeneration,chunkIndex:row.chunkIndex,logicalChunkId:row.logicalChunkId,rowDigest:row.rowDigest};
  let state='active';const events=[];
  const client=fakeClient((sql,args)=>{
    if(sql.includes('read_corpus_candidate_view'))return view;
    if(sql.includes('acquire_corpus_candidate_reader_pin')){events.push('acquire');return pin(view,args[0]);}
    if(sql.includes('read_corpus_candidate_reader_pin')){events.push(args[4]?'current':'history');return pin(view,args[0],state);}
    if(sql.includes('finish_corpus_candidate_reader_pin')){events.push(args[4]?'settled':'unknown');state=state==='unknown'?'unknown':args[4]?'released':'unknown';return pin(view,args[0],state);}
    if(sql.includes('read_corpus_candidate_chunks')){events.push('candidates');return pageForCandidates(view,args[0],JSON.parse(args[4]),[sourceRow]);}
    throw Error('Unexpected candidate SQL');
  });
  return {view,row,hit,sourceRow,client,events,state:()=>state,store:new candidate.PostgresCorpusCandidateReaderStore(client)};
}
