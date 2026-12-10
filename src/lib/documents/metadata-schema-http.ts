import {resolveRagSecurityContext,RagSecurityError} from '../security/request-context';
import {resolveKnowledgeConfig,knowledgeConfigIdentity} from '../knowledge/config-resolver';
import {KnowledgeConfigError} from '../knowledge/config-store';
import {RequestValidationError} from '../security/request-validation';
import {parseMetadataSchema} from './metadata-form-contract';

interface Dependencies {authenticate?:typeof resolveRagSecurityContext;resolveKnowledge?:typeof resolveKnowledgeConfig;enabled?:()=>boolean}
const HEADERS={'Cache-Control':'no-store',Vary:'Cookie, Authorization, x-rag-workspace-id, x-rag-corpus-id'};
/** A query-authorized projection: model settings and default filter values stay on the server. */
export function createMetadataSchemaHandler(dependencies:Dependencies={}){
  return async(request:Request):Promise<Response>=>{
    const respond=(body:unknown,status=200)=>Response.json(body,{status,headers:HEADERS});
    if(request.method!=='GET')return new Response(null,{status:405,headers:{...HEADERS,Allow:'GET'}});
    try{
      const context=await(dependencies.authenticate??resolveRagSecurityContext)(request,{capability:'query'});
      if(new URL(request.url).search)throw new RequestValidationError('METADATA_SCHEMA_INVALID','Use the current authorized knowledge base.');
      if(!(dependencies.enabled??(()=>process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase()==='active'))())return respond({success:true,enabled:false});
      const scope={tenantId:context.tenantId,corpusId:context.corpusId};
      const knowledge=await(dependencies.resolveKnowledge??resolveKnowledgeConfig)(scope);
      const projection={success:true,enabled:true,scope,knowledgeConfig:knowledgeConfigIdentity(knowledge),
        fields:knowledge.config.metadata.fields,defaultFilterCount:knowledge.config.metadata.filter.length};
      parseMetadataSchema(projection);
      return respond(projection);
    }catch(error){
      if(error instanceof RagSecurityError)return respond({success:false,...error.toResponseBody()},error.status);
      if(error instanceof RequestValidationError||error instanceof KnowledgeConfigError)return respond({success:false,error:{code:error.code,message:error.message}},error.status);
      return respond({success:false,error:{code:'METADATA_SCHEMA_UNAVAILABLE',message:'元数据字段暂不可用，请刷新后重试。'}},503);
    }
  };
}
export const handleMetadataSchema=createMetadataSchemaHandler();
