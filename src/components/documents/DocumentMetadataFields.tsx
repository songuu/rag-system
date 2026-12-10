'use client';
import {useId} from 'react';
import {metadataFilterFields,type MetadataSchema,type MetadataDraft,type MetadataFilterDraft} from '@/lib/documents/metadata-form-contract';
import styles from './DocumentMetadataFields.module.css';

interface SchemaStatusProps {schema:MetadataSchema|null;error:string;onRefresh:()=>void;disabled?:boolean}
export function MetadataSchemaStatus({schema,error,onRefresh,disabled}:SchemaStatusProps){
  return <div className={styles.status}>
    <span role={error?'alert':'status'}>{error||(!schema?'正在读取元数据字段…':schema.enabled?`当前知识库 · 配置 ${schema.knowledgeConfig.revision??'legacy'}`:'当前部署未启用自定义元数据')}</span>
    <button type="button" onClick={onRefresh} disabled={disabled}>刷新字段</button>
  </div>;
}
export function DocumentMetadataFields({schema,draft,onChange,disabled}: {schema:MetadataSchema;draft:MetadataDraft;onChange:(draft:MetadataDraft)=>void;disabled?:boolean}){
  const id=useId();
  if(!schema.enabled||!schema.fields.length)return null;
  return <fieldset className={styles.panel} disabled={disabled}>
    <legend>文档元数据</legend><p>与本次文档一起发布。修改字段值后需重新生成预览。</p>
    <div className={styles.grid}>{schema.fields.map(field=>{
      const item=draft[field.name]??{mode:field.required?'value':'unset',text:''};
      const update=(next:Partial<typeof item>)=>onChange({...draft,[field.name]:{...item,...next}});
      return <div className={styles.field} key={field.name}>
        <label htmlFor={`${id}-${field.name}`}>{field.name} <small>{field.type} · {field.required?'必填':'可选'}</small></label>
        {!field.required&&<select aria-label={`${field.name} 填写方式`} value={item.mode} onChange={e=>update({mode:e.target.value as typeof item.mode})}>
          <option value="unset">不填写</option><option value="value">填写值</option><option value="null">显式空值 null</option>
        </select>}
        {field.type==='boolean'?<select id={`${id}-${field.name}`} value={item.text} disabled={item.mode!=='value'} onChange={e=>update({text:e.target.value})}>
          <option value="">请选择</option><option value="true">true</option><option value="false">false</option>
        </select>:<input id={`${id}-${field.name}`} type="text" inputMode={field.type==='number'?'decimal':undefined}
          value={item.text} maxLength={512} disabled={item.mode!=='value'} placeholder={field.type==='date'?'YYYY-MM-DD 或带时区的时间':field.type==='number'?'输入数字':'输入字段值'}
          onChange={e=>update({text:e.target.value})}/>}
      </div>;
    })}</div>
  </fieldset>;
}
export function DocumentMetadataFilters({schema,draft,onChange,disabled}:{schema:MetadataSchema;draft:MetadataFilterDraft[];onChange:(draft:MetadataFilterDraft[])=>void;disabled?:boolean}){
  const id=useId();if(!schema.enabled)return null;
  const fields=metadataFilterFields(schema);
  const update=(index:number,next:Partial<MetadataFilterDraft>)=>onChange(draft.map((row,i)=>i===index?{...row,...next}:row));
  return <fieldset className={styles.panel} disabled={disabled}>
    <legend>元数据过滤</legend><p>各条件同时满足（AND）。服务端已有 {schema.defaultFilterCount} 项默认条件，始终保留。</p>
    {draft.map((row,index)=><div className={styles.filterRow} key={index}>
      <div className={styles.field}><label htmlFor={`${id}-${index}-field`}>字段 {index+1}</label>
        <select id={`${id}-${index}-field`} value={row.field} onChange={e=>update(index,{field:e.target.value,text:''})}>
          {fields.map(field=><option key={field.name} value={field.name}>{field.name} · {field.type}</option>)}
        </select></div>
      <div className={styles.field}><label htmlFor={`${id}-${index}-op`}>条件 {index+1}</label>
        <select id={`${id}-${index}-op`} value={row.operator} onChange={e=>update(index,{operator:e.target.value as MetadataFilterDraft['operator'],text:''})}>
          <option value="eq">等于</option><option value="in">匹配任一值</option><option value="null">等于显式 null</option>
        </select></div>
      <div className={styles.field}><label htmlFor={`${id}-${index}-value`}>值 {index+1}</label>
        {row.operator==='in'?<textarea id={`${id}-${index}-value`} rows={3} maxLength={32768} placeholder="每行一个值，最多 64 个" value={row.text} onChange={e=>update(index,{text:e.target.value})}/>
          :<input id={`${id}-${index}-value`} disabled={row.operator==='null'} maxLength={512} placeholder={row.operator==='null'?'匹配显式 null；缺失字段不命中':'按字段类型填写；布尔值为 true / false'} value={row.text} onChange={e=>update(index,{text:e.target.value})}/>}</div>
      <button type="button" className={styles.remove} aria-label={`移除过滤条件 ${index+1}`} onClick={()=>onChange(draft.filter((_,i)=>i!==index))}>移除</button>
    </div>)}
    <button type="button" onClick={()=>onChange([...draft,{field:fields[0].name,operator:'eq',text:''}])} disabled={draft.length+schema.defaultFilterCount>=32}>添加过滤条件</button>
  </fieldset>;
}
