/** Browser-safe JSON contract. Server callers additionally reject proxies and
 * enforce their canonical JSON budget before entering this pure projection. */
export interface BuiltinMetadataFilter {
  field:string;operator:'eq'|'in';value:string|number|boolean|null|Array<string|number|boolean|null>;
}
export const BUILTIN_METADATA_TYPES:Readonly<Record<string,'string'|'number'|'date'>>=Object.freeze({filename:'string',file_type:'string',uploaded_at:'date',page_number:'number'});
const RESERVED = new Set(['tenant_id','corpus_id','actor_id','document_id','tenant','corpus','actor','scope','trust_level','generation','revision',
  'api_key','apikey','base_url','password','secret','credential_ref','role','authorization','tenantid','corpusid','actorid','documentid',
  'trustlevel','document_metadata','constructor','prototype']);
export function isCustomMetadataFieldName(value:unknown):value is string {
  return typeof value==='string'&&value.length<=64&&/^[a-z][a-z0-9_]*$/.test(value)
    &&!Object.hasOwn(BUILTIN_METADATA_TYPES,value)&&!RESERVED.has(value);
}
const invalid=()=>new Error('Invalid builtin metadata filter.');

export type MetadataPrimitive=string|number|boolean|null;
export type MetadataType='string'|'number'|'boolean'|'date';
export interface MetadataFieldDefinition {name:string;type:MetadataType;required:boolean}
export function parseMetadataPrimitive(item:unknown,type?:MetadataType):MetadataPrimitive {
  if(item===null)return null;
  if(typeof item==='boolean'&&(type===undefined||type==='boolean'))return item;
  if(typeof item==='number'&&(type===undefined||type==='number')&&Number.isFinite(item)&&(!Number.isInteger(item)||Number.isSafeInteger(item)))return item;
  if(typeof item!=='string'||type==='number'||type==='boolean'||item.length>512||/[\u0000-\u001f\u007f]/.test(item))throw invalid();
  if(type==='date'&&(!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(item)
    ||!Number.isFinite(Date.parse(item))||new Date(item.slice(0,10)).toISOString().slice(0,10)!==item.slice(0,10)))throw invalid();
  return item;
}

export function parseBuiltinMetadataFilter(value:unknown):BuiltinMetadataFilter[] {
  return parseFilter(value,false);
}
/** Shape validation precedes authoritative checking against the frozen schema. */
export function parseUnresolvedMetadataFilter(value:unknown):BuiltinMetadataFilter[] {
  return parseFilter(value,true);
}
function parseFilter(value:unknown,allowCustom:boolean):BuiltinMetadataFilter[] {
  const result=dataArray(value,32).map(raw=>{
    if(!raw||typeof raw!=='object'||Array.isArray(raw))throw invalid();
    const descriptors=Object.getOwnPropertyDescriptors(raw);
    if(Object.keys(descriptors).sort().join(',')!=='field,operator,value'
      ||Object.values(descriptors).some(item=>!Object.hasOwn(item,'value')))throw invalid();
    const field=descriptors.field.value,operator=descriptors.operator.value;
    if(typeof field!=='string'||!Object.hasOwn(BUILTIN_METADATA_TYPES,field)&&!(allowCustom&&isCustomMetadataFieldName(field))||!['eq','in'].includes(operator))throw invalid();
    const checked=(item:unknown)=>parseMetadataPrimitive(item,Object.hasOwn(BUILTIN_METADATA_TYPES,field)?BUILTIN_METADATA_TYPES[field]:undefined);
    const selected=operator==='in'?dataArray(descriptors.value.value,64,true).map(checked):checked(descriptors.value.value);
    return {field,operator:operator as 'eq'|'in',value:selected};
  });
  if(new TextEncoder().encode(JSON.stringify(result)).byteLength>32*1024)throw invalid();
  return result;
}

function dataArray(value:unknown,max:number,nonempty=false):unknown[] {
  if(!Array.isArray(value)||value.length>max||nonempty&&!value.length)throw invalid();
  const descriptors=Object.getOwnPropertyDescriptors(value);
  if(Object.keys(descriptors).some(key=>key!=='length'&&!/^(0|[1-9][0-9]*)$/.test(key)))throw invalid();
  const result:unknown[]=[];
  for(let index=0;index<value.length;index++){
    const descriptor=descriptors[String(index)];
    if(!descriptor||!Object.hasOwn(descriptor,'value'))throw invalid();
    result.push(descriptor.value);
  }
  return result;
}
