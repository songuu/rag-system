import type {PostgresQueryClient} from '../postgres/client';
import type {RagSecurityContext} from '../security/request-context';
import {captureS3ObjectSelection,readS3ObservedObject,type S3ConnectorConfig} from './s3-connector';
import {S3_PREPARATION_LIMITS} from './s3-preparation';
import {ConditionalSourceIngestionError,receiveConditionalSourceDocument,receiveConditionalSourceReplacement,receiveConditionalSourceReplacementWithWithdrawal,createPostgresConditionalSourceDependencies,
  type ConditionalSourceIngestionInput,type ConditionalSourceIngestionDependencies,type ConditionalSourceReplacementInput,type ConditionalSourceReplacementDependencies,type ConditionalSourceWithdrawalReplacementInput,type ConditionalSourceWithdrawalReplacementDependencies,type ConditionalSourceAdapter,type ConditionalSourceFailure} from './conditional-source-ingestion';

export type S3IngestionInput=ConditionalSourceIngestionInput;
export type S3ReplacementInput=ConditionalSourceReplacementInput;
export type S3WithdrawalReplacementInput=ConditionalSourceWithdrawalReplacementInput;
export class S3IngestionError extends ConditionalSourceIngestionError{
  declare readonly code:`S3_INGESTION_${ConditionalSourceFailure}`;
  constructor(code:`S3_INGESTION_${ConditionalSourceFailure}`,requestId:string){super(code,requestId,'S3');this.name='S3IngestionError';}
}
function adapter(config:S3ConnectorConfig):ConditionalSourceAdapter<'s3-ingestion/v1'>{
  return {schemaVersion:'s3-ingestion/v1',timeoutMs:S3_PREPARATION_LIMITS.timeoutMs,changedCode:'S3_DOCUMENT_CHANGED',
    error:(code,requestId)=>new S3IngestionError(`S3_INGESTION_${code}`,requestId),capture(observation,key){
      const selected=captureS3ObjectSelection(config,observation,key);
      return {observation:selected.observation,scope:selected.observation.source.scope,sourceKey:selected.entry.key,format:selected.format,
        read:options=>readS3ObservedObject(selected.config,selected.observation,selected.entry.key,options)};
    }};
}
export function receiveS3ObservedDocument(input:S3IngestionInput,context:RagSecurityContext,config:S3ConnectorConfig,deps:ConditionalSourceIngestionDependencies,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveConditionalSourceDocument(input,context,deps,adapter(config),options);
}
export function createPostgresS3Ingestion(client:PostgresQueryClient){
  const deps=createPostgresConditionalSourceDependencies(client);
  return (input:S3IngestionInput,context:RagSecurityContext,config:S3ConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={})=>receiveS3ObservedDocument(input,context,config,deps,options);
}
export function replaceS3ObservedDocument(input:S3ReplacementInput,context:RagSecurityContext,config:S3ConnectorConfig,deps:ConditionalSourceReplacementDependencies,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveConditionalSourceReplacement(input,context,deps,adapter(config),options);
}
export function createPostgresS3Replacement(client:PostgresQueryClient){
  const deps=createPostgresConditionalSourceDependencies(client);
  return (input:S3ReplacementInput,context:RagSecurityContext,config:S3ConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={})=>replaceS3ObservedDocument(input,context,config,deps,options);
}
export function replaceS3ObservedDocumentWithWithdrawal(input:S3WithdrawalReplacementInput,context:RagSecurityContext,config:S3ConnectorConfig,deps:ConditionalSourceWithdrawalReplacementDependencies,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveConditionalSourceReplacementWithWithdrawal(input,context,deps,adapter(config),options);
}
export function createPostgresS3WithdrawalReplacement(client:PostgresQueryClient){
  const deps=createPostgresConditionalSourceDependencies(client);
  return (input:S3WithdrawalReplacementInput,context:RagSecurityContext,config:S3ConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={})=>replaceS3ObservedDocumentWithWithdrawal(input,context,config,deps,options);
}
