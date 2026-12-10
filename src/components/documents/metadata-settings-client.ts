import {ragAuthFetch} from '../../lib/security/auth-client';
import {parseMetadataFields,parseDeclaredMetadataFilters,metadataTextValue} from '../../lib/documents/metadata-form-contract';
import {BUILTIN_METADATA_TYPES,type BuiltinMetadataFilter,type MetadataFieldDefinition,type MetadataPrimitive} from '../../lib/documents/metadata-filter-contract';
import {loadKnowledgeSettings,saveKnowledgeSettings,activateKnowledgeSettings,knowledgeSettingsEqual,
  type KnowledgeSettingsConfiguration as Configuration,type KnowledgeSettingsState,type KnowledgeSettingsSession} from './knowledge-settings-client';

export {ConfigMutationUnknownError,KnowledgeSettingsHttpError as MetadataSettingsHttpError} from './knowledge-settings-client';
export type MetadataSettingsState=KnowledgeSettingsState;
export type MetadataSettingsSession=KnowledgeSettingsSession;
export interface DefaultFilterDraft {field:string;operator:'eq'|'in';values:Array<{kind:'value'|'null';text:string}>}
export const metadataSettingsEqual=knowledgeSettingsEqual;
export const loadMetadataSettings=loadKnowledgeSettings;

/** The narrow metadata panel never activates unrelated configuration edits. */
export function metadataActivationBlocker(session:MetadataSettingsSession):string {
  const {active,draft,indexChange}=session.state;
  if(!draft)return '尚无已保存草稿。';
  if(!active)return '尚无已生效配置，请先在完整配置流程中完成初始化。';
  const withoutMetadata=(configuration:Configuration)=>Object.fromEntries(Object.entries(configuration).filter(([key])=>key!=='metadata'));
  if(!metadataSettingsEqual(withoutMetadata(active.configuration),withoutMetadata(draft.configuration)))return '草稿还包含解析、模型或其他设置变更，请在完整配置流程核对后激活。';
  if(indexChange!=='unchanged'||!metadataSettingsEqual(active.configuration.metadata.fields,draft.configuration.metadata.fields))return '字段定义变化需要重建索引；可保存草稿，完成重建前不会生效。';
  if(active.revision===draft.revision)return '当前草稿已经生效。';
  return '';
}
export async function saveMetadataSettings(session:MetadataSettingsSession,fields:readonly MetadataFieldDefinition[],filter:readonly BuiltinMetadataFilter[],fetcher:typeof fetch=ragAuthFetch,signal?:AbortSignal){
  const base=session.state.draft?.configuration??session.state.active?.configuration;if(!base)throw new Error('请先在完整配置流程中初始化知识库配置。');
  const selected=parseMetadataFields(fields),filters=parseDeclaredMetadataFilters(filter,selected);
  return saveKnowledgeSettings(session,{...base,metadata:{fields:selected,filter:filters}},fetcher,signal);
}
export async function activateMetadataSettings(session:MetadataSettingsSession,fetcher:typeof fetch=ragAuthFetch,signal?:AbortSignal){
  const blocked=metadataActivationBlocker(session);if(blocked)throw new Error(blocked);
  return activateKnowledgeSettings(session,fetcher,signal);
}
export function metadataFiltersToDraft(filters:readonly BuiltinMetadataFilter[]):DefaultFilterDraft[]{
  return filters.map(filter=>({field:filter.field,operator:filter.operator,values:(filter.operator==='in'?filter.value as MetadataPrimitive[]:[filter.value as MetadataPrimitive])
    .map(value=>({kind:value===null?'null':'value',text:value===null?'':String(value)}))}));
}
export function metadataFiltersFromDraft(fields:readonly MetadataFieldDefinition[],rows:readonly DefaultFilterDraft[]):BuiltinMetadataFilter[]{
  const definitions=[...Object.entries(BUILTIN_METADATA_TYPES).map(([name,type])=>({name,type,required:false})),...parseMetadataFields(fields)];
  return parseDeclaredMetadataFilters(rows.map(row=>{
    const field=definitions.find(field=>field.name===row.field);if(!field||row.operator==='eq'&&row.values.length!==1||!row.values.length||row.values.length>64)throw new Error('默认过滤的字段或值数量无效。');
    const values=row.values.map(value=>value.kind==='null'?null:metadataTextValue(value.text,field));
    return {field:row.field,operator:row.operator,value:row.operator==='eq'?values[0]:values};
  }),fields);
}
