import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRaptorSummaryTree,
  retrieveRaptorSummaries,
  RaptorSummaryError,
} from './raptor-summary-tree.ts';

const SCOPE = Object.freeze({
  tenantId: 'tenant-raptor',
  corpusId: 'corpus-global',
  enforceIsolation: true,
  allowedTrustLevels: ['trusted', 'reviewed'],
});

function makePassages() {
  return [
    {
      passageId: 'p-1',
      tenantId: 'tenant-raptor',
      corpusId: 'corpus-global',
      documentId: 'doc-security',
      documentVersion: 'v1',
      source: 'security-policy.md',
      content: '核心安全风险：外部网关不得注入 owner 权限，所有写入必须经过 OIDC 会话与 CSRF 校验。',
      startOffset: 0,
      endOffset: 45,
      trustLevel: 'trusted',
    },
    {
      passageId: 'p-2',
      tenantId: 'tenant-raptor',
      corpusId: 'corpus-global',
      documentId: 'doc-backup',
      documentVersion: 'v1',
      source: 'backup-runbook.md',
      content: '恢复风险：备份演练必须核对 PostgreSQL 发布 head、原件分块与双索引一致性，RPO 不超过 24 小时。',
      startOffset: 0,
      endOffset: 52,
      trustLevel: 'reviewed',
    },
    {
      passageId: 'p-3',
      tenantId: 'tenant-raptor',
      corpusId: 'corpus-global',
      documentId: 'doc-cost',
      documentVersion: 'v1',
      source: 'quota-spec.md',
      content: '费用风险：多实例并发需要跨实例工作区 RPM、TPM 与费用上限配额，超限必须返回 429 与 Retry-After。',
      startOffset: 0,
      endOffset: 54,
      trustLevel: 'trusted',
    },
    {
      passageId: 'p-4',
      tenantId: 'tenant-raptor',
      corpusId: 'corpus-global',
      documentId: 'doc-revoked',
      documentVersion: 'v1',
      source: 'deprecated-note.md',
      content: '已撤回文档风险：旧测试脚本中的临时密码已经失效，撤回后不应出现在摘要检索结果中。',
      startOffset: 0,
      endOffset: 41,
      trustLevel: 'reviewed',
    },
  ];
}

const deterministicSummarizer = {
  async summarize(input) {
    const summary = input.items.map(item => item.text).join(' | ');
    return {
      summary,
      themes: input.items.map(item => item.source),
      usage: { status: 'measured', inputTokens: 120, outputTokens: 45 },
    };
  },
};

test('buildRaptorSummaryTree constructs multi-level provenance tree with strictest child trust and measured usage', async () => {
  const tree = await buildRaptorSummaryTree(makePassages(), SCOPE, deterministicSummarizer, {
    maxDepth: 2,
    maxClusterSize: 2,
  });
  assert.equal(tree.schemaVersion, 'raptor-summary-tree/v1');
  assert.equal(tree.depthReached, 2);
  assert.equal(tree.stopReason, 'complete');
  assert.equal(tree.coveredPassages, 4);
  assert.equal(tree.coverageRatio, 1);
  assert.equal(tree.usage.status, 'measured');
  assert.equal(tree.usage.modelCalls, 3);
  assert.equal(tree.usage.totalTokens, 495);
  const root = tree.nodes.find(node => node.depth === 2);
  assert.ok(root);
  assert.equal(root.trustLevel, 'reviewed');
  assert.equal(root.sourcePassageIds.length, 4);
});

test('retrieveRaptorSummaries rejects summary nodes referencing any revoked or superseded document version', async () => {
  const tree = await buildRaptorSummaryTree(makePassages(), SCOPE, deterministicSummarizer, {
    maxDepth: 2,
    maxClusterSize: 2,
  });
  const activeDocuments = [
    { documentId: 'doc-security', documentVersion: 'v1' },
    { documentId: 'doc-backup', documentVersion: 'v1' },
    { documentId: 'doc-cost', documentVersion: 'v1' },
    { documentId: 'doc-revoked', documentVersion: 'v1', revoked: true },
  ];
  const result = retrieveRaptorSummaries(tree, {
    query: '系统主要有哪些安全、恢复和费用风险？',
    scope: SCOPE,
    activeDocuments,
    topK: 5,
  });
  assert.ok(result.staleFilteredCount >= 2);
  assert.equal(result.coverageDisclosedAsPartial, true);
  assert.equal(result.nodes.some(node => node.sourceDocumentIds.includes('doc-revoked')), false);
});

test('buildRaptorSummaryTree enforces scope isolation, trust allowlist, and hard model call budget', async () => {
  const crossTenant = makePassages();
  crossTenant[0] = { ...crossTenant[0], tenantId: 'other-tenant' };
  await assert.rejects(
    () => buildRaptorSummaryTree(crossTenant, SCOPE, deterministicSummarizer),
    error => error instanceof RaptorSummaryError && error.code === 'RAPTOR_SCOPE_MISMATCH',
  );

  const bounded = await buildRaptorSummaryTree(makePassages(), SCOPE, deterministicSummarizer, {
    maxDepth: 2,
    maxClusterSize: 2,
    maxModelCalls: 1,
  });
  assert.equal(bounded.stopReason, 'max_model_calls');
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.usage.modelCalls, 1);
});

test('buildRaptorSummaryTree reports partial or unavailable usage honestly without faking zero cost', async () => {
  let call = 0;
  const partialSummarizer = {
    async summarize(input) {
      call += 1;
      return {
        summary: input.items.map(i => i.text).join(' '),
        usage: call === 1 ? { status: 'measured', inputTokens: 100, outputTokens: 20 } : { status: 'unavailable', inputTokens: null, outputTokens: null },
      };
    },
  };
  const tree = await buildRaptorSummaryTree(makePassages(), SCOPE, partialSummarizer, { maxDepth: 2, maxClusterSize: 2 });
  assert.equal(tree.usage.status, 'partial');
  assert.equal(tree.usage.modelCalls, 3);
  assert.equal(tree.usage.totalTokens, 120);
});
