import {createHash} from 'node:crypto';
import {getPostgresClient,queryPostgres} from '../postgres/client';
import type {RagSecurityContext} from '../security/request-context';
import type {RagEvidence} from '../rag/core/types';
import {CitationError,createCitationLocatorCodec} from '../rag/citations/locator-codec';
import {issueDocumentAnswerCitations,previewDocumentCitation,type DocumentCitationDependencies,type DocumentCitationIdentity} from '../rag/citations/document-citations';
import type {RagCitations,RagCitationPreview} from '../rag/citations/types';
import {selectCitationPageRegions} from '../rag/citations/page-regions';
import {parseChunkSourceMap} from './source-map-contract';
import {mapProcessedSelection} from './source-preprocessing';
import {getCorpusVerifiedCandidateDetails,type PostgresCorpusCandidateReaderStore,type CorpusCandidateView,type CorpusVerifiedCandidate} from './corpus-candidate-read';
import type {CorpusBuildEmbedding} from './corpus-build-protocol';

declare const issuedAuthority:unique symbol;
export interface IssuedCorpusAnswerAuthority {
  readonly [issuedAuthority]:true;
  readonly viewDigest:string;
  readonly embedding:CorpusBuildEmbedding;
  assertCurrent(signal?:AbortSignal):Promise<void>;
  issueCitations(input:{answer:string;servedEvidence:readonly RagEvidence[];security:RagSecurityContext;signal?:AbortSignal}):Promise<RagCitations>;
}
type CandidateDetails=ReturnType<typeof getCorpusVerifiedCandidateDetails>;
interface Entry {candidate:CorpusVerifiedCandidate;details:CandidateDetails}
interface State {
  view:CorpusCandidateView;security:RagSecurityContext;entries:Map<string,Entry>;
  embedding:CorpusBuildEmbedding;
  assertCurrent:(signal?:AbortSignal)=>Promise<void>;
}
const authorities=new WeakMap<object,State>();
const PDF_BYTES=8*1024*1024;

/** Issued candidates retain their canonical proof privately. Answer generation
 * may outlive its reader pin, so later fences re-read authority via the caller's
 * trusted current-view callback and never reuse the released provider pin. */
export function createCorpusAnswerAuthority(input:{store:PostgresCorpusCandidateReaderStore;view:CorpusCandidateView;
  candidates:readonly CorpusVerifiedCandidate[];security:RagSecurityContext;assertCurrent:(signal?:AbortSignal)=>Promise<void>}):IssuedCorpusAnswerAuthority {
  const state=stateFor(input);
  const authority={viewDigest:input.view.viewDigest,embedding:state.embedding,
    async assertCurrent(signal?:AbortSignal){await current(issuedState(this),signal);},
    async issueCitations(request:{answer:string;servedEvidence:readonly RagEvidence[];security:RagSecurityContext;signal?:AbortSignal}){
      const active=issuedState(this);
      if(!sameActor(active.security,request.security))throw new CitationError('RAG_CITATION_INVALID');
      const signal=deadline(request.signal);
      await current(active,signal);
      const result=await issueDocumentAnswerCitations({...request,signal,dependencies:dependencies(active,signal)});
      await current(active,signal);
      return result;
    },
  } as IssuedCorpusAnswerAuthority;
  authorities.set(authority,state);
  return Object.freeze(authority);
}

export async function previewCorpusDocumentCitation(input:{candidate?:CorpusVerifiedCandidate;view:CorpusCandidateView;
  store:PostgresCorpusCandidateReaderStore;security:RagSecurityContext;locator:string;
  assertCurrent:(signal?:AbortSignal)=>Promise<void>;signal?:AbortSignal}):Promise<RagCitationPreview> {
  // Decode and bind the token before freshness callbacks or source reads.
  const locator=createCitationLocatorCodec().decodeDocument(input.locator);
  if(locator.actorId!==input.security.actorId||locator.tenantId!==input.security.tenantId||locator.corpusId!==input.security.corpusId){
    throw new CitationError('RAG_CITATION_INVALID');
  }
  if(!input.candidate)throw unavailable();
  const state=stateFor({...input,candidates:[input.candidate]});
  const signal=deadline(input.signal);
  await current(state,signal);
  const result=await previewDocumentCitation({...input,signal,dependencies:dependencies(state,signal)});
  await current(state,signal);
  return result;
}

function stateFor(input:{store:PostgresCorpusCandidateReaderStore;view:CorpusCandidateView;candidates:readonly CorpusVerifiedCandidate[];
  security:RagSecurityContext;assertCurrent:(signal?:AbortSignal)=>Promise<void>}):State {
  try{
    if(input.security.accessMode!=='oidc'||input.security.role!=='owner'||!input.security.enforceIsolation
      ||input.security.tenantId!==input.view.tenantId||input.security.corpusId!==input.view.corpusId
      ||input.security.actorId!==input.view.actor.actorId||!Array.isArray(input.candidates)||input.candidates.length>256)throw unavailable();
    // getRecipe verifies the exact store-issued view even for an empty answer.
    const embedding=input.store.getRecipe(input.view).embedding;
    const entries=new Map<string,Entry>();
    for(const candidate of input.candidates){
      const details=getCorpusVerifiedCandidateDetails({store:input.store,view:input.view,candidate});
      if(candidate.tenantId!==input.view.tenantId||candidate.corpusId!==input.view.corpusId||candidate.viewDigest!==input.view.viewDigest
        ||candidate.rootId!==input.view.root.rootId||!input.view.trust.includes(candidate.trustLevel)
        ||details.member.documentId!==candidate.documentId||details.member.documentGeneration!==candidate.documentGeneration
        ||details.member.contentVersion!==candidate.contentVersion||candidate.chunkIndex>=details.member.chunkCount
        ||entries.has(candidate.logicalChunkId))throw unavailable();
      entries.set(candidate.logicalChunkId,{candidate,details});
    }
    return {view:input.view,security:Object.freeze({...input.security}),entries,embedding,assertCurrent:input.assertCurrent};
  }catch{throw unavailable();}
}
function issuedState(value:object):State {const state=authorities.get(value);if(!state)throw unavailable();return state;}
async function current(state:State,signal?:AbortSignal):Promise<void>{
  try{signal?.throwIfAborted();await state.assertCurrent(signal);signal?.throwIfAborted();}catch{throw unavailable();}
}
function sameActor(expected:RagSecurityContext,actual:RagSecurityContext):boolean {
  return expected.actorId===actual.actorId&&expected.tenantId===actual.tenantId&&expected.corpusId===actual.corpusId
    &&expected.accessMode===actual.accessMode&&expected.role===actual.role&&expected.enforceIsolation===actual.enforceIsolation
    &&expected.apiCredentialId===actual.apiCredentialId;
}
function matching(entry:Entry,identity:DocumentCitationIdentity,state:State):boolean {
  const c=entry.candidate;
  return identity.tenantId===state.view.tenantId&&identity.corpusId===state.view.corpusId&&identity.documentId===c.documentId
    &&identity.documentVersion===c.contentVersion&&identity.trustLevel===c.trustLevel&&c.trustLevel!=='quarantined';
}
function dependencies(state:State,signal:AbortSignal):DocumentCitationDependencies {
  return {
    async readAuthority(identity){
      signal.throwIfAborted();
      const entry=[...state.entries.values()].find(value=>matching(value,identity,state));
      if(!entry)return null;
      const {candidate,details:{member}}=entry;
      return {revision:[candidate.documentGeneration,member.headRevision,member.assetRevision].join(':'),chunkCount:member.chunkCount,
        source:candidate.filterMetadata.filename};
    },
    async readChunk(identity,authority,scope,chunkIndex){
      signal.throwIfAborted();
      const entry=state.entries.get(identity.chunkId);
      if(!entry||!matching(entry,identity,state)||scope.tenantId!==state.view.tenantId||scope.corpusId!==state.view.corpusId)return null;
      const {candidate:c,details:{member,metadata}}=entry;
      if(!scope.allowedTrustLevels.includes(c.trustLevel)||authority.revision!==[c.documentGeneration,member.headRevision,member.assetRevision].join(':')
        ||(chunkIndex!==undefined&&chunkIndex!==c.chunkIndex))return null;
      return {id:c.logicalChunkId,chunkIndex:c.chunkIndex,content:c.content,metadata,
        ...(c.startOffset===null?{}:{sourceStartOffset:c.startOffset}),...(c.page===null?{}:{page:c.page})};
    },
    async readPageImage(identity,chunk,selection){
      const entry=state.entries.get(chunk.id);
      if(!entry||!matching(entry,identity,state)||entry.candidate.filterMetadata.file_type!=='pdf'||chunk.sourceStartOffset===undefined)return;
      try{
        const c=entry.candidate,metadata=entry.details.metadata;
        let start=chunk.sourceStartOffset+selection.startOffset,end=chunk.sourceStartOffset+selection.endOffset;
        if(Object.hasOwn(metadata,'sourceMap')){
          const map=parseChunkSourceMap(metadata.sourceMap);
          if(map.processedEndOffset-map.processedStartOffset!==chunk.content.length||map.sourceStartOffset!==chunk.sourceStartOffset
            ||map.sourceStartOffset!==c.startOffset||map.sourceEndOffset!==c.endOffset||map.sourceStartOffset!==metadata.startOffset
            ||map.sourceEndOffset!==metadata.endOffset||map.originalTextHash!==metadata.sourceTextHash
            ||map.originalTextLength!==metadata.sourceTextLength||map.processedTextHash!==metadata.processedTextHash
            ||!Array.isArray(metadata.sourceRegions)||metadata.sourceRegions.length>64||metadata.sourceRegions.some(region=>!validRegion(region,map.originalTextLength)))return;
          const raw=mapProcessedSelection(map,selection.startOffset,selection.endOffset);start=raw.startOffset;end=raw.endOffset;
        }
        const regions=selectCitationPageRegions(metadata.sourceRegions,start,end),count=metadata.parsedPageCount;
        if(!regions||!Number.isSafeInteger(count)||Number(count)<1||Number(count)>100)return;
        await current(state,signal);
        const db=getPostgresClient();if(!db)return;
        const m=entry.details.member;
        if(BigInt(m.sourceBytes)<BigInt(1)||BigInt(m.sourceBytes)>BigInt(PDF_BYTES))return;
        // The SECURITY DEFINER source function verifies the manifest's raw and
        // identity digests. Return no large identity bytes to the application.
        const result=await queryPostgres<{source_bytes:Buffer;raw_digest:string;identity_digest:string}>(db,
          `select source_bytes,'sha256:'||encode(sha256(source_bytes),'hex') as raw_digest,
            'sha256:'||encode(sha256(source_identity_bytes),'hex') as identity_digest
           from public.rag_read_publication_source($1,$2,$3,$4::bigint,$5::bigint,$6::uuid,$7,$8::text[],$9)
           where octet_length(source_bytes) between 1 and ${PDF_BYTES}`,
          [state.view.tenantId,state.view.corpusId,c.documentId,m.documentGeneration,m.headRevision,m.assetId,m.assetRevision,[...state.view.trust],m.manifestDigest],
          'read authorized shared corpus citation source');
        signal.throwIfAborted();
        if(result.rows.length!==1)return;
        const row=result.rows[0];
        if(!Buffer.isBuffer(row.source_bytes)||row.source_bytes.length<1||row.source_bytes.length>PDF_BYTES
          ||hash(row.source_bytes)!==row.raw_digest||row.identity_digest!==c.contentVersion
          ||row.source_bytes.subarray(0,5).toString('ascii')!=='%PDF-')return;
        await current(state,signal);
        const {renderCitationPageImage}=await import('../rag/citations/page-image');
        return await renderCitationPageImage(row.source_bytes,Number(count),regions,signal);
      }catch{signal.throwIfAborted();return;}
    },
  };
}
function validRegion(value:unknown,length:number):boolean {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const region=value as Record<string,unknown>;
  return Number.isSafeInteger(region.startOffset)&&Number(region.startOffset)>=0&&Number.isSafeInteger(region.endOffset)
    &&Number(region.endOffset)>Number(region.startOffset)&&Number(region.endOffset)<=length;
}
function deadline(signal?:AbortSignal):AbortSignal {return AbortSignal.any([AbortSignal.timeout(30_000),...(signal?[signal]:[])]);}
function hash(value:string|Uint8Array):string {return 'sha256:'+createHash('sha256').update(value).digest('hex');}
function unavailable():CitationError{return new CitationError('RAG_CITATION_SOURCE_UNAVAILABLE');}
