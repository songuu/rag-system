import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { runGlobalSummaryComparison } = await import('./global-summary-comparison.ts');

const SCOPE = Object.freeze({
  tenantId: 'tenant-eval',
  corpusId: 'corpus-eval',
  enforceIsolation: true,
  allowedTrustLevels: ['trusted', 'reviewed'],
});

test('runGlobalSummaryComparison evaluates flat baseline, RAPTOR tree, and Neo4j U4 community summaries with zero stale leaks', async () => {
  const passages = [
    {
      passageId: 'p1', tenantId: 'tenant-eval', corpusId: 'corpus-eval',
      documentId: 'doc-a', documentVersion: 'v1', source: 'auth.md',
      content: '认证安全：采用企业 OIDC 登录与知识库成员 ACL，阻止匿名 owner 权限注入。',
      startOffset: 0, endOffset: 38, trustLevel: 'trusted',
    },
    {
      passageId: 'p2', tenantId: 'tenant-eval', corpusId: 'corpus-eval',
      documentId: 'doc-b', documentVersion: 'v1', source: 'quota.md',
      content: '配额治理：跨实例执行 RPM 与费用预算上限，超限返回 429 并附带 Retry-After。',
      startOffset: 0, endOffset: 40, trustLevel: 'trusted',
    },
    {
      passageId: 'p3', tenantId: 'tenant-eval', corpusId: 'corpus-eval',
      documentId: 'doc-c', documentVersion: 'v1', source: 'recovery.md',
      content: '容灾恢复：通过隔离演练验证 PostgreSQL、Milvus 和 Elasticsearch 一致性恢复。',
      startOffset: 0, endOffset: 43, trustLevel: 'reviewed',
    },
    {
      passageId: 'p4', tenantId: 'tenant-eval', corpusId: 'corpus-eval',
      documentId: 'doc-revoked', documentVersion: 'v1', source: 'secret-old.md',
      content: '已撤回机密策略：不应该出现在任何全局摘要或基线中。',
      startOffset: 0, endOffset: 25, trustLevel: 'reviewed',
    },
  ];
  const activeDocuments = [
    { documentId: 'doc-a', documentVersion: 'v1' },
    { documentId: 'doc-b', documentVersion: 'v1' },
    { documentId: 'doc-c', documentVersion: 'v1' },
    { documentId: 'doc-revoked', documentVersion: 'v1', revoked: true },
  ];
  const communitySummaries = [
    {
      communityId: 'comm-1', tenantId: 'tenant-eval', corpusId: 'corpus-eval',
      title: '商用安全与治理社区',
      summary: '整合 OIDC 认证、知识库 ACL、跨实例 429 配额治理与三引擎容灾恢复体系。',
      themes: ['OIDC', '配额治理', '容灾恢复'],
      sourceDocumentVersions: ['doc-a@v1', 'doc-b@v1', 'doc-c@v1'],
      coveredPassageCount: 3,
      buildUsage: { status: 'measured', inputTokens: 300, outputTokens: 90 },
    },
    {
      communityId: 'comm-stale', tenantId: 'tenant-eval', corpusId: 'corpus-eval',
      title: '包含已撤回文档的旧社区',
      summary: '已撤回机密策略摘要。',
      themes: ['已撤回'],
      sourceDocumentVersions: ['doc-revoked@v1'],
      coveredPassageCount: 1,
      buildUsage: { status: 'measured', inputTokens: 80, outputTokens: 20 },
    },
  ];
  const report = await runGlobalSummaryComparison({
    corpusSnapshotId: 'snapshot-global-eval-01',
    scope: SCOPE,
    passages,
    activeDocuments,
    communitySummaries,
    questions: [
      {
        id: 'q-global-1',
        question: '总结全库中关于 OIDC 认证、配额治理和容灾恢复的核心要求',
        expectedThemes: ['OIDC', '配额治理', '容灾恢复'],
        requiredSourceDocumentIds: ['doc-a', 'doc-b', 'doc-c'],
      },
    ],
    summarizer: {
      async summarize(input) {
        return {
          summary: input.items.map(i => i.text).join('；'),
          themes: ['OIDC', '配额治理', '容灾恢复'],
          usage: { status: 'measured', inputTokens: 150, outputTokens: 60 },
        };
      },
    },
    topK: 2,
  });

  assert.equal(report.humanGoldVerified, false);
  assert.equal(report.recommendation.zeroStaleLeaks, true);
  assert.equal(report.strategies.length, 3);
  const comm = report.strategies.find(s => s.strategy === 'neo4j-u4-community');
  assert.ok(comm);
  assert.equal(comm.meanThemeCoverage, 1);
  assert.equal(comm.meanFactualSupportRatio, 1);
  assert.equal(comm.buildCost.status, 'measured');
  assert.equal(comm.buildCost.totalTokens, 490);
});
