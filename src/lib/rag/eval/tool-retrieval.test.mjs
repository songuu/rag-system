import assert from 'node:assert/strict';
import test from 'node:test';
import { createToolRetrievalDataset, evaluateToolCalls, rankTools, templateSyntheticQueries } from './tool-retrieval.ts';

const catalog = [
  { name: 'quick_search', description: '全文搜索图谱事实和模拟帖子', parameters: ['query', 'limit'], examples: ['找出谁提到了新能源政策'] },
  { name: 'panorama_search', description: '查询当前和历史事实以及模拟时间线', parameters: ['query', 'limit', 'include_expired'], examples: ['比较当前事实和历史变化'] },
  { name: 'insight_forge', description: '综合实体关系和多角度证据生成洞察', parameters: ['query', 'limit', 'include_expired', 'report_context'], examples: ['综合分析各方关系'] },
  { name: 'interview_agents', description: '采访模拟参与者并汇总回答', parameters: ['interview_topic', 'max_agents', 'custom_questions'], examples: ['采访参与者对该议题的看法'] },
];

test('ranks a registered tool and keeps the tool after synthetic expansion', () => {
  const query = '采访模拟参与者对新能源的看法';
  const baseline = rankTools(query, catalog);
  const enhanced = rankTools(query, catalog, templateSyntheticQueries(catalog));
  assert.equal(baseline[0], 'interview_agents');
  assert.equal(enhanced[0], 'interview_agents');
  assert.equal(createToolRetrievalDataset(catalog, []).corpus.length, 5);
});

test('counts wrong tools, extra arguments and unsupported values separately', () => {
  const cases = [{ id: 'c1', query: '找出帖子', relevantTools: ['quick_search'], expectedAction: 'call', parameterEvidence: { query: ['帖子'] } }, { id: 'c2', query: '无需工具', relevantTools: [], expectedAction: 'no_tool' }];
  const metrics = evaluateToolCalls(catalog, cases, new Map([
    ['c1', { action: 'call', name: 'quick_search', arguments: { query: '虚构内容', made_up: 'x' } }],
    ['c2', { action: 'call', name: 'panorama_search', arguments: { query: 'x' } }],
  ]));
  assert.equal(metrics.toolMisselections, 1);
  assert.equal(metrics.parameterHallucinations, 1);
  assert.equal(metrics.parameterValidationErrors, 1);
});

