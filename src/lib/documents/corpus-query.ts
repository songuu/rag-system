import {types} from 'node:util';
import {corpusBuildShardId,type CorpusBuildScope,type CorpusBuildEmbedding} from './corpus-build-protocol';
import type {CorpusRootActor} from './corpus-root-protocol';
import {withCorpusCandidateReaderPin,compileCorpusCandidateMetadataFilters,parseCorpusCandidates,copyCorpusCandidateData,CorpusCandidateError,
  parseCorpusCandidateRecipe,assertCorpusCandidateMaskHit,getCorpusVerifiedCandidateDetails,
  type PostgresCorpusCandidateReaderStore,type CorpusCandidate,type CorpusVerifiedCandidate,type CorpusCandidateView,type CorpusCandidateReaderWork,type CorpusCandidateFilterMask} from './corpus-candidate-read';
import type {CorpusCandidateCompiledMetadataFilter} from './corpus-candidate-filter-protocol';
import type {CorpusQueryResourceProof} from './corpus-query-resources';
import {parsePublicationRetrievalPolicy,rankCorpusPublicationCandidateStages,type PublicationRetrievalPolicy,type PublicationRank} from './publication-retrieval-policy';
import {createPublicationCandidateStage,type PublicationCandidateStage} from './publication-candidate-stages';
import {matchesDocumentSourceFileType,type DocumentFileType,type DocumentSearchStrategy} from './document-search-contract';
import {deduplicateParentEvidence} from './parent-evidence';
import type {RagEvidence} from '../rag/core/types';
import {CORPUS_QUERY_LIMITS as LIMIT,CorpusQueryError,isIssuedCorpusQueryError,
  type CorpusRecallPort,type CorpusRecallPage,type CorpusQueryHit,type CorpusQueryBounds,type CorpusQueryResult,type CorpusQueryPointResult} from './corpus-query-protocol';

export interface CorpusQueryInput {
  store:PostgresCorpusCandidateReaderStore;scope:CorpusBuildScope;actor:CorpusRootActor;trust:readonly string[];port:CorpusRecallPort;
  query:string;topK:number;rankingLimit?:number;strategy?:DocumentSearchStrategy;policy?:PublicationRetrievalPolicy;
  metadataFilter?:unknown;documentId?:string;fileType?:DocumentFileType;signal?:AbortSignal;
  embedding(config:CorpusBuildEmbedding,query:string,signal?:AbortSignal):Promise<number[]>;
  onView?(view:CorpusCandidateView):void;
}
type CommonInput=Pick<CorpusQueryInput,'store'|'scope'|'actor'|'trust'|'port'|'metadataFilter'|'signal'|'onView'|'documentId'>;
export interface CorpusQueryPointInput extends CommonInput {documentId:string;logicalChunkId:string}
const invalid=()=>new CorpusQueryError('CORPUS_QUERY_INVALID');
const protocol=()=>new CorpusQueryError('CORPUS_QUERY_PROTOCOL_INVALID');
const budget=()=>new CorpusQueryError('CORPUS_QUERY_BUDGET_EXCEEDED');
const unavailable=()=>new CorpusQueryError('CORPUS_QUERY_UNAVAILABLE');
const hitFields=['provider','shardId','physicalGeneration','documentId','documentGeneration','chunkIndex','logicalChunkId','rowDigest'] as const;
function identity(hit:CorpusCandidate){return JSON.stringify(hitFields.filter(k=>k!=='provider').map(k=>hit[k]));}
function key(hit:CorpusCandidate){return hit.logicalChunkId;}
function abort(signal:AbortSignal){if(signal.aborted)throw unavailable();}
function deadline(signal?:AbortSignal){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),LIMIT.deadlineMs);timer.unref();
  try{return {signal:signal?AbortSignal.any([signal,controller.signal]):controller.signal,finish:()=>clearTimeout(timer)};}catch{clearTimeout(timer);throw invalid();}
}
function scalarCopy<T>(value:T,max=65536):T{try{return copyCorpusCandidateData(value,max);}catch{throw invalid();}}
function providerCopy<T>(value:T,max=LIMIT.responseBytes):T{try{return copyCorpusCandidateData(value,max);}catch{throw protocol();}}
function capture<T extends CommonInput>(input:T):T {
  if(!input||typeof input!=='object'||types.isProxy(input))throw invalid();
  const ds=Object.getOwnPropertyDescriptors(input);if(Object.getOwnPropertySymbols(input).length||Object.values(ds).some(d=>!('value'in d)||!d.enumerable))throw invalid();
  const out=Object.fromEntries(Object.entries(ds).map(([k,d])=>[k,d.value])) as T;
  // Copy data before the first await while preserving genuine store, port and callbacks.
  out.scope=scalarCopy(out.scope);out.actor=scalarCopy(out.actor);out.trust=scalarCopy(out.trust);
  out.metadataFilter=scalarCopy(out.metadataFilter??[]);
  if(!out.store||!out.port||out.onView!==undefined&&typeof out.onView!=='function')throw invalid();return out;
}
function request(input:CorpusQueryInput){
  const r=scalarCopy({query:input.query,topK:input.topK,rankingLimit:input.rankingLimit??input.topK,strategy:input.strategy??'hybrid',documentId:input.documentId??null,fileType:input.fileType??null,policy:input.policy??null});
  if(typeof r.query!=='string'||!r.query.trim()||Buffer.byteLength(r.query,'utf8')>LIMIT.queryBytes||!Number.isSafeInteger(r.topK)||r.topK<1||r.topK>LIMIT.topK
    ||!Number.isSafeInteger(r.rankingLimit)||r.rankingLimit<r.topK||r.rankingLimit>LIMIT.topK||!['semantic','keyword','hybrid'].includes(r.strategy)
    ||r.documentId!==null&&(typeof r.documentId!=='string'||!r.documentId||r.documentId!==r.documentId.trim()||Buffer.byteLength(r.documentId)>256)
    ||r.fileType!==null&&!['pdf','docx','xlsx','csv','markdown','json','text','url','youtube'].includes(r.fileType)||typeof input.embedding!=='function')throw invalid();
  let policy:PublicationRetrievalPolicy;try{policy=parsePublicationRetrievalPolicy(r.policy??undefined,r.topK);}catch{throw invalid();}
  if(policy.denseCandidateK>LIMIT.depth||policy.lexicalCandidateK>LIMIT.depth)throw invalid();
  if(r.strategy!=='semantic'&&policy.lexicalProfile==='cjk-smartcn')throw new CorpusQueryError('CORPUS_QUERY_LEXICAL_PROFILE_UNAVAILABLE');
  return {...r,policy};
}
function emptyBounds():CorpusQueryBounds{return {rounds:0,rawHits:0,canonicalCandidates:0,canonicalBytes:0,exhausted:true};}
function selectedFilters(input:CommonInput,mask:CorpusCandidateFilterMask,documentId?:string){
  return compileCorpusCandidateMetadataFilters({store:input.store,mask}).filter(f=>!f.skip&&(!documentId||f.shardId===corpusBuildShardId(documentId))).map(f=>{
    if(!documentId)return f;
    // Exact document selection is conjunctive with the complete issued mask.
    if(!mask.documentIds.includes(documentId))return {...f,skip:true};
    return f.provider==='milvus'?{...f,milvus:{expression:`(${f.milvus!.expression}) && document_id == {queryDocumentId}`,parameters:{...f.milvus!.parameters,queryDocumentId:documentId}}}
      :{...f,elasticsearch:{query:{bool:{filter:[f.elasticsearch!.query,{term:{document_id:documentId}}]}}}};
  }).filter(f=>!f.skip);
}
function matchResource(resources:readonly CorpusQueryResourceProof[],filter:CorpusCandidateCompiledMetadataFilter){
  const found=resources.filter(r=>r.provider===filter.provider&&r.shardId===filter.shardId&&r.physicalGeneration===filter.physicalGeneration&&r.resourceReferenceId===filter.resourceReferenceId);
  if(found.length!==1)throw protocol();return found[0];
}
/** A stopped worker never starts another RPC; all already-started siblings settle. */
async function concurrent<T>(tasks:readonly (()=>Promise<T>)[],work:CorpusCandidateReaderWork,signal:AbortSignal):Promise<T[]> {
  const output:T[]=new Array(tasks.length);let next=0,failed=false,failure:unknown;
  const workers=Array.from({length:Math.min(LIMIT.concurrency,tasks.length)},async()=>{
    while(!failed&&next<tasks.length){const i=next++;try{abort(signal);output[i]=await work.track(tasks[i]);}catch(error){failed=true;failure??=error;}}
  });await Promise.allSettled(workers);if(failed)throw failure;return output;
}
function canonicalBytes(work:CorpusCandidateReaderWork){return work.canonicalBytes();}
function validateHit(raw:unknown,expected:'milvus'|'elasticsearch',input:CommonInput,mask:CorpusCandidateFilterMask,resources:readonly CorpusQueryResourceProof[],seen:Map<string,string>):CorpusQueryHit {
  const hit=providerCopy(raw) as CorpusQueryHit;
  if(!hit||typeof hit!=='object'||Object.keys(hit).sort().join(',')!=='candidate,header,score'||typeof hit.score!=='number'||!Number.isFinite(hit.score)
    ||(expected==='milvus'?(hit.score< -1.000001||hit.score>1.000001):hit.score<0))throw protocol();
  if(!hit.header||typeof hit.header!=='object'||Object.keys(hit.header).sort().join(',')!=='contentVersion,trustLevel'||typeof hit.header.contentVersion!=='string'||!/^sha256:[a-f0-9]{64}$/.test(hit.header.contentVersion)
    ||typeof hit.header.trustLevel!=='string'||!['trusted','reviewed','external','quarantined'].includes(hit.header.trustLevel))throw protocol();
  let candidate:CorpusCandidate;try{[candidate]=parseCorpusCandidates([hit.candidate]);}catch{throw protocol();}
  if(candidate.provider!==expected||input.documentId!==undefined&&candidate.documentId!==input.documentId||!resources.some(r=>r.provider===expected&&r.shardId===candidate.shardId&&r.physicalGeneration===candidate.physicalGeneration)
    ||!assertCorpusCandidateMaskHit({store:input.store,mask,candidate,header:hit.header}))throw protocol();
  const prior=seen.get(key(candidate)),current=JSON.stringify([identity(candidate),hit.header.contentVersion,hit.header.trustLevel]);if(prior!==undefined&&prior!==current)throw protocol();seen.set(key(candidate),current);
  return {candidate,score:hit.score,header:hit.header};
}
function validatePage(raw:unknown,provider:'milvus'|'elasticsearch',input:CommonInput,mask:CorpusCandidateFilterMask,resources:readonly CorpusQueryResourceProof[],limit:number,bounds:CorpusQueryBounds,seen:Map<string,string>):CorpusRecallPage {
  const page=providerCopy(raw) as CorpusRecallPage;
  if(!page||typeof page!=='object'||Object.keys(page).sort().join(',')!=='exhausted,hits,total'||!Array.isArray(page.hits)||!Number.isSafeInteger(page.total)||page.total<0||page.total>100000
    ||typeof page.exhausted!=='boolean'||page.hits.length!==Math.min(limit,page.total)||page.exhausted!==(page.total<=limit))throw protocol();
  bounds.rawHits+=page.hits.length;if(bounds.rawHits>LIMIT.rawHits)throw budget();
  const hits=page.hits.map(h=>validateHit(h,provider,input,mask,resources,seen));
  if(new Set(hits.map(h=>key(h.candidate))).size!==hits.length)throw protocol();
  for(let i=1;i<hits.length;i++)if(hits[i].score>hits[i-1].score)throw protocol();return {hits,total:page.total,exhausted:page.exhausted};
}
function laneExhausted(provider:'milvus'|'elasticsearch',page:CorpusRecallPage,strategy:DocumentSearchStrategy,policy:PublicationRetrievalPolicy){
  if(page.exhausted)return true;
  if(strategy==='hybrid'&&policy.fusion.mode==='weighted'&&(provider==='milvus'?policy.fusion.semanticWeight===0:policy.fusion.keywordWeight===0))return true;
  // HNSW recall is approximate: a low tail score cannot prove that no unseen
  // hit meets an absolute gate. Only the same-filter total proves exhaustion.
  return false;
}
function rank(dense:CorpusQueryHit[],lexical:CorpusQueryHit[],topK:number,strategy:DocumentSearchStrategy,policy:PublicationRetrievalPolicy){
  const documents=new Map<string,{documentId:string;generation:string;dense:{id:string;score:number}[];lexical:{score:number;document:{chunk_id:string}}[]}>();
  function get(c:CorpusCandidate){const k=JSON.stringify([c.documentId,c.documentGeneration]);let d=documents.get(k);if(!d){d={documentId:c.documentId,generation:c.documentGeneration,dense:[],lexical:[]};documents.set(k,d);}return d;}
  for(const h of dense)get(h.candidate).dense.push({id:h.candidate.logicalChunkId,score:h.score});
  for(const h of lexical)get(h.candidate).lexical.push({score:h.score,document:{chunk_id:h.candidate.logicalChunkId}});
  // Ranking the whole bounded pool is needed before canonical post-filter refill.
  return rankCorpusPublicationCandidateStages([...documents.values()],topK,strategy,lexical.map(h=>({score:h.score,document:{document_id:h.candidate.documentId,publication_generation:h.candidate.documentGeneration,chunk_id:h.candidate.logicalChunkId}})),policy,LIMIT.canonicalCandidates);
}
function parentSelection(input:CommonInput,view:CorpusCandidateView,rows:PublicationRank[],canonical:Map<string,CorpusVerifiedCandidate>){
  const evidence=rows.map(row=>{const c=canonical.get(row.chunkId)!,metadata=getCorpusVerifiedCandidateDetails({store:input.store,view,candidate:c}).metadata;
    return {id:c.logicalChunkId,documentId:c.documentId,documentVersion:c.contentVersion,tenantId:c.tenantId,corpusId:c.corpusId,trustLevel:c.trustLevel,content:c.content,laneId:'document',
      ...(c.startOffset===null?{}:{startOffset:c.startOffset}),...(c.endOffset===null?{}:{endOffset:c.endOffset}),metadata:{...metadata,publicationGeneration:c.documentGeneration},retrievalScore:row.score} satisfies RagEvidence;});
  const selected=new Set(deduplicateParentEvidence(evidence).map(e=>e.id));return rows.filter(row=>selected.has(row.chunkId));
}
function diagnosticStages(dense:CorpusQueryHit[],lexical:CorpusQueryHit[],strategy:DocumentSearchStrategy,policy:PublicationRetrievalPolicy,eligible:Set<string>,canonical:Map<string,CorpusVerifiedCandidate>,before:PublicationRank[],after:PublicationRank[],selection:PublicationRank[]):PublicationCandidateStage[]{
  const hitRow=(hit:CorpusQueryHit)=>({documentId:hit.candidate.documentId,documentVersion:canonical.get(key(hit.candidate))!.contentVersion,generation:hit.candidate.documentGeneration,chunkId:hit.candidate.logicalChunkId,score:hit.score});
  const denseRows=dense.filter(h=>eligible.has(key(h.candidate))).sort((a,b)=>b.score-a.score||a.candidate.documentId.localeCompare(b.candidate.documentId)||key(a.candidate).localeCompare(key(b.candidate)));
  const lexicalRows=lexical.filter(h=>eligible.has(key(h.candidate)));
  const result=[createPublicationCandidateStage('dense',strategy==='keyword'?'disabled':denseRows.length?'completed':'empty','cosine',denseRows.map(h=>({...hitRow(h),decision:policy.threshold?.stage==='dense'&&h.score<policy.threshold.value?'threshold':'retained'}))),
    createPublicationCandidateStage('lexical',strategy==='semantic'?'disabled':lexicalRows.length?'completed':'empty','bm25',lexicalRows.map(h=>({...hitRow(h),decision:'retained'}))),
    createPublicationCandidateStage('fusion',before.length?'completed':'empty',strategy==='semantic'?'cosine':strategy==='keyword'?'bm25':policy.fusion.mode,before.map(row=>({documentId:row.documentId,documentVersion:canonical.get(row.chunkId)!.contentVersion,generation:row.generation,chunkId:row.chunkId,score:row.score,decision:'retained'})))];
  const kept=new Set(after.map(r=>r.chunkId)),selected=new Set(selection.map(r=>r.chunkId));result.push(createPublicationCandidateStage('parent-dedup',before.length?'completed':'empty','retrieval',before.map(row=>({documentId:row.documentId,documentVersion:canonical.get(row.chunkId)!.contentVersion,generation:row.generation,chunkId:row.chunkId,score:row.score,decision:!kept.has(row.chunkId)?'parent-duplicate':selected.has(row.chunkId)?'retained':'top-k'}))));return result;
}
async function pinned<T>(input:CommonInput,view:CorpusCandidateView,signal:AbortSignal,body:(work:CorpusCandidateReaderWork)=>Promise<T>):Promise<T>{
  let known:CorpusQueryError|undefined;
  try{return await withCorpusCandidateReaderPin({store:input.store,scope:input.scope,view,signal},async work=>{
    try{return await body(work);}catch(error){if(isIssuedCorpusQueryError(error))known=error;throw error;}
  });}catch(error){if(known){
    // Preserve only the reader's issued, nonsecret reconciliation identity when
    // restoring our explicit budget/protocol code after its error redaction.
    if(error&&typeof error==='object'&&!types.isProxy(error)&&Object.getPrototypeOf(error)===CorpusCandidateError.prototype){
      const id=Object.getOwnPropertyDescriptor(error,'pinId'),pin=Object.getOwnPropertyDescriptor(error,'pin');
      if(id&&'value'in id&&typeof id.value==='string'&&/^[a-f0-9-]{36}$/.test(id.value))Object.defineProperty(known,'pinId',{value:id.value,enumerable:true,configurable:true});
      if(pin&&'value'in pin)Object.defineProperty(known,'pin',{value:pin.value,enumerable:false,configurable:true});
    }
    throw known;
  }throw error;}
}
async function settleProviderClose(work:CorpusCandidateReaderWork,port:CorpusRecallPort,signal:AbortSignal,bodyFailed:boolean){
 let failed=false,failure:unknown;
 try{await work.track(()=>port.assertResources(signal));}catch(error){failed=true;failure=error;}
 try{await work.track(()=>port.close());}catch(error){if(!failed)failure=error;failed=true;}
 // Cleanup failures still force an unknown pin through the tracked boundary.
 // Preserve the first query diagnostic instead of replacing it with a later
 // failed-state assertion; all original work has been drained either way.
 if(failed&&!bodyFailed)throw failure;
}
/** One current root, one full-vector pin, and only canonical candidates leave this function. */
export async function retrieveCorpusQuery(raw:CorpusQueryInput):Promise<CorpusQueryResult>{
  const input=capture(raw),r=request(input),clock=deadline(input.signal),signal=clock.signal;
  try{abort(signal);const view=await input.store.readView({scope:input.scope,actor:input.actor,trust:input.trust});if(!view)throw unavailable();abort(signal);input.onView?.(view);
    const recipe=parseCorpusCandidateRecipe(JSON.parse(view.recipeJson)),bounds=emptyBounds();
    return await pinned(input,view,signal,async work=>{
      const mask=await work.readFilterMask({metadataFilter:input.metadataFilter??[]});abort(signal);
      const filters=selectedFilters(input,mask,r.documentId??undefined);
      if(!filters.length)return {view,recipe,candidates:[],ranking:[],candidateStages:[],bounds,productionAuthorized:false};
      const proofs=await work.readResourceProofs(),resources=filters.map(f=>matchResource(proofs.resources,f));
      const denseFilters=filters.filter(f=>f.provider==='milvus'),lexicalFilters=filters.filter(f=>f.provider==='elasticsearch');
      if(denseFilters.length>LIMIT.shards||lexicalFilters.length>LIMIT.shards||resources.length>LIMIT.resources)throw protocol();
      const seen=new Map<string,string>(),canonical=new Map<string,CorpusVerifiedCandidate>();let opened=false,bodyFailed=false;
      try{opened=true;await work.track(()=>input.port.open(proofs,signal));abort(signal);
        let vector:number[]=[];if(r.strategy!=='keyword'){
          vector=providerCopy(await work.track(()=>input.embedding(recipe.embedding,r.query,signal)));
          if(!Array.isArray(vector)||vector.length!==recipe.embedding.dimension||vector.some(v=>typeof v!=='number'||!Number.isFinite(v)||!Number.isFinite(Math.fround(v)))||!vector.some(v=>Math.fround(v)!==0))throw protocol();
        }
        let depth=Math.max(16,r.strategy==='keyword'?r.policy.lexicalCandidateK:r.strategy==='semantic'?r.policy.denseCandidateK:Math.max(r.policy.denseCandidateK,r.policy.lexicalCandidateK),r.rankingLimit);
        for(let round=0;round<LIMIT.rounds;round++){
          abort(signal);bounds.rounds=round+1;
          const tasks:(()=>Promise<{provider:'milvus'|'elasticsearch';page:CorpusRecallPage;resources:CorpusQueryResourceProof[]}>)[]=[];
          if(r.strategy!=='keyword')for(const filter of denseFilters){const resource=matchResource(resources,filter);tasks.push(async()=>({provider:'milvus',resources:[resource],page:await input.port.dense({resource,filter,vector,limit:depth,signal})}));}
          if(r.strategy!=='semantic')tasks.push(async()=>({provider:'elasticsearch',resources:lexicalFilters.map(f=>matchResource(resources,f)),page:await input.port.lexical({resources:lexicalFilters.map(f=>matchResource(resources,f)),filters:lexicalFilters,query:r.query,limit:depth,signal})}));
          const responses=await concurrent(tasks,work,signal);abort(signal);
          const pages=responses.map(x=>({provider:x.provider,page:validatePage(x.page,x.provider,input,mask,x.resources,depth,bounds,seen)}));
          bounds.exhausted=pages.every(x=>laneExhausted(x.provider,x.page,r.strategy,r.policy));
          const dense=pages.filter(x=>x.provider==='milvus').flatMap(x=>x.page.hits),lexical=pages.filter(x=>x.provider==='elasticsearch').flatMap(x=>x.page.hits);
          const ranked=rank(dense,lexical,r.topK,r.strategy,r.policy),byId=new Map([...dense,...lexical].map(h=>[key(h.candidate),h]));
          let chosen:PublicationRank[]=[],eligible:PublicationRank[]=[];
          // Validate a bounded ranked prefix, refill after fileType/parent elimination.
          for(let at=0;at<ranked.ranking.length;){
            // A legal canonical row can approach the page's 1 MiB ceiling.
            // Reading one at a time avoids rejecting an otherwise affordable
            // query merely because several legal rows share a transport page.
            const next=at+1;
            const rawBatch=ranked.ranking.slice(at,next).map(row=>byId.get(row.chunkId)!).filter(hit=>!canonical.has(key(hit.candidate))),batch=rawBatch.map(hit=>hit.candidate);at=next;
            if(canonical.size+batch.length>LIMIT.canonicalCandidates)throw budget();
            if(batch.length){const safe=await work.readCandidates(batch);if(safe.length!==batch.length)throw protocol();
              bounds.canonicalBytes=canonicalBytes(work);if(bounds.canonicalBytes>LIMIT.canonicalBytes)throw budget();
              for(let i=0;i<safe.length;i++){const c=safe[i];if(!input.store.isVerifiedCandidate(c)||identity(c)!==identity(batch[i])||c.contentVersion!==rawBatch[i].header.contentVersion||c.trustLevel!==rawBatch[i].header.trustLevel||c.viewDigest!==view.viewDigest||!assertCorpusCandidateMaskHit({store:input.store,mask,candidate:c}))throw protocol();canonical.set(key(c),c);}
              bounds.canonicalCandidates=canonical.size;
            }
            eligible=ranked.ranking.filter(row=>{const c=canonical.get(row.chunkId);return c&&(!r.fileType||matchesDocumentSourceFileType(c.source??c.documentId,r.fileType));});
            chosen=parentSelection(input,view,eligible,canonical);
            if(chosen.length>=r.rankingLimit)break;
          }
          if(chosen.length<r.rankingLimit&&!ranked.poolExhausted)throw budget();
          if(chosen.length>=r.rankingLimit||bounds.exhausted){
            const ranking=chosen.slice(0,r.rankingLimit),accepted=new Set(eligible.map(row=>row.chunkId));
            return {view,recipe,ranking,candidates:ranking.map(row=>({candidate:canonical.get(row.chunkId)!,score:row.score,denseScore:row.stages?.denseScore??null,lexicalScore:row.stages?.lexicalScore??null,...(row.denseRank?{denseRank:row.denseRank}:{}),...(row.lexicalRank?{lexicalRank:row.lexicalRank}:{})})),
              candidateStages:diagnosticStages(dense,lexical,r.strategy,r.policy,accepted,canonical,eligible,chosen,ranking),bounds,productionAuthorized:false};
          }
          if(depth>=LIMIT.depth||round===LIMIT.rounds-1)throw budget();depth=Math.min(LIMIT.depth,depth*2);
        }throw budget();
      }catch(error){bodyFailed=true;throw error;}finally{if(opened)await settleProviderClose(work,input.port,signal,bodyFailed);}
    });
  }finally{clock.finish();}
}

/** Citation preview never reuses a released search pin and never embeds a query. */
export async function pointCorpusQuery(raw:CorpusQueryPointInput):Promise<CorpusQueryPointResult>{
  const input=capture(raw),documentId=scalarCopy(input.documentId),logicalChunkId=scalarCopy(input.logicalChunkId);
  if(typeof documentId!=='string'||!documentId||documentId!==documentId.trim()||Buffer.byteLength(documentId)>256||typeof logicalChunkId!=='string'||!/^pub:[a-f0-9]{64}$/.test(logicalChunkId))throw invalid();
  const clock=deadline(input.signal),signal=clock.signal;
  try{abort(signal);const view=await input.store.readView({scope:input.scope,actor:input.actor,trust:input.trust});if(!view)throw unavailable();abort(signal);input.onView?.(view);
    const recipe=parseCorpusCandidateRecipe(JSON.parse(view.recipeJson)),bounds=emptyBounds();
    return await pinned(input,view,signal,async work=>{
      const mask=await work.readFilterMask({metadataFilter:input.metadataFilter??[]}),filters=selectedFilters(input,mask,documentId);
      if(!filters.length)return {view,recipe,bounds,productionAuthorized:false};
      const proofs=await work.readResourceProofs(),filter=filters.find(f=>f.provider==='milvus')??filters[0],resource=matchResource(proofs.resources,filter);
      let opened=false,bodyFailed=false;try{opened=true;await work.track(()=>input.port.open(proofs,signal));abort(signal);
        const rawHit=await work.track(()=>input.port.point({resource,filter,logicalChunkId,signal}));abort(signal);
        if(!rawHit)return {view,recipe,bounds,productionAuthorized:false};
        const hit=validateHit(rawHit,resource.provider,input,mask,[resource],new Map());if(hit.candidate.logicalChunkId!==logicalChunkId||hit.candidate.documentId!==documentId)throw protocol();bounds.rawHits=1;
        const [candidate]=await work.readCandidates([hit.candidate]);bounds.canonicalBytes=canonicalBytes(work);bounds.canonicalCandidates=1;
        if(!input.store.isVerifiedCandidate(candidate)||candidate.viewDigest!==view.viewDigest||identity(candidate)!==identity(hit.candidate)||candidate.contentVersion!==hit.header.contentVersion||candidate.trustLevel!==hit.header.trustLevel||!assertCorpusCandidateMaskHit({store:input.store,mask,candidate}))throw protocol();
        if(bounds.canonicalBytes>LIMIT.canonicalBytes)throw budget();return {view,recipe,candidate,bounds,productionAuthorized:false};
      }catch(error){bodyFailed=true;throw error;}finally{if(opened)await settleProviderClose(work,input.port,signal,bodyFailed);}
    });
  }finally{clock.finish();}
}
