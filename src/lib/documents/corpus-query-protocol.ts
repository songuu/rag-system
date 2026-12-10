import type {CorpusCandidate,CorpusVerifiedCandidate,CorpusCandidateView,CorpusCandidateRecipe} from './corpus-candidate-read';
import type {CorpusCandidateCompiledMetadataFilter} from './corpus-candidate-filter-protocol';
import type {CorpusQueryResourceProof,CorpusQueryResourceProofs} from './corpus-query-resources';
import type {PublicationRank} from './publication-retrieval-policy';
import type {PublicationCandidateStage} from './publication-candidate-stages';
import type {RagTrustLevel} from '../security/retrieval-scope';

export interface CorpusQueryHit {candidate:CorpusCandidate;score:number;header:{contentVersion:string;trustLevel:RagTrustLevel}}
export interface CorpusRecallPage {hits:CorpusQueryHit[];total:number;exhausted:boolean}
/** Trusted server port. HTTP callers cannot supply clients or implementations. */
export interface CorpusRecallPort {
  open(proofs:CorpusQueryResourceProofs,signal:AbortSignal):Promise<void>;
  assertResources(signal:AbortSignal):Promise<void>;
  dense(input:{resource:CorpusQueryResourceProof;filter:CorpusCandidateCompiledMetadataFilter;vector:number[];limit:number;signal:AbortSignal}):Promise<CorpusRecallPage>;
  lexical(input:{resources:CorpusQueryResourceProof[];filters:CorpusCandidateCompiledMetadataFilter[];query:string;limit:number;signal:AbortSignal}):Promise<CorpusRecallPage>;
  point(input:{resource:CorpusQueryResourceProof;filter:CorpusCandidateCompiledMetadataFilter;logicalChunkId:string;signal:AbortSignal}):Promise<CorpusQueryHit|undefined>;
  close():Promise<void>;
}
export const CORPUS_QUERY_LIMITS=Object.freeze({shards:8,resources:16,topK:64,depth:64,rounds:3,concurrency:4,
  rawHits:1024,canonicalCandidates:256,canonicalBatch:64,canonicalBytes:4*1024*1024,
  responseBytes:2*1024*1024,responseTotalBytes:8*1024*1024,deadlineMs:30_000,queryBytes:8000});
export type CorpusQueryErrorCode='CORPUS_QUERY_INVALID'|'CORPUS_QUERY_BUDGET_EXCEEDED'|'CORPUS_QUERY_PROTOCOL_INVALID'|'CORPUS_QUERY_LEXICAL_PROFILE_UNAVAILABLE'|'CORPUS_QUERY_UNAVAILABLE';
const issuedErrors=new WeakSet<object>();
/** Messages and JSON deliberately exclude SDK errors, request bodies and secrets. */
export class CorpusQueryError extends Error {
  readonly code:CorpusQueryErrorCode;readonly status:number;readonly pinId?:string;
  constructor(code:CorpusQueryErrorCode){super('The shared corpus query could not be completed safely.');this.name='CorpusQueryError';this.code=code;
    this.status=code==='CORPUS_QUERY_INVALID'?400:code==='CORPUS_QUERY_LEXICAL_PROFILE_UNAVAILABLE'?422:code==='CORPUS_QUERY_PROTOCOL_INVALID'?409:503;issuedErrors.add(this);}
  toJSON(){return {name:this.name,code:this.code,status:this.status,message:this.message,...(this.pinId?{pinId:this.pinId}:{})};}
}
export function isIssuedCorpusQueryError(value:unknown):value is CorpusQueryError{return !!value&&typeof value==='object'&&issuedErrors.has(value);}
export interface CorpusQueryBounds {rounds:number;rawHits:number;canonicalCandidates:number;canonicalBytes:number;exhausted:boolean}
export interface CorpusQueryRankedCandidate {
  candidate:CorpusVerifiedCandidate;score:number;denseScore:number|null;lexicalScore:number|null;denseRank?:number;lexicalRank?:number;
}
export interface CorpusQueryResult {
  view:CorpusCandidateView;recipe:CorpusCandidateRecipe;candidates:CorpusQueryRankedCandidate[];ranking:PublicationRank[];
  candidateStages:PublicationCandidateStage[];bounds:CorpusQueryBounds;productionAuthorized:false;
}
export interface CorpusQueryPointResult {
  view:CorpusCandidateView;recipe:CorpusCandidateRecipe;candidate?:CorpusVerifiedCandidate;bounds:CorpusQueryBounds;productionAuthorized:false;
}
