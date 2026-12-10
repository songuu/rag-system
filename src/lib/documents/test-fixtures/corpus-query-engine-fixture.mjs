import * as reader from '../corpus-candidate-read.ts';
import {corpusBuildShardId} from '../corpus-build-protocol.ts';
export const {copyCorpusCandidateData,parseCorpusCandidates,parseCorpusCandidateRecipe,CorpusCandidateError}=reader;
export const sha=c=>'sha256:'+c.repeat(64);
const uuid=n=>`00000000-0000-4000-8000-${n.toString(16).padStart(12,'0')}`;
const identities=new WeakMap(),details=new WeakMap();
export function assertCorpusCandidateMaskHit({store,mask,candidate,header}){
  const row=store.rows.find(r=>r.hit.logicalChunkId===candidate.logicalChunkId);
  if(!row||!mask.documentIds.includes(candidate.documentId)||candidate.shardId!==row.hit.shardId||candidate.documentGeneration!==row.hit.documentGeneration)return false;
  if('contentVersion'in candidate&&candidate.contentVersion!==row.canonical.contentVersion)return false;
  if(header&&(header.contentVersion!==row.canonical.contentVersion||!store.view.trust.includes(header.trustLevel)))return false;
  return true;
}
export function getCorpusVerifiedCandidateDetails({store,view,candidate}){
  const issue=identities.get(candidate);if(!issue||issue.store!==store||issue.view!==view)throw Error('unissued canonical fixture');
  return details.get(candidate);
}
export function compileCorpusCandidateMetadataFilters({store,mask}){
  return store.proofs.resources.map(resource=>({provider:resource.provider,shardId:resource.shardId,physicalGeneration:resource.physicalGeneration,
    backendId:uuid(500),resourceReferenceId:resource.resourceReferenceId,resourceId:'id'+resource.shardId,resourceName:'physical_'+resource.shardId,
    skip:!mask.documentIds.some(id=>corpusBuildShardId(id)===resource.shardId),
    ...(resource.provider==='milvus'?{milvus:{expression:'tenant_id == {tenantId}',parameters:{tenantId:'tenant'}}}:{elasticsearch:{query:{match_all:{}}}})}));
}
export async function withCorpusCandidateReaderPin({store,view,signal},body){
  store.events.push('pin');const started=[];
  const track=fn=>{const p=Promise.resolve().then(fn);started.push(p);void p.catch(()=>{});return p;};
  let bytes=0,result,error;
  const work={track,canonicalBytes:()=>bytes,
    readFilterMask:()=>track(()=>{store.events.push('mask');return {documentIds:store.emptyMask?[]:store.rows.map(r=>r.hit.documentId),pages:null};}),
    readResourceProofs:()=>track(()=>{store.events.push('proofs');return store.proofs;}),
    readCandidates:raw=>track(()=>{store.events.push('canonical');return raw.map(hit=>{
      const row=store.rows.find(r=>r.hit.logicalChunkId===hit.logicalChunkId);if(!row||row.hit.rowDigest!==hit.rowDigest)throw Error('canonical mismatch');
      const candidate={...row.canonical,provider:hit.provider};bytes+=store.canonicalCharge??Buffer.byteLength(JSON.stringify(candidate));
      identities.set(candidate,{store,view});details.set(candidate,{member:{chunkCount:store.rows.length},metadata:row.metadata??{}});return candidate;
    });}),
  };
  try{signal?.throwIfAborted();result=await body(work);}catch(e){error=e;}
  const pending=await Promise.allSettled(started);error??=pending.find(p=>p.status==='rejected')?.reason;
  if(signal?.aborted)error??=Error('aborted');store.events.push(error?'unknown':'release');
  if(error)throw new reader.CorpusCandidateError('CORPUS_CANDIDATE_UNAVAILABLE');return result;
}
export function fixture({shards=1,perShard=3,emptyMask=false,canonical=c=>c,lexicalMutate=h=>h,denseHook=async()=>{},closeFails=false}={}){
  const events=[],calls=[],rows=[];let active=0,maxConcurrency=0;
  for(let shardId=0;shardId<shards;shardId++)for(let index=0;index<perShard;index++){
    let documentId=`document-${shardId}-${index}`,suffix=0;while(corpusBuildShardId(documentId)!==shardId)documentId=`document-${shardId}-${index}-${++suffix}`;
    const n=rows.length,hit={provider:'milvus',shardId,physicalGeneration:uuid(100+shardId),documentId,documentGeneration:'1',chunkIndex:0,logicalChunkId:'pub:'+n.toString(16).padStart(64,'0'),rowDigest:sha('c')};
    const value={...hit,profile:'corpus-verified-candidate/v1',tenantId:'tenant',corpusId:'corpus',rootId:uuid(1),headRevision:'1',visibilityEpoch:'1',viewDigest:sha('d'),contentVersion:sha('a'),sourceManifestDigest:sha('b'),sourceDescriptorDigest:sha('c'),canonicalMetadataDigest:sha('a'),trustLevel:'external',content:'canonical '+n,source:'doc.pdf',page:0,startOffset:null,endOffset:null,filterMetadata:{filename:'doc.pdf',file_type:'pdf',uploaded_at:'2026-11-20T00:00:00.000Z',custom:{}},onlineActivationAllowed:false,physicalDeletionAuthorized:false};
    rows.push({hit,canonical:canonical(value,n),dense:1-n/Math.max(1,shards*perShard),lexical:Math.max(0,1000-n)});
  }
  const recipe={embedding:{provider:'ollama',model:'fixture',revision:sha('a'),dimension:768,indexSchema:'milvus-publication/v1'},metadataFields:[],defaultFilter:[]};
  const view={tenantId:'tenant',corpusId:'corpus',actor:{actorId:uuid(2),accessMode:'oidc',role:'owner',apiCredentialId:null},trust:['external'],root:{rootId:uuid(1),shards:Array.from({length:shards},(_,shardId)=>({shardId,physicalGeneration:uuid(100+shardId)})),resourceVectorDigest:sha('e')},viewDigest:sha('d'),recipeJson:JSON.stringify(recipe)};
  const proofs={profile:'corpus-query-resources/v1',pinId:uuid(3),rootId:uuid(1),viewDigest:view.viewDigest,resourceVectorDigest:sha('e'),resources:view.root.shards.flatMap(s=>['milvus','elasticsearch'].map((provider,i)=>({provider,shardId:s.shardId,physicalGeneration:s.physicalGeneration,resourceReferenceId:uuid(200+s.shardId*2+i),resourceEpoch:'2',sealDigest:sha('c'),schemaDigest:sha('f'),bindingJson:'{}',projectionDigest:sha('b')}))),receiptDigest:sha('f'),onlineActivationAllowed:false,physicalDeletionAuthorized:false};
  const store={events,rows,proofs,emptyMask,view,async readView(){return view;},getRecipe(){return recipe;},isVerifiedCandidate:c=>identities.get(c)?.store===store};
  const invoke=async(kind,input,fn)=>{calls.push({kind,...input});active++;maxConcurrency=Math.max(maxConcurrency,active);try{return await fn();}finally{active--;}};
  const page=(selected,limit,provider,mutate=h=>h)=>({hits:selected.slice(0,limit).map(row=>mutate({candidate:{...row.hit,provider},score:provider==='milvus'?row.dense:row.lexical,header:{contentVersion:row.canonical.contentVersion,trustLevel:row.canonical.trustLevel}})),total:selected.length,exhausted:selected.length<=limit});
  const port={async open(){events.push('open');},async assertResources(){events.push('assert-resources');},
    dense:input=>invoke('dense',input,async()=>{await denseHook(input.resource.shardId);return page(rows.filter(r=>r.hit.shardId===input.resource.shardId),input.limit,'milvus');}),
    lexical:input=>invoke('lexical',input,async()=>page(rows,input.limit,'elasticsearch',lexicalMutate)),
    point:input=>invoke('point',input,async()=>{const row=rows.find(r=>r.hit.logicalChunkId===input.logicalChunkId);return row?{candidate:{...row.hit,provider:input.resource.provider},score:1,header:{contentVersion:row.canonical.contentVersion,trustLevel:row.canonical.trustLevel}}:undefined;}),
    async close(){events.push('close');if(closeFails)throw Error('close secret');},
  };
  return {events,calls,rows,store,port,view,proofs,get maxConcurrency(){return maxConcurrency;},input:patch=>({store,scope:{tenantId:'tenant',corpusId:'corpus'},actor:view.actor,trust:['external'],port,query:'query',topK:3,strategy:'hybrid',metadataFilter:[],embedding:async()=>{events.push('embedding');return [1,...Array(767).fill(0)];},...patch})};
}
