import { bindLifecycleHttpRequest, lifecycleHttpRequestId, readLifecycleHttpRequestId } from './publication-lifecycle-http-ids';
import { getPostgresClient, queryPostgres, type PostgresQueryClient } from '../postgres/client';
import { assertIngestionAuthorized } from './ingestion-authorization';
import { PostgresPublicationLifecycleStore, PublicationLifecycleError, type PublicationLifecycleScope, type PublicationWithdrawalReceipt } from './publication-lifecycle';
import { PostgresPublicationReenableStore, type ReenableReceipt } from './publication-reenable';
import { PostgresPublicationResourceReferences, PublicationResourceReferenceError } from './publication-resource-references';
import { assertPublicationLifecyclePostgresCapability } from './publication-reader-capability';
import type { RagSecurityContext } from '../security/request-context';
import type { PublicationLifecycleHttpDependencies, LifecycleHttpReceipt } from './publication-lifecycle-http';

function withdrawalReceipt(value: Readonly<PublicationWithdrawalReceipt>): LifecycleHttpReceipt {
  return { requestId:value.requestId,documentId:value.documentId,action:value.action,
    expectedRevision:value.expectedRevision,revision:value.withdrawalRevision,state:'revoked',enabled:false,
    cleanupState:value.cleanupState,physicalDeletionAuthorized:false };
}
function reenableReceipt(value: Readonly<ReenableReceipt>): LifecycleHttpReceipt {
  return {requestId:value.requestId,documentId:value.documentId,action:'enable',expectedRevision:value.expectedRevision,
    revision:value.acceptedRevision,state:value.state,enabled:value.state==='published'&&value.currentlyEnabled===true,
    cleanupState:null,physicalDeletionAuthorized:false};
}

/** Construction is pure: request authentication must precede database admission. */
export function createPublicationLifecycleRuntimeDependencies(options: {env?: NodeJS.ProcessEnv;client?:PostgresQueryClient} = {}): PublicationLifecycleHttpDependencies {
  const env = options.env ?? process.env;
  return {env,async services(context: RagSecurityContext) {
    const client = options.client ?? getPostgresClient();
    if (!client) throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_UNAVAILABLE','Publication authority is unavailable.',503);
    await assertPublicationLifecyclePostgresCapability(client);
    const withdrawals = new PostgresPublicationLifecycleStore(client);
    const reenabling = new PostgresPublicationReenableStore(client,{env});
    const references = new PostgresPublicationResourceReferences(client);
    return {
      async withdraw(input) {
        if (!client.withTransaction) throw new PublicationLifecycleError('PUBLICATION_LIFECYCLE_UNAVAILABLE','Transactional publication authority is unavailable.',503);
        // Match ingestion handoff ordering: configuration fence, current ACL, head.
        // A slow browser body must not retain a capability revoked before mutation.
        return client.withTransaction('authorize publication withdrawal',async tx => {
          await queryPostgres(tx,'select public.rag_lock_knowledge_config($1,$2,false)',[context.tenantId,context.corpusId],'lock publication lifecycle configuration fence');
          await assertIngestionAuthorized({tenantId:context.tenantId,corpusId:context.corpusId,actorId:context.actorId,
            requestId:input.requestId,accessMode:context.accessMode,role:context.role,
            ...(context.apiCredentialId?{apiCredentialId:context.apiCredentialId}:{})},tx,{lock:true,env});
          const requestId=await bindLifecycleHttpRequest(tx,input.scope,input.requestId);
          const value=await new PostgresPublicationLifecycleStore(tx).requestWithdrawal({...input,requestId});
          return {...value,requestId:input.requestId};
        });
      },
      async reenable(input) {
        const requestId=await bindLifecycleHttpRequest(client,input.scope,input.requestId);
        return {...reenableReceipt(await reenabling.requestReenable({...input,requestId})),requestId:input.requestId};
      },
      async state(scope: PublicationLifecycleScope) {
        const value=await reenabling.state({scope});
        if(!value)return undefined;
        return {documentId:value.documentId,headRevision:value.headRevision,revoked:value.revoked,enabled:value.enabled,
          lifecycle:value.lifecycle,reenableRequestId:value.reenableRequestId?await readLifecycleHttpRequestId(client,scope,value.reenableRequestId):null,reenableState:value.reenableState};
      },
      async receipt(scope,requestId,action) {
        const internalId=lifecycleHttpRequestId(scope,requestId);
        if(action==='enable') {const value=await reenabling.readReenableRequest({scope,requestId:internalId});return value?{...reenableReceipt(value),requestId}:undefined;}
        const value=await withdrawals.readRequest({scope,requestId:internalId});
        return value&&value.action===action?{...withdrawalReceipt(value),requestId}:undefined;
      },
      async proof(scope,cleanupRequestId) {
        try {
          const value=await references.inspectCleanupReferences({scope,requestId:lifecycleHttpRequestId(scope,cleanupRequestId)});
          return {requestId:cleanupRequestId,documentId:value.documentId,coverage:'index-resources' as const,
            blockers:[...value.blockers],resources:value.candidates.map(resource=>({provider:resource.provider,
              resourceId:resource.resourceId,resourceName:resource.resourceName,state:resource.state,blockers:[...resource.blockers],
              activeRoots:resource.activeRootCount,retainedRoots:resource.retainedRootCount,pins:resource.pinCount,unknownWriters:resource.unknownWriterCount})),
            physicalDeletionAuthorized:false as const};
        } catch(error) {if(error instanceof PublicationResourceReferenceError&&error.status===404)return undefined;throw error;}
      },
    };
  }};
}
