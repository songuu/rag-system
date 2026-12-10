import { randomUUID } from 'node:crypto';
import { PostgresQueryError, queryPostgres, type PostgresQueryClient } from '../postgres/client';
import type { RagRetrievalScope, RagTrustLevel } from '../security/retrieval-scope';
import { assertPublicationViewIssued, type PublicationView } from './publication-view';

export type PublicationResourceProvider = 'milvus' | 'elasticsearch';
export interface PublicationResourceIdentity { provider: PublicationResourceProvider; resourceName: string; resourceId: string }
export interface PublicationResourcePin {
  readonly pinId: string; readonly kind: 'reader' | 'backup' | 'publisher';
  readonly state: 'active' | 'released' | 'unknown'; readonly resourceCount: number;
  readonly physicalDeletionAuthorized: false;
}
export interface PublicationReferenceCandidate extends PublicationResourceIdentity {
  readonly backendId: string; readonly state: 'live' | 'gc_fenced'; readonly epoch: string;
  readonly rootCount: number; readonly activeRootCount: number; readonly retainedRootCount: number; readonly pinCount: number; readonly unknownWriterCount: number; readonly blockers: readonly string[];
}
export interface PublicationCleanupReferenceProof {
  readonly requestId: string; readonly tenantId: string; readonly corpusId: string; readonly documentId: string;
  readonly withdrawalRevision: string; readonly coverage: 'milvus-elasticsearch-only';
  readonly candidates: readonly PublicationReferenceCandidate[]; readonly expectedResourceCount: number;
  readonly blockers: readonly string[]; readonly activeRoots: number; readonly retainedRoots: number; readonly pins: number; readonly unknownWriters: number; readonly eligible: boolean; readonly originalsRetained: true;
  readonly physicalDeletionAuthorized: false; readonly proofId?: string; readonly fenced?: boolean;
}
export interface PublicationReferenceScope {
  tenantId: string; corpusId: string; enforceIsolation: boolean;
  allowedTrustLevels: readonly RagTrustLevel[]; documentId?: string;
}
export class PublicationResourceReferenceError extends Error {
  readonly code: string; readonly status: number; readonly pinId?: string;
  constructor(code: string, status: number, message: string, options: {cause?: unknown; pinId?: string} = {}) {
    super(message, {cause:options.cause}); this.name='PublicationResourceReferenceError';
    this.code=code; this.status=status; this.pinId=options.pinId;
  }
}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCOPE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TRUST=new Set<RagTrustLevel>(['trusted','reviewed','external','quarantined']);
const BLOCKERS=new Set(['withdrawal_revision_changed','resource_registry_incomplete','publication_pair_incomplete',
  'backend_identity_unverified','writer_drain_unproven','writer_events_after_drain','writer_provenance_changed','active_root_reference',
  'retained_root_reference','reader_pin','backup_pin','publisher_pin','unknown_pin','gc_fenced','resource_set_empty']);

/** These ports protect managed references. No method grants physical deletion permission. */
export class PostgresPublicationResourceReferences {
  private readonly client: PostgresQueryClient;
  constructor(client: PostgresQueryClient) {this.client=client;}

  async acquireReaderPin(input: {scope: PublicationReferenceScope; view: PublicationView; pinId?: string}): Promise<PublicationResourcePin> {
    const scope=checkedScope(input?.scope), pinId=uuid(input.pinId??randomUUID());
    assertPublicationViewIssued(input.view,scope);
    const documents=input.view.documents.map(document=>({documentId:document.documentId,generation:document.generation,
      revision:document.revision,manifestDigest:document.manifestDigest,resources:[
        {provider:'milvus',resourceName:document.collection,resourceId:document.collectionId},
        {provider:'elasticsearch',resourceName:document.indexName,resourceId:document.indexUuid}]}));
    return this.pin('rag_acquire_publication_reader_pin($1::uuid,$2,$3,$4::jsonb,$5::text[])',
      [pinId,scope.tenantId,scope.corpusId,JSON.stringify(documents),scope.allowedTrustLevels],pinId,'reader','active',new Set(documents.flatMap(d=>d.resources.map(r=>r.provider+':'+r.resourceId))).size);
  }
  async finishReaderPin(input: {scope: PublicationReferenceScope; pinId: string; outcome: 'settled'|'unknown'}): Promise<PublicationResourcePin> {
    const scope=checkedScope(input?.scope), pinId=uuid(input.pinId), settled=outcome(input.outcome);
    return this.pin('rag_finish_publication_reader_pin($1::uuid,$2,$3,$4::boolean)',
      [pinId,scope.tenantId,scope.corpusId,settled],pinId,'reader',settled?'released':'unknown');
  }
  async acquireBackupPin(input: {pinId?: string; resources: readonly PublicationResourceIdentity[]}): Promise<PublicationResourcePin> {
    const pinId=uuid(input.pinId??randomUUID()), resources=checkedVector(input.resources);
    return this.pin('rag_acquire_publication_backup_pin($1::uuid,$2::jsonb)',[pinId,JSON.stringify(resources)],pinId,'backup','active',resources.length);
  }
  async finishBackupPin(input: {pinId: string; outcome: 'settled'|'unknown'}): Promise<PublicationResourcePin> {
    const pinId=uuid(input.pinId), settled=outcome(input.outcome);
    return this.pin('rag_finish_publication_backup_pin($1::uuid,$2::boolean)',[pinId,settled],pinId,'backup',settled?'released':'unknown');
  }
  async inspectCleanupReferences(input: {scope: PublicationReferenceScope & {documentId: string}; requestId: string}): Promise<PublicationCleanupReferenceProof> {
    return this.proof(input,false);
  }
  /** Restricted coordinator operation. The resource fence still is not a G3 deletion permit. */
  async reserveGc(input: {scope: PublicationReferenceScope & {documentId: string}; requestId: string; proofId?: string}): Promise<PublicationCleanupReferenceProof> {
    return this.proof(input,true);
  }
  private async pin(expression: string, values: unknown[],pinId: string,kind: PublicationResourcePin['kind'],state: PublicationResourcePin['state'],expectedCount?:number): Promise<PublicationResourcePin> {
    try {
      const result=await queryPostgres<{result:unknown}>(this.client,'select public.'+expression+' as result',values,'protect publication resource references');
      if(result.rows.length!==1)throw new Error('Pin receipt cardinality differs.');
      const row=record(result.rows[0]?.result);
      if(row.pinId!==pinId||row.kind!==kind||row.state!==state||row.physicalDeletionAuthorized!==false)throw new Error('Pin receipt identity differs.');
      const resourceCount=count(row.resourceCount);
      if(resourceCount>4096||expectedCount!==undefined&&resourceCount!==expectedCount)throw new Error('Pin resource vector count differs.');
      return Object.freeze({pinId,kind,state,resourceCount,physicalDeletionAuthorized:false});
    }catch(cause){throw mapped(cause,pinId);}
  }
  private async proof(input: {scope:PublicationReferenceScope & {documentId:string};requestId:string;proofId?:string},reserve:boolean): Promise<PublicationCleanupReferenceProof> {
    const scope=checkedScope(input?.scope), documentId=text(input?.scope?.documentId,256), requestId=uuid(input.requestId);
    const values:unknown[]=[requestId,scope.tenantId,scope.corpusId,documentId,scope.allowedTrustLevels];
    const expression=reserve?'rag_reserve_publication_resource_gc($1::uuid,$2,$3,$4,$5::text[],$6::uuid)':'rag_inspect_publication_cleanup_references($1::uuid,$2,$3,$4,$5::text[])';
    if(reserve)values.push(uuid(input.proofId??randomUUID()));
    try {
      const result=await queryPostgres<{result:unknown}>(this.client,'select public.'+expression+' as result',values,'inspect publication cleanup references');
      if(result.rows.length!==1)throw new Error('Reference proof cardinality differs.');
      const row=record(result.rows[0]?.result);
      if(row.requestId!==requestId||row.tenantId!==scope.tenantId||row.corpusId!==scope.corpusId||row.documentId!==documentId
        ||row.coverage!=='milvus-elasticsearch-only'||row.originalsRetained!==true||row.physicalDeletionAuthorized!==false
        ||typeof row.eligible!=='boolean'||!Array.isArray(row.candidates)||row.candidates.length>4096)throw new Error('Reference proof identity differs.');
      const blockers=blockerList(row.blockers);
      const candidates=row.candidates.map(value=>{const item=record(value),identity=checkedResource(item);
        if(item.state!=='live'&&item.state!=='gc_fenced')throw new Error('Invalid resource state.');
        return Object.freeze({...identity,backendId:uuid(item.backendId),state:item.state,epoch:positive(item.epoch),
          rootCount:count(item.rootCount),activeRootCount:count(item.activeRootCount),retainedRootCount:count(item.retainedRootCount),pinCount:count(item.pinCount),unknownWriterCount:count(item.unknownWriterCount),blockers:blockerList(item.blockers)});});
      if(new Set(candidates.map(c=>[c.provider,c.backendId,c.resourceId].join(':'))).size!==candidates.length
        ||row.eligible&&(blockers.length>0||candidates.some(c=>c.blockers.length>0)))throw new Error('Reference proof blockers differ.');
      if(candidates.some(c=>c.rootCount!==c.activeRootCount+c.retainedRootCount||c.unknownWriterCount>1))throw new Error('Reference counts differ.');
      if(row.eligible&&(count(row.expectedResourceCount)!==candidates.length||candidates.length===0||count(row.activeRoots)>0||count(row.retainedRoots)>0||count(row.pins)>0||count(row.unknownWriters)>0||candidates.some(c=>c.rootCount>0||c.pinCount>0||c.unknownWriterCount>0)))throw new Error('Reference proof is not clear.');
      if(row.proofId!==undefined)uuid(row.proofId);
      if(row.fenced!==undefined&&typeof row.fenced!=='boolean')throw new Error('Invalid resource fence evidence.');
      return Object.freeze({requestId,tenantId:scope.tenantId,corpusId:scope.corpusId,documentId,withdrawalRevision:positive(row.withdrawalRevision),
        coverage:'milvus-elasticsearch-only',candidates:Object.freeze(candidates),expectedResourceCount:count(row.expectedResourceCount),
        blockers,activeRoots:count(row.activeRoots),retainedRoots:count(row.retainedRoots),pins:count(row.pins),unknownWriters:count(row.unknownWriters),eligible:row.eligible,originalsRetained:true,physicalDeletionAuthorized:false,
        ...(row.proofId!==undefined?{proofId:uuid(row.proofId)}:{}),...(row.fenced!==undefined?{fenced:row.fenced}:{})});
    }catch(cause){throw mapped(cause);}
  }
}
function checkedScope(input:PublicationReferenceScope):RagRetrievalScope {
  if(!input||input.enforceIsolation!==true||typeof input.tenantId!=='string'||typeof input.corpusId!=='string'
    ||!SCOPE.test(input.tenantId)||!SCOPE.test(input.corpusId)||!Array.isArray(input.allowedTrustLevels)
    ||input.allowedTrustLevels.length<1||input.allowedTrustLevels.length>4||input.allowedTrustLevels.some(value=>!TRUST.has(value))
    ||new Set(input.allowedTrustLevels).size!==input.allowedTrustLevels.length)throw invalid();
  return {tenantId:input.tenantId,corpusId:input.corpusId,enforceIsolation:true,allowedTrustLevels:[...input.allowedTrustLevels]};
}
function checkedVector(input:readonly PublicationResourceIdentity[]):PublicationResourceIdentity[] {
  if(!Array.isArray(input)||input.length>4096)throw invalid();
  const result:PublicationResourceIdentity[]=[],seen=new Map<string,string>();
  for(const value of input){const item=checkedResource(value),key=item.provider+':'+item.resourceId,existing=seen.get(key);if(existing&&existing!==item.resourceName)throw invalid();if(existing)continue;seen.set(key,item.resourceName);result.push(item);}
  return result;
}
function checkedResource(input:unknown):PublicationResourceIdentity {
  const value=record(input),provider=value.provider;
  if(provider!=='milvus'&&provider!=='elasticsearch')throw invalid();
  const resourceName=text(value.resourceName,255),resourceId=text(value.resourceId,128);
  if(!(provider==='milvus'?/^[A-Za-z_][A-Za-z0-9_]{0,254}$/:/^[a-z][a-z0-9_-]{0,254}$/).test(resourceName)
    ||!(provider==='milvus'?/^[1-9][0-9]{0,18}$/:/^[A-Za-z0-9_-]{1,128}$/).test(resourceId))throw invalid();
  return {provider,resourceName,resourceId};
}
function blockerList(input:unknown):readonly string[]{if(!Array.isArray(input)||input.some(v=>typeof v!=='string'||!BLOCKERS.has(v))||new Set(input).size!==input.length)throw new Error('Invalid reference blockers.');return Object.freeze([...input]);}
function outcome(value:unknown):boolean{if(value!=='settled'&&value!=='unknown')throw invalid();return value==='settled';}
function uuid(value:unknown):string{if(typeof value!=='string'||!UUID.test(value))throw invalid();return value.toLowerCase();}
function text(value:unknown,limit:number):string{if(typeof value!=='string'||!value||value!==value.trim()||value.length>limit||/[\u0000-\u001f\u007f]/.test(value))throw invalid();return value;}
function positive(value:unknown):string{if(typeof value!=='string'||!/^[1-9][0-9]{0,18}$/.test(value)||BigInt(value)>BigInt('9223372036854775807'))throw new Error('Invalid reference epoch.');return value;}
function count(value:unknown):number{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new Error('Invalid reference count.');return value;}
function record(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
function invalid(){return new PublicationResourceReferenceError('PUBLICATION_REFERENCE_INVALID',400,'Publication reference parameters are invalid.');}
function mapped(cause:unknown,pinId?:string):PublicationResourceReferenceError {
  if(cause instanceof PublicationResourceReferenceError)return new PublicationResourceReferenceError('PUBLICATION_REFERENCE_UNAVAILABLE',503,'Publication resource protection could not be verified.',{cause,pinId});
  const code=cause instanceof PostgresQueryError?cause.code:undefined;
  return new PublicationResourceReferenceError(code==='22023'?'PUBLICATION_REFERENCE_INVALID':code==='P0002'?'PUBLICATION_REFERENCE_NOT_FOUND':code==='P0001'||code==='23505'?'PUBLICATION_REFERENCE_CONFLICT':'PUBLICATION_REFERENCE_UNAVAILABLE',
    code==='22023'?400:code==='P0002'?404:code==='P0001'||code==='23505'?409:503,'Publication resource protection could not be verified.',{cause,pinId});
}
