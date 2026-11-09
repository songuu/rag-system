---
title: "RAG 商用化计划代码核对：公开网关即匿名 owner 与任务顺序缺口"
type: solution
status: accepted
date: "2026-11-09"
created: "2026-11-09"
updated: "2026-11-09"
source_plan: "docs/plans/2026-11-09-rag-commercial-readiness.md"
tags: [solution, rag, security, gateway, plan-review, commercial-readiness]
related_instincts: []
aliases: ["RAG commercial plan verification", "public gateway anonymous owner", "计划核对清单"]
---

# RAG 商用化计划代码核对：公开网关即匿名 owner 与任务顺序缺口

## Problem

RAG 商用化计划 revision 1 列出的代码问题基本属实，但“管理入口未统一鉴权”被当作普通任务排在修 CI 之后；任务顺序让生命周期建在待替换的索引布局上，gate 需要的恢复证据到最后才产生，验收也只覆盖查询侧。只读计划文本发现不了这些问题。

## Root Cause

1. **严重性没有沿调用链追到底。** 三个条件叠加后，匿名访客等同 owner：
   - `--public-access` 删除 `$dm_authed` 登录守卫（`deploy/songuu/patch-nginx.py:137-164`）；
   - `/rag-api/` 始终注入 `RAG_SINGLE_TENANT_TOKEN`（`:256-260`）；
   - `RAG_SINGLE_TENANT_ROLE` 默认 `owner`（`src/lib/security/request-context.ts:244`）。

   另外，`model-config`、`embedding-config` 路由完全没有能力校验（`route.ts:103,152,177,197` 与 `:113,156`），其中 `batch-test` 会直接消耗付费 Embedding 额度。
2. **任务按模块排序，而不是按决策依赖排序：**
   - T07 生命周期依赖 T08 才冻结的索引布局（每文档索引 drop 与共享代际墓碑过滤的语义不同）；
   - G2/G3 依赖 T14 才产出的备份恢复证据；
   - T09/T11 调参依赖 T12 才建的评测集。
3. **验收只覆盖查询侧。** 没有入库时效、单文件上限、流式首字和最终校验撤回语义，所以 2 MB 上限（`publication-upload.ts:24`）、统一问答无流式（`api/ask/publication-runtime.ts:63` 返回 JSON）这类商用阻断项，没有任何 AC 会让它们失败。

## Solution

已写入计划 revision 2：

- **T00 止血**，不等待 CI 修复：
  - 先确认生产 `/rag-api/` 是否仍有 `$dm_authed`；
  - 管理路由补 `manage-runtime` 能力校验；
  - 公开模式下把 Token 角色降为 viewer，或恢复登录守卫。
- **前移任务**（带 a 后缀，先于同号任务执行）：
  - T08a 布局原型，含墓碑过滤和单篇增量入库基准，先于 T07；
  - T14a 最小备份恢复，先于 T07；
  - T12a 评测集，从 M0 起作为并行轨。
- **验收修订**：
  - 新增 AC-14（入库）和 AC-15（流式 + 终止事件校验）；
  - AC-10 增加可回答样本误拒率、每类最小样本数，Recall 改按 span 级计算。
- **严重性校准**：`createLLM` 不读取模型注册表（`src/lib/model-config.ts:519,526` 只有注册和列出两处调用）。所以“注册模型”不能劫持回答模型，风险是额度滥用和运行时篡改，不是数据外泄。

## Prevention

计划核对清单：

1. 每条事实断言落到 `file:line`。安全问题沿“入口 → 身份注入 → 默认角色 → 能力校验”整条链确认后再定严重性。对“可劫持/可外泄”类结论，先确认被篡改的状态是否真被下游消费。
2. gate 的前置证据必须由更早的任务产出；索引布局、身份方案这类架构决策，必须在依赖它的实现任务之前冻结。
3. SLO 成对出现：查询侧对应入库侧。质量指标配反向指标，例如“无依据率”配“误拒率”。
4. 流式输出与“最终校验拒绝”同时存在时，必须定义已显示内容的撤回语义。
5. 长周期依赖（人工评测集、语料授权）从 M0 启动，不放在门禁任务里临时补。
6. 工具坑：在本仓库，Glob 不带 `path` 从根目录扫描会超时（20 秒）；brace 内含 `/` 的模式匹配不到文件。应按目录传 `path` 分别查询。

## Related

- [[2026-11-09-rag-commercial-readiness]] — 计划 revision 2（第 2 节附全部代码位置）
- [[2026-07-15-rag-trends-next-options]] — Evaluation-Gated Control Plane
- [[2026-07-16-rag-live-activation]] — “可注入”不等于“可运行”
