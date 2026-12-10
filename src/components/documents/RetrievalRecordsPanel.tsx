'use client';

import {useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react';
import type {RetrievalRecord,RetrievalRecordPage} from '../../lib/documents/retrieval-record';
import type {RetrievalRecordObservation,RetrievalRecordsClient,RetrievalRecordsPageOptions} from './retrieval-records-client';
import styles from './RetrievalRecordsPanel.module.css';

interface Props {readonly client:RetrievalRecordsClient|null;readonly refreshEpoch?:number;readonly observation?:RetrievalRecordObservation|null}
type PageView={client:RetrievalRecordsClient|null;status:'loading'|'ready'|'unavailable';page:RetrievalRecordPage|null};
const entries={search:'搜索',ask:'问答',eval:'评测'};
const terminals={succeeded:'成功',failed:'失败','timed-out':'超时',cancelled:'观察到取消'};
const stageNames={dense:'语义召回',lexical:'关键词召回',fusion:'融合','parent-dedup':'父文档去重',rerank:'重排',context:'上下文选择'};
const count=(value:number|null)=>value===null?'未知':String(value);
const ms=(value:number|null)=>value===null?'未知':`${value} ms`;

function RecordFacts({record}:{record:RetrievalRecord}){
  return <article className={styles.record} data-retrieval-execution={record.executionId}>
    <div className={styles.recordHeader}><strong>{record.terminal==='cancelled'?terminals.cancelled:entries[record.entrypoint]+terminals[record.terminal]}</strong><time dateTime={record.endedAt}>{record.endedAt}</time></div>
    <dl className={styles.facts}>
      <dt>执行 ID</dt><dd><code>{record.executionId}</code></dd>
      <dt>入口</dt><dd>{entries[record.entrypoint]}</dd>
      <dt>返回证据数</dt><dd>{count(record.resultCount)}</dd><dt>服务端耗时</dt><dd>{ms(record.elapsedMs)}</dd>
      <dt>Embedding</dt><dd>{record.embeddingExecuted===null?'未知':record.embeddingExecuted?'已执行':'未执行'}</dd>
      <dt>配置来源 / 修订</dt><dd>{record.configSource??'未知'} / {record.configRevision??'未知'}</dd>
      <dt>结果代码</dt><dd><code>{record.code}</code></dd>
    </dl>
    <details className={styles.details}><summary>查看配置与阶段</summary>
      {record.entrypoint==='eval'?<dl className={styles.facts}><dt>评测运行 ID</dt><dd><code>{record.evalRunId}</code></dd></dl>:null}
      <dl className={styles.facts}><dt>配置指纹</dt><dd><code>{record.configDigest??'未知'}</code></dd>
        <dt>索引指纹</dt><dd><code>{record.indexFingerprint??'未知'}</code></dd><dt>关联请求 ID</dt><dd><code>{record.correlationRequestId??'未知'}</code></dd>
        <dt>开始时间</dt><dd>{record.startedAt}</dd></dl>
      {record.stages.length?<div className={styles.tableWrap} tabIndex={0} role="region" aria-label="记录阶段汇总"><table><thead><tr><th>阶段</th><th>状态</th><th>输入</th><th>输出</th><th>耗时</th></tr></thead>
        <tbody>{record.stages.map(stage=><tr key={stage.name}><td>{stageNames[stage.name]}</td><td>{stage.state==='completed'?'已完成':stage.state==='disabled'?'未启用':'无结果'}</td>
          <td>{count(stage.inputCount)}</td><td>{count(stage.outputCount)}</td><td>{ms(stage.elapsedMs)}</td></tr>)}</tbody></table></div>:<p className={styles.note}>阶段信息未知。</p>}
    </details>
  </article>;
}

export default function RetrievalRecordsPanel({client,refreshEpoch=0,observation=null}:Props){
  const owner=useRef(client),generation=useRef(0),active=useRef<AbortController|null>(null),mounted=useRef(false);
  const [view,setView]=useState<PageView>(()=>({client,status:client?'loading':'unavailable',page:null}));
  const [focusObservation,setFocusObservation]=useState<{client:RetrievalRecordsClient;executionId:string;state:'observed'|'not-observed'}|null>(null);
  const invalidate=useCallback(()=>{generation.current++;active.current?.abort();},[]);
  useLayoutEffect(()=>{
    owner.current=client;mounted.current=true;invalidate();
    return()=>{mounted.current=false;invalidate();};
  },[client,invalidate]);
  const executionId=observation?.executionId??null,receiptEpoch=observation?.epoch??0;
  const load=useCallback(async(options:RetrievalRecordsPageOptions={})=>{
    if(!client||owner.current!==client||!mounted.current)return;
    const selected=client,version=++generation.current;active.current?.abort();const controller=new AbortController();active.current=controller;
    const current=()=>mounted.current&&owner.current===selected&&generation.current===version&&!controller.signal.aborted;
    setView({client:selected,status:'loading',page:null});
    try{
      const page=await selected.readPage(options,controller.signal);
      if(current()){
        setView({client:selected,status:'ready',page});
        if(page.focus)setFocusObservation({client:selected,...page.focus});
        // A normal page can also prove a late commit for this exact owner/execution.
        else if(executionId&&page.records.some(record=>record.executionId===executionId)){
          setFocusObservation({client:selected,executionId,state:'observed'});
        }
      }
    }catch{if(current())setView({client:selected,status:'unavailable',page:null});}
  },[client,executionId]);
  useEffect(()=>{
    let subscribed=true;
    // Defer external I/O until after this render; a replaced effect never starts a stale read.
    void Promise.resolve().then(()=>{if(client&&subscribed)void load(executionId?{focusExecutionId:executionId}:{});});
    return()=>{subscribed=false;invalidate();};
  },[client,load,refreshEpoch,executionId,receiptEpoch,invalidate]);
  // State belongs to the issuing client even during the render before layout cleanup.
  const visible=view.client===client?view:null;
  const status=client?(visible?.status??'loading'):'unavailable',page=status==='ready'?visible?.page:null;
  const pending=status==='loading';
  const observed=focusObservation?.client===client&&focusObservation.executionId===executionId?focusObservation:null;
  const focusPending=observation!==null&&(observation.state!=='scheduled'||observed?.state!=='observed');
  // A missing receipt must not prevent reading the already committed history.
  // Preserve its scalar observation while manual refresh returns to the first page.
  const refresh=()=>void load({});
  return <section className={styles.panel} aria-label="检索记录" aria-busy={pending} data-retrieval-records-state={status}>
    <header className={styles.header}><div><h3>检索记录</h3><p>当前账号 · 当前知识库 · 最近 7 天</p></div>
      <button type="button" onClick={refresh} disabled={!client||pending}>刷新记录</button></header>
    <p className={styles.note}>仅显示服务端安全摘要。取消表示服务端观察到取消，外部模型可能仍在执行。</p>
    {focusPending?<p className={styles.warning} role="status">本次执行的记录保存状态尚未确认，记录可能暂不可用。可稍后刷新核对。</p>:null}
    {pending?<p className={styles.message} role="status">正在读取检索记录…</p>:status==='unavailable'?<p className={styles.message} role="status">记录暂不可用，请稍后刷新记录。</p>
      :page?.records.length?<div className={styles.records}>{page.records.map(record=><RecordFacts key={record.executionId} record={record}/>)}</div>
        :<p className={styles.message} role="status">暂无检索记录。</p>}
    <footer className={styles.footer}><span>每页最多 20 条 · 仅在当前页面保留</span>
      <button type="button" disabled={pending||!page?.hasMore||!page.nextCursor} onClick={()=>{if(page?.nextCursor)void load({cursor:page.nextCursor});}}>下一页</button></footer>
  </section>;
}
