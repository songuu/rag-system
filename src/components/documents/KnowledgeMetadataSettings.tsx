'use client';
import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState} from 'react';
import {ragAuthFetch} from '@/lib/security/auth-client';
import type {MetadataSchema} from '@/lib/documents/metadata-form-contract';
import {BUILTIN_METADATA_TYPES,type MetadataFieldDefinition} from '@/lib/documents/metadata-filter-contract';
import {activateMetadataSettings,loadMetadataSettings,saveMetadataSettings,metadataActivationBlocker,metadataSettingsEqual,
  metadataFiltersFromDraft,metadataFiltersToDraft,ConfigMutationUnknownError,MetadataSettingsHttpError,type MetadataSettingsSession,type DefaultFilterDraft} from './metadata-settings-client';
import styles from './KnowledgeMetadataSettings.module.css';

interface Props {schema:MetadataSchema|null;disabled?:boolean;refreshKey?:number;fetcher?:typeof globalThis.fetch;onNavigationBlocked?:(blocked:boolean)=>void;onWritesLocked:(operation:'save'|'activate')=>void;onResolved:(message:string,refresh?:boolean)=>void}
export default function KnowledgeMetadataSettings(props:Props){
  const [visited,setVisited]=useState(false);
  return <section className={styles.panel} aria-label="知识库元数据设置">
    <details onToggle={event=>{if(event.currentTarget.open)setVisited(true);}}>
      <summary>知识库元数据设置 <span>字段 schema · 默认过滤</span></summary>
      {visited&&props.schema?.enabled?<MetadataSettingsEditor key={props.schema.key} {...props} schema={props.schema}/>
        :visited?<p className={styles.hint}>请先读取统一发布知识库的字段定义。</p>:null}
    </details>
  </section>;
}
function MetadataSettingsEditor({schema,disabled,refreshKey=0,fetcher=ragAuthFetch,onNavigationBlocked,onWritesLocked,onResolved}:Props&{schema:Extract<MetadataSchema,{enabled:true}>}){
  const id=useId(),[session,setSession]=useState<MetadataSettingsSession|null>(null),[permission,setPermission]=useState(true);
  const [fields,setFields]=useState<MetadataFieldDefinition[]>([]),[filters,setFilters]=useState<DefaultFilterDraft[]>([]);
  const [busy,setBusy]=useState<'read'|'save'|'activate'|null>('read'),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [unknown,setUnknown]=useState<ConfigMutationUnknownError|null>(null),unknownRef=useRef<ConfigMutationUnknownError|null>(null);
  const [needsRefresh,setNeedsRefresh]=useState(false);
  const reading=useRef<AbortController|null>(null),writing=useRef<AbortController|null>(null),inFlight=useRef(false);
  const install=useCallback((next:MetadataSettingsSession)=>{
    setSession(next);const metadata=(next.state.draft??next.state.active)?.configuration.metadata;
    setFields(metadata?metadata.fields.map(field=>({...field})):[]);setFilters(metadata?metadataFiltersToDraft(metadata.filter):[]);
  },[]);
  const read=useCallback(()=>{
    reading.current?.abort();const controller=new AbortController();reading.current=controller;
    return loadMetadataSettings(schema,fetcher,controller.signal).then(next=>{
      if(controller.signal.aborted)return;
      if(!next){setPermission(false);return;}
      setPermission(true);const pending=unknownRef.current;
      if(pending&&BigInt(next.state.version)<=BigInt(pending.expectedVersion)){
        setSession(next);setNotice('当前版本尚未前进，上次操作结果仍未知；请稍后再次读取。');return;
      }
      install(next);setError('');setNeedsRefresh(false);
      if(pending){unknownRef.current=null;setUnknown(null);setNotice('已读取后续版本，请核对当前草稿与生效修订。');}
      const changed=(next.state.active?.revision??null)!==schema.knowledgeConfig.revision;
      if(pending||changed)onResolved('已核对当前生效修订与草稿。',pending?.operation==='activate'||changed);
    }).catch(error=>{if(!controller.signal.aborted)setError(error instanceof Error&&error.name==='TimeoutError'?'读取设置超时，请重新读取。':error instanceof Error?error.message:'读取配置失败。');})
      .finally(()=>{if(!controller.signal.aborted)setBusy(null);});
  },[schema,install,onResolved,fetcher]);
  useEffect(()=>{void read();return()=>{reading.current?.abort();writing.current?.abort();};},[read]);
  const refresh=()=>{if(inFlight.current)return;setBusy('read');setError('');void read();};
  const base=(session?.state.draft??session?.state.active)?.configuration.metadata;
  const dirty=!!base&&(!metadataSettingsEqual(fields,base.fields)||!metadataSettingsEqual(filters,metadataFiltersToDraft(base.filter)));
  const navigationBlocked=dirty||unknown!==null||(busy!==null&&busy!=='read');
  useLayoutEffect(()=>{onNavigationBlocked?.(navigationBlocked);},[onNavigationBlocked,navigationBlocked]);
  useLayoutEffect(()=>()=>onNavigationBlocked?.(false),[onNavigationBlocked]);
  const lastRefresh=useRef(refreshKey);
  useEffect(()=>{
    if(lastRefresh.current===refreshKey)return;
    lastRefresh.current=refreshKey;
    if(dirty||unknownRef.current){setNeedsRefresh(true);setNotice('配置已由另一面板更新，未保存编辑已保留，请读取最新状态后核对。');}
    else{setBusy('read');void read();}
  },[refreshKey,dirty,read]);
  const blocker=session?metadataActivationBlocker(session):'';
  const locked=disabled||busy!==null||unknown!==null||needsRefresh;
  const submit=async(operation:'save'|'activate')=>{
    if(!session||inFlight.current||locked)return;
    if(operation==='activate'&&(dirty||blocker))return;
    inFlight.current=true;setError('');setNotice('');
    const controller=new AbortController();writing.current=controller;
    let writesLocked=false;
    try{
      // Validate all local input before declaring any mutation in flight.
      const selected=operation==='save'?metadataFiltersFromDraft(fields,filters):null;
      setBusy(operation);
      onNavigationBlocked?.(true);onWritesLocked(operation);writesLocked=true;
      const write:typeof fetch=fetcher;
      const next=operation==='save'?await saveMetadataSettings(session,fields,selected!,write,controller.signal):
        await activateMetadataSettings(session,write,controller.signal);
      if(controller.signal.aborted)return;
      install(next);setNotice(operation==='save'?'草稿已保存，尚未生效。':'元数据默认过滤已生效。');
      onResolved(operation==='save'?'草稿已保存，尚未生效。':'元数据配置已生效，上传字段已刷新；请重新生成预览。',operation==='activate');
    }catch(error){
      if(controller.signal.aborted)return;
      if(error instanceof ConfigMutationUnknownError){unknownRef.current=error;setUnknown(error);setError(error.message);}
      else{
        setError(error instanceof Error?error.message:'配置操作失败。');
        if(writesLocked)onResolved(error instanceof Error?error.message:'操作未受理，请核对最新配置。',operation==='activate');
        if(error instanceof MetadataSettingsHttpError&&error.code==='KNOWLEDGE_CONFIG_CONFLICT'){
          setNeedsRefresh(true);
        }
      }
    }finally{inFlight.current=false;if(!controller.signal.aborted)setBusy(null);}
  };
  if(!permission)return <p className={styles.hint} role="status">仅知识库管理员可编辑。{unknown?'上次操作结果仍未确认，请恢复权限后再次读取。':''}
    <button type="button" onClick={refresh}>重新读取</button></p>;
  return <div className={styles.body}>
    <div className={styles.status}><span>{session?`生效修订 ${session.state.active?.revision??'无'} · 草稿 ${session.state.draft?.revision??'无'} · 版本 ${session.state.version}`:'正在读取设置…'}</span>
      <button type="button" disabled={busy!==null||disabled} onClick={refresh}>读取最新状态</button></div>
    {error&&<p className={styles.error} role="alert">{error}</p>}{notice&&<p className={styles.notice} role="status">{notice}</p>}
    {!base?<p className={styles.hint}>暂无可编辑配置，请先在完整配置流程中初始化或导入草稿。</p>:<>
      <p className={styles.hint}>保存只更新草稿。字段名称、类型或必填规则变化需要重建索引；默认过滤始终与查询条件同时生效。</p>
      <form onSubmit={event=>{event.preventDefault();void submit('save');}}>
        <fieldset disabled={locked} className={styles.fields}>
          <legend>自定义字段</legend>
          {fields.map((field,index)=><div className={styles.fieldRow} key={index}>
            <label>字段名称 {index+1}<input aria-label={`字段名称 ${index+1}`} value={field.name} maxLength={64} placeholder="例如 department"
              onChange={event=>setFields(fields.map((item,i)=>i===index?{...item,name:event.target.value}:item))}/></label>
            <label>类型 {index+1}<select aria-label={`字段类型 ${index+1}`} value={field.type}
              onChange={event=>setFields(fields.map((item,i)=>i===index?{...item,type:event.target.value as MetadataFieldDefinition['type']}:item))}>
              <option value="string">字符串 string</option><option value="number">数字 number</option><option value="boolean">布尔 boolean</option><option value="date">日期 date</option>
            </select></label>
            <label className={styles.check}><input type="checkbox" aria-label={`字段必填 ${index+1}`} checked={field.required}
              onChange={event=>setFields(fields.map((item,i)=>i===index?{...item,required:event.target.checked}:item))}/>必填</label>
            <button type="button" aria-label={`移除字段 ${index+1}`} onClick={()=>setFields(fields.filter((_,i)=>i!==index))}>移除</button>
          </div>)}
          <button type="button" disabled={fields.length>=32} onClick={()=>setFields([...fields,{name:'',type:'string',required:false}])}>添加字段</button>
        </fieldset>
        <DefaultFilters id={id} fields={fields} rows={filters} onChange={setFilters} disabled={locked}/>
        <div className={styles.actions}>
          <button type="submit" disabled={locked||!dirty}>{busy==='save'?'保存中…':'保存元数据草稿'}</button>
          <button type="button" disabled={locked||dirty||!!blocker} onClick={()=>void submit('activate')}>{busy==='activate'?'激活中…':'激活已保存草稿'}</button>
        </div>
        <p className={styles.hint}>{dirty?'有未保存编辑，请先保存后核对草稿；读取最新状态会替换这些编辑。':blocker||'可激活已保存的默认过滤；将清除上传预览并刷新字段。'}</p>
      </form>
    </>}
  </div>;
}
function DefaultFilters({id,fields,rows,onChange,disabled}:{id:string;fields:MetadataFieldDefinition[];rows:DefaultFilterDraft[];onChange:(rows:DefaultFilterDraft[])=>void;disabled?:boolean}){
  const definitions=[...Object.entries(BUILTIN_METADATA_TYPES).map(([name,type])=>({name,type})),...fields];
  const update=(index:number,next:Partial<DefaultFilterDraft>)=>onChange(rows.map((row,i)=>i===index?{...row,...next}:row));
  return <fieldset className={styles.fields} disabled={disabled}><legend>默认过滤（全部同时满足）</legend>
    {rows.map((row,index)=>{
      const field=definitions.find(field=>field.name===row.field);
      return <div className={styles.filter} key={index}>
        <div className={styles.filterHead}>
          <label htmlFor={`${id}-${index}-field`}>条件 {index+1} 字段<select id={`${id}-${index}-field`} aria-label={`条件 ${index+1} 字段`} value={row.field}
            onChange={event=>update(index,{field:event.target.value,values:[{kind:'value',text:''}]})}>
            {!field&&<option value={row.field}>未定义字段 · {row.field}</option>}
            {definitions.map((field,i)=><option key={`${field.name}-${i}`} value={field.name}>{field.name} · {field.type}</option>)}
          </select></label>
          <label htmlFor={`${id}-${index}-op`}>条件 {index+1} 比较<select id={`${id}-${index}-op`} aria-label={`条件 ${index+1} 比较`} value={row.operator}
            onChange={event=>update(index,{operator:event.target.value as DefaultFilterDraft['operator'],values:event.target.value==='eq'?row.values.slice(0,1):row.values})}>
            <option value="eq">等于</option><option value="in">匹配任一值</option>
          </select></label><button type="button" aria-label={`移除默认条件 ${index+1}`} onClick={()=>onChange(rows.filter((_,i)=>i!==index))}>移除条件</button>
        </div>
        {row.values.map((value,valueIndex)=>{
          const change=(next:Partial<typeof value>)=>update(index,{values:row.values.map((item,i)=>i===valueIndex?{...item,...next}:item)});
          const inputId=`${id}-${index}-${valueIndex}`;
          return <div className={styles.valueRow} key={valueIndex}>
            <label htmlFor={inputId+'-kind'}>条件 {index+1} 值 {valueIndex+1} 类型<select id={inputId+'-kind'} aria-label={`条件 ${index+1} 值 ${valueIndex+1} 类型`} value={value.kind}
              onChange={event=>change({kind:event.target.value as 'value'|'null'})}><option value="value">填写值</option><option value="null">显式 null</option></select></label>
            <label htmlFor={inputId}>条件 {index+1} 值 {valueIndex+1}
              {field?.type==='boolean'?<select id={inputId} aria-label={`条件 ${index+1} 值 ${valueIndex+1}`} value={value.text} disabled={value.kind==='null'} onChange={event=>change({text:event.target.value})}>
                <option value="">请选择</option><option value="true">true</option><option value="false">false</option></select>:
                <input id={inputId} aria-label={`条件 ${index+1} 值 ${valueIndex+1}`} value={value.text} maxLength={512} disabled={value.kind==='null'} inputMode={field?.type==='number'?'decimal':undefined}
                  placeholder={field?.type==='date'?'YYYY-MM-DD 或带时区的时间':field?.type==='string'?'可填写空字符串':'按字段类型填写'} onChange={event=>change({text:event.target.value})}/>}
            </label>{row.operator==='in'&&<button type="button" disabled={row.values.length===1} aria-label={`移除条件 ${index+1} 的值 ${valueIndex+1}`}
              onClick={()=>update(index,{values:row.values.filter((_,i)=>i!==valueIndex)})}>移除值</button>}
          </div>;
        })}
        {row.operator==='in'&&<button type="button" disabled={row.values.length>=64} onClick={()=>update(index,{values:[...row.values,{kind:'value',text:''}]})}>添加候选值</button>}
      </div>;
    })}
    <button type="button" disabled={rows.length>=32} onClick={()=>onChange([...rows,{field:'filename',operator:'eq',values:[{kind:'value',text:''}]}])}>添加默认条件</button>
  </fieldset>;
}
