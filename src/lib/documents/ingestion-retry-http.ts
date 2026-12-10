import type {ResolvedKnowledgeConfig} from '../knowledge/config-resolver';
import {RequestValidationError} from '../security/request-validation';
import type {IngestionScope,IngestionSubmitter} from './ingestion-job-store';
import {IngestionError} from './ingestion-job-store';
import {ingestionSource} from './ingestion-upload';
import {IngestionRetryError,ingestionRetryAcknowledgement,parseIngestionRetryIdentity,parseIngestionRetryQuery,
  type IngestionRetryStore} from './ingestion-retry';

type RetryContext=IngestionScope&IngestionSubmitter;
interface AcceptDependencies {
  store:Pick<IngestionRetryStore,'acceptRetry'>;
  resolveKnowledge:(scope:IngestionScope)=>Promise<ResolvedKnowledgeConfig>;
}

/** Project authority explicitly: request context can also contain private authentication metadata. */
function subject(context:RetryContext):RetryContext {
  return {tenantId:context.tenantId,corpusId:context.corpusId,actorId:context.actorId,
    accessMode:context.accessMode,role:context.role,...(context.apiCredentialId?{apiCredentialId:context.apiCredentialId}:{})};
}

function assertNotAborted(signal:AbortSignal){
  if(signal.aborted)throw new IngestionRetryError('INGESTION_RETRY_CANCELLED');
}

export async function acceptIngestionRetryRequest(request:Request,context:RetryContext,dependencies:AcceptDependencies){
  assertNotAborted(request.signal);
  const params=new URL(request.url).searchParams;
  if(params.getAll('action').length!==1||params.get('action')!=='retry'||[...params.keys()].some(key=>key!=='action')
    ||request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')throw new IngestionRetryError('INGESTION_RETRY_INVALID');
  let body:unknown;
  try {
    const chunks:Uint8Array[]=[];
    // The upload reader supplies cancellation, idle/total deadlines and byte/length validation.
    for await(const chunk of ingestionSource(request,1024))chunks.push(chunk);
    body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  }catch(cause){
    assertNotAborted(request.signal);
    if(cause instanceof IngestionError&&cause.code==='INGESTION_TOO_LARGE')throw new RequestValidationError('REQUEST_BODY_TOO_LARGE','Retry request body exceeds 1024 bytes.',413);
    if(cause instanceof IngestionError||cause instanceof SyntaxError||cause instanceof TypeError)throw new IngestionRetryError('INGESTION_RETRY_INVALID',{cause});
    throw cause;
  }
  const identity=parseIngestionRetryIdentity(body);
  const authority=subject(context);
  const knowledge=await dependencies.resolveKnowledge({tenantId:authority.tenantId,corpusId:authority.corpusId});
  assertNotAborted(request.signal);
  const receipt=await dependencies.store.acceptRetry({...authority,...identity,knowledge,signal:request.signal});
  return ingestionRetryAcknowledgement(receipt);
}

export async function readIngestionRetryRequest(params:URLSearchParams,context:RetryContext,
  dependencies:{store:Pick<IngestionRetryStore,'getRetry'>}){
  const identity=parseIngestionRetryQuery(params);
  // getRetry must authorize the parent even when no child link is visible yet.
  const receipt=await dependencies.store.getRetry({...subject(context),...identity});
  return receipt?ingestionRetryAcknowledgement(receipt):{success:true as const,status:'not_observed' as const,...identity,backendVerified:false as const};
}
