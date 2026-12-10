---
title: "Knowledge Wiki 经验落地为渐进源文件检索"
type: implementation-report
status: canary-implemented
date: "2026-12-02"
source: "anthropics/claude-quickstarts@4a4224bdf0e9cfb3332167b69c90457403813625"
production_authorized: false
---

# Knowledge Wiki 经验落地为渐进源文件检索

## 上游结论

固定提交的 quickstart 把语料一次提炼成带 provenance 的 Markdown memory store。extractor 读取 batch，resolver 处理有限的 open questions，analyzer 复读来源核验已写入内容，organizer 合并实体、索引和链接。查询会话只读 Wiki，并在资料缺失时拒答。README 说明该模式面向慢变化、重复查询的语料。

当前企业 canary 只借鉴来源标记、冲突和有效时间并列、不可解缺口以及 read-only 语义。全量 consolidation、Managed Agents memory store、只从 Wiki 回答和周期 dreaming 没有直接接入，因为它们会把变化和机密保留带入新的外部存储，且上游固定运行已经出现 dangling links、重复 alias 和页面超限。上游 notebook 的质量/成本数字属于固定 corpus 和固定模型组合，不能迁移成当前系统收益保证。

## 已实施

- `src/lib/source-retrieval/contracts.ts` 定义有界请求、导航卡、source-range evidence、发现 epoch、预算和显式错误。
- `navigation-compaction.ts` 从已发布目录生成确定性导航卡，支持 CJK/词法信号、文档去重、选中文档优先和 token/条数上限。
- `source-reader.ts` 复用现有 publication source authority，按问题或显式 UTF-16 范围读取原文，计算 source text hash 和确定性 evidence ID。它不生成 chunk ID，也不调用 embedding。
- `progressive-runtime.ts` 执行导航→有界读取→source-range evidence 流程，支持 expected discovery epoch、文档/范围/token 上限、导航截断诊断和显式 `budget`/`no_gain` 停止。
- `src/app/api/knowledge-bases/[corpusId]/progressive-source/route.ts` 增加 OIDC、统一发布 active 和显式 profile 的私有 canary。它使用当前 active answer model 生成回答，返回 source references、context packing 和 `embeddingExecuted:false`。
- `exploration-state.ts` 提供有界的 turn revision/CAS 状态模型，供后续持久化探索状态接入。当前 canary 请求仍以发布 view digest 作为发现 epoch。
- source reader 对缺少 byte size 的 publication metadata fail closed，并在有 byte size 的情况下于解析前再次按实际字节数执行 canary 上限检查。
- 运行说明位于 `docs/runbooks/progressive-source-retrieval.md`。完整实施范围和 AC 位于 `docs/plans/2026-12-02-knowledge-wiki-execution.md`。

## 验证

已通过：

```text
node --test src/lib/source-retrieval/contracts.test.mjs src/lib/source-retrieval/navigation-compaction.test.mjs src/lib/source-retrieval/exploration-state.test.mjs
6 tests passed

The progressive source reader and runtime suites also pass, including the byte-size fallback, source budget, and stale epoch cases.

The previous full source-retrieval run passed 13 tests. The fail-closed byte-size change adds a new regression path and requires one final local rerun.

pnpm exec tsc --noEmit --incremental false
exit 0
```

TypeScript 检查覆盖了 canary route、progressive runtime、source reader 和新合同。测试输出含仓库已有的 `MODULE_TYPELESS_PACKAGE_JSON` 提示。

Docker daemon 不可用，5432、9200、19530 无监听，11434 仅本地监听。因此真实 PostgreSQL/ES/Milvus HTTP canary、撤回并发和模型回答质量尚未验证。未启动服务、未运行迁移、未提交或推送。

## 仍未完成的边界与 2026-12-08 补充落地

2026-12-08 已补齐以下本地闭环（生产仍未放行，`production_authorized: false`）：

- 补齐 `src/app/api/knowledge-bases/[corpusId]/progressive-source/route.test.mjs`（覆盖 AC-1..AC-5），并将 `progressive-source` 登记入 `docs/reports/2026-11-09-rag-api-capability-inventory.md`。
- 补齐 T5 动态更新/撤回/冷门文件全周期零 embedding 评测框架 `src/lib/source-retrieval/eval-harness.ts` 及测试。
- 落地 G2 `source-only` 持久化权威迁移 `db/postgres/migrations/0057_source_only_authority.sql`（`source_corpus_epochs`、`source_catalog`、`source_versions`、`source_parsed_artifacts`、`source_change_events`、`source_route_dependencies`、`source_explorations`、`source_lifecycle_receipts`，全表 `revoke all from public`）及 `src/lib/source-retrieval/source-authority-store.ts`（CAS 版本替换、撤回立即阻断与路由失效、非可执行删除意图、actor 绑定探索 CAS）。
- 原生 `/api/ask`、OpenAI 兼容、MCP 和旧 `document-search` 仍保持既有合同不变；真实生产切换及人工金标对比仍待独立授权。
