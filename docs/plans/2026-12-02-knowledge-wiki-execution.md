---
title: "Anthropic Knowledge Wiki 适配与渐进源文件检索实施计划"
type: implementation-plan
status: in-progress
revision: 1
date: "2026-12-02"
source_commit: "anthropics/claude-quickstarts@4a4224bdf0e9cfb3332167b69c90457403813625"
implementation_authorized: true
production_authorized: false
---

# Anthropic Knowledge Wiki 适配与渐进源文件检索实施计划

本计划把固定上游提交的 Knowledge Wiki 经验落到当前 RAG 的发布 authority 上，并先完成一个可验证的 `progressive-source/v1` 私有 canary。上游可迁移的能力包括来源规范化、显式 provenance、冲突和时间版本并列、不可解问题记录、只读问答和预算控制。上游默认的全量批处理、全库 consolidation、只从 Wiki 回答和 Managed Agents memory store 不作为企业默认路径。

上游 notebook 明确每个 extractor/analyzer 会完整读取 batch，resolver 默认最多处理 10 个缺口，organizer 做全局合并。README 还设定 100KB 页面上限，固定示例记录过 dangling links、重复 alias 和超大页面。当前实现必须把这些作为测试边界，并把 Wiki miss 回源行为单独计量。

当前工作树的 0049–0054 已被 connector binding、撤回和 retrieval records 占用。它们不能承载 source authority、原件、解析产物或 route cache。本计划新增 SQL 只能从 0055 起分配。当前第一阶段先复用已发布原件和 `readPublicationSource`，不把 connector receipt、retrieval record 或资源 pin 当作 source authority。

## 复用边界

| 能力 | 复用位置 | 限制 |
| --- | --- | --- |
| 身份和 scope | `request-context.ts`、`knowledge-access.ts` | 每次读取前重查，不由模型或请求体决定 |
| 发布目录与版本 | `publication-catalog.ts`、`publication-view.ts` | 第一阶段只覆盖已发布文档 |
| 原件读取 | `readPublicationSource`、`rag_read_publication_source` | 只读已发布且 seal 完整的资产 |
| 解析和偏移 | `document-parser.ts`、`layout-parser.ts`、`source-preprocessing.ts` | 在问题触发时解析并返回 source text hash/range |
| 上下文和预算 | `context-composer.ts`、`request-budgets.ts` | 原文范围在 reader 层裁剪，不能用 prefix 截断冒充定位 |
| 撤回 freshness | publication lifecycle 与 `assertPublicationViewCurrent` | view digest 变化使本次探索失效 |
| 连接器/记录 | 0049–0054、retrieval records | 只作为未来事件和审计参考，不能越权成 source authority |

## 上游挑战

- 上游 wiki-only analyst 不能读 raw documents，miss 只能报告缺口。当前 canary 保留 source fallback，并分别记录 source coverage 和 wiki/navigation miss。
- 上游一次 consolidation 不是对话驱动的懒编译。当前只在问题触发时读取原文，不默认全库提炼。
- 上游 cost/quality 数字来自固定 corpus，且 wiki/raw 使用的模型可以不同。当前评测必须同模型、同预算、同问题集统计 build、读取和维护的全周期成本。
- 上游 `[source | as-of]` 不能满足当前精确 citation contract。当前 evidence 绑定 documentVersion、sourceTextHash、UTF-16 range 和 content hash。
- 上游 Managed Agents 保存机密读取内容，不适合直接作为企业租户、保留期和撤回语义。当前源读取沿现有 scope 和 publication authority。

## 设计契约

- `NavigationCard` 只保留文件身份、标题、格式、版本、trust、有效时间和短关键词。模型上下文最多 12 张卡、1200 estimated tokens。
- 原文证据以 `SourceSpanEvidence` 表示，绑定 `documentVersion`、`sourceTextHash`、UTF-16 `startOffset/endOffset`、内容摘要和解析版本。它不伪造 `chunkId`，也不复用旧 chunk citation token。
- 每次问题最多读取 4 个文档、8 个范围、累计 12000 estimated tokens。无新增信息或预算到界即停止。
- `expectedDiscoveryEpoch` 不匹配时返回 `SOURCE_EPOCH_CHANGED`。发布替换、撤回和视图变化都通过现有 view digest 使结果失效。
- profile 必须同时满足 `RAG_ACCESS_MODE=oidc`、`RAG_UNIFIED_PUBLICATION_MODE=active` 和 `RAG_PROGRESSIVE_SOURCE_PROFILE=progressive-source/v1`。缺少 profile 时不降级到旧向量检索。

## 有序任务

| ID | 任务 | 文件 | 完成证据 |
| --- | --- | --- | --- |
| T0 | 固定上游适配结论并修订迁移槽位 | 本计划、执行报告 | 上游 commit、README/notebook/prompt 事实和 0055+ 分配 |
| T1 | 导航卡片、压缩和确定性预算 | `src/lib/source-retrieval/contracts.ts`、`navigation-compaction.ts` | 去重、排序、token/条数上限、冷门文件提示的纯单元测试 |
| T2 | 原文范围读取与渐进探索 | `source-reader.ts`、`progressive-runtime.ts`、`exploration-state.ts` | UTF-16 范围、source hash、版本变化、no_gain/budget 测试 |
| T3 | 私有 canary API | `src/app/api/knowledge-bases/[corpusId]/progressive-source/route.ts` | scope、profile、撤回、无 embedding 标记和显式错误测试 |
| T4 | Ask/兼容入口边界 | 执行报告与 runbook | 原生 Ask 旧路径不隐式切换，未支持入口明确拒绝 |
| T5 | 评测和运行手册 | `docs/runbooks/progressive-source-retrieval.md`、fixture/测试 | source snapshot、动态更新/撤回、冷门文件和全周期成本指标 |

本轮不覆盖 source-only 持久化入库、跨实例 Wiki consolidation 和正式流量启用。它们需要 0055+ source authority/artifact/lifecycle 表和独立数据库门禁。

<!-- design-authority:start -->
## Design Authority（shadow）

- 问题与用户价值：让当前 RAG 从已发布源文件按问题读取正确答案，减少固定向量分块和全库 Wiki 提炼的成本，同时保留版本和原文可追溯性。
- 范围 / 非目标：本轮实现已发布文档的私有 canary，包含导航、原文范围读取和有界探索。source-only 持久化入库、跨实例 consolidation、自动全库扫描和正式流量启用不在本轮放行范围。
- 备选方案、选择与理由：复用 publication view 和 source SQL，新增确定性源读取层。这样先验证去向量查询质量，不复制旧 chunk/embedding 协议，也不绕过权限和撤回 authority。
- 组件、消费者接口、状态与错误路径：导航卡片 → 文档源读取 → SourceSpanEvidence → 有界上下文。版本变化返回 `SOURCE_EPOCH_CHANGED`，权限或撤回返回不可用，预算耗尽返回 `budget`。
- Acceptance Criteria:
  - AC-1: WHEN canary profile、OIDC scope 和 unified publication 均有效 THEN the system SHALL return source-range evidence without embedding execution.
  - AC-2: WHEN the publication view changes before delivery THEN the system SHALL reject the stale result with a source epoch error.
  - AC-3: WHEN navigation or source reading exceeds its bounds THEN the system SHALL stop with an explicit budget or coverage state.
  - AC-4: WHEN source parsing or range validation fails THEN the system SHALL expose a typed unavailable state and never fabricate a citation.
  - AC-5: WHEN the canary profile is absent THEN the system SHALL fail closed without changing existing Ask/search behavior.
<!-- design-authority:end -->

## Implementation status

| Task | Status | Evidence |
| --- | --- | --- |
| T0 | complete | Upstream commit and runtime paths were read and recorded |
| T1 | complete | Contracts/navigation modules and three pure unit suites |
| T2 | complete | Source reader, progressive runtime and exploration CAS model compile; byte-size and navigation hard bounds are covered by regression fixtures |
| T3 | complete | Private canary route compiles, fails closed without profile, and passes AC-1..AC-5 route tests (`route.test.mjs`) |
| T4 | complete | Existing Ask/search/OpenAI/MCP contracts remain unchanged, documented as separate consumers, and `progressive-source` registered in API capability inventory |
| T5 | complete (local) | Runbook, source-reader/runtime fixtures, T5 cold-file/dynamic-update/revocation eval harness (`eval-harness.ts`), and G2 `0057_source_only_authority.sql` + `source-authority-store.ts` + `postgres-source-authority-store.ts` verified against isolated PostgreSQL 17 (including 57-migration backup/restore RTO 567ms; `humanGoldVerified=false`) |

Migrations `0049–0054` remain untouched; connector sync/ACL occupies `0055` and T13 usage quotas occupies `0056`, so the G2 persistent source-only authority schema lands cleanly at `db/postgres/migrations/0057_source_only_authority.sql` with all tables revoking `PUBLIC`. Production cutover remains gated (`production_authorized: false`).

The canary uses bounded request history and a publication-view epoch. `exploration-state.ts` is a server-side model for the next persistent phase and is not accepted from a client as authority. A future store must bind actor, tenant, corpus and conversation identity before enabling turn CAS.

## G2 source-only persistence contract

The next production phase starts at migration `0055` after a separate database review. Its authority is deliberately split from connector receipts and retrieval records.

- `source_catalog` owns the stable tenant/corpus/source identity, lifecycle state, trust scope, current head revision, valid time and deletion policy.
- `source_versions` is append-only. Each row binds source revision, raw digest, original metadata, source bytes or blob identity and publication linkage. A head update uses an expected revision and increments the source epoch in the same transaction.
- `source_parsed_artifacts` stores parser revision, preprocessing digest, canonical text hash, bounded structure metadata and artifact state. Artifacts are derived and may be rebuilt without changing source authority.
- `source_change_events` is an idempotent outbox keyed by tenant, corpus, source and revision. It accelerates navigation invalidation and artifact work. It never authorizes a source read.
- `source_route_dependencies` records actor scope, source version, source text hash, range, discovery epoch, expiry and byte/token caps. A cache hit must recheck the current source head and publication withdrawal fence.
- `source_lifecycle_receipts` stores immutable add, replace, revoke and delete intents. Published withdrawal still calls the existing `rag_request_publication_withdrawal` head fence, so there is one lifecycle authority.

The ingest transaction locks knowledge configuration, source head and lifecycle receipt in the existing publication lock order. A replacement makes the old version unavailable immediately, writes the new head and event atomically, and leaves old artifacts addressable only for audit. A revoke advances the head epoch and marks all route dependencies stale. A delete creates a non-executable cleanup intent until retention, legal hold and backup proofs are present.
