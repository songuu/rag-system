import { createHash } from 'node:crypto';
import { PostgresQueryError, queryPostgres, type PostgresQueryClient } from '../postgres/client';
import { PublicationLifecycleError, type PublicationLifecycleScope } from './publication-lifecycle';

export function lifecycleHttpRequestId(scope: PublicationLifecycleScope, publicId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(publicId)
    || [scope.tenantId,scope.corpusId,scope.documentId].some(value=>!value||/[\u0000-\u001f\u007f]/.test(value)))
    throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_INVALID','Invalid lifecycle request identity.',400);
  const bytes=createHash('sha256').update(['rag-lifecycle-http/v1',scope.tenantId,scope.corpusId,scope.documentId,publicId.toLowerCase()].join('\x1f'),'utf8').digest().subarray(0,16);
  bytes[6]=(bytes[6]&15)|128; bytes[8]=(bytes[8]&63)|128;
  const hex=bytes.toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

export async function bindLifecycleHttpRequest(client: PostgresQueryClient,scope: PublicationLifecycleScope,publicId: string): Promise<string> {
  const expected=lifecycleHttpRequestId(scope,publicId);
  let result;
  try { result=await queryPostgres<{id:string}>(client,'select public.rag_bind_publication_lifecycle_http_request($1::uuid,$2,$3,$4,$5::text[]) as id',
    [publicId,scope.tenantId,scope.corpusId,scope.documentId,[...scope.allowedTrustLevels]],'bind scoped lifecycle HTTP request'); }
  catch(cause) {
    if(cause instanceof PostgresQueryError&&cause.code==='P0002')throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_NOT_FOUND','Publication document is unavailable in the authorized scope.',404);
    if(cause instanceof PostgresQueryError&&cause.code==='22023')throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_INVALID','Invalid lifecycle request identity.',400);
    throw cause;
  }
  if(result.rows.length!==1||result.rows[0].id!==expected)throw new Error('Scoped lifecycle request binding is unavailable.');
  return expected;
}

export async function readLifecycleHttpRequestId(client: PostgresQueryClient,scope: PublicationLifecycleScope,internalId: string): Promise<string|null> {
  const result=await queryPostgres<{id:string|null}>(client,'select public.rag_read_publication_lifecycle_http_request_id($1,$2,$3,$4::uuid,$5::text[]) as id',
    [scope.tenantId,scope.corpusId,scope.documentId,internalId,[...scope.allowedTrustLevels]],'read scoped lifecycle HTTP request');
  if(result.rows.length!==1)throw new Error('Scoped lifecycle request binding is unavailable.');
  const value=result.rows[0].id;
  if(value!==null&&lifecycleHttpRequestId(scope,value)!==internalId)throw new Error('Scoped lifecycle request binding is invalid.');
  return value;
}
