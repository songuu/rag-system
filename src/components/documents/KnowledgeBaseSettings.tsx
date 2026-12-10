'use client';
import {useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react';
import type {MetadataSchema} from '../../lib/documents/metadata-form-contract';
import {loadKnowledgeSettings,initializeKnowledgeSettings,importLegacyKnowledgeSettings,saveKnowledgeSettings,activateKnowledgeSettings,
  knowledgeActivationBlocker,reconcileKnowledgeMutation,knowledgeSettingsEqual,ConfigMutationUnknownError,KnowledgeSettingsHttpError,
  type KnowledgeSettingsOperation,type KnowledgeSettingsSession} from './knowledge-settings-client';
import {knowledgeConfigurationDraft,buildKnowledgeConfiguration,knowledgePreparationBlocker,type KnowledgeSettingsDraft} from './knowledge-settings-form';
import styles from './KnowledgeBaseSettings.module.css';

interface Props {
  schema:MetadataSchema|null;
  disabled?:boolean;
  refreshKey?:number;
  fetcher?:typeof globalThis.fetch;
  onNavigationBlocked?:(blocked:boolean)=>void;
  onWritesLocked:(operation:KnowledgeSettingsOperation)=>void;
  onResolved:(message:string,refresh?:boolean)=>void;
}
type EnabledSchema=Extract<MetadataSchema,{enabled:true}>;
const record=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const visible=(value:unknown)=>typeof value==='string'||typeof value==='number'?String(value):'尚未准备';

export default function KnowledgeBaseSettings(props:Props) {
  const [visited,setVisited]=useState(false);
  return <section className={styles.panel} aria-label="知识库配置">
    <details onToggle={event=>{if(event.currentTarget.open)setVisited(true);}}>
      <summary><span className={styles.title}>知识库配置</span><span className={styles.subtitle}>初始化 · 草稿 · 激活</span></summary>
      {visited&&props.schema?.enabled?<KnowledgeSettingsEditor key={props.schema.key} {...props} schema={props.schema}/>
        :visited?<p className={styles.hint}>请先读取当前授权知识库的信息。</p>:null}
    </details>
  </section>;
}

function KnowledgeSettingsEditor({schema,disabled=false,refreshKey=0,fetcher,onNavigationBlocked,onWritesLocked,onResolved}:Props&{schema:EnabledSchema}) {
  const [session,setSession]=useState<KnowledgeSettingsSession|null>(null),[permission,setPermission]=useState(true);
  const [draft,setDraft]=useState<KnowledgeSettingsDraft|null>(null),[busy,setBusy]=useState<'read'|KnowledgeSettingsOperation|null>('read');
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[needsRefresh,setNeedsRefresh]=useState(false);
  const [unknown,setUnknown]=useState<ConfigMutationUnknownError|null>(null);
  const [loadedRefreshKey,setLoadedRefreshKey]=useState(refreshKey);
  const initialRefreshKey=useRef(refreshKey);
  const reading=useRef<AbortController|null>(null),writing=useRef<AbortController|null>(null),mounted=useRef(false),inFlight=useRef(false);
  const unknownRef=useRef<ConfigMutationUnknownError|null>(null);
  const callbacks=useRef({onWritesLocked,onResolved});
  useEffect(()=>{callbacks.current={onWritesLocked,onResolved};},[onWritesLocked,onResolved]);
  const base=(session?.state.draft??session?.state.active)?.configuration;
  let configuration:ReturnType<typeof buildKnowledgeConfiguration>|null=null,formError='';
  if(base&&draft)try{configuration=buildKnowledgeConfiguration(base,draft);}catch(error){formError=error instanceof Error?error.message:'配置参数无效。';}
  const dirty=!!base&&!!draft&&(!configuration||!knowledgeSettingsEqual(configuration,base));
  const navigationBlocked=dirty||unknown!==null||(busy!==null&&busy!=='read');
  useLayoutEffect(()=>{onNavigationBlocked?.(navigationBlocked);},[onNavigationBlocked,navigationBlocked]);
  useLayoutEffect(()=>()=>onNavigationBlocked?.(false),[onNavigationBlocked]);
  const install=useCallback((next:KnowledgeSettingsSession)=>{
    const configuration=(next.state.draft??next.state.active)?.configuration;
    const values=configuration?knowledgeConfigurationDraft(configuration):null;
    setSession(next);setDraft(values);
  },[]);
  const read=useCallback((requestRefreshKey:number)=>{
    reading.current?.abort();const controller=new AbortController();reading.current=controller;
    return loadKnowledgeSettings(schema,fetcher,controller.signal).then(next=>{
      if(!mounted.current||controller.signal.aborted||reading.current!==controller)return;
      if(!next){setPermission(false);return;}
      setPermission(true);
      const pending=unknownRef.current;
      if(pending) {
        const observed=reconcileKnowledgeMutation(next,pending);
        if(observed==='pending'){setError('当前版本尚未前进，操作结果仍未确认；请稍后重新读取，不要重复提交。');return;}
        install(next);unknownRef.current=null;setUnknown(null);setNeedsRefresh(false);setLoadedRefreshKey(requestRefreshKey);setError('');
        const message=observed==='expected'?'当前状态符合预期，请核对已保存配置。':'已读取后续版本，请核对操作结果。';
        setNotice(message);callbacks.current.onResolved(message,pending.operation==='activate');
      } else {
        install(next);setNeedsRefresh(false);setLoadedRefreshKey(requestRefreshKey);setError('');
        const active=next.state.active,known=schema.knowledgeConfig;
        if((active?.revision??null)!==known.revision||active&&(known.source!=='active'||active.configDigest!==known.configDigest||active.indexFingerprint!==known.indexFingerprint)) {
          callbacks.current.onResolved('生效配置已更新，请使用最新字段并重新生成预览。',true);
        }
      }
    }).catch(error=>{
      if(mounted.current&&!controller.signal.aborted&&reading.current===controller){setError(error instanceof Error?error.message:'读取配置失败，请稍后重试。');setNeedsRefresh(true);}
    }).finally(()=>{if(mounted.current&&!controller.signal.aborted&&reading.current===controller)setBusy(null);});
  // A key identifies the server-issued scope and active revision; callbacks do not restart reads.
  },[schema,install,fetcher]);
  useEffect(()=>{
    mounted.current=true;void read(initialRefreshKey.current);
    return()=>{mounted.current=false;reading.current?.abort();writing.current?.abort();};
  // Scope changes remount this editor. A peer's revision refresh must not abort its writes.
  },[read]);
  useEffect(()=>{
    if(loadedRefreshKey!==refreshKey&&!dirty&&!unknownRef.current)void read(refreshKey);
  },[refreshKey,loadedRefreshKey,dirty,read]);

  const stale=loadedRefreshKey!==refreshKey;
  const locked=disabled||busy!==null||unknown!==null||needsRefresh||stale;
  const blocker=session?knowledgeActivationBlocker(session)||(!base?'尚无已保存草稿。':knowledgePreparationBlocker(base)):'';
  const submit=async(operation:KnowledgeSettingsOperation)=>{
    if(inFlight.current||disabled||busy!==null||unknownRef.current||needsRefresh||stale||!session)return;
    if((operation==='initialize'||operation==='import')&&dirty){setError('请先保存草稿或读取最新状态，再初始化或导入配置。');return;}
    if(operation==='initialize'&&session.state.active)return;
    if(operation==='activate'&&(dirty||blocker)){setError(dirty?'请先保存当前编辑，再激活已保存配置。':blocker);return;}
    let selected=configuration;
    if(operation==='save') {
      if(!base||!draft)return;
      try{selected=buildKnowledgeConfiguration(base,draft);}catch(error){setError(error instanceof Error?error.message:'配置参数无效。');return;}
    }
    inFlight.current=true;const controller=new AbortController();writing.current=controller;setBusy(operation);setError('');setNotice('');
    let parentLocked=false;
    try {
      onNavigationBlocked?.(true);callbacks.current.onWritesLocked(operation);parentLocked=true;
      const next=operation==='initialize'?await initializeKnowledgeSettings(session,fetcher,controller.signal)
        :operation==='import'?await importLegacyKnowledgeSettings(session,fetcher,controller.signal)
          :operation==='save'?await saveKnowledgeSettings(session,selected!,fetcher,controller.signal)
            :await activateKnowledgeSettings(session,fetcher,controller.signal);
      if(!mounted.current||controller.signal.aborted||writing.current!==controller)return;
      install(next);setNeedsRefresh(false);
      const message=operation==='activate'?'配置已生效，请重新生成上传预览并使用最新设置检索。'
        :operation==='initialize'?'已按实例身份生成配置草稿，尚未生效。'
          :operation==='import'?'已导入实例现有配置为草稿，尚未生效。':'配置草稿已保存，尚未生效。';
      setNotice(message);callbacks.current.onResolved(message,operation==='activate');
    }catch(error){
      if(!mounted.current||controller.signal.aborted||writing.current!==controller)return;
      if(error instanceof ConfigMutationUnknownError){unknownRef.current=error;setUnknown(error);setError(error.message);}
      else {
        const message=error instanceof Error?error.message:'配置操作失败，请核对后重试。';setError(message);
        if(error instanceof KnowledgeSettingsHttpError&&error.code==='KNOWLEDGE_CONFIG_CONFLICT')setNeedsRefresh(true);
        if(parentLocked)callbacks.current.onResolved(message,operation==='activate');
      }
    }finally{inFlight.current=false;if(mounted.current&&!controller.signal.aborted&&writing.current===controller)setBusy(null);}
  };
  const refresh=()=>{setBusy('read');setError('');void read(refreshKey);};
  const update=(key:keyof KnowledgeSettingsDraft,value:string)=>setDraft(previous=>previous?{...previous,[key]:value}:null);
  if(!permission)return <div className={styles.body}><p className={styles.hint} role="status">仅知识库管理员可编辑配置。{unknown?'上次操作结果仍未确认，请恢复权限后再次读取。':''}</p>
    <button type="button" disabled={busy!==null||disabled} onClick={refresh}>读取最新状态</button></div>;
  const ingestion=record(base?.ingestion),embedding=record(base?.embedding),rerank=record(record(base?.retrieval).rerank);
  return <div className={styles.body} aria-busy={busy!==null}>
    <div className={styles.context}><div><span className={styles.eyebrow}>当前授权知识库</span><strong>{schema.scope.corpusId}</strong><span className={styles.workspace}>工作区 {schema.scope.tenantId}</span></div>
      <button type="button" disabled={busy!==null||disabled} onClick={refresh}>读取最新状态</button></div>
    <dl className={styles.revisions}><div><dt>已生效修订</dt><dd>{session?.state.active?.revision??'无'}</dd></div><div><dt>已保存草稿</dt><dd>{session?.state.draft?.revision??'无'}</dd></div><div><dt>当前版本</dt><dd>{session?.state.version??'读取中'}</dd></div></dl>
    {(error||stale)&&<p className={styles.error} role="alert">{error||'配置可能已更新，未保存编辑已保留；请读取最新状态后核对。'}</p>}{notice&&<p className={styles.notice} role="status">{notice}</p>}
    {session&&!session.state.active&&<div className={styles.initialization}>
      <h3>{base?'准备草稿身份':'尚无配置草稿'}</h3>
      <p>根据实例已准备的解析器与发布模型初始化草稿，保留已保存参数；此操作不会激活。模型身份尚未准备时，请联系模型管理员。</p>
      <div className={styles.actions}><button type="button" disabled={locked||dirty} onClick={()=>void submit('initialize')}>{busy==='initialize'?'正在初始化…':'初始化配置草稿'}</button>
        <button type="button" disabled={locked||dirty} onClick={()=>void submit('import')}>{busy==='import'?'正在导入…':'导入实例现有配置'}</button></div>
      <p className={styles.small}>导入会替换当前草稿。旧配置可能缺少模型版本，需要初始化身份后才能激活。</p>
    </div>}
    {base&&draft?<>
      <div className={styles.identities}><div><span>解析器</span><strong>{visible(ingestion.parser)}</strong><code title={visible(ingestion.parserRevision)}>{visible(ingestion.parserRevision)}</code></div>
        <div><span>嵌入模型</span><strong>{visible(embedding.model)}</strong><code title={visible(embedding.revision)}>{visible(embedding.revision)}</code></div></div>
      <p className={styles.hint}>模型身份、切分与字段定义变化需要重新核对索引。本面板保留这些设置；仅编辑检索和回答参数。</p>
      <form onSubmit={event=>{event.preventDefault();void submit('save');}}>
        <fieldset className={styles.fields} disabled={locked}><legend>检索设置</legend><div className={styles.grid}>
          <label>检索策略<select aria-label="检索策略" value={draft.strategy} onChange={event=>update('strategy',event.target.value)}><option value="hybrid">混合检索</option><option value="semantic">语义检索</option><option value="keyword">关键词检索</option></select></label>
          <label>最终片段上限<input aria-label="最终片段上限" type="number" min={1} max={50} step={1} value={draft.topK} onChange={event=>update('topK',event.target.value)}/></label>
          <label>向量候选数<input aria-label="向量候选数" type="number" min={1} max={100} step={1} value={draft.denseCandidateK} onChange={event=>update('denseCandidateK',event.target.value)}/></label>
          <label>关键词候选数<input aria-label="关键词候选数" type="number" min={1} max={100} step={1} value={draft.lexicalCandidateK} onChange={event=>update('lexicalCandidateK',event.target.value)}/></label>
          <label>阈值阶段<select aria-label="阈值阶段" value={draft.thresholdStage} onChange={event=>update('thresholdStage',event.target.value)}><option value="none">不设置阈值</option><option value="dense">向量余弦分数</option><option value="rerank" disabled={rerank.enabled!==true}>模型重排分数</option></select></label>
          <label>阶段阈值<input aria-label="阶段阈值" type="number" step="any" value={draft.thresholdValue} disabled={draft.thresholdStage==='none'} onChange={event=>update('thresholdValue',event.target.value)}/></label>
        </div><p className={styles.small}>候选数须不小于最终片段上限。语义检索使用向量候选，关键词检索使用关键词候选，混合检索融合两者。</p>
        <p className={styles.small}>重排：{rerank.enabled===true?`已启用 · ${visible(rerank.provider)} / ${visible(rerank.model)}`:'未启用'}。向量阈值与重排阈值使用不同分数。</p></fieldset>
        <fieldset className={styles.fields} disabled={locked}><legend>回答设置</legend><div className={styles.answerGrid}>
          <label>回答模型<input aria-label="回答模型" value={draft.answerModel} maxLength={256} autoComplete="off" onChange={event=>update('answerModel',event.target.value)}/></label>
          <label>上下文预算（Token）<input aria-label="上下文预算（Token）" type="number" min={512} max={32000} step={1} value={draft.contextTokenBudget} onChange={event=>update('contextTokenBudget',event.target.value)}/></label>
          <label>回答输出上限（Token）<input aria-label="回答输出上限（Token）" type="number" min={128} max={1024} step={1} value={draft.maxOutputTokens} onChange={event=>update('maxOutputTokens',event.target.value)}/></label>
        </div><p className={styles.small}>仅可使用实例允许的回答模型。回答在资料与引用核验后交付。</p></fieldset>
        {formError&&<p className={styles.error} role="alert">{formError}</p>}
        <div className={styles.actions}><button type="submit" disabled={locked||!dirty||!!formError}>{busy==='save'?'正在保存…':'保存配置草稿'}</button>
          <button type="button" disabled={locked||dirty||!!blocker} onClick={()=>void submit('activate')}>{busy==='activate'?'正在激活…':'激活已保存配置'}</button></div>
        <p className={styles.hint}>{dirty?'有未保存编辑，请先保存；读取最新状态会替换这些编辑。':blocker||'可激活已保存草稿。保存草稿不会改变当前生效配置。'}</p>
      </form>
    </>:session?null:<p className={styles.hint}>正在读取知识库配置…</p>}
  </div>;
}
