import type {PostgresQueryClient} from '../postgres/client';
import type {RagSecurityContext} from '../security/request-context';
import {captureConfluencePageSelection,readConfluenceObservedPage,CONFLUENCE_LIMITS,type ConfluenceConnectorConfig} from './confluence-connector';
import {projectConfluencePage} from './confluence-content';
import {ConditionalSourceIngestionError,receiveConditionalSourceDocument,receiveConditionalSourceReplacement,receiveConditionalSourceReplacementWithWithdrawal,createPostgresConditionalSourceDependencies,
  type ConditionalSourceIngestionInput,type ConditionalSourceIngestionDependencies,type ConditionalSourceReplacementInput,type ConditionalSourceReplacementDependencies,type ConditionalSourceWithdrawalReplacementInput,type ConditionalSourceWithdrawalReplacementDependencies,type ConditionalSourceAdapter,type ConditionalSourceFailure} from './conditional-source-ingestion';

export type ConfluenceIngestionInput=ConditionalSourceIngestionInput;
export type ConfluenceReplacementInput=ConditionalSourceReplacementInput;
export type ConfluenceWithdrawalReplacementInput=ConditionalSourceWithdrawalReplacementInput;
export class ConfluenceIngestionError extends ConditionalSourceIngestionError{
  declare readonly code:`CONFLUENCE_INGESTION_${ConditionalSourceFailure}`;
  constructor(code:`CONFLUENCE_INGESTION_${ConditionalSourceFailure}`,requestId:string){super(code,requestId,'Confluence');this.name='ConfluenceIngestionError';}
}
function adapter(config:ConfluenceConnectorConfig):ConditionalSourceAdapter<'confluence-ingestion/v1'>{
  return {schemaVersion:'confluence-ingestion/v1',timeoutMs:CONFLUENCE_LIMITS.totalTimeoutMs,changedCode:'CONFLUENCE_OBSERVATION_CHANGED',
    error:(code,requestId)=>new ConfluenceIngestionError(`CONFLUENCE_INGESTION_${code}`,requestId),capture(observation,pageId){
      const selected=captureConfluencePageSelection(config,observation,pageId);
      return {observation:selected.observation,scope:selected.observation.source.scope,sourceKey:selected.page.pageId,format:'text',async read(options){
        const payload=await readConfluenceObservedPage(selected.config,selected.observation,selected.page.pageId,options);
        const projection=projectConfluencePage(selected.observation,payload);
        // T05 retains the generated, version-bound text, not the original ADF.
        return {bytes:Buffer.from(projection.text,'utf8'),filename:projection.filename,sourceDigest:projection.sourceDigest,observationDigest:projection.observationDigest,
          sourceBindingDigest:projection.bindingDigest,sourceByteHash:projection.textDigest,projection:Object.freeze({uploadedSource:'generated-adf-projection' as const,
            originalBodyRetained:false as const,profile:projection.profile,pageId:projection.pageId,spaceId:projection.spaceId,version:projection.version,
            originalBodyDigest:projection.originalBodyDigest,originalBodyBytes:selected.page.bodyBytes,projectionDigest:projection.projectionDigest,omissions:projection.omissions})};
      }};
    }};
}
export function receiveConfluenceObservedDocument(input:ConfluenceIngestionInput,context:RagSecurityContext,config:ConfluenceConnectorConfig,deps:ConditionalSourceIngestionDependencies,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveConditionalSourceDocument(input,context,deps,adapter(config),options);
}
export function createPostgresConfluenceIngestion(client:PostgresQueryClient){
  const deps=createPostgresConditionalSourceDependencies(client);
  return (input:ConfluenceIngestionInput,context:RagSecurityContext,config:ConfluenceConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={})=>receiveConfluenceObservedDocument(input,context,config,deps,options);
}
export function replaceConfluenceObservedDocument(input:ConfluenceReplacementInput,context:RagSecurityContext,config:ConfluenceConnectorConfig,deps:ConditionalSourceReplacementDependencies,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveConditionalSourceReplacement(input,context,deps,adapter(config),options);
}
export function createPostgresConfluenceReplacement(client:PostgresQueryClient){
  const deps=createPostgresConditionalSourceDependencies(client);
  return (input:ConfluenceReplacementInput,context:RagSecurityContext,config:ConfluenceConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={})=>replaceConfluenceObservedDocument(input,context,config,deps,options);
}
export function replaceConfluenceObservedDocumentWithWithdrawal(input:ConfluenceWithdrawalReplacementInput,context:RagSecurityContext,config:ConfluenceConnectorConfig,deps:ConditionalSourceWithdrawalReplacementDependencies,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveConditionalSourceReplacementWithWithdrawal(input,context,deps,adapter(config),options);
}
export function createPostgresConfluenceWithdrawalReplacement(client:PostgresQueryClient){
  const deps=createPostgresConditionalSourceDependencies(client);
  return (input:ConfluenceWithdrawalReplacementInput,context:RagSecurityContext,config:ConfluenceConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={})=>replaceConfluenceObservedDocumentWithWithdrawal(input,context,config,deps,options);
}
