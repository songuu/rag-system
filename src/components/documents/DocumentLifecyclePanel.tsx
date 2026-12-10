'use client';

import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,type FormEvent} from 'react';
import type {LifecycleClient,LifecycleStateSnapshot} from './lifecycle-client';
import type {LifecycleDocument,LifecycleOperation,LifecycleOperationView,LifecycleProof} from './lifecycle-state';
import styles from './DocumentLifecyclePanel.module.css';

export interface DocumentLifecyclePanelProps {
  target: LifecycleDocument|null;
  client: LifecycleClient;
  disabled?: boolean;
  onClose:()=>void;
  onNavigationBlocked:(blocked:boolean)=>void;
  onResolved:()=>void;
  storageEventMatches?:(key:string|null)=>boolean;
}

type LocalOperations={client:LifecycleClient|null;items:readonly LifecycleOperationView[];unavailable:boolean};
type Detail={client:LifecycleClient|null;key:string;snapshot:LifecycleStateSnapshot|null;checking:boolean;error:string};
type ProofResult={client:LifecycleClient|null;key:string;proof:LifecycleProof|null;checked:boolean;loading:boolean;error:string};
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeCode=(value:string|null)=>value&&/^[A-Z][A-Z0-9_]{0,79}$/.test(value)?value:null;
const resolvedKey=(view:LifecycleOperationView)=>view.status==='resolved'&&view.receipt
  ?JSON.stringify([view.operation.requestId,view.receipt.state,view.receipt.revision]):null;

export default function DocumentLifecyclePanel({target,client,disabled=false,onClose,onNavigationBlocked,onResolved,storageEventMatches}:DocumentLifecyclePanelProps){
  const targetId=target?.documentId??null,targetName=target?.name??null;
  const selected=useMemo(()=>targetId!==null&&targetName!==null?Object.freeze({documentId:targetId,name:targetName}):null,[targetId,targetName]);
  const targetKey=selected?JSON.stringify([selected.documentId,selected.name]):'';
  const [local,setLocal]=useState<LocalOperations>({client:null,items:[],unavailable:false});
  const [detail,setDetail]=useState<Detail>({client:null,key:'',snapshot:null,checking:false,error:''});
  const [activity,setActivity]=useState<{client:LifecycleClient|null;writing:boolean;reconciling:ReadonlySet<string>}>({client:null,writing:false,reconciling:new Set()});
  const [confirmation,setConfirmation]=useState<{client:LifecycleClient;key:string}|null>(null);
  const [operationError,setOperationError]=useState<{client:LifecycleClient|null;message:string}>({client:null,message:''});
  const [proofInput,setProofInput]=useState<{client:LifecycleClient|null;key:string;value:string}>({client:null,key:'',value:''});
  const [proofResult,setProofResult]=useState<ProofResult>({client:null,key:'',proof:null,checked:false,loading:false,error:''});
  const [proofPage,setProofPage]=useState(0);
  const generation=useRef(0),mounted=useRef(false),readSequence=useRef(0),proofSequence=useRef(0);
  const controllers=useRef(new Set<AbortController>()),stateController=useRef<AbortController|null>(null),proofController=useRef<AbortController|null>(null);
  const writing=useRef(false),reconciling=useRef(new Set<string>()),seenResolved=useRef(new Set<string>());
  const callbacks=useRef({onResolved,onNavigationBlocked});
  const currentTarget=useRef<LifecycleDocument|null>(null),readCurrent=useRef<()=>Promise<void>>(async()=>{});
  useLayoutEffect(()=>{callbacks.current={onResolved,onNavigationBlocked};currentTarget.current=selected;});
  const alive=useCallback((epoch:number)=>mounted.current&&generation.current===epoch,[]);

  const reloadOperations=useCallback(()=>{
    try{
      const items=client.operations();
      setLocal({client,items,unavailable:false});
      return items;
    }catch{
      setLocal({client,items:[],unavailable:true});
      return null;
    }
  },[client]);

  useLayoutEffect(()=>{
    mounted.current=true;const epoch=++generation.current,ownedControllers=controllers.current,ownedReconciles=reconciling.current;
    writing.current=false;reconciling.current.clear();seenResolved.current.clear();
    // Browser storage is an external source. Defer its initial subscription
    // read; the uninitialized state keeps navigation protected until it lands.
    void Promise.resolve().then(()=>{
      if(!alive(epoch))return;
      const items=reloadOperations();
      for(const item of items??[]){const key=resolvedKey(item);if(key)seenResolved.current.add(key);}
    });
    return()=>{
      mounted.current=false;generation.current=epoch+1;
      for(const controller of ownedControllers)controller.abort();ownedControllers.clear();
      writing.current=false;ownedReconciles.clear();callbacks.current.onNavigationBlocked(false);
    };
  },[client,reloadOperations,alive]);

  useEffect(()=>{
    const onStorage=(event:StorageEvent)=>{
      if(storageEventMatches?storageEventMatches(event.key):event.key===null||event.key.startsWith('rag.document-lifecycle.v1:'))reloadOperations();
    };
    window.addEventListener('storage',onStorage);return()=>window.removeEventListener('storage',onStorage);
  },[reloadOperations,storageEventMatches]);

  const loadState=useCallback(async()=>{
    if(!selected||disabled||!mounted.current)return;
    stateController.current?.abort();const controller=new AbortController();stateController.current=controller;controllers.current.add(controller);
    const epoch=generation.current,sequence=++readSequence.current,key=JSON.stringify([selected.documentId,selected.name]);
    setDetail({client,key,snapshot:null,checking:true,error:''});
    try{
      const snapshot=await client.readState(selected,controller.signal);
      if(!alive(epoch)||controller.signal.aborted||readSequence.current!==sequence)return;
      if(snapshot.document.documentId!==selected.documentId||snapshot.document.name!==selected.name||snapshot.state.documentId!==selected.documentId)throw Error('Invalid current document observation.');
      setDetail({client,key,snapshot,checking:false,error:''});
    }catch{
      if(alive(epoch)&&!controller.signal.aborted&&readSequence.current===sequence)setDetail({client,key,snapshot:null,checking:false,error:'无法读取文档当前状态，请刷新后再操作。'});
    }finally{
      controllers.current.delete(controller);
      if(stateController.current===controller)stateController.current=null;
    }
  },[selected,disabled,client,alive]);
  useLayoutEffect(()=>{readCurrent.current=loadState;},[loadState]);
  useEffect(()=>{
    const epoch=generation.current;let active=true;
    void Promise.resolve().then(()=>{if(active&&alive(epoch))void loadState();});
    return()=>{active=false;stateController.current?.abort();proofController.current?.abort();};
  },[loadState,alive]);

  const observe=useCallback((result:LifecycleOperationView)=>{
    const key=resolvedKey(result);
    if(key&&!seenResolved.current.has(key)){seenResolved.current.add(key);callbacks.current.onResolved();}
    // A historical operation receipt does not describe the current head.
    if(currentTarget.current?.documentId===result.operation.documentId)void readCurrent.current();
  },[]);

  const reconcileOperation=useCallback(async(operation:LifecycleOperation,signal?:AbortSignal)=>{
    if(disabled||!mounted.current||reconciling.current.has(operation.requestId))return;
    const controller=new AbortController(),epoch=generation.current;
    const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)controller.abort();
    controllers.current.add(controller);reconciling.current.add(operation.requestId);
    setActivity(previous=>({client,writing:previous.client===client&&previous.writing,reconciling:new Set(reconciling.current)}));
    try{
      controller.signal.throwIfAborted();const result=await client.reconcile(operation,controller.signal);
      if(!alive(epoch)||controller.signal.aborted)return;
      reloadOperations();observe(result);setOperationError({client,message:''});
    }catch{
      if(alive(epoch)&&!controller.signal.aborted){reloadOperations();setOperationError({client,message:'无法核对原操作，请保留原请求并稍后查询。'});}
    }finally{
      signal?.removeEventListener('abort',abort);controllers.current.delete(controller);
      if(alive(epoch)){
        reconciling.current.delete(operation.requestId);
        setActivity(previous=>({client,writing:previous.client===client&&previous.writing,reconciling:new Set(reconciling.current)}));
      }
    }
  },[client,disabled,alive,reloadOperations,observe]);

  const hasPending=local.client===client&&local.items.some(item=>item.status==='pending');
  useEffect(()=>{
    if(disabled||!hasPending)return;
    const controller=new AbortController();let checks=0,inFlight=false;
    const tick=async()=>{
      if(++checks>40){window.clearInterval(timer);return;}
      if(inFlight||controller.signal.aborted)return;inFlight=true;
      try{
        const items=client.operations().filter(item=>item.status==='pending').slice(0,20);
        for(const item of items){if(controller.signal.aborted)return;await reconcileOperation(item.operation,controller.signal);}
      }catch{if(!controller.signal.aborted)reloadOperations();}
      finally{inFlight=false;}
    };
    const timer=window.setInterval(tick,3_000);
    return()=>{window.clearInterval(timer);controller.abort();};
  },[client,disabled,hasPending,reconcileOperation,reloadOperations]);

  const operations=local.client===client?local.items:[];
  const unavailable=local.client===client&&local.unavailable;
  const activeWriting=activity.client===client&&activity.writing;
  const confirming=confirmation?.client===client&&confirmation.key===targetKey;
  const blocked=local.client!==client||unavailable||operations.some(item=>item.status==='unknown')||activeWriting||confirming;
  useLayoutEffect(()=>{callbacks.current.onNavigationBlocked(blocked);});
  const current=detail.client===client&&detail.key===targetKey?detail:null;
  const snapshot=current?.snapshot??null;
  const documentBlocked=selected?operations.some(item=>item.operation.documentId===selected.documentId&&(item.status==='unknown'||item.status==='pending')):false;
  const canWrite=!disabled&&!unavailable&&!activeWriting&&!current?.checking&&!documentBlocked&&snapshot!==null&&snapshot.state.headRevision!=='0';

  async function mutate(action:'revoke'|'enable'){
    if(!snapshot||!selected||!canWrite||writing.current||action==='revoke'&&!confirming)return;
    writing.current=true;setActivity(previous=>({client,writing:true,reconciling:previous.client===client?previous.reconciling:new Set()}));
    callbacks.current.onNavigationBlocked(true);setConfirmation(null);setOperationError({client,message:''});
    const controller=new AbortController(),epoch=generation.current;controllers.current.add(controller);
    try{
      const result=await client.mutate(snapshot,action,controller.signal);
      if(!alive(epoch)||controller.signal.aborted)return;
      reloadOperations();observe(result);
    }catch{
      if(alive(epoch)&&!controller.signal.aborted){reloadOperations();setOperationError({client,message:'操作结果需要核对，请查询原操作或刷新当前状态。'});void readCurrent.current();}
    }finally{
      controllers.current.delete(controller);
      if(alive(epoch)){writing.current=false;setActivity(previous=>({client,writing:false,reconciling:previous.client===client?previous.reconciling:new Set()}));}
    }
  }

  const proofValue=proofInput.client===client&&proofInput.key===targetKey?proofInput.value:'';
  const proofView=proofResult.client===client&&proofResult.key===targetKey?proofResult:null;
  async function queryProof(event:FormEvent){
    event.preventDefault();if(disabled||!selected||!UUID.test(proofValue)||proofView?.loading)return;
    proofController.current?.abort();const controller=new AbortController();proofController.current=controller;controllers.current.add(controller);
    const epoch=generation.current,sequence=++proofSequence.current;
    setProofResult({client,key:targetKey,proof:null,checked:false,loading:true,error:''});setProofPage(0);
    try{
      const proof=await client.readProof(selected,proofValue.toLowerCase(),controller.signal);
      if(alive(epoch)&&!controller.signal.aborted&&proofSequence.current===sequence)setProofResult({client,key:targetKey,proof,checked:true,loading:false,error:''});
    }catch{
      if(alive(epoch)&&!controller.signal.aborted&&proofSequence.current===sequence)setProofResult({client,key:targetKey,proof:null,checked:false,loading:false,error:'无法读取原清理证明，请检查请求 ID 与当前权限。'});
    }finally{controllers.current.delete(controller);if(proofController.current===controller)proofController.current=null;}
  }

  if(!selected&&operations.length===0&&!unavailable)return null;
  return <section className={styles.panel} aria-label="文档生命周期">
    <header className={styles.header}><div><h2>文档生命周期</h2><p>撤回、重新启用与原操作核对</p></div>
      {selected?<button type="button" className={styles.button} disabled={activeWriting} onClick={()=>{if(activeWriting)return;setConfirmation(null);onClose();}}>关闭详情</button>:null}</header>
    {unavailable?<p className={styles.warning} role="alert">无法读取本地生命周期记录，请恢复浏览器存储后核对原操作。当前变更与切库已锁定。</p>:null}
    {selected?<div className={styles.detail} data-lifecycle-document={selected.documentId}>
      <div className={styles.title}><strong>{selected.name}</strong><code>{selected.documentId}</code></div>
      <div className={styles.actions}><button type="button" className={styles.button} disabled={disabled||activeWriting||current?.checking} onClick={()=>{setConfirmation(null);void loadState();}}>刷新文档状态</button>
        {current?.checking?<span role="status">正在读取当前文档状态…</span>:null}</div>
      {current?.error?<p className={styles.error} role="alert">{current.error}</p>:null}
      {snapshot?<><dl className={styles.facts}><dt>当前状态</dt><dd data-lifecycle-current>{snapshot.state.enabled?'当前已启用':snapshot.state.revoked?'当前已撤回':'当前未启用'}</dd><dt>当前修订</dt><dd>{snapshot.state.headRevision}</dd></dl>
        {snapshot.state.lifecycle!=='active'?<p className={styles.warning}>当前保留清理意图，不能在此重新启用；请核对原操作及清理证明。</p>:null}
        <div className={styles.actions}>{snapshot.state.enabled?<button type="button" className={`${styles.button} ${styles.danger}`} disabled={!canWrite||snapshot.state.lifecycle!=='active'} onClick={()=>{if(canWrite)setConfirmation({client,key:targetKey});}}>撤回文档</button>:<button type="button" className={styles.button} disabled={!canWrite||snapshot.state.lifecycle!=='active'} onClick={()=>void mutate('enable')}>重新启用</button>}</div>
      </>:null}
      {confirming?<div className={styles.confirmation} role="group" aria-label="确认撤回文档"><p>确认撤回「{selected.name}」？撤回后停止检索，原文件保留。</p><div className={styles.actions}>
        <button type="button" className={`${styles.button} ${styles.danger}`} disabled={!canWrite} onClick={()=>void mutate('revoke')}>确认撤回</button>
        <button type="button" className={styles.button} onClick={()=>setConfirmation(null)}>取消撤回</button></div></div>:null}
      {activeWriting?<p className={styles.warning} role="status">正在提交并核对原操作，请勿重复操作。</p>:documentBlocked?<p className={styles.warning}>该文档已有未完成操作，请先核对原请求。</p>:null}
      <details className={styles.proof}><summary>清理证明（只读）</summary><p>输入已有清理请求 ID，查询索引资源的保留与阻塞情况。</p>
        <form onSubmit={queryProof}><label className={styles.field}>已有清理请求 ID<input aria-label="已有清理请求 ID" value={proofValue} maxLength={36} disabled={disabled||proofView?.loading} onChange={event=>setProofInput({client,key:targetKey,value:event.target.value})}/></label>
          <button type="submit" className={styles.button} disabled={disabled||proofView?.loading||!UUID.test(proofValue)}>查询清理证明</button></form>
        {proofView?.error?<p className={styles.error} role="alert">{proofView.error}</p>:null}
        {proofView?.loading?<p role="status">正在读取清理证明…</p>:null}
        {proofView?.checked&&!proofView.proof?<p className={styles.warning}>未找到原清理证明，不能判断清理结果。</p>:null}
        {proofView?.proof?<div className={styles.proofResult}><p className={styles.warning}>此证明仅覆盖索引资源，不授予物理删除权限。</p>
          <p>阻塞项：{proofView.proof.blockers.length?proofView.proof.blockers.join('、'):'未列出；仍需保留原资源'}</p>
          <p>资源数：{proofView.proof.resources.length}</p>
          {proofView.proof.resources.slice(proofPage*20,(proofPage+1)*20).map(resource=><article className={styles.resource} key={`${resource.provider}:${resource.resourceId}`}>
            <strong>{resource.provider} · {resource.resourceName}</strong><p>状态：{resource.state}</p><dl className={styles.facts}>
              <dt>活跃根</dt><dd>{resource.activeRoots}</dd><dt>保留根</dt><dd>{resource.retainedRoots}</dd><dt>读取 pin</dt><dd>{resource.pins}</dd><dt>未知写入者</dt><dd>{resource.unknownWriters}</dd></dl>
            <p>阻塞项：{resource.blockers.length?resource.blockers.join('、'):'未列出'}</p></article>)}
          {proofView.proof.resources.length>20?<div className={styles.actions}><button type="button" className={styles.button} disabled={proofPage===0} onClick={()=>setProofPage(page=>page-1)}>上一页资源</button><span>第 {proofPage+1} 页</span><button type="button" className={styles.button} disabled={(proofPage+1)*20>=proofView.proof.resources.length} onClick={()=>setProofPage(page=>page+1)}>下一页资源</button></div>:null}
        </div>:null}
      </details>
    </div>:null}
    {operationError.client===client&&operationError.message?<p className={styles.error} role="alert">{operationError.message}</p>:null}
    {operations.length?<div className={styles.operations}><h3>原操作记录</h3>{operations.map(item=>{
      const busy=activity.client===client&&activity.reconciling.has(item.operation.requestId),code=safeCode(item.errorCode);
      const label=item.status==='unknown'?'操作结果尚未确认':item.status==='pending'?'重新启用已受理，等待发布':item.status==='rejected'?'操作被拒绝，请刷新后重新核对':item.operation.action==='revoke'?'撤回操作已确认':item.receipt?.state==='published'?'重新启用操作已确认':item.receipt?.state==='cancelled'?'重新启用已取消':'重新启用失败';
      return <article className={styles.operation} key={item.operation.requestId} data-lifecycle-operation={item.operation.requestId} data-operation-status={item.status}>
        <div className={styles.title}><strong>{item.operation.name}</strong><span>{label}</span></div><p className={styles.muted}>历史操作结果；当前文档状态以最新读取为准。</p>
        <dl className={styles.facts}><dt>请求 ID</dt><dd>{item.operation.requestId}</dd><dt>文档 ID</dt><dd>{item.operation.documentId}</dd><dt>操作前修订</dt><dd>{item.operation.expectedRevision}</dd></dl>
        {item.status==='unknown'?<p className={styles.warning}>未知结果必须核对原请求；关闭详情或刷新页面不会解除保护，请勿重复提交。</p>:null}
        {code?<p className={styles.error}>错误代码：<code>{code}</code></p>:null}
        <button type="button" className={styles.button} disabled={disabled||busy||activeWriting} onClick={()=>void reconcileOperation(item.operation)}>核对原操作</button>
      </article>;
    })}</div>:null}
  </section>;
}
