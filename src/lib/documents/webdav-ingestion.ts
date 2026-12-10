import type {PostgresQueryClient} from '../postgres/client';
import type {RagSecurityContext} from '../security/request-context';
import {captureWebDavFileSelection,readWebDavObservedFile,type WebDavConnectorConfig} from './webdav-connector';
import {WEBDAV_PREPARATION_LIMITS} from './webdav-preparation';
import {ConditionalSourceIngestionError,receiveConditionalSourceDocument,receiveConditionalSourceReplacement,receiveConditionalSourceReplacementWithWithdrawal,createPostgresConditionalSourceDependencies,
  type ConditionalSourceIngestionInput,type ConditionalSourceIngestionDependencies,type ConditionalSourceReplacementInput,type ConditionalSourceReplacementDependencies,type ConditionalSourceWithdrawalReplacementInput,type ConditionalSourceWithdrawalReplacementDependencies,type ConditionalSourceAdapter,type ConditionalSourceFailure} from './conditional-source-ingestion';

export type WebDavIngestionInput=ConditionalSourceIngestionInput;
export type WebDavReplacementInput=ConditionalSourceReplacementInput;
export type WebDavWithdrawalReplacementInput=ConditionalSourceWithdrawalReplacementInput;
export class WebDavIngestionError extends ConditionalSourceIngestionError{
  declare readonly code:`WEBDAV_INGESTION_${ConditionalSourceFailure}`;
  constructor(code:`WEBDAV_INGESTION_${ConditionalSourceFailure}`,requestId:string){super(code,requestId,'WebDAV');this.name='WebDavIngestionError';}
}
function adapter(config:WebDavConnectorConfig):ConditionalSourceAdapter<'webdav-ingestion/v1'>{
  return {schemaVersion:'webdav-ingestion/v1',timeoutMs:WEBDAV_PREPARATION_LIMITS.timeoutMs,changedCode:'WEBDAV_DOCUMENT_CHANGED',
    error:(code,requestId)=>new WebDavIngestionError(`WEBDAV_INGESTION_${code}`,requestId),capture(observation,href){
      const selected=captureWebDavFileSelection(config,observation,[href]),file=selected.files[0];
      return {observation:selected.observation,scope:selected.observation.source.scope,sourceKey:file.entry.href,format:file.format,
        read:options=>readWebDavObservedFile(selected.config,selected.observation,file.entry.href,options)};
    }};
}
export function receiveWebDavObservedDocument(input:WebDavIngestionInput,context:RagSecurityContext,config:WebDavConnectorConfig,deps:ConditionalSourceIngestionDependencies,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveConditionalSourceDocument(input,context,deps,adapter(config),options);
}
export function createPostgresWebDavIngestion(client:PostgresQueryClient){
  const deps=createPostgresConditionalSourceDependencies(client);
  return (input:WebDavIngestionInput,context:RagSecurityContext,config:WebDavConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={})=>receiveWebDavObservedDocument(input,context,config,deps,options);
}
export function replaceWebDavObservedDocument(input:WebDavReplacementInput,context:RagSecurityContext,config:WebDavConnectorConfig,deps:ConditionalSourceReplacementDependencies,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveConditionalSourceReplacement(input,context,deps,adapter(config),options);
}
export function createPostgresWebDavReplacement(client:PostgresQueryClient){
  const deps=createPostgresConditionalSourceDependencies(client);
  return (input:WebDavReplacementInput,context:RagSecurityContext,config:WebDavConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={})=>replaceWebDavObservedDocument(input,context,config,deps,options);
}
export function replaceWebDavObservedDocumentWithWithdrawal(input:WebDavWithdrawalReplacementInput,context:RagSecurityContext,config:WebDavConnectorConfig,deps:ConditionalSourceWithdrawalReplacementDependencies,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  return receiveConditionalSourceReplacementWithWithdrawal(input,context,deps,adapter(config),options);
}
export function createPostgresWebDavWithdrawalReplacement(client:PostgresQueryClient){
  const deps=createPostgresConditionalSourceDependencies(client);
  return (input:WebDavWithdrawalReplacementInput,context:RagSecurityContext,config:WebDavConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={})=>replaceWebDavObservedDocumentWithWithdrawal(input,context,config,deps,options);
}
