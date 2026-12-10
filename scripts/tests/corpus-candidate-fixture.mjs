import {randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {grantCorpusCandidateReaderRole} from '../migrate-postgres.mjs';
import {withCorpusProviderDispatchFixture} from './corpus-provider-dispatch-fixture.mjs';
import {createCorpusRootContext} from './corpus-root-fixture.mjs';
import {CORPUS_CANDIDATE_READER_FUNCTIONS} from '../../src/lib/documents/corpus-candidate-protocol-sql.mjs';
export {CORPUS_CANDIDATE_READER_FUNCTIONS};

/** Caller-owned isolated metadata context. No authenticated provider evidence is claimed. */
export async function createCorpusCandidateContext(ctx){
 const root=ctx.seedPublishedRoot?ctx:await createCorpusRootContext(ctx);
 const suffix=randomBytes(6).toString('hex'),candidateRole='candidate_reader_'+suffix,password=randomBytes(32).toString('hex');
 await root.db.query(`create role "${candidateRole}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);await grantCorpusCandidateReaderRole(root.db,candidateRole);
 const candidateOptions={...root.options,user:candidateRole,password},candidateReader=new pg.Client(candidateOptions),peerCandidateReader=new pg.Client(candidateOptions);
 for(const client of[candidateReader,peerCandidateReader]){root.addClient(client);await client.connect();}
 const scopeArgs=[root.scope.tenantId,root.scope.corpusId];
 const call=async(name,args,client)=>(await client.query('select public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') result',args)).rows[0].result;
 const candidateView=(actor=root.actor,trust=['external'],client=candidateReader)=>call('rag_read_corpus_candidate_view',[...scopeArgs,actor,trust],client);
 const acquireCandidatePin=(view,{pinId=randomUUID(),secret=randomUUID(),actor=view.actor,trust=view.trust,client=candidateReader}={})=>call('rag_acquire_corpus_candidate_reader_pin',[pinId,secret,...scopeArgs,actor,trust,view],client).then(pin=>({pin,pinId,secret}));
 const readCandidatePin=({pinId,secret},current=true,client=candidateReader)=>call('rag_read_corpus_candidate_reader_pin',[pinId,secret,...scopeArgs,current],client);
 const finishCandidatePin=({pinId,secret},settled=true,client=candidateReader)=>call('rag_finish_corpus_candidate_reader_pin',[pinId,secret,...scopeArgs,settled],client);
 const readCandidates=({pinId,secret},candidates,client=candidateReader)=>call('rag_read_corpus_candidate_chunks',[pinId,secret,...scopeArgs,JSON.stringify(candidates)],client);
 const makeCandidate=async(view,documentId,chunkIndex=0,provider='milvus')=>{
  const member=(await root.db.query('select member_json member from corpus_publication_root_members where(root_id,document_id)=($1,$2)',[view.root.rootId,documentId])).rows[0].member;
  const asset=(await root.db.query(`select manifest_json::jsonb manifest,to_char(created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') created from document_publication_assets where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4)`,[...scopeArgs,documentId,member.documentGeneration])).rows[0];
  const payload=(await root.db.query('select payload from document_publication_asset_chunks where(tenant_id,corpus_id,document_id,generation,chunk_index)=($1,$2,$3,$4,$5)',[...scopeArgs,documentId,member.documentGeneration,chunkIndex])).rows[0].payload;
  const logical=(await root.db.query("select provider_manifest_json::jsonb->($5::integer)->>'chunkId' id from document_publication_provider_seals where(tenant_id,corpus_id,document_id,generation,provider)=($1,$2,$3,$4,'milvus')",[...scopeArgs,documentId,member.documentGeneration,chunkIndex])).rows[0].id;
  const recipe=JSON.parse(view.recipeJson),shard=view.root.shards.find(s=>s.shardId===member.shardId);
  const {createCorpusPhysicalRowFromBinding}=await import('../../src/lib/documents/corpus-physical-row.ts');
  const row=createCorpusPhysicalRowFromBinding({binding:{scope:root.scope,shardId:member.shardId,physicalGeneration:shard.physicalGeneration,indexFingerprint:view.root.indexFingerprint,embedding:recipe.embedding},
   row:{member,source:{originalName:asset.manifest.source.originalName,sourceKind:asset.manifest.source.sourceKind,documentMetadata:asset.manifest.source.documentMetadata??{}},sourceCreatedAt:asset.created,payload,sourceDescriptorDigest:asset.manifest.chunks[chunkIndex].descriptorDigest,logicalChunkId:logical},metadataFields:recipe.metadataFields});
  return {candidate:{provider,shardId:member.shardId,physicalGeneration:shard.physicalGeneration,documentId,documentGeneration:member.documentGeneration,chunkIndex,logicalChunkId:logical,rowDigest:row.rowDigest},row};
 };
 root.report.profile='t08-corpus-candidate-pg/v1';root.report.syntheticCoordinatorEvidence=true;root.report.providerCalls=0;
 return {...root,candidateRole,candidateReader,peerCandidateReader,candidateOptions,candidateView,acquireCandidatePin,readCandidatePin,finishCandidatePin,readCandidates,makeCandidate};
}
export function withCorpusCandidateFixture(run,options={chunks:1}){return withCorpusProviderDispatchFixture(async ctx=>run(await createCorpusCandidateContext(ctx)),options);}

