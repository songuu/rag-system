'use client';
import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {createKnowledgeWorkspaceFetch,loadKnowledgeWorkspaceDirectory,selectKnowledgeWorkspace,
  type KnowledgeWorkspaceDirectory,type KnowledgeWorkspaceSelection} from '../../lib/security/knowledge-workspace-client';
import {createScopedPublicationStorage,publicationStorageEventMatches,type PublicationStorage} from './publication-storage';
import {KnowledgeWorkspaceContext,knowledgeWorkspaceHref,type KnowledgeWorkspaceRuntime} from './knowledge-workspace-context';
import styles from './KnowledgeWorkspaceShell.module.css';

interface View {selection:KnowledgeWorkspaceSelection;allowInitialFilters:boolean;epoch:number}
const roleLabel={viewer:'只读',member:'成员',admin:'管理员',owner:'所有者'};
function memoryStorage():PublicationStorage{
  const values=new Map<string,string>();
  return {get length(){return values.size;},key:index=>[...values.keys()][index]??null,getItem:key=>values.get(key)??null,
    setItem:(key,value)=>{values.set(key,value);},removeItem:key=>{values.delete(key);}};
}
const browserStorage:PublicationStorage={
  get length(){return window.localStorage.length;},key:index=>window.localStorage.key(index),getItem:key=>window.localStorage.getItem(key),
  setItem:(key,value)=>window.localStorage.setItem(key,value),removeItem:key=>window.localStorage.removeItem(key),
};
function urlScope(){
  const params=new URL(window.location.href).searchParams;
  const tenants=params.getAll('workspaceId'),corpora=params.getAll('corpusId');
  if(!tenants.length&&!corpora.length)return null;
  if(tenants.length!==1||corpora.length!==1||!tenants[0]||!corpora[0])throw new Error('链接中的知识库选择无效，请重新选择。');
  return {tenantId:tenants[0],corpusId:corpora[0]};
}
function ScopedWorkspace({view,children,onInvalidated,setNavigationBlocker,isNavigationBlocked}: {
  view:View;children:ReactNode;onInvalidated:(epoch:number)=>void;
  setNavigationBlocker:KnowledgeWorkspaceRuntime['setNavigationBlocker'];isNavigationBlocked:()=>boolean;
}){
  const {selection}=view;
  // Create a fresh AbortController per mount lifecycle so React Strict Mode's
  // simulated unmount/remount does not leave runtime.fetcher permanently aborted.
  const lifecycle=useRef<AbortController|null>(null);
  useLayoutEffect(()=>{
    const controller=new AbortController();
    lifecycle.current=controller;
    return()=>{
      controller.abort();
      if(lifecycle.current===controller)lifecycle.current=null;
    };
  },[]);
  const invalidateCurrent=useCallback(()=>onInvalidated(view.epoch),[onInvalidated,view.epoch]);
  const runtime=useMemo<KnowledgeWorkspaceRuntime>(()=>{
    const identity=selection.mode==='oidc'&&selection.principalId&&selection.tenantId&&selection.corpusId
      ?{principalId:selection.principalId,tenantId:selection.tenantId,corpusId:selection.corpusId}:null;
    // Fixed-instance mode has no browser principal proof. Its records remain
    // in this mounted workspace instead of inheriting an unowned disk cache.
    const storage=identity&&selection.role!=='viewer'?createScopedPublicationStorage(browserStorage,identity):memoryStorage();
    const scopedFetch=createKnowledgeWorkspaceFetch(selection,{origin:window.location.origin,
      fetcher:(input,init)=>globalThis.fetch(input,init),onInvalidated:invalidateCurrent});
    const fetcher:typeof fetch=(input,init)=>{
      const active=lifecycle.current;
      if(!active||active.signal.aborted){
        return Promise.reject(active?.signal.reason??new DOMException('知识库工作区已卸载。','AbortError'));
      }
      const callerSignal=init?.signal??(typeof Request!=='undefined'&&input instanceof Request?input.signal:undefined);
      const signal=callerSignal?AbortSignal.any([active.signal,callerSignal]):active.signal;
      return scopedFetch(input,{...init,signal});
    };
    return {selection,storage,fetcher,
      storageEventMatches:key=>identity?publicationStorageEventMatches(identity,key):false,
      href:path=>knowledgeWorkspaceHref(path,selection),allowInitialFilters:view.allowInitialFilters,
      setNavigationBlocker,isNavigationBlocked};
  },[selection,invalidateCurrent,view.allowInitialFilters,setNavigationBlocker,isNavigationBlocked]);
  return <KnowledgeWorkspaceContext.Provider value={runtime}>{children}</KnowledgeWorkspaceContext.Provider>;
}

export default function KnowledgeWorkspaceShell({children,navigation}:{children:ReactNode;navigation?:ReactNode}){
  const [directory,setDirectory]=useState<KnowledgeWorkspaceDirectory|null>(null),[view,setView]=useState<View|null>(null);
  const [checking,setChecking]=useState(true),[error,setError]=useState(''),[notice,setNotice]=useState(''),[blocked,setBlocked]=useState(false);
  const selected=useRef<View|null>(null),initialized=useRef(false),epoch=useRef(0),request=useRef<AbortController|null>(null);
  const guards=useRef(new Set<symbol>());
  const clearGuards=useCallback(()=>{guards.current.clear();setBlocked(false);},[]);
  const install=useCallback((selection:KnowledgeWorkspaceSelection,allowInitialFilters:boolean)=>{
    clearGuards();const next={selection,allowInitialFilters,epoch:++epoch.current};selected.current=next;setView(next);
  },[clearGuards]);
  const invalidate=useCallback((invalidEpoch:number)=>{
    if(selected.current?.epoch!==invalidEpoch)return;
    request.current?.abort();selected.current=null;setView(null);setDirectory(null);clearGuards();setChecking(false);
    setError('当前账号或知识库授权已变化，请重新读取授权目录；原操作需在原身份下核对，不会自动重发。');
  },[clearGuards]);
  const setNavigationBlocker=useCallback((owner:symbol,value:boolean)=>{
    if(value)guards.current.add(owner);else guards.current.delete(owner);
    setBlocked(guards.current.size>0);
  },[]);
  const isNavigationBlocked=useCallback(()=>guards.current.size>0,[]);
  const reload=useCallback(async()=>{
    request.current?.abort();const controller=new AbortController();request.current=controller;
    setChecking(true);setError('');
    let observedDirectory=false;
    try{
      const next=await loadKnowledgeWorkspaceDirectory({origin:window.location.origin,fetcher:(input,init)=>globalThis.fetch(input,init),
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10_000)])});
      if(controller.signal.aborted||request.current!==controller)return;
      observedDirectory=true;const previous=selected.current;setDirectory(next);
      if(previous){
        const old=previous.selection;
        const unchanged=next.mode==='legacy'?old.mode==='legacy'&&next.selection.key===old.key
          :next.mode==='oidc'&&old.mode==='oidc'&&next.principalId===old.principalId
            &&next.choices.some(item=>item.tenantId===old.tenantId&&item.corpusId===old.corpusId&&item.role===old.role);
        if(!unchanged){selected.current=null;setView(null);clearGuards();setNotice('登录账号或知识库权限已变化，请重新选择；原操作结果仍需核对。');}
      }else if(!initialized.current||next.mode==='legacy'){
        const firstLoad=!initialized.current;
        initialized.current=true;
        const requested=firstLoad?urlScope():null;
        if(next.mode==='legacy'){
          if(requested&&(requested.tenantId!==next.selection.tenantId||requested.corpusId!==next.selection.corpusId))throw new Error('链接中的知识库不属于当前固定实例，请重新选择。');
          install(next.selection,firstLoad);
        }else if(next.mode==='oidc'){
          if(requested){
            const choice=next.choices.find(item=>item.tenantId===requested.tenantId&&item.corpusId===requested.corpusId);
            if(!choice)throw new Error('链接中的知识库不存在或当前无权访问，请重新选择。');
            install(selectKnowledgeWorkspace(next,choice),true);
          }else if(next.choices.length===1)install(selectKnowledgeWorkspace(next,next.choices[0]),false);
        }
      }
    }catch(failure){
      if(controller.signal.aborted||request.current!==controller)return;
      if(!observedDirectory)setDirectory(null);
      selected.current=null;setView(null);clearGuards();setError(failure instanceof Error?failure.message:'无法读取授权目录，请重试。');
    }finally{if(!controller.signal.aborted&&request.current===controller)setChecking(false);}
  },[clearGuards,install]);
  useEffect(()=>{
    const initialTimer=window.setTimeout(()=>{void reload();},0);
    const focus=()=>{void reload();},visible=()=>{if(document.visibilityState==='visible')void reload();};
    window.addEventListener('focus',focus);document.addEventListener('visibilitychange',visible);
    const timer=window.setInterval(()=>{if(document.visibilityState==='visible')void reload();},30_000);
    return()=>{request.current?.abort();window.clearTimeout(initialTimer);window.clearInterval(timer);window.removeEventListener('focus',focus);document.removeEventListener('visibilitychange',visible);};
  },[reload]);
  const choose=(key:string)=>{
    if(checking||guards.current.size||directory?.mode!=='oidc')return;
    const choice=directory.choices.find(item=>JSON.stringify([item.tenantId,item.corpusId])===key);
    if(!choice)return;
    try{
      const selection=selectKnowledgeWorkspace(directory,choice);
      if(selected.current?.selection.key===selection.key)return;
      const url=new URL(window.location.href);url.searchParams.set('workspaceId',choice.tenantId);url.searchParams.set('corpusId',choice.corpusId);
      url.searchParams.delete('q');url.searchParams.delete('documentId');
      window.history.replaceState(window.history.state,'',url.pathname+url.search+url.hash);
      install(selection,false);setError('');setNotice('已切换知识库，旧目录、预览和搜索条件已清除。');
    }
    catch(failure){setError(failure instanceof Error?failure.message:'无法选择知识库。');}
  };
  const bar=<section className={styles.bar} aria-label="当前知识库与权限" aria-busy={checking}>
      <div className={styles.identity}><span className={styles.eyebrow}>知识库范围</span>
        {directory?.mode==='oidc'?<><label htmlFor="workspace-corpus">当前知识库</label>
          <select id="workspace-corpus" aria-label="当前知识库" value={view?JSON.stringify([view.selection.tenantId,view.selection.corpusId]):''}
            disabled={checking||blocked} onChange={event=>choose(event.target.value)}>
            <option value="" disabled>请选择有权访问的知识库</option>
            {directory.choices.map(item=><option key={JSON.stringify([item.tenantId,item.corpusId])} value={JSON.stringify([item.tenantId,item.corpusId])}>
              {item.corpusId} · {item.tenantId} · {roleLabel[item.role]}</option>)}
          </select><span className={styles.account}>{directory.displayName??directory.principalId}</span></>
          :directory?.mode==='legacy'?<span>固定实例知识库 · {directory.selection.corpusId??'默认范围'}（本地任务仅在当前页面保留）</span>
          :<span>{checking?'正在核对登录与知识库授权…':'请先登录并取得知识库权限。'}</span>}
      </div>
      <button type="button" disabled={checking} onClick={()=>void reload()}>重新读取授权</button>
      {blocked&&<p className={styles.hint} role="status">存在未保存输入或尚未确认的操作，请先保存、清空或核对结果，再切换知识库。</p>}
      {error&&<p className={styles.error} role="alert">{error}</p>}
      {notice&&<p className={styles.hint} role="status">{notice}</p>}
      {directory?.mode==='oidc'&&!directory.choices.length&&<p className={styles.hint}>尚未获得知识库权限，请联系管理员。</p>}
      {directory?.mode==='anonymous'&&<a href="/auth">登录与权限</a>}
    </section>;
  return view?<ScopedWorkspace key={view.epoch} view={view} onInvalidated={invalidate} setNavigationBlocker={setNavigationBlocker} isNavigationBlocked={isNavigationBlocked}>
    {navigation}{bar}<div hidden={checking} inert={checking}>{children}</div>
  </ScopedWorkspace>:<>{navigation}{bar}</>;
}
