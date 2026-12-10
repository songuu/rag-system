import {BUILTIN_METADATA_TYPES,isCustomMetadataFieldName,parseMetadataPrimitive,parseUnresolvedMetadataFilter,
  type MetadataFieldDefinition,type MetadataPrimitive,type BuiltinMetadataFilter} from './metadata-filter-contract';

export type DocumentMetadataValues=Record<string,MetadataPrimitive>;
export type MetadataDraft=Record<string,{mode:'unset'|'null'|'value';text:string}>;
export interface MetadataFilterDraft {field:string;operator:'eq'|'in'|'null';text:string}
export type MetadataSchema=Readonly<{enabled:false}>|Readonly<{enabled:true;key:string;
  scope:Readonly<{tenantId:string;corpusId:string}>;
  knowledgeConfig:Readonly<{source:'active'|'legacy';revision:string|null;configDigest:string;indexFingerprint:string}>;
  fields:readonly Readonly<MetadataFieldDefinition>[];defaultFilterCount:number}>;
const invalid=()=>new Error('元数据字段或填写值无效，请检查类型、必填项和长度。');
function object(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();
  const descriptors=Object.getOwnPropertyDescriptors(value);
  if(Reflect.ownKeys(value).length!==Object.keys(descriptors).length||Object.values(descriptors).some(d=>!Object.hasOwn(d,'value')||!d.enumerable))throw invalid();
  return value as Record<string,unknown>;
}
export function parseMetadataFields(value:unknown):MetadataFieldDefinition[]{
  if(!Array.isArray(value)||value.length>32)throw invalid();
  const names=new Set<string>();
  return value.map(raw=>{
    const field=object(raw);
    if(Object.keys(field).sort().join(',')!=='name,required,type'||!isCustomMetadataFieldName(field.name)||names.has(field.name)
      ||typeof field.type!=='string'||!['string','number','boolean','date'].includes(field.type)||typeof field.required!=='boolean')throw invalid();
    names.add(field.name);return {name:field.name,type:field.type as MetadataFieldDefinition['type'],required:field.required};
  });
}
/** Server callers first canonicalize hostile input. This projection is also used by browser forms. */
export function parseDocumentMetadataValues(value:unknown,fields?:readonly MetadataFieldDefinition[]):DocumentMetadataValues {
  const input=object(value===undefined?{}:value),entries=Object.entries(input),schema=fields===undefined?undefined:parseMetadataFields(fields);
  if(entries.length>32)throw invalid();
  const result:DocumentMetadataValues={};
  for(const [name,value]of entries){
    if(!isCustomMetadataFieldName(name))throw invalid();
    const field=schema?.find(field=>field.name===name);
    if(schema&&!field)throw invalid();
    result[name]=parseMetadataPrimitive(value,field?.type);
  }
  for(const field of schema??[])if(field.required){
    const value=result[field.name];if(value===undefined||value===null||typeof value==='string'&&!value.trim())throw new Error(`请填写必填元数据：${field.name}`);
  }
  if(new TextEncoder().encode(JSON.stringify(result)).byteLength>4096)throw invalid();
  return result;
}
export function parseMetadataSchema(value:unknown):MetadataSchema {
  const body=object(value);if(body.success!==true||typeof body.enabled!=='boolean')throw invalid();
  if(!body.enabled)return Object.freeze({enabled:false});
  const scope=object(body.scope),identity=object(body.knowledgeConfig),fields=parseMetadataFields(body.fields);
  if(![scope.tenantId,scope.corpusId].every(v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v))
    ||typeof identity.source!=='string'||!['active','legacy'].includes(identity.source)
    ||(identity.source==='active'?typeof identity.revision!=='string'||!/^[1-9][0-9]{0,18}$/.test(identity.revision):identity.revision!==null)
    ||![identity.configDigest,identity.indexFingerprint].every(v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/.test(v))
    ||!Number.isInteger(body.defaultFilterCount)||Number(body.defaultFilterCount)<0||Number(body.defaultFilterCount)>32)throw invalid();
  const selectedScope=Object.freeze({tenantId:scope.tenantId as string,corpusId:scope.corpusId as string});
  const knowledgeConfig=Object.freeze({source:identity.source as 'active'|'legacy',revision:identity.revision as string|null,configDigest:identity.configDigest as string,indexFingerprint:identity.indexFingerprint as string});
  return Object.freeze({enabled:true,key:JSON.stringify([selectedScope,knowledgeConfig]),scope:selectedScope,knowledgeConfig,
    fields:Object.freeze(fields.map(field=>Object.freeze(field))),defaultFilterCount:Number(body.defaultFilterCount)});
}
export function metadataRequestHeaders(schema:MetadataSchema):Record<string,string>{
  return schema.enabled?{'x-rag-workspace-id':schema.scope.tenantId,'x-rag-corpus-id':schema.scope.corpusId,
    'x-rag-knowledge-config-revision':schema.knowledgeConfig.revision??'legacy'}:{};
}
export function metadataTextValue(text:string,field:MetadataFieldDefinition):MetadataPrimitive {
  let value:unknown=text;
  if(field.type==='number'){
    if(!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(text))throw new Error(`${field.name} 需要有效数字。`);
    value=Number(text);
  }
  if(field.type==='boolean'){
    if(!['true','false'].includes(text))throw new Error(`${field.name} 需要选择 true 或 false。`);value=text==='true';
  }
  try{return parseMetadataPrimitive(value,field.type);}catch{throw new Error(`${field.name} 的${field.type}值无效（日期需 YYYY-MM-DD 或带时区的时间）。`);}
}
export function metadataDraftValues(fields:readonly MetadataFieldDefinition[],draft:MetadataDraft):DocumentMetadataValues {
  const values:DocumentMetadataValues={};
  for(const field of fields){const item=draft[field.name];if(item&&item.mode!=='unset')values[field.name]=item.mode==='null'?null:metadataTextValue(item.text,field);}
  return parseDocumentMetadataValues(values,fields);
}
export function metadataFilterFields(schema:MetadataSchema):readonly MetadataFieldDefinition[]{
  return [...Object.entries(BUILTIN_METADATA_TYPES).map(([name,type])=>({name,type,required:false})),...(schema.enabled?schema.fields:[])];
}
export function metadataDraftFilters(schema:MetadataSchema,draft:readonly MetadataFilterDraft[]):BuiltinMetadataFilter[]{
  if(!schema.enabled||draft.length+schema.defaultFilterCount>32)throw new Error('元数据过滤条件与默认条件合计最多 32 项。');
  const fields=metadataFilterFields(schema);
  return parseUnresolvedMetadataFilter(draft.map(row=>{
    const field=fields.find(field=>field.name===row.field);if(!field)throw invalid();
    return {field:field.name,operator:row.operator==='in'?'in':'eq',value:row.operator==='null'?null:
      row.operator==='in'?row.text.split('\n').map(text=>metadataTextValue(text,field)):metadataTextValue(row.text,field)};
  }));
}

export function parseDeclaredMetadataFilters(value:unknown,fields:readonly MetadataFieldDefinition[]):BuiltinMetadataFilter[]{
  const types=new Map([...Object.entries(BUILTIN_METADATA_TYPES),...parseMetadataFields(fields).map(field=>[field.name,field.type] as const)]);
  return parseUnresolvedMetadataFilter(value).map(filter=>{
    const type=types.get(filter.field);if(!type)throw invalid();
    return {...filter,value:filter.operator==='in'?(filter.value as MetadataPrimitive[]).map(value=>parseMetadataPrimitive(value,type)):
      parseMetadataPrimitive(filter.value,type)};
  });
}
