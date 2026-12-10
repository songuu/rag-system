import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { runGlobalSummaryComparison } = await import('../src/lib/rag/eval/global-summary-comparison.ts');

const scope = {
  tenantId: 'experiment-tenant',
  corpusId: 'experiment-corpus',
  enforceIsolation: true,
  allowedTrustLevels: ['trusted', 'reviewed'],
};

const passages = [
  {
    passageId: 'exp-p1', tenantId: scope.tenantId, corpusId: scope.corpusId,
    documentId: 'doc-auth', documentVersion: 'v1', source: 'auth.md',
    content: '企业接入统一采用 OIDC 服务端会话与知识库 ACL，管理接口要求 manage-runtime 能力且网关不得注入 owner。',
    startOffset: 0, endOffset: 54, trustLevel: 'trusted',
  },
  {
    passageId: 'exp-p2', tenantId: scope.tenantId, corpusId: scope.corpusId,
    documentId: 'doc-ingest', documentVersion: 'v1', source: 'ingest.md',
    content: '异步入库采用 50MiB 流式分块落盘与 PostgreSQL 租约队列，解析与切分预览与 Worker 共享同一引擎。',
    startOffset: 0, endOffset: 54, trustLevel: 'trusted',
  },
  {
    passageId: 'exp-p3', tenantId: scope.tenantId, corpusId: scope.corpusId,
    documentId: 'doc-backup', documentVersion: 'v1', source: 'backup.md',
    content: '一致性备份覆盖 PostgreSQL 权威状态、原件分块、Milvus 与 Elasticsearch，并在隔离环境验证恢复。',
    startOffset: 0, endOffset: 52, trustLevel: 'reviewed',
  },
  {
    passageId: 'exp-p4', tenantId: scope.tenantId, corpusId: scope.corpusId,
    documentId: 'doc-quota', documentVersion: 'v1', source: 'quota.md',
    content: '工作区配额通过跨实例账本约束 RPM、TPM、并发与费用上限，超限时返回 429 并附带 Retry-After。',
    startOffset: 0, endOffset: 51, trustLevel: 'trusted',
  },
];

const report = await runGlobalSummaryComparison({
  corpusSnapshotId: 'raptor-vs-u4-local-experiment-v1',
  scope,
  passages,
  activeDocuments: passages.map(p => ({ documentId: p.documentId, documentVersion: p.documentVersion })),
  communitySummaries: [
    {
      communityId: 'u4-comm-commercial',
      tenantId: scope.tenantId,
      corpusId: scope.corpusId,
      title: '商用 RAG 架构核心机制',
      summary: '汇总 OIDC/ACL 安全边界、50MiB 异步入库与共享切分引擎、跨引擎一致性备份恢复以及 429 工作区配额账本。',
      themes: ['OIDC', '异步入库', '一致性备份', '配额'],
      sourceDocumentVersions: passages.map(p => `${p.documentId}@${p.documentVersion}`),
      coveredPassageCount: passages.length,
      buildUsage: { status: 'measured', inputTokens: 420, outputTokens: 110 },
    },
  ],
  questions: [
    {
      id: 'global-q1',
      question: '当前商用 RAG 体系在 OIDC 安全、异步入库、一致性备份和配额方面有哪些核心约束？',
      expectedThemes: ['OIDC', '异步入库', '一致性备份', '配额'],
      requiredSourceDocumentIds: ['doc-auth', 'doc-ingest', 'doc-backup', 'doc-quota'],
    },
  ],
  summarizer: {
    async summarize(input) {
      return {
        summary: input.items.map(item => item.text).join(' '),
        themes: ['OIDC', '异步入库', '一致性备份', '配额'],
        usage: { status: 'measured', inputTokens: 180, outputTokens: 70 },
      };
    },
  },
  topK: 2,
});

console.log(JSON.stringify(report, null, 2));
