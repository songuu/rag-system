'use client';

import type { PublicationCandidateStage, PublicationCandidateDecision } from '@/lib/documents/publication-candidate-stages';
import styles from './RetrievalCandidateStages.module.css';

const stageLabels: Record<PublicationCandidateStage['stage'], string> = {
  dense: '语义召回', lexical: '关键词召回', fusion: '检索排序', 'parent-dedup': '父块去重', rerank: '模型重排', context: '回答上下文',
};
const scoreLabels: Record<PublicationCandidateStage['scoreKind'], string> = {
  cosine: 'cosine', bm25: 'BM25', rrf: 'RRF 排名分', weighted: '加权检索分', retrieval: '沿用检索分',
  'provider-relevance': '模型相关分', 'context-selection': '按上下文预算选择',
};
const decisionLabels: Record<PublicationCandidateDecision, string> = {
  retained: '保留', threshold: '阈值剔除', 'top-k': '数量上限剔除', 'zero-weight': '零权重剔除',
  'parent-duplicate': '重复父块', 'context-budget': '上下文预算剔除', 'context-truncated': '截断后保留',
};

/** Results describe one completed query. Expanding a stage never starts another request. */
export function RetrievalCandidateStages({ stages }: { stages: readonly PublicationCandidateStage[] }) {
  return <section className={styles.panel} aria-label="分阶段候选">
    <h3>分阶段候选</h3>
    <p className={styles.hint}>各阶段独立计数，分数显示六位有效数字。表格可横向滚动查看分数与结果。检索测试不组装回答上下文；Ask 另记录上下文选择阶段。</p>
    {stages.map(stage => <details key={stage.stage} className={styles.stage}>
      <summary>
        <strong>{stageLabels[stage.stage]}</strong>
        <span>候选 {stage.totalCount} · 保留 {stage.retainedCount}</span>
        <span className={styles.status}>{stage.status === 'disabled' ? '未启用' : stage.status === 'empty' ? '无候选' : '已完成'}</span>
      </summary>
      {stage.candidates.length > 0 ? <>
        <div className={styles.scroll} tabIndex={0} role="region" aria-label={`${stageLabels[stage.stage]}候选表`}>
          <table>
            <caption>{scoreLabels[stage.scoreKind]}{stage.scoreKind === 'provider-relevance' ? '（模型相关，不是概率）' : ''}</caption>
            <thead><tr><th scope="col">顺序</th><th scope="col">文档 / 版本 / 发布代际</th><th scope="col">片段</th><th scope="col">分数</th><th scope="col">结果</th></tr></thead>
            <tbody>{stage.candidates.map(row => <tr key={JSON.stringify([row.documentId, row.documentVersion, row.generation, row.chunkId, row.position])}>
              <td>{row.position}</td><td><code>{row.documentId}</code><small>版本 <code>{row.documentVersion ?? '未提供'}</code></small><small>代际 {row.generation ?? '未提供'}</small></td>
              <td><code>{row.chunkId}</code></td>
              <td className={styles.score}>{row.score === null ? '不适用' : row.score.toPrecision(6)}</td>
              <td>{decisionLabels[row.decision]}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {stage.omittedCount > 0 && <p className={styles.omitted}>仅展示前 {stage.candidates.length} 项，另有 {stage.omittedCount} 项未展示；上方计数包含全部候选。</p>}
      </> : <p className={styles.empty}>{stage.status === 'disabled' ? '此阶段未启用，没有执行记录。' : '此阶段没有候选，没有数值分数。'}</p>}
    </details>)}
  </section>;
}
