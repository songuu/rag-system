'use client';

import type {SearchDebugSnapshot} from './search-debug-state';
import styles from './SearchDebugPanel.module.css';

export interface SearchDebugPanelProps {
  snapshot: SearchDebugSnapshot|null;
  pending?: boolean;
}

type Configuration = SearchDebugSnapshot['configuration'];
type Stage = SearchDebugSnapshot['stages'][number];
const UNKNOWN = '未知';
const statusLabels = {success:'搜索成功',failed:'搜索失败',cancelled:'读取已取消',timeout:'读取已超时'};
const strategyLabels = {hybrid:'融合搜索',semantic:'语义搜索',keyword:'关键词搜索'};
const stageLabels: Record<Stage['stage'],string> = {
  dense:'语义召回',lexical:'关键词召回',fusion:'检索排序','parent-dedup':'父块去重',rerank:'模型重排',context:'回答上下文',
};
const scoreLabels: Record<Stage['scoreKind'],string> = {
  cosine:'cosine',bm25:'BM25',rrf:'RRF 排名分',weighted:'加权检索分',retrieval:'沿用检索分',
  'provider-relevance':'模型相关分','context-selection':'上下文选择',
};
const stageStatusLabels: Record<Stage['status'],string> = {completed:'已完成',disabled:'未启用',empty:'无候选'};
const clientFailureLabels = {
  'configuration-mismatch':'响应与请求时的配置身份不一致，本次结果无法核对。',
  'invalid-response':'响应格式无法核对，请重新查询。',
  transport:'传输未完成，请重新查询。',
};
const number = (value:number|null) => value === null ? UNKNOWN : String(value);
const text = (value:string|null) => value === null ? UNKNOWN : value;

function ConfigurationFacts({configuration,label}:{configuration:Configuration;label:string}) {
  return <section className={styles.configuration} aria-label={label}>
    <h4>{label}</h4>
    <dl className={styles.facts}>
      <dt>来源</dt><dd>{configuration ? configuration.source==='active'?'生效配置':'兼容配置' : UNKNOWN}</dd>
      <dt>修订</dt><dd>{configuration ? configuration.revision ?? 'legacy（无生效修订）' : UNKNOWN}</dd>
      <dt>配置指纹</dt><dd><code>{text(configuration?.configDigest??null)}</code></dd>
      <dt>索引指纹</dt><dd><code>{text(configuration?.indexFingerprint??null)}</code></dd>
    </dl>
  </section>;
}

/** A single pure presentation: changing props replaces every displayed fact.
 * Pending requests intentionally cannot reveal a previous completed snapshot. */
export default function SearchDebugPanel({snapshot,pending=false}:SearchDebugPanelProps) {
  if(pending) return <section className={styles.panel} aria-label="本次检索调试" aria-busy="true" data-debug-status="pending">
    <header className={styles.header}><h3>本次检索调试</h3><span className={styles.badge}>等待响应</span></header>
    <p className={styles.note} role="status">本次检索中，等待响应。</p>
  </section>;
  if(!snapshot) return null;
  const {context,diagnostics}=snapshot;
  const failureCode=diagnostics.failureCode&&/^[A-Z][A-Z0-9_]{0,79}$/.test(diagnostics.failureCode)?diagnostics.failureCode:null;
  const clientFailure=snapshot.clientFailure ? clientFailureLabels[snapshot.clientFailure] : null;
  return <section className={styles.panel} aria-label="本次检索调试" data-debug-status={snapshot.status}>
    <header className={styles.header}><div><h3>本次检索调试</h3><p>请求身份、配置与实际返回统计</p></div>
      <span className={styles.badge} data-search-debug-status={snapshot.status} role="status">{statusLabels[snapshot.status]}</span></header>
    {clientFailure?<p className={styles.warning}>{clientFailure}</p>:null}
    {failureCode?<p className={styles.warning}>诊断代码：<code>{failureCode}</code></p>:null}
    <details className={styles.disclosure}>
      <summary>查看调试快照</summary>
      <dl className={styles.facts}>
        <dt>服务端请求 ID</dt><dd data-debug-request-id={snapshot.requestId??''}><code>{text(snapshot.requestId)}</code></dd>
        <dt>本地请求序号</dt><dd>{number(context.sequence)}</dd>
        <dt>实例模式</dt><dd>{context.scope.mode==='oidc'?'当前授权库':'固定实例'}</dd>
        <dt>当前主体</dt><dd><code>{text(context.scope.principalId)}</code></dd>
        <dt>工作区</dt><dd><code>{text(context.scope.tenantId)}</code></dd>
        <dt>知识库</dt><dd><code>{text(context.scope.corpusId)}</code></dd>
        <dt>请求开始</dt><dd><time dateTime={context.startedAt}>{context.startedAt}</time></dd>
        <dt>记录时间</dt><dd><time dateTime={snapshot.finishedAt}>{snapshot.finishedAt}</time></dd>
        <dt>HTTP 状态</dt><dd>{number(snapshot.httpStatus)}</dd>
        <dt>配置一致性</dt><dd>{snapshot.configurationMatches===null?UNKNOWN:snapshot.configurationMatches?'一致':'不一致'}</dd>
        <dt>实际检索方式</dt><dd>{snapshot.strategy ? strategyLabels[snapshot.strategy] : UNKNOWN}</dd>
        <dt>返回证据数</dt><dd>{number(snapshot.resultCount)}</dd>
        <dt>服务端耗时</dt><dd>{snapshot.elapsedMs===null?UNKNOWN:`${snapshot.elapsedMs} ms`}</dd>
      </dl>
      <div className={styles.configurations}>
        <ConfigurationFacts configuration={context.configuration} label="请求时配置"/>
        <ConfigurationFacts configuration={snapshot.configuration} label="响应配置"/>
      </div>
      <h4 className={styles.sectionTitle}>返回诊断</h4>
      <dl className={styles.facts}>
        <dt>运行状态</dt><dd>{text(diagnostics.status)}</dd>
        <dt>ES 模式</dt><dd>{text(diagnostics.mode)}</dd>
        <dt>语义候选</dt><dd>{number(diagnostics.denseCandidateCount)}</dd>
        <dt>关键词候选</dt><dd>{number(diagnostics.lexicalCandidateCount)}</dd>
        <dt>融合候选</dt><dd>{number(diagnostics.fusedCandidateCount)}</dd>
        <dt>融合方式</dt><dd>{diagnostics.fusionMode ? diagnostics.fusionMode==='rrf'?'RRF':'Weighted' : UNKNOWN}</dd>
        <dt>阈值阶段</dt><dd>{diagnostics.threshold ? diagnostics.threshold.stage==='dense'?'语义 cosine 阈值':'重排相关分阈值' : UNKNOWN}</dd>
        <dt>阈值</dt><dd>{diagnostics.threshold ? number(diagnostics.threshold.value) : UNKNOWN}</dd>
        <dt>阈值剔除</dt><dd>{number(diagnostics.thresholdRejectedCount)}</dd>
        <dt>策略指纹</dt><dd><code>{text(diagnostics.policyDigest)}</code></dd>
      </dl>
      <h4 className={styles.sectionTitle}>阶段统计</h4>
      {snapshot.stages.length ? <div className={styles.tableWrap} tabIndex={0} role="region" aria-label="本次检索阶段统计">
        <table><caption>各阶段独立计数与计分类型</caption><thead><tr>
          <th scope="col">阶段</th><th scope="col">执行情况</th><th scope="col">计分类型</th><th scope="col">候选</th><th scope="col">保留</th><th scope="col">诊断省略数</th>
        </tr></thead><tbody>{snapshot.stages.slice(0,6).map(stage=><tr key={stage.stage}>
          <th scope="row">{stageLabels[stage.stage]}</th><td>{stageStatusLabels[stage.status]}</td><td>{scoreLabels[stage.scoreKind]}</td>
          <td>{number(stage.totalCount)}</td><td>{number(stage.retainedCount)}</td><td>{number(stage.omittedCount)}</td>
        </tr>)}</tbody></table>
      </div> : <p className={styles.note}>阶段统计未知。</p>}
      <p className={styles.note}>当前页面只保留这次调试信息。</p>
    </details>
  </section>;
}
